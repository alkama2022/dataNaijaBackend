import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { profileUpdateSchema } from '@/lib/validators'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

/**
 * Update the customer's own profile.
 * Body: { fullName?, email? } — both optional but at least one must be
 * present. The email is uniqueness-checked with a 409 on conflict.
 * Returns the updated profile.
 */
export const PATCH = withLogging(async function PATCH(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const body = await request.json()
    const parsed = profileUpdateSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { fullName, email } = parsed.data
    if (fullName === undefined && email === undefined) {
      return NextResponse.json(
        { error: 'Nothing to update: provide fullName and/or email' },
        { status: 400 }
      )
    }

    if (email !== undefined && email !== null) {
      const existing = await prisma.user.findUnique({ where: { email } })
      if (existing && existing.id !== auth.userId) {
        return NextResponse.json(
          { error: 'That email address is already in use by another account' },
          { status: 409 }
        )
      }
    }

    const updated = await prisma.user.update({
      where: { id: auth.userId },
      data: {
        ...(fullName !== undefined ? { fullName } : {}),
        ...(email !== undefined ? { email } : {}),
      },
      select: {
        id: true,
        fullName: true,
        email: true,
        phone: true,
      },
    })

    await writeAuditLog({
      actorType: 'customer',
      actorId: auth.userId,
      customerId: auth.userId,
      eventType: 'profile.update',
      outcome: 'success',
      newState: { fullName: updated.fullName, email: updated.email },
    })

    return NextResponse.json({ user: updated })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.profile.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
