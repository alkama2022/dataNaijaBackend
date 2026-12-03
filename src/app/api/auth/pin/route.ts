import { NextRequest, NextResponse } from 'next/server'
import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { pinSetSchema } from '@/lib/validators'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

/**
 * Set or change the transaction PIN.
 * Body: { pin: '123456', currentPin?: '654321' } — `currentPin` is
 * required when a PIN is already set. The PIN is stored as a bcrypt hash.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const body = await request.json()
    const parsed = pinSetSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const rateLimit = await consume(`pin-set:${auth.userId}`, {
      limit: 5,
      windowMs: 15 * 60_000,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many PIN attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      select: { pinHash: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    if (user.pinHash) {
      if (!parsed.data.currentPin) {
        return NextResponse.json(
          { error: 'Current PIN is required to change your PIN' },
          { status: 400 }
        )
      }
      const matches = await bcrypt.compare(parsed.data.currentPin, user.pinHash)
      if (!matches) {
        await writeAuditLog({
          actorType: 'customer',
          actorId: auth.userId,
          customerId: auth.userId,
          eventType: 'pin.change.failure',
          outcome: 'failure',
          metadata: { reason: 'wrong_current_pin' },
        })
        return NextResponse.json({ error: 'Current PIN is incorrect' }, { status: 401 })
      }
    }

    const pinHash = await bcrypt.hash(parsed.data.pin, 10)
    await prisma.user.update({
      where: { id: auth.userId },
      data: { pinHash },
    })

    await writeAuditLog({
      actorType: 'customer',
      actorId: auth.userId,
      customerId: auth.userId,
      eventType: 'pin.set',
      outcome: 'success',
      metadata: { changed: Boolean(user.pinHash) },
    })

    return NextResponse.json({ success: true, pinSet: true })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.pin.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})

/**
 * Clear the transaction PIN.
 * Body: { currentPin: '654321' } — the current PIN is required.
 */
export const DELETE = withLogging(async function DELETE(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const body = await request.json().catch(() => ({}))
    const currentPin = typeof body.currentPin === 'string' ? body.currentPin : ''

    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      select: { pinHash: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }
    if (!user.pinHash) {
      return NextResponse.json({ success: true, pinSet: false })
    }

    const rateLimit = await consume(`pin-delete:${auth.userId}`, {
      limit: 5,
      windowMs: 15 * 60_000,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json({ error: 'Too many attempts. Please try again later.' }, { status: 429 })
    }

    const matches = currentPin ? await bcrypt.compare(currentPin, user.pinHash) : false
    if (!matches) {
      await writeAuditLog({
        actorType: 'customer',
        actorId: auth.userId,
        customerId: auth.userId,
        eventType: 'pin.clear.failure',
        outcome: 'failure',
        metadata: { reason: 'wrong_current_pin' },
      })
      return NextResponse.json({ error: 'Current PIN is incorrect' }, { status: 401 })
    }

    await prisma.user.update({
      where: { id: auth.userId },
      data: { pinHash: null },
    })

    await writeAuditLog({
      actorType: 'customer',
      actorId: auth.userId,
      customerId: auth.userId,
      eventType: 'pin.clear',
      outcome: 'success',
    })

    return NextResponse.json({ success: true, pinSet: false })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.pin.delete.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
