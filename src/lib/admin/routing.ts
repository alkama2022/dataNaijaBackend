/**
 * Provider routing.
 *
 * When an order comes in we have to pick the provider that takes it.
 * The rules come straight from the design mockup:
 *
 *  - a provider that is switched off or down is skipped; when a provider
 *    balance is known, providers that cannot afford an order are skipped;
 *  - in "smart" mode every eligible provider gets a score between 0 and 1
 *    from price, reliability, fault rate and availability, and the
 *    highest score wins;
 *  - in "cheapest" mode the cheapest provider wins, and reliability only
 *    breaks ties.
 *
 * The maths is kept here, away from the database, so it can be tested on
 * its own.
 */

export interface ProviderCandidate {
  providerId: string
  name: string
  /** What the provider charges for this plan. `null` when they do not sell it. */
  cost: number | null
  isActive: boolean
  isDown: boolean
  /** The provider's own wallet balance, in Naira. */
  walletBalance: number | null
  /** Delivery success rate over the last 7 days, 0-100. */
  reliability: number
  /** Error rate over the last 24 hours, 0-100. */
  faultRate: number
  /** Uptime from the health checks, 0-100. */
  availability: number
  /** Average API response time from recent health checks, ms. 0 = unknown. */
  avgResponseMs: number
  /** Networks this provider can serve. Empty means every active network. */
  supportedNetworks: string[]
  /** Services this provider can serve. Empty means every known service. */
  supportedServices: string[]
  /** Largest single transaction (Naira) this provider can accept. */
  maxSingleTransaction: number | null
  /** Default routing priority. Higher = preferred when scores are tied. */
  defaultRoutingPriority: number
}

export interface RoutingWeights {
  price: number
  reliability: number
  fault: number
  availability: number
}

export type RoutingMode = 'smart' | 'cheap'

export interface RankedProvider extends ProviderCandidate {
  /** The cost, guaranteed to be a number for every ranked provider. */
  cost: number
  /** The smart score between 0 and 1. Zero in cheapest mode. */
  score: number
  /** Why the provider was excluded, when it is not eligible. */
  exclusionReason: string | null
}

/** Clamps a number into the 0-1 range. */
function clamp(value: number): number {
  return Math.max(0, Math.min(1, value))
}

/** True when [value] is present in [list], or [list] is empty (unrestricted). */
function isSupported(item: string | null | undefined, list: string[]): boolean {
  if (list.length === 0) return true
  return item != null && list.includes(item)
}

/**
 * Ranks the providers that can take an order for a given plan.
 *
 * Providers that cannot take the order are left out entirely. A provider is
 * ineligible when it is switched off, marked down, has no recorded cost for
 * the plan, cannot afford the order from its own wallet, does not serve the
 * plan's network or service type, or cannot handle the transaction size.
 *
 * In "smart" mode every eligible provider gets a score between 0 and 1 from
 * price, reliability, fault rate and availability, with routing priority as
 * a tie-breaker, and the highest score wins. In "cheapest" mode the cheapest
 * eligible provider wins.
 */
export function rankProviders(
  candidates: ProviderCandidate[],
  weights: RoutingWeights,
  mode: RoutingMode = 'smart',
  context: {
    /** The network the bundle is for, e.g. `MTN`. */
    networkName?: string
    /** The service type, e.g. `data` or `airtime`. */
    serviceType?: string
    /** The amount the customer will be charged, in Naira. */
    sellPrice?: number
  } = {}
): RankedProvider[] {
  const { networkName, serviceType, sellPrice } = context

  const ranked: RankedProvider[] = candidates.map((candidate) => {
    let exclusionReason: string | null = null

    if (!candidate.isActive) exclusionReason = 'Switched off by admin.'
    else if (candidate.isDown) exclusionReason = 'Marked unavailable (outage).'
    else if (candidate.cost === null) {
      exclusionReason = 'No recorded price for this plan.'
    } else if (
      candidate.walletBalance !== null &&
      candidate.walletBalance < candidate.cost
    ) {
      exclusionReason = 'Provider wallet cannot cover the order.'
    } else if (
      candidate.maxSingleTransaction !== null &&
      sellPrice !== undefined &&
      candidate.maxSingleTransaction < sellPrice
    ) {
      exclusionReason = 'Order exceeds the provider transaction limit.'
    } else if (!isSupported(networkName, candidate.supportedNetworks)) {
      exclusionReason = `Does not serve the ${networkName ?? 'unknown'} network.`
    } else if (!isSupported(serviceType, candidate.supportedServices)) {
      exclusionReason = `Does not support the ${serviceType ?? 'unknown'} service.`
    }

    if (exclusionReason !== null) {
      return { ...candidate, cost: candidate.cost ?? 0, score: 0, exclusionReason }
    }

    return { ...candidate, cost: candidate.cost as number, score: 0, exclusionReason: null }
  })

  const eligible = ranked.filter((provider) => provider.exclusionReason === null)
  if (eligible.length === 0) return ranked

  const cheapest = Math.min(...eligible.map((candidate) => candidate.cost))
  const totalWeight =
    (weights.price || 0) +
    (weights.reliability || 0) +
    (weights.fault || 0) +
    (weights.availability || 0) ||
    1

  const scored: RankedProvider[] = eligible.map((candidate) => {
    const baseScore =
      (weights.price * (cheapest / candidate.cost) +
        weights.reliability * clamp((candidate.reliability - 90) / 10) +
        weights.fault * (1 - clamp(candidate.faultRate / 5)) +
        weights.availability * clamp((candidate.availability - 90) / 10)) /
      totalWeight
    // Slower providers are deprioritised; unknown response times are not penalised.
    const responsiveness =
      candidate.avgResponseMs > 0
        ? Math.max(0.5, Math.min(1, 1 - (candidate.avgResponseMs - 2000) / 8000))
        : 1
    const score = baseScore * responsiveness

    return { ...candidate, score }
  })

  if (mode === 'cheap') {
    scored.sort(
      (a, b) =>
        a.cost - b.cost ||
        b.defaultRoutingPriority - a.defaultRoutingPriority ||
        b.reliability - a.reliability
    )
    return scored.map((provider) => ({ ...provider, score: 0 }))
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.defaultRoutingPriority - a.defaultRoutingPriority ||
      b.reliability - a.reliability
  )
  return scored
}

/**
 * The margin of a plan: what we sell it for minus what the provider
 * charges. `null` when no provider can take the plan.
 */
export function planMargin(
  sellPrice: number,
  ranked: RankedProvider[]
): number | null {
  if (ranked.length === 0) return null
  return sellPrice - ranked[0].cost
}
