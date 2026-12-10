/**
 * Automated provider health monitoring.
 *
 * Periodically verifies that each configured provider can still be reached,
 * records every check, degrades or removes unhealthy providers from routing,
 * and restores them once they pass recovery checks.
 *
 * All of this happens server-side. Provider API credentials are read from
 * environment variables by name and are never logged or returned to the
 * frontend.
 */

import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { writeAuditLog } from '@/lib/audit'
import {
  type Provider,
  type Prisma,
  ProviderHealthCheck as HealthCheckModel,
} from '@prisma/client'

export type HealthCheckStatus = 'healthy' | 'degraded' | 'unavailable'

export interface HealthCheckResult {
  providerId: string
  providerName: string
  status: HealthCheckStatus
  responseMs: number | null
  error: string | null
}

interface ProbeBundle {
  network: string
  planType: string
  planGb: string
  planDays: string
  planId: string | null
}

/** A provider whose connectivity we can probe over HTTP. */
interface ProbeProvider {
  id: string
  name: string
  baseUrl: string | null
  apiKeyEnv: string | null
  resolvePath: string
  timeoutMs: number
}

const HEALTH_DEGRADED_RESPONSE_MS = 8000
const HEALTH_CONSECUTIVE_FAILURES_TO_DOWN = 3

function isHealthyStatus(status: string): status is HealthCheckStatus {
  return status === 'healthy' || status === 'degraded'
}

function classify(responseMs: number | null, error: string | null): HealthCheckStatus {
  if (error !== null) return 'unavailable'
  if (responseMs !== null && responseMs >= HEALTH_DEGRADED_RESPONSE_MS) {
    return 'degraded'
  }
  return 'healthy'
}

/** Credential presence only — never the value. */
function credentialConfigured(provider: Pick<Provider, 'apiKeyEnv'>): boolean {
  return Boolean(provider.apiKeyEnv && process.env[provider.apiKeyEnv]?.trim())
}

/**
 * Pings a provider's resolve endpoint with a representative bundle and
 * measures how long it takes. Returns a normalized outcome without ever
 * touching the provider's secret value.
 */
