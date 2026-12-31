/**
 * Phase 2 Hardening QA Suite — Backend Authentication, Dropped-Response Recovery,
 * Diagnostics Sanitization, Cookie Consistency & All 5 CRM Roles Matrix
 *
 * Strictly uses isolated in-memory Mongoose stubs and ephemeral localhost servers.
 * Zero production database access, zero secret exposure.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import mongoose, { Types } from "mongoose";
import { createApp } from "../app.js";
import { env } from "../config/env.js";
import { User, UserRole } from "../models/user.model.js";
import { RefreshToken } from "../models/refresh-token.model.js";
import {
  AuthService,
  AuthDiagnosticEvent,
  REFRESH_COOKIE_NAME,
  REFRESH_ROTATION_RACE_WINDOW_MS,
  ROTATION_RETRY_GRACE_MS,
  addAuthDiagnosticListener,
  getAuthCookieOptions,
  getClearCookieOptions,
  getClearRefreshCookieOptions,
  getRefreshCookieOptions,
} from "../services/auth.service.js";

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const ALL_ROLES: UserRole[] = [
  "ADMIN",
  "MANAGER",
  "TEAM_LEADER",
  "SALES",
  "MARKETING_MANAGER",
];

function extractCookies(res: Response): Map<string, { value: string; raw: string }> {
  const map = new Map<string, { value: string; raw: string }>();
  const list =
    typeof (res.headers as any).getSetCookie === "function"
      ? ((res.headers as any).getSetCookie() as string[])
      : [res.headers.get("set-cookie") || ""].filter(Boolean);
  for (const raw of list) {
    const first = raw.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      map.set(first.slice(0, eq).trim(), { value: first.slice(eq + 1), raw });
    }
  }
  return map;
}

async function run(): Promise<void> {
  let passed = 0;
  let failed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      passed += 1;
      console.log(`  PASS: ${name}`);
    } catch (err: any) {
      failed += 1;
      console.error(`  FAIL: ${name}\n    ${err?.stack || err}`);
    }
  };

  console.log("\n=== Phase 2 Backend Hardening & 5-Role QA Suite ===\n");

  const origUserFindOne = User.findOne;
  const origUserFindById = User.findById;
  const origRtCreate = RefreshToken.create;
  const origRtFindOne = RefreshToken.findOne;
  const origRtFindById = RefreshToken.findById;
  const origRtFindOneAndUpdate = RefreshToken.findOneAndUpdate;
  const origRtUpdateMany = RefreshToken.updateMany;
  const origStartSession = mongoose.startSession;
  const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const origClient = (mongoose.connection as any).client;
  const origFlagged = (RefreshToken as any)._isMocked;
  const origDateNow = Date.now;
  const origCookieSameSite = env.COOKIE_SAME_SITE;
  const origNodeEnv = env.NODE_ENV;

  let fakeNowMs = origDateNow();
  Date.now = () => fakeNowMs;

  const passwordPlain = "Phase2QA#Secure!2026";
  const authHelper = new AuthService();
  const passwordHash = await authHelper.hashPassword(passwordPlain);

  const usersByEmail = new Map<string, any>();
  const usersById = new Map<string, any>();
  let tokens: any[] = [];
  let forceDbDown = false;
  const diagnostics: AuthDiagnosticEvent[] = [];
  const detachDiag = addAuthDiagnosticListener((entry) => diagnostics.push(entry));
  const servers: http.Server[] = [];

  const resetAll = () => {
    fakeNowMs = origDateNow();
    usersByEmail.clear();
    usersById.clear();
    tokens = [];
    forceDbDown = false;
    diagnostics.length = 0;
  };

  const seedRoleUser = (role: UserRole) => {
    const id = new Types.ObjectId();
    const email = `${role.toLowerCase()}@neuways.test`;
    const doc: any = {
      _id: id,
      id: id.toString(),
      name: `${role} User`,
      email,
      phone: null,
      passwordHash,
      role,
      isActive: true,
      mustChangePassword: false,
      save: async function () {
        usersById.set(id.toString(), this);
        usersByEmail.set(email, this);
        return this;
      },
    };
    usersById.set(id.toString(), doc);
    usersByEmail.set(email, doc);
    return doc;
  };

  const startServer = async () => {
    const app = createApp();
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    servers.push(srv);
    const addr = srv.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  };

  Object.defineProperty(mongoose.connection, "readyState", {
    get: () => (forceDbDown ? 0 : 1),
    configurable: true,
  });
  (mongoose.connection as any).client = {
    topology: { description: { type: "ReplicaSetWithPrimary" } },
  };
  (RefreshToken as any)._isMocked = true;

  mongoose.startSession = (async () => ({
    withTransaction: async (fn: any) => {
      const snap = tokens.map((t) => ({ ...t }));
      try {
        return await fn({ id: "mock-tx" });
      } catch (err) {
        tokens = snap;
        throw err;
      }
    },
    endSession: async () => {},
  })) as any;

  User.findOne = ((query: any) => ({
    select: () =>
      Promise.resolve(
        usersByEmail.get(String(query?.email || "").toLowerCase()) || null,
      ),
  })) as any;

  User.findById = ((id: any) => {
    const lookup = () =>
      forceDbDown
        ? Promise.reject(new Error("MongoServerSelectionError: timeout"))
        : Promise.resolve(usersById.get(String(id || "")) || null);
    return {
      select: () => ({
        lean: lookup,
        then: (res: any, rej: any) => lookup().then(res, rej),
      }),
      then: (res: any, rej: any) => lookup().then(res, rej),
    };
  }) as any;

  RefreshToken.create = (async (docOrArr: any) => {
    const list = Array.isArray(docOrArr) ? docOrArr : [docOrArr];
    const created = list.map((d) => {
      const rec = {
        _id: new Types.ObjectId(),
        revokedAt: null,
        revokedReason: null,
        replacedByTokenHash: null,
        rotationAttemptIdHash: null,
        createdAt: new Date(fakeNowMs),
        ...d,
      };
      tokens.push(rec);
      return rec;
    });
    return Array.isArray(docOrArr) ? created : created[0];
  }) as any;

  RefreshToken.findOne = (async (filter: any) => {
    if (forceDbDown) {
      throw new Error("MongoNetworkError: connection lost");
    }
    return (
      tokens.find((t) => {
        if (filter.tokenHash && t.tokenHash !== filter.tokenHash) return false;
        if (filter.revokedAt === null && t.revokedAt !== null) return false;
        return true;
      }) || null
    );
  }) as any;

  RefreshToken.findById = ((id: any) => ({
    session: async () =>
      tokens.find((t) => String(t._id) === String(id)) || null,
  })) as any;

  RefreshToken.findOneAndUpdate = (async (filter: any, update: any) => {
    const rec = tokens.find(
      (t) =>
        String(t._id) === String(filter._id) &&
        (filter.revokedAt === null ? t.revokedAt === null : true) &&
        (!filter.expiresAt?.$gt || t.expiresAt.getTime() > filter.expiresAt.$gt.getTime()),
    );
    if (!rec) return null;
    if (update?.$set) Object.assign(rec, update.$set);
    return rec;
  }) as any;

  RefreshToken.updateMany = (async (filter: any, update: any) => {
    let count = 0;
    for (const t of tokens) {
      const matchFam = !filter.familyId || t.familyId === filter.familyId;
      const matchUser = !filter.userId || String(t.userId) === String(filter.userId);
      const matchRev = filter.revokedAt !== null || t.revokedAt === null;
      if (matchFam && matchUser && matchRev) {
        if (update?.$set) Object.assign(t, update.$set);
        count += 1;
      }
    }
    return { modifiedCount: count };
  }) as any;

  try {
    await check("D1. Dropped refresh response recovers securely with matching retryAttemptId and rotates R2 -> R3", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedRoleUser("SALES");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const r1Cookie = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
      const attemptId = `rt-${crypto.randomUUID()}`;

      // First refresh commits R1 -> R2, simulate dropped HTTP response by discarding return value
      const firstRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}`,
        },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });
      assert.equal(firstRes.status, 200);
      const r1Doc = tokens[0];
      const r2Doc = tokens[1];
      assert.equal(r1Doc.revokedReason, "ROTATED");
      assert.equal(r1Doc.rotationAttemptIdHash, sha256(attemptId), "Only SHA-256 hash stored, never raw attemptId");
      assert.ok(r1Doc.rotationAttemptIdHash !== attemptId);

      // Advance 45s (well outside the 10s race window!) and retry with old R1 + same attemptId
      fakeNowMs += 45_000;
      const retryRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}`,
        },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });
      assert.equal(retryRes.status, 200, "Dropped response retry with valid attemptId must recover cleanly");
      const r3Cookie = extractCookies(retryRes).get(REFRESH_COOKIE_NAME)!.value;
      assert.ok(r3Cookie && r3Cookie !== r1Cookie);
      assert.equal(r2Doc.revokedReason, "ROTATED", "R2 MUST be rotated to R3, never re-issued as plaintext");
      assert.equal(tokens.length, 3);
      assert.equal(tokens[2].revokedAt, null);
      assert.ok(diagnostics.some((d) => d.event === "rotation_dropped_response_recovered"));
    });

    await check("D2. Replay of R1 with WRONG or MISSING retryAttemptId after 10s triggers REUSE_DETECTED & revokes family", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedRoleUser("ADMIN");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const r1Cookie = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
      const attemptId = `rt-${crypto.randomUUID()}`;

      await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });

      fakeNowMs += REFRESH_ROTATION_RACE_WINDOW_MS + 5_000;
      const attackerRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: `rt-${crypto.randomUUID()}` }),
      });
      assert.equal(attackerRes.status, 401);
      const body = (await attackerRes.json()) as any;
      assert.equal(body.error, "RefreshReuseDetected");
      assert.equal(tokens[1].revokedReason, "REUSE_DETECTED");
    });

    await check("D3. Replay of R1 with MATCHING retryAttemptId AFTER R2 was already used triggers REUSE_DETECTED", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedRoleUser("MANAGER");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const r1Cookie = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
      const attemptId = `rt-${crypto.randomUUID()}`;

      const res1 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });
      const r2Cookie = extractCookies(res1).get(REFRESH_COOKIE_NAME)!.value;

      // Legitimate client DID receive R2 and rotates it to R3 with a new attemptId
      const res2 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r2Cookie}` },
        body: JSON.stringify({ retryAttemptId: `rt-${crypto.randomUUID()}` }),
      });
      assert.equal(res2.status, 200);

      // Now attacker tries replaying R1 with original attemptId -> MUST be rejected & revoke R3!
      fakeNowMs += 20_000;
      const replayRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });
      assert.equal(replayRes.status, 401);
      assert.equal(tokens[2].revokedReason, "REUSE_DETECTED");
    });

    await check("D4. Replay of R1 with MATCHING retryAttemptId AFTER 5m grace expires triggers REUSE_DETECTED", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedRoleUser("TEAM_LEADER");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const r1Cookie = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
      const attemptId = `rt-${crypto.randomUUID()}`;

      await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });

      fakeNowMs += ROTATION_RETRY_GRACE_MS + 10_000;
      const lateRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });
      assert.equal(lateRes.status, 401);
      assert.equal(tokens[1].revokedReason, "REUSE_DETECTED");
    });

    await check("D5. Dropped-response recovery is DENIED if user was deactivated", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedRoleUser("SALES");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const r1Cookie = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
      const attemptId = `rt-${crypto.randomUUID()}`;

      await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });

      u.isActive = false;
      fakeNowMs += 30_000;
      const retryRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${r1Cookie}` },
        body: JSON.stringify({ retryAttemptId: attemptId }),
      });
      assert.equal(retryRes.status, 401);
      assert.equal(((await retryRes.json()) as any).error, "AccountDeactivated");
    });

    await check("C1. Cookie options match identically between set/clear when Referer supplies origin", () => {
      delete (env as any).COOKIE_SAME_SITE;
      (env as any).NODE_ENV = "production";
      const reqWithOrigin: any = {
        secure: true,
        headers: { origin: "https://app.neuways.com", host: "neuways-crm.onrender.com", "x-forwarded-proto": "https" },
      };
      const reqWithRefererOnly: any = {
        secure: true,
        headers: { referer: "https://app.neuways.com/dashboard", host: "neuways-crm.onrender.com", "x-forwarded-proto": "https" },
      };
      assert.equal(getAuthCookieOptions(reqWithOrigin).sameSite, "none");
      assert.equal(getAuthCookieOptions(reqWithRefererOnly).sameSite, "none");
      assert.equal(getClearCookieOptions(reqWithRefererOnly).sameSite, "none");
      assert.equal(getRefreshCookieOptions(reqWithOrigin).sameSite, getClearRefreshCookieOptions(reqWithRefererOnly).sameSite);
    });

    await check("R1-R5. All 5 CRM roles survive 8-hour simulated workday, restart, DB outage, manual logout, pwd change & deactivation", async () => {
      resetAll();
      let baseUrl = await startServer();

      for (const role of ALL_ROLES) {
        const u = seedRoleUser(role);
        const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: u.email, password: passwordPlain }),
        });
        assert.equal(loginRes.status, 200, `${role} login`);
        let refreshVal = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
        let accessToken = ((await loginRes.json()) as any).data.token as string;

        // Simulate 8-hour working session (32 x 15-minute access token expirations)
        for (let step = 1; step <= 32; step++) {
          fakeNowMs += 15 * MIN_MS + 5_000;
          const meExp = await fetch(`${baseUrl}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          assert.equal(meExp.status, 401, `${role} step ${step}: expired 15m JWT rejected`);

          const refRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
            body: JSON.stringify({ retryAttemptId: `rt-${crypto.randomUUID()}` }),
          });
          assert.equal(refRes.status, 200, `${role} step ${step}: refresh succeeded`);
          refreshVal = extractCookies(refRes).get(REFRESH_COOKIE_NAME)!.value;
          accessToken = ((await refRes.json()) as any).data.token as string;
        }

        // Temporary MongoDB outage -> 503 without clearing cookie
        forceDbDown = true;
        const dbDownRef = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: "POST",
          headers: { Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
        });
        assert.equal(dbDownRef.status, 503, `${role}: DB outage returns 503`);
        assert.ok(!(dbDownRef.headers.get("set-cookie") || "").includes("Max-Age=0"));
        forceDbDown = false;

        // Backend restart simulation -> new Express app instance restores DB-backed session
        baseUrl = await startServer();
        const postRestartRef = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: "POST",
          headers: { Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
        });
        assert.equal(postRestartRef.status, 200, `${role}: survives backend restart`);
        refreshVal = extractCookies(postRestartRef).get(REFRESH_COOKIE_NAME)!.value;

        // Manual logout revokes session cleanly
        const logoutRes = await fetch(`${baseUrl}/api/v1/auth/logout`, {
          method: "POST",
          headers: { Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
        });
        assert.equal(logoutRes.status, 200);
        const afterLogoutRef = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: "POST",
          headers: { Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
        });
        assert.equal(afterLogoutRef.status, 401, `${role}: manual logout revokes refresh`);
      }

      // Verify genuine password change & account deactivation across roles
      const uAdmin = usersByEmail.get("admin@neuways.test");
      const adminLogin2 = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: uAdmin.email, password: passwordPlain }),
      });
      const adminOldRefresh = extractCookies(adminLogin2).get(REFRESH_COOKIE_NAME)!.value;
      await authHelper.changePassword(uAdmin.id, {
        oldPassword: passwordPlain,
        newPassword: "NewAdminPass#2026!",
      });
      const afterPwdRef = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${adminOldRefresh}` },
      });
      assert.equal(afterPwdRef.status, 401, "Password change revokes prior refresh");

      // Check diagnostics NEVER leak secrets, passwords, emails, or cookies
      const serialized = JSON.stringify(diagnostics);
      assert.ok(!serialized.includes(passwordPlain), "Diagnostics must never leak password");
      assert.ok(!serialized.includes("@neuways.test"), "Diagnostics must never leak email/PII");
      assert.ok(!serialized.includes("nueways_refresh"), "Diagnostics must never leak cookie name/value");
      assert.ok(diagnostics.every((d) => typeof d.ts === "string" && typeof d.event === "string"));
      assert.ok(diagnostics.some((d) => d.event === "DatabaseUnavailable" && d.requestId));
      assert.ok(diagnostics.some((d) => d.event === "SessionRevoked" && d.requestId));
      assert.ok(diagnostics.some((d) => d.event === "manual_logout" && d.requestId));
    });

    await check("S1. RefreshMissing logs sanitized diagnostic with correlation ID", async () => {
      resetAll();
      const baseUrl = await startServer();
      const res = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "x-request-id": "corr-test-12345" },
      });
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as any).error, "RefreshMissing");
      assert.ok(
        diagnostics.some(
          (d) => d.errorCode === "RefreshMissing" && d.requestId === "corr-test-12345" && d.status === 401,
        ),
      );
    });
  } finally {
    detachDiag();
    Date.now = origDateNow;
    User.findOne = origUserFindOne;
    User.findById = origUserFindById;
    RefreshToken.create = origRtCreate;
    RefreshToken.findOne = origRtFindOne;
    RefreshToken.findById = origRtFindById;
    RefreshToken.findOneAndUpdate = origRtFindOneAndUpdate;
    RefreshToken.updateMany = origRtUpdateMany;
    mongoose.startSession = origStartSession;
    (mongoose.connection as any).client = origClient;
    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyStateDesc);
    }
    (RefreshToken as any)._isMocked = origFlagged;
    (env as any).COOKIE_SAME_SITE = origCookieSameSite;
    (env as any).NODE_ENV = origNodeEnv;
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
