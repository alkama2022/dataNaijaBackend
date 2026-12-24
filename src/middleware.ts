import { NextRequest, NextResponse } from 'next/server'

function allowedOrigin(request: NextRequest): string | null {
  const origin = request.headers.get('origin')
  if (!origin) return null

  const configured = (process.env.MOBILE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  if (configured.includes('*')) return '*'
  if (configured.includes(origin)) return origin

  if (
    process.env.NODE_ENV !== 'production' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  ) {
    return origin
  }
  return null
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl
  const isApi = pathname.startsWith('/api/')
  const isAdmin = pathname.startsWith('/admin')

  if (!isApi && !isAdmin) {
    return NextResponse.next()
  }

  // ── CORS pre-flight (API routes only) ──────────────────────────────────
  if (isApi && request.method === 'OPTIONS') {
    const origin = allowedOrigin(request)
    const headers = new Headers()
    if (origin) {
      headers.set('Access-Control-Allow-Origin', origin)
      headers.set('Vary', 'Origin')
    }
    headers.set('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS')
    headers.set(
      'Access-Control-Allow-Headers',
      'Authorization,Content-Type,Idempotency-Key,X-Transaction-Pin,X-App-Version,X-Client-Type'
    )
    headers.set('Access-Control-Max-Age', '86400')
    return new NextResponse(null, { status: 204, headers })
  }

  const response = NextResponse.next()

  // ── Security headers shared by all routes ──────────────────────────────
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('Referrer-Policy', 'no-referrer')
  if (process.env.NODE_ENV === 'production') {
    response.headers.set(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains'
    )
  }

  // ── API-specific: CORS ─────────────────────────────────────────────────
  if (isApi) {
    const origin = allowedOrigin(request)
    if (origin) {
      response.headers.set('Access-Control-Allow-Origin', origin)
      response.headers.set('Vary', 'Origin')
    }
  }

  // ── Admin panel: hardened browser security headers ─────────────────────
  if (isAdmin) {
    // Prevent embedding in iframes (clickjacking protection).
    response.headers.set('X-Frame-Options', 'DENY')
    // Only allow same-origin framing via CSP as well.
    response.headers.set(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        // Inline styles are used by the admin CSS; hashes are preferable but
        // require build-time tooling — unsafe-inline is a known trade-off for
        // server-rendered admin panels without a bundler CSP plugin.
        "style-src 'self' 'unsafe-inline'",
        "script-src 'self'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        'upgrade-insecure-requests',
      ].join('; ')
    )
    // Force HTTPS for the admin panel in production.
    if (process.env.NODE_ENV === 'production') {
      response.headers.set(
        'Strict-Transport-Security',
        'max-age=63072000; includeSubDomains; preload'
      )
    }
    response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  }

  return response
}

export const config = {
  matcher: ['/api/:path*', '/admin/:path*', '/admin'],
}