async function probeProvider(
  provider: ProbeProvider,
  bundle: ProbeBundle
): Promise<{ ok: boolean; responseMs: number | null; error: string | null }> {
  if (!provider.baseUrl || !credentialConfigured(provider)) {
    return {
      ok: false,
      responseMs: null,
      error: 'Provider is not configured (missing base URL or API credential).',
    }
  }

  const baseUrl = provider.baseUrl.replace(/\/$/, '')
  const apiKey = process.env[provider.apiKeyEnv!]?.trim() ?? ''
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), provider.timeoutMs || 15000)

  try {
    const response = await fetch(`${baseUrl}${provider.resolvePath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(bundle),
      signal: controller.signal,
    })
    const responseMs = Date.now() - startedAt
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      // Not JSON — treat as a provider error but record the timing.
    }
    if (!response.ok) {
      const message =
        body && typeof body === 'object' && 'error' in body
          ? String((body as { error?: unknown }).error)
          : 'Provider request failed.'
      return { ok: false, responseMs, error: message || 'Provider request failed.' }
    }
    return { ok: true, responseMs, error: null }
  } catch (error) {
    const responseMs = Date.now() - startedAt
    return {
      ok: false,
      responseMs:
        error instanceof Error && error.name === 'AbortError'
          ? provider.timeoutMs || 15000
          : null,
      error:
        error instanceof Error && error.name === 'AbortError'
          ? 'Provider request timed out.'
          : 'Provider is temporarily unavailable.',
    }
  } finally {
    clearTimeout(timeout)
  }
}

/** A representative bundle used only to probe connectivity. */
function probeBundleFor(
  costPlanId: string | null,
  plans: Array<{ id: string; network: { name: string }; type: string; gb: string; days: string }>
): ProbeBundle {
  const plan = plans.find((p) => p.id === costPlanId) ?? plans[0]
  if (!plan) {
    return { network: 'MTN', planType: 'SME', planGb: '1GB', planDays: '30 Days', planId: null }
  }
  return {
    network: plan.network.name,
    planType: plan.type,
    planGb: plan.gb,
    planDays: plan.days,
    planId: plan.id,
  }
}

/** Count how many of the most recent health checks failed consecutively. */
async function countConsecutiveFailures(
  tx: Prisma.TransactionClient,
  providerId: string
): Promise<number> {
  const checks = await tx.providerHealthCheck.findMany({
    where: { providerId },
    orderBy: { checkedAt: 'desc' },
    take: 10,
    select: { status: true },
  })
  let consecutive = 0
  for (const check of checks) {
    if (!isHealthyStatus(check.status)) consecutive += 1
    else break
  }
  return consecutive
}

/** Recompute uptime as the share of healthy checks over the last 30 days. */
async function recomputeUptime(
  tx: Prisma.TransactionClient,
  providerId: string
): Promise<number> {
  const since = new Date(Date.now() - 30 * 24 * 3_600_000)
  const checks = await tx.providerHealthCheck.findMany({
    where: { providerId, checkedAt: { gte: since } },
    select: { status: true },
  })
  if (checks.length === 0) return 99
  const healthy = checks.filter((check) => isHealthyStatus(check.status)).length
  return Math.round((healthy / checks.length) * 100)
}

/**
 * Run one health check for a provider.
 *
 * When a provider fails repeatedly it is marked down so the router skips it.
 * When a down provider passes a check it is restored to routing eligibility.
 */
export async function runProviderHealthCheck(
  providerId: string,
  actor: { actorType: 'admin' | 'system'; actorId?: string } = { actorType: 'system' }
): Promise<HealthCheckResult> {
  const provider = await prisma.provider.findUnique({
    where: { id: providerId },
    include: {
      costs: { select: { planId: true }, take: 1, orderBy: { updatedAt: 'desc' } },
    },
  })
  if (!provider) {
    throw new Error('Provider not found.')
  }

  const plans = await prisma.dataPlan.findMany({
    where: { isActive: true },
    include: { network: { select: { name: true } } },
    take: 20,
  })
  const bundle = probeBundleFor(provider.costs?.[0]?.planId ?? null, plans)

  const probe = await probeProvider(
    {
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl ?? null,
      apiKeyEnv: provider.apiKeyEnv ?? null,
      resolvePath: provider.resolvePath,
      timeoutMs: provider.timeoutMs,
    },
    bundle
  )

  const status = classify(probe.responseMs, probe.error)
  const now = new Date()

  const result: HealthCheckResult = {
    providerId: provider.id,
    providerName: provider.name,
    status,
    responseMs: probe.responseMs,
    error: probe.error,
  }

  await prisma.$transaction(async (tx) => {
    await tx.providerHealthCheck.create({
      data: {
        providerId: provider.id,
        status,
        responseMs: probe.responseMs ?? null,
        error: probe.error ?? null,
        checkedAt: now,
      },
    })

    const wasDown = provider.isDown
    let isDown = provider.isDown
    let healthStatus: HealthCheckStatus = status

    if (!isHealthyStatus(status)) {
      const consecutive = await countConsecutiveFailures(tx, provider.id)
      if (consecutive >= HEALTH_CONSECUTIVE_FAILURES_TO_DOWN) {
        isDown = true
        healthStatus = 'unavailable'
      }
    } else if (wasDown) {
      // Recovery: restore the provider to routing eligibility.
      isDown = false
    }

    await tx.provider.update({
      where: { id: provider.id },
      data: {
        isDown,
        healthStatus,
        lastHealthCheckAt: now,
        uptimePercent: await recomputeUptime(tx, provider.id),
        ...(status === 'unavailable' ? { lastFailureAt: now } : {}),
      },
    })
  })

  await writeAuditLog({
    actorType: actor.actorType,
    actorId: actor.actorId,
    eventType: 'provider.health.check',
    outcome: isHealthyStatus(status) ? 'success' : 'failure',
    metadata: {
      providerId: provider.id,
      providerName: provider.name,
      status,
      responseMs: probe.responseMs,
      error: probe.error,
    },
  })

  logger.info({
    event: 'provider.health.check',
    providerId: provider.id,
    providerName: provider.name,
    status,
    responseMs: probe.responseMs,
  })

  return result
}

/**
 * Run a health check for every provider that has a base URL configured,
 * concurrency-limited so a slow provider cannot block the whole sweep.
 */
export async function runAllProviderHealthChecks(
  actor: { actorType: 'admin' | 'system'; actorId?: string } = { actorType: 'system' }
): Promise<HealthCheckResult[]> {
  const providers = await prisma.provider.findMany({
    where: { baseUrl: { not: null } },
    select: { id: true },
    orderBy: { name: 'asc' },
  })

  const results: HealthCheckResult[] = []
  const concurrency = 5
  for (let i = 0; i < providers.length; i += concurrency) {
    const batch = providers.slice(i, i + concurrency)
    const outcomes = await Promise.allSettled(
      batch.map((provider) => runProviderHealthCheck(provider.id, actor))
    )
    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled') results.push(outcome.value)
      else {
        logger.error({ event: 'provider.health.batch_failed', reason: outcome.reason })
      }
    }
  }
  return results
}

/**
 * Recent health-check history for one provider, newest first.
 */
export async function getProviderHealthHistory(
  providerId: string,
  limit = 50
): Promise<Array<{
  id: string
  status: string
  responseMs: number | null
  error: string | null
  checkedAt: Date
}>> {
  return prisma.providerHealthCheck.findMany({
    where: { providerId },
    orderBy: { checkedAt: 'desc' },
    take: limit,
    select: {
      id: true,
      status: true,
      responseMs: true,
      error: true,
      checkedAt: true,
    },
  })
}

/**
 * Aggregate health snapshot for every provider: latest check, uptime and
 * consecutive failure count. Used by the providers dashboard.
 */
export interface ProviderHealthSnapshot {
  id: string
  name: string
  isActive: boolean
  isDown: boolean
  healthStatus: string | null
  lastHealthCheckAt: Date | null
  uptimePercent: number
  latestStatus: string | null
  latestResponseMs: number | null
  latestError: string | null
  consecutiveFailures: number
}

export async function getProviderHealthSnapshots(): Promise<ProviderHealthSnapshot[]> {
  const providers = await prisma.provider.findMany({
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      isActive: true,
      isDown: true,
      healthStatus: true,
      lastHealthCheckAt: true,
      uptimePercent: true,
    },
  })

  const snapshots: ProviderHealthSnapshot[] = []
  for (const provider of providers) {
    const latest = await prisma.providerHealthCheck.findFirst({
      where: { providerId: provider.id },
      orderBy: { checkedAt: 'desc' },
      select: { status: true, responseMs: true, error: true, checkedAt: true },
    })
    const recent = await prisma.providerHealthCheck.findMany({
      where: { providerId: provider.id },
      orderBy: { checkedAt: 'desc' },
      take: 10,
      select: { status: true },
    })
    let consecutive = 0
    for (const check of recent) {
      if (!isHealthyStatus(check.status as HealthCheckStatus)) consecutive += 1
      else break
    }
    snapshots.push({
      id: provider.id,
      name: provider.name,
      isActive: provider.isActive,
      isDown: provider.isDown,
      healthStatus: provider.healthStatus,
      lastHealthCheckAt: provider.lastHealthCheckAt,
      uptimePercent: provider.uptimePercent,
      latestStatus: latest?.status ?? null,
      latestResponseMs: latest?.responseMs ?? null,
      latestError: latest?.error ?? null,
      consecutiveFailures: consecutive,
    })
  }
  return snapshots
}

/**
 * Badge configuration for rendering provider health states in the UI.
 */
export function healthBadge(status: string | null, isDown: boolean, isActive: boolean) {
  if (!isActive) return { label: 'Switched off', variant: 'off' }
  if (isDown) return { label: 'Unavailable', variant: 'unavailable' }
  switch (status) {
    case 'healthy':
      return { label: 'Connected', variant: 'healthy' }
    case 'degraded':
      return { label: 'Degraded', variant: 'degraded' }
    case 'unavailable':
      return { label: 'Disconnected', variant: 'unavailable' }
    default:
      return { label: 'Unknown', variant: 'unknown' }
  }
}
