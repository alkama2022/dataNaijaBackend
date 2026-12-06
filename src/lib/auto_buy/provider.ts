/**
 * Data provider seam.
 *
 * The rest of the backend talks to the upstream VTU platform through the
 * small [DataProvider] interface defined here. The current implementation
 * resolves bundles from the local `DataPlan` catalogue and simulates the
 * delivery, which keeps the Auto-Buy rules (price re-check, availability
 * check, idempotency) honest even before a real aggregator is connected.
 *
 * To plug in a real aggregator, implement [DataProvider] and pass it to
 * `runDueAutoBuySchedules({ provider })`. Nothing else has to change.
 */

import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'

export interface BundleLookup {
  network: string
  planType: string
  planGb: string
  planDays: string
  planId?: string | null
}

export interface ResolvedBundle {
  /** Current price of the bundle in Naira. */
  price: number
  /** False when the bundle was removed, disabled or never existed. */
  available: boolean
  planId: string | null
  /** Why the bundle is unavailable (null when it is available). */
  reason: string | null
}

export interface ProviderPurchaseInput extends BundleLookup {
  phone: string
  /** The amount that will be charged (Naira). */
  amount: number
  /**
   * Idempotency key. The same key must never produce two deliveries, so a
   * retried Auto-Buy attempt cannot send data twice.
   */
  clientRef: string
}

export interface ProviderPurchaseResult {
  success: boolean
  /** Definitive provider outcome; unknown results must keep the debit reserved. */
  outcome?: 'successful' | 'failed' | 'pending' | 'unknown'
  /** The provider's own reference for the delivery. */
  reference?: string
  /** Amount actually charged by the supplier, when explicitly reported. */
  actualCost?: number
  /** Actual supplier-side fee, when explicitly reported. */
  actualFee?: number
  error?: string
}

export interface ProviderDeliveryInput {
  /** The deterministic reference of the scheduled slot. */
  clientRef: string
  /** The provider's own reference for the delivery, when it gave one. */
  providerReference?: string | null
  /** The recipient number. */
  phone: string
}

export interface ProviderDeliveryResult {
  success: boolean
  outcome?: 'successful' | 'failed' | 'pending' | 'unknown'
  actualCost?: number
  actualFee?: number
  error?: string
}

export interface DataProvider {
  /** Re-check the current price and availability of a bundle. */
  resolveBundle(input: BundleLookup): Promise<ResolvedBundle>
  /** Ask the upstream platform to deliver the bundle. */
  purchase(input: ProviderPurchaseInput): Promise<ProviderPurchaseResult>
  /**
   * Confirm the delivery after the purchase was accepted. Providers that
   * cannot confirm simply omit it; the scheduler then treats an accepted
   * purchase as delivered.
   */
  verifyDelivery?(input: ProviderDeliveryInput): Promise<ProviderDeliveryResult>
}

/**
 * Looks the bundle up in the `DataPlan` catalogue.
 *
 * The lookup is done by plan id when available and falls back to the
 * network/type/size/duration tuple so that schedules created before a plan
 * was re-issued still resolve.
 */
export async function resolveBundleFromCatalogue(
  input: BundleLookup
): Promise<ResolvedBundle> {
  const plan = input.planId
    ? await prisma.dataPlan.findUnique({ where: { id: input.planId } })
    : await prisma.dataPlan.findFirst({
        where: {
          gb: input.planGb,
          days: input.planDays,
          type: input.planType,
          network: { name: input.network },
        },
      })

  if (!plan) {
    return {
      price: 0,
      available: false,
      planId: null,
      reason: 'This bundle is no longer available.',
    }
  }

  if (!plan.isActive) {
    return {
      price: plan.price,
      available: false,
      planId: plan.id,
      reason: 'This bundle is no longer available.',
    }
  }

  return { price: plan.price, available: true, planId: plan.id, reason: null }
}

/**
 * Simulated delivery.
 *
 * `AUTO_BUY_SIMULATE_FAILURE=1` makes every purchase fail — handy for
 * rehearsing the retry policy without waiting for a real outage.
 */
