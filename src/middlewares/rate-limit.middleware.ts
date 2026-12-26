import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  message?: string;
  keyGenerator?: (req: Request) => string | null;
}

interface BucketEntry {
  timestamps: number[];
}

export const FRIENDLY_RATE_LIMIT_MESSAGE =
  'Too many requests. Please wait before trying again.';

/**
 * Resolves the trusted client IP from Express `req.ip` (which enforces bounded `trust proxy`
 * hop counting rather than trusting arbitrary client-spoofed `X-Forwarded-For` headers).
 */
export const resolveTrustedClientIp = (req: Request): string => {
  const rawIp = (req.ip || req.socket?.remoteAddress || 'unknown').trim();
  if (rawIp.startsWith('::ffff:')) {
    return rawIp.slice(7) || 'unknown';
  }
  return rawIp || 'unknown';
};

const pruneBucket = (
  buckets: Map<string, BucketEntry>,
  key: string,
  windowMs: number,
  now: number,
): number[] => {
  const cutoff = now - windowMs;
  const existing = buckets.get(key);
  if (!existing) return [];
  const filtered = existing.timestamps.filter((ts) => ts > cutoff);
  if (filtered.length === 0) {
    buckets.delete(key);
  } else if (filtered.length !== existing.timestamps.length) {
    existing.timestamps = filtered;
  }
  return filtered;
};

const recordHit = (
  buckets: Map<string, BucketEntry>,
  key: string,
  windowMs: number,
  now: number,
): number[] => {
  const timestamps = pruneBucket(buckets, key, windowMs, now);
  timestamps.push(now);
  buckets.set(key, { timestamps });
  return timestamps;
};

const computeRetryAfterSec = (
  timestamps: number[],
  windowMs: number,
  now: number,
): number => {
  const oldestTs = timestamps[0] || now;
  return Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
};

const sendRateLimitResponse = (
  req: Request,
  res: Response,
  retryAfterSec: number,
  limiterName: string,
  message: string = FRIENDLY_RATE_LIMIT_MESSAGE,
): Response => {
  res.setHeader('Retry-After', String(retryAfterSec));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(Date.now() / 1000) + retryAfterSec));
  if (env.NODE_ENV !== 'test') {
    const xffHeader = req.headers['x-forwarded-for'];
    const xffHops = typeof xffHeader === 'string'
      ? xffHeader.split(',').map((s) => s.trim()).filter(Boolean).length
      : Array.isArray(xffHeader)
        ? xffHeader.length
        : 0;
    console.warn(
      `[RateLimit] HTTP 429 limiter=${limiterName} method=${req.method} path=${(req.originalUrl || req.url || '').split('?')[0]} retryAfterSec=${retryAfterSec} xffHops=${xffHops} trustProxy=${String(req.app?.get?.('trust proxy'))}`,
    );
  }
  return res.status(429).json({
    success: false,
    error: 'TooManyRequests',
    retryAfterSeconds: retryAfterSec,
    message,
  });
};

const JWT_ISSUER = 'nueways-crm-api';
const JWT_AUDIENCE = 'nueways-crm-client';

const extractCookieValue = (req: Request, cookieName: string): string | undefined => {
  if (req.cookies && typeof req.cookies[cookieName] === 'string') {
    return req.cookies[cookieName];
  }
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rawVal] = part.trim().split('=');
    if (rawKey === cookieName) {
      const encoded = rawVal.join('=');
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    }
  }
  return undefined;
};

/**
 * Cryptographically checks whether the request presents an HMAC-signed CRM access JWT
 * (either active or legitimately expired). Unforgeable without JWT_SECRET; returns
 * `{ userId, isExpired }` so normal expired-session recovery is never conflated with
 * unauthenticated / forged-token floods.
 */
