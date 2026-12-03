import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { syncProviderPrices } from '@/lib/provider-pricing-sync'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  return (
    request.headers.get('authorization') === `Bearer ${secret}` ||
    request.headers.get('x-cron-secret') === secret
  )
}

export const POST = withLogging(async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    const force =
      new URL(request.url).searchParams.get('force') === '1'
    const result = await syncProviderPrices({ force })
    return NextResponse.json(result)
  } catch (error) {
    logger.error({ event: 'provider.price.sync.route_failed', error })
    return NextResponse.json(
      { error: 'Provider price synchronization failed.' },
      { status: 503 }
    )
  }
})
