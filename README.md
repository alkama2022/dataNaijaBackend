# DataNaija Backend

Next.js + TypeScript backend for the DataNaija Flutter mobile app and the
Naija Data Admin dashboard.

This backend replaces the local `MockData` / `AppRepository` simulation in the
Flutter app with real API endpoints. The Flutter frontend does **not** change —
it keeps the same screens, widgets, navigation routes, and design system. Only
the data layer switches from hardcoded mock data to HTTP calls against this API.

## Architecture

The backend is intentionally simple:

- **Next.js 14** (App Router) — API route handlers in `src/app/api/.../route.ts`
- **Prisma** — type-safe database client, single file at `src/lib/prisma.ts`
- **PostgreSQL** — relational database for users, transactions, plans, etc.
- **bcryptjs** — password hashing
- **jose** — JWT signing and verification
- **Zod** — request validation (matches Flutter's phone regex exactly)

No unnecessary abstraction layers, services, or design patterns. Each route
handler is self-contained and handles its own auth check.

## Project Structure

```
prisma/schema.prisma        # Database schema (single source of truth)
prisma/seed.mjs             # Networks, bundles, providers and the first admin
scripts/promote-admin.mjs    # Gives an existing account access to /admin
scripts/auto-buy-worker.mjs  # Poller for self-hosted deployments
src/lib/prisma.ts           # Prisma client singleton
src/lib/auth.ts             # JWT sign / verify helpers
src/lib/validators.ts       # Zod validation schemas
src/lib/time.ts             # Time-zone helpers (Africa/Lagos)
src/lib/auto_buy/*          # The Auto-Buy scheduler
src/lib/admin/*             # The admin panel: analytics, settings, routing
src/app/api/*/route.ts      # Individual API endpoints
src/app/admin/**            # The admin panel (pages, server actions, styles)
src/app/layout.tsx          # Required Next.js root layout
src/app/page.tsx            # Health-check root page
```

## Prerequisites

- Node.js 18+
- PostgreSQL database (local or hosted, e.g. Neon, Supabase, Railway)
- `npm` or `yarn`

## Installation

```bash
# 1. Enter the backend folder
cd datanaija-backend

# 2. Install dependencies
npm install

# 3. Copy environment variables
cp .env.example .env
# Edit .env and set DATABASE_URL and JWT_SECRET

# 4. Generate Prisma client and push schema to database
npm run db:generate
npm run db:push

# 5. Start the development server
npm run dev
```

The build command generates Prisma Client but does not change the database.
After deploying a schema change, apply the schema to the configured PostgreSQL
database before using routes or admin pages that query the new fields/tables.
This project has an existing database baseline created with `prisma db push`;
do not use `prisma migrate deploy` until that baseline has been formally
baselined in Prisma Migrate.

### Applying the dynamic-pricing schema on Render

The Prices and Providers admin pages now use provider price freshness/status
columns and the pricing-rule, quote, price-history, synchronization, snapshot,
and financial-ledger tables. If these pages return a server error after a code
deploy, the Render database is likely still on the previous schema.

1. In the Render dashboard, open the backend service and use its Shell with the
   deployed release selected.
2. Run `npx prisma db push` once. Do **not** add `--accept-data-loss`.
3. Confirm Prisma reports the schema is in sync, then reload `/admin/prices`
   and `/admin/providers`.

The command uses the service's `DATABASE_URL`. Do not paste that URL into logs,
chat, or source files. If Prisma reports that changes would cause data loss,
stop and inspect the proposed changes instead of forcing the push.

The API will be available at `http://localhost:3000/api/...`

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `JWT_SECRET` | Yes | Secret for signing auth tokens (change in production) |
| `NEXT_PUBLIC_APP_URL` | No | Public URL of the app |
| `CRON_SECRET` | For Auto-Buy | Shared secret that authorises the scheduler endpoint |
| `ADMIN_API_KEY` | For the admin API | Shared key that authorises `/api/admin/auto-buy` |
| `PAYSTACK_SECRET_KEY` | For live wallet funding | Paystack secret key; production funding fails closed if absent |
| `PAYSTACK_CALLBACK_URL` | For live wallet funding | Optional return URL after hosted checkout |
| `MONNIFY_BASE_URL` | No | Monnify API base URL (`https://api.monnify.com/api/v1` for production; `https://sandbox.monnify.com/api/v1` for testing). The current backend does not yet process payments through Monnify. |
| `DATA_PROVIDER_BASE_URL` | For live data delivery | HTTPS base URL for the supplier adapter in production |
| `DATA_PROVIDER_API_KEY` | For live data delivery | Bearer key for the supplier adapter |
| `DATA_PROVIDER_NAME` | For live pricing | Stable provider name associated with the configured generic supplier |
| `DATA_PROVIDER_SYNC_MAX_REQUESTS` | No | Maximum active plans checked by each scheduled price sync (default 25, capped at 250) |
| `DATA_PROVIDER_RESOLVE_PATH` | No | Supplier endpoint returning the normalized verified-price contract |
| `CRON_SECRET` | For price sync | Authorizes `POST /api/pricing/sync` |
| `SMS_PROVIDER_BASE_URL` | For OTP resets | SMS gateway base URL (POST `{to, message}`); password-reset flow fails closed in production when unset |
| `SMS_PROVIDER_API_KEY` | For OTP resets | Bearer API key for the SMS gateway |
| `MOBILE_ALLOWED_ORIGINS` | For PWA/mobile web | Comma-separated origins allowed to call the API, for example `https://app.example.com` |

## API Endpoints

All authenticated endpoints require `Authorization: Bearer <token>`.

| Method | Endpoint | Description | Auth |
|---|---|---|---|
| POST | `/api/auth/signin` | Phone + password login | No |
| POST | `/api/auth/signup` | Register new account | No |
| POST | `/api/auth/logout` | Invalidate the current session | Yes |
| GET | `/api/auth/me` | Current user profile, `referralCode`, `pinSet` | Yes |
| POST | `/api/auth/pin` | Set / change the transaction PIN (6 digits) | Yes |
| DELETE | `/api/auth/pin` | Clear the transaction PIN (`currentPin` required) | Yes |
| POST | `/api/auth/password` | Change password (invalidates all sessions) | Yes |
| POST | `/api/auth/password/forgot` | Request a password-reset OTP by phone | No |
| POST | `/api/auth/password/reset` | Reset the password with the OTP | No |
| PATCH | `/api/auth/profile` | Update own `fullName` / `email` | Yes |
| GET | `/api/networks` | List active networks | No |
| GET | `/api/data-plans?network=MTN&type=SME` | List data plans | No |
| GET | `/api/mobile/health` | Mobile app database and API health check | No |
| GET | `/api/mobile/bootstrap` | Compact profile, wallet, catalogue, transactions, alerts and payment methods | Yes |
| POST | `/api/purchase` | Purchase data bundle (`X-Transaction-Pin` header required when a PIN is set) | Yes |
| POST | `/api/purchase/reconcile` | Recheck a pending data order by transaction reference | Yes |
| GET | `/api/wallet/balance` | Current balance | Yes |
| POST | `/api/wallet/fund` | Initialize Paystack wallet funding (local simulation outside production only) | Yes |
| GET | `/api/wallet/transactions` | Transaction list with filters | Yes |
| GET | `/api/transactions/:id` | Single transaction detail | Yes |
| POST | `/api/kyc/verify` | Submit BVN/NIN verification | Yes |
| GET | `/api/referral/me` | Referral code, bonus, friends | Yes |
| GET | `/api/notifications` | Notification list | Yes |
| GET | `/api/auto-buy` | List the customer's Auto-Buy rules | Yes |
| POST | `/api/auto-buy` | Create an Auto-Buy rule (consent required) | Yes |
| GET | `/api/auto-buy/:id` | One rule plus its execution history | Yes |
| PATCH | `/api/auto-buy/:id` | Edit / pause / resume a rule | Yes |
| DELETE | `/api/auto-buy/:id` | Delete a rule | Yes |
| GET | `/api/auto-buy/:id/executions` | Execution history of a rule | Yes |
| GET/POST | `/api/auto-buy/run` | Run the due schedules (scheduler only) | `CRON_SECRET` |
| GET | `/api/admin/auto-buy` | Every rule, for the admin panel | `ADMIN_API_KEY` |
| GET | `/api/admin/auto-buy/:id` | One rule plus history, for support | `ADMIN_API_KEY` |
| PATCH | `/api/admin/auto-buy/:id` | Pause / resume a customer's rule | `ADMIN_API_KEY` |

## The admin panel

The admin panel lives inside this app (`/admin`), so it reuses the
database, the session handling and the build. There is no second
application to deploy and no cross-origin call to make.

```
src/app/admin/
├── layout.tsx              # the design system stylesheet
├── (panel)/layout.tsx      # the shell: sidebar, badge counts, auth guard
├── (panel)/page.tsx        # Overview
├── (panel)/prices/         # Plans, provider costs, sell prices, margin
├── (panel)/users/          # Customers and agents
├── (panel)/orders/         # Orders, held orders, refunds
├── (panel)/auto-buy/       # The automatic purchase rules
├── (panel)/providers/      # Smart routing and provider health
├── (panel)/referrals/      # Commission rules and top referrers
├── (panel)/payments/       # Payment gateway comparison
└── signin/                 # The staff sign-in page
```

The design comes from the mockup in `adminPannel/`; the values were copied
into `src/app/admin/admin.css`.

**Signing in.** Staff sign in at `/admin/signin` with their admin username and
password. Only accounts with `isAdmin` get in, and a suspended admin is
locked out. Customer/mobile-app sign-in remains phone and password. The admin
session is stored in an `httpOnly` cookie.

### Installing the admin dashboard

The admin dashboard is an installable PWA. Its `/admin` start URL continues to
use the existing admin authentication guard; installing the app does not grant
access. No service worker or offline cache is configured, so private dashboard
or API data is not cached for offline use.

- **Android:** deploy to HTTPS, open the admin site in Chrome, sign in if
  prompted, then choose **Install app** (or **Add to Home screen**) from the
  browser menu.
- **Desktop Chromium:** open the HTTPS site and use the install icon in the
  address bar or **Install Naija Data Admin** from the browser menu.
- **Test:** in Chrome DevTools, open **Application → Manifest** and confirm
  the name, standalone display mode, `/admin` start URL, and 192px/512px icons.
  `localhost` can be used for local testing; production installation requires
  HTTPS.

**Creating an admin:** Admin usernames are case-insensitive. After configuring
the database and applying the schema, use the interactive command:

```powershell
npm run db:push
npm run admin:create
```

It prompts for name, phone, username, optional email, and password twice. The
password is masked while typing and hashed before storage. A valid Nigerian
phone is required because admins are also user records. To give an existing
customer account admin access without changing its password:

```powershell
npm run admin:promote -- 08012345678 your-admin-name
```

If Prisma reports `P1001`, the database is unreachable. Confirm the Supabase
project is active and that `DATABASE_URL` is the database URI from the
dashboard's **Connect** panel. Direct database connections may require IPv6;
if your network is IPv4-only, use Supabase's **Session pooler** URI. Keep
terminal commands out of `.env`—that file should contain environment-variable
assignments only.

**What each tab needs**

| Tab | Source |
|---|---|
| Overview | `Transaction` (sales, profit, success rate) and `Provider` health |
| Prices | `DataPlan.price` against `ProviderPlanCost.cost` |
| Users | `User` (wallet, role, suspension) |
| Orders | `Transaction`, with `status = 'Pending'` for the ones held for review |
| Auto-Buy | `AutoBuySchedule` and `AutoBuyExecution` |
| Providers | `Provider`, `ProviderPlanCost` and the routing weights in `Setting` |
| Referrals | `Referral` and the commission rules in `Setting` |
| Payment methods | Static reference data in `src/lib/admin/payment-gateways.ts` |

**Things the panel does not do yet** — it says so on the screen rather
than pretending:

- Data purchases use the configured `DATA_PROVIDER_*` HTTP adapter. The
  admin provider ranking records cost attribution; it does not select among
  multiple supplier credentials.
- Provider-ambiguous orders remain `Pending` with funds reserved. Retrying
  with the original `Idempotency-Key`, or calling
  `/api/purchase/reconcile` with the returned transaction reference, rechecks
  delivery; staff can also resolve held orders from the admin panel.
- Referral rewards are paid only after data delivery is confirmed.
- There are no live provider health checks, so the uptime is a configured
  value.

### Wallet funding and data purchase safety

Live funding creates a user-bound `WalletPayment` intent before Paystack is
initialized. The webhook (`charge.success`) and the authenticated verify
endpoint both require the exact reference, amount, and `NGN` currency; they
settle an intent only once. Production wallet funding returns `503` rather
than simulating a credit when Paystack is not configured.

Data purchase requests reserve the catalogue price from the wallet before
asking the supplier to deliver. A confirmed delivery changes the transaction
to `Successful`; an uncertain result stays `Pending` and the reserved amount
is not automatically refunded. Clients should send and persist one
`Idempotency-Key` per purchase attempt, including while retrying a pending
order. Configure the provider's purchase operation to treat that key as
idempotent. Shared API rate limits are stored in PostgreSQL, so apply the
Prisma schema before deploying these changes.

## Auto-Buy

Auto-Buy lets a customer create a rule — "buy this bundle, for this number,
on this schedule" — and the **server** keeps buying it, even while the
customer's phone is switched off.

### Where the code lives

```
prisma/schema.prisma                     # AutoBuySchedule + AutoBuyExecution
src/lib/auto_buy/frequency.ts            # the supported frequencies
src/lib/time.ts                       # Africa/Lagos time-zone helpers
src/lib/auto_buy/schedule.ts             # the schedule maths (next run, summary)
src/lib/auto_buy/provider.ts             # bundle lookup + delivery seam
src/lib/auto_buy/runner.ts               # the scheduler
src/lib/auto_buy/presenter.ts            # the JSON contract
src/app/api/auto-buy/**                  # the customer API
src/app/api/admin/auto-buy/**            # the admin API
scripts/auto-buy-worker.mjs              # poller for self-hosted deployments
```

### Supported frequencies

| Key | Label | Unit |
|---|---|---|
| `every_2_hours` | Every 2 hours | hours |
| `every_4_hours` | Every 4 hours | hours |
| `every_6_hours` | Every 6 hours | hours |
| `every_12_hours` | Every 12 hours | hours |
| `daily` | Every day | days |
| `every_2_days` | Every 2 days | days |
| `every_3_days` | Every 3 days | days |
| `weekly` | Every week | weeks (+ weekdays) |
| `every_2_weeks` | Every 2 weeks | weeks (+ weekdays) |
| `monthly` | Every month | months |
| `custom` | Custom schedule | any unit, 1–365 |

### How a schedule is calculated

Every rule is anchored on `anchorAt` — its very first slot. Every later slot
is derived from that anchor, so the schedule never drifts even if the service
was down for a while:

- **hours** — `anchor + n × interval` hours (absolute time)
- **days** — `anchor + n × interval` days, same wall-clock time
- **weeks** — the selected weekdays of every `n`-th week (counting from the
  anchor's week)
- **months** — the anchor's day-of-month, every `n`-th month. "The 31st"
  becomes the last day of shorter months.

All wall-clock maths happens in the schedule's own time zone
(`Africa/Lagos` by default, WAT = UTC+1, no daylight saving).

### Money safety

The runner in `src/lib/auto_buy/runner.ts` applies these rules in order:

1. **Claim** — a compare-and-swap on `nextRunAt` plus a five minute lock
   means two workers can never execute the same slot.
2. **Idempotency** — `@@unique([scheduleId, scheduledFor])` gives one
   execution row per rule per slot. A slot that already succeeded is skipped.
3. **Deterministic reference** — the transaction reference is derived from
   the rule id and the slot, and `Transaction.ref` is unique, so a repeated
   attempt cannot charge the customer twice.
4. **Price and availability re-check** — the bundle is looked up in the
   `DataPlan` catalogue again right before the purchase; the price stored on
   the rule is never trusted.
5. **Balance check** — the purchase is not attempted at all when the wallet
   cannot cover it.
6. **Atomic debit** — `updateMany({ where: { balance: { gte: price } } })`
   makes the debit conditional, so the wallet can never go negative.
7. **Provider confirmation** — a purchase is only reported as successful
   after the provider confirmed the delivery *and* the debit and the
   transaction record were committed together.

### Retry policy

| Failure | Back-off | Attempts |
|---|---|---|
| Provider outage | 15 → 30 → 60 minutes | 3 |
| Not enough balance | 6 hours | 3 |
| Bundle unavailable | 15 → 30 → 60 minutes | 3 |

A retry keeps the *same* logical slot, so the idempotency key and the
provider reference stay stable across attempts. When the retries are used up
the rule is **paused** and the customer is notified — nothing is ever
charged unexpectedly.

Slots that are more than 30 minutes old (the service was down) are recorded
as `Skipped` and the rule moves on. The customer is never charged for a
purchase that was missed.

### Running the scheduler

**Vercel** — `vercel.json` already contains the cron entry:

```json
{ "crons": [{ "path": "/api/auto-buy/run", "schedule": "* * * * *" }] }
```

Set `CRON_SECRET` in the environment; Vercel sends it as
`Authorization: Bearer $CRON_SECRET`.

**Any other host** — run the bundled worker next to the app:

```bash
BACKEND_URL=https://api.example.com CRON_SECRET=… npm run worker:auto-buy
```

**Check what would run** without executing anything:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" \
  "http://localhost:3000/api/auto-buy/run?dryRun=1"
```

### Seeding the catalogue

The scheduler re-checks the bundle catalogue before every purchase, so the
`Network` and `DataPlan` tables have to be populated. The seed also creates
the providers the admin panel prices against:

```bash
npm run db:push
npm run db:seed
```

The seed is idempotent — running it again updates the existing rows.

## Connecting the Flutter App

The integration is already wired end to end in the Flutter app:

1. Build and deploy the backend (Vercel, Railway, Render, etc.).
2. Point the Flutter app at it via `lib/core/config/app_config.dart`
   (`API_BASE_URL` + `USE_MOCK_DATA`). Mock mode is the default when unset.
3. The data layer goes through `ApiService` (`lib/data/services/api_service.dart`),
   reached via `AppRepository` / `AutoBuyRepository`. `MockData` is only used for
   the local demo catalogue.
4. Persist the bearer token via `AuthService` and send it on authenticated calls.

Example Flutter call:

```dart
final result = await apiService.signIn('08012345678', 'password123');
final token = result['token'];
// Persist token, send as Bearer header thereafter.
```

## Database Migrations

Schema changes are managed through Prisma:

```bash
# Edit prisma/schema.prisma, then:
npx prisma migrate dev --name describe_change
```

For production, use `npx prisma migrate deploy`.

## Running Tests & Lint

The tests run against a real PostgreSQL database. They use their own
schema (`dn_test`) so they can never touch the data the development
server is using.

```bash
docker run -d --name dn-test-pg \
  -e POSTGRES_PASSWORD=dnpassword -e POSTGRES_USER=datanaija \
  -e POSTGRES_DB=datanaija -p 5433:5432 postgres:16-alpine

# Create the test schema once.
DATABASE_URL="postgresql://datanaija:dnpassword@localhost:5433/datanaija?schema=dn_test" \
  npx prisma db push --skip-generate

npm test           # 87 tests
npm run lint
npx tsc --noEmit
```

Point the tests at your own database with `DATABASE_URL`.

## Deployment

- Deploy the Next.js app to Vercel (zero-config), Railway, or Render.
- Host PostgreSQL on Neon, Supabase, or Railway.
- Set `DATABASE_URL` and `JWT_SECRET` in the hosting provider's env dashboard.
- Build the Flutter release APK: `flutter build apk --release`
- Update the Flutter `ApiService` base URL to the production backend.

## Adding a New API Endpoint

1. Create `src/app/api/<feature>/route.ts`.
2. Export a `GET`, `POST`, `PUT`, or `DELETE` async function.
3. Validate input with Zod (see `src/lib/validators.ts`).
4. Check auth with `authenticateRequest` from `src/lib/auth-middleware.ts` for protected routes.
5. Use `prisma` for database operations.
6. Return `NextResponse.json(...)`.

## Limitations

- KYC verification is delegated to a configurable identity provider
  (`KYC_PROVIDER_BASE_URL`). When no provider is configured, verification never
  confirms and the account stays unverified.
- Wallet funding runs through Paystack (production fails closed without
  `PAYSTACK_SECRET_KEY`); Monnify is documented but not yet processed. The local
  simulation is used only outside production.
- No email verification flow (password reset uses SMS OTP via `SMS_PROVIDER_*`).
- The data delivery in `src/lib/auto_buy/provider.ts` is simulated. Replace the
  `DataProvider` implementation with the real aggregator — the rest of the
  Auto-Buy code does not change.
- The admin panel does not route purchases through the providers yet, does
  not pay the referral commission out yet, and has no live provider health
  checks. Each of those says so on the screen.
#   d a t a N a i j a B a c k e n d 
 
 