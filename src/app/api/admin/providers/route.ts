import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireAdmin } from '@/lib/admin/session'
import { writeAuditLog } from '@/lib/audit'
import { z } from 'zod'

const providerSchema = z.object({
  name: z.string().min(2).max(80),
  baseUrl: z.string().optional().nullable(),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, {
    message: 'Use a variable name such as PROVIDER_A_API_KEY.',
  }),
  resolvePath: z.string().default('/resolve-bundle'),
  purchasePath: z.string().default('/purchase'),
  verifyPath: z.string().default('/verify-delivery'),
  timeoutMs: z.number().int().min(1000).max(120000).default(15000),
  walletLowThreshold: z.number().int().min(0).default(10000),
  maxSingleTransaction: z.number().int().positive().optional().nullable(),
  defaultRoutingPriority: z.number().int().min(0).max(1000).default(0),
  supportedNetworks: z.array(z.string()).default([]),
  supportedServices: z.array(z.string()).default([]),
})

/** List every provider with its credential status and latest health snapshot. */
export async function GET() {
  await requireAdmin()

  const [providers, snapshots] = await Promise.all([
    prisma.provider.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: {
            transactions: { where: { date: { gte: new Date(Date.now() - 7 * 24 * 3_600_000) } } },
          },
        },
        costs: { select: { planId: true, cost: true } },
      },
    }),
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    (async () => {
      const { getProviderHealthSnapshots } = await import('@/lib/admin/health')
      return getProviderHealthSnapshots()
    })(),
  ])

  const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]))

  const rows = providers.map((provider) => {
    const credentialConfigured = Boolean(
      provider.apiKeyEnv && process.env[provider.apiKeyEnv]?.trim()
    )
    const snapshot = snapshotById.get(provider.id)
    return {
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKeyEnv: provider.apiKeyEnv,
      credentialConfigured,
      resolvePath: provider.resolvePath,
      purchasePath: provider.purchasePath,
      verifyPath: provider.verifyPath,
      timeoutMs: provider.timeoutMs,
      isActive: provider.isActive,
      isDown: provider.isDown,
      walletBalance: provider.walletBalance,
      walletLowThreshold: provider.walletLowThreshold,
      maxSingleTransaction: provider.maxSingleTransaction,
      healthStatus: provider.healthStatus,
      lastHealthCheckAt: provider.lastHealthCheckAt,
      uptimePercent: provider.uptimePercent,
      defaultRoutingPriority: provider.defaultRoutingPriority,
      supportedNetworks: provider.supportedNetworks,
      supportedServices: provider.supportedServices,
      lastFailureAt: provider.lastFailureAt,
      credentialLastRotatedAt: provider.credentialLastRotatedAt,
      pricingSyncStatus: provider.pricingSyncStatus,
      pricingSyncedAt: provider.pricingSyncedAt,
      lastPricingError: provider.lastPricingError,
      planCount: provider.costs.length,
      latestStatus: snapshot?.latestStatus ?? null,
      latestResponseMs: snapshot?.latestResponseMs ?? null,
      latestError: snapshot?.latestError ?? null,
      consecutiveFailures: snapshot?.consecutiveFailures ?? 0,
      weekTransactions: provider._count.transactions,
    }
  })

  return NextResponse.json(rows)
}

/** Register a new provider. Secrets stay in environment variables. */
export async function POST(request: NextRequest) {
  await requireAdmin()

  try {
    const body = await request.json()
    const parsed = providerSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const {
      name,
      baseUrl,
      apiKeyEnv,
      resolvePath,
      purchasePath,
      verifyPath,
      timeoutMs,
      walletLowThreshold,
      maxSingleTransaction,
      defaultRoutingPriority,
      supportedNetworks,
      supportedServices,
    } = parsed.data

    const existing = await prisma.provider.findUnique({ where: { name } })
    if (existing) {
      return NextResponse.json({ error: 'A provider with this name already exists.' }, { status: 409 })
    }

    if (baseUrl) {
      try {
        const url = new URL(baseUrl)
        if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
          return NextResponse.json({ error: 'Production provider URLs must use HTTPS.' }, { status: 400 })
        }
      } catch {
        return NextResponse.json({ error: 'Enter a valid provider base URL.' }, { status: 400 })
      }
    }

    const provider = await prisma.provider.create({
      data: {
        name,
        adapterKey: 'generic-http-v1',
        baseUrl: baseUrl || null,
        apiKeyEnv,
        resolvePath,
        purchasePath,
        verifyPath,
        timeoutMs,
        walletLowThreshold,
        maxSingleTransaction: maxSingleTransaction ?? null,
        defaultRoutingPriority,
        supportedNetworks: supportedNetworks ?? [],
        supportedServices: supportedServices ?? [],
        isActive: true,
      },
    })

    await writeAuditLog({
      actorType: 'admin',
      eventType: 'admin.provider.created',
      outcome: 'success',
      metadata: { name, baseUrl: baseUrl || null, apiKeyEnv },
    })

    return NextResponse.json(provider, { status: 201 })
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === 'P2002'
    ) {
      return NextResponse.json({ error: 'A provider with this name already exists.' }, { status: 409 })
    }
    throw error
  }
}
