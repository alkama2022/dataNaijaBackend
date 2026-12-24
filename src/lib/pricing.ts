import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { getSettings, settingNumber } from '@/lib/admin/settings'
import { getProviderHealth } from '@/lib/admin/analytics'
import {
  rankProviders,
  type ProviderCandidate,
  type RoutingMode,
  type RoutingWeights,
} from '@/lib/admin/routing'
import {
  fetchLiveProviderPrice,
  fetchLiveProviderPriceForProvider,
  type LiveProviderPrice,
} from '@/lib/auto_buy/provider'

export const PRICE_QUOTE_TTL_MS = 2 * 60 * 1000

export type PriceFreshness = 'Fresh' | 'Aging' | 'Stale' | 'Unavailable'

export class PricingError extends Error {
  constructor(
    readonly reason:
      | 'plan-unavailable'
      | 'provider-unavailable'
      | 'price-stale'
      | 'pricing-rule-missing'
      | 'minimum-profit-missing'
      | 'price-limit-exceeded'
      | 'quote-not-found'
      | 'quote-expired'
      | 'price-changed',
    message: string,
    readonly status: number = 409,
    readonly currentQuote?: {
      quoteId: string
      sellingPrice: number
      expiresAt: string
    }
  ) {
    super(message)
    this.name = 'PricingError'
  }
}

type PlanWithNetwork = Prisma.DataPlanGetPayload<{
  include: { network: true }
}>

type ProviderCostWithProvider = Prisma.ProviderPlanCostGetPayload<{
  include: { provider: true }
}>

export interface CalculatedPrice {
  plan: PlanWithNetwork
  provider: ProviderCostWithProvider['provider']
  providerCost: number
  providerFee: number
  transactionFee: number
  configuredProfit: number
  profitType: 'Fixed' | 'Percentage'
  percentageBps: number | null
  minimumProfit: number
  sellingPrice: number
  expectedGrossProfit: number
  expectedNetContribution: number
  pricingRuleId: string
  providerVerifiedAt: Date
  freshness: PriceFreshness
  responseMs: number | null
}

function isNonNegativeSafeInteger(value: number | null | undefined): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

export function getPriceFreshness(input: {
  verifiedAt: Date | null
  maximumAgeMinutes: number
  available: boolean
  now?: Date
}): PriceFreshness {
  if (!input.available || !input.verifiedAt) return 'Unavailable'
  const ageMs = (input.now ?? new Date()).getTime() - input.verifiedAt.getTime()
  const maximumAgeMs = input.maximumAgeMinutes * 60_000
  if (
    !Number.isFinite(maximumAgeMs) ||
    maximumAgeMs <= 0 ||
    ageMs < -60_000 ||
    ageMs >= maximumAgeMs
  ) {
    return 'Stale'
  }
  return ageMs >= maximumAgeMs * 0.75 ? 'Aging' : 'Fresh'
}

function safeSum(values: number[]): number {
  let total = BigInt(0)
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new PricingError(
        'provider-unavailable',
        'Pricing data is invalid. This bundle is temporarily unavailable.',
        503
      )
    }
    total += BigInt(value)
  }
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PricingError(
      'provider-unavailable',
      'Pricing data is outside supported limits.',
      503
    )
  }
  return Number(total)
}

function percentageProfit(providerCost: number, basisPoints: number): number {
  if (
    !Number.isSafeInteger(providerCost) ||
    providerCost < 0 ||
    !Number.isSafeInteger(basisPoints) ||
    basisPoints < 0
  ) {
    throw new PricingError(
      'pricing-rule-missing',
      'The configured pricing rule is invalid.',
      503
    )
  }
  const product = BigInt(providerCost) * BigInt(basisPoints)
  const result = (product + BigInt(9999)) / BigInt(10000)
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PricingError(
      'pricing-rule-missing',
      'The configured markup is outside supported limits.',
      503
    )
  }
  return Number(result)
}

function ruleKey(scope: string, id?: string): string {
  if (scope === 'GLOBAL') return 'global'
  return `${scope.toLowerCase()}:${id ?? ''}`
}

async function getApplicableRules(plan: PlanWithNetwork) {
  const keys = [
    ruleKey('PLAN', plan.id),
    ruleKey('NETWORK', plan.networkId),
    ruleKey('GLOBAL'),
  ]
  const rules = await prisma.pricingRule.findMany({
    where: { scopeKey: { in: keys }, isActive: true },
  })
  const byKey = new Map(rules.map((rule) => [rule.scopeKey, rule]))
  return {
    plan: byKey.get(keys[0]) ?? null,
    network: byKey.get(keys[1]) ?? null,
    global: byKey.get(keys[2]) ?? null,
  }
}

