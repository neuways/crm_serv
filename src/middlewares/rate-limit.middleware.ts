import { NextFunction, Request, Response } from 'express';

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
}

interface BucketEntry {
  timestamps: number[];
}

/**
 * Lightweight zero-dependency sliding-window rate limiter keyed per authenticated user (or IP fallback).
 * Automatically prunes expired buckets without holding the Node event loop open.
 */
export const createRateLimiter = (options: RateLimitOptions) => {
  const buckets = new Map<string, BucketEntry>();

  const pruneTimer = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, entry] of buckets.entries()) {
      entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);
      if (entry.timestamps.length === 0) {
        buckets.delete(key);
      }
    }
  }, Math.max(30_000, options.windowMs));

  if (typeof pruneTimer.unref === 'function') {
    pruneTimer.unref();
  }

  return (req: Request, res: Response, next: NextFunction): Response | void => {
    const actorKey = req.user?.id || req.ip || 'anonymous';
    const key = `${options.keyPrefix}:${actorKey}`;
    const now = Date.now();
    const cutoff = now - options.windowMs;

    const existing = buckets.get(key) || { timestamps: [] };
    existing.timestamps = existing.timestamps.filter((ts) => ts > cutoff);

    if (existing.timestamps.length >= options.maxRequests) {
      const oldestTs = existing.timestamps[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldestTs + options.windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: 'TooManyRequests',
        message: 'Too many notification requests. Please slow down and try again shortly.'
      });
    }

    existing.timestamps.push(now);
    buckets.set(key, existing);
    return next();
  };
};
