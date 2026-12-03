import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

export const GET = withLogging(async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      select: {
        id: true,
        fullName: true,
        email: true,
        phone: true,
        balance: true,
        kycVerified: true,
        fingerprintEnabled: true,
        balanceHidden: true,
        referralBonus: true,
        referralCode: true,
        role: true,
        isSuspended: true,
        pinHash: true,
      },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    // pinSet tells the Flutter app whether the customer must enter a
    // transaction PIN before spending. The hash itself never leaves.
    const { pinHash, ...userFields } = user

    return NextResponse.json({ user: { ...userFields, pinSet: pinHash != null } })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.me.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
