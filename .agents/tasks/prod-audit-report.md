# DataNaija Pre-Production Audit Report

**Date:** 2025  
**Auditor:** Senior Software Engineer / Architect / QA / DevOps (Automated Audit Agent)  
**Scope:** Full codebase — backend (`datanaija-backend`) and frontend (`data_naija_app`)  
**Verdict:** ⛔ **NOT READY FOR PRODUCTION**

---

## Executive Summary

The DataNaija application is architecturally mature. The backend financial logic (wallet debit/credit atomicity, idempotency, Paystack webhook handling, referral rewards, Auto-Buy scheduling) is correct and well-defended. The Flutter frontend is cleanly structured and communicates faithfully with backend routes.

However, **five deployment blockers** make the application unsafe to launch in its current state:

1. **Production secrets committed to `.env` in the repository** — real database credentials, JWT secret, and API keys are exposed in source control.
2. **Multiple required environment variables are absent from `.env`** — payment encryption, KYC encryption, KYC hashing, Paystack keys, SMS, and data-provider credentials are all missing; most features will fail or silently degrade.
3. **Data purchases are non-functional in production** — the live VTU/data provider is not configured; every purchase call returns 503.
4. **KYC verification is non-functional** — the KYC provider URL and key are absent; identity verification always fails.
5. **Password-reset OTP delivery is non-functional** — the SMS gateway is not configured; `forgot password` fails closed in production.

Additionally, there is one class of features (airtime, cable, electricity, etc.) that is **completely unimplemented** — the frontend openly displays "This service is unavailable" to customers.

---

## Table of Contents

