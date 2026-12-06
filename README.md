# Kasho Pay Backend

Node.js (Express + TypeScript) API for Kasho Pay. Talks to Supabase (auth, database, storage)
and to the Freda Pay Issuing API (MonCash / NatCash payments and payouts, virtual cards).

## Run it

```bash
# 1. In Supabase Dashboard > SQL Editor: paste and run supabase/migrations/20261005000000_kasho_backend.sql
# 2. Supabase > Authentication > URL Configuration:
#      Site URL: http://localhost:5173      Redirect URLs: http://localhost:5173/**
npm install
npm run dev        # http://localhost:4000
npm run smoke      # in a second terminal: checks the server, Freda key and Supabase tables
```

`.env` is already filled in (Supabase + Freda test keys). Rotate those keys after testing.

## API

All endpoints are `POST /api/<name>` with a JSON body and the header
`Authorization: Bearer <Supabase access token>`. Success: `{ "data": ... }`.
Error: `{ "error": { "message": "..." } }`.

| Endpoint | Purpose |
| --- | --- |
| `getPublicConfig` | rates, fees, minimums, sandbox flag |
| `logActivity` | write a security activity entry |
| `startDeposit` / `syncTransaction` | MonCash / NatCash top-up (`/v1/payments`) and status check |
| `startWithdrawal` | wallet to MonCash / NatCash (`/v1/payouts`), fee from the fee schedule |
| `searchUsers` / `sendMoney` | Kasho to Kasho transfers by `@username` |
| `createHolderFn` | step 1 of cards: register the card holder (`/v1/cards/holders`), stored in `card_holders` |
| `createCardFn` `syncCardFn` `fundCardFn` `withdrawCardFn` `freezeCardFn` `terminateCardFn` `updateCardFn` `revealCardFn` `cardTransactionsFn` | virtual cards (`/v1/cards`) |
| `fileDisputeFn` / `sendSupportMessage` | disputes and support |
| `adminStatus` `adminOverview` `adminFredaFunds` `adminListFees` `adminSaveFee` `adminDeleteFee` `adminListUsers` `adminGetUser` `adminAdjustBalance` `adminSetUserBlocked` `adminListCards` `adminGetCard` `adminListTransactions` `adminListSupport` `adminListAudit` | admin site (administrators only, from the admin site only, see "Admin site" below) |

Other routes: `GET /health`, `POST /api/webhooks/freda` (signed by Freda, no token).

## How money stays safe

- Wallet balance changes only through atomic SQL functions (`kasho_debit`, `kasho_complete_tx`,
  `kasho_fail_tx`, `kasho_transfer`). The browser can only read its own rows (RLS).
- An ambiguous provider error (timeout / 5xx) never refunds automatically: the transaction stays
  `pending`. A background loop (every 30 s) re-checks pending deposits, withdrawals and card
  creations with Freda and settles them, so webhooks are optional.
- Payout references are reused on retry, which Freda treats as idempotent (no double payment).

## Fees (KASHOPAY LLC billing)

Fees are rows of the `fee_rules` table (migration `supabase/migrations/20261021000000_fee_rules.sql`), not environment variables, so the admin page can change them. Defaults:

| Operation | Fee |
| --- | --- |
| Card creation (`card_creation`) | $10.00 |
| Wallet top-up (`wallet_deposit`) | $5-10: $0.80 · $10-25: $1.15 · $25-50: $1.50 · $50-100: $2.00 |
| Wallet withdrawal (`wallet_withdrawal`) | $5-10: $0.70 · $10-25: $1.00 · $25-50: $1.25 · $50-100: $1.75 |
| Virtual card top-up (`card_fund`) | $2.30 |
| Virtual card withdrawal (`card_withdraw`) | $2.15 |
| Kasho to Kasho transfer (`transfer`) | 1.5 % per transaction |

