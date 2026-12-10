import { Flash, Note, PageHeader } from '../../_components/page-parts'
import { prisma } from '@/lib/prisma'
import {
  approveManualFunding,
  rejectManualFunding,
  savePaymentMethod,
  togglePaymentMethod,
} from '../../actions'
import { decryptPaymentField } from '@/lib/payment-encryption'

/**
 * The Payment methods tab: what each gateway charges, so the admin picks
 * the cheapest way to fund the wallets.
 */
export default async function AdminPaymentsPage({
  searchParams,
}: {
  searchParams: { msg?: string; error?: string }
}) {
  const [methods, pendingFunding] = await Promise.all([
    prisma.paymentMethod.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    prisma.walletPayment.findMany({
      where: { gateway: 'Manual', status: 'Pending' },
      include: { user: { select: { fullName: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
    }),
  ])
  return (
    <>
      <PageHeader
        title="Payment methods"
        subtitle="Gateway settings and manual funding approvals"
        tag={`${pendingFunding.length} pending`}
      />
      <Flash message={searchParams.msg} error={searchParams.error} />

      <Note>
        This panel does not connect to a payment gateway. Fee references can
        change; confirm rates directly with providers. Estimated or
        unconfirmed rates are excluded from the cheapest-rate indicator.
      </Note>

      <div className="card" style={{ marginTop: 18 }}>
        <h2 style={{ fontSize: 17, fontWeight: 800 }}>Payment method settings</h2>
        <form action={savePaymentMethod} className="fgrid" style={{ marginTop: 12 }}>
          <input className="f" name="key" placeholder="manual-transfer" required />
          <input className="f" name="name" placeholder="Payment method name" required />
          <select className="f" name="type" defaultValue="Manual">
            <option value="Gateway">Gateway</option>
            <option value="BankTransfer">Bank transfer</option>
            <option value="Manual">Manual</option>
          </select>
          <input className="f" name="gateway" defaultValue="Manual" placeholder="Gateway" />
          <input className="f" name="bankName" placeholder="Bank name" />
          <input className="f" name="accountName" placeholder="Account name" />
          <input className="f" name="accountNumber" placeholder="Account number" />
          <input className="f" name="sortOrder" inputMode="numeric" defaultValue="0" />
          <textarea className="f" name="instructions" placeholder="Customer instructions" rows={3} />
          <button className="btn" type="submit">Save payment method</button>
        </form>
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <h2 style={{ fontSize: 17, fontWeight: 800 }}>Configured methods</h2>
        {methods.map((method) => {
          const accountName = decryptPaymentField(method.accountName ?? '')
          const accountNumber = decryptPaymentField(method.accountNumber ?? '')
          const bankName = decryptPaymentField(method.bankName ?? '')
          return (
            <div className="row sp" key={method.id} style={{ borderTop: '1px solid #eee', padding: '10px 0' }}>
              <span>
                <b>{method.name}</b>
                <br /><span className="mut">{method.type} · {method.gateway}</span>
                {(method.accountName || method.accountNumber || method.bankName) && (
                  <>
                    <br />
                    <span className="mut" style={{ fontSize: 11 }}>
                      {bankName ? `${bankName} · ` : ''}
                      {accountName ? `${accountName} · ` : ''}
                      {accountNumber ? accountNumber : ''}
                    </span>
                  </>
                )}
              </span>
              <form action={togglePaymentMethod}>
                <input type="hidden" name="methodId" value={method.id} />
                <button className={method.isActive ? 'btn sm ghost' : 'btn sm'} type="submit">
                  {method.isActive ? 'Disable' : 'Enable'}
                </button>
              </form>
            </div>
          )
        })}
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <h2 style={{ fontSize: 17, fontWeight: 800 }}>Manual funding requests</h2>
        {pendingFunding.length === 0 ? (
          <p className="mut" style={{ marginTop: 8 }}>No requests waiting for review.</p>
        ) : pendingFunding.map((payment) => (
          <div key={payment.id} style={{ borderTop: '1px solid #eee', padding: '12px 0' }}>
            <p><b>{payment.user.fullName}</b> · {payment.user.phone}</p>
            <p className="mut">₦{payment.amount.toLocaleString('en-NG')} · {payment.reference}</p>
            {payment.proofUrl ? (
              <p><a href={payment.proofUrl} target="_blank" rel="noreferrer">View proof</a></p>
            ) : null}
            <form action={approveManualFunding} className="row" style={{ marginTop: 8 }}>
              <input type="hidden" name="paymentId" value={payment.id} />
              <input className="f" name="reviewNote" placeholder="Approval note" />
              <button className="btn sm" type="submit">Approve and credit</button>
            </form>
            <form action={rejectManualFunding} className="row" style={{ marginTop: 8 }}>
              <input type="hidden" name="paymentId" value={payment.id} />
              <input className="f" name="reviewNote" placeholder="Rejection reason" />
              <button className="btn sm dng" type="submit">Reject</button>
            </form>
          </div>
        ))}
      </div>
    </>
  )
}
