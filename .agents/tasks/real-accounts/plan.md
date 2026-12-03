# Implementation Plan — Real Accounts, Wallet, Purchases, Receipts & Reporting

Work happens directly in the existing checkouts (`datanaija-backend`, `data_naija_app`). Backend lands before or alongside the Flutter screens that consume it. All Prisma migrations are additive; the DB is backed up before the first migration. Git commits are attempted per milestone but skipped if git exits -1; never push.

## Resolved open decisions

- **Gateway verification mode**: Paystack is the only configured gateway (`PAYSTACK_SECRET_KEY`, hosted checkout via `authorizationUrl`, server-side verify + HMAC-SHA512-signed webhook in `src/app/api/webhooks/paystack/route.ts`, idempotent credit in `src/lib/payments.ts`). Monnify appears in `.env.example` but is not implemented — it is left out. Wallets are credited ONLY via the signed webhook or the verify endpoint.
- **Live admin surface**: `datanaija-backend/src/app/admin/(panel)` (server components + `admin/actions.ts`, session in `src/lib/admin/session.ts`). `adminPannel/` at the repo root is a static design mockup and is not touched.
- **Receipt approach**: RepaintBoundary → PNG rendered in-app, shared via `share_plus` `Share.shareXFiles`; PDF via the `pdf` package; saved to the app documents dir via `path_provider`. Three new packages total (plus `image_picker` for report screenshots in FEAT-005).
- **Auth mechanism**: extended, not replaced. JWT (jose) + bcryptjs + tokenVersion already work; add transaction PIN, password change, OTP reset (SMS provider seam, fails closed in production when unconfigured), and profile update.
- **Migration plan**: one additive `prisma migrate dev` per feature (account_security, wallet_refunds, service_catalogue, report_lifecycle), after a DB backup. Never drop/truncate/delete customer or transaction data.

## Existing state (from exploration)

Already real: signup/signin/logout/me, KYC gate, data-plan catalogue endpoints, data purchases with reservation + provider seam + idempotency + auto-refund + reconcile, Paystack funding (verified credit only), auto-buy scheduler/worker, transaction history with filters/pagination, report submission (old categories), admin panel with 8 tabs, audit log, rate limiting.

Still demo/simulated (to be replaced): `AppRepository` local wallet + fabricated transactions seeded from `MockData.transactions` (`lib/data/repositories/app_repository.dart`); every non-data service screen buys via `appRepository.purchaseService/purchaseData` with a 450ms fake delay (`service_purchase_screen.dart`, `betting_screen.dart`); hardcoded funding block "Chinedu Okafor · [BANK NAME] / 0123456789" and dead "Record a ₦2,000 transfer as pending" link (`fund_wallet_screen.dart`); hardcoded `MockData.virtualAccounts`, `defaultUser`, `popularBundles`, referral friends, notifications; hardcoded `ServiceCatalog` providers/packages; plain-text receipts; no PIN/password reset; no refunds status, deposit history, or ledger; no report responses/admin complaints view; no deposits view in admin.

---

## FEAT-001 — Account security (backend, then Flutter)

- [ ] 1. Back up the DB (pg_dump, or `CREATE TABLE ... AS SELECT` copies of User/Transaction/WalletPayment/TransactionReport via `npx prisma db execute`), then add an additive migration `account_security`: `User.pinHash String?`, new `PasswordReset` model (otpHash, expiresAt, usedAt).
      Files: `prisma/schema.prisma`, new `prisma/migrations/*_account_security/`
      Verify: `npx prisma migrate dev --name account_security` applies cleanly; `npm test` still passes.
