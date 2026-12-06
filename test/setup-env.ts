/**
 * Jest bootstrap.
 *
 * Points the Prisma client at the test database before any module is
 * loaded. The tests use their own PostgreSQL schema (`dn_test`) so they
 * can never touch the data the development server is using.
 *
 * Override the URL with the `DATABASE_URL` environment variable when
 * running against your own PostgreSQL instance.
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://datanaija:dnpassword@localhost:5433/datanaija?schema=dn_test'

process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret'
process.env.CRON_SECRET = process.env.CRON_SECRET ?? 'test-cron-secret'
process.env.DATA_PROVIDER_BASE_URL =
  process.env.DATA_PROVIDER_BASE_URL ?? 'http://provider.test'
process.env.DATA_PROVIDER_API_KEY =
  process.env.DATA_PROVIDER_API_KEY ?? 'test-provider-key'

globalThis.fetch = (async (_input, init) => {
  const body = init?.body
    ? JSON.parse(String(init.body)) as { planId?: string }
    : {}
  return new Response(
    JSON.stringify({
      success: true,
      available: true,
      cost: 270,
      fee: 0,
      currency: 'NGN',
      planId: body.planId ?? null,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )
}) as typeof fetch
