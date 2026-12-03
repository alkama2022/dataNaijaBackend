import { prisma } from '@/lib/prisma'
import { getPublicDataPrices } from '@/lib/pricing'
import { Flash, PageHeader } from '../../_components/page-parts'
import {
  addPlan,
  savePricingRule,
  saveProviderPricingPolicy,
  syncProviderPricesAction,
} from '../../actions'

function RuleFields({
  values,
}: {
  values?: {
    fixedProfit: number | null
    percentageBps: number | null
    minimumProfit: number | null
    transactionFee: number | null
    maximumSellingPrice: number | null
    isActive: boolean
  }
}) {
  return (
    <>
      <label className="lb">
        Fixed profit (₦)
        <input
          className="f"
          name="fixedProfit"
          inputMode="numeric"
          defaultValue={values?.fixedProfit ?? ''}
        />
      </label>
      <label className="lb">
        Percentage markup (basis points; 100 = 1%)
        <input
          className="f"
          name="percentageBps"
          inputMode="numeric"
          defaultValue={values?.percentageBps ?? ''}
        />
      </label>
      <label className="lb">
        Minimum profit (₦)
        <input
          className="f"
          name="minimumProfit"
          inputMode="numeric"
          defaultValue={values?.minimumProfit ?? ''}
        />
      </label>
      <label className="lb">
        Transaction fee (₦)
        <input
          className="f"
          name="transactionFee"
          inputMode="numeric"
          defaultValue={values?.transactionFee ?? ''}
        />
      </label>
      <label className="lb">
        Maximum selling price (₦)
        <input
          className="f"
          name="maximumSellingPrice"
          inputMode="numeric"
          defaultValue={values?.maximumSellingPrice ?? ''}
        />
      </label>
      <label className="lb">
        Status
        <select
          className="f"
          name="isActive"
          defaultValue={String(values?.isActive ?? true)}
        >
          <option value="true">Active</option>
          <option value="false">Disabled</option>
        </select>
      </label>
    </>
  )
}

