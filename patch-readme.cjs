'use strict'
const fs = require('fs')
let s = fs.readFileSync('README.md', 'utf8').replace(/\r\n/g, '\n')

// 1. Replace the env-variable table with a complete, accurate version
const OLD_TABLE =
  "## Environment Variables\n"
  + "| Variable | Required | Description |\n"
  + "|---|---|---|\n"
  + "| `DATABASE_URL` | Yes | PostgreSQL connection string |\n"
  + "| `JWT_SECRET` | Yes | Secret for signing auth tokens (change in production) |\n"
  + "| `NEXT_PUBLIC_APP_URL` | No | Public URL of the app |\n"
  + "| `CRON_SECRET` | For Auto-Buy | Shared secret that authorises the scheduler endpoint |\n"
  + "| `ADMIN_API_KEY` | For the admin API | Shared key that authorises `/api/admin/auto-buy` |\n"
  + "| `PAYSTACK_SECRET_KEY` | For live wallet funding | Paystack secret key; production funding fails closed if absent |\n"
  + "| `PAYSTACK_CALLBACK_URL` | For live wallet funding | Optional return URL after hosted checkout |\n"
  + "| `MONNIFY_BASE_URL` | No | Monnify API base URL (`https://api.monnify.com/api/v1` for production; `https://sandbox.monnify.com/api/v1` for testing). The current backend does not yet process payments through Monnify. |\n"
  + "| `DATA_PROVIDER_BASE_URL` | For live data delivery | HTTPS base URL for the supplier adapter in production |\n"
  + "| `DATA_PROVIDER_API_KEY` | For live data delivery | Bearer key for the supplier adapter |\n"
  + "| `DATA_PROVIDER_NAME` | For live pricing | Stable provider name associated with the configured generic supplier |\n"
  + "| `DATA_PROVIDER_SYNC_MAX_REQUESTS` | No | Maximum active plans checked by each scheduled price sync (default 25, capped at 250) |\n"
  + "| `DATA_PROVIDER_RESOLVE_PATH` | No | Supplier endpoint returning the normalized verified-price contract |\n"
  + "| `CRON_SECRET` | For price sync | Authorizes `POST /api/pricing/sync` |\n"
  + "| `SMS_PROVIDER_BASE_URL` | For OTP resets | SMS gateway base URL (POST `{to, message}`); password-reset flow fails closed in production when unset |\n"
  + "| `SMS_PROVIDER_API_KEY` | For OTP resets | Bearer API key for the SMS gateway |\n"
  + "| `MOBILE_ALLOWED_ORIGINS` | For PWA/mobile web | Comma-separated origins allowed to call the API, for example `https://app.example.com` |"

