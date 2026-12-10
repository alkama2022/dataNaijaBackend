import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin/session'
import { getPlanMargins } from '@/lib/admin/analytics'
import { selectProviderForPlan } from '@/lib/provider-routing'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  await requireAdmin()

  const { searchParams } = new URL(request.url)
  const planId = searchParams.get('planId') || undefined

  const margins = await getPlanMargins()

  const detailed = await Promise.all(
    margins
      .filter((plan) => !planId || plan.planId === planId)
      .map(async (plan) => {
        const routing = await selectProviderForPlan({
          planId: plan.planId,
          sellPrice: plan.sellPrice,
        })
        const selected = routing.ranked[0]
        return {
          planId: plan.planId,
          name: plan.name,
          network: plan.network,
          type: plan.type,
          sellPrice: plan.sellPrice,
          isActive: plan.isActive,
          // Every supplier's price for this bundle, cheapest first.
          suppliers: plan.costs.map((cost) => ({
            providerId: cost.providerId,
            provider: cost.provider,
            cost: cost.cost,
          })),
          cheapestCost: plan.bestCost,
          cheapestProvider: plan.costs.length
            ? plan.costs[0].provider
            : null,
          margin: plan.margin,
          marginPercent:
            plan.bestCost !== null
              ? Math.round(((plan.sellPrice - plan.bestCost) / plan.sellPrice) * 100)
              : null,
          // Who the routing engine would select right now.
          selectedProvider: selected
            ? {
                providerId: selected.providerId,
                name: selected.name,
                cost: selected.cost,
                score: selected.score,
              }
            : null,
          canBeFulfilled: plan.bestCost !== null,
        }
      })
  )

  // Overall cheapest supplier across all comparable bundles.
  const allOffers = detailed.flatMap((plan) =>
    plan.suppliers.map((offer) => ({ ...offer, planId: plan.planId, plan: plan.name }))
  )
  allOffers.sort((a, b) => a.cost - b.cost)

  return NextResponse.json({
    plans: detailed,
    globalCheapest: allOffers.length ? allOffers[0] : null,
    updatedAt: new Date(),
  })
}
