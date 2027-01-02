/**
 * Neuways CRM — Phase 1 & Phase 2 Persistent Session & Bootstrap Backend Suite
 *
 * Strictly isolated in-memory mocks + ephemeral localhost HTTP server.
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
import { PropertyMapping } from "../models/property-mapping.model.js";
import {
  ACCESS_TOKEN_MAX_AGE_MS,
  AUTH_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  authService,
} from "../services/auth.service.js";
import { userService } from "../services/user.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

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

function extractMaxAgeSeconds(raw: string): number | null {
  const m = /Max-Age=(\d+)/i.exec(raw);
  return m ? parseInt(m[1], 10) : null;
}

async function run(): Promise<void> {
  let passed = 0;
  let failed = 0;
  const check = async (label: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      passed += 1;
      console.log(`  PASS: ${label}`);
    } catch (err: any) {
      failed += 1;
      console.error(`  FAIL: ${label}\n    ${err?.stack || err}`);
    }
  };

  console.log("\n=== Neuways CRM — Phase 1 & 2 Backend Persistent Session Suite ===\n");

  const origUserFindOne = User.findOne;
  const origUserFindById = User.findById;
  const origRtCreate = RefreshToken.create;
  const origRtFindOne = RefreshToken.findOne;
  const origRtFindById = RefreshToken.findById;
  const origRtFindOneAndUpdate = RefreshToken.findOneAndUpdate;
  const origRtUpdateOne = RefreshToken.updateOne;
  const origRtUpdateMany = RefreshToken.updateMany;
  const origPropFind = PropertyMapping.find;
  const origStartSession = mongoose.startSession;
  const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const origClient = (mongoose.connection as any).client;
  const origFlagged = (RefreshToken as any)._isMocked;
  const origDateNow = Date.now;
  const origTrustProxy = env.TRUST_PROXY_HOPS;

  let fakeNowMs = origDateNow();
  Date.now = () => fakeNowMs;

  const passwordPlain = "PersistAuth#2027!";
  const passwordHash = await authService.hashPassword(passwordPlain);
  const usersByEmail = new Map<string, any>();
  const usersById = new Map<string, any>();
  let tokens: any[] = [];
  let forceDbDown = false;
  const servers: http.Server[] = [];

  const resetAll = () => {
    fakeNowMs = origDateNow();
    usersByEmail.clear();
    usersById.clear();
    tokens = [];
    forceDbDown = false;
  };

  const seedUser = (role: UserRole, emailSuffix = "") => {
    const id = new Types.ObjectId();
    const email = `${role.toLowerCase()}${emailSuffix}@neuways.test`;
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
      managerId: null,
      assignedPropertyIds: [],
      createdAt: new Date(fakeNowMs),
      updatedAt: new Date(fakeNowMs),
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

  (env as any).TRUST_PROXY_HOPS = 1;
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
      const userSnap = Array.from(usersById.entries()).map(([k, v]) => [k, { ...v }] as const);
      try {
        return await fn({ id: "mock-tx" });
      } catch (err) {
        tokens = snap;
        for (const [k, prev] of userSnap) {
          const target = usersById.get(k);
          if (target) Object.assign(target, prev);
        }
        throw err;
      }
    },
    endSession: async () => {},
  })) as any;

  User.findOne = ((query: any) => ({
    select: () => Promise.resolve(usersByEmail.get(String(query?.email || "").toLowerCase()) || null),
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

  PropertyMapping.find = ((() => ({
    select: () => ({ lean: async () => [] }),
  })) as any);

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
    session: async () => tokens.find((t) => String(t._id) === String(id)) || null,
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

  RefreshToken.updateOne = (async (filter: any, update: any) => {
    for (const rec of tokens) {
      if (filter?.tokenHash && rec.tokenHash === filter.tokenHash && rec.revokedAt === null) {
        if (update?.$set) Object.assign(rec, update.$set);
      }
    }
    return { modifiedCount: 1 } as any;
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
    return { modifiedCount: count } as any;
  }) as any;

  try {
    await check("PS-01: Access cookie Max-Age strictly matches ACCESS_TOKEN_EXPIRES_IN (15m) while refresh cookie is 30d", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedUser("SALES");
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      assert.equal(res.status, 200);
      const cookies = extractCookies(res);
      const accessMaxAge = extractMaxAgeSeconds(cookies.get(AUTH_COOKIE_NAME)!.raw)!;
      const refreshMaxAge = extractMaxAgeSeconds(cookies.get(REFRESH_COOKIE_NAME)!.raw)!;
      assert.ok(Math.abs(accessMaxAge - ACCESS_TOKEN_MAX_AGE_MS / 1000) <= 5);
      assert.ok(Math.abs(refreshMaxAge - 30 * 86400) <= 5);
    });

    await check("PS-02: POST /auth/session with valid access cookie returns 200 renewed=false WITHOUT rotating refresh token", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedUser("MANAGER");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const cookies = extractCookies(loginRes);
      const bootRes = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: {
          Cookie: `${AUTH_COOKIE_NAME}=${cookies.get(AUTH_COOKIE_NAME)!.value}; ${REFRESH_COOKIE_NAME}=${cookies.get(REFRESH_COOKIE_NAME)!.value}`,
        },
      });
      const body = (await bootRes.json()) as any;
      assert.equal(bootRes.status, 200);
      assert.equal(body.data.renewed, false);
      assert.equal(body.data.user.role, "MANAGER");
      assert.equal(tokens.length, 1, "Must NOT rotate refresh token when access JWT is still valid");
    });

    await check("PS-03: POST /auth/session with EXPIRED or MISSING access cookie silently rotates refresh token in 1 round-trip", async () => {
      resetAll();
      const baseUrl = await startServer();
      const u = seedUser("SALES");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const cookies = extractCookies(loginRes);
      const oldAccess = cookies.get(AUTH_COOKIE_NAME)!.value;
      const oldRefresh = cookies.get(REFRESH_COOKIE_NAME)!.value;

      // Advance 2 hours (access JWT expired)
      fakeNowMs += 2 * 60 * MIN_MS;
      const bootExpired = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: {
          Cookie: `${AUTH_COOKIE_NAME}=${oldAccess}; ${REFRESH_COOKIE_NAME}=${oldRefresh}`,
        },
      });
      const bodyExpired = (await bootExpired.json()) as any;
      const newCookies = extractCookies(bootExpired);
      assert.equal(bootExpired.status, 200);
      assert.equal(bodyExpired.data.renewed, true);
      assert.ok(bodyExpired.data.token && bodyExpired.data.token !== oldAccess);
      assert.ok(newCookies.get(REFRESH_COOKIE_NAME)!.value !== oldRefresh);
      assert.ok(Math.abs(extractMaxAgeSeconds(newCookies.get(AUTH_COOKIE_NAME)!.raw)! - 15 * 60) <= 5);

      // Missing access cookie + valid refresh cookie (simulates browser reopen after 7 days!)
      fakeNowMs += 7 * DAY_MS;
      const bootMissing = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: {
          Cookie: `${REFRESH_COOKIE_NAME}=${newCookies.get(REFRESH_COOKIE_NAME)!.value}`,
        },
      });
      const bodyMissing = (await bootMissing.json()) as any;
      assert.equal(bootMissing.status, 200);
      assert.equal(bodyMissing.data.renewed, true);
      assert.equal(bodyMissing.data.user.id, u.id);
    });

    await check("PS-04: POST /auth/session enforces 90d absolute cap, 30d sliding expiry, and rejects expired/revoked refresh", async () => {
      resetAll();
      const baseUrl = await startServer();
      const T0 = fakeNowMs;
      const u = seedUser("TEAM_LEADER");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      let refreshVal = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;

      // Keep session alive inside the 30-day sliding window on Days 25, 50, and 75
      for (const day of [25, 50, 75]) {
        fakeNowMs = T0 + day * DAY_MS;
        const keepAlive = await fetch(`${baseUrl}/api/v1/auth/session`, {
          method: "POST",
          headers: { Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
        });
        assert.equal(keepAlive.status, 200, `Sliding renewal on Day ${day} must succeed`);
        refreshVal = extractCookies(keepAlive).get(REFRESH_COOKIE_NAME)!.value;
      }

      // Day 89.99: access cookie clamped to remaining ~5 minutes
      fakeNowMs = T0 + 90 * DAY_MS - 5 * MIN_MS;
      const nearCapRes = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
      });
      assert.equal(nearCapRes.status, 200);
      const nearCapCookies = extractCookies(nearCapRes);
      const nearCapAccessAge = extractMaxAgeSeconds(nearCapCookies.get(AUTH_COOKIE_NAME)!.raw)!;
      assert.ok(nearCapAccessAge <= 5 * 60 + 5, `Expected access cookie clamped to <=5m, got ${nearCapAccessAge}s`);
      refreshVal = nearCapCookies.get(REFRESH_COOKIE_NAME)!.value;

      // Day 90 + 10s: rejected cleanly with 401 (either RefreshExpired from clamped expiresAt or RefreshAbsoluteExpired)
      fakeNowMs = T0 + 90 * DAY_MS + 10_000;
      const pastCapRes = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${refreshVal}` },
      });
      assert.equal(pastCapRes.status, 401);
      const pastCapError = ((await pastCapRes.json()) as any).error;
      assert.ok(
        pastCapError === "RefreshExpired" || pastCapError === "RefreshAbsoluteExpired",
        `Expected RefreshExpired or RefreshAbsoluteExpired, got ${pastCapError}`,
      );
    });

    await check("PS-05: Admin temporary password reset revokes all existing refresh sessions for target employee only", async () => {
      resetAll();
      const baseUrl = await startServer();
      const admin = seedUser("ADMIN", ".actor");
      const target = seedUser("SALES", ".target");
      const bystander = seedUser("MANAGER", ".other");

      const targetLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: target.email, password: passwordPlain }),
      });
      const bystanderLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: bystander.email, password: passwordPlain }),
      });
      const targetRefresh = extractCookies(targetLogin).get(REFRESH_COOKIE_NAME)!.value;
      const bystanderRefresh = extractCookies(bystanderLogin).get(REFRESH_COOKIE_NAME)!.value;

      await userService.updateEmployee(
        target.id,
        { temporaryPassword: "NewAdminTemp#2027" },
        { id: admin.id, name: admin.name, email: admin.email, role: "ADMIN" },
      );

      const targetAfterReset = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${targetRefresh}` },
      });
      const bystanderAfterReset = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${bystanderRefresh}` },
      });
      assert.equal(targetAfterReset.status, 401, "Admin password reset MUST revoke target refresh sessions");
      assert.equal(bystanderAfterReset.status, 200, "Other employees must be completely unaffected");
    });

    await check("PS-06: POST /auth/session preserves session cookies on DB 503 outage, enforces CSRF origin check, and supports all 5 roles", async () => {
      resetAll();
      const baseUrl = await startServer();

      // CSRF rejection for untrusted origin
      const csrfRes = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Origin: "https://evil.example.com" },
      });
      assert.equal(csrfRes.status, 403);

      // CORS preflight allows X-Request-Id
      const preflight = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:5173",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Content-Type,X-Request-Id",
        },
      });
      const allowedHdrs = (preflight.headers.get("access-control-allow-headers") || "").toLowerCase();
      assert.ok(allowedHdrs.includes("x-request-id"), "CORS must allow X-Request-Id");

      // DB outage returns 503 WITHOUT clearing cookies
      const u = seedUser("ADMIN", ".db");
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const rCookie = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
      forceDbDown = true;
      const outageRes = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${rCookie}` },
      });
      forceDbDown = false;
      assert.equal(outageRes.status, 503);
      assert.ok(!(outageRes.headers.get("set-cookie") || "").includes("Max-Age=0"));

      // Legacy 7d session without sessionStartedAt works through /auth/session
      const legacyRaw = "legacy_bootstrap_refresh_token_987654";
      const legacyHash = crypto.createHash("sha256").update(legacyRaw).digest("hex");
      tokens.push({
        _id: new Types.ObjectId(),
        userId: u._id,
        familyId: "legacy-boot-fam",
        tokenHash: legacyHash,
        expiresAt: new Date(fakeNowMs + 2 * DAY_MS),
        createdAt: new Date(fakeNowMs - 5 * DAY_MS),
        revokedAt: null,
        revokedReason: null,
        skipPasswordChange: false,
      });
      const legacyBoot = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${legacyRaw}` },
      });
      assert.equal(legacyBoot.status, 200);
      assert.equal(((await legacyBoot.json()) as any).data.renewed, true);

      // All 5 CRM roles bootstrap cleanly
      for (const role of ALL_ROLES) {
        const ru = seedUser(role, ".all");
        const lr = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: ru.email, password: passwordPlain }),
        });
        const rr = extractCookies(lr).get(REFRESH_COOKIE_NAME)!.value;
        fakeNowMs += 20 * MIN_MS;
        const br = await fetch(`${baseUrl}/api/v1/auth/session`, {
          method: "POST",
          headers: { Cookie: `${REFRESH_COOKIE_NAME}=${rr}` },
        });
        const bj = (await br.json()) as any;
        assert.equal(br.status, 200);
        assert.equal(bj.data.user.role, role);
        assert.equal(bj.data.renewed, true);
      }
    });

    await check("PS-07: Missing cookies return 401 RefreshMissing; deactivated employee rejected on bootstrap", async () => {
      resetAll();
      const baseUrl = await startServer();
      const emptyRes = await fetch(`${baseUrl}/api/v1/auth/session`, { method: "POST" });
      assert.equal(emptyRes.status, 401);
      assert.equal(((await emptyRes.json()) as any).error, "RefreshMissing");

      const u = seedUser("SALES", ".deact");
      const lr = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: u.email, password: passwordPlain }),
      });
      const rc = extractCookies(lr).get(REFRESH_COOKIE_NAME)!.value;
      const ac = extractCookies(lr).get(AUTH_COOKIE_NAME)!.value;
      u.isActive = false;
      const deactBoot = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${AUTH_COOKIE_NAME}=${ac}; ${REFRESH_COOKIE_NAME}=${rc}` },
      });
      assert.equal(deactBoot.status, 401);
      assert.equal(((await deactBoot.json()) as any).error, "AccountDeactivated");
    });

    await check("PS-08: Admin password reset succeeds and revokes all refresh sessions with PASSWORD_CHANGED", async () => {
      resetAll();
      const baseUrl = await startServer();
      const admin = seedUser("ADMIN", ".rstadmin1");
      const emp = seedUser("SALES", ".rstemp1");
      const oldHash = emp.passwordHash;
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: emp.email, password: passwordPlain }),
      });
      assert.equal(loginRes.status, 200);
      const oldRefresh = extractCookies(loginRes).get(REFRESH_COOKIE_NAME)!.value;
      const adminToken = authService.generateToken({
        id: admin._id.toString(),
        email: admin.email,
        role: "ADMIN",
      });

      const resetRes = await fetch(`${baseUrl}/api/v1/users/${emp._id.toString()}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ temporaryPassword: "NewResetPassword#2027" }),
      });
      assert.equal(resetRes.status, 200);
      assert.notEqual(emp.passwordHash, oldHash, "Password hash must be updated");
      assert.equal(emp.mustChangePassword, true);
      assert.ok(
        tokens.every(
          (t) =>
            String(t.userId) !== emp._id.toString() ||
            t.revokedReason === "PASSWORD_CHANGED",
        ),
        "All employee refresh tokens must be revoked with PASSWORD_CHANGED",
      );

      const postResetBoot = await fetch(`${baseUrl}/api/v1/auth/session`, {
        method: "POST",
        headers: { Cookie: `${REFRESH_COOKIE_NAME}=${oldRefresh}` },
      });
      assert.equal(postResetBoot.status, 401);
    });

    await check("PS-09: Admin password reset fails explicitly (503 SessionRevocationFailed) & rolls back password when revocation fails", async () => {
      resetAll();
      const baseUrl = await startServer();
      const admin = seedUser("ADMIN", ".rstadmin2");
      const emp = seedUser("SALES", ".rstemp2");
      const originalHash = emp.passwordHash;
      const originalMustChange = Boolean(emp.mustChangePassword);
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: emp.email, password: passwordPlain }),
      });
      assert.equal(loginRes.status, 200);
      const adminToken = authService.generateToken({
        id: admin._id.toString(),
        email: admin.email,
        role: "ADMIN",
      });

      const savedUpdateMany = RefreshToken.updateMany;
      RefreshToken.updateMany = (async () => {
        throw new Error("Simulated refresh-store outage during password reset");
      }) as any;
      try {
        const failRes = await fetch(`${baseUrl}/api/v1/users/${emp._id.toString()}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ temporaryPassword: "ShouldRollbackPassword#2027" }),
        });
        const failBody = (await failRes.json()) as any;
        assert.equal(failRes.status, 503, "Must return HTTP 503 instead of silently succeeding");
        assert.equal(failBody.success, false);
        assert.equal(failBody.error, "SessionRevocationFailed");
        assert.equal(emp.passwordHash, originalHash, "Password hash must roll back when revocation fails");
        assert.equal(
          Boolean(emp.mustChangePassword),
          originalMustChange,
          "mustChangePassword must roll back when revocation fails",
        );
      } finally {
        RefreshToken.updateMany = savedUpdateMany;
      }
    });

    console.log(`\nPhase 1 & 2 Backend Suite: ${passed} passed, ${failed} failed.`);
    if (failed > 0) process.exit(1);
  } finally {
    Date.now = origDateNow;
    User.findOne = origUserFindOne;
    User.findById = origUserFindById;
    RefreshToken.create = origRtCreate;
    RefreshToken.findOne = origRtFindOne;
    RefreshToken.findById = origRtFindById;
    RefreshToken.findOneAndUpdate = origRtFindOneAndUpdate;
    RefreshToken.updateOne = origRtUpdateOne;
    RefreshToken.updateMany = origRtUpdateMany;
    PropertyMapping.find = origPropFind;
    (RefreshToken as any)._isMocked = origFlagged;
    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyStateDesc);
    }
    (mongoose.connection as any).client = origClient;
    mongoose.startSession = origStartSession;
    (env as any).TRUST_PROXY_HOPS = origTrustProxy;
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }
}

run().catch((err) => {
  console.error("Persistent session backend suite crashed:", err);
  process.exit(1);
});