export async function simulatePurchase(
  input: ProviderPurchaseInput
): Promise<ProviderPurchaseResult> {
  if (process.env.AUTO_BUY_SIMULATE_FAILURE === '1') {
    return {
      success: false,
      outcome: 'failed',
      error: 'Provider is temporarily unavailable.',
    }
  }

  if (!/^0[789][01]\d{8}$/.test(input.phone)) {
    return { success: false, outcome: 'failed', error: 'Invalid recipient number.' }
  }

  if (input.amount <= 0) {
    return { success: false, outcome: 'failed', error: 'Invalid bundle price.' }
  }

  return {
    success: true,
    outcome: 'successful',
    reference: `PRV${input.clientRef.slice(-8)}`,
  }
}

/**
 * Simulated delivery confirmation.
 *
 * `AUTO_BUY_SIMULATE_FAILURE=1` makes every delivery fail, mirroring the
 * purchase simulation, so the retry policy can be rehearsed end to end.
 */
export async function simulateDelivery(
  input: ProviderDeliveryInput
): Promise<ProviderDeliveryResult> {
  if (process.env.AUTO_BUY_SIMULATE_FAILURE === '1') {
    return {
      success: false,
      outcome: 'failed',
      error: 'Provider delivery failed.',
    }
  }

  if (!/^0[789][01]\d{8}$/.test(input.phone)) {
    return { success: false, outcome: 'failed', error: 'Invalid recipient number.' }
  }

  return { success: true, outcome: 'successful' }
}

interface HttpProviderResponse {
  success?: boolean
  available?: boolean
  price?: number
  cost?: number
  fee?: number
  currency?: string
  planId?: string | null
  reason?: string | null
  reference?: string
  error?: string
  status?: string
  data?: HttpProviderResponse
  actualCost?: number
  actualFee?: number
}

function providerOutcome(
  success: boolean | undefined,
  status: string | undefined
): 'successful' | 'failed' | 'pending' | 'unknown' {
  const normalized = status?.toLowerCase()
  if (success === true || ['successful', 'success', 'delivered'].includes(normalized ?? '')) {
    return 'successful'
  }
  if (['failed', 'failure', 'rejected', 'declined', 'cancelled'].includes(normalized ?? '')) {
    return 'failed'
  }
  if (['pending', 'processing', 'queued', 'initiated'].includes(normalized ?? '')) {
    return 'pending'
  }
  return 'unknown'
}

const DATA_PROVIDER_BASE_URL = (process.env.DATA_PROVIDER_BASE_URL ?? '').replace(
  /\/$/,
  ''
)
const DATA_PROVIDER_API_KEY = process.env.DATA_PROVIDER_API_KEY ?? ''
const DATA_PROVIDER_TIMEOUT_MS = Number(
  process.env.DATA_PROVIDER_TIMEOUT_MS ?? '15000'
)

