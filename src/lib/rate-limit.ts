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

/**
 * Short-lived in-memory fast path. Avoids a PostgreSQL round-trip on every
 * request when a bucket was recently consumed and is still under its limit.
 * Entries expire after 1 second, so bursts are still caught by the database
 * and multiple server instances stay roughly consistent.
 */
const MEMORY_TTL_MS = 1_000
const memoryCache = new Map<
  string,
  { count: number; resetAt: number; expiresAt: number }
>()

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

  // Fast path: serve from memory when the bucket is fresh and under limit.
  const cached = memoryCache.get(key)
  if (cached && now < cached.expiresAt && now < cached.resetAt) {
    if (cached.count < options.limit) {
      cached.count++
      memoryCache.set(key, cached)
      return {
        allowed: true,
        retryAfterMs: 0,
        remaining: Math.max(options.limit - cached.count, 0),
      }
    }
    return {
      allowed: false,
      retryAfterMs: Math.max(cached.resetAt - now, 0),
      remaining: 0,
    }
  }
  // Memory entry expired or missing: fall through to the database.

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
  const resetAt = bucket.resetAt.getTime()

  // Populate the in-memory fast path from the authoritative DB result.
  memoryCache.set(key, {
    count: bucket.count,
    resetAt,
    expiresAt: Math.min(resetAt, now + MEMORY_TTL_MS),
  })

  return {
    allowed,
    retryAfterMs: allowed ? 0 : Math.max(resetAt - now, 0),
    remaining: Math.max(options.limit - bucket.count, 0),
  }
}

/** Clears a bucket, primarily for isolated tests. */
export async function resetRateLimit(key: string): Promise<void> {
  memoryCache.delete(key)
  await prisma.rateLimitBucket.deleteMany({ where: { key } })
}