const NEW_TABLE =
  "## Environment Variables\n\n"
  + "Copy `.env.example` to `.env` and fill in every variable before starting the server.\n"
  + "Generate random secrets with `openssl rand -hex 32`.\n\n"
  + "| Variable | Required | Description |\n"
  + "|---|---|---|\n"
  + "| `DATABASE_URL` | **Yes** | PostgreSQL connection string |\n"
  + "| `JWT_SECRET` | **Yes** | HS256 signing secret — 32+ random bytes, never commit |\n"
  + "| `CRON_SECRET` | **Yes** | Shared secret for `POST /api/auto-buy/run` and `POST /api/pricing/sync` |\n"
  + "| `ADMIN_API_KEY` | **Yes** | Shared key for read-only `/api/admin/auto-buy` endpoints |\n"
  + "| `PAYMENT_ENCRYPTION_KEY` | **Yes** | 32-byte hex key for AES-256-GCM encryption of bank account details |\n"
  + "| `KYC_ENCRYPTION_KEY` | **Yes** | 32-byte hex key for AES-256-GCM encryption of BVN/NIN values |\n"
  + "| `KYC_HASH_KEY` | Recommended | 32-byte hex key for HMAC-SHA256 identity hashing (falls back to `JWT_SECRET`) |\n"
  + "| `KYC_PROVIDER_BASE_URL` | For KYC | Base URL of the identity verification provider |\n"
  + "| `KYC_PROVIDER_API_KEY` | For KYC | Bearer key for the KYC provider |\n"
  + "| `KYC_PROVIDER_TIMEOUT_MS` | No | KYC request timeout in ms (default 15000) |\n"
  + "| `PAYSTACK_SECRET_KEY` | For live funding | Paystack secret key; production funding returns 503 if absent |\n"
  + "| `PAYSTACK_PUBLIC_KEY` | No | Paystack public key (informational) |\n"
  + "| `PAYSTACK_CALLBACK_URL` | No | Return URL after hosted Paystack checkout |\n"
  + "| `PAYSTACK_TIMEOUT_MS` | No | Paystack request timeout in ms (default 15000) |\n"
  + "| `DATA_PROVIDER_BASE_URL` | For live data | HTTPS base URL of the VTU/data delivery provider |\n"
  + "| `DATA_PROVIDER_API_KEY` | For live data | Bearer key for the data provider |\n"
  + "| `DATA_PROVIDER_NAME` | For live data | Stable name matching the Provider row in the database |\n"
  + "| `DATA_PROVIDER_RESOLVE_PATH` | No | Resolve-bundle endpoint path (default `/resolve-bundle`) |\n"
  + "| `DATA_PROVIDER_PURCHASE_PATH` | No | Purchase endpoint path (default `/purchase`) |\n"
  + "| `DATA_PROVIDER_VERIFY_PATH` | No | Delivery-verify endpoint path (default `/verify-delivery`) |\n"
  + "| `DATA_PROVIDER_TIMEOUT_MS` | No | Provider request timeout in ms (default 15000) |\n"
  + "| `DATA_PROVIDER_SYNC_MAX_REQUESTS` | No | Plans checked per pricing-sync run (default 25, max 250) |\n"
  + "| `SMS_PROVIDER_BASE_URL` | For OTP resets | SMS gateway base URL — `POST {to, message}` |\n"
  + "| `SMS_PROVIDER_API_KEY` | For OTP resets | Bearer key for the SMS gateway |\n"
  + "| `SMS_PROVIDER_TIMEOUT_MS` | No | SMS request timeout in ms (default 15000) |\n"
  + "| `MOBILE_ALLOWED_ORIGINS` | For CORS | Comma-separated origins allowed to call `/api/*` from a browser |\n"
  + "| `NEXT_PUBLIC_APP_URL` | No | Public URL of the app (used in links) |"

if (!s.includes(OLD_TABLE)) { console.error('OLD TABLE NOT FOUND'); process.exit(1) }
s = s.split(OLD_TABLE).join(NEW_TABLE)

// 2. Update the deployment section to reference vercel.json and migrations
const OLD_DEPLOY =
  "- Deploy the Next.js app to Vercel (zero-config), Railway, or Render.\n"
  + "- Host PostgreSQL on Neon, Supabase, or Railway.\n"
  + "- Set `DATABASE_URL` and `JWT_SECRET` in the hosting provider's env dashboard.\n"
  + "- Build the Flutter release APK: `flutter build apk --release`\n"
  + "- Update the Flutter `ApiService` base URL to the production backend."

const NEW_DEPLOY =
  "- Deploy the Next.js app to **Vercel** (zero-config — `vercel.json` already contains the cron\n"
  + "  entries for the Auto-Buy scheduler and the pricing-sync job), **Railway**, or **Render**.\n"
  + "- Host PostgreSQL on Neon, Supabase, or Railway.\n"
  + "- Set every variable in the **Environment Variables** table above in the hosting provider's\n"
  + "  secrets dashboard. Never commit `.env` to source control.\n"
  + "- Apply the database schema:\n"
  + "  ```bash\n"
  + "  npx prisma migrate deploy\n"
  + "  ```\n"
  + "  If this is a first deploy on a database that was previously managed with `db push`, baseline\n"
  + "  the existing schema first:\n"
  + "  ```bash\n"
  + "  npx prisma migrate resolve --applied 20261217000000_add_kyc_id_hash\n"
  + "  npx prisma migrate deploy\n"
  + "  ```\n"
  + "- Build the Flutter release APK: `flutter build apk --release`\n"
  + "- Update the Flutter `AppConfig.baseUrl` (or `--dart-define=API_BASE_URL=...`) to the\n"
  + "  production backend URL."

if (!s.includes(OLD_DEPLOY)) { console.error('OLD DEPLOY NOT FOUND'); process.exit(1) }
s = s.split(OLD_DEPLOY).join(NEW_DEPLOY)

fs.writeFileSync('README.md', s)
console.log('README patched (env table + deployment)')
