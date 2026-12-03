import { NextRequest, NextResponse } from 'next/server'
import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { passwordChangeSchema } from '@/lib/validators'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

/**
 * Change the password while signed in.
 * Body: { currentPassword, newPassword }. The old password must match, the
 * new one is bcrypt-hashed, and `tokenVersion` is bumped so every other
 * session (including this one) is invalidated — the client must sign in
 * again with the new password.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const body = await request.json()
    const parsed = passwordChangeSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const rateLimit = await consume(`password-change:${auth.userId}`, {
      limit: 5,
      windowMs: 15 * 60_000,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      select: { passwordHash: true, tokenVersion: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const matches = await bcrypt.compare(parsed.data.currentPassword, user.passwordHash)
    if (!matches) {
      await writeAuditLog({
        actorType: 'customer',
        actorId: auth.userId,
        customerId: auth.userId,
        eventType: 'password.change.failure',
        outcome: 'failure',
        metadata: { reason: 'wrong_current_password' },
      })
      return NextResponse.json({ error: 'Current password is incorrect' }, { status: 401 })
    }

    const passwordHash = await bcrypt.hash(parsed.data.newPassword, 10)
    const updated = await prisma.user.update({
      where: { id: auth.userId },
      data: {
        passwordHash,
        // Every token issued before this moment dies.
        tokenVersion: { increment: 1 },
      },
      select: { tokenVersion: true },
    })

    await writeAuditLog({
      actorType: 'customer',
      actorId: auth.userId,
      customerId: auth.userId,
      eventType: 'password.change',
      outcome: 'success',
      newState: { tokenVersion: updated.tokenVersion },
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.password.change.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
