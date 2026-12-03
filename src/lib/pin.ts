/**
 * Transaction-PIN verification.
 *
 * The PIN is optional until the customer sets one (`User.pinHash` is
 * null). Once set, every spending endpoint must present the PIN in the
 * `X-Transaction-Pin` header. Failed attempts are rate-limited per
 * customer through the shared `consume()` bucket.
 */

import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/prisma'
import { consume } from '@/lib/rate-limit'
import { transactionPinSchema } from '@/lib/validators'

export type PinVerification =
  | { ok: true }
  | { ok: false; status: 400 | 401 | 429; error: string; retryAfterMs?: number }

/**
 * Verifies the `X-Transaction-Pin` header for a customer.
 * - No pinHash on the account → ok (PIN not set yet).
 * - Missing/incorrect header against a set PIN → 401.
 * - More than 5 wrong attempts in 15 minutes → 429.
 */
export async function verifyTransactionPin(
  userId: string,
  headerValue: string | null
): Promise<PinVerification> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { pinHash: true },
  })
  if (!user) {
    return { ok: false, status: 401, error: 'User not found' }
  }

  // No PIN configured yet: spending stays allowed.
  if (!user.pinHash) {
    return { ok: true }
  }

  if (!headerValue) {
    return { ok: false, status: 401, error: 'Transaction PIN required' }
  }

  const parsed = transactionPinSchema.safeParse(headerValue)
  if (!parsed.success) {
    await rateLimitPinFailure(userId)
    return { ok: false, status: 401, error: 'Transaction PIN required' }
  }

  const matches = await bcrypt.compare(headerValue, user.pinHash)
  if (!matches) {
    const limited = await rateLimitPinFailure(userId)
    if (limited) {
      return {
        ok: false,
        status: 429,
        error: 'Too many incorrect PIN attempts. Try again later.',
        retryAfterMs: limited.retryAfterMs,
      }
    }
    return { ok: false, status: 401, error: 'Transaction PIN incorrect' }
  }

  // A correct PIN clears the failure bucket.
  await prisma.rateLimitBucket.deleteMany({
    where: { key: `pin:${userId}` },
  })
  return { ok: true }
}

async function rateLimitPinFailure(
  userId: string
): Promise<{ retryAfterMs: number } | null> {
  const bucket = await consume(`pin:${userId}`, { limit: 5, windowMs: 15 * 60_000 })
  return bucket.allowed ? null : { retryAfterMs: bucket.retryAfterMs }
}

/** Returns true when the account has a PIN set. */
export async function hasTransactionPin(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { pinHash: true },
  })
  return Boolean(user?.pinHash)
}
