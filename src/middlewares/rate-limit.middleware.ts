import { NextFunction, Request, Response } from 'express';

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
  res: Response,
  retryAfterSec: number,
  message: string = FRIENDLY_RATE_LIMIT_MESSAGE,
): Response => {
  res.setHeader('Retry-After', String(retryAfterSec));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(Date.now() / 1000) + retryAfterSec));
  return res.status(429).json({
    success: false,
    error: 'TooManyRequests',
    retryAfterSeconds: retryAfterSec,
    message,
  });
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
        res,
        retryAfterSec,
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
  const maxSessionVerifyRequestsPerIp = cfg.maxSessionVerifyRequestsPerIp ?? 1000;
  const maxUnauthSessionVerifyFailuresPerIp =
    cfg.maxUnauthSessionVerifyFailuresPerIp ?? 300;

  const refreshWindowMs = cfg.refreshWindowMs ?? 60_000;
  const refreshFailureWindowMs = 5 * 60_000;
  const maxRefreshRequestsPerIp = cfg.maxRefreshRequestsPerIp ?? 500;
  const maxRefreshFailuresPerIp = cfg.maxRefreshFailuresPerIp ?? 150;

  const accountIpFailureBuckets = new Map<string, BucketEntry>();
  const ipLoginFailureBuckets = new Map<string, BucketEntry>();
  const ipLoginBurstBuckets = new Map<string, BucketEntry>();

  const userSessionVerifyBuckets = new Map<string, BucketEntry>();
  const ipSessionVerifyBurstBuckets = new Map<string, BucketEntry>();
  const ipUnauthSessionFailureBuckets = new Map<string, BucketEntry>();

  const ipRefreshBurstBuckets = new Map<string, BucketEntry>();
  const ipRefreshFailureBuckets = new Map<string, BucketEntry>();
  const userAuthMutationBuckets = new Map<string, BucketEntry>();

  createPruneTimer(
    [
      { map: accountIpFailureBuckets, windowMs: loginFailureWindowMs },
      { map: ipLoginFailureBuckets, windowMs: loginFailureWindowMs },
      { map: ipLoginBurstBuckets, windowMs: loginBurstWindowMs },
      { map: userSessionVerifyBuckets, windowMs: sessionVerifyWindowMs },
      { map: ipSessionVerifyBurstBuckets, windowMs: sessionVerifyWindowMs },
      { map: ipUnauthSessionFailureBuckets, windowMs: sessionVerifyWindowMs },
      { map: ipRefreshBurstBuckets, windowMs: refreshWindowMs },
      { map: ipRefreshFailureBuckets, windowMs: refreshFailureWindowMs },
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
        return sendRateLimitResponse(res, retryAfterSec);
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
      return sendRateLimitResponse(res, retryAfterSec);
    }

    // 3. Check shared-office high-ceiling total request burst (prevents pure DoS floods)
    const ipBursts = pruneBucket(ipLoginBurstBuckets, clientIp, loginBurstWindowMs, now);
    if (ipBursts.length >= maxLoginRequestsPerIp) {
      const retryAfterSec = computeRetryAfterSec(ipBursts, loginBurstWindowMs, now);
      return sendRateLimitResponse(res, retryAfterSec);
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

  // Pre-auth guard on GET /auth/me: allows 100+ employees behind one office IP,
  // while guarding against unauthenticated 401 polling loops or DoS floods.
  const sessionVerifyPreLimiter = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Response | void => {
    const now = Date.now();
    const clientIp = resolveTrustedClientIp(req);

    const ipBursts = pruneBucket(
      ipSessionVerifyBurstBuckets,
      clientIp,
      sessionVerifyWindowMs,
      now,
    );
    if (ipBursts.length >= maxSessionVerifyRequestsPerIp) {
      const retryAfterSec = computeRetryAfterSec(
        ipBursts,
        sessionVerifyWindowMs,
        now,
      );
      return sendRateLimitResponse(res, retryAfterSec);
    }

    const hasPresentedCredential = Boolean(
      req.headers.authorization || (req.cookies && Object.keys(req.cookies).length > 0),
    );
    if (!hasPresentedCredential) {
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
        return sendRateLimitResponse(res, retryAfterSec);
      }
    }

    recordHit(ipSessionVerifyBurstBuckets, clientIp, sessionVerifyWindowMs, now);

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
      return sendRateLimitResponse(res, retryAfterSec);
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
      return sendRateLimitResponse(res, retryAfterSec);
    }

    const ipBursts = pruneBucket(ipRefreshBurstBuckets, clientIp, refreshWindowMs, now);
    if (ipBursts.length >= maxRefreshRequestsPerIp) {
      const retryAfterSec = computeRetryAfterSec(ipBursts, refreshWindowMs, now);
      return sendRateLimitResponse(res, retryAfterSec);
    }
    recordHit(ipRefreshBurstBuckets, clientIp, refreshWindowMs, now);

    res.on('finish', () => {
      if (res.statusCode === 401) {
        recordHit(ipRefreshFailureBuckets, clientIp, refreshFailureWindowMs, Date.now());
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
      return sendRateLimitResponse(res, retryAfterSec);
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