async function selectLiveProviderPrice(
  plan: PlanWithNetwork,
  now: Date
): Promise<{
  cost: ProviderCostWithProvider
  freshness: PriceFreshness
}> {
  const records = await prisma.providerPlanCost.findMany({
    where: {
      planId: plan.id,
      source: 'live',
      availability: 'available',
      currency: 'NGN',
      lastVerifiedAt: { not: null },
      provider: {
        adapterKey: 'generic-http-v1',
        isActive: true,
        isDown: false,
      },
    },
    include: { provider: true },
  })
  const eligible = records.filter((record) => {
    const freshness = getPriceFreshness({
      verifiedAt: record.lastVerifiedAt,
      maximumAgeMinutes: record.provider.maxPriceAgeMinutes,
      available:
        record.availability === 'available' &&
        record.provider.isActive &&
        !record.provider.isDown,
      now,
    })
    return (
      freshness === 'Fresh' ||
      freshness === 'Aging'
    )
  })

  if (eligible.length === 0) {
    throw new PricingError(
      'provider-unavailable',
      'Current verified pricing is unavailable for this bundle.',
      503
    )
  }

  const healthRows = await getProviderHealth(now)
  const healthById = new Map(healthRows.map((row) => [row.id, row]))
  const settings = await getSettings()
  const weights: RoutingWeights = {
    price: settingNumber(settings, 'routing.weight.price', 40),
    reliability: settingNumber(settings, 'routing.weight.reliability', 30),
    fault: settingNumber(settings, 'routing.weight.fault', 20),
    availability: settingNumber(settings, 'routing.weight.availability', 10),
  }
  const mode: RoutingMode =
    settings['routing.mode'] === 'cheap' ? 'cheap' : 'smart'
  const byProvider = new Map(eligible.map((record) => [record.providerId, record]))
  const candidates: ProviderCandidate[] = eligible.map((record) => {
    const health = healthById.get(record.providerId)
    const provider = record.provider
    return {
      providerId: record.providerId,
      name: provider.name,
      cost: safeSum([record.cost, record.fee]),
      isActive: provider.isActive,
      isDown: provider.isDown,
      walletBalance: null,
      reliability: health?.reliability ?? 100,
      faultRate: health?.faultRate ?? 0,
      availability: health?.availability ?? provider.uptimePercent,
      avgResponseMs: 0,
      supportedNetworks: Array.isArray(provider.supportedNetworks)
        ? provider.supportedNetworks.filter(
            (value): value is string => typeof value === 'string'
          )
        : [],
      supportedServices: Array.isArray(provider.supportedServices)
        ? provider.supportedServices.filter(
            (value): value is string => typeof value === 'string'
          )
        : [],
      maxSingleTransaction: typeof provider.maxSingleTransaction === 'number'
        ? provider.maxSingleTransaction
        : null,
      defaultRoutingPriority: typeof provider.defaultRoutingPriority === 'number'
        ? provider.defaultRoutingPriority
        : 0,
    }
  })
  const ranked = rankProviders(candidates, weights, mode, {
    networkName: plan.network.name,
    serviceType: 'data',
    sellPrice: plan.price,
  })
  const selected = ranked[0] ? byProvider.get(ranked[0].providerId) : null
  if (!selected) {
    throw new PricingError(
      'provider-unavailable',
      'No verified provider is currently available for this bundle.',
      503
    )
  }
  return {
    cost: selected,
    freshness: getPriceFreshness({
      verifiedAt: selected.lastVerifiedAt,
      maximumAgeMinutes: selected.provider.maxPriceAgeMinutes,
      available: true,
      now,
    }),
  }
}

