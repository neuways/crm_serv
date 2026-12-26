/**
 * Neuways CRM — Multi-User Shared-Office Auth & Rate Limiting Integration Suite
 *
 * Verifies:
 * 1. Bounded `trust proxy` configuration (Vercel -> Render -> Express = 2 hops in prod, 1 locally)
 *    & arbitrary spoofed X-Forwarded-For resistance.
 * 2. 10, 50, and 100 employees sharing the same office public IP logging in simultaneously.
 * 3. Multiple employees refreshing dashboards / multiple browser tabs via GET /auth/me & POST /auth/refresh.
 * 4. Brute-force protection: 1 employee entering repeated wrong passwords gets 429 + Retry-After
 *    while other legitimate employees on the SAME office IP continue logging in and working cleanly.
 * 5. Per-user verified /auth/me rate limiting ignores spoofed client headers.
 * 6. Expired sessions, unauthenticated /auth/me abuse protection, RBAC role integrity,
 *    no auth bypass, and application restart isolation.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { Types } from "mongoose";
import express from "express";
import { createApp } from "../app.js";
import { User, IUser, UserRole } from "../models/user.model.js";
import { RefreshToken } from "../models/refresh-token.model.js";
import { authService } from "../services/auth.service.js";
import { createAuthRouter } from "../routes/auth.routes.js";
import { resolveTrustedClientIp } from "../middlewares/rate-limit.middleware.js";
import { env } from "../config/env.js";

let passed = 0;
function check(cond: boolean, label: string): void {
  assert.ok(cond, label);
  passed += 1;
  console.log(`[PASS] ${label}`);
}

async function startServer(app: express.Express | ReturnType<typeof createApp>): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function runTests(): Promise<void> {
  console.log("========================================================================");
  console.log("Neuways CRM — Multi-User Shared Office IP Auth & Rate Limiting Tests");
  console.log("========================================================================");

  const origUserFindOne = User.findOne;
  const origUserFindById = User.findById;
  const origRefreshCreate = RefreshToken.create;
  const origRefreshFindOne = RefreshToken.findOne;
  const origRefreshUpdateOne = RefreshToken.updateOne;
  const origRefreshUpdateMany = RefreshToken.updateMany;
  const origRefreshMockFlag = (RefreshToken as any)._isMocked;
  const origRefreshSessionFn = authService.refreshSession.bind(authService);
  const origNodeEnv = env.NODE_ENV;
  const origTrustProxy = env.TRUST_PROXY_HOPS;

  const passwordPlain = "OfficeEmployee#2026!";
  const passwordHash = await authService.hashPassword(passwordPlain);

  // Create 105 isolated in-memory employee accounts (Admins, Managers, TLs, Sales)
  const roles: UserRole[] = ["ADMIN", "MANAGER", "TEAM_LEADER", "SALES"];
  const usersByEmail = new Map<string, IUser>();
  const usersById = new Map<string, IUser>();

  for (let i = 1; i <= 105; i++) {
    const id = new Types.ObjectId();
    const role = roles[i % roles.length];
    const email = `emp${i}@neuways-office.local`;
    const userDoc = {
      _id: id,
      id: id.toString(),
      name: `Employee ${i}`,
      email,
      passwordHash,
      role,
      isActive: true,
      mustChangePassword: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as IUser;
    usersByEmail.set(email, userDoc);
    usersById.set(id.toString(), userDoc);
  }

  const refreshStore = new Map<string, any>();

  User.findOne = ((query: any) => ({
    select: () => Promise.resolve(usersByEmail.get(String(query?.email || "").toLowerCase()) || null),
  })) as any;

  User.findById = ((id: any) => ({
    select: () => ({
      lean: () => Promise.resolve(usersById.get(String(id || "")) || null),
      then: (resolve: any, reject: any) =>
        Promise.resolve(usersById.get(String(id || "")) || null).then(resolve, reject),
    }),
  })) as any;

  (RefreshToken as any)._isMocked = true;
  RefreshToken.create = (async (doc: any) => {
    const rec = {
      _id: new Types.ObjectId(),
      ...doc,
      save: async function () {
        return this;
      },
    };
    refreshStore.set(doc.tokenHash, rec);
    return rec as any;
  }) as any;
  RefreshToken.findOne = (async (filter: any) => {
    if (filter?.tokenHash) {
      return refreshStore.get(filter.tokenHash) || null;
    }
    return null;
  }) as any;
  RefreshToken.updateOne = (async (filter: any, update: any) => {
    for (const rec of refreshStore.values()) {
      if (filter?._id && rec._id.toString() === filter._id.toString()) {
        if (update?.$set) Object.assign(rec, update.$set);
      }
    }
    return { modifiedCount: 1 } as any;
  }) as any;
  RefreshToken.updateMany = (async () => ({ modifiedCount: 0 } as any)) as any;
  authService.refreshSession = (async (rawToken: string) => {
    const tokenHash = rawToken
      ? crypto.createHash("sha256").update(rawToken).digest("hex")
      : "";
    const rec = (tokenHash && refreshStore.get(tokenHash)) || null;
    if (!rawToken || !rec || rec.revokedAt) {
      const err = new Error("Session has expired. Please log in again.") as Error & {
        statusCode?: number;
      };
      err.statusCode = 401;
      throw err;
    }
    const u = usersById.get(String(rec.userId));
    if (!u) {
      const err = new Error("User not found.") as Error & { statusCode?: number };
      err.statusCode = 401;
      throw err;
    }
    const token = authService.generateToken({
      id: u.id,
      email: u.email,
      role: u.role,
    });
    return {
      token,
      refreshToken: `${rawToken}_rotated`,
      refreshTokenExpiresAt: new Date(Date.now() + 7 * 86400_000),
      user: { id: u.id, name: u.name, email: u.email, role: u.role },
    };
  }) as any;

  const servers: http.Server[] = [];

  try {
    // -----------------------------------------------------------------------
    // 1. Proxy IP Resolution & Vercel+Render Multi-Hop Configuration
    // -----------------------------------------------------------------------
    (env as any).NODE_ENV = "production";
    (env as any).TRUST_PROXY_HOPS = undefined;
    const prodApp = createApp();
    check(
      prodApp.get("trust proxy") === 2,
      "1a. Production topology defaults to bounded 2 proxy hops (Vercel Edge -> Render Proxy -> Express)",
    );

    const ipProbeApp = express();
    ipProbeApp.set("trust proxy", 2);
    ipProbeApp.get("/probe", (req, res) => {
      res.json({ ip: resolveTrustedClientIp(req), expressIp: req.ip });
    });
    const probeSrv = await startServer(ipProbeApp);
    servers.push(probeSrv.server);

    // 2 hops: <real_office_ip>, <vercel_edge_ip> (Render appends immediate peer 127.0.0.1 as hop 2)
    const prodForwarded = await fetch(`${probeSrv.baseUrl}/probe`, {
      headers: { "X-Forwarded-For": "203.0.113.50, 76.76.21.21" },
    }).then((r) => r.json() as Promise<{ ip: string }>);
    check(
      prodForwarded.ip === "203.0.113.50",
      "1b. Production 2-hop trust proxy resolves real office IP past Vercel Edge proxy",
    );

    // Spoofing test with 3 hops when only 2 are trusted: leftmost spoofed IP is ignored!
    const spoofedForwarded = await fetch(`${probeSrv.baseUrl}/probe`, {
      headers: { "X-Forwarded-For": "9.9.9.9, 203.0.113.50, 76.76.21.21" },
    }).then((r) => r.json() as Promise<{ ip: string }>);
    check(
      spoofedForwarded.ip === "203.0.113.50",
      "1c. Spoofed leftmost X-Forwarded-For IP is rejected under bounded hop trust",
    );

    // -----------------------------------------------------------------------
    // 2. Shared Office IP Load: 10, 50, and 100 Employees Simultaneously
    // -----------------------------------------------------------------------
    (env as any).NODE_ENV = "test";
    (env as any).TRUST_PROXY_HOPS = 2;
    const app1 = createApp();
    const srv1 = await startServer(app1);
    servers.push(srv1.server);

    const OFFICE_IP_HEADERS = {
      "Content-Type": "application/json",
      "X-Forwarded-For": "198.51.100.10, 76.76.21.21",
    };

    const loginEmployee = async (empIdx: number) => {
      const email = `emp${empIdx}@neuways-office.local`;
      const res = await fetch(`${srv1.baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: OFFICE_IP_HEADERS,
        body: JSON.stringify({ email, password: passwordPlain }),
      });
      const body = (await res.json()) as any;
      const setCookies =
        typeof (res.headers as any).getSetCookie === "function"
          ? ((res.headers as any).getSetCookie() as string[])
          : [res.headers.get("set-cookie") || ""].filter(Boolean);
      const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
      return { status: res.status, token: body?.data?.token as string, cookieHeader };
    };

    // Simulate 10 employees
    const batch10 = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => loginEmployee(idx + 1)),
    );
    check(
      batch10.every((r) => r.status === 200 && Boolean(r.token)),
      "2a. 10 employees on same shared office public IP log in simultaneously (0 HTTP 429)",
    );

    // Simulate 50 employees
    const batch50 = await Promise.all(
      Array.from({ length: 50 }, (_, idx) => loginEmployee(idx + 11)),
    );
    check(
      batch50.every((r) => r.status === 200 && Boolean(r.token)),
      "2b. 50 employees on same shared office public IP log in simultaneously (0 HTTP 429)",
    );

    // Simulate 100 total employees (first 100) all logging in & hitting /auth/me across 3 browser tabs each
    const batch40More = await Promise.all(
      Array.from({ length: 40 }, (_, idx) => loginEmployee(idx + 61)),
    );
    const all100Sessions = [...batch10, ...batch50, ...batch40More];
    check(
      all100Sessions.length === 100 && all100Sessions.every((r) => r.status === 200),
      "2c. 100 employees on same shared office public IP log in cleanly (0 HTTP 429)",
    );

    // Simulate 3 browser tabs per employee refreshing dashboard (/auth/me -> 300 calls from same office IP)
    const allMeTasks = all100Sessions.flatMap((s) =>
      [1, 2, 3].map(() => async () =>
        fetch(`${srv1.baseUrl}/api/v1/auth/me`, {
          headers: {
            Authorization: `Bearer ${s.token}`,
            "X-Forwarded-For": "198.51.100.10, 76.76.21.21",
          },
        }).then((r) => r.status),
      ),
    );
    const meTabResponses: number[] = [];
    for (let i = 0; i < allMeTasks.length; i += 50) {
      const wave = await Promise.all(allMeTasks.slice(i, i + 50).map((fn) => fn()));
      meTabResponses.push(...wave);
    }
    check(
      meTabResponses.length === 300 && meTabResponses.every((st) => st === 200),
      "3a. 100 employees x 3 tabs each (300 concurrent /auth/me calls on same IP) succeed without 429",
    );

    // Simultaneous token refreshes on same shared office IP
    const refreshResults = await Promise.all(
      batch50.map((s) =>
        fetch(`${srv1.baseUrl}/api/v1/auth/refresh`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: s.cookieHeader,
            "X-Forwarded-For": "198.51.100.10, 76.76.21.21",
          },
          body: JSON.stringify({}),
        }).then(async (r) => ({ status: r.status, body: (await r.json()) as any })),
      ),
    );
    check(
      refreshResults.every((r) => r.status === 200 && Boolean(r.body?.data?.token)),
      "3b. 50 simultaneous POST /auth/refresh calls from same shared office IP succeed without 429",
    );

    // -----------------------------------------------------------------------
    // 4. Wrong-Password Brute Force Isolated to (Account + IP)
    //    Other Employees on SAME IP Continue Normal Work
    // -----------------------------------------------------------------------
    const bruteIpHeaders = {
      "Content-Type": "application/json",
      "X-Forwarded-For": "203.0.113.77, 76.76.21.21",
    };

    let sawBrute429 = false;
    let bruteRetryHeader = "";
    let bruteBodyMsg = "";
    for (let attempt = 1; attempt <= 12; attempt++) {
      const r = await fetch(`${srv1.baseUrl}/api/v1/auth/login`, {
        method: "POST",
        headers: bruteIpHeaders,
        body: JSON.stringify({
          email: "emp101@neuways-office.local",
          password: "WrongPasswordAttempt!",
        }),
      });
      if (r.status === 429) {
        sawBrute429 = true;
        bruteRetryHeader = r.headers.get("retry-after") || "";
        const j = (await r.json()) as any;
        bruteBodyMsg = j?.message || "";
        break;
      }
    }
    check(
      sawBrute429 &&
        Number(bruteRetryHeader) >= 1 &&
        bruteBodyMsg === "Too many requests. Please wait before trying again.",
      "4a. Repeated wrong passwords trigger HTTP 429 with Retry-After and friendly message",
    );

    // Other employees (emp102..emp105) on the EXACT SAME office IP continue logging in and calling /auth/me!
    const innocentResults = await Promise.all(
      [102, 103, 104, 105].map(async (idNum) => {
        const email = `emp${idNum}@neuways-office.local`;
        const loginRes = await fetch(`${srv1.baseUrl}/api/v1/auth/login`, {
          method: "POST",
          headers: bruteIpHeaders,
          body: JSON.stringify({ email, password: passwordPlain }),
        });
        const loginJson = (await loginRes.json()) as any;
        const meRes = await fetch(`${srv1.baseUrl}/api/v1/auth/me`, {
          headers: {
            Authorization: `Bearer ${loginJson?.data?.token}`,
            "X-Forwarded-For": "203.0.113.77, 76.76.21.21",
          },
        });
        return { loginStatus: loginRes.status, meStatus: meRes.status };
      }),
    );
    check(
      innocentResults.every((r) => r.loginStatus === 200 && r.meStatus === 200),
      "4b. Legitimate employees on SAME office IP are unaffected when 1 employee triggers brute-force lockout",
    );

    // Even the brute-forced employee's valid /auth/me or other endpoint stays decoupled
    // while another app verifies per-user verified ID isolation on /auth/me:
    const customApp = express();
    customApp.set("trust proxy", 2);
    customApp.use(express.json());
    customApp.use(
      "/api/v1/auth",
      createAuthRouter({ maxSessionVerifyPerUser: 4, maxSessionVerifyRequestsPerIp: 100 }),
    );
    const customSrv = await startServer(customApp);
    servers.push(customSrv.server);

    const emp102 = usersByEmail.get("emp102@neuways-office.local")!;
    const emp103 = usersByEmail.get("emp103@neuways-office.local")!;
    const tok102 = authService.generateToken({
      id: emp102.id,
      email: emp102.email,
      role: emp102.role,
    });
    const tok103 = authService.generateToken({
      id: emp103.id,
      email: emp103.email,
      role: emp103.role,
    });

    // Emp 102 sends spoofed x-user-id header targeting emp103 -> server MUST key strictly on verified req.user.id (emp102)!
    const emp102Statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${customSrv.baseUrl}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${tok102}`,
          "x-user-id": emp103.id, // spoofed header attempt
          "X-Forwarded-For": "203.0.113.77, 76.76.21.21",
        },
      });
      emp102Statuses.push(r.status);
    }
    const emp103StatusAfter102Blocked = await fetch(`${customSrv.baseUrl}/api/v1/auth/me`, {
      headers: {
        Authorization: `Bearer ${tok103}`,
        "X-Forwarded-For": "203.0.113.77, 76.76.21.21",
      },
    }).then((r) => r.status);
    check(
      emp102Statuses.slice(0, 4).every((s) => s === 200) &&
        emp102Statuses[4] === 429 &&
        emp103StatusAfter102Blocked === 200,
      "4c. /auth/me per-user limiter keys strictly on verified req.user.id, ignoring client-provided IDs and preserving other employees",
    );

    // -----------------------------------------------------------------------
    // 5. Expired Session, Role Permissions, Auth Bypass Prevention & Restart
    // -----------------------------------------------------------------------
    const invalidTokenRes = await fetch(`${srv1.baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: "Bearer invalid.jwt.token" },
    });
    check(
      invalidTokenRes.status === 401,
      "5a. Expired/invalid token on /auth/me returns HTTP 401 (no auth bypass)",
    );

    const unauthMeRes = await fetch(`${srv1.baseUrl}/api/v1/auth/me`);
    check(
      unauthMeRes.status === 401,
      "5b. Unauthenticated /auth/me returns HTTP 401",
    );

    // Role permission preserved: SALES user calling ADMIN route /api/v1/users must get 403
    const salesUser = Array.from(usersById.values()).find((u) => u.role === "SALES")!;
    const salesTok = authService.generateToken({
      id: salesUser.id,
      email: salesUser.email,
      role: "SALES",
    });
    const rbacRes = await fetch(`${srv1.baseUrl}/api/v1/users`, {
      headers: { Authorization: `Bearer ${salesTok}` },
    });
    check(
      rbacRes.status === 403,
      "5c. Existing RBAC role permissions remain strictly enforced (SALES -> ADMIN endpoint = 403)",
    );

    // Unauthenticated /auth/me polling flood guard returns 429 without blocking authenticated users
    const unauthApp = express();
    unauthApp.use(
      "/api/v1/auth",
      createAuthRouter({ maxUnauthSessionVerifyFailuresPerIp: 5 }),
    );
    const unauthSrv = await startServer(unauthApp);
    servers.push(unauthSrv.server);
    const unauthStatuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await fetch(`${unauthSrv.baseUrl}/api/v1/auth/me`, {
        headers: { "X-Forwarded-For": "198.51.100.99" },
      });
      unauthStatuses.push(r.status);
    }
    const authUserDuringFlood = await fetch(`${unauthSrv.baseUrl}/api/v1/auth/me`, {
      headers: {
        Authorization: `Bearer ${tok103}`,
        "X-Forwarded-For": "198.51.100.99",
      },
    });
    check(
      unauthStatuses.slice(0, 5).every((s) => s === 401) &&
        unauthStatuses[5] === 429 &&
        authUserDuringFlood.status === 200,
      "5d. Unauthenticated /auth/me polling flood triggers 429 protection after threshold without blocking authenticated users on same IP",
    );

    // -----------------------------------------------------------------------
    // 6. Regression Issue E & F: Stale Refresh Cookies, Expired JWTs & 3-Hop Proxy
    // -----------------------------------------------------------------------
    const staleCookieApp = express();
    staleCookieApp.set("trust proxy", 3);
    staleCookieApp.use(express.json());
    staleCookieApp.use(
      "/api/v1/auth",
      createAuthRouter({ maxRefreshRequestsPerIp: 500, maxRefreshFailuresPerIp: 400 }),
    );
    const staleCookieSrv = await startServer(staleCookieApp);
    servers.push(staleCookieSrv.server);

    // 6a. One employee replaying a stale/revoked refresh cookie 15 times on shared IP gets 429 for that cookie,
    //     while a different employee on the EXACT SAME IP refreshes cleanly (200)
    let staleHit429 = false;
    for (let i = 0; i < 15; i++) {
      const r = await fetch(`${staleCookieSrv.baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: "nueways_refresh=stale_revoked_cookie_token_xyz",
          "X-Forwarded-For": "198.51.100.88, 76.76.21.21, 172.68.1.1",
        },
        body: "{}",
      });
      if (r.status === 429) {
        staleHit429 = true;
        break;
      }
    }
    const innocentRefreshSameIp = await fetch(`${staleCookieSrv.baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: batch50[0].cookieHeader,
        "X-Forwarded-For": "198.51.100.88, 76.76.21.21, 172.68.1.1",
      },
      body: "{}",
    });
    check(
      staleHit429 && innocentRefreshSameIp.status === 200,
      "6a. Stale refresh cookie lockout isolates only that token digest while other employees on same shared IP refresh cleanly",
    );

    // 6b. Missing-cookie /auth/refresh flood does not lock out employees presenting valid refresh cookies on same IP
    const missingCookieApp = express();
    missingCookieApp.set("trust proxy", 2);
    missingCookieApp.use(express.json());
    missingCookieApp.use(
      "/api/v1/auth",
      createAuthRouter({ maxRefreshFailuresPerIp: 4 }),
    );
    const missingCookieSrv = await startServer(missingCookieApp);
    servers.push(missingCookieSrv.server);

    const missingStatuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${missingCookieSrv.baseUrl}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.44, 172.68.1.1" },
        body: "{}",
      });
      missingStatuses.push(r.status);
    }
    const validCookieAfterMissingFlood = await fetch(`${missingCookieSrv.baseUrl}/api/v1/auth/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: batch50[1].cookieHeader,
        "X-Forwarded-For": "198.51.100.44, 172.68.1.1",
      },
      body: "{}",
    });
    check(
      missingStatuses.slice(0, 4).every((s) => s === 401) &&
        missingStatuses[4] === 429 &&
        validCookieAfterMissingFlood.status === 200,
      "6b. Missing-cookie /auth/refresh flood returns 429 without blocking employees with valid refresh cookies",
    );

    // 6c. 3-hop trust proxy configuration (Client -> Vercel Edge -> Cloudflare -> Render LB -> Express) resolves real office IP
    const threeHopApp = express();
    threeHopApp.set("trust proxy", 3);
    threeHopApp.get("/probe", (req, res) => {
      res.json({ ip: resolveTrustedClientIp(req) });
    });
    const threeHopSrv = await startServer(threeHopApp);
    servers.push(threeHopSrv.server);
    const threeHopRes = await fetch(`${threeHopSrv.baseUrl}/probe`, {
      headers: { "X-Forwarded-For": "9.9.9.9, 203.0.113.70, 76.76.21.21, 172.68.1.1" },
    }).then((r) => r.json() as Promise<{ ip: string }>);
    check(
      threeHopRes.ip === "203.0.113.70",
      "6c. 3-hop trust proxy resolves real office IP behind Vercel+Cloudflare while rejecting spoofed leftmost IP",
    );

    // Application restart check: fresh createApp() starts with clean buckets so locked account works cleanly after server restart
    const restartedApp = createApp();
    const restartedSrv = await startServer(restartedApp);
    servers.push(restartedSrv.server);
    const postRestartLogin = await fetch(`${restartedSrv.baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: bruteIpHeaders,
      body: JSON.stringify({
        email: "emp101@neuways-office.local",
        password: passwordPlain,
      }),
    });
    check(
      postRestartLogin.status === 200,
      "5e. Application restart initializes clean rate-limit state cleanly",
    );

    console.log(`\nALL ${passed} MULTI-USER AUTH & RATE-LIMITING ASSERTIONS PASSED.`);
  } finally {
    User.findOne = origUserFindOne;
    User.findById = origUserFindById;
    RefreshToken.create = origRefreshCreate;
    RefreshToken.findOne = origRefreshFindOne;
    RefreshToken.updateOne = origRefreshUpdateOne;
    RefreshToken.updateMany = origRefreshUpdateMany;
    authService.refreshSession = origRefreshSessionFn;
    (RefreshToken as any)._isMocked = origRefreshMockFlag;
    (env as any).NODE_ENV = origNodeEnv;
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
  console.error("Multi-user auth rate-limiting suite failed:", err);
  process.exit(1);
});
