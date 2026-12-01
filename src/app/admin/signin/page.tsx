import { redirect } from 'next/navigation'
import Image from 'next/image'
import { getAdminUser } from '@/lib/admin/session'
import { signInAction } from '../actions'

/**
 * The admin sign-in page.
 *
 * Staff sign in with an admin username and password.
 */
export default async function AdminSignInPage({
  searchParams,
}: {
  searchParams: { error?: string; next?: string }
}) {
  // Already signed in? Go straight to the panel.
  if (await getAdminUser()) {
    redirect('/admin')
  }

  return (
    <div
      className="ad auth-shell"
      style={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center' }}
    >
      <main className="main" style={{ maxWidth: 420, width: '100%' }}>
        <div className="top">
          <div className="row">
            {/* Official DataNaija brand mark. */}
            <Image src="/images/app_mark.png" alt="DataNaija" width={44} height={44} priority />
            <div>
              <h1 className="h1">DataNaija Admin</h1>
              <p className="mut">Sign in with your staff account.</p>
            </div>
          </div>
        </div>

        {searchParams.error ? (
          <div
            className="note"
            style={{ borderColor: '#F0B8B3', color: '#9B1C12' }}
          >
            {searchParams.error}
          </div>
        ) : null}

        <div className="card">
          <form action={signInAction} className="fgrid">
            <div style={{ gridColumn: '1 / -1' }}>
              <label className="lb" htmlFor="username">
                Username
              </label>
              <input
                id="username"
                name="username"
                className="f"
                autoComplete="username"
                placeholder="your-admin-name"
                required
              />
            </div>
            <div style={{ gridColumn: '1 / -1' }}>
              <label className="lb" htmlFor="password">
                Password
              </label>
              <input
                id="password"
                name="password"
                className="f"
                type="password"
                autoComplete="current-password"
                placeholder="••••••••"
                required
              />
            </div>
            <input
              type="hidden"
              name="next"
              value={searchParams.next ?? '/admin'}
            />
            <div style={{ gridColumn: '1 / -1' }}>
              <button className="btn" type="submit" style={{ width: '100%' }}>
                Sign in
              </button>
            </div>
          </form>
        </div>
      </main>
    </div>
  )
}