export async function calculateCurrentPrice(
  planId: string,
  now = new Date()
): Promise<CalculatedPrice> {
  const plan = await prisma.dataPlan.findUnique({
    where: { id: planId },
    include: { network: true },
  })
  if (!plan || !plan.isActive || !plan.network.isActive) {
    throw new PricingError(
      'plan-unavailable',
      'This bundle is not currently available.',
      404
    )
  }

  const [providerPrice, applicableRules] = await Promise.all([
    selectLiveProviderPrice(plan, now),
    getApplicableRules(plan),
  ])
  const rules = [
    applicableRules.plan,
    applicableRules.network,
    applicableRules.global,
  ]

  const globalRule = applicableRules.global
  if (!globalRule || !isNonNegativeSafeInteger(globalRule.minimumProfit)) {
    throw new PricingError(
      'minimum-profit-missing',
      'Pricing is not configured for this bundle.',
      503
    )
  }
  const minimumProfit =
    rules.find((rule) => isNonNegativeSafeInteger(rule?.minimumProfit))
      ?.minimumProfit ?? globalRule.minimumProfit

  const fixedRule = rules.find((rule) =>
    isNonNegativeSafeInteger(rule?.fixedProfit)
  )
  const percentageRule = rules.find((rule) =>
    isNonNegativeSafeInteger(rule?.percentageBps)
  )
  const markupRule = fixedRule ?? percentageRule
  if (!markupRule) {
    throw new PricingError(
      'pricing-rule-missing',
      'Pricing is not configured for this bundle.',
      503
    )
  }

  const profitType = fixedRule ? 'Fixed' : 'Percentage'
  const percentageBps = fixedRule
    ? null
    : percentageRule?.percentageBps ?? null
  const configuredProfit = Math.max(
    fixedRule?.fixedProfit ??
      percentageProfit(
        providerPrice.cost.cost,
        percentageRule?.percentageBps ?? 0
      ),
    minimumProfit
  )
  const transactionFee =
    rules.find((rule) => isNonNegativeSafeInteger(rule?.transactionFee))
      ?.transactionFee ?? 0
  const maxPriceRule = rules.find((rule) =>
    isNonNegativeSafeInteger(rule?.maximumSellingPrice)
  )
  const sellingPrice = safeSum([
    providerPrice.cost.cost,
    providerPrice.cost.fee,
    configuredProfit,
    transactionFee,
  ])
  if (
    maxPriceRule?.maximumSellingPrice !== null &&
    maxPriceRule?.maximumSellingPrice !== undefined &&
    sellingPrice > maxPriceRule.maximumSellingPrice
  ) {
    throw new PricingError(
      'price-limit-exceeded',
      'This bundle is temporarily unavailable while its selling price is reviewed.',
      503
    )
  }
  const expectedGrossProfit = sellingPrice - providerPrice.cost.cost
  const expectedNetContribution =
    expectedGrossProfit - providerPrice.cost.fee - transactionFee

  return {
    plan,
    provider: providerPrice.cost.provider,
    providerCost: providerPrice.cost.cost,
    providerFee: providerPrice.cost.fee,
    transactionFee,
    configuredProfit,
    profitType,
    percentageBps,
    minimumProfit,
    sellingPrice,
    expectedGrossProfit,
    expectedNetContribution,
    pricingRuleId: markupRule.id,
    providerVerifiedAt: providerPrice.cost.lastVerifiedAt as Date,
    freshness: providerPrice.freshness,
    responseMs: providerPrice.cost.lastResponseMs,
  }
}

export async function createCustomerPriceQuote(input: {
  userId: string
  planId: string
  now?: Date
}) {
  const now = input.now ?? new Date()
  const calculated = await calculateCurrentPrice(input.planId, now)
  const expiresAt = new Date(now.getTime() + PRICE_QUOTE_TTL_MS)
  const quote = await prisma.priceQuote.create({
    data: {
      userId: input.userId,
      planId: calculated.plan.id,
      providerId: calculated.provider.id,
      pricingRuleId: calculated.pricingRuleId,
      providerCost: calculated.providerCost,
      providerFee: calculated.providerFee,
      transactionFee: calculated.transactionFee,
      configuredProfit: calculated.configuredProfit,
      profitType: calculated.profitType,
      percentageBps: calculated.percentageBps,
      minimumProfit: calculated.minimumProfit,
      sellingPrice: calculated.sellingPrice,
      providerVerifiedAt: calculated.providerVerifiedAt,
      quotedAt: now,
      expiresAt,
    },
  })
  return { quote, calculated }
}

const PUBLIC_PRICES_CACHE_TTL_MS = 60_000
let _publicPricesCache: { result: Awaited<ReturnType<typeof _fetchPublicDataPrices>>; at: number } | null = null

async function _fetchPublicDataPrices() {
  const plans = await prisma.dataPlan.findMany({
    where: { isActive: true, network: { isActive: true } },
    include: { network: true },
    orderBy: [{ network: { name: 'asc' } }, { price: 'asc' }],
  })
  const results = []
  for (const plan of plans) {
    try {
      const current = await calculateCurrentPrice(plan.id)
      results.push({
        id: plan.id,
        network: {
          name: plan.network.name,
          abbreviation: plan.network.abbreviation,
          bgColor: plan.network.bgColor,
          fgColor: plan.network.fgColor,
        },
        type: plan.type,
        gb: plan.gb,
        days: plan.days,
        price: current.sellingPrice,
        isHot: plan.isHot,
        available: true,
        priceStatus: current.freshness,
        priceAsOf: current.providerVerifiedAt.toISOString(),
      })
    } catch (error) {
      if (!(error instanceof PricingError)) throw error
      results.push({
        id: plan.id,
        network: {
          name: plan.network.name,
          abbreviation: plan.network.abbreviation,
          bgColor: plan.network.bgColor,
          fgColor: plan.network.fgColor,
        },
        type: plan.type,
        gb: plan.gb,
        days: plan.days,
        price: null,
        isHot: plan.isHot,
        available: false,
        priceStatus: 'Unavailable' as const,
        priceAsOf: null,
      })
    }
  }
  return results
}

