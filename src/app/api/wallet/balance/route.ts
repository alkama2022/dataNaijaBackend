import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

/**
 * Return the current user's wallet balance.
 * Protected route.
 */
export const GET = withLogging(async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, balance: true, balanceHidden: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    return NextResponse.json({
      balance: user.balance,
      balanceHidden: user.balanceHidden,
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'wallet.balance.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
