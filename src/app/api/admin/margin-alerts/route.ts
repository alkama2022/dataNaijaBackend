import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin/session'
import { 
  getPlanMargins, 
  getMarginAlerts, 
  MARGIN_ALERT_THRESHOLD, 
  VERY_THIN_MARGIN_THRESHOLD 
} from '@/lib/admin/analytics'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  await requireAdmin()

  const { searchParams } = new URL(request.url)
  const planId = searchParams.get('planId') || undefined
  const thresholdStr = searchParams.get('threshold') ?? '50'
  const threshold = parseInt(thresholdStr, 10)

  const margins = await getPlanMargins()

  let alerts: any[] = []
  if (threshold > 0) {
    // Use the getMarginAlerts function with custom threshold
    // We need to filter manually since getMarginAlerts uses the constant
    const filtered = margins
      .filter((p) => p.margin !== null && p.margin < threshold)
      .map((p) => ({
        planId: p.planId,
        name: p.name,
        network: p.network,
        sellPrice: p.sellPrice,
        bestCost: p.bestCost ?? 0,
        margin: p.margin,
        marginPercent: p.bestCost !== null
          ? Math.round(((p.sellPrice - p.bestCost) / p.sellPrice) * 100)
          : null,
        message: p.margin! < VERY_THIN_MARGIN_THRESHOLD
          ? `Critical margin of ₦${p.margin!.toLocaleString()} on ₦${p.sellPrice.toLocaleString()} sale`
          : `Thin margin of ₦${p.margin!.toLocaleString()} on ₦${p.sellPrice.toLocaleString()} sale`,
      }))
    alerts = filtered
  } else {
    // Use the default threshold from analytics config
    alerts = getMarginAlerts(margins)
  }

  return NextResponse.json({
    alerts,
    defaultThreshold: MARGIN_ALERT_THRESHOLD,
    veryThreshold: VERY_THIN_MARGIN_THRESHOLD,
    totalPlans: margins.length,
    alertCount: alerts.length,
    updatedAt: new Date(),
  })
}

export async function POST(request: NextRequest) {
  await requireAdmin()

  const body = await request.json()
  const { threshold, veryThreshold } = body

  if (threshold !== undefined) {
    // Note: We can't persist config changes without a database model,
    // so we just acknowledge and use the provided threshold temporarily
    MARGIN_ALERT_THRESHOLD = threshold
  }
  if (veryThreshold !== undefined) {
    VERY_THIN_MARGIN_THRESHOLD = veryThreshold
  }

  return NextResponse.json({
    message: 'Margin thresholds updated (session-only)',
    defaultThreshold: MARGIN_ALERT_THRESHOLD,
    veryThreshold: VERY_THIN_MARGIN_THRESHOLD,
  })
}