export async function getPublicDataPrices() {
  const now = Date.now()
  if (_publicPricesCache && now - _publicPricesCache.at < PUBLIC_PRICES_CACHE_TTL_MS) {
    return _publicPricesCache.result
  }
  const result = await _fetchPublicDataPrices()
  _publicPricesCache = { result, at: now }
  return result
}

export async function getQuoteForPurchase(input: {
  quoteId: string
  userId: string
  now?: Date
  priceResolver?: typeof fetchLiveProviderPrice
}) {
  const now = input.now ?? new Date()
  const quote = await prisma.priceQuote.findUnique({
    where: { id: input.quoteId },
    include: { plan: { include: { network: true } } },
  })
  if (!quote || quote.userId !== input.userId || quote.status !== 'Quoted') {
    throw new PricingError(
      'quote-not-found',
      'This price quote is no longer available. Request a new quote.',
      404
    )
  }
  if (quote.expiresAt <= now) {
    await prisma.priceQuote.updateMany({
      where: { id: quote.id, status: 'Quoted' },
      data: { status: 'Expired' },
    })
    throw new PricingError(
      'quote-expired',
      'This price quote expired. Request a new price before purchasing.',
      409
    )
  }

  const provider = await prisma.provider.findUnique({
    where: { id: quote.providerId },
    include: {
      costs: {
        where: { planId: quote.planId },
        take: 1,
      },
    },
  })
  const currentCost = provider?.costs[0]
  if (
    !provider ||
    !provider.isActive ||
    provider.isDown ||
    provider.adapterKey !== 'generic-http-v1' ||
    !currentCost ||
    currentCost.source !== 'live'
  ) {
    throw new PricingError(
      'provider-unavailable',
      'The quoted provider is no longer available. Request a new quote.',
      503
    )
  }

  const live: LiveProviderPrice = input.priceResolver
    ? await input.priceResolver({
        network: quote.plan.network.name,
        planType: quote.plan.type,
        planGb: quote.plan.gb,
        planDays: quote.plan.days,
        planId: quote.plan.id,
      })
    : await fetchLiveProviderPriceForProvider(quote.providerId, {
        network: quote.plan.network.name,
        planType: quote.plan.type,
        planGb: quote.plan.gb,
        planDays: quote.plan.days,
        planId: quote.plan.id,
      })
  if (!live.available || live.providerCost === null || live.fee === null) {
    await prisma.providerPlanCost.updateMany({
      where: {
        providerId: quote.providerId,
        planId: quote.planId,
        source: 'live',
      },
      data: {
        availability: 'unavailable',
        lastSyncError: live.error,
        lastResponseMs: live.responseMs,
      },
    })
    await prisma.providerPriceHistory.create({
      data: {
        providerId: quote.providerId,
        planId: quote.planId,
        availability: 'unavailable',
        source: 'live',
        responseMs: live.responseMs,
        error: live.error,
      },
    })
    throw new PricingError(
      'provider-unavailable',
      'Current provider pricing could not be verified. No payment was taken.',
      503
    )
  }

  await prisma.providerPlanCost.update({
    where: { providerId_planId: { providerId: quote.providerId, planId: quote.planId } },
    data: {
      cost: live.providerCost,
      fee: live.fee,
      currency: live.currency,
      source: 'live',
      availability: 'available',
      lastVerifiedAt: live.verifiedAt,
      lastSyncError: null,
      lastResponseMs: live.responseMs,
    },
  })
  await prisma.providerPriceHistory.create({
    data: {
      providerId: quote.providerId,
      planId: quote.planId,
      cost: live.providerCost,
      fee: live.fee,
      currency: live.currency,
      availability: 'available',
      source: 'live',
      responseMs: live.responseMs,
    },
  })

  const recalculated = await calculateCurrentPrice(quote.planId, live.verifiedAt)
  if (
    recalculated.provider.id !== quote.providerId ||
    recalculated.providerCost !== live.providerCost ||
    recalculated.providerFee !== live.fee ||
    recalculated.sellingPrice !== quote.sellingPrice
  ) {
    await prisma.priceQuote.updateMany({
      where: { id: quote.id, status: 'Quoted' },
      data: { status: 'Repriced' },
    })
    const newQuote = await createCustomerPriceQuote({
      userId: input.userId,
      planId: quote.planId,
      now: live.verifiedAt,
    })
    throw new PricingError(
      'price-changed',
      'The selling price changed. Review and confirm the new price before purchase.',
      409,
      {
        quoteId: newQuote.quote.id,
        sellingPrice: newQuote.quote.sellingPrice,
        expiresAt: newQuote.quote.expiresAt.toISOString(),
      }
    )
  }
  return { quote, calculated: recalculated, live }
}