const inspectSignedAccessJwt = (
  req: Request,
): { userId: string; isExpired: boolean } | null => {
  const candidates: string[] = [];
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) candidates.push(bearer);
  }
  const sessionCookie = extractCookieValue(req, 'nueways_session');
  if (sessionCookie && !candidates.includes(sessionCookie)) {
    candidates.push(sessionCookie);
  }

  for (const token of candidates) {
    try {
      const decoded = jwt.verify(token, env.JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      }) as { sub?: string; tokenType?: string };
      if ((!decoded.tokenType || decoded.tokenType === 'access') && decoded.sub) {
        return { userId: String(decoded.sub), isExpired: false };
      }
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'TokenExpiredError') {
        try {
          const decodedExpired = jwt.verify(token, env.JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: JWT_ISSUER,
            audience: JWT_AUDIENCE,
            ignoreExpiration: true,
          }) as { sub?: string; tokenType?: string };
          if (
            (!decodedExpired.tokenType || decodedExpired.tokenType === 'access') &&
            decodedExpired.sub
          ) {
            return { userId: String(decodedExpired.sub), isExpired: true };
          }
        } catch {
          // Invalid signature/claims
        }
      }
    }
  }

  return null;
};

const createPruneTimer = (
  bucketMaps: Array<{ map: Map<string, BucketEntry>; windowMs: number }>,
  intervalMs: number,
): void => {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const { map, windowMs } of bucketMaps) {
      const cutoff = now - windowMs;
      for (const [key, entry] of map.entries()) {
        entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);
        if (entry.timestamps.length === 0) {
          map.delete(key);
        }
      }
    }
  }, Math.max(30_000, intervalMs));

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
};

/**
 * Lightweight zero-dependency sliding-window rate limiter keyed strictly per verified
 * authenticated user ID (`req.user.id`) or normalized Express client IP fallback.
 * Never trusts client-provided user identifiers.
 */
export const createRateLimiter = (options: RateLimitOptions) => {
  const buckets = new Map<string, BucketEntry>();
  createPruneTimer([{ map: buckets, windowMs: options.windowMs }], options.windowMs);

  return (req: Request, res: Response, next: NextFunction): Response | void => {
    const actorKey =
      options.keyGenerator !== undefined
        ? options.keyGenerator(req)
        : req.user?.id || resolveTrustedClientIp(req);
    if (!actorKey) {
      return next();
    }

    const key = `${options.keyPrefix}:${actorKey}`;
    const now = Date.now();
    const timestamps = pruneBucket(buckets, key, options.windowMs, now);

    if (timestamps.length >= options.maxRequests) {
      const retryAfterSec = computeRetryAfterSec(timestamps, options.windowMs, now);
      return sendRateLimitResponse(
        req,
        res,
        retryAfterSec,
        options.keyPrefix,
        options.message || FRIENDLY_RATE_LIMIT_MESSAGE,
      );
    }

    recordHit(buckets, key, options.windowMs, now);
    return next();
  };
};

export interface AuthRateLimiterConfig {
  loginFailureWindowMs?: number;
  maxLoginFailuresPerAccountIp?: number;
  maxLoginFailuresPerIp?: number;
  loginBurstWindowMs?: number;
  maxLoginRequestsPerIp?: number;
  sessionVerifyWindowMs?: number;
  maxSessionVerifyPerUser?: number;
  maxSessionVerifyRequestsPerIp?: number;
  maxUnauthSessionVerifyFailuresPerIp?: number;
  refreshWindowMs?: number;
  maxRefreshRequestsPerIp?: number;
  maxRefreshFailuresPerIp?: number;
}

/**
 * Builds isolated, independent authentication rate limiters designed for multi-user
 * shared office Wi-Fi / NAT deployments:
 * - Login failure tracking isolates (email + IP) pairs so 1 employee's wrong passwords
 *   never lock out other legitimate employees on the same office IP.
 * - /auth/me session verification is decoupled from login failure limits and keyed
 *   per verified req.user.id after authentication.
 * - /auth/refresh uses independent shared-office burst & failure guards.
 */