function providerConfigured(): boolean {
  if (DATA_PROVIDER_BASE_URL === '' || DATA_PROVIDER_API_KEY === '') return false

  try {
    const url = new URL(DATA_PROVIDER_BASE_URL)
    if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
      return false
    }
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

/** True when the validated live HTTP provider settings are present. */
export function isDataProviderConfigured(): boolean {
  return providerConfigured()
}

async function providerRequest(
  path: string,
  body: object
): Promise<
  | { ok: true; body: HttpProviderResponse; responseMs: number }
  | { ok: false; error: string; responseMs: number | null }
> {
  if (!providerConfigured()) {
    return {
      ok: false,
      error: 'Data provider is not configured.',
      responseMs: null,
    }
  }

  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(
    () => controller.abort(),
    Number.isFinite(DATA_PROVIDER_TIMEOUT_MS) && DATA_PROVIDER_TIMEOUT_MS > 0
      ? DATA_PROVIDER_TIMEOUT_MS
      : 15000
  )

  try {
    const response = await fetch(`${DATA_PROVIDER_BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${DATA_PROVIDER_API_KEY}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const parsed = (await response.json().catch(() => null)) as
      | HttpProviderResponse
      | null
    const payload = parsed?.data ?? parsed

    if (!response.ok) {
      return {
        ok: false,
        error: payload?.error ?? payload?.reason ?? 'Data provider request failed.',
        responseMs: Date.now() - startedAt,
      }
    }
    if (!payload) {
      return {
        ok: false,
        error: 'Data provider returned an invalid response.',
        responseMs: Date.now() - startedAt,
      }
    }
    return { ok: true, body: payload, responseMs: Date.now() - startedAt }
  } catch (error) {
    logger.error({
      event: 'auto-buy.provider.request_failed',
      error,
      errorCode: 'DATA_PROVIDER_REQUEST_FAILED',
    })
    return {
      ok: false,
      error:
        error instanceof Error && error.name === 'AbortError'
          ? 'Data provider request timed out.'
          : 'Data provider is temporarily unavailable.',
      responseMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timeout)
  }
}

export interface LiveProviderPrice {
  available: boolean
  providerCost: number | null
  fee: number | null
  currency: 'NGN'
  planId: string
  verifiedAt: Date
  responseMs: number | null
  error: string | null
}

interface ProviderConfig {
  id: string
  name: string
  adapterKey: string | null
  baseUrl: string | null
  apiKeyEnv: string | null
  resolvePath: string
  purchasePath: string
  verifyPath: string
  timeoutMs: number
  isActive: boolean
  isDown: boolean
}

async function providerRequestFor(
  provider: ProviderConfig,
  path: string,
  body: object
): Promise<
  | { ok: true; body: HttpProviderResponse; responseMs: number }
  | { ok: false; body: null; error: string; responseMs: number | null }
> {
  const baseUrl = (provider.baseUrl ?? '').replace(/\/$/, '')
  const apiKeyEnv = provider.apiKeyEnv?.trim()
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv]?.trim() ?? '' : ''
  if (!provider.isActive || provider.isDown || !baseUrl || !apiKey) {
    return {
      ok: false,
      body: null,
      error: 'This provider is not configured or available.',
      responseMs: null,
    }
  }
  try {
    const url = new URL(baseUrl)
    if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
      return { ok: false, body: null, error: 'The provider must use HTTPS.', responseMs: null }
    }
  } catch {
    return { ok: false, body: null, error: 'The provider URL is invalid.', responseMs: null }
  }

  const startedAt = Date.now()
  const timeoutMs =
    Number.isSafeInteger(provider.timeoutMs) && provider.timeoutMs > 0
      ? provider.timeoutMs
      : 15000
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const parsed = (await response.json().catch(() => null)) as
      | HttpProviderResponse
      | null
    const payload = parsed?.data ?? parsed
    if (!response.ok || !payload) {
      return {
        ok: false,
        body: null,
        error: payload?.error ?? payload?.reason ?? 'Data provider request failed.',
        responseMs: Date.now() - startedAt,
      }
    }
    return { ok: true, body: payload, responseMs: Date.now() - startedAt }
  } catch (error) {
    return {
      ok: false,
      body: null,
      error:
        error instanceof Error && error.name === 'AbortError'
          ? 'Data provider request timed out.'
          : 'Data provider is temporarily unavailable.',
      responseMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timeout)
  }
}

export async function fetchLiveProviderPriceForProvider(
  providerId: string,
  input: BundleLookup
): Promise<LiveProviderPrice> {
  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider) {
    return {
      available: false,
      providerCost: null,
      fee: null,
      currency: 'NGN',
      planId: input.planId ?? '',
      verifiedAt: new Date(),
      responseMs: null,
      error: 'Quoted provider was not found.',
    }
  }
  const result = await providerRequestFor(
    provider,
    provider.resolvePath,
    input
  )
  const verifiedAt = new Date()
  if (!result.ok) {
    return {
      available: false,
      providerCost: null,
      fee: null,
      currency: 'NGN',
      planId: input.planId ?? '',
      verifiedAt,
      responseMs: result.responseMs,
      error: result.error,
    }
  }
  const { cost, fee, currency, planId, available, success } = result.body
  if (
    success !== true ||
    available !== true ||
    !Number.isSafeInteger(cost) ||
    (cost as number) <= 0 ||
    !Number.isSafeInteger(fee) ||
    (fee as number) < 0 ||
    currency !== 'NGN' ||
    planId !== input.planId
  ) {
    return {
      available: false,
      providerCost: null,
      fee: null,
      currency: 'NGN',
      planId: input.planId ?? '',
      verifiedAt,
      responseMs: result.responseMs,
      error: 'Supplier quote did not match the required pricing contract.',
    }
  }
  const providerCost = cost as number
  const providerFee = fee as number
  return {
    available: true,
    providerCost,
    fee: providerFee,
    currency: 'NGN',
    planId: input.planId ?? '',
    verifiedAt,
    responseMs: result.responseMs,
    error: null,
  }
}

export async function buildHttpDataProvider(
  providerId: string
): Promise<DataProvider | null> {
  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider || provider.adapterKey !== 'generic-http-v1') return null
  return {
    resolveBundle: async (input) => {
      const result = await fetchLiveProviderPriceForProvider(providerId, input)
      return {
        price: result.providerCost ?? 0,
        available: result.available,
        planId: result.planId,
        reason: result.error,
      }
    },
    purchase: async (input) => {
      const result = await providerRequestFor(provider, provider.purchasePath, input)
      if (!result.ok) return { success: false, outcome: 'unknown', error: result.error }
      const outcome = providerOutcome(
        result.body.success,
        result.body.status
      )
      return {
        success: outcome === 'successful',
        outcome,
        reference: result.body.reference,
        actualCost: Number.isSafeInteger(result.body.actualCost)
          ? result.body.actualCost
          : undefined,
        actualFee: Number.isSafeInteger(result.body.actualFee)
          ? result.body.actualFee
          : undefined,
        error:
          outcome === 'successful'
            ? undefined
            : result.body.error ?? 'Purchase was not accepted.',
      }
    },
    verifyDelivery: async (input) => {
      const result = await providerRequestFor(provider, provider.verifyPath, input)
      if (!result.ok) return { success: false, outcome: 'unknown', error: result.error }
      const outcome = providerOutcome(
        result.body.success,
        result.body.status
      )
      return {
        success: outcome === 'successful',
        outcome,
        actualCost: Number.isSafeInteger(result.body.actualCost)
          ? result.body.actualCost
          : undefined,
        actualFee: Number.isSafeInteger(result.body.actualFee)
          ? result.body.actualFee
          : undefined,
        error:
          outcome === 'successful'
            ? undefined
            : result.body.error ?? 'Delivery was not confirmed.',
      }
    },
  }
}

/**
 * Reads a normalized live cost from the configured supplier.
 *
 * The upstream response must explicitly return integer NGN `cost` and `fee`,
 * availability, and the same plan id. The legacy `price` field is
 * intentionally not accepted because its business meaning is ambiguous.
 */
export async function fetchLiveProviderPrice(
  input: BundleLookup
): Promise<LiveProviderPrice> {
  const result = await providerRequest(
    process.env.DATA_PROVIDER_RESOLVE_PATH ?? '/resolve-bundle',
    input
  )
  const verifiedAt = new Date()
  if (!result.ok) {
    return {
      available: false,
      providerCost: null,
      fee: null,
      currency: 'NGN',
      planId: input.planId ?? '',
      verifiedAt,
      responseMs: result.responseMs,
      error: result.error,
    }
  }

  const { cost, fee, currency, planId, available, success } = result.body
  const validCost = Number.isSafeInteger(cost) && (cost as number) > 0
  const validFee = Number.isSafeInteger(fee) && (fee as number) >= 0
  const validPlan = typeof planId === 'string' && planId === input.planId
  const validCurrency = currency === 'NGN'
  if (
    success !== true ||
    available !== true ||
    !validCost ||
    !validFee ||
    !validPlan ||
    !validCurrency
  ) {
    return {
      available: false,
      providerCost: null,
      fee: null,
      currency: 'NGN',
      planId: input.planId ?? '',
      verifiedAt,
      responseMs: result.responseMs,
      error: 'Supplier quote did not match the required verified pricing contract.',
    }
  }

  return {
    available: true,
    providerCost: cost as number,
    fee: fee as number,
    currency: 'NGN',
    planId: input.planId ?? '',
    verifiedAt,
    responseMs: result.responseMs,
    error: null,
  }
}

/**
 * Live HTTP adapter for an upstream VTU/aggregator.
 *
 * Configure `DATA_PROVIDER_BASE_URL` and `DATA_PROVIDER_API_KEY`. The
 * adapter POSTs JSON to configurable `/resolve-bundle`, `/purchase`, and
 * `/verify-delivery` paths and accepts `data` wrappers.
 *
 * Production never silently falls back to simulated success. Non-production
 * test/development runs may use the catalogue and simulated delivery unless
 * live provider credentials are configured.
 */
export async function resolveBundleWithProvider(
  input: BundleLookup
): Promise<ResolvedBundle> {
  const result = await providerRequest(
    process.env.DATA_PROVIDER_RESOLVE_PATH ?? '/resolve-bundle',
    input
  )
  if (!result.ok) {
    return {
      price: 0,
      available: false,
      planId: input.planId ?? null,
      reason: result.error,
    }
  }

  if (result.body.success === false) {
    return {
      price: 0,
      available: false,
      planId: result.body.planId ?? input.planId ?? null,
      reason: result.body.reason ?? result.body.error ?? 'Bundle resolution failed.',
    }
  }

  const price = Number(result.body.price)
  if (!Number.isFinite(price) || price <= 0) {
    return {
      price: 0,
      available: false,
      planId: result.body.planId ?? input.planId ?? null,
      reason: 'Data provider returned an invalid bundle price.',
    }
  }

  return {
    price,
    available: result.body.available === true,
    planId: result.body.planId ?? input.planId ?? null,
    reason: result.body.available === true
      ? null
      : result.body.reason ?? 'This bundle is no longer available.',
  }
}

export async function purchaseWithProvider(
  input: ProviderPurchaseInput
): Promise<ProviderPurchaseResult> {
  const result = await providerRequest(
    process.env.DATA_PROVIDER_PURCHASE_PATH ?? '/purchase',
    input
  )
  if (!result.ok) return { success: false, error: result.error }

  let success = result.body.success
  if (success === undefined && typeof result.body.status === 'string') {
    const status = result.body.status.toLowerCase()
    success = status === 'successful' || status === 'success'
  }
  const outcome = providerOutcome(success, result.body.status)
  return {
    success: outcome === 'successful',
    outcome,
    reference: result.body.reference,
    ...(Number.isSafeInteger(result.body.actualCost) &&
      (result.body.actualCost as number) >= 0
      ? { actualCost: result.body.actualCost }
      : {}),
    ...(Number.isSafeInteger(result.body.actualFee) &&
      (result.body.actualFee as number) >= 0
      ? { actualFee: result.body.actualFee }
      : {}),
    error:
      success === true
        ? undefined
        : result.body.error ?? 'Purchase was not accepted.',
  }
}

export async function verifyDeliveryWithProvider(
  input: ProviderDeliveryInput
): Promise<ProviderDeliveryResult> {
  const result = await providerRequest(
    process.env.DATA_PROVIDER_VERIFY_PATH ?? '/verify-delivery',
    input
  )
  if (!result.ok) return { success: false, error: result.error }

  let success = result.body.success
  if (success === undefined && typeof result.body.status === 'string') {
    const status = result.body.status.toLowerCase()
    success =
      status === 'successful' ||
      status === 'delivered' ||
      status === 'success'
  }
  const outcome = providerOutcome(success, result.body.status)
  return {
    success: outcome === 'successful',
    outcome,
    ...(Number.isSafeInteger(result.body.actualCost) &&
      (result.body.actualCost as number) >= 0
      ? { actualCost: result.body.actualCost }
      : {}),
    ...(Number.isSafeInteger(result.body.actualFee) &&
      (result.body.actualFee as number) >= 0
      ? { actualFee: result.body.actualFee }
      : {}),
    error:
      success === true
        ? undefined
        : result.body.error ?? 'Delivery was not confirmed.',
  }
}

const liveDataProvider: DataProvider = {
  resolveBundle: resolveBundleWithProvider,
  purchase: purchaseWithProvider,
  verifyDelivery: verifyDeliveryWithProvider,
}

const developmentDataProvider: DataProvider = {
  resolveBundle: resolveBundleFromCatalogue,
  purchase: simulatePurchase,
  verifyDelivery: simulateDelivery,
}

/** The default provider used by the scheduler. */
export const defaultDataProvider: DataProvider =
  process.env.NODE_ENV === 'production'
    ? liveDataProvider
    : developmentDataProvider

/**
 * Builds the deterministic transaction reference for a scheduled slot.
 *
 * The reference is derived from the schedule id and the slot instant, so a
 * retried or duplicated run produces the *same* reference. Because
 * `Transaction.ref` is unique, a duplicate charge is rejected by the
 * database even if every other guard were bypassed.
 */
export function buildTransactionRef(scheduleId: string, slot: Date): string {
  const schedulePart = scheduleId.replace(/-/g, '').slice(0, 8).toUpperCase()
  const slotPart = slot.getTime().toString(36).toUpperCase()
  return `DNA${schedulePart}${slotPart}`
}
