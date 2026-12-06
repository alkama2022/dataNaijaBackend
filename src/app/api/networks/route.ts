import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

/**
 * List active mobile networks.
 * Flutter displays these as selectable chips on the Buy Data screen.
 */
export const GET = withLogging(async function GET() {
  try {
    const networks = await prisma.network.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    })

    return NextResponse.json(networks, {
      headers: {
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
      },
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'networks.list.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