Who pays: top-up fee is kept from the amount credited (pay $10, wallet gets $10 - fee); withdrawal, card top-up and transfer fees are added on top (the wallet pays amount + fee); the card withdrawal fee is taken from the amount moved back to the wallet. Closing a card returns its balance minus Freda's closing fee ($0.50, never more than what is left on the card; `CARD_CLOSURE_FEE_USD`): the wallet is credited exactly what Freda sends back to the Master Wallet (`refunded_usd`). Brackets match when `min <= amount <= max`; a shared boundary ($10) belongs to the lower bracket. Top-ups and withdrawals outside the brackets ($5-$100) are refused. Fees are re-read on every request, so a change applies immediately. `getPublicConfig` returns the schedule (`fees`) for the app.

Admin page API: add yourself once in the SQL editor (`insert into public.admins (user_id) values ('<auth user uuid>');`), then call `adminListFees`, `adminSaveFee` (create when no `id`, otherwise update; sends `confirmPassword`) and `adminDeleteFee`. The server validates brackets (no overlap, one fee for non-bracket operations).

## Cards and KYC

Card creation does **not** need KYC by default (`REQUIRE_KYC_FOR_CARDS=false`): the app only asks for the
holder details Freda Issuing requires (name, date of birth, ID number, phone, country, address).
To require identity verification again, set `REQUIRE_KYC_FOR_CARDS=true`, then approve users with:

```sql
update public.profiles set kyc_status = 'verified' where id = '<user uuid>';
```

## Webhook (optional)

Expose port 4000 with a tunnel, register `https://<tunnel>/api/webhooks/freda` with Freda
(`POST /v1/webhooks`), and put the returned `whsec_...` in `FREDA_WEBHOOK_SECRET`.

## Identity verification (Didit)

