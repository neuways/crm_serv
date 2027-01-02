/**
 * Neuways CRM — Backend Session Lifetime, Sliding Renewal, Absolute Cap & Concurrency Suite
 *
 * Covers Section 11 Test Matrix (Groups A–D):
 * - 15m access JWT + 30d sliding refresh renewal + 90d immutable absolute cap
 * - Backward compatibility for legacy 7d refresh records lacking sessionStartedAt
 * - Cookie Max-Age parity with DB expiresAt (never outliving authorized session)
 * - Concurrent in-flight refresh coalescing without weakening post-rotation reuse detection
 * - Multi-device session isolation, password-change revocation, deactivation, DB 503 & HTTP 429 resilience
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import mongoose, { Types } from "mongoose";
import { createApp } from "../app.js";
import { createAuthRouter } from "../routes/auth.routes.js";
import { User, IUser } from "../models/user.model.js";
import { RefreshToken } from "../models/refresh-token.model.js";
import { authService } from "../services/auth.service.js";
import { env } from "../config/env.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

let passed = 0;
function check(cond: boolean, label: string): void {
  assert.ok(cond, label);
  passed += 1;
  console.log(`[PASS] ${label}`);
}

function extractCookiesFromResponse(res: Response): Map<string, { value: string; raw: string }> {
  const map = new Map<string, { value: string; raw: string }>();
  const setCookies =
    typeof (res.headers as any).getSetCookie === "function"
      ? ((res.headers as any).getSetCookie() as string[])
      : [res.headers.get("set-cookie") || ""].filter(Boolean);
  for (const raw of setCookies) {
    const first = raw.split(";")[0];
    const eqIdx = first.indexOf("=");
    if (eqIdx > 0) {
      map.set(first.slice(0, eqIdx).trim(), {
        value: first.slice(eqIdx + 1),
        raw,
      });
    }
  }
  return map;
}

function extractMaxAgeSeconds(rawSetCookie: string): number | null {
  const m = /Max-Age=(\d+)/i.exec(rawSetCookie);
  return m ? parseInt(m[1], 10) : null;
}

async function runTests(): Promise<void> {
  console.log("========================================================================");
  console.log("Neuways CRM — Backend Session Lifetime, Rotation & Concurrency Test Suite");
  console.log("========================================================================");

  const origUserFindOne = User.findOne;
  const origUserFindById = User.findById;
  const origRefreshCreate = RefreshToken.create;
  const origRefreshFindOne = RefreshToken.findOne;
  const origRefreshFindById = RefreshToken.findById;
  const origRefreshFindOneAndUpdate = RefreshToken.findOneAndUpdate;
  const origRefreshUpdateOne = RefreshToken.updateOne;
  const origRefreshUpdateMany = RefreshToken.updateMany;
  const origRefreshMockFlag = (RefreshToken as any)._isMocked;
  const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  const origClient = (mongoose.connection as any).client;
  const origStartSession = mongoose.startSession;
  const origDateNow = Date.now;
  const origTrustProxy = env.TRUST_PROXY_HOPS;

  const passwordPlain = "BackendAuth#2026!";
  const passwordHash = await authService.hashPassword(passwordPlain);

  const emp1Id = new Types.ObjectId();
  const emp2Id = new Types.ObjectId();
  const usersByEmail = new Map<string, any>();
  const usersById = new Map<string, any>();

  const makeUser = (id: Types.ObjectId, name: string, email: string, role: "SALES" | "ADMIN") => {
    const doc = {
      _id: id,
      id: id.toString(),
      name,
      email,
      phone: null,
      passwordHash,
      role,
      isActive: true,
      mustChangePassword: false,
      save: async function () {
        return this;
      },
    };
    usersByEmail.set(email, doc);
    usersById.set(id.toString(), doc);
    return doc;
  };

  const emp1 = makeUser(emp1Id, "Active Employee", "active.emp@neuways.com", "SALES");
  const emp2 = makeUser(emp2Id, "Peer Admin", "peer.admin@neuways.com", "ADMIN");

  const refreshStore = new Map<string, any>();
  let forceTxFailure = false;
  let forceDbDown = false;

  User.findOne = ((query: any) => ({
    select: () => Promise.resolve(usersByEmail.get(String(query?.email || "").toLowerCase()) || null),
  })) as any;

  User.findById = ((id: any) => ({
    select: () => ({
      lean: () =>
        forceDbDown
          ? Promise.reject(new Error("MongoServerSelectionError: Server selection timed out"))
          : Promise.resolve(usersById.get(String(id || "")) || null),
      then: (resolve: any, reject: any) =>
        (forceDbDown
          ? Promise.reject(new Error("MongoServerSelectionError: Server selection timed out"))
          : Promise.resolve(usersById.get(String(id || "")) || null)
        ).then(resolve, reject),
    }),
  })) as any;

  Object.defineProperty(mongoose.connection, "readyState", {
    get: () => (forceDbDown ? 0 : 1),
    configurable: true,
  });
  (mongoose.connection as any).client = {
    topology: { description: { type: "ReplicaSetWithPrimary" } },
  };
  mongoose.startSession = (async () => ({
    withTransaction: async (fn: any) => {
      if (forceTxFailure) {
        throw new Error("MongoTransactionError: transient write conflict");
      }
      return fn({ id: "mock-tx-session" });
    },
    endSession: async () => {},
  })) as any;

  (RefreshToken as any)._isMocked = true;
  RefreshToken.create = (async (docOrArr: any) => {
    const docs = Array.isArray(docOrArr) ? docOrArr : [docOrArr];
    for (const d of docs) {
      const rec = {
        _id: new Types.ObjectId(),
        ...d,
        revokedAt: d.revokedAt ?? null,
        revokedReason: d.revokedReason ?? null,
        createdAt: d.createdAt ?? new Date(Date.now()),
      };
      refreshStore.set(rec.tokenHash, rec);
    }
    return docs[0];
  }) as any;

  RefreshToken.findOne = (async (filter: any) => {
    if (forceDbDown) {
      throw new Error("MongoServerSelectionError: connection closed");
    }
    if (filter?.tokenHash) {
      return refreshStore.get(filter.tokenHash) || null;
    }
    return null;
  }) as any;

  RefreshToken.findById = ((id: any) => ({
    session: async () =>
      Array.from(refreshStore.values()).find((r) => r._id.toString() === String(id)) || null,
  })) as any;

  RefreshToken.findOneAndUpdate = (async (filter: any, update: any) => {
    const rec = Array.from(refreshStore.values()).find(
      (r) =>
        r._id.toString() === String(filter._id) &&
        r.revokedAt === null &&
        r.expiresAt.getTime() > filter.expiresAt.$gt.getTime(),
    );
    if (!rec) return null;
    if (update?.$set) Object.assign(rec, update.$set);
    return rec;
  }) as any;

  RefreshToken.updateOne = (async (filter: any, update: any) => {
    for (const rec of refreshStore.values()) {
      if (filter?.tokenHash && rec.tokenHash === filter.tokenHash && rec.revokedAt === null) {
        if (update?.$set) Object.assign(rec, update.$set);
      }
    }
    return { modifiedCount: 1 } as any;
  }) as any;

  RefreshToken.updateMany = (async (filter: any, update: any) => {
    let modified = 0;
    for (const rec of refreshStore.values()) {
      const matchFamily = !filter?.familyId || rec.familyId === filter.familyId;
      const matchUser = !filter?.userId || String(rec.userId) === String(filter.userId);
      const matchUnrevoked = filter?.revokedAt === undefined || rec.revokedAt === filter.revokedAt;
      if (matchFamily && matchUser && matchUnrevoked) {
        if (update?.$set) Object.assign(rec, update.$set);
        modified++;
      }
    }
    return { modifiedCount: modified } as any;
  }) as any;

  const servers: http.Server[] = [];
  const startApp = async () => {
    const app = createApp();
    return new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => {
        const addr = s.address() as { port: number };
        servers.push(s);
        resolve({ server: s, baseUrl: `http://127.0.0.1:${addr.port}` });
      });
    });
  };

  let fakeNowMs = origDateNow();
  Date.now = () => fakeNowMs;

  try {
    (env as any).TRUST_PROXY_HOPS = 1;
    const { baseUrl } = await startApp();
    const T0 = fakeNowMs;

    // -----------------------------------------------------------------------
    // GROUP A: Session Lifetime (01 - 12)
    // -----------------------------------------------------------------------
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp1.email, password: passwordPlain }),
    });
    const loginBody = (await loginRes.json()) as any;
    const loginCookies = extractCookiesFromResponse(loginRes);
    let sessionCookie = loginCookies.get("nueways_session")!;
    let refreshCookie = loginCookies.get("nueways_refresh")!;

    check(
      loginRes.status === 200 && Boolean(loginBody?.data?.token) && Boolean(refreshCookie?.value),
      "01. Employee logs in successfully with access JWT and refresh cookie",
    );

    const refreshMaxAge0 = extractMaxAgeSeconds(refreshCookie.raw)!;
    const sessionMaxAge0 = extractMaxAgeSeconds(sessionCookie.raw)!;
    check(
      Math.abs(refreshMaxAge0 - 30 * 86400) <= 5 && Math.abs(sessionMaxAge0 - 15 * 60) <= 5,
      "33a. Initial refresh cookie matches 30-day inactivity lifetime and access cookie aligns with 15-minute JWT lifetime",
    );

    // 02. Access token expires after 15m -> /auth/me returns 401 without clearing refresh cookie
    fakeNowMs = T0 + 16 * MIN_MS;
    const expiredMeRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: {
        Authorization: `Bearer ${loginBody.data.token}`,
        Cookie: `nueways_session=${sessionCookie.value}`,
      },
    });
    const expiredMeSetCookie = expiredMeRes.headers.get("set-cookie") || "";
    check(
      expiredMeRes.status === 401 && !expiredMeSetCookie.includes("Max-Age=0"),
      "02. Expired 15m access JWT returns 401 on /auth/me without clearing refresh cookie",
    );

    // 03. Valid refresh restores session
    const r0 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${refreshCookie.value}` },
    });
    const r0Cookies = extractCookiesFromResponse(r0);
    sessionCookie = r0Cookies.get("nueways_session")!;
    refreshCookie = r0Cookies.get("nueways_refresh")!;
    check(
      r0.status === 200 && Boolean(refreshCookie?.value),
      "03. Valid refresh token restores authentication and rotates token",
    );

    // 04, 05, 06, 07: Active employee refreshes on Day 7, Day 15, Day 30, Day 55 -> sliding extension works
    for (const [stepLabel, day] of [
      ["04. Active employee remains authenticated on Day 7", 7],
      ["05. Active employee remains authenticated on Day 15", 15],
      ["06. Active employee remains authenticated on Day 30", 30],
      ["07. Active employee remains authenticated on Day 55", 55],
    ] as const) {
      fakeNowMs = T0 + day * DAY_MS;
      const rDay = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { Cookie: `nueways_refresh=${refreshCookie.value}` },
      });
      const rDayCookies = extractCookiesFromResponse(rDay);
      sessionCookie = rDayCookies.get("nueways_session")!;
      refreshCookie = rDayCookies.get("nueways_refresh")!;
      const recHash = crypto.createHash("sha256").update(refreshCookie.value).digest("hex");
      const rec = refreshStore.get(recHash);
      const expectedExpiryMs = Math.min(fakeNowMs + 30 * DAY_MS, T0 + 90 * DAY_MS);
      check(
        rDay.status === 200 && Math.abs(rec.expiresAt.getTime() - expectedExpiryMs) <= 2000,
        `${stepLabel} (sliding expiry extended to Day ${day + 30})`,
      );
    }

    // 09 & 33b: Day 75 refresh caps expiry at Day 90 (15 days remaining, NOT Day 105)
    fakeNowMs = T0 + 75 * DAY_MS;
    const rDay75 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${refreshCookie.value}` },
    });
    const r75Cookies = extractCookiesFromResponse(rDay75);
    sessionCookie = r75Cookies.get("nueways_session")!;
    refreshCookie = r75Cookies.get("nueways_refresh")!;
    const r75Hash = crypto.createHash("sha256").update(refreshCookie.value).digest("hex");
    const r75Rec = refreshStore.get(r75Hash);
    const maxAge75 = extractMaxAgeSeconds(refreshCookie.raw)!;
    const sessionMaxAge75 = extractMaxAgeSeconds(sessionCookie.raw)!;
    check(
      rDay75.status === 200 &&
        Math.abs(r75Rec.expiresAt.getTime() - (T0 + 90 * DAY_MS)) <= 2000 &&
        Math.abs(maxAge75 - 15 * 86400) <= 5 &&
        Math.abs(sessionMaxAge75 - 15 * 60) <= 5,
      "09 & 33b. Absolute 90-day cap clamps refresh DB expiry and cookie Max-Age to remaining 15 days while access cookie stays aligned to 15-minute JWT",
    );

    // 10. Past Day 90 -> refresh rejected (cannot extend beyond 90d absolute limit)
    fakeNowMs = T0 + 90 * DAY_MS + 1000;
    const rPast90 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${refreshCookie.value}` },
    });
    check(
      rPast90.status === 401,
      "10. Refresh cannot extend session beyond 90-day absolute lifetime (HTTP 401)",
    );

    // 08 & 11. Inactive session expires after 30 days of inactivity
    fakeNowMs = origDateNow();
    const T_inact = fakeNowMs;
    const inactLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp1.email, password: passwordPlain }),
    });
    const inactCookie = extractCookiesFromResponse(inactLogin).get("nueways_refresh")!.value;
    fakeNowMs = T_inact + 31 * DAY_MS;
    const inactRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${inactCookie}` },
    });
    check(
      inactRefresh.status === 401,
      "08 & 11. Inactive refresh session expires after 30 days (HTTP 401)",
    );

    // 12. Legacy 7-day refresh token without sessionStartedAt / absoluteExpiresAt remains compatible
    fakeNowMs = origDateNow();
    const legacyRaw = "legacy_refresh_token_no_metadata_123456";
    const legacyHash = crypto.createHash("sha256").update(legacyRaw).digest("hex");
    refreshStore.set(legacyHash, {
      _id: new Types.ObjectId(),
      userId: emp1._id,
      familyId: "legacy-family-1",
      tokenHash: legacyHash,
      expiresAt: new Date(fakeNowMs + 3 * DAY_MS), // 3 days left on old 7d session
      createdAt: new Date(fakeNowMs - 4 * DAY_MS),
      revokedAt: null,
      revokedReason: null,
      skipPasswordChange: false,
    });
    const legacyRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${legacyRaw}` },
    });
    const legacyNewCookie = extractCookiesFromResponse(legacyRes).get("nueways_refresh")!.value;
    const legacyNewRec = refreshStore.get(
      crypto.createHash("sha256").update(legacyNewCookie).digest("hex"),
    );
    check(
      legacyRes.status === 200 &&
        legacyNewRec.familyId === "legacy-family-1" &&
        legacyNewRec.sessionStartedAt === undefined &&
        legacyNewRec.expiresAt.getTime() > fakeNowMs + 25 * DAY_MS &&
        legacyNewRec.absoluteExpiresAt.getTime() <= (fakeNowMs - 4 * DAY_MS) + 83 * DAY_MS + 1000,
      "12. Existing valid legacy 7d session refreshes seamlessly with bounded absolute cap without inventing sessionStartedAt",
    );

    // -----------------------------------------------------------------------
    // GROUP B & C: Concurrency, Multi-Device, Reuse Detection & Revocation
    // -----------------------------------------------------------------------
    // 25. Concurrent in-flight refresh requests with SAME token coalesce without false REUSE_DETECTED
    const concLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp1.email, password: passwordPlain }),
    });
    const concCookie = extractCookiesFromResponse(concLogin).get("nueways_refresh")!.value;
    const [conc1, conc2, conc3] = await Promise.all([
      authService.refreshSession(concCookie),
      authService.refreshSession(concCookie),
      authService.refreshSession(concCookie),
    ]);
    const rotatedValidHash = crypto.createHash("sha256").update(conc1.refreshToken!).digest("hex");
    const rotatedRec = refreshStore.get(rotatedValidHash);
    check(
      conc1.refreshToken === conc2.refreshToken &&
        conc2.refreshToken === conc3.refreshToken &&
        rotatedRec?.revokedAt === null,
      "25. Concurrent in-flight refresh requests coalesce safely with single rotation and zero false REUSE_DETECTED",
    );

    // 16a. Replay strictly WITHIN the 10s concurrent race window returns 409 RefreshConflict without revoking winner
    const conflictRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${concCookie}` },
    });
    check(
      conflictRes.status === 409 && rotatedRec.revokedAt === null,
      "16a. Replay within 10s race window returns 409 RefreshConflict and preserves winning session",
    );

    // 16. Post-rotation replay OUTSIDE the 10s race window MUST still trigger REUSE_DETECTED and revoke family
    fakeNowMs += 15_000;
    const replayRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${concCookie}` },
    });
    check(
      replayRes.status === 401 && rotatedRec.revokedReason === "REUSE_DETECTED",
      "16. Post-rotation token replay outside race window is rejected (401) and revokes entire session family (REUSE_DETECTED)",
    );

    // 17 & 26 & 35. Multi-device isolation: logout on Device A does NOT affect Device B or Peer Employee
    const devA = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp1.email, password: passwordPlain }),
    });
    const devB = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp1.email, password: passwordPlain }),
    });
    const peerLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp2.email, password: passwordPlain }),
    });
    const devACookie = extractCookiesFromResponse(devA).get("nueways_refresh")!.value;
    const devBCookie = extractCookiesFromResponse(devB).get("nueways_refresh")!.value;
    const peerCookie = extractCookiesFromResponse(peerLogin).get("nueways_refresh")!.value;

    const logoutA = await fetch(`${baseUrl}/api/v1/auth/logout`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${devACookie}` },
    });
    const devAAfterLogout = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${devACookie}` },
    });
    const devBAfterLogout = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${devBCookie}` },
    });
    const peerAfterLogout = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${peerCookie}` },
    });
    check(
      logoutA.status === 200 &&
        devAAfterLogout.status === 401 &&
        devBAfterLogout.status === 200 &&
        peerAfterLogout.status === 200,
      "17, 26 & 35. Explicit logout revokes only Device A while preserving Device B and unrelated employees",
    );

    // 19. Password change revokes all active refresh sessions for emp1
    const devBCookie2 = extractCookiesFromResponse(devBAfterLogout).get("nueways_refresh")!.value;
    await authService.changePassword(emp1.id, {
      oldPassword: passwordPlain,
      newPassword: "NewStrongPassword#2026!",
    });
    const devBAfterPwdChange = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${devBCookie2}` },
    });
    const peerCookie2 = extractCookiesFromResponse(peerAfterLogout).get("nueways_refresh")!.value;
    const peerAfterEmp1PwdChange = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${peerCookie2}` },
    });
    check(
      devBAfterPwdChange.status === 401 && peerAfterEmp1PwdChange.status === 200,
      "19. Password change revokes all active sessions of that user without affecting other users",
    );

    // 18. Deactivated employee cannot refresh or verify session
    const peerCookie3 = extractCookiesFromResponse(peerAfterEmp1PwdChange).get("nueways_refresh")!.value;
    emp2.isActive = false;
    const deactRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${peerCookie3}` },
    });
    check(deactRefresh.status === 401, "18. Deactivated employee is rejected on refresh (401)");
    emp2.isActive = true;

    // -----------------------------------------------------------------------
    // GROUP D: Failure Recovery & Restart (30, 31, 32, 34)
    // -----------------------------------------------------------------------
    const recLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp2.email, password: passwordPlain }),
    });
    const recRefreshCookie = extractCookiesFromResponse(recLogin).get("nueways_refresh")!.value;
    const recSessCookie = extractCookiesFromResponse(recLogin).get("nueways_session")!.value;

    // 29. HTTP 429 on /auth/me preserves valid session cookies and refresh state
    const expressMod = (await import("express")).default;
    const app429 = expressMod();
    app429.use(expressMod.json());
    app429.use("/api/v1/auth", createAuthRouter({ maxSessionVerifyPerUser: 2 }));
    const srv429 = await new Promise<{ server: http.Server; baseUrl: string }>((resolve) => {
      const s = app429.listen(0, "127.0.0.1", () => {
        const addr = s.address() as { port: number };
        servers.push(s);
        resolve({ server: s, baseUrl: `http://127.0.0.1:${addr.port}` });
      });
    });
    const login429 = await fetch(`${srv429.baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emp2.email, password: passwordPlain }),
    });
    const login429Json = (await login429.json()) as any;
    const login429Cookies = extractCookiesFromResponse(login429);
    const r429_1 = await fetch(`${srv429.baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${login429Json.data.token}` },
    });
    const r429_2 = await fetch(`${srv429.baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${login429Json.data.token}` },
    });
    const r429_3 = await fetch(`${srv429.baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${login429Json.data.token}` },
    });
    const refreshAfter429 = await fetch(`${srv429.baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${login429Cookies.get("nueways_refresh")!.value}` },
    });
    check(
      r429_1.status === 200 &&
        r429_2.status === 200 &&
        r429_3.status === 429 &&
        !(r429_3.headers.get("set-cookie") || "").includes("Max-Age=0") &&
        refreshAfter429.status === 200,
      "29. HTTP 429 preserves valid session cookies and allows refresh recovery without logout",
    );

    // 30. Temporary DB failure returns 503 without clearing cookies or revoking refresh token
    forceDbDown = true;
    const dbDownMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Cookie: `nueways_session=${recSessCookie}` },
    });
    const dbDownRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${recRefreshCookie}` },
    });
    forceDbDown = false;
    check(
      dbDownMe.status === 503 &&
        dbDownRefresh.status === 503 &&
        !(dbDownRefresh.headers.get("set-cookie") || "").includes("Max-Age=0"),
      "30. Temporary DB failure returns 503 without clearing cookies or invalidating refresh session",
    );

    // 32. Transaction failure during rotation leaves refresh token intact (revokedAt === null)
    forceTxFailure = true;
    const txFailRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${recRefreshCookie}` },
    });
    forceTxFailure = false;
    const txFailRec = refreshStore.get(
      crypto.createHash("sha256").update(recRefreshCookie).digest("hex"),
    );
    const txFailBody = (await txFailRes.json()) as any;
    check(
      txFailRes.status === 503 &&
        txFailBody?.error === "DatabaseUnavailable" &&
        !(txFailRes.headers.get("set-cookie") || "").includes("Max-Age=0") &&
        txFailRec.revokedAt === null,
      "32. Refresh rotation transaction failure returns 503 DatabaseUnavailable without clearing cookies and leaves refresh token unrevoked",
    );

    // 31 & 34. Backend restart & browser restart simulation restores DB-backed session via cookie
    const restarted = await startApp();
    const postRestartRefresh = await fetch(`${restarted.baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { Cookie: `nueways_refresh=${recRefreshCookie}` },
    });
    const postRestartCookies = extractCookiesFromResponse(postRestartRefresh);
    const postRestartMe = await fetch(`${restarted.baseUrl}/api/v1/auth/me`, {
      headers: { Cookie: `nueways_session=${postRestartCookies.get("nueways_session")!.value}` },
    });
    check(
      postRestartRefresh.status === 200 && postRestartMe.status === 200,
      "31 & 34. Backend and browser restart simulation restores valid DB-backed session via persistent HttpOnly cookie",
    );

    console.log(`\nALL ${passed} SESSION LIFETIME & CONCURRENCY ASSERTIONS PASSED.`);
  } finally {
    Date.now = origDateNow;
    User.findOne = origUserFindOne;
    User.findById = origUserFindById;
    RefreshToken.create = origRefreshCreate;
    RefreshToken.findOne = origRefreshFindOne;
    RefreshToken.findById = origRefreshFindById;
    RefreshToken.findOneAndUpdate = origRefreshFindOneAndUpdate;
    RefreshToken.updateOne = origRefreshUpdateOne;
    RefreshToken.updateMany = origRefreshUpdateMany;
    (RefreshToken as any)._isMocked = origRefreshMockFlag;
    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, "readyState", origReadyStateDesc);
    }
    (mongoose.connection as any).client = origClient;
    mongoose.startSession = origStartSession;
    (env as any).TRUST_PROXY_HOPS = origTrustProxy;

    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  }
}

runTests().catch((err) => {
  console.error("Session lifetime & concurrency suite failed:", err);
  process.exit(1);
});