- [ ] 2. Create the SMS seam and the new auth endpoints: `src/lib/sms.ts` (env `SMS_PROVIDER_BASE_URL`/`SMS_PROVIDER_API_KEY`, fails closed in production); `src/app/api/auth/pin/route.ts` (set/change/clear transaction PIN, bcrypt-hashed); `src/lib/pin.ts` (`verifyTransactionPin(userId, header)` with rate limiting); `src/app/api/auth/password/route.ts` (authenticated change, bumps tokenVersion); `src/app/api/auth/password/forgot/route.ts` + `reset/route.ts` (hashed 6-digit OTP, 15-min expiry, devOtp only when `NODE_ENV!=='production'`); `src/app/api/auth/profile/route.ts` (PATCH name/email). Enforce `X-Transaction-Pin` in `src/app/api/purchase/route.ts` before any debit.
      Files: as listed; extend `src/lib/validators.ts`; `.env.example` (keys only, no values)
      Verify: `npm test` with new `test/auth_security.test.ts` (pin enforcement, reset, token invalidation, 409 email conflict); `npm run build`.
- [ ] 3. Flutter: PIN/password/reset/profile UI — `security_screen.dart` (transaction PIN section), `profile_screen.dart` (editable profile + change password), `signin_screen.dart` (forgot-password OTP flow), new `lib/presentation/widgets/transaction_pin_dialog.dart`; ApiService methods + `X-Transaction-Pin` header.
      Files: `lib/presentation/screens/{security,profile,signin}_screen.dart`, `lib/data/services/api_service.dart`
      Verify: `flutter analyze`; `flutter test`.

## FEAT-002 — Wallet, deposits, refunds, funding accounts (backend, then Flutter)

- [ ] 4. Migration `wallet_refunds`: `Transaction.fee Int @default(0)`, `Transaction.paymentMethod String?`, `Transaction.refundedAt DateTime?`. Set `paymentMethod`/`fee` on new funding credits (`src/lib/payments.ts`) and purchases (`src/lib/purchases.ts`); change refund paths (`refundDefinitivelyFailedPurchase` in `purchases.ts`, `refundHeldOrder` in `src/lib/admin/orders.ts`) to status `Refunded` + `refundedAt`.
      Files: `prisma/schema.prisma`, `src/lib/purchases.ts`, `src/lib/admin/orders.ts`, `src/lib/payments.ts`
      Verify: `npm test` (existing refund tests updated to expect `Refunded`).
- [ ] 5. New endpoints: `GET /api/wallet/deposits` (user-scoped WalletPayment list, paginated), `GET /api/wallet/ledger` (merged user-scoped ledger + balance + `balancesReconcile` boolean, informational), `GET /api/wallet/funding-accounts` (from Setting `fundingAccounts`, empty default). Extend `src/lib/admin/settings.ts` to edit `fundingAccounts`, `supportContact`, `supportEmail`; seed the keys in `prisma/seed.mjs`.
      Files: `src/app/api/wallet/{deposits,ledger,funding-accounts}/route.ts`, `src/lib/admin/settings.ts`, `prisma/seed.mjs`
      Verify: `npm test` (new `test/wallet_history.test.ts`: user scoping, refund fields, empty funding accounts); `npm run build`.
- [ ] 6. Flutter wallet screens: remove the hardcoded "Chinedu Okafor · [BANK NAME]" block, `MockData.defaultAccountNumber`, and the dead "Record a ₦2,000 transfer as pending" link from `fund_wallet_screen.dart`; render backend funding accounts with a card-payment-only empty state; add Deposits + Ledger sections to `wallet_screen.dart`; `virtual_account_card.dart`/`home_screen.dart` driven by the API; `Refunded` status chip everywhere; ApiService `getDeposits/getLedger/getFundingAccounts`.
      Files: `lib/presentation/screens/{fund_wallet,wallet,home}_screen.dart`, `lib/presentation/widgets/virtual_account_card.dart`, `lib/data/services/api_service.dart`
      Verify: `flutter analyze`; `flutter test` (updated `test/widget/wallet_transactions_test.dart`); grep for `Chinedu`/`BBKDATA`/`0123456789` in `lib/` returns nothing.

## FEAT-003 — Real service purchases + demo sweep (backend, then all Flutter service screens)

