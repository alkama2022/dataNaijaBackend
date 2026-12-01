import { prisma } from '@/lib/prisma'

export interface RateLimitOptions {
  /** Max number of requests allowed inside the window. */
  limit: number
  /** Window length in milliseconds. */
  windowMs: number
}

export interface RateLimitResult {
  allowed: boolean
  /** Milliseconds until the caller may retry. */
  retryAfterMs: number
  /** Requests left inside the current window. */
  remaining: number
}

interface RateLimitRow {
  count: number
  resetAt: Date
}

const CLEANUP_INTERVAL_MS = 15 * 60_000
let nextCleanupAt = 0

/** Atomically consumes a shared PostgreSQL fixed-window rate-limit bucket. */
export async function consume(
  key: string,
  options: RateLimitOptions
): Promise<RateLimitResult> {
  if (!key || !Number.isInteger(options.limit) || options.limit < 1 ||
      !Number.isInteger(options.windowMs) || options.windowMs < 1) {
    throw new RangeError('Rate limit key, limit, and window must be valid.')
  }

  const now = Date.now()
  if (now >= nextCleanupAt) {
    nextCleanupAt = now + CLEANUP_INTERVAL_MS
    await prisma.rateLimitBucket.deleteMany({ where: { resetAt: { lt: new Date(now) } } })
  }

  const rows = await prisma.$queryRaw<RateLimitRow[]>`
    INSERT INTO "RateLimitBucket" ("key", "count", "resetAt")
    VALUES (${key}, 1, CURRENT_TIMESTAMP + (${options.windowMs} * INTERVAL '1 millisecond'))
    ON CONFLICT ("key") DO UPDATE
    SET
      "count" = CASE
        WHEN "RateLimitBucket"."resetAt" <= CURRENT_TIMESTAMP THEN 1
        ELSE "RateLimitBucket"."count" + 1
      END,
      "resetAt" = CASE
        WHEN "RateLimitBucket"."resetAt" <= CURRENT_TIMESTAMP
          THEN CURRENT_TIMESTAMP + (${options.windowMs} * INTERVAL '1 millisecond')
        ELSE "RateLimitBucket"."resetAt"
      END
    RETURNING "count", "resetAt"
  `
  const bucket = rows[0]
  if (!bucket) throw new Error('Rate limit bucket could not be updated.')

  const allowed = bucket.count <= options.limit
  return {
    allowed,
    retryAfterMs: allowed ? 0 : Math.max(bucket.resetAt.getTime() - Date.now(), 0),
    remaining: Math.max(options.limit - bucket.count, 0),
  }
}

/** Clears a bucket, primarily for isolated tests. */
export async function resetRateLimit(key: string): Promise<void> {
  await prisma.rateLimitBucket.deleteMany({ where: { key } })
}
