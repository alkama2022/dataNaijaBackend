const KYC_PROVIDER_BASE_URL = process.env.KYC_PROVIDER_BASE_URL ?? ''
const KYC_PROVIDER_TIMEOUT_MS = Number(process.env.KYC_PROVIDER_TIMEOUT_MS ?? '15000')

/** True when a live KYC verification provider is configured. */
export function isKycProviderConfigured(): boolean {
  return KYC_PROVIDER_BASE_URL !== ''
}

export interface KycVerificationInput {
  type: 'BVN' | 'NIN'
  id: string
}

export interface KycVerificationResult {
  verified: boolean
  error?: string
}

function kycTimeoutMs(): number {
  return Number.isSafeInteger(KYC_PROVIDER_TIMEOUT_MS) && KYC_PROVIDER_TIMEOUT_MS > 0
    ? KYC_PROVIDER_TIMEOUT_MS
    : 15000
}

/**
 * Asks the configured KYC provider to verify an identity number.
 *
 * Returns `verified: false` when no provider is configured or when the
 * provider did not confirm — the caller must not mark the account verified.
 * The request is authenticated with the provider bearer key (when
 * configured) and always bounded by a timeout.
 */
export async function verifyKycIdentity(
  input: KycVerificationInput
): Promise<KycVerificationResult> {
  if (!isKycProviderConfigured()) {
    return { verified: false, error: 'KYC provider is not configured.' }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  const apiKey = process.env.KYC_PROVIDER_API_KEY?.trim()
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), kycTimeoutMs())
  try {
    const response = await fetch(
      `${KYC_PROVIDER_BASE_URL.replace(/\/$/, '')}/verify`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: input.type, id: input.id }),
        signal: controller.signal,
      }
    )

    const body = (await response.json().catch(() => null)) as
      | { verified?: boolean; message?: string }
      | null
    if (!response.ok || body?.verified !== true) {
      return { verified: false, error: body?.message ?? 'KYC verification failed.' }
    }

    return { verified: true }
  } catch (error) {
    const timedOut =
      typeof error === 'object' &&
      error !== null &&
      (error as { name?: string }).name === 'AbortError'
    return {
      verified: false,
      error: timedOut
        ? 'KYC verification provider timed out.'
        : 'KYC verification provider could not be reached.',
    }
  } finally {
    clearTimeout(timeout)
  }
}
