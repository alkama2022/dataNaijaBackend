import { NextRequest, NextResponse } from 'next/server'
import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/prisma'
import { passwordResetSchema } from '@/lib/validators'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

/**
 * Complete a password reset with the OTP.
 * Body: { phone, otp, newPassword }. The OTP must be unused and
 * unexpired; on success the password is bcrypt-hashed, `tokenVersion`
 * is bumped (killing every active session) and the OTP row is marked
 * used so it cannot be replayed.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const parsed = passwordResetSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { phone, otp, newPassword } = parsed.data

    const rateLimit = await consume(`password-reset:${phone}`, {
      limit: 5,
      windowMs: 15 * 60_000,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    const user = await prisma.user.findUnique({ where: { phone } })
    if (!user) {
      // Generic 401: no phone enumeration.
      return NextResponse.json({ error: 'Invalid or expired reset code' }, { status: 401 })
    }

    // The newest outstanding reset row for this account.
    const reset = await prisma.passwordReset.findFirst({
      where: { userId: user.id, usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    })
    if (!reset) {
      return NextResponse.json({ error: 'Invalid or expired reset code' }, { status: 401 })
    }

    const otpMatches = await bcrypt.compare(otp, reset.otpHash)
    if (!otpMatches) {
      await writeAuditLog({
        actorType: 'customer',
        actorId: user.id,
        customerId: user.id,
        eventType: 'password.reset.failure',
        outcome: 'failure',
        metadata: { reason: 'wrong_otp' },
      })
      return NextResponse.json({ error: 'Invalid or expired reset code' }, { status: 401 })
    }

    const passwordHash = await bcrypt.hash(newPassword, 10)
    await prisma.$transaction([
      prisma.passwordReset.update({
        where: { id: reset.id },
        data: { usedAt: new Date() },
      }),
      prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          // Every token issued before this moment dies.
          tokenVersion: { increment: 1 },
        },
      }),
    ])

    await writeAuditLog({
      actorType: 'customer',
      actorId: user.id,
      customerId: user.id,
      eventType: 'password.reset',
      outcome: 'success',
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.password.reset.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
