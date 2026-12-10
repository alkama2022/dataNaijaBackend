import Link from 'next/link'
import { prisma } from '@/lib/prisma'
import {
  getProviderHealthSnapshots,
  healthBadge,
} from '@/lib/admin/health'
import { getProviderCredentialStatus, validateProviderConfig } from '@/lib/admin/provider-config'
import { getSettings, settingNumber } from '@/lib/admin/settings'
import { getProviderHealth, naira } from '@/lib/admin/analytics'
import { Flash, Note, PageHeader, EmptyRow } from '../../_components/page-parts'
import {
  addProvider,
  toggleProviderActive,
  toggleProviderOutage,
  recordProviderBalance,
  editProvider,
  deleteProvider,
  testProviderConnection,
  runAllHealthChecksAction,
  saveRoutingSettings,
  syncProviderPricesAction,
} from '../../actions'

interface ProviderRow {
  id: string
  name: string
  baseUrl: string | null
  apiKeyEnv: string | null
  credentialConfigured: boolean
  credentialIssue: string | null
  resolvePath: string
  purchasePath: string
  verifyPath: string
  timeoutMs: number
  isActive: boolean
  isDown: boolean
  walletBalance: number
  walletLowThreshold: number
  maxSingleTransaction: number | null
  healthStatus: string | null
  lastHealthCheckAt: Date | null
  uptimePercent: number
  defaultRoutingPriority: number
  supportedNetworks: string[]
  supportedServices: string[]
  lastFailureAt: Date | null
  latestStatus: string | null
  latestResponseMs: number | null
  latestError: string | null
  consecutiveFailures: number
  configIssues: Array<{ field: string; message: string }>
  weekTransactions: number
  costs: Array<{ planId: string; cost: number }>
  /** Transaction-based delivery metrics. */
  reliability: number
  faultRate: number
  dayOrders: number
  avgResponseMs: number
}

/**
 * The Providers tab: provider configuration, credential status, health
 * monitoring, intelligent routing and pricing intelligence.
 */