KYC uses Didit (https://docs.didit.me): hosted ID document scan, liveness and face match.

1. In the Didit Console create a Workflow (ID verification + Liveness + Face match) and copy its ID into `DIDIT_WORKFLOW_ID`.
2. `DIDIT_API_KEY` is already in `.env`.
3. For results to arrive instantly, add a webhook in the Didit Console pointing to `https://<public-backend>/api/webhooks/didit` and put its secret in `DIDIT_WEBHOOK_SECRET`. Locally (no public URL) it still works: the frontend polls `syncKyc` every 6 seconds.
4. Run `supabase/migrations/20261008000000_didit_kyc.sql` in the Supabase SQL editor (or use `kasho-pay-sql-patch.sql`).

Flow: `createKycSession` -> user is sent to the Didit link -> returns to `/kyc` -> `syncKyc` / webhook reads the decision from Didit (never trusts the payload) -> `kyc_status` becomes verified / rejected.

## Cards require a verified identity
`REQUIRE_KYC_FOR_CARDS=true` (default). Once the Didit check is approved the user taps "Create a card": if no card holder exists, the backend creates it automatically with everything Freda requires (name, birth date, ID number, country from the verified profile; email from the account; phone and address from the profile or the small form in the card dialog) and then issues the card with that exact `holder_id`.

Run `supabase/migrations/20261009010000_card_code.sql` (or `kasho-pay-card-code.sql`) before using card reveal.

## Deploy on Render

Create a **Web Service**, language **Node**, repo root = this folder (leave Root Directory empty). Build command `npm install`, start command `npm start`. Enter the variables from `.env.example` in Environment (do not set PORT; set NODE_ENV=production). `package.json` must be at the root of the repository.

## Latest hardening (migration `20261021020000_remaining_fixes.sql`, run it after the previous ones)
- Admin (fees) endpoints need a verified 2FA factor and an aal2 session; fee caps: flat <= $100, percent <= 20.
- `ENFORCE_MFA_ALL` now defaults to `true`: a user with a verified TOTP factor must pass the 2FA code (aal2) for all money / personal-data endpoints. Refusals are always HTTP 403 `{ error: { code: "MFA_REQUIRED" } }`; the app asks for the code and retries.
- `getIdentity` needs `confirmPassword` in the request body (password step-up).
- `sendMoney` accepts an optional `idempotencyKey` (8-64 chars `A-Za-z0-9_-`, one per send). A retry with the same key returns the original `reference` and never sends twice. Needs the migration (`transactions.idempotency_key`, 7-argument `kasho_transfer`).
- Pending money is now recovered automatically: an ambiguous `card_fund` is replayed (same Freda `reference`) for 24 h, a card creation without a Freda card id is replayed with the same `reference`. Underpaid deposits are not credited, are flagged `meta.underpaid / needs_refund` and logged.
- `changePassword` signs out all other sessions of the user.
- Legacy `kyc-documents` storage policies dropped (the backend only uses the private `kyc-docs` bucket).

## Freda Issuing docs update of 30 Oct 2026 (migration `20261031000000_kyc_doc_back.sql`)
What changed in https://issuing.fredapay.com/docs and what the backend does about it:
- **Card closing fee**: `POST /cards/:id/terminate` and the `card.terminated` webhook now give `refunded_usd` and `closure_fee_usd` ($0.50, never more than what is left on the card). The closing row carries that fee, so the wallet gets what really came back (before, it was credited the full balance and the platform paid the fee). The app shows the fee before the user confirms (`getPublicConfig.cardClosureFeeUsd`).
- **ID document back**: `identity.imageBackUrl` is required for some countries. The back of the ID is now saved from Didit (`profiles.kyc_doc_back_path`, `''` = the document has no back) and sent with the front. Users verified earlier are refreshed from Didit the first time a holder is created. Run the migration; until then everything works without the back.
- **`card.failed`**: `failure_reason` and `verification_link` (+ expiry) are kept in the creation transaction's `meta` (`card_failure_reason`, `verification_link`) for support. Users still see the fixed "We could not create your card" message and are refunded.
- **`card.balance_updated`, `card.transaction`** (now with `card_balance`): the card is re-read from Freda and its balance refreshed (never trusting the payload). `card.transaction` names the card in `card_id`.
- **Master Wallet** (`GET /v1/master-wallet`): Freda locks a guarantee deposit (50 USD by default) in it; only `spendable_usd` can pay card creations and top-ups (`BELOW_MINIMUM_BALANCE` otherwise). The backend prints it at startup and logs `[master-wallet] LOW` every 30 minutes while it is below `MASTER_WALLET_ALERT_USD` (default 25) or Freda says `low_balance`.
- Not used by Kasho Pay: crypto wallets (`/v1/crypto/*`), business cards (`BUSINESS_CARDS_PAUSED`).

## Web Push notifications (migration `20261025000000_push_subscriptions.sql`)
- Setup: run `npm run vapid:generate`, put `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (`mailto:` or https URL) in the environment (Render: dashboard, `sync: false`), run the migration. Without the keys push is silently disabled (one startup warning).
- Endpoints: `savePushSubscription`, `removePushSubscription`, `sendTestPush` (3/min); `getPublicConfig` returns `pushPublicKey` (or null).
- What is sent: every in-app transaction notification (same title/body as the notifications table, in French or English depending on the device language) and one "Bonjour" greeting per device per local day between 08:00 and 10:59 (device time zone, default America/Port-au-Prince).
- The morning greeting contains the first name only: never a balance or an amount (lock screens are visible to others). Transaction pushes do contain the amount, like the in-app notification; users can turn push off with `notification_prefs.push = false`.
- Who can receive: only the authenticated owner of a subscription; one endpoint belongs to one user (re-registering from another account moves it); max 10 devices per user.
- Safety: the table is server-only (RLS on, no policies). Endpoints must be https on a known push service (FCM, Mozilla, Apple, Windows) so the server cannot be used to call arbitrary URLs; keys are length-checked; endpoints, keys and message bodies are never logged. Dead subscriptions (404/410) are deleted, others after 5 consecutive failures. The greeting is claimed in the database before sending, so a restart or several instances never greet twice.
- Rotating VAPID keys: generate a new pair, update the three variables, redeploy. Old subscriptions stop working and are removed on their next failed send; users must re-enable notifications.

## Admin site (migration `20261101000000_admin_panel.sql`)
The admin is its **own site**, a separate repository (`admin-page-kasho-pay`: own domain, own login with 2FA), not a page of the Kasho Pay app. It talks to this same backend (one database, one place for the money logic) and to the same Supabase project. Run the migration, create the first super administrator (OPERATIONS.md, section 8), then set `ADMIN_ORIGINS`.
- **Separation**: set `ADMIN_ORIGINS` to the admin site origin (for example `https://admin.kashopay.com`; it is also allowed by CORS automatically). Every `admin...` endpoint answers only to a request whose `Origin` is in that list (code `ADMIN_SITE`): the customer app, other sites and scripts without an Origin are refused, so a session stolen through the customer app cannot use the admin tools. The other way round, the admin site reaches only the admin tools and `changePassword`. With `ADMIN_ORIGINS` empty the tools are open in development and **off in production** (the startup log says so). The browser session of the admin site lives on another origin, so nothing in the customer app can read it.
- **Roles** (`admins.role`): `super` has full access; `admin` can read everything and manage the customer fee schedule. Only a `super` can add or remove customer money, suspend a customer or change Freda's prices.
- **Access rules**: a row in `public.admins` + a verified 2FA (TOTP) factor + an aal2 session (`adminStatus` works without 2FA so the site can say what is missing, everything else needs it). Moving money, suspending, and fee / price changes ask for the password again (`confirmPassword`). All admin endpoints are rate limited. Nothing the site receives contains ID documents or full card numbers.
- **Audit**: every change writes a row in `admin_audit` (who, what, which customer, IP). The table is append-only: not even the backend's service role can update, delete or truncate it.
- **Freda money** (`adminFredaFunds`, also inside `adminOverview`): reads `GET /v1/master-wallet` (cards) and `GET /v1/balance` (MonCash / NatCash Gateway, HTG and USD) with the server's API key, cached for 15 s. "Do we hold enough?" compares what Freda holds with what the customer wallets add up to.
- **No profit figures, on purpose.** The admin site shows real numbers only: the Master Wallet and Gateway balances read from Freda, what customers hold, counts, and what administrators did. Profit, margin and "what the partner earns" were removed because they were estimates from a price list, and with real money a figure that is not exact is worse than none. What the partner really charged is still **recorded** per operation (`meta.fee_htg` on deposits, `meta.payout_fee_htg` on withdrawals, `meta.provider_fee_usd` on card top-ups and withdrawals, and `card_events` for card purchases), so a correct calculation can be built later from real data once its rules are agreed. The tables `partner_costs` and `app_settings` of the migration are no longer used by the code.
- **Fees tab**: the customer fee schedule (`fee_rules`): what customers pay for each operation; add, edit, remove (password asked again).
- **Cards tab** (read only): every card the platform issued (`adminListCards`: search by label, last 4 digits, reference or customer name / @username / Kasho ID, filter by state and brand, newest first, with a summary of the whole fleet) and one card (`adminGetCard`: owner, balance, state, the ledger rows that moved money to or from it, the purchases reported by Freda). A frozen card is `disabled` in the database. No card number or CVV: the platform does not store them.
- **Customers tab**: search by name, e-mail, @username, Kasho ID or phone, then:
  - **Add / remove money** (`adminAdjustBalance` → `kasho_admin_adjust`): one atomic SQL function (balance change + ledger row `admin_credit` / `admin_debit` + audit row). A reason is required, the balance never goes below zero, one adjustment is limited to `ADMIN_MAX_ADJUST_USD` (default 10 000), nobody can adjust their own account or another administrator's, and the customer gets a "Balance adjusted" notification. **This changes the Kasho Pay wallet only: no money moves at Freda.** Keep the Master Wallet and the Gateway funded for what customers hold.
  - **Suspend / reactivate** (`adminSetUserBlocked`): sets `ban_duration` in Supabase Auth, and every API request of that customer is refused at once (`isSuspended` in `requireAuth`, code `ACCOUNT_SUSPENDED`; the login screen says the account is suspended). Their money stays where it is. Administrators cannot be suspended here.
- **Transactions, Support and Audit log tabs** are read-only lists (search by reference, title or Freda id; disputes and support messages; the audit log).

## Admin site: team and exchange rate (no migration needed, `app_settings` already exists)
- **Exchange rate** (HTG per $1): `adminGetRate` (any administrator) and `adminSetRate` (super administrator, password asked again, between 10 and 1000, written to `admin_audit`). It is stored in `app_settings.htg_per_usd` and replaces `HTG_PER_USD` from the next operation on (read at startup and every 30 s). Top-ups and withdrawals already started keep the rate saved on them. `HTG_PER_USD` stays the default until a rate is set.
- **Administrators** (super administrator only): `adminListAdmins` and `adminCreateAdmin` (e-mail, password of at least 12 characters, role `admin` or `super`; the account is confirmed at once, the person must set up 2FA at their first sign-in and should change the password in My account). An e-mail that already has an account is refused. Removing an administrator is still a SQL delete (OPERATIONS.md, section 8).

## Admin site without 2FA
The admin site no longer asks for 2FA: it signs in with e-mail and password, and the password is asked again for every sensitive action (money adjustments, suspensions, fees, exchange rate, new administrators). The other protections stay: the `admins` table, roles (`super` / `admin`), the separate admin origin (`ADMIN_ORIGINS`), rate limits and the audit log. `ADMIN_REQUIRE_2FA=true` brings back the old rule (verified 2FA factor + aal2 session for every admin endpoint). Customers' own 2FA is unchanged.

## New Freda card program (migration `20261121000000_card_program.sql`)
Freda's new program (https://issuing.fredapay.com/docs/nouveau-programme-cartes) issues tokenized Visa / Mastercard cards that work with **Apple Pay and Google Pay**. Join it from the Freda dashboard (banner "Nouveau programme de cartes", 20 USD once, from the Live Master Wallet); after that every Master Wallet top-up must be at least 200 USD (`BELOW_PROGRAM_MINIMUM`). No new endpoint: `POST /v1/cards` issues program cards once the account is a member.
- **Card holder right after the KYC** (`src/holders.ts`): as soon as Didit approves a customer, the holder is registered at Freda with the verified identity, including the **back of the ID** (required except for a passport). Customers verified before the program are registered by the background pass (3 every 2 minutes, each at most every 6 hours: Freda allows 5 verifications per 24 h). Freda keeps one holder per e-mail: for a customer who already had one, the verification is restarted with `POST /v1/cards/holder-profile` and `restart_verification: true` (same `mpc_` id; Freda answers `restarted: true`). `POST /v1/cards/holders` must not be used for that: it answers an existing e-mail as is and verifies nothing (an earlier version did that; its holders are sent again automatically).
- **Holders whose decision was lost**: holders registered before the webhooks were read (`verification_status = 'ready'`, written by an earlier version) get a new verification at once; a holder still `pending` 6 hours after its registration gets a new one too (at most every 6 hours).
- **Where to see the holder status**: only the webhooks `holder.verified` (accepted by the new program: the customer can create a card) and `holder.rejected` (`data.reason`) say it; `GET /v1/cards/holders/:id` answers `enrolled` either way. They are handled in `src/holders.ts` (`handleHolderEvent`) and saved in `card_holders.verification_status` (`verified`, `submitted` = sent and waiting for the decision, `failed`, `needs_profile`) with `failure_reason`. In the logs: `[holder] holder.verified ...`.
- **The card waits for the issuer's verification**: the new issuer verifies the holder (a few minutes in Live). Until it is done a card would be issued the old way, so the app shows "being verified" and `createCardFn` refuses before anything is charged. The background pass asks Freda about pending holders every minute; the customer is notified when the holder is verified ("Card profile verified") or refused. New endpoints: `cardProfileFn` (state: `needs_kyc`, `needs_profile`, `pending`, `ready`, `failed`) and `retryCardProfileFn` (new verification after a refusal or after completing the profile).
- **Program rules**: at least 2 USD on a new card (the issuer takes its fee from it: the starting balance is read from Freda), at least 1 USD stays on a card after a withdrawal, no closing on the (UTC) day of creation. Freda's new error codes have customer messages.
- The hard-coded holder id override of an earlier version is gone: every customer goes through the same registration.

## Holder e-mail with a small modification (card program)
Freda keeps one holder per e-mail, so a customer who already has a holder cannot get a new one with the same address. The holder for the new program is registered with a slightly different e-mail: **1 or 2 digits are added after the name** (`marie@example.com` becomes `marie7@example.com` or `marie42@example.com`; no `+` tag). The digits come from the customer and the previous holder, so a repeated attempt uses the same address and never makes a second holder; if an address belongs to another holder (Freda answers `HOLDER_EMAIL_EXISTS`, or with someone else's holder), the next one is tried (up to 6). The row keeps the new `mpc_` id and the e-mail Freda has; the customer's real e-mail is never changed. A retry after a refusal, or a decision that never came, restarts the verification of the holder it already has (`/v1/cards/holder-profile`) instead of making another one. `HOLDER_EMAIL_TAG=false` goes back to restarting only.

## The ID must be SUBMITTED, not only sent with the holder (Freda support, 23 Nov)
A holder created at Freda stays "à vérifier" until its ID photo is submitted for verification (dashboard, or `POST /v1/cards/holder-profile` with `restart_verification: true` and the photos): the result then comes back at once (`holder.verified` / `holder.rejected`). So `enrollHolder` registers the holder and then submits its ID right away; `card_holders.verification_status` is `submitted` (registered, ID not submitted yet: tried again after 30 minutes), `docs_sent` (ID submitted, waiting for the decision; submitted again after 6 hours without one), `verified` or `failed`. Every holder registered before this version is submitted by the background pass (3 per 2 minutes). The admin "Card holders" tab shows: Never sent / Registered, ID not sent / ID sent, waiting / Verified / Refused. Freda refuses screenshots, cut-off corners and blurry photos (the photos come from the Didit scan; the log says their kind and size, never the images).

## Checked automatically: does Freda's webhook reach this server? (`src/webhookcheck.ts`)
Payments and cards are also settled by polling, so a refused webhook went unnoticed, but a card holder's decision (`holder.verified` / `holder.rejected`) only comes by webhook. At startup and every 6 hours the backend asks Freda for the registered endpoint (`GET /v1/webhooks`) and makes Freda send a signed test event (`POST /v1/webhooks/test`, which says whether this server answered 2xx). The log says `[webhook] Freda -> this server works` or `[webhook] PROBLEM: ...` (no webhook registered, another URL, switched off, or **HTTP 401 = FREDA_WEBHOOK_SECRET is not the secret of this webhook**). Every webhook received is logged (`[freda webhook] holder.verified mpc_...`), and a refused one says why (`[freda webhook] 401: ...`). The admin Card holders tab shows the result with a Test now button. Holders waiting for the decision (`docs_sent`) are also read at Freda every minute: when Freda's answer has a field that names the program with an explicit word (accepted / refused), it is applied without the webhook (`readProgramDecision`; the log line `[holder] Freda says about mpc_...` lists the fields Freda gives).

Fixing a webhook that points elsewhere (the admin Card holders tab, "Fix automatically", super administrator + password): `fixFredaWebhook` registers `<this server>/api/webhooks/freda` at Freda (`POST /v1/webhooks`: Freda REPLACES the endpoint and gives a new secret, shown once), keeps that secret itself in `app_settings` (`freda_webhook_secret`, server-only) so nothing has to be copied into `FREDA_WEBHOOK_SECRET` (both are accepted), checks it with Freda's signed test, and submits again the holders that wait (their decision went to the old address and Freda does not send it twice). The server's address comes from `RENDER_EXTERNAL_URL` (or `PUBLIC_URL`). Caution: this changes where ALL of Freda's messages go (payments too).

## Benefits for the admin site (`src/profit.ts`, tests in `scripts/profit.test.ts`)
`adminGetProfit` (any administrator, `days` 1 to 366) adds up, for the completed operations of the period, what customers paid in fees (`transactions.fee` of top-ups, withdrawals, card creations, card top-ups and withdrawals, transfers) and subtracts what Freda charged: **exact** from what was recorded on the operation (`meta.fee_htg` at the rate of the operation, `meta.payout_fee_htg`, `meta.provider_fee_usd`; a transfer between two Kasho wallets costs nothing) and **estimated** from the price list (`partner_costs`) for the rest (card creation, card purchases from `card_events`, operations without a recorded charge). The two are returned apart, with the number of estimated operations. `adminSavePartnerCost` (super administrator, password again, audit log) edits the price list. A period with more than 30 000 rows says `truncated` instead of showing a wrong total.

## Freda's `new_program` is the truth; verified is sticky (docs 26 Oct: Titulaires)
The holder Freda returns now carries `new_program`: `null` (never sent to the new program) or `{ status: "accepted" | "refused" | "pending", reason }`. The backend reads it (`readProgramDecision`) when it polls a holder and when it lists the holders (`syncAcceptedHolders`, every ~10 minutes), so a holder accepted at Freda becomes `verified` here even if the `holder.verified` message was lost. A holder the program accepted **stays verified**: a late or repeated `holder.rejected`, or the holder's own `status`, never takes it back; only `new_program.status = "refused"` does. Holders shown as refused are polled every 10 minutes too (a refusal followed by a new photo ends up accepted). A holder that is not the one the customer's row points to (a first holder, one made with another e-mail) is linked to the customer by e-mail, else name + birth date.

## Customers that never reached Freda ("needs the back of your ID document")
`enrollHolder` reads the ID from Didit again when the back is missing (`rereadKycIdentity`: the back path is cleared so Didit's decision is fetched and stored once more). If the back is still missing, the customer gets the notification "Add the back of your ID" (at most once in 3 days) and the card page shows the photo form (`uploadCardIdFn`). `adminSendAllHolders` (super administrator, password again; button "Send everyone now" in the admin Card holders tab) sends every verified customer whose holder never reached Freda, in the background, one at a time (`startBulkSend`: ID read again, holder registered, ID submitted); progress is in `adminListHolders.bulk`. One run at a time.

## Per-customer "what Freda needs" (admin Card holders tab, button Details; super administrator)
`adminHolderDetail` returns a checklist for one customer (first and last name, birth date 18+, country, ID number, phone, address fields, ID photo front, ID photo back unless a passport) with what is missing, the document type and where its photos came from (Didit, or the customer / an administrator), the last message and the holder id. `adminRefreshFromDidit` asks Didit again (`refillProfileFromDidit`): it fills only what is EMPTY in the profile (name, birth date, ID number, country) and the front and back photos of the document, never over a value already there nor over photos sent by the customer or an administrator (their path contains `/card-id-`). `adminSaveHolderDetails` (password again) completes phone, address, ID number and document type; `adminUploadHolderId` (password again, 12 MB body, same checks as the customer's upload) sends the photos of the ID on the customer's behalf and can send the holder to Freda at once. Every action is in the audit log (field names only, never the values).