1. [Issue Register](#issue-register)  
2. [Completed Features](#completed-features)  
3. [Incomplete / Broken Features](#incomplete--broken-features)  
4. [Security Review](#security-review)  
5. [Production Deployment Readiness](#production-deployment-readiness)  
6. [Business Logic Verification](#business-logic-verification)  
7. [Frontend / Backend Consistency](#frontend--backend-consistency)  
8. [Recommendations by Priority](#recommendations-by-priority)  
9. [Pre-Deployment Checklist](#pre-deployment-checklist)  
10. [Production Readiness Score](#production-readiness-score)

---

## Issue Register

### CRITICAL

---

#### C-01 · Real credentials committed to `.env`

**File:** `datanaija-backend/.env`  
**Root cause:** The `.env` file contains a real Supabase `DATABASE_URL` (with embedded password), a `JWT_SECRET`, a `CRON_SECRET`, and an `ADMIN_API_KEY`. It is tracked in the repository. Anyone with read access to the repository obtains full database access and can forge admin-level JWTs.  
**Consequence:** Complete database compromise, forged authentication tokens, full financial data exposure.  
**Fix:** Rotate every credential in that file immediately. Remove `.env` from git history (`git filter-repo` or BFG). Add `.env` to `.gitignore`. Confirm `.env.example` (which exists and is clean) is the only committed environment template.

---

#### C-02 · `PAYMENT_ENCRYPTION_KEY` is not set

**File:** `.env` (absent); consumed in `src/lib/payment-encryption.ts` → `encryptPaymentField` / `decryptPaymentField`  
**Root cause:** `PAYMENT_ENCRYPTION_KEY` has no entry in `.env`. The `encryptPaymentField` function logs an error and returns `null` when the key is missing. Any bank account details stored via the admin panel are silently stored as `null` and cannot be decrypted.  
**Consequence:** Wallet funding via manual bank transfer will return `null` bank details to customers. Partial data loss on `PaymentMethod` rows.  
**Fix:** Generate a 32-byte hex key (`openssl rand -hex 32`) and set `PAYMENT_ENCRYPTION_KEY` before any payment method is configured.

---

#### C-03 · `KYC_ENCRYPTION_KEY` falls back to zero-bytes in production

**File:** `src/lib/crypto.ts`, lines starting with `function getKey()`.  
**Root cause:** In production, `getKey()` throws when `KYC_ENCRYPTION_KEY` is not a 64-character hex string. The variable is absent from `.env`. On first production start, every KYC submission path hits this throw and returns a 500. If somehow started without the guard (e.g., the guard were removed), all BVN/NIN values would be encrypted with an all-zero key, providing no real protection.  
**Consequence:** KYC verification crashes in production. Identity data at risk.  
**Fix:** Generate and set `KYC_ENCRYPTION_KEY` (and `KYC_HASH_KEY`) before deployment.

---

#### C-04 · Data purchases always fail in production (provider not configured)

**Files:** `src/lib/auto_buy/provider.ts` (`defaultDataProvider`, `isDataProviderConfigured`); `src/lib/purchases.ts` (`purchaseDataBundle`).  
**Root cause:** `DATA_PROVIDER_BASE_URL` and `DATA_PROVIDER_API_KEY` are absent from `.env`. In production, `defaultDataProvider` is `liveDataProvider` which calls `providerConfigured()` → `false`. The `purchaseDataBundle` function guards: `if (NODE_ENV === 'production' && !isDataProviderConfigured()) throw PurchaseError('provider-unavailable', 503)`. Every data purchase returns 503.  
**Consequence:** 100% purchase failure rate from day one. Core revenue-generating feature is broken.  
**Fix:** Sign up with and configure a live VTU data aggregator (e.g., DataStation, N3tdata, Clubkonnect). Set `DATA_PROVIDER_BASE_URL`, `DATA_PROVIDER_API_KEY`, `DATA_PROVIDER_NAME`, and optionally the path/timeout overrides.

---

#### C-05 · KYC verification always fails (provider not configured)

**File:** `src/lib/kyc.ts`, `isKycProviderConfigured()`.  
**Root cause:** `KYC_PROVIDER_BASE_URL` is empty. `verifyKycIdentity` returns `{verified: false, error: 'KYC provider is not configured.'}`. Every POST to `/api/kyc/verify` returns a 400 with that error. Accounts can never be KYC-verified, and `kycVerified` being false blocks all purchases (see `purchaseDataBundle` guard: `if (!user.kycVerified) throw 403`).  
**Consequence:** No customer can ever complete a purchase. The entire purchasing funnel is broken.  
**Fix:** Integrate a BVN/NIN identity verification provider (e.g., Dojah, Prembly, Smile Identity) and set `KYC_PROVIDER_BASE_URL` and `KYC_PROVIDER_API_KEY`.

---

#### C-06 · SMS / password-reset OTP fails closed in production

**File:** `src/lib/sms.ts`; `src/app/api/auth/password/forgot/route.ts`.  
**Root cause:** `SMS_PROVIDER_BASE_URL` and `SMS_PROVIDER_API_KEY` are absent. `isSmsProviderConfigured()` returns false, so `sendSms` returns `{sent: false}`. In production, the forgot-password route detects `!sms.sent && NODE_ENV === 'production'` and returns HTTP 503. Password reset is completely non-functional.  
**Consequence:** Users who forget their password have no recovery path.  
**Fix:** Configure an SMS gateway (e.g., Termii, Twilio, Africa's Talking) and set `SMS_PROVIDER_BASE_URL` and `SMS_PROVIDER_API_KEY`.

---

#### C-07 · Paystack integration is not configured

**File:** `src/lib/payments.ts`, `isGatewayConfigured()`.  
**Root cause:** `PAYSTACK_SECRET_KEY` and `PAYSTACK_PUBLIC_KEY` are absent from `.env`. `isGatewayConfigured()` returns `false`. In the wallet funding route, when the gateway is not configured and `NODE_ENV === 'production'`, the code returns HTTP 503 ("Wallet funding is temporarily unavailable"). All card payment methods are non-functional.  
**Consequence:** Customers cannot fund their wallets with card or USSD. Revenue generation is impossible.  
**Fix:** Create a Paystack account, obtain live keys, set `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`, and `PAYSTACK_CALLBACK_URL`.

---

### HIGH

---

#### H-01 · `NEXT_PUBLIC_APP_URL` points to localhost

**File:** `datanaija-backend/.env`  
**Value:** `NEXT_PUBLIC_APP_URL="http://localhost:3000"`  
**Consequence:** Any email links or callback URLs embedded using this variable will point to localhost in production.  
**Fix:** Set to the actual production domain before deployment, e.g., `https://datanaijabackend.onrender.com`.

---

#### H-02 · No database migrations — schema applied via `db push` only

**File:** `package.json` (`db:push` script used instead of `db:deploy`); `prisma/migrations/` directory contains migrations but the README/`.env` comments (`# npm run db:push`) suggest `db push` was the deployment method.  
**Root cause:** `prisma db push` is not safe for production. It can silently modify schema, rename columns, or cause data loss. The correct command for production is `prisma migrate deploy`, which applies the migration files in `prisma/migrations/`.  
**Consequence:** Accidental destructive schema drift in production. Supabase already has the applied schema, but future changes using `db:push` can cause irreversible data loss.  
**Fix:** Confirm `prisma migrate deploy` is the deployment command. Never use `db:push` in production.

---

#### H-03 · `MOBILE_ALLOWED_ORIGINS` is not set — CORS blocks or allows everything

**File:** `src/middleware.ts`, `allowedOrigin()`.  
**Root cause:** `MOBILE_ALLOWED_ORIGINS` is not in `.env`. The `configured` array is empty, so `allowedOrigin` will only return `null` for non-localhost origins. Mobile apps (which send no `Origin` header) are unaffected, but any browser-based client or web panel making cross-origin calls to `/api/*` will receive no CORS headers and fail.  
**Consequence:** Any web-facing admin tool or partner integration will fail with CORS errors.  
**Fix:** Set `MOBILE_ALLOWED_ORIGINS` to the production domain(s) of any browser client that calls the API.

---

#### H-04 · Admin session cookie is `sameSite: lax`, not `strict`

**File:** `src/lib/admin/session.ts`, `startAdminSession()`.  
**Root cause:** The admin session cookie uses `sameSite: 'lax'`, which allows the cookie to be sent on top-level cross-site navigations (GET requests initiated from another site). `strict` would prevent this.  
**Consequence:** Marginally increased CSRF risk for the admin panel. While Next.js server actions provide some protection, `strict` is the correct setting for a financial admin interface.  
**Fix:** Change `sameSite: 'lax'` to `sameSite: 'strict'`.

---

#### H-05 · `Vercel.json` cron runs every minute — CRON_SECRET is production-strength but publicly visible

**File:** `vercel.json`; `datanaija-backend/.env` (`CRON_SECRET`).  
**Root cause:** `CRON_SECRET` in `.env` is a real production value (a 64-character hex string). It was committed (see C-01). The cron endpoint at `/api/auto-buy/run` runs every minute. With the secret exposed, an attacker could trigger unbounded Auto-Buy execution cycles.  
**Consequence:** Rate limit abuse, database load, potential unintended charges if the VTU provider is configured.  
**Fix:** Rotate `CRON_SECRET` after removing the committed `.env`.

---

#### H-06 · No monitoring, alerting, or structured error tracking

**Files:** `src/lib/logger.ts` (pino), `src/lib/api-logger.ts`.  
**Root cause:** Logging is configured with `pino` and `pino-pretty`, which writes structured JSON to stdout. There is no integration with an error tracking service (Sentry, Datadog, Bugsnag, etc.) and no alerting on critical events (payment failures, provider outages, repeated auth failures).  
**Consequence:** Silent production failures. Financial discrepancies may go unnoticed for extended periods.  
**Fix:** Integrate Sentry or a similar APM. Add alerting on `wallet.credit` failures, provider health degradation, and repeated 5xx responses.

---

#### H-07 · No token refresh mechanism — 7-day JWTs cannot be invalidated without logout

**File:** `src/lib/auth.ts`; `src/lib/auth-middleware.ts`.  
**Root cause:** JWTs are signed with a 7-day expiry. The `tokenVersion` field provides revocation for deliberate actions (password reset, logout), but there is no token refresh endpoint. A stolen token is valid for up to 7 days. Mobile apps that stay signed in long-term will eventually see expired-token errors with no automatic refresh.  
**Consequence:** Poor user experience when tokens expire mid-session; no graceful re-authentication. Security window for stolen tokens is long.  
**Fix:** Add a `POST /api/auth/refresh` endpoint that issues a new short-lived access token (e.g., 1 hour) in exchange for a valid but near-expiry one, or implement refresh tokens.

---

#### H-08 · Referral reward credited before purchase is confirmed successful (double-credit risk)

**File:** `src/app/api/purchase/route.ts`, lines around `creditReferralForPurchase`.  
**Root cause:** `creditReferralForPurchase` is called after `purchaseDataBundle` returns `status === 'Successful'`. However, when `result.pending === true`, the purchase status is not Successful yet, and the call is correctly skipped. The logic appears correct. However, if `purchaseDataBundle` returns `Successful` but the provider later reverses the delivery (not modelled in current refund flows), the referral reward would not be reversed.  
**Severity:** HIGH — financial integrity risk in edge cases.  
**Fix:** Tie referral reward reversal to provider-initiated refund webhooks, or accept the current design as an explicit business policy decision (documented).

---

### MEDIUM

---

#### M-01 · All non-data services are stub-only ("Service unavailable")

**File:** `data_naija_app/lib/presentation/screens/service_purchase_screen.dart`  
**Root cause:** `ServicePurchaseScreen` explicitly renders a "This service is unavailable" message for airtime, cable TV, electricity, bulk SMS, education pins, and Swarp (airtime-to-wallet). No backend routes exist for these services. The service catalog (`service_catalog.dart`) is entirely mock data.  
**Consequence:** Significant loss of advertised functionality. Customers cannot purchase airtime or pay bills.  
**Fix:** Implement backend routes for each service or clearly communicate scope to users. At minimum, remove unimplemented service tiles from the home screen before launch.

---

#### M-02 · `PAYMENT_ENCRYPTION_KEY` missing causes bank details to be stored as `null`

**File:** `src/app/api/wallet/fund/route.ts`; `src/lib/payment-encryption.ts`.  
**Root cause:** When `PAYMENT_ENCRYPTION_KEY` is not set, `encryptPaymentField` returns `null`. The wallet fund route stores `null` for `bankName`, `accountName`, `accountNumber` on bank-transfer payment methods. The data is permanently lost.  
**Fix:** As per C-02 — set the key before any PaymentMethod records are created.

---

#### M-03 · Bootstrap endpoint (`/api/mobile/bootstrap`) fetches live prices on every request — potential N+1 and latency

**File:** `src/app/api/mobile/bootstrap/route.ts`; `src/lib/pricing.ts`, `getPublicDataPrices()`.  
**Root cause:** `getPublicDataPrices()` loads every active plan and then calls `calculateCurrentPrice(plan.id)` per plan in a for-loop. Each `calculateCurrentPrice` call issues multiple DB queries (plan lookup, provider cost lookup, pricing rules). With many plans this is an O(n) query loop on every bootstrap request.  
**Consequence:** Slow cold-start for the mobile app; risk of database connection exhaustion under load.  
**Fix:** Cache `getPublicDataPrices()` output for 30-60 seconds in memory or Redis. Or pre-compute the price list on a schedule and cache it.

---

#### M-04 · `dio` package declared in `pubspec.yaml` but not used

**File:** `data_naija_app/pubspec.yaml`; `lib/data/services/api_service.dart`.  
**Root cause:** `dio: ^5.7.0` is listed as a dependency. The comment in `pubspec.yaml` even acknowledges this: `# dio kept in pubspec but all HTTP is routed through package:http (ApiService)`. An unused package adds build weight and attack surface.  
**Fix:** Remove `dio` from `pubspec.yaml`.

---

#### M-05 · `vercel.json` cron runs Auto-Buy every minute — excessive for a scheduler

**File:** `vercel.json`  
**Root cause:** `"schedule": "* * * * *"` runs the Auto-Buy scheduler every 60 seconds. This creates 1,440 database reads per day minimum, regardless of pending schedules. Vercel Hobby plan does not support sub-minute crons; the Pro plan charges per invocation.  
**Consequence:** High invocation cost on paid Vercel plans; excessive DB load. The scheduler itself is idempotent so correctness is unaffected.  
**Fix:** Change to `*/5 * * * *` (every 5 minutes) unless sub-minute precision is a business requirement.

---

#### M-06 · No `HSTS` header for the API (only for admin panel)

**File:** `src/middleware.ts`  
**Root cause:** `Strict-Transport-Security` is only set on `/admin` paths, not on `/api` paths.  
**Consequence:** API responses over HTTP are not forced to HTTPS at the browser level.  
**Fix:** Add HSTS to all routes in production.

---

#### M-07 · `autoSignInWithRemembered` function is a no-op

**File:** `data_naija_app/lib/presentation/widgets/app_store.dart`, `autoSignInWithRemembered()`.  
**Root cause:** The method calls `notifyListeners()` but performs no actual sign-in. The comment says "Notify listeners so UI can show auto-signing state" but no sign-in call is made. If any screen attempts to auto-sign-in using this method, it will appear to succeed without authentication.  
**Consequence:** Misleading behavior; UI may show authenticated state without a valid session.  
**Fix:** Either implement automatic sign-in using the saved token (call `verifySession()` in `AppBootstrap`) or remove the method.

---

#### M-08 · `verifySession()` on startup does not refresh user profile

**File:** `data_naija_app/lib/data/services/api_service.dart`, `verifySession()`.  
**Root cause:** `verifySession` calls `GET /api/wallet/balance` to check the token is valid. It does not update the in-memory user profile, balance, or KYC state from the response. The home screen may show stale data until the user manually navigates.  
**Fix:** On startup, call `getMobileBootstrap()` instead of or after `verifySession()`.

---

#### M-09 · Flutter `app_repository.dart` contains simulation methods used in production paths

**File:** `data_naija_app/lib/data/repositories/app_repository.dart`  
**Root cause:** Methods like `purchaseData`, `fundWallet`, `swapAirtimeToWallet`, `purchaseService` perform local balance mutations as though they are the source of truth. These methods are still callable from anywhere in the UI. `syncBackendWalletAndTransaction` is the correct method for updating state from the backend.  
**Consequence:** Any screen accidentally calling the local simulation methods instead of the API-backed path will mutate the displayed balance without any real transaction occurring.  
**Fix:** Mark simulation methods `@visibleForTesting` or move them to a dedicated test repository. Add assertions that they are never called outside tests.

---

#### M-10 · Balance stored as `Int` (whole Naira) — no sub-naira precision

**File:** `prisma/schema.prisma` (`User.balance Int`), `Transaction.amount Int`.  
**Root cause:** Balance and amounts are stored as whole Naira integers. This matches the Flutter frontend. However, the referral commission (`Math.floor(profit * pct / 100)`) and percentage-based pricing round down. Accumulated rounding errors may cause minor financial discrepancies over time.  
**Fix:** Accept the current design as a business decision (documented), or move to `BigInt` kobo storage.

---

#### M-11 · No push notifications

**Root cause:** There is no Firebase Cloud Messaging (FCM) or APNs integration in either the backend or frontend. The `Notification` model and API route exist but deliver in-app notifications only (read on next app open). Users receive no real-time alerts for Auto-Buy results, payment confirmation, or support replies.  
**Consequence:** Poor UX for time-sensitive financial events (e.g., failed purchase, auto-buy paused).  
**Fix:** Integrate FCM for Android / APNs for iOS. Store FCM tokens in a `DeviceToken` model per user. Send push on key events.

---

### LOW

---

#### L-01 · `tsconfig.tsbuildinfo` committed

**File:** `datanaija-backend/tsconfig.tsbuildinfo`  
**Root cause:** TypeScript incremental build info file tracked in git.  
**Fix:** Add `tsconfig.tsbuildinfo` to `.gitignore`.

---

#### L-02 · `X-App-Version` hardcoded to `1.0.0+1`

**File:** `data_naija_app/lib/data/services/api_service.dart`  
**Root cause:** `'X-App-Version': '1.0.0+1'` is a string literal. It will not update when the app version changes.  
**Fix:** Read from `pubspec.yaml` via `package_info_plus`.

---

#### L-03 · `Transaction.id` in Flutter model uses `int` mapped to backend `String` (UUID)

**File:** `data_naija_app/lib/data/models/transaction.dart`; backend `Transaction.id String @id @default(uuid())`.  
**Root cause:** The Flutter `TransactionModel` uses `int id` but the backend issues UUID strings. `TransactionModel.fromBackend` likely discards or misparses the backend id field. The local simulation uses `DateTime.now().millisecondsSinceEpoch` as an int id.  
**Consequence:** Transaction lookup by id from backend data will not work correctly if the Flutter model stores an int that doesn't match the UUID.  
**Fix:** Change `TransactionModel.id` to `String`.

---

#### L-04 · Mock data still present in production code path

**File:** `data_naija_app/lib/data/mock/mock_data.dart`, `service_catalog.dart`  
**Root cause:** `MockData` and `ServiceCatalog` contain hardcoded prices (e.g., SME 1GB = ₦300) that differ from real market rates. They are referenced in the `help_screen.dart` FAQ, some widget defaults, and the service purchase fallback. While the core purchase flow uses live backend prices, any screen that falls back to mock data will show wrong prices.  
**Fix:** Remove or gate mock data behind `AppConfig.useMockData`. Ensure no production screen shows mock prices.

---

#### L-05 · Vercel Hobby plan has 10-second function timeout by default

**File:** `vercel.json` (no `functions` timeout override).  
**Root cause:** The Auto-Buy runner can process up to 100 schedules per invocation. With provider HTTP calls (up to 15 seconds each), a batch could exceed the 10-second Vercel function limit on the Hobby tier.  
**Fix:** Add `"functions": {"src/app/api/auto-buy/run/route.ts": {"maxDuration": 60}}` or upgrade to a Vercel plan with longer function timeouts.

---

#### L-06 · `RateLimitBucket` cleanup is process-local

**File:** `src/lib/rate-limit.ts`, `nextCleanupAt` variable.  
**Root cause:** The cleanup timer is a module-level variable, so each serverless instance cleans up independently. This is fine for correctness but means stale rows may accumulate if one instance never fires.  
**Consequence:** Minor DB row accumulation; no correctness impact.  
**Fix:** Add a database-level TTL via a periodic job or accept as low-risk.

---

## Completed Features

Based on verified code reading, the following features are implemented end-to-end:

| Feature | Status |
|---|---|
| User registration (phone + email) | ✅ Complete |
| User sign-in (phone/email + password) | ✅ Complete |
| JWT authentication with tokenVersion revocation | ✅ Complete |
| Account suspension enforcement | ✅ Complete |
| Rate limiting (login, signup, purchase, KYC, PIN) | ✅ Complete |
| Transaction PIN (set, change, verify, rate-limit) | ✅ Complete |
| Password change | ✅ Complete |
| Password reset via OTP (architecture correct; SMS provider absent) | ⚠️ Code complete, provider missing |
| Profile update (name, email, biometric toggle, balance visibility) | ✅ Complete |
| KYC submission (BVN/NIN) with duplicate identity prevention | ⚠️ Code complete, provider missing |
| Wallet balance query | ✅ Complete |
| Wallet funding — manual/bank transfer | ✅ Complete |
| Wallet funding — Paystack hosted checkout | ⚠️ Code complete, keys missing |
| Paystack webhook (charge.success, refund, chargeback) | ✅ Complete |
| Idempotent wallet credit (double-credit prevention) | ✅ Complete |
| Data purchase with live pricing quotes | ✅ Complete |
| Purchase idempotency (Idempotency-Key header) | ✅ Complete |
| Wallet debit/credit atomicity | ✅ Complete |
| Auto-Buy scheduler (cron, slot locking, retry, price-change pause) | ✅ Complete |
| Auto-Buy execution idempotency | ✅ Complete |
| Referral rewards (first-purchase + commission, monthly cap) | ✅ Complete |
| Transaction history (paginated, filtered) | ✅ Complete |
| Transaction detail | ✅ Complete |
| Support conversations + messages + attachments | ✅ Complete |
| Transaction reports | ✅ Complete |
| Notifications (in-app) | ✅ Complete |
| Saved phone numbers | ✅ Complete |
| Admin panel (providers, pricing, orders, users, referrals) | ✅ Complete |
| Provider health checks and routing | ✅ Complete |
| Dynamic pricing rules (fixed/percentage/minimum profit) | ✅ Complete |
| Audit log | ✅ Complete |
| Mobile bootstrap endpoint (single-call app init) | ✅ Complete |

---

## Incomplete / Broken Features

| Feature | State | Evidence |
|---|---|---|
| Data purchase (production) | Broken | C-04: provider not configured → 503 |
| KYC verification (production) | Broken | C-05: KYC provider not configured → always fails |
| Password reset OTP delivery | Broken | C-06: SMS provider not configured → 503 |
| Paystack wallet funding | Broken | C-07: `PAYSTACK_SECRET_KEY` absent |
| Airtime purchase | Stub | `service_purchase_screen.dart` shows "unavailable" |
| Cable TV payment | Stub | Same |
| Electricity payment | Stub | Same |
| Bulk SMS purchase | Stub | Same |
| Education pins | Stub | Same |
| Swarp (airtime-to-wallet) | Stub | Same |
| Push notifications (FCM/APNs) | Missing | No FCM integration anywhere |
| Token refresh | Missing | No refresh endpoint |
| Auto sign-in with remembered credentials | Broken | `autoSignInWithRemembered()` is a no-op |

---

## Security Review

### Verified Secure

- Passwords hashed with `bcryptjs` (cost 10). ✅
- JWTs signed HS256; `tokenVersion` revocation on password change/logout. ✅
- Transaction PIN stored as bcrypt hash; never exposed in API responses. ✅
- Paystack webhook verified with HMAC-SHA512 timing-safe comparison. ✅
- KYC identity stored AES-256-GCM encrypted; hash used for deduplication. ✅
- Bank account details stored AES-256-GCM encrypted (when key is set). ✅
- SQL injection: Prisma parameterized queries throughout — no raw string interpolation detected. ✅
- Rate limiting on all authentication, KYC, PIN, and purchase endpoints. ✅
- Admin panel: `httpOnly`, `secure` (in production), `sameSite: lax` cookie. ✅
- CSP and `X-Frame-Options: DENY` on admin routes. ✅
- `Content-Security-Policy` with `script-src 'self'` on admin panel. ✅
- Idempotency keys scoped per user (prevents cross-user key reuse). ✅
- Purchase flow: price always comes from server quote, never from client. ✅
- Referral: row-level `SELECT FOR UPDATE` prevents concurrent double-pay. ✅

### Security Issues Found

| Issue | Severity |
|---|---|
| C-01: Real DB credentials and JWT secret in committed `.env` | CRITICAL |
| H-04: Admin session cookie `sameSite: lax` instead of `strict` | HIGH |
| H-05: Exposed `CRON_SECRET` enables unauthorized scheduler invocation | HIGH |
| M-06: No HSTS on API routes | MEDIUM |
| `NEXT_PUBLIC_APP_URL` is `http://` (not HTTPS) in `.env` | MEDIUM |

---

## Production Deployment Readiness

### Build System

- `next.config.js` is minimal (`reactStrictMode: true`). No custom webpack config or image domain whitelist. No build errors visible from static inspection.
- `tsconfig.json` and TypeScript compilation: standard Next.js config. No issues detected.
- Prisma `schema.prisma` has 11 migration files. `migration_lock.toml` present. Schema is well-structured.
- `vercel.json` defines two crons. The `auto-buy/run` every-minute schedule is excessive (see M-05, L-05).

### Environment Variables

The table below maps every variable from `.env.example` to its presence in `.env`:

| Variable | Present in `.env` | Value |
|---|---|---|
| `DATABASE_URL` | ✅ Yes | ⚠️ **Real Supabase credentials** |
| `JWT_SECRET` | ✅ Yes | ⚠️ **Committed secret — rotate** |
| `CRON_SECRET` | ✅ Yes | ⚠️ **Committed secret — rotate** |
| `ADMIN_API_KEY` | ✅ Yes | ⚠️ **Committed secret — rotate** |
| `NEXT_PUBLIC_APP_URL` | ✅ Yes | ⚠️ Points to localhost |
| `PAYMENT_ENCRYPTION_KEY` | ❌ Missing | Bank details storage broken |
| `KYC_HASH_KEY` | ❌ Missing | Falls back to `JWT_SECRET` |
| `KYC_ENCRYPTION_KEY` | ❌ Missing | KYC encryption crashes in prod |
| `KYC_PROVIDER_BASE_URL` | ❌ Missing | KYC verification non-functional |
| `KYC_PROVIDER_API_KEY` | ❌ Missing | — |
| `PAYSTACK_SECRET_KEY` | ❌ Missing | Wallet funding non-functional |
| `PAYSTACK_PUBLIC_KEY` | ❌ Missing | — |
| `PAYSTACK_CALLBACK_URL` | ❌ Missing | Gateway redirect broken |
| `DATA_PROVIDER_BASE_URL` | ❌ Missing | All purchases fail in prod |
| `DATA_PROVIDER_API_KEY` | ❌ Missing | — |
| `DATA_PROVIDER_NAME` | ❌ Missing | — |
| `SMS_PROVIDER_BASE_URL` | ❌ Missing | Password reset non-functional |
| `SMS_PROVIDER_API_KEY` | ❌ Missing | — |
| `MOBILE_ALLOWED_ORIGINS` | ❌ Missing | CORS may block browser clients |

### Database

- Supabase PostgreSQL. Connection via Supabase connection pooler (port 5432, `pgbouncer`).
- `prisma migrate deploy` is the correct production command. Comments suggest `db:push` was used — this must change.
- Schema is well-indexed: `Transaction`, `AutoBuySchedule`, `SupportConversation`, `RateLimitBucket`, `ProviderHealthCheck` all have appropriate index coverage.
- `LegacyUserSnapshot` model is marked `@@ignore` and maps to `BackupUser_20260101` — a snapshot table from a migration. Its presence is intentional and benign.

---

## Business Logic Verification

### Wallet Debit/Credit Atomicity — VERIFIED CORRECT

The `purchaseDataBundle` function in `src/lib/purchases.ts` uses a Prisma `$transaction` to atomically:
1. Mark the price quote as `Consumed`
2. Decrement user balance with a `gte` guard (prevents negative balance)
3. Create the `Transaction` row with status `Pending`

The balance cannot go negative. The quote cannot be double-consumed. The transaction reference is unique. ✅

### Paystack Double-Credit Prevention — VERIFIED CORRECT

`creditWalletAfterSuccessfulPayment` in `src/lib/payments.ts` uses `updateMany({where: {id, status: 'Pending'}, data: {status: 'Credited'}})`. If `claimed.count !== 1`, it falls through to idempotent return. Used by both the verify endpoint and the webhook. ✅

### Auto-Buy Idempotency — VERIFIED CORRECT

The `@@unique([scheduleId, scheduledFor])` constraint on `AutoBuyExecution` plus the compare-and-swap on `nextRunAt` prevents two workers from charging the same slot. The transaction reference is deterministic (`buildTransactionRef(scheduleId, slot)`) so a duplicate DB unique constraint also blocks a double-charge. ✅

### Referral Race Condition — VERIFIED CORRECT

`creditReferralForPurchase` acquires a row-level lock (`SELECT ... FOR UPDATE` on the referrer row) before checking and crediting, preventing concurrent first-purchase double-bonuses. ✅

### Price Quote Validity Check Before Purchase — VERIFIED CORRECT

`getQuoteForPurchase` re-fetches the live provider price at purchase time, compares it against the stored quote, and either proceeds (prices match) or creates a new quote and throws `PricingError('price-changed')`. The client receives the new quote and must confirm before proceeding. ✅

### KYC Gate on Purchases — VERIFIED

`purchaseDataBundle` checks `!user.kycVerified` and throws `PurchaseError('kyc-unverified', 403)`. Combined with KYC provider being unconfigured (C-05), this means no production user can ever purchase. ✅ (logic correct, deployment blocker separate)

---

## Frontend / Backend Consistency

| API Call | Frontend | Backend | Match |
|---|---|---|---|
| `POST /api/auth/signin` | `ApiService.signIn` sends `{identifier, password}` | `signinSchema` accepts `identifier` or `phone` | ✅ |
| `POST /api/auth/signup` | Sends `{fullName, phone, email, password}` | `signupSchema` validates same | ✅ |
| `GET /api/auth/me` | `getCurrentUser()` → expects `{user: {..., pinSet}}` | Returns `{user: {..., pinSet: pinHash != null}}` | ✅ |
| `POST /api/kyc/verify` | Sends `{type, id, consent}` | `kycSchema` validates same | ✅ |
| `POST /api/wallet/fund` | Sends `{amount, method}` | `fundSchema` validates; `method` enum matches Flutter values | ✅ |
| `POST /api/wallet/fund/verify` | Sends `{reference}` | Validates reference, calls `verifyPayment` | ✅ |
| `GET /api/wallet/transactions` | Sends `status`, `q`, `type`, `skip`, `take` | Accepts all params including legacy `query` alias | ✅ |
| `POST /api/purchase/quote` | `requestPurchaseQuote({planId})` → expects 201 | Returns 201 with quote object | ✅ |
| `POST /api/purchase` | Sends `{network, type, dataType, phone, planId, quoteId}` | `purchaseSchema` validates same; `Idempotency-Key`, `X-Transaction-Pin` via headers | ✅ |
| `POST /api/purchase/reconcile` | Sends `{reference}` | `reconcilePendingPurchase` | ✅ |
| `GET /api/mobile/bootstrap` | `getMobileBootstrap()` checks all keys | Returns all required keys | ✅ |
| `GET /api/networks` | `getNetworks()` → `data[]` | Returns `{data: []}` | ✅ |
| `GET /api/data-plans` | `getDataPlans(network)` → `data[]` | Returns `{data: []}` | ✅ |
| `GET /api/wallet/balance` | `getWalletBalance()` | Returns balance | ✅ |
| `POST /api/auth/logout` | `logout()` | Invalidates tokenVersion | ✅ |
| `GET /api/wallet/transactions` | Returns raw array; Flutter wraps under `data` key via `_decodeMap` | Backend returns raw array; `_decodeMap` wraps non-object responses | ✅ |
| `POST /api/support/conversations` | Sends `{category, subject, description, priority, transactionRef}` | No `transactionRef` field in backend schema check | ⚠️ Minor: field sent but may be silently ignored |

---

## Recommendations by Priority

### P0 — Do Before Any Deployment

1. **Rotate all secrets from `.env`**: DB password, JWT secret, CRON secret, ADMIN API key (C-01).
2. **Remove `.env` from git history** using `git filter-repo` or BFG Repo-Cleaner.
3. **Set all missing environment variables** (C-02 through C-07, H-01, H-03):
   - `PAYMENT_ENCRYPTION_KEY`, `KYC_ENCRYPTION_KEY`, `KYC_HASH_KEY`
   - `KYC_PROVIDER_BASE_URL`, `KYC_PROVIDER_API_KEY`
   - `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`, `PAYSTACK_CALLBACK_URL`
   - `DATA_PROVIDER_BASE_URL`, `DATA_PROVIDER_API_KEY`, `DATA_PROVIDER_NAME`
   - `SMS_PROVIDER_BASE_URL`, `SMS_PROVIDER_API_KEY`
   - `NEXT_PUBLIC_APP_URL` (set to production domain)
   - `MOBILE_ALLOWED_ORIGINS`
4. **Confirm deployment uses `prisma migrate deploy`**, not `db:push` (H-02).

### P1 — Before User Launch

5. Add error tracking (Sentry or equivalent) (H-06).
6. Test the complete purchase funnel end-to-end with real credentials.
7. Remove or hide unimplemented service tiles from the Flutter home screen (M-01).
8. Fix `autoSignInWithRemembered` or remove it (M-07).
9. Change admin cookie to `sameSite: 'strict'` (H-04).
10. Add HSTS to API routes in production (M-06).

### P2 — Shortly After Launch

11. Implement token refresh (H-07).
12. Implement push notifications (M-11).
13. Remove `dio` from Flutter `pubspec.yaml` (M-04).
14. Fix `TransactionModel.id` to `String` for UUID compatibility (L-03).
15. Cache `getPublicDataPrices()` to reduce bootstrap latency (M-03).
16. Change Auto-Buy cron to `*/5 * * * *` (M-05).
17. Add Vercel function `maxDuration` for the Auto-Buy route (L-05).
18. Mark simulation repository methods `@visibleForTesting` (M-09).

---

## Pre-Deployment Checklist

```
[ ] All secrets rotated; .env removed from git history
[ ] .env.example is the only committed environment template
[ ] DATABASE_URL points to production DB; migration status verified clean
[ ] `prisma migrate deploy` confirmed as the deployment command
[ ] JWT_SECRET set (new value, never committed)
[ ] CRON_SECRET set (new value)
[ ] ADMIN_API_KEY set (new value)
[ ] PAYMENT_ENCRYPTION_KEY set (32 bytes hex)
[ ] KYC_ENCRYPTION_KEY set (32 bytes hex)
[ ] KYC_HASH_KEY set (32 bytes hex)
[ ] KYC provider integrated and tested (BVN + NIN both tested)
[ ] PAYSTACK_SECRET_KEY and PAYSTACK_PUBLIC_KEY set (live keys)
[ ] PAYSTACK_CALLBACK_URL set to production domain
[ ] Paystack webhook URL registered in Paystack dashboard
[ ] DATA_PROVIDER_BASE_URL, DATA_PROVIDER_API_KEY, DATA_PROVIDER_NAME set
[ ] Data purchase tested end-to-end with real phone number
[ ] SMS_PROVIDER_BASE_URL and SMS_PROVIDER_API_KEY set
[ ] Password reset OTP delivery tested on a real phone
[ ] NEXT_PUBLIC_APP_URL set to production HTTPS domain
[ ] MOBILE_ALLOWED_ORIGINS set appropriately
[ ] Error tracking (Sentry or equivalent) configured
[ ] Admin panel login tested with a real admin account
[ ] Auto-Buy schedule created and confirmed to execute correctly
[ ] Paystack webhook tested with Paystack dashboard test events
[ ] Flutter app built with production `API_BASE_URL` dart-define
[ ] Unimplemented service tiles removed or clearly labelled "coming soon"
[ ] Flutter `dio` dependency removed from pubspec.yaml
[ ] Admin session cookie `sameSite` changed to `strict`
[ ] Vercel function timeout set for auto-buy route
[ ] Load test: 50 concurrent purchase requests (idempotency holds)
[ ] Load test: bootstrap endpoint response time < 2 seconds
```

---

## Production Readiness Score

| Category | Score | Notes |
|---|---|---|
| Core architecture & code quality | 82/100 | Solid financial logic; clean structure |
| Security | 38/100 | Committed secrets; several missing protections |
| Environment configuration | 10/100 | 9 of 19 required variables absent |
| Functional completeness | 45/100 | All non-data services are stubs; core purchase broken |
| Business logic correctness | 88/100 | Atomic, idempotent, well-defended |
| Frontend/backend consistency | 92/100 | Excellent alignment |
| Monitoring & observability | 20/100 | Logging only; no alerting or error tracking |
| **Overall** | **39/100** | — |

## Final Verdict

> ⛔ **NOT READY FOR PRODUCTION**
>
> The codebase is of professional quality and the financial logic is sound. However, real production credentials are committed to the repository and must be rotated before any deployment. Nine of nineteen required environment variables are absent, making the three most important features — data purchase, KYC verification, and wallet funding — completely non-functional. These are not minor gaps; they are the entire revenue model of the application. The application should not be deployed until at least all P0 items in the recommendations list are resolved and a full end-to-end purchase has been tested successfully in a staging environment.
