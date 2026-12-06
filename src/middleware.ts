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
  if (!request.nextUrl.pathname.startsWith('/api/')) {
    return NextResponse.next()
  }

  const origin = allowedOrigin(request)
  if (request.method === 'OPTIONS') {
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
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('Referrer-Policy', 'no-referrer')
  if (origin) {
    response.headers.set('Access-Control-Allow-Origin', origin)
    response.headers.set('Vary', 'Origin')
  }
  return response
}

export const config = {
  matcher: '/api/:path*',
}
