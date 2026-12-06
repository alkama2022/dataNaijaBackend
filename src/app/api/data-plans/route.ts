import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { getPublicDataPrices } from '@/lib/pricing'

export const dynamic = 'force-dynamic'

/**
 * List active data plans.
 * Query params: ?network=MTN&type=SME
 * Flutter uses these to populate the bundle selection screen.
 */
export const GET = withLogging(async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const network = searchParams.get('network')
    const type = searchParams.get('type')

    const allPlans = await getPublicDataPrices()
    const plans = allPlans
      .filter(
        (plan) =>
          (!network || plan.network.name === network) &&
          (!type || plan.type === type)
      )
      .sort((left, right) => {
        if (left.price === null) return right.price === null ? 0 : 1
        if (right.price === null) return -1
        return left.price - right.price
      })

    return NextResponse.json(plans, {
      headers: {
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=180',
      },
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'data-plans.list.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