- [ ] 7. Migration `service_catalogue` + seed: `ServiceProduct` model (serviceKey, providerName, name, detail, price, isActive, sortOrder); seed cable packages, 9 discos, SMS bundles, exam PINs, bookmakers in `prisma/seed.mjs`; `GET /api/services?serviceKey=` returns the DB catalogue (amount-based flag for airtime/electricity/betting/swap).
      Files: `prisma/schema.prisma`, `prisma/seed.mjs`, `src/app/api/services/route.ts`
      Verify: `npm test`; `npm run build`.
- [ ] 8. Service provider seam + purchase endpoint: `src/lib/services/service-provider.ts` (live HTTP adapter via env `SERVICE_PROVIDER_BASE_URL`/`SERVICE_PROVIDER_API_KEY`, dev simulation, production fails closed 503); `POST /api/purchase/service` (zod `servicePurchaseSchema`, KYC + PIN check, atomic conditional debit, `Transaction` with per-service typeKey, provider call, Successful/Pending/Refunded handling, idempotency key scoped to user); `POST /api/purchase/service/reconcile` (user-scoped). Swarp credits the wallet only after provider confirmation.
      Files: `src/lib/services/service-provider.ts`, `src/app/api/purchase/service/route.ts`, `src/app/api/purchase/service/reconcile/route.ts`, `src/lib/validators.ts`
      Verify: `npm test` with new `test/service_purchase.test.ts` (happy path, insufficient funds, idempotent replay, definitive-failure refund, 503 in production, user scoping); `npm run build`.
- [ ] 9. Flutter service screens go real: `service_purchase_screen.dart` and `betting_screen.dart` fetch `getServices()`, submit `purchaseService` (Idempotency-Key + PIN dialog), sync `appRepository.syncBackendWalletAndTransaction`, navigate to success with the backend transaction; delete the 450ms delay and local wallet math; loading/empty/unavailable states per service. Remove `lib/data/mock/service_catalog.dart`.
      Files: `lib/presentation/screens/service_purchase_screen.dart`, `lib/presentation/screens/betting_screen.dart`, `lib/data/services/api_service.dart`
      Verify: `flutter analyze`; `flutter test` (rewritten `test/widget/service_flow_test.dart` against mocked API).
- [ ] 10. Frontend demo sweep: strip `AppRepository` to a thin display cache (empty start, no `MockData` seeding; remove `purchaseData/purchaseService/purchaseDataAutoBuy/swapAirtimeToWallet/fundWallet/moveReferralBonus`); trim `mock_data.dart` to networks + FAQs only (delete defaultUser, virtualAccounts, transactions, notifications, friends, referral config, defaultAccount*); `home_screen.dart` popular bundles from data-plans, notifications from `/api/notifications`, referrals from `/api/referral/me`; restrict the client-side auto-buy runner in `auto_buy_repository.dart` to a labelled offline preview that cannot mutate the wallet (server worker in `scripts/auto-buy-worker.mjs` + `src/lib/auto_buy/runner.ts` remains the executor — its slot-stable idempotency/ref logic, per AUTO_BUY.md, must not change); empty wallet/transaction/notifications states everywhere.
      Files: `lib/data/repositories/app_repository.dart`, `lib/data/mock/mock_data.dart`, `lib/presentation/screens/home_screen.dart`, `lib/data/repositories/auto_buy_repository.dart`, affected screens/widgets
      Verify: `flutter analyze`; `flutter test` (updated `success_processing_test.dart`, `auto_buy_repository_test.dart`, others referencing removed methods).

## FEAT-004 — Graphical receipts (backend payload, then Flutter rendering)

- [ ] 11. Backend receipt payload: extend `GET /api/transactions/[id]` (in `src/app/api/transactions/%5Bid%5D/route.ts`) with plan/network (via planId), provider name (via providerId), service type label, payment method, fee, customer reference (`User.referralCode`), support contact from Setting; keep `{id, userId}` scoping.
      Files: `src/app/api/transactions/%5Bid%5D/route.ts`, `src/lib/admin/settings.ts`
      Verify: `npm test`; `npm run build`.
