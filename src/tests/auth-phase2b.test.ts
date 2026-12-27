/**
 * Phase 2B — Backend AUTH-04, AUTH-05, AUTH-08, AUTH-09 & AUTH-11 Regression Tests
 *
 * Covers B01–B15 using isolated in-memory Mongoose stubs (zero production DB access).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import mongoose, { Types } from 'mongoose';
import { createApp } from '../app.js';
import { env } from '../config/env.js';
import { User } from '../models/user.model.js';
import { RefreshToken } from '../models/refresh-token.model.js';
import {
  AuthService,
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  getAuthCookieOptions,
  getRefreshCookieOptions,
  getClearCookieOptions,
  getClearRefreshCookieOptions,
} from '../services/auth.service.js';
import {
  isAllowedOrigin,
  normalizeOrigin,
} from '../middlewares/auth.middleware.js';
import { isDatabaseError } from '../config/db.js';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

const run = async () => {
  let passed = 0;
  let failed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      passed += 1;
      console.log(`  PASS: ${name}`);
    } catch (err: any) {
      failed += 1;
      console.error(`  FAIL: ${name}\n    ${err?.stack || err}`);
    }
  };

  console.log('\n=== Phase 2B Backend AUTH-04/05/08/09 Suite ===\n');

  const origUserFindById = User.findById;
  const origRtFindOne = RefreshToken.findOne;
  const origRtFindById = RefreshToken.findById;
  const origRtFindOneAndUpdate = RefreshToken.findOneAndUpdate;
  const origRtUpdateOne = RefreshToken.updateOne;
  const origRtUpdateMany = RefreshToken.updateMany;
  const origRtCreate = RefreshToken.create;
  const origStartSession = mongoose.startSession;
  const origReadyState = mongoose.connection.readyState;
  const origClient = (mongoose.connection as any).client;
  const origFlagged = (RefreshToken as any)._isMocked;
  const origNodeEnv = env.NODE_ENV;
  const origClientOrigin = env.CLIENT_ORIGIN;
  const origCookieSameSite = env.COOKIE_SAME_SITE;
  const origCookieDomain = env.COOKIE_DOMAIN;

  let users = new Map<string, any>();
  let tokens: any[] = [];
  let forceCreateFail = false;
  let forceTxFailError: any = null;

  const resetStores = () => {
    users = new Map();
    tokens = [];
    forceCreateFail = false;
    forceTxFailError = null;
  };

  const wireMocks = () => {
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    (mongoose.connection as any).client = {
      topology: { description: { type: 'ReplicaSetWithPrimary' } },
    };
    (RefreshToken as any)._isMocked = true;

    mongoose.startSession = (async () => ({
      withTransaction: async (fn: any) => {
        if (forceTxFailError) throw forceTxFailError;
        const snap = tokens.map((t) => ({ ...t }));
        try {
          return await fn();
        } catch (err) {
          tokens = snap;
          throw err;
        }
      },
      endSession: async () => {},
    })) as any;

    User.findById = ((id: any) => {
      const find = () => users.get(String(id)) || null;
      const result: any = {
        select: () => ({
          lean: async () => find(),
          then: (resolve: any, reject: any) => Promise.resolve(find()).then(resolve, reject),
        }),
        then: (resolve: any, reject: any) => Promise.resolve(find()).then(resolve, reject),
      };
      return result;
    }) as any;

    RefreshToken.findOne = (async (filter: any) => {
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
      const idx = tokens.findIndex(
        (t) =>
          String(t._id) === String(filter._id) &&
          (filter.revokedAt === null ? t.revokedAt === null : true) &&
          (!filter.expiresAt?.$gt || t.expiresAt > filter.expiresAt.$gt)
      );
      if (idx < 0) return null;
      Object.assign(tokens[idx], update.$set || {});
      return tokens[idx];
    }) as any;

    RefreshToken.updateOne = (async (filter: any, update: any) => {
      const t = tokens.find(
        (x) =>
          (!filter.tokenHash || x.tokenHash === filter.tokenHash) &&
          (filter.revokedAt !== null || x.revokedAt === null)
      );
      if (t) Object.assign(t, update.$set || {});
      return { modifiedCount: t ? 1 : 0 };
    }) as any;

    RefreshToken.updateMany = (async (filter: any, update: any) => {
      let count = 0;
      for (const t of tokens) {
        const matchFam = !filter.familyId || t.familyId === filter.familyId;
        const matchUser = !filter.userId || String(t.userId) === String(filter.userId);
        const matchRev = filter.revokedAt !== null || t.revokedAt === null;
        if (matchFam && matchUser && matchRev) {
          Object.assign(t, update.$set || {});
          count += 1;
        }
      }
      return { modifiedCount: count };
    }) as any;

    RefreshToken.create = (async (docOrArr: any) => {
      if (forceCreateFail) {
        throw Object.assign(new Error('write failed'), { name: 'MongoNetworkError' });
      }
      const list = Array.isArray(docOrArr) ? docOrArr : [docOrArr];
      const created = list.map((d) => {
        const doc = {
          _id: new Types.ObjectId(),
          revokedAt: null,
          revokedReason: null,
          replacedByTokenHash: null,
          ...d,
        };
        tokens.push(doc);
        return doc;
      });
      return Array.isArray(docOrArr) ? created : created[0];
    }) as any;
  };

  const seedUser = async (svc: AuthService, opts?: { password?: string; mustChangePassword?: boolean; isActive?: boolean }) => {
    const uid = new Types.ObjectId();
    const passwordHash = await svc.hashPassword(opts?.password || 'TempPass123!');
    const doc: any = {
      _id: uid,
      name: 'Test Employee',
      email: 'phase2b@neuways.test',
      phone: null,
      role: 'SALES',
      isActive: opts?.isActive ?? true,
      mustChangePassword: opts?.mustChangePassword ?? false,
      passwordHash,
      save: async function () {
        users.set(uid.toString(), this);
        return this;
      },
    };
    users.set(uid.toString(), doc);
    const oldRaw = `old-${crypto.randomBytes(16).toString('hex')}`;
    const oldDoc: any = {
      _id: new Types.ObjectId(),
      userId: uid,
      familyId: crypto.randomUUID(),
      tokenHash: sha256(oldRaw),
      expiresAt: new Date(Date.now() + 30 * 86400_000),
      sessionStartedAt: new Date(),
      absoluteExpiresAt: new Date(Date.now() + 90 * 86400_000),
      revokedAt: null,
      revokedReason: null,
      replacedByTokenHash: null,
      skipPasswordChange: false,
    };
    tokens.push(oldDoc);
    return { uid, doc, oldRaw, oldDoc };
  };

  wireMocks();

  try {
    await test('B01-B03. Password change revokes old refresh token, clears mustChangePassword, and issues fresh valid session', async () => {
      resetStores();
      const svc = new AuthService();
      const { uid, doc, oldRaw, oldDoc } = await seedUser(svc, { mustChangePassword: true });

      const result = await svc.changePassword(
        uid.toString(),
        { oldPassword: 'TempPass123!', newPassword: 'NewPermanentPass456!' },
        { ipAddress: '127.0.0.1', userAgent: 'UnitTest' },
      );

      assert.equal(result.passwordChanged, true);
      assert.equal(result.sessionReissued, true);
      assert.ok(result.token && result.refreshToken);
      assert.equal(doc.mustChangePassword, false);
      assert.equal(oldDoc.revokedReason, 'PASSWORD_CHANGED');
      assert.ok(oldDoc.revokedAt instanceof Date);

      // Old refresh token MUST be rejected with 401
      await assert.rejects(
        () => svc.refreshSession(oldRaw),
        (err: any) => err.statusCode === 401 && err.errorCode === 'RefreshRevoked',
      );

      // Newly issued refresh token MUST work
      const next = await svc.refreshSession(result.refreshToken!);
      assert.ok(next.token && next.refreshToken);
    });

    await test('B04. When fresh session issuance fails after password save, reports requiresReauthentication without failing password update', async () => {
      resetStores();
      const svc = new AuthService();
      const { uid, doc, oldDoc } = await seedUser(svc);
      forceCreateFail = true;

      const result = await svc.changePassword(uid.toString(), {
        oldPassword: 'TempPass123!',
        newPassword: 'NewPermanentPass789!',
      });
      assert.equal(result.passwordChanged, true);
      assert.equal(result.sessionReissued, false);
      assert.equal(result.requiresReauthentication, true);
      assert.equal(result.token, undefined);
      assert.equal(doc.mustChangePassword, false);
      assert.equal(oldDoc.revokedReason, 'PASSWORD_CHANGED');
      forceCreateFail = false;
    });

    await test('B05. skipPasswordChange returns refreshTokenExpiresAt from active session and preserves DB mustChangePassword', async () => {
      resetStores();
      const svc = new AuthService();
      const { uid, doc, oldRaw, oldDoc } = await seedUser(svc, { mustChangePassword: true });

      const skipped = await svc.skipPasswordChange(uid.toString(), oldRaw);
      assert.ok(skipped.token);
      assert.equal(doc.mustChangePassword, true, 'DB flag must stay true on skip');
      assert.equal(oldDoc.skipPasswordChange, true);
      assert.equal(
        skipped.refreshTokenExpiresAt?.getTime(),
        oldDoc.expiresAt.getTime(),
        'Skip flow exposes active refresh session expiry for consistent cookie lifetime',
      );
    });

    await test('B06-B08. Production & localhost cookie options and clearing scope match identically', () => {
      (env as any).NODE_ENV = 'production';
      (env as any).COOKIE_SAME_SITE = undefined;
      (env as any).COOKIE_DOMAIN = undefined;

      const prodReq = {
        secure: false,
        headers: {
          'x-forwarded-proto': 'https, http',
          'x-forwarded-host': 'app.neuways.com, neuways-crm.onrender.com',
          origin: 'https://app.neuways.com',
        },
      } as any;

      const authSet = getAuthCookieOptions(prodReq);
      const authClear = getClearCookieOptions(prodReq);
      const refSet = getRefreshCookieOptions(prodReq);
      const refClear = getClearRefreshCookieOptions(prodReq);

      assert.equal(authSet.httpOnly, true);
      assert.equal(authSet.secure, true);
      assert.equal(authSet.sameSite, 'lax');
      assert.equal(authSet.path, authClear.path);
      assert.equal(authSet.secure, authClear.secure);
      assert.equal(authSet.sameSite, authClear.sameSite);
      assert.equal(refSet.path, REFRESH_COOKIE_PATH);
      assert.equal(refClear.path, REFRESH_COOKIE_PATH);
      assert.equal(refSet.secure, refClear.secure);

      const localReq = {
        secure: false,
        headers: { host: 'localhost:5000', origin: 'http://localhost:5173' },
      } as any;
      const localRef = getRefreshCookieOptions(localReq);
      assert.equal(localRef.secure, false);
      assert.equal(localRef.sameSite, 'lax');
      assert.equal(localRef.httpOnly, true);

      (env as any).NODE_ENV = origNodeEnv;
    });

    await test('B09-B10. Origin normalization handles trailing slashes and rejects null, wildcard, and untrusted origins', async () => {
      assert.equal(normalizeOrigin('https://CRM.Neuways.com/'), 'https://crm.neuways.com');
      assert.equal(normalizeOrigin('null'), null);
      assert.equal(normalizeOrigin('*'), null);
      assert.equal(normalizeOrigin('javascript:alert(1)'), null);

      (env as any).NODE_ENV = 'production';
      (env as any).CLIENT_ORIGIN = 'https://crm.neuways.com/, https://admin.neuways.com';
      assert.equal(isAllowedOrigin('https://crm.neuways.com'), true);
      assert.equal(isAllowedOrigin('https://admin.neuways.com/'), true);
      assert.equal(isAllowedOrigin('null'), false);
      assert.equal(isAllowedOrigin('https://evil-preview.vercel.app'), false);
      assert.equal(isAllowedOrigin('http://localhost:5173'), false);

      const app = createApp();
      const server = http.createServer(app);
      await new Promise<void>((r) => server.listen(0, r));
      const port = (server.address() as any).port;
      try {
        const resBad = await fetch(`http://127.0.0.1:${port}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: { Origin: 'https://evil.example', Cookie: `${REFRESH_COOKIE_NAME}=abc` },
        });
        assert.equal(resBad.status, 403);
      } finally {
        server.close();
        (env as any).NODE_ENV = origNodeEnv;
        (env as any).CLIENT_ORIGIN = origClientOrigin;
      }
    });

    await test('B11-B13. Transient MongoDB labels/codes classify as 503 DatabaseUnavailable without duplicating successors', async () => {
      resetStores();
      const svc = new AuthService();
      const { oldRaw } = await seedUser(svc);

      const writeConflictErr = Object.assign(new Error('Write conflict'), {
        code: 112,
        errorLabels: ['TransientTransactionError'],
      });
      const unknownCommitErr = Object.assign(new Error('Unknown commit'), {
        errorLabels: ['UnknownTransactionCommitResult'],
      });
      assert.equal(isDatabaseError(writeConflictErr), true);
      assert.equal(isDatabaseError(unknownCommitErr), true);
      assert.equal(isDatabaseError(new Error('Regular app bug')), false);

      forceTxFailError = writeConflictErr;
      await assert.rejects(
        () => svc.refreshSession(oldRaw),
        (err: any) => err.statusCode === 503 && err.errorCode === 'DatabaseUnavailable',
      );
      assert.equal(tokens.length, 1, 'Failed transaction must not create duplicate successor');
      assert.equal(tokens[0].revokedAt, null, 'Failed transaction must not revoke original token');
      forceTxFailError = null;
    });

    await test('B14-B15. Expired refresh session is rejected independently of TTL cleanup & valid rotation still works', async () => {
      resetStores();
      const svc = new AuthService();
      const { oldRaw, oldDoc } = await seedUser(svc);
      oldDoc.expiresAt = new Date(Date.now() - 1000);

      await assert.rejects(
        () => svc.refreshSession(oldRaw),
        (err: any) => err.statusCode === 401 && err.errorCode === 'RefreshExpired',
      );

      // Valid token rotates normally
      oldDoc.expiresAt = new Date(Date.now() + 86400_000);
      const rotated = await svc.refreshSession(oldRaw);
      assert.ok(rotated.token && rotated.refreshToken);
      assert.equal(tokens.length, 2);
      assert.equal(oldDoc.revokedReason, 'ROTATED');
    });
  } finally {
    User.findById = origUserFindById;
    RefreshToken.findOne = origRtFindOne;
    RefreshToken.findById = origRtFindById;
    RefreshToken.findOneAndUpdate = origRtFindOneAndUpdate;
    RefreshToken.updateOne = origRtUpdateOne;
    RefreshToken.updateMany = origRtUpdateMany;
    RefreshToken.create = origRtCreate;
    mongoose.startSession = origStartSession;
    (mongoose.connection as any).client = origClient;
    Object.defineProperty(mongoose.connection, 'readyState', { value: origReadyState, configurable: true });
    (RefreshToken as any)._isMocked = origFlagged;
    (env as any).NODE_ENV = origNodeEnv;
    (env as any).CLIENT_ORIGIN = origClientOrigin;
    (env as any).COOKIE_SAME_SITE = origCookieSameSite;
    (env as any).COOKIE_DOMAIN = origCookieDomain;
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
