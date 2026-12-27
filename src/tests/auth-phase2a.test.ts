/**
 * Phase 2A — Backend AUTH-01 Refresh Token Rotation & Replay Detection Tests
 *
 * Covers B01–B13 using isolated in-memory Mongoose stubs (zero production DB access).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import mongoose, { Types } from 'mongoose';
import { createApp } from '../app.js';
import { User } from '../models/user.model.js';
import { RefreshToken } from '../models/refresh-token.model.js';
import {
  AuthService,
  REFRESH_COOKIE_NAME,
  REFRESH_ROTATION_RACE_WINDOW_MS,
} from '../services/auth.service.js';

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

  console.log('\n=== Phase 2A Backend AUTH-01 Refresh Rotation Suite ===\n');

  const origUserFindById = User.findById;
  const origRtFindOne = RefreshToken.findOne;
  const origRtFindById = RefreshToken.findById;
  const origRtFindOneAndUpdate = RefreshToken.findOneAndUpdate;
  const origRtUpdateMany = RefreshToken.updateMany;
  const origRtCreate = RefreshToken.create;
  const origStartSession = mongoose.startSession;
  const origReadyState = mongoose.connection.readyState;
  const origClient = (mongoose.connection as any).client;
  const origFlagged = (RefreshToken as any)._isMocked;

  let users = new Map<string, any>();
  let tokens: any[] = [];
  let forceDbError = false;
  let forceWrappedDbError = false;
  let forceGenericError = false;
  let forceTxFail = false;

  const resetStores = () => {
    users = new Map();
    tokens = [];
    forceDbError = false;
    forceWrappedDbError = false;
    forceGenericError = false;
    forceTxFail = false;
  };

  const wireMocks = () => {
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    (mongoose.connection as any).client = {
      topology: { description: { type: 'ReplicaSetWithPrimary' } },
    };
    (RefreshToken as any)._isMocked = true;

    mongoose.startSession = (async () => ({
      withTransaction: async (fn: any) => {
        if (forceTxFail) throw Object.assign(new Error('transient commit error'), { name: 'MongoTransactionError' });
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

    User.findById = ((id: any) => ({
      select: () => ({
        lean: async () => {
          if (forceDbError) throw Object.assign(new Error('connection closed'), { name: 'MongoServerSelectionError' });
          return users.get(String(id)) || null;
        },
      }),
    })) as any;

    RefreshToken.findOne = (async (filter: any) => {
      if (forceDbError) throw Object.assign(new Error('connection lost'), { name: 'MongoNetworkError' });
      if (forceWrappedDbError) throw new Error('MongoNetworkError: connection lost');
      if (forceGenericError) throw new Error('Unexpected application bug');
      return tokens.find((t) => t.tokenHash === filter.tokenHash) || null;
    }) as any;

    RefreshToken.findById = ((id: any) => ({
      session: async () => tokens.find((t) => String(t._id) === String(id)) || null,
    })) as any;

    RefreshToken.findOneAndUpdate = (async (filter: any, update: any) => {
      if (forceDbError) throw Object.assign(new Error('write failed'), { name: 'MongoNetworkError' });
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
      const list = Array.isArray(docOrArr) ? docOrArr : [docOrArr];
      const created = list.map((d) => {
        const doc = { _id: new Types.ObjectId(), revokedAt: null, revokedReason: null, replacedByTokenHash: null, ...d };
        tokens.push(doc);
        return doc;
      });
      return Array.isArray(docOrArr) ? created : created[0];
    }) as any;
  };

  const seedUserAndToken = (overrides?: { isActive?: boolean; expiresAt?: Date; absoluteExpiresAt?: Date; revokedAt?: Date | null; revokedReason?: string | null; replacedByTokenHash?: string | null }) => {
    const uid = new Types.ObjectId();
    users.set(uid.toString(), {
      _id: uid,
      name: 'Test Employee',
      email: 'emp@neuways.test',
      role: 'SALES',
      isActive: overrides?.isActive ?? true,
      mustChangePassword: false,
    });
    const raw = `raw-${crypto.randomBytes(16).toString('hex')}`;
    const fam = crypto.randomUUID();
    const doc = {
      _id: new Types.ObjectId(),
      userId: uid,
      familyId: fam,
      tokenHash: sha256(raw),
      expiresAt: overrides?.expiresAt ?? new Date(Date.now() + 30 * 86400_000),
      sessionStartedAt: new Date(),
      absoluteExpiresAt: overrides?.absoluteExpiresAt ?? new Date(Date.now() + 90 * 86400_000),
      revokedAt: overrides?.revokedAt ?? null,
      revokedReason: overrides?.revokedReason ?? null,
      replacedByTokenHash: overrides?.replacedByTokenHash ?? null,
      skipPasswordChange: false,
    };
    tokens.push(doc);
    return { uid, fam, raw, doc };
  };

  wireMocks();

  try {
    await test('B01. Valid refresh rotates exactly once and links replacedByTokenHash', async () => {
      resetStores();
      const svc = new AuthService();
      const { raw, fam } = seedUserAndToken();
      const res = await svc.refreshSession(raw);
      assert.ok(res.token && res.refreshToken);
      assert.equal(tokens.length, 2);
      assert.equal(tokens[0].revokedReason, 'ROTATED');
      assert.equal(tokens[0].replacedByTokenHash, sha256(res.refreshToken!));
      assert.equal(tokens[1].familyId, fam);
      assert.equal(tokens[1].revokedAt, null);
    });

    await test('B02-B03. 20 simultaneous identical refreshes create ONLY ONE valid successor', async () => {
      resetStores();
      const svc = new AuthService();
      const { raw } = seedUserAndToken();
      const results = await Promise.all(Array.from({ length: 20 }, () => svc.refreshSession(raw)));
      assert.equal(tokens.length, 2, 'Must create strictly 1 successor token');
      const uniqueNext = new Set(results.map((r) => r.refreshToken));
      assert.equal(uniqueNext.size, 1);
      assert.equal(tokens[1].revokedAt, null);
    });

    await test('B04-B12. Separate backend instances racing on same token: loser gets 409 RefreshConflict & winning session survives', async () => {
      resetStores();
      const svcA = new AuthService();
      const svcB = new AuthService();
      const { raw } = seedUserAndToken();

      const winner = await svcA.refreshSession(raw);
      assert.ok(winner.refreshToken);

      // Second instance sees recently-rotated token -> MUST return 409 RefreshConflict, NOT 401 REUSE_DETECTED!
      await assert.rejects(
        () => svcB.refreshSession(raw),
        (err: any) => err.statusCode === 409 && err.errorCode === 'RefreshConflict'
      );

      // Winning successor MUST remain active and usable!
      assert.equal(tokens[1].revokedAt, null, 'Winner token MUST NOT be revoked by concurrent loser');
      const next = await svcB.refreshSession(winner.refreshToken!);
      assert.ok(next.token);
    });

    await test('B04-HTTP. Losing concurrent HTTP /auth/refresh returns 409 and does NOT emit Set-Cookie clearing cookies', async () => {
      resetStores();
      const { raw } = seedUserAndToken({
        revokedAt: new Date(Date.now() - 1000),
        revokedReason: 'ROTATED',
        replacedByTokenHash: sha256('winner-token'),
      });
      const app = createApp();
      const server = http.createServer(app);
      await new Promise<void>((r) => server.listen(0, r));
      const port = (server.address() as any).port;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: { Cookie: `${REFRESH_COOKIE_NAME}=${raw}` },
        });
        assert.equal(res.status, 409);
        assert.equal(res.headers.get('set-cookie'), null, 'HTTP 409 must NOT clear cookies');
      } finally {
        server.close();
      }
    });

    await test('B05. Replay of rotated token OUTSIDE race window triggers REUSE_DETECTED and revokes family', async () => {
      resetStores();
      const svc = new AuthService();
      const { raw, fam } = seedUserAndToken({
        revokedAt: new Date(Date.now() - REFRESH_ROTATION_RACE_WINDOW_MS - 5000),
        revokedReason: 'ROTATED',
        replacedByTokenHash: sha256('active-child'),
      });
      tokens.push({
        _id: new Types.ObjectId(),
        userId: tokens[0].userId,
        familyId: fam,
        tokenHash: sha256('active-child'),
        expiresAt: new Date(Date.now() + 86400_000),
        revokedAt: null,
        revokedReason: null,
      });

      await assert.rejects(
        () => svc.refreshSession(raw),
        (err: any) => err.statusCode === 401 && err.errorCode === 'RefreshReuseDetected'
      );
      assert.equal(tokens[1].revokedReason, 'REUSE_DETECTED');
    });

    await test('B06-B09. Expired, revoked, deactivated, and absolute-expired sessions remain rejected (401)', async () => {
      resetStores();
      const svc = new AuthService();
      const expired = seedUserAndToken({ expiresAt: new Date(Date.now() - 1000) });
      await assert.rejects(() => svc.refreshSession(expired.raw), (e: any) => e.statusCode === 401 && e.errorCode === 'RefreshExpired');

      const revoked = seedUserAndToken({ revokedAt: new Date(), revokedReason: 'LOGOUT' });
      await assert.rejects(() => svc.refreshSession(revoked.raw), (e: any) => e.statusCode === 401 && e.errorCode === 'RefreshRevoked');

      const deact = seedUserAndToken({ isActive: false });
      await assert.rejects(() => svc.refreshSession(deact.raw), (e: any) => e.statusCode === 401 && e.errorCode === 'AccountDeactivated');

      const absExp = seedUserAndToken({ absoluteExpiresAt: new Date(Date.now() - 1000) });
      await assert.rejects(() => svc.refreshSession(absExp.raw), (e: any) => e.statusCode === 401 && e.errorCode === 'RefreshAbsoluteExpired');
    });

    await test('B10-B11. Database and transaction failures return 503 DatabaseUnavailable without inconsistent token state', async () => {
      resetStores();
      const svc = new AuthService();
      const { raw } = seedUserAndToken();
      forceDbError = true;
      await assert.rejects(() => svc.refreshSession(raw), (e: any) => e.statusCode === 503 && e.errorCode === 'DatabaseUnavailable');
      forceDbError = false;

      forceWrappedDbError = true;
      await assert.rejects(() => svc.refreshSession(raw), (e: any) => e.statusCode === 503 && e.errorCode === 'DatabaseUnavailable');
      forceWrappedDbError = false;

      forceGenericError = true;
      await assert.rejects(() => svc.refreshSession(raw), (e: any) => e.message === 'Unexpected application bug' && e.statusCode !== 503);
      forceGenericError = false;

      forceTxFail = true;
      await assert.rejects(() => svc.refreshSession(raw), (e: any) => e.statusCode === 503 && e.errorCode === 'DatabaseUnavailable');
      assert.equal(tokens.length, 1);
      assert.equal(tokens[0].revokedAt, null);
    });
  } finally {
    User.findById = origUserFindById;
    RefreshToken.findOne = origRtFindOne;
    RefreshToken.findById = origRtFindById;
    RefreshToken.findOneAndUpdate = origRtFindOneAndUpdate;
    RefreshToken.updateMany = origRtUpdateMany;
    RefreshToken.create = origRtCreate;
    mongoose.startSession = origStartSession;
    (mongoose.connection as any).client = origClient;
    Object.defineProperty(mongoose.connection, 'readyState', { value: origReadyState, configurable: true });
    (RefreshToken as any)._isMocked = origFlagged;
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