export default async function AdminProvidersPage({
  searchParams,
}: {
  searchParams: { msg?: string; error?: string; plan?: string }
}) {
  const [providersRaw, plans, settings, snapshots] = await Promise.all([
    prisma.provider.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: {
            transactions: {
              where: {
                date: { gte: new Date(Date.now() - 7 * 24 * 3_600_000) },
              },
            },
          },
        },
        costs: { select: { planId: true, cost: true } },
        routingPriorities: {
          where: { isActive: true },
          orderBy: { priority: 'desc' },
          take: 3,
        },
      },
    }),
    prisma.dataPlan.findMany({
      include: { network: { select: { name: true } } },
      orderBy: [{ network: { name: 'asc' } }, { price: 'asc' }],
    }),
    getSettings(),
    getProviderHealthSnapshots(),
  ])

  const healthRows = await getProviderHealth()

  const snapshotById = new Map(
    snapshots.map((snapshot) => [snapshot.id, snapshot])
  )
  const healthById = new Map(healthRows.map((row) => [row.id, row]))

  const providers: ProviderRow[] = providersRaw.map((provider) => {
    const credential = getProviderCredentialStatus({
      apiKeyEnv: provider.apiKeyEnv,
      credentialLastRotatedAt: provider.credentialLastRotatedAt,
      baseUrl: provider.baseUrl,
    })
    const configIssues = validateProviderConfig({
      baseUrl: provider.baseUrl,
      apiKeyEnv: provider.apiKeyEnv ?? '',
      resolvePath: provider.resolvePath,
      purchasePath: provider.purchasePath,
      verifyPath: provider.verifyPath,
      timeoutMs: provider.timeoutMs,
    })
    const snapshot = snapshotById.get(provider.id)
    const healthRow = healthById.get(provider.id)
    const supportedNetworks: string[] = Array.isArray(
      provider.supportedNetworks
    )
      ? provider.supportedNetworks.filter(
          (value): value is string => typeof value === 'string'
        )
      : []
    const supportedServices: string[] = Array.isArray(
      provider.supportedServices
    )
      ? provider.supportedServices.filter(
          (value): value is string => typeof value === 'string'
        )
      : []
    return {
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKeyEnv: provider.apiKeyEnv,
      credentialConfigured: credential.configured,
      credentialIssue: credential.issue,
      resolvePath: provider.resolvePath,
      purchasePath: provider.purchasePath,
      verifyPath: provider.verifyPath,
      timeoutMs: provider.timeoutMs,
      isActive: provider.isActive,
      isDown: provider.isDown,
      walletBalance: provider.walletBalance,
      walletLowThreshold: provider.walletLowThreshold,
      maxSingleTransaction: provider.maxSingleTransaction ?? null,
      healthStatus: provider.healthStatus,
      lastHealthCheckAt: provider.lastHealthCheckAt,
      uptimePercent: provider.uptimePercent,
      defaultRoutingPriority: provider.defaultRoutingPriority,
      reliability: healthRow?.reliability ?? 100,
      faultRate: healthRow?.faultRate ?? 0,
      dayOrders: healthRow?.dayOrders ?? 0,
      avgResponseMs: healthRow?.avgResponseMs ?? 0,
      supportedNetworks,
      supportedServices,
      lastFailureAt: provider.lastFailureAt,
      latestStatus: snapshot?.latestStatus ?? null,
      latestResponseMs: snapshot?.latestResponseMs ?? null,
      latestError: snapshot?.latestError ?? null,
      consecutiveFailures: snapshot?.consecutiveFailures ?? 0,
      configIssues,
      weekTransactions: provider._count.transactions,
      costs: provider.costs.map((cost) => ({ planId: cost.planId, cost: cost.cost })),
    }
  })

  const counts = {
    total: providers.length,
    active: providers.filter((p) => p.isActive && !p.isDown).length,
    degraded: providers.filter(
      (p) => p.isActive && !p.isDown && p.latestStatus === 'degraded'
    ).length,
    unavailable: providers.filter(
      (p) => p.isActive && !p.isDown && p.latestStatus === 'unavailable'
    ).length,
    down: providers.filter((p) => p.isDown).length,
    off: providers.filter((p) => !p.isActive).length,
    lowWallet: providers.filter(
      (p) => p.walletBalance < p.walletLowThreshold
    ).length,
    misconfigured: providers.filter((p) => !p.credentialConfigured).length,
  }

  const weights = {
    price: settingNumber(settings, 'routing.weight.price', 40),
    reliability: settingNumber(settings, 'routing.weight.reliability', 30),
    fault: settingNumber(settings, 'routing.weight.fault', 20),
    availability: settingNumber(settings, 'routing.weight.availability', 10),
  }

  const selectedPlanId = searchParams.plan ?? plans[0]?.id ?? ''

  return (
    <>
      <PageHeader
        title="Providers"
        subtitle="Smart routing and data supplier health"
      />
      <Flash message={searchParams.msg} error={searchParams.error} />

      <Note>
        Provider API credentials live in server environment variables
        (for example `PROVIDER_A_API_KEY`) and are referenced by name. The
        dashboard only shows whether a credential is configured — never its
        value.
      </Note>

      {/* ── Summary ───────────────────────────────────────────── */}
      <div className="kpis" style={{ marginBottom: 18 }}>
        <div className="card">
          <p className="mut">Configured providers</p>
          <p className="k">{counts.total}</p>
          <p className="mut">Across all networks</p>
        </div>
        <div className="card">
          <p className="mut">Connected</p>
          <p className="k p-s">{counts.active}</p>
          <p className="mut">Healthy and routable</p>
        </div>
        <div className="card">
          <p className="mut">Degraded</p>
          <p className="k p-p">{counts.degraded}</p>
          <p className="mut">Slow but reachable</p>
        </div>
        <div className="card">
          <p className="mut">Unavailable</p>
          <p className="k p-f">{counts.unavailable}</p>
          <p className="mut">Failing health checks</p>
        </div>
        <div className="card">
          <p className="mut">Switched off</p>
          <p className="k p-n">{counts.off}</p>
          <p className="mut">Excluded from routing</p>
        </div>
        <div className="card">
          <p className="mut">Low wallet</p>
          <p className="k p-f">{counts.lowWallet}</p>
          <p className="mut">Below top-up threshold</p>
        </div>
      </div>

      <div style={{ marginBottom: 10 }}>
        <form action={runAllHealthChecksAction} className="row" style={{ gap: 10 }}>
          <button className="btn sm" type="submit">Run health checks now</button>
          <p className="mut" style={{ margin: 0 }}>
            Verifies connectivity for every configured provider. Providers
            that fail repeatedly are paused from routing until they recover.
          </p>
        </form>
        <form action={syncProviderPricesAction} className="row" style={{ gap: 10, marginTop: 8 }}>
          <button className="btn sm" type="submit">Sync live prices now</button>
          <p className="mut" style={{ margin: 0 }}>
            Calls each provider&apos;s resolve endpoint for every active bundle and
            records live costs. Used by intelligent routing and margin
            calculations.
          </p>
        </form>
      </div>

      {/* ── Add provider ──────────────────────────────────────── */}
      <div className="card" style={{ marginBottom: 18 }}>
        <h2 style={{ fontSize: 17, fontWeight: 800 }}>Add data provider</h2>
        <form action={addProvider} className="fgrid" style={{ marginTop: 12 }}>
          <input
            className="f"
            name="name"
            placeholder="Provider name (e.g. Toppa)"
            required
          />
          <input
            className="f"
            name="baseUrl"
            placeholder="https://provider.example.com"
          />
          <input
            className="f"
            name="apiKeyEnv"
            placeholder="PROVIDER_A_API_KEY"
            required
          />
          <input
            className="f"
            name="resolvePath"
            defaultValue="/resolve-bundle"
            placeholder="/resolve-bundle"
          />
          <input
            className="f"
            name="purchasePath"
            defaultValue="/purchase"
            placeholder="/purchase"
          />
          <input
            className="f"
            name="verifyPath"
            defaultValue="/verify-delivery"
            placeholder="/verify-delivery"
          />
          <input
            className="f"
            name="timeoutMs"
            inputMode="numeric"
            defaultValue="15000"
            placeholder="15000"
          />
          <input
            className="f"
            name="supportedNetworks"
            placeholder="MTN, Airtel, Glo, 9mobile (leave blank for all)"
          />
          <input
            className="f"
            name="supportedServices"
            placeholder="data, airtime (leave blank for all)"
          />
          <button className="btn" type="submit">Add provider</button>
          <p className="mut" style={{ gridColumn: '1 / -1', fontSize: 12 }}>
            Only the credential variable name is stored. Set the value of
            {`PROVIDER_A_API_KEY`} on the server before the provider can be
            used.
          </p>
        </form>
      </div>

      {/* ── Provider list ─────────────────────────────────────── */}
      <div className="card">
        <h2 style={{ fontSize: 17, fontWeight: 800, marginBottom: 10 }}>
          Provider registry
        </h2>

        {providers.length === 0 ? (
          <EmptyRow columns={8}>No providers configured yet.</EmptyRow>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table
              style={{
                width: '100%',
                borderCollapse: 'collapse',
                fontSize: 13,
                minWidth: 980,
              }}
            >
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '2px solid #e3eae6' }}>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Provider</th>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Networks</th>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Status &amp; uptime</th>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Wallet</th>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Delivery</th>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Last check &amp; response</th>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Config</th>
                  <th style={{ padding: '10px 8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {providers.map((provider) => {
                  const badge = healthBadge(
                    provider.latestStatus,
                    provider.isDown,
                    provider.isActive
                  )
                  const configOk = provider.configIssues.length === 0
                  return (
                    <tr
                      key={provider.id}
                      style={{
                        borderBottom: '1px solid #e9efeb',
                        verticalAlign: 'top',
                      }}
                    >
                      <td style={{ padding: '10px 8px', fontWeight: 700 }}>
                        {provider.name}
                        <p className="mut" style={{ fontSize: 11, marginTop: 2 }}>
                          {provider.baseUrl ?? 'No base URL'}
                        </p>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        {provider.supportedNetworks.length
                          ? provider.supportedNetworks.join(', ')
                          : 'All networks'}
                        <br />
                        <span className="mut" style={{ fontSize: 11 }}>
                          {provider.supportedServices.length
                            ? provider.supportedServices.join(', ')
                            : 'All services'}
                        </span>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <span
                          className={`pill ${badgeVariant(badge.variant)}`}
                          style={{ fontSize: 11 }}
                        >
                          {badge.label}
                        </span>
                        {provider.consecutiveFailures > 0 && (
                          <span className="mut" style={{ fontSize: 10, marginLeft: 6 }}>
                            {provider.consecutiveFailures} consecutive failure(s)
                          </span>
                                                    )}
                        {provider.latestError && (
                          <p className="mut bad" style={{ fontSize: 11, marginTop: 4 }}>
                            {provider.latestError}
                          </p>
                                                    )}
                        <p className="mut" style={{ fontSize: 10, marginTop: 4 }}>
                          Uptime {provider.uptimePercent.toFixed(0)}%
                        </p>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <p className={`k ${provider.walletBalance < provider.walletLowThreshold ? 'bad' : 'ok'}`} style={{ margin: 0 }}>
                          {naira(provider.walletBalance)}
                        </p>
                        <p className="mut" style={{ fontSize: 11, margin: 0 }}>
                          {provider.walletBalance < provider.walletLowThreshold
                            ? `Below ₦${provider.walletLowThreshold.toLocaleString('en-NG')}`
                            : `Threshold ₦${provider.walletLowThreshold.toLocaleString('en-NG')}`}
                        </p>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <p style={{ margin: 0, fontWeight: 700 }}>
                          {provider.reliability.toFixed(0)}% success
                        </p>
                        <p className="mut" style={{ fontSize: 11, margin: '2px 0 0' }}>
                          {provider.faultRate.toFixed(0)}% fault rate ·{' '}
                          {provider.dayOrders} orders today
                        </p>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <p className="mut" style={{ fontSize: 11, margin: 0 }}>
                          {provider.lastHealthCheckAt
                            ? new Date(provider.lastHealthCheckAt).toLocaleString('en-NG', {
                                day: 'numeric',
                                month: 'short',
                                hour: '2-digit',
                                minute: '2-digit',
                              })
                            : 'Never'}
                        </p>
                        {provider.latestResponseMs !== null && (
                          <p className="mut" style={{ fontSize: 11, margin: '2px 0 0' }}>
                            {provider.latestResponseMs} ms last check
                          </p>
                        )}
                        {provider.avgResponseMs > 0 && (
                          <p className="mut" style={{ fontSize: 11, margin: '2px 0 0' }}>
                            {Math.round(provider.avgResponseMs)} ms avg
                          </p>
                        )}
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        {configOk ? (
                          <span className="pill p-s" style={{ fontSize: 10 }}>OK</span>
                        ) : (
                          <span className="pill p-f" style={{ fontSize: 10 }}>
                            Issue
                          </span>
                        )}
                        {provider.credentialIssue ? (
                          <p className="mut bad" style={{ fontSize: 10, marginTop: 4 }}>
                            {provider.credentialIssue}
                          </p>
                        ) : provider.configIssues.length > 0 ? (
                          <p className="mut bad" style={{ fontSize: 10, marginTop: 4 }}>
                            {provider.configIssues[0].message}
                          </p>
                        ) : null}
                        {!provider.credentialConfigured && provider.apiKeyEnv ? (
                          <p className="mut" style={{ fontSize: 11, marginTop: 4 }}>
                            Set {provider.apiKeyEnv}
                          </p>
                        ) : null}
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <div className="row" style={{ flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                          <form action={toggleProviderActive} className="row">
                            <input type="hidden" name="providerId" value={provider.id} />
                            <button
                              className={`sw ${provider.isActive ? 'on' : ''}`}
                              aria-label={`Switch ${provider.name} on or off`}
                              type="submit"
                              title={provider.isActive ? 'Switch off' : 'Switch on'}
                            />
                          </form>
                          <form action={testProviderConnection} className="row" style={{ width: '100%' }}>
                            <input type="hidden" name="providerId" value={provider.id} />
                            <button className="btn sm ghost" type="submit">Test connection</button>
                          </form>
                          <form action={recordProviderBalance} className="row" style={{ width: '100%' }}>
                            <input type="hidden" name="providerId" value={provider.id} />
                            <input
                              className="f"
                              style={{ width: 110 }}
                              name="amount"
                              inputMode="numeric"
                              placeholder="Wallet top-up"
                            />
                            <button className="btn sm ghost" type="submit">Record balance</button>
                          </form>
                          <form action={toggleProviderOutage} className="row" style={{ width: '100%' }}>
                            <input type="hidden" name="providerId" value={provider.id} />
                            <button className="btn sm ghost" type="submit">
                              {provider.isDown ? 'Mark available' : 'Mark unavailable'}
                            </button>
                          </form>
                          <details style={{ width: '100%', marginTop: 4 }}>
                            <summary style={{ cursor: 'pointer', fontSize: 11, color: '#0a7a4c', fontWeight: 700 }}>
                              Edit provider
                            </summary>
                            <form action={editProvider} className="fgrid" style={{ marginTop: 8, gap: 8, fontSize: 12 }}>
                              <input type="hidden" name="providerId" value={provider.id} />
                              <input className="f" name="name" defaultValue={provider.name} required />
                              <input className="f" name="baseUrl" defaultValue={provider.baseUrl ?? ''} placeholder="https://provider.example.com" />
                              <input className="f" name="apiKeyEnv" defaultValue={provider.apiKeyEnv ?? ''} required />
                              <input className="f" name="resolvePath" defaultValue={provider.resolvePath} />
                              <input className="f" name="purchasePath" defaultValue={provider.purchasePath} />
                              <input className="f" name="verifyPath" defaultValue={provider.verifyPath} />
                              <input className="f" name="timeoutMs" inputMode="numeric" defaultValue={String(provider.timeoutMs)} />
                              <input className="f" name="walletLowThreshold" inputMode="numeric" defaultValue={String(provider.walletLowThreshold)} />
                              <input className="f" name="maxSingleTransaction" inputMode="numeric" defaultValue={provider.maxSingleTransaction ?? ''} placeholder="Max single tx" />
                              <input className="f" name="defaultRoutingPriority" inputMode="numeric" defaultValue={String(provider.defaultRoutingPriority)} placeholder="Priority" />
                              <input className="f" name="supportedNetworks" defaultValue={provider.supportedNetworks.join(', ')} placeholder="MTN, Airtel" />
                              <input className="f" name="supportedServices" defaultValue={provider.supportedServices.join(', ')} placeholder="data, airtime" />
                              <button className="btn" type="submit">Save changes</button>
                            </form>
                          </details>
                          {provider.weekTransactions === 0 ? null : (
                            <form action={deleteProvider} className="row" style={{ width: '100%', marginTop: 4 }}>
                              <input type="hidden" name="providerId" value={provider.id} />
                              <button className="btn sm dng" type="submit" onClick={(e) => {
                                if (!confirm(`Remove ${provider.name}? This cannot be undone if it has no transactions.`)) e.preventDefault()
                              }}>Remove provider</button>
                            </form>
                          )}
                          {provider.weekTransactions > 0 && (
                            <p className="mut bad" style={{ fontSize: 10, marginTop: 4 }}>
                              Has transactions — switch off instead of removing.
                            </p>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Pricing intelligence ──────────────────────────────── */}
      <div className="card" style={{ marginTop: 18 }}>
        <h2 style={{ fontSize: 17, fontWeight: 800, marginBottom: 10 }}>
          Pricing intelligence
        </h2>
        <p className="mut" style={{ marginBottom: 10 }}>
          Compare what each supplier charges for identical bundles. Prices
          come from live provider integrations (price sync), not hardcoded
          data.
        </p>

        <div className="row wrap" style={{ marginBottom: 10, gap: 8 }}>
          {plans.map((plan) => (
            <Link
              key={plan.id}
              href={`/admin/providers?plan=${plan.id}`}
              className={
                'chip ' + (plan.id === selectedPlanId ? 'on' : '')
              }
            >
              {plan.network.name} {plan.gb}
            </Link>
          ))}
        </div>

        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 900, marginTop: 10 }}>
          <thead>
            <tr style={{ textAlign: 'left', borderBottom: '2px solid #e3eae6' }}>
              <th style={{ padding: '8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Bundle</th>
              <th style={{ padding: '8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Supplier</th>
              <th style={{ padding: '8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Cost</th>
              <th style={{ padding: '8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Sell price</th>
              <th style={{ padding: '8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Margin</th>
              <th style={{ padding: '8px', color: '#5f6f66', fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Routing pick</th>
            </tr>
          </thead>
          <tbody>
            {plans.slice(0, 12).map((plan) => {
              interface PriceOffer {
                provider: ProviderRow
                cost: number
              }
              const planOffers = providers
                .map((provider) => {
                  const cost = provider.costs.find((c) => c.planId === plan.id)
                  return { provider, cost: cost?.cost ?? null }
                })
                .filter((offer): offer is PriceOffer => offer.cost !== null)
                .sort((a, b) => (a.cost < b.cost ? -1 : 1))
              const cheapest = planOffers[0]
              return (
                <tr key={plan.id} style={{ borderBottom: '1px solid #e9efeb' }}>
                  <td style={{ padding: '8px', fontWeight: 700 }}>
                    {plan.network.name} {plan.gb} · {plan.type}
                  </td>
                  <td style={{ padding: '8px' }}>
                    {planOffers.map((offer) => (
                      <div key={offer.provider.id} style={{ marginBottom: 4 }}>
                        <p style={{ margin: 0, fontWeight: 700 }}>
                          {offer.provider.name}
                        </p>
                        <p
                          className={`k ${
                            offer.cost === cheapest?.cost ? 'ok' : ''
                          }`}
                          style={{ margin: '2px 0 0', fontSize: 12 }}
                        >
                          {naira(offer.cost!)}
                        </p>
                        {offer.cost === cheapest?.cost && (
                          <span className="pill p-s" style={{ fontSize: 9 }}>
                            Cheapest
                          </span>
                        )}
                      </div>
                    ))}
                  </td>
                  <td style={{ padding: '8px' }}>
                    {planOffers.length === 0 ? (
                      <p style={{ margin: 0, color: '#5f6f66' }}>
                        No price recorded
                      </p>
                    ) : (
                      <>
                        <p style={{ margin: 0, fontWeight: 700 }}>
                          {naira(cheapest!.cost!)} cheapest
                        </p>
                        <p className="mut" style={{ margin: '2px 0 0', fontSize: 11 }}>
                          by {cheapest!.provider.name}
                        </p>
                      </>
                    )}
                  </td>
                  <td style={{ padding: '8px' }}>
                    <p style={{ margin: 0 }}>{naira(plan.price)}</p>
                  </td>
                  <td style={{ padding: '8px' }}>
                    {planOffers.length === 0 ? (
                      <p style={{ margin: 0, color: '#5f6f66' }}>
                        —
                      </p>
                    ) : cheapest ? (
                      <p
                        className={`k ${
                          plan.price - cheapest.cost < 30 ? 'bad' : 'ok'
                        }`}
                        style={{ margin: 0 }}
                      >
                        {naira(plan.price - cheapest.cost)}
                      </p>
                    ) : null}
                  </td>
                  <td style={{ padding: '8px' }}>
                    {planOffers.length === 0 ? (
                      <p style={{ margin: 0, color: '#5f6f66' }}>
                        Unroutable
                      </p>
                    ) : cheapest ? (
                      <p style={{ margin: 0 }}>{cheapest.provider.name}</p>
                    ) : null}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>

        {plans.length > 12 && (
          <p className="mut" style={{ marginTop: 8 }}>
            Showing the first 12 bundles. Use the bundle chips above to
            inspect a specific bundle.
          </p>
        )}
      </div>

      {/* ── Routing settings ──────────────────────────────────── */}
      <div className="card" style={{ marginTop: 18 }}>
        <h2 style={{ fontSize: 17, fontWeight: 800, marginBottom: 6 }}>
          Intelligent routing
        </h2>
        <p className="mut" style={{ marginBottom: 10 }}>
          Orders are routed to the provider with the best smart score — cost,
          reliability, fault rate and availability — while skipping
          providers that are switched off, down, short of balance, or
          incompatible with the bundle network. Routing priorities tilt
          the score toward a preferred supplier.
        </p>

        <form action={saveRoutingSettings} style={{ marginTop: 12 }}>
          <p className="lb">Routing mode</p>
          <div className="row" style={{ flexWrap: 'wrap', marginBottom: 10 }}>
            {(['smart', 'cheap'] as const).map((mode) => (
              <label key={mode} className="row">
                <input
                  type="radio"
                  name="mode"
                  value={mode}
                  defaultChecked={settings['routing.mode'] === mode}
                />
                <span style={{ fontWeight: 700, fontSize: 13, marginLeft: 6 }}>
                  {mode === 'smart' ? 'Smart score' : 'Cheapest only'}
                </span>
              </label>
            ))}
          </div>

          <div className="fgrid" style={{ margin: '10px 0 10px' }}>
            {[
              { name: 'weightPrice', key: 'price', label: 'Price', hint: 'Lower cost scores higher' },
              { name: 'weightReliability', key: 'reliability', label: 'Reliability', hint: 'Delivery success, last 7 days' },
              { name: 'weightFault', key: 'fault', label: 'Fault rate', hint: 'Errors and timeouts, last 24 hours' },
              { name: 'weightAvailability', key: 'availability', label: 'Availability', hint: 'Uptime from health checks' },
            ].map((field) => (
              <div key={field.name}>
                <div className="row sp">
                  <label className="lb" htmlFor={field.name}>{field.label}</label>
                  <b>{weights[field.key as keyof typeof weights]}</b>
                </div>
                <input
                  id={field.name}
                  type="range"
                  min="0"
                  max="100"
                  name={field.name}
                  defaultValue={weights[field.key as keyof typeof weights]}
                />
                <p className="mut" style={{ fontSize: 12 }}>{field.hint}</p>
              </div>
            ))}
          </div>

          <div className="row">
            <button className="btn" type="submit">Save routing rules</button>
          </div>
        </form>
      </div>
    </>
  )
}

function badgeVariant(variant: string) {
  switch (variant) {
    case 'healthy': return 'p-s'
    case 'degraded': return 'p-p'
    case 'unavailable': return 'p-f'
    case 'off': return 'p-n'
    default: return 'p-n'
  }
}