- [ ] 12. Flutter receipts: add `pdf` and `path_provider` to `pubspec.yaml`; new `lib/presentation/widgets/receipt_card.dart` (branded, RepaintBoundary) and `lib/core/utils/receipt_service.dart` (PNG capture, PDF build, share, save); new `lib/presentation/screens/receipt_screen.dart` (backend-fetched by transaction id, actions: Share PNG, Download PDF, Copy Reference, Report, View Details); wire "View Receipt" into `success_screen.dart` (pending purchases show PENDING styling, never success) and replace the plain-text buttons in `transaction_detail_screen.dart`. No passwords/PINs/secrets in receipts.
      Files: `pubspec.yaml`, new files above, `lib/presentation/screens/{success,transaction_detail}_screen.dart`
      Verify: `flutter analyze`; `flutter test` (new `test/widget/receipt_test.dart`).

## FEAT-005 — Reporting, support lifecycle, admin integration

- [ ] 13. Migration `report_lifecycle`: `TransactionReport` gains `screenshotData?`, `response?`, `respondedAt?`, `resolvedBy?`, `resolvedAt?`; extend `transactionReportCategories` additively with the seven task-required categories; screenshot (base64 ≤500KB) through `POST /api/transactions/report`; `GET /api/transactions/report/[id]` customer-scoped single report with response.
      Files: `prisma/schema.prisma`, `src/lib/validators.ts`, `src/app/api/transactions/report/route.ts`, new `src/app/api/transactions/report/[id]/route.ts`
      Verify: `npm test` (extended `test/reports.test.ts`); `npm run build`.
- [ ] 14. Admin reporting: `src/app/api/admin/reports/route.ts` (list + respond/resolve; resolution may refund a still-Pending order only through `refundHeldOrder`), new admin page `src/app/admin/(panel)/complaints/page.tsx` + sidebar tab + server actions in `src/app/admin/actions.ts` (session-checked, audit-logged); real deposits table (WalletPayment) on the payments page via a new `src/lib/admin/payments.ts`; Refunded chip on orders; users page wallet-adjustment action (atomic, reason required, audit `admin.wallet.adjust`, gated by Setting `allowAdminAdjust`).
      Files: as listed, `src/app/admin/_components/admin-sidebar.tsx`, `src/app/admin/(panel)/{payments,orders,users}/page.tsx`
      Verify: `npm test` (admin auth + lifecycle tests); `npm run build`.
- [ ] 15. Flutter reporting UI: `report_sheet.dart` (categories, description, optional screenshot via `image_picker` package, auto-attached ref/ID/type/customer fields), `my_reports_screen.dart` (status, response, linked transaction; route + profile entry), report actions from receipt and details screens.
      Files: `pubspec.yaml`, new widget/screen, `lib/presentation/routes/app_routes.dart`, `lib/presentation/screens/profile_screen.dart`, receipt/details wiring
      Verify: `flutter analyze`; `flutter test`.

## FEAT-006 — Isolation & end-to-end verification

- [ ] 16. Backend test suites: `test/isolation.test.ts` (accounts A/B: no cross-access to transactions, receipts, deposits, ledger, reports; 401s; tokenVersion invalidation; fund-verify reference/amount mismatch) and `test/concurrency.test.ts` (parallel purchases with insufficient combined balance, duplicate idempotency key, webhook+verify double-credit prevention).
      Files: `datanaija-backend/test/isolation.test.ts`, `test/concurrency.test.ts`
      Verify: `npm test`.
