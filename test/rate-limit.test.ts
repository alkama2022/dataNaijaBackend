import { randomBytes } from 'crypto'
import { consume, resetRateLimit } from '@/lib/rate-limit'

test('rate-limit buckets are shared in PostgreSQL and enforce the fixed window', async () => {
  const key = `test:${randomBytes(8).toString('hex')}`
  await resetRateLimit(key)

  try {
    const first = await consume(key, { limit: 1, windowMs: 60_000 })
    const second = await consume(key, { limit: 1, windowMs: 60_000 })

    expect(first.allowed).toBe(true)
    expect(first.remaining).toBe(0)
    expect(second.allowed).toBe(false)
    expect(second.remaining).toBe(0)
    expect(second.retryAfterMs).toBeGreaterThan(0)
  } finally {
    await resetRateLimit(key)
  }
})