export default async function AdminPricesPage({
  searchParams,
}: {
  searchParams: { msg?: string; error?: string }
}) {
  const [plans, providers, networks, rules] = await Promise.all([
    getPublicDataPrices(),
    prisma.provider.findMany({
      select: {
        id: true,
        name: true,
        isActive: true,
        isDown: true,
        maxPriceAgeMinutes: true,
        pricingSyncIntervalMinutes: true,
        pricingSyncStatus: true,
        pricingSyncedAt: true,
        lastPricingError: true,
      },
      orderBy: { name: 'asc' },
    }),
    prisma.network.findMany({
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    prisma.pricingRule.findMany({
      include: { network: true, plan: { include: { network: true } } },
      orderBy: [{ scope: 'asc' }, { scopeKey: 'asc' }],
    }),
  ])
  const dataTypes = ['SME', 'SME2', 'Gifting', 'Corporate Gifting', 'Awoof']

  return (
    <>
      <PageHeader
        title="Prices"
        subtitle="Verified supplier costs, customer selling prices and profit rules"
      />
      <Flash message={searchParams.msg} error={searchParams.error} />

      <section className="card" style={{ marginBottom: 14 }}>
        <div className="row sp" style={{ flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0 }}>Supplier price synchronization</h2>
            <p className="mut">
              Only fresh, verified NGN prices can be quoted or purchased.
            </p>
          </div>
          <form action={syncProviderPricesAction}>
            <button className="btn" type="submit">
              Sync prices now
            </button>
          </form>
        </div>
        {providers.length === 0 ? (
          <p className="mut">No supplier has been configured yet.</p>
        ) : (
          <div className="card tw">
            {providers.map((provider) => (
              <div className="tr" key={provider.id}>
                <strong>{provider.name}</strong>
                <span>
                  {provider.pricingSyncStatus}
                  {provider.pricingSyncedAt
                    ? ` · ${provider.pricingSyncedAt.toLocaleString()}`
                    : ''}
                </span>
                <span>
                  {provider.isActive && !provider.isDown
                    ? 'Enabled'
                    : 'Unavailable'}
                </span>
                {provider.lastPricingError ? (
                  <span className="bad">{provider.lastPricingError}</span>
                ) : null}
                <form action={saveProviderPricingPolicy} className="row">
                  <input type="hidden" name="providerId" value={provider.id} />
                  <label className="lb">
                    Max price age (minutes)
                    <input
                      className="f"
                      name="maxPriceAgeMinutes"
                      type="number"
                      min="1"
                      max="1440"
                      defaultValue={provider.maxPriceAgeMinutes}
                      required
                    />
                  </label>
                  <label className="lb">
                    Sync interval (minutes)
                    <input
                      className="f"
                      name="pricingSyncIntervalMinutes"
                      type="number"
                      min="1"
                      max="1440"
                      defaultValue={provider.pricingSyncIntervalMinutes}
                      required
                    />
                  </label>
                  <button className="btn sm" type="submit">
                    Save policy
                  </button>
                </form>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card" style={{ marginBottom: 14 }}>
        <h2>Customer catalogue prices</h2>
        <p className="mut">
          These values are calculated from the latest verified supplier cost
          and active pricing rules. Supplier costs are not shown to customers.
        </p>
        <div className="card tw">
          <div className="tr th">
            <span>Bundle</span>
            <span>Sell price</span>
            <span>Supplier price status</span>
            <span>Verified at</span>
          </div>
          {plans.map((plan) => (
            <div className="tr" key={plan.id}>
              <span>
                {plan.network.name} {plan.type} {plan.gb} - {plan.days}
              </span>
              <strong>{plan.price === null ? '—' : `₦${plan.price}`}</strong>
              <span className={plan.available ? 'ok' : 'bad'}>
                {plan.priceStatus}
              </span>
              <span>
                {plan.priceAsOf
                  ? new Date(plan.priceAsOf).toLocaleString()
                  : '—'}
              </span>
            </div>
          ))}
          {plans.length === 0 ? (
            <p className="mut empty">No active plans.</p>
          ) : null}
        </div>
      </section>

      <section className="card" style={{ marginBottom: 14 }}>
        <h2>Pricing rules</h2>
        <p className="mut">
          Fixed profit takes precedence over percentage markup. The minimum
          profit is enforced after markup; transaction fees are added once.
          A global minimum profit is required before any bundle can be sold.
        </p>

        <details style={{ marginBottom: 14 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 700 }}>
            Add or replace a pricing rule
          </summary>
          <form action={savePricingRule} className="fgrid" style={{ marginTop: 12 }}>
            <label className="lb">
              Rule scope
              <select className="f" name="scope" required>
                <option value="GLOBAL">Global</option>
                <option value="NETWORK">Network</option>
                <option value="PLAN">Bundle</option>
              </select>
            </label>
            <label className="lb">
              Network (required for network/bundle scope)
              <select className="f" name="networkId">
                <option value="">Select network</option>
                {networks.map((network) => (
                  <option key={network.id} value={network.id}>
                    {network.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="lb">
              Bundle (required for bundle scope)
              <select className="f" name="planId">
                <option value="">Select bundle</option>
                {plans.map((plan) => (
                  <option key={plan.id} value={plan.id}>
                    {plan.network.name} {plan.type} {plan.gb} - {plan.days}
                  </option>
                ))}
              </select>
            </label>
            <RuleFields />
            <button className="btn" type="submit">
              Save rule
            </button>
          </form>
        </details>

        <div className="card tw">
          {rules.map((rule) => (
            <form
              action={savePricingRule}
              className="tr"
              key={rule.id}
              style={{ alignItems: 'end' }}
            >
              <input type="hidden" name="scope" value={rule.scope} />
              <input
                type="hidden"
                name="networkId"
                value={rule.networkId ?? ''}
              />
              <input type="hidden" name="planId" value={rule.planId ?? ''} />
              <strong>
                {rule.scope === 'GLOBAL'
                  ? 'Global'
                  : rule.scope === 'NETWORK'
                    ? rule.network?.name
                    : `${rule.plan?.network.name} ${rule.plan?.type} ${rule.plan?.gb}`}
              </strong>
              <RuleFields values={rule} />
              <button className="btn sm" type="submit">
                Update
              </button>
            </form>
          ))}
          {rules.length === 0 ? (
            <p className="mut empty">No pricing rules configured yet.</p>
          ) : null}
        </div>
      </section>

      <details className="card">
        <summary style={{ cursor: 'pointer', fontWeight: 800, fontSize: 17 }}>
          Add a bundle
        </summary>
        <p className="mut" style={{ marginTop: 6 }}>
          New bundles remain unavailable until the supplier sync verifies their
          price and an applicable pricing rule is configured. The catalogue
          price below is legacy data and is not used to charge customers.
        </p>
        <form action={addPlan} className="fgrid" style={{ marginTop: 12 }}>
          <div>
            <label className="lb" htmlFor="network">
              Network
            </label>
            <select id="network" name="network" className="f" required>
              {networks.map((network) => (
                <option key={network.id} value={network.name}>
                  {network.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="lb" htmlFor="type">
              Data type
            </label>
            <select id="type" name="type" className="f" required>
              {dataTypes.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="lb" htmlFor="size">
              Plan size
            </label>
            <input id="size" name="size" className="f" placeholder="2GB" required />
          </div>
          <div>
            <label className="lb" htmlFor="sellPrice">
              Legacy catalogue value (₦)
            </label>
            <input
              id="sellPrice"
              name="sellPrice"
              className="f"
              inputMode="numeric"
              defaultValue="300"
              required
            />
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <button className="btn" type="submit">
              Add bundle
            </button>
          </div>
        </form>
      </details>
    </>
  )
}
