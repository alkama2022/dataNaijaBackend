'use strict'
const fs = require('fs')
let s = fs.readFileSync('README.md', 'utf8').replace(/\r\n/g, '\n')

// Replace the entire Environment Variables section up to the next ## heading
const EVT_START = '## Environment Variables\n\n'
const NEXT_SECTION = '\n## API Endpoints'

const evtIdx  = s.indexOf(EVT_START)
const nextIdx = s.indexOf(NEXT_SECTION)
if (evtIdx === -1)  { console.error('ENV SECTION START NOT FOUND'); process.exit(1) }
if (nextIdx === -1) { console.error('NEXT SECTION NOT FOUND'); process.exit(1) }

const NEW_ENV =
  "## Environment Variables\n\n"
  + "Copy `.env.example` to `.env` and fill in every variable before starting the server.\n"
  + "Generate random secrets with `openssl rand -hex 32`.\n\n"
  + "| Variable | Required | Description |\n"
  + "|---|---|---|\n"
  + "| `DATABASE_URL` | **Yes** | PostgreSQL connection string |\n"
  + "| `JWT_SECRET` | **Yes** | HS256 signing secret — 32+ random bytes, never commit |\n"
  + "| `CRON_SECRET` | **Yes** | Authorises `POST /api/auto-buy/run` and `POST /api/pricing/sync` |\n"
  + "| `ADMIN_API_KEY` | **Yes** | Authorises read-only `/api/admin/auto-buy` endpoints |\n"
  + "| `PAYMENT_ENCRYPTION_KEY` | **Yes** | 32-byte hex key for AES-256-GCM encryption of bank account details |\n"
  + "| `KYC_ENCRYPTION_KEY` | **Yes** | 32-byte hex key for AES-256-GCM encryption of BVN/NIN values |\n"
  + "| `KYC_HASH_KEY` | Recommended | 32-byte hex key for HMAC-SHA256 identity uniqueness (falls back to `JWT_SECRET`) |\n"
  + "| `KYC_PROVIDER_BASE_URL` | For KYC | Base URL of the identity verification provider |\n"
  + "| `KYC_PROVIDER_API_KEY` | For KYC | Bearer key for the KYC provider |\n"
  + "| `KYC_PROVIDER_TIMEOUT_MS` | No | KYC request timeout ms (default 15000) |\n"
  + "| `PAYSTACK_SECRET_KEY` | For live funding | Paystack secret key; production funding returns 503 if absent |\n"
  + "| `PAYSTACK_PUBLIC_KEY` | No | Paystack public key (informational) |\n"
  + "| `PAYSTACK_CALLBACK_URL` | No | Return URL after hosted Paystack checkout |\n"
  + "| `PAYSTACK_TIMEOUT_MS` | No | Paystack request timeout ms (default 15000) |\n"
  + "| `DATA_PROVIDER_BASE_URL` | For live data | HTTPS base URL of the VTU/data delivery provider |\n"
  + "| `DATA_PROVIDER_API_KEY` | For live data | Bearer key for the data provider |\n"
  + "| `DATA_PROVIDER_NAME` | For live data | Stable name matching the Provider row in the database |\n"
  + "| `DATA_PROVIDER_RESOLVE_PATH` | No | Resolve-bundle path (default `/resolve-bundle`) |\n"
  + "| `DATA_PROVIDER_PURCHASE_PATH` | No | Purchase path (default `/purchase`) |\n"
  + "| `DATA_PROVIDER_VERIFY_PATH` | No | Delivery-verify path (default `/verify-delivery`) |\n"
  + "| `DATA_PROVIDER_TIMEOUT_MS` | No | Provider request timeout ms (default 15000) |\n"
  + "| `DATA_PROVIDER_SYNC_MAX_REQUESTS` | No | Plans per pricing-sync run (default 25, max 250) |\n"
  + "| `SMS_PROVIDER_BASE_URL` | For OTP resets | SMS gateway base URL — `POST {to, message}` |\n"
  + "| `SMS_PROVIDER_API_KEY` | For OTP resets | Bearer key for the SMS gateway |\n"
  + "| `SMS_PROVIDER_TIMEOUT_MS` | No | SMS request timeout ms (default 15000) |\n"
  + "| `MOBILE_ALLOWED_ORIGINS` | For CORS | Comma-separated origins allowed to call `/api/*` |\n"
  + "| `NEXT_PUBLIC_APP_URL` | No | Public URL of the app (used in links) |"

s = s.slice(0, evtIdx) + NEW_ENV + s.slice(nextIdx)

// Update deployment section
const OLD_DEPLOY =
  "- Deploy the Next.js app to Vercel (zero-config), Railway, or Render.\n"
  + "- Host PostgreSQL on Neon, Supabase, or Railway.\n"
  + "- Set `DATABASE_URL` and `JWT_SECRET` in the hosting provider's env dashboard.\n"
  + "- Build the Flutter release APK: `flutter build apk --release`\n"
  + "- Update the Flutter `ApiService` base URL to the production backend."

const NEW_DEPLOY =
  "- Deploy to **Vercel** (zero-config — `vercel.json` has cron entries), **Railway**, or **Render**.\n"
  + "- Host PostgreSQL on Neon, Supabase, or Railway.\n"
  + "- Set every variable from the **Environment Variables** table in the hosting provider's secrets dashboard. Never commit `.env`.\n"
  + "- Apply the database schema: `npx prisma migrate deploy`\n"
  + "- Build the Flutter APK: `flutter build apk --release`\n"
  + "- Set `API_BASE_URL` via `--dart-define=API_BASE_URL=https://your-backend.example.com` or update `AppConfig.baseUrl`."

if (s.includes(OLD_DEPLOY)) {
  s = s.split(OLD_DEPLOY).join(NEW_DEPLOY)
  console.log('  OK  deployment section')
} else {
  console.log('  SKIP deployment section (already updated or not found)')
}

fs.writeFileSync('README.md', s)
console.log('README patched')