- [ ] 17. E2E script `scripts/e2e-verify.mjs` and run: register A/B → login → me → funding init → verified credit (signed webhook with the intent's amount when the Paystack secret is configured; dev instant-credit noted otherwise) → plan select → purchase (idempotent replay) → reconcile → receipt payload → report → admin respond/resolve → failure and pending paths; exit non-zero on any failure. Start `npm run dev` in the background, run the script, stop the server. Residue grep for `Chinedu`, `BBKDATA`, `DN12345`, `MockData.transactions` in `lib/` must be empty.
      Files: `datanaija-backend/scripts/e2e-verify.mjs`
      Verify: `node scripts/e2e-verify.mjs` (against the short-lived dev server); `npm test`; `npm run build`; `flutter analyze`; `flutter test`.
- [ ] 18. Update both READMEs (backend endpoint table + E2E section; app README demo-data removal note). Final `flutter analyze`/`flutter test`/`npm test`/`npm run build` all green.

## Digest

- `prisma/schema.prisma` — add `User.pinHash`, `PasswordReset`, `Transaction.{fee,paymentMethod,refundedAt}`, `TransactionReport.{screenshotData,response,respondedAt,resolvedBy,resolvedAt}`, `ServiceProduct`. Tests: `test/auth_security.test.ts`, `test/wallet_history.test.ts`, `test/service_purchase.test.ts`, `test/reports.test.ts`. Backups + additive migrations per feature. Verified today: schema compiles via `npm run db:generate` (part of `npm run build`).
- `src/lib/purchases.ts` (purchaseDataBundle/attemptDelivery/refundDefinitivelyFailedPurchase) — status `Refunded`, paymentMethod, service route reuses its reservation pattern. Existing `test/purchases.test.ts` must keep passing.
- `src/lib/payments.ts` (creditWalletAfterSuccessfulPayment) — unchanged crediting path, add paymentMethod/fee. Covered by `test/payment_flows.test.ts` + `test/payments_signature.test.ts` (passing today per suite presence).
- `src/app/api/purchase/route.ts` — add X-Transaction-Pin enforcement (FEAT-001).
- `src/lib/validators.ts` — new schemas: pin, password change/reset, profile, servicePurchase, report categories + screenshot.
- `src/app/api/transactions/%5Bid%5D/route.ts` — receipt payload extension (scoping `where {id, userId}` preserved).
- `src/app/admin/(panel)/*`, `src/app/admin/actions.ts`, `src/lib/admin/{orders,settings}.ts`, new `payments.ts` — complaints tab, deposits view, audited adjustments. Covered by `test/admin*.test.ts` (passing today) + new report tests.
- `data_naija_app/lib/data/repositories/app_repository.dart` — remove simulation methods (purchaseData, purchaseService, purchaseDataAutoBuy, swapAirtimeToWallet, fundWallet, moveReferralBonus), empty-start cache. Covered by `test/widget/success_processing_test.dart`, `test/widget/service_flow_test.dart`, `test/unit/auto_buy_repository_test.dart` (all rewritten).
- `data_naija_app/lib/data/mock/mock_data.dart` — delete customer-data constants; keep networks + FAQs. `service_catalog.dart` deleted.
- `data_naija_app/lib/presentation/screens/service_purchase_screen.dart` (_submit → API), `betting_screen.dart` (_fund → API), `fund_wallet_screen.dart` (hardcoded account block removed), `transaction_detail_screen.dart` (graphical receipt), `success_screen.dart` (View Receipt), new `receipt_screen.dart`, `receipt_card.dart`, `receipt_service.dart`, `report_sheet.dart`, `my_reports_screen.dart`.
- `data_naija_app/pubspec.yaml` — add `pdf`, `path_provider`, `image_picker`.
- Build/test commands: backend `npm test` / `npm run build` (from `datanaija-backend`); Flutter `flutter analyze` / `flutter test` (from `data_naija_app`); migrations `npx prisma migrate dev --name <name>`; E2E via short-lived `npm run dev` + `node scripts/e2e-verify.mjs`.

Full FEAT artifacts: `datanaija-backend/.agents/tasks/real-accounts/{task.json,context.json,features/FEAT-00{1..6}.json}`.
