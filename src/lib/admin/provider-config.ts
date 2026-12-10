/**
 * Secure provider credential configuration.
 *
 * Provider API keys and secrets live exclusively in server environment
 * variables (e.g. `PROVIDER_A_API_KEY`). The Provider row stores only the
 * variable *name* (`apiKeyEnv`). Nothing in these helpers ever reads or
 * returns a secret value — they only report whether a credential is
 * configured, so the admin dashboard can show configuration status safely.
 */

import { type Provider } from '@prisma/client'

/**
 * What the admin may safely see about a provider's credential: whether the
 * referenced environment variable is set, its name, and when it was last
 * rotated. The secret value itself is never included.
 */
export interface ProviderCredentialStatus {
  /** The environment variable name, e.g. `PROVIDER_A_API_KEY`, or null. */
  variableName: string | null
  /** True when the referenced environment variable is present and non-empty. */
  configured: boolean
  /** When the admin last recorded a credential rotation. */
  lastRotatedAt: Date | null
  /** Human-readable configuration problem, if any. */
  issue: string | null
}

/** Read-only credential status for a provider. Never reveals the secret. */
export function getProviderCredentialStatus(
  provider: Pick<
    Provider,
    'apiKeyEnv' | 'credentialLastRotatedAt' | 'baseUrl'
  >
): ProviderCredentialStatus {
  const variableName = provider.apiKeyEnv ?? null
  let issue: string | null = null

  if (!variableName) {
    issue = 'No API credential variable configured.'
  } else if (!/^[A-Z][A-Z0-9_]*$/.test(variableName)) {
    issue = 'Credential variable name is not a valid environment variable name.'
  }

  const secret = variableName ? process.env[variableName] : undefined
  const configured = Boolean((secret?.trim().length ?? 0) > 0)
  if (variableName && !configured) {
    issue = `Environment variable ${variableName} is not set on this server.`
  }

  return {
    variableName,
    configured,
    lastRotatedAt: provider.credentialLastRotatedAt ?? null,
    issue,
  }
}

/** Problems with a provider's overall connectivity configuration. */
export interface ProviderConfigIssue {
  field: 'baseUrl' | 'apiKeyEnv' | 'paths' | 'timeout'
  message: string
}

export function validateProviderConfig(
  provider: Pick<
    Provider,
    | 'baseUrl'
    | 'apiKeyEnv'
    | 'resolvePath'
    | 'purchasePath'
    | 'verifyPath'
    | 'timeoutMs'
  >
): ProviderConfigIssue[] {
  const issues: ProviderConfigIssue[] = []

  if (!provider.baseUrl) {
    issues.push({ field: 'baseUrl', message: 'Base URL is not configured.' })
  } else {
    try {
      const url = new URL(provider.baseUrl)
      if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
        issues.push({
          field: 'baseUrl',
          message: 'Production provider URLs must use HTTPS.',
        })
      }
    } catch {
      issues.push({ field: 'baseUrl', message: 'Base URL is not a valid URL.' })
    }
  }

  if (!provider.apiKeyEnv || !/^[A-Z][A-Z0-9_]*$/.test(provider.apiKeyEnv)) {
    issues.push({
      field: 'apiKeyEnv',
      message: 'Set a valid API credential variable name such as PROVIDER_A_API_KEY.',
    })
  }

  for (const field of ['resolvePath', 'purchasePath', 'verifyPath'] as const) {
    const value = provider[field]
    if (!value || !value.startsWith('/')) {
      issues.push({ field: 'paths', message: `${field} must be a path starting with /.` })
    }
  }

  if (
    !Number.isInteger(provider.timeoutMs) ||
    provider.timeoutMs < 1000 ||
    provider.timeoutMs > 120000
  ) {
    issues.push({
      field: 'timeout',
      message: 'Timeout must be between 1,000 and 120,000 milliseconds.',
    })
  }

  return issues
}

/**
 * Masks a value for display in logs or diagnostics: only the first and last
 * two characters are shown, everything else is replaced. Returns a safe
 * placeholder when the value is absent.
 */
export function maskSecret(value: string | undefined | null): string {
  if (!value) return '•••••• (not configured)'
  if (value.length <= 4) return '••••••'
  return `${value.slice(0, 2)}${'•'.repeat(Math.max(0, value.length - 4))}${value.slice(-2)}`
}