export const createAuthRateLimiters = (cfg: AuthRateLimiterConfig = {}) => {
  const loginFailureWindowMs = cfg.loginFailureWindowMs ?? 15 * 60_000;
  const maxLoginFailuresPerAccountIp = cfg.maxLoginFailuresPerAccountIp ?? 8;
  const maxLoginFailuresPerIp = cfg.maxLoginFailuresPerIp ?? 60;
  const loginBurstWindowMs = cfg.loginBurstWindowMs ?? 5 * 60_000;
  const maxLoginRequestsPerIp = cfg.maxLoginRequestsPerIp ?? 400;

  const sessionVerifyWindowMs = cfg.sessionVerifyWindowMs ?? 60_000;
  const maxSessionVerifyPerUser = cfg.maxSessionVerifyPerUser ?? 120;
  const maxUnauthSessionVerifyFailuresPerIp =
    cfg.maxUnauthSessionVerifyFailuresPerIp ?? 400;

  const refreshWindowMs = cfg.refreshWindowMs ?? 60_000;
  const refreshFailureWindowMs = 60_000;
  const maxRefreshRequestsPerIp = cfg.maxRefreshRequestsPerIp ?? 1000;
  const maxRefreshFailuresPerIp = cfg.maxRefreshFailuresPerIp ?? 400;
  const maxRefreshFailuresPerToken = 12;
  const tokenRefreshFailureWindowMs = 5 * 60_000;

  const accountIpFailureBuckets = new Map<string, BucketEntry>();
  const ipLoginFailureBuckets = new Map<string, BucketEntry>();
  const ipLoginBurstBuckets = new Map<string, BucketEntry>();

  const userSessionVerifyBuckets = new Map<string, BucketEntry>();
  const userExpiredVerifyBuckets = new Map<string, BucketEntry>();
  const ipUnauthSessionFailureBuckets = new Map<string, BucketEntry>();

  const ipRefreshBurstBuckets = new Map<string, BucketEntry>();
  const ipRefreshFailureBuckets = new Map<string, BucketEntry>();
  const ipMissingRefreshCookieBuckets = new Map<string, BucketEntry>();
  const tokenRefreshFailureBuckets = new Map<string, BucketEntry>();
  const userAuthMutationBuckets = new Map<string, BucketEntry>();

  createPruneTimer(
    [
      { map: accountIpFailureBuckets, windowMs: loginFailureWindowMs },
      { map: ipLoginFailureBuckets, windowMs: loginFailureWindowMs },
      { map: ipLoginBurstBuckets, windowMs: loginBurstWindowMs },
      { map: userSessionVerifyBuckets, windowMs: sessionVerifyWindowMs },
      { map: userExpiredVerifyBuckets, windowMs: sessionVerifyWindowMs },
      { map: ipUnauthSessionFailureBuckets, windowMs: sessionVerifyWindowMs },
      { map: ipRefreshBurstBuckets, windowMs: refreshWindowMs },
      { map: ipRefreshFailureBuckets, windowMs: refreshFailureWindowMs },
      { map: ipMissingRefreshCookieBuckets, windowMs: refreshWindowMs },
      { map: tokenRefreshFailureBuckets, windowMs: tokenRefreshFailureWindowMs },
      { map: userAuthMutationBuckets, windowMs: 15 * 60_000 },
    ],
    60_000,
  );

  const loginLimiter = (req: Request, res: Response, next: NextFunction): Response | void => {
    const now = Date.now();
    const clientIp = resolveTrustedClientIp(req);
    const normalizedEmail =
      typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const accountIpKey = normalizedEmail ? `${clientIp}|${normalizedEmail}` : '';

    // 1. Check per-(account + IP) brute-force lockout first so one user's wrong passwords
    //    never block unrelated legitimate employees sharing the office IP.
    if (accountIpKey) {
      const accountFailures = pruneBucket(
        accountIpFailureBuckets,
        accountIpKey,
        loginFailureWindowMs,
        now,
      );
      if (accountFailures.length >= maxLoginFailuresPerAccountIp) {
        const retryAfterSec = computeRetryAfterSec(
          accountFailures,
          loginFailureWindowMs,
          now,
        );
        return sendRateLimitResponse(req, res, retryAfterSec, 'login-account-ip');
      }
    }

    // 2. Check IP-wide failed login threshold (guards against credential stuffing across fake emails)
    const ipFailures = pruneBucket(
      ipLoginFailureBuckets,
      clientIp,
      loginFailureWindowMs,
      now,
    );
    if (ipFailures.length >= maxLoginFailuresPerIp) {
      const retryAfterSec = computeRetryAfterSec(
        ipFailures,
        loginFailureWindowMs,
        now,
      );
      return sendRateLimitResponse(req, res, retryAfterSec, 'login-ip-failures');
    }

    // 3. Check shared-office high-ceiling total request burst (prevents pure DoS floods)
    const ipBursts = pruneBucket(ipLoginBurstBuckets, clientIp, loginBurstWindowMs, now);
    if (ipBursts.length >= maxLoginRequestsPerIp) {
      const retryAfterSec = computeRetryAfterSec(ipBursts, loginBurstWindowMs, now);
      return sendRateLimitResponse(req, res, retryAfterSec, 'login-ip-burst');
    }
    recordHit(ipLoginBurstBuckets, clientIp, loginBurstWindowMs, now);

    // Track ONLY actual failed authentication (HTTP 401); clear account bucket on success (HTTP 200)
    res.on('finish', () => {
      const doneAt = Date.now();
      if (res.statusCode === 401) {
        if (accountIpKey) {
          recordHit(accountIpFailureBuckets, accountIpKey, loginFailureWindowMs, doneAt);
        }
        recordHit(ipLoginFailureBuckets, clientIp, loginFailureWindowMs, doneAt);
      } else if (res.statusCode >= 200 && res.statusCode < 300 && accountIpKey) {
        accountIpFailureBuckets.delete(accountIpKey);
      }
    });

    return next();
  };

  // Pre-auth guard on GET /auth/me:
  // - Requests bearing a cryptographically valid JWT (active or expired) are isolated per signed
  //   subject ID (`sub`) so shared-office employees never block each other and unauthenticated
  //   floods can never lock out authenticated employees.
  // - Requests without a valid JWT signature are bounded per trusted client IP.
  const sessionVerifyPreLimiter = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Response | void => {
    const now = Date.now();
    const signedJwt = inspectSignedAccessJwt(req);

    if (signedJwt) {
      if (signedJwt.isExpired) {
        const expiredHits = pruneBucket(
          userExpiredVerifyBuckets,
          signedJwt.userId,
          sessionVerifyWindowMs,
          now,
        );
        if (expiredHits.length >= maxSessionVerifyPerUser) {
          const retryAfterSec = computeRetryAfterSec(
            expiredHits,
            sessionVerifyWindowMs,
            now,
          );
          return sendRateLimitResponse(req, res, retryAfterSec, 'session-verify-expired-user');
        }
        recordHit(userExpiredVerifyBuckets, signedJwt.userId, sessionVerifyWindowMs, now);
      } else {
        // Active signed JWTs are metered once in sessionVerifyUserLimiter (after requireAuth).
        // Still enforce existing per-sub cap here (read-only) in case the account was deactivated/deleted.
        const existingUserHits = pruneBucket(
          userSessionVerifyBuckets,
          signedJwt.userId,
          sessionVerifyWindowMs,
          now,
        );
        if (existingUserHits.length >= maxSessionVerifyPerUser) {
          const retryAfterSec = computeRetryAfterSec(
            existingUserHits,
            sessionVerifyWindowMs,
            now,
          );
          return sendRateLimitResponse(req, res, retryAfterSec, 'session-verify-user');
        }
        // If requireAuth rejects a signed token (e.g. deleted/deactivated user), meter once per sub.
        res.on('finish', () => {
          if (res.statusCode === 401) {
            recordHit(userSessionVerifyBuckets, signedJwt.userId, sessionVerifyWindowMs, Date.now());
          }
        });
      }
      return next();
    }

    const clientIp = resolveTrustedClientIp(req);
    const unauthFailures = pruneBucket(
      ipUnauthSessionFailureBuckets,
      clientIp,
      sessionVerifyWindowMs,
      now,
    );
    if (unauthFailures.length >= maxUnauthSessionVerifyFailuresPerIp) {
      const retryAfterSec = computeRetryAfterSec(
        unauthFailures,
        sessionVerifyWindowMs,
        now,
      );
      return sendRateLimitResponse(req, res, retryAfterSec, 'session-verify-unauth-ip');
    }

    res.on('finish', () => {
      if (res.statusCode === 401) {
        recordHit(
          ipUnauthSessionFailureBuckets,
          clientIp,
          sessionVerifyWindowMs,
          Date.now(),
        );
      }
    });

    return next();
  };

  // Post-requireAuth per-user limiter on GET /auth/me: keyed strictly by verified req.user.id.
  const sessionVerifyUserLimiter = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Response | void => {
    const userId = req.user?.id;
    if (!userId) {
      return next();
    }
    const now = Date.now();
    const hits = pruneBucket(
      userSessionVerifyBuckets,
      userId,
      sessionVerifyWindowMs,
      now,
    );
    if (hits.length >= maxSessionVerifyPerUser) {
      const retryAfterSec = computeRetryAfterSec(
        hits,
        sessionVerifyWindowMs,
        now,
      );
      return sendRateLimitResponse(req, res, retryAfterSec, 'session-verify-user');
    }
    recordHit(userSessionVerifyBuckets, userId, sessionVerifyWindowMs, now);
    return next();
  };

  const refreshLimiter = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Response | void => {
    const now = Date.now();
    const clientIp = resolveTrustedClientIp(req);
    const rawRefreshCookie = extractCookieValue(req, 'nueways_refresh');

    if (!rawRefreshCookie) {
      const missingHits = pruneBucket(
        ipMissingRefreshCookieBuckets,
        clientIp,
        refreshWindowMs,
        now,
      );
      if (missingHits.length >= maxRefreshFailuresPerIp) {
        const retryAfterSec = computeRetryAfterSec(
          missingHits,
          refreshWindowMs,
          now,
        );
        return sendRateLimitResponse(req, res, retryAfterSec, 'refresh-missing-cookie-ip');
      }
      res.on('finish', () => {
        if (res.statusCode === 401) {
          recordHit(ipMissingRefreshCookieBuckets, clientIp, refreshWindowMs, Date.now());
        }
      });
      return next();
    }

    const tokenDigest = crypto
      .createHash('sha256')
      .update(rawRefreshCookie)
      .digest('hex')
      .slice(0, 16);
    const tokenKey = `${clientIp}|${tokenDigest}`;

    const tokenFailures = pruneBucket(
      tokenRefreshFailureBuckets,
      tokenKey,
      tokenRefreshFailureWindowMs,
      now,
    );
    if (tokenFailures.length >= maxRefreshFailuresPerToken) {
      const retryAfterSec = computeRetryAfterSec(
        tokenFailures,
        tokenRefreshFailureWindowMs,
        now,
      );
      return sendRateLimitResponse(req, res, retryAfterSec, 'refresh-token-failures');
    }

    const refreshFailures = pruneBucket(
      ipRefreshFailureBuckets,
      clientIp,
      refreshFailureWindowMs,
      now,
    );
    if (refreshFailures.length >= maxRefreshFailuresPerIp) {
      const retryAfterSec = computeRetryAfterSec(
        refreshFailures,
        refreshFailureWindowMs,
        now,
      );
      return sendRateLimitResponse(req, res, retryAfterSec, 'refresh-ip-failures');
    }

    const ipBursts = pruneBucket(ipRefreshBurstBuckets, clientIp, refreshWindowMs, now);
    if (ipBursts.length >= maxRefreshRequestsPerIp) {
      const retryAfterSec = computeRetryAfterSec(ipBursts, refreshWindowMs, now);
      return sendRateLimitResponse(req, res, retryAfterSec, 'refresh-ip-burst');
    }
    recordHit(ipRefreshBurstBuckets, clientIp, refreshWindowMs, now);

    res.on('finish', () => {
      if (res.statusCode === 401) {
        const doneAt = Date.now();
        recordHit(tokenRefreshFailureBuckets, tokenKey, tokenRefreshFailureWindowMs, doneAt);
        recordHit(ipRefreshFailureBuckets, clientIp, refreshFailureWindowMs, doneAt);
      }
    });

    return next();
  };

  const authMutationUserLimiter = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Response | void => {
    const key = req.user?.id || resolveTrustedClientIp(req);
    const windowMs = 15 * 60_000;
    const now = Date.now();
    const hits = pruneBucket(userAuthMutationBuckets, key, windowMs, now);
    if (hits.length >= 30) {
      const retryAfterSec = computeRetryAfterSec(hits, windowMs, now);
      return sendRateLimitResponse(req, res, retryAfterSec, 'auth-mutation-user');
    }
    recordHit(userAuthMutationBuckets, key, windowMs, now);
    return next();
  };

  return {
    loginLimiter,
    sessionVerifyPreLimiter,
    sessionVerifyUserLimiter,
    refreshLimiter,
    authMutationUserLimiter,
  };
};
