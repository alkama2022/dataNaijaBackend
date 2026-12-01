import crypto from 'crypto'
import { isValidWebhookSignature } from '@/lib/payments'

test('Paystack webhook validation accepts only the matching fixed-length HMAC', () => {
  const secret = 'signature-test-secret'
  const rawBody = '{"event":"charge.success"}'
  const signature = crypto.createHmac('sha512', secret).update(rawBody).digest('hex')

  expect(isValidWebhookSignature({ secret, rawBody, signature })).toBe(true)
  expect(isValidWebhookSignature({ secret, rawBody, signature: '0'.repeat(128) })).toBe(false)
  expect(isValidWebhookSignature({ secret, rawBody, signature: 'invalid' })).toBe(false)
})
