# Cloudex unified storage platform — setup, limits, honesty

This document explains the multi-provider storage architecture, and every
step the project owner must take to switch each provider on. Nothing here
activates a paid service; every integration below runs on free tiers.

## Architecture

```
Cloudex File Manager / Storage Manager (apps/web/src/cloudexos)
        |
Storage Provider interface (apps/web/src/storage/types.ts)
        |
  +- LocalStorageProvider   — the per-account OPFS Cloudex Shared tree
  |                          (also the Windows 7 shared disk; 260 MiB FAT32)
  +- TelegramVaultProvider  — via /api/telegram/* serverless functions
  +- GDriveProvider         — via /api/gdrive/* serverless functions
```

Every provider implements the same interface (`listFiles`, `uploadFile`,
`downloadFile`, `deleteFile`, `renameFile`, `createFolder`, `moveFile`,
`copyFile` (both engine-level), `getFileMetadata`, `getStorageUsage`,
`searchFiles`, `checkConnection`). Operations a provider genuinely cannot
support throw `UnsupportedOperationError`, and the UI states that — nothing
pretends to work.

Cross-provider transfers (`transferEngine.ts`) run download → upload →
verify (size + SHA-256) → only then offer to delete the moved original.
Conflicts never overwrite: duplicates become "name (2).ext".

## Firebase (accounts + metadata) — REQUIRED ONCE

The web app uses the cloudex-os Firebase project (identifiers are built
into `apps/web/src/lib/firebase.ts`; they are public identifiers by
design, not secrets). Owner setup in the Firebase console:

1. **Authentication → Sign-in method**: enable **Email/Password** and
   **Google**.
2. **Authentication → Settings → Authorized domains**: add the Vercel
   production domain (e.g. `cloudex.vercel.app`) and any custom domain.
   `localhost` is already authorized for local development.
3. **Firestore Database → Create database** (production mode).
4. **Deploy the security rules** (the repo's `firestore.rules`):
   ```bash
   npm i -g firebase-tools
   firebase login
   firebase use cloudex-os
   firebase deploy --only firestore:rules
   ```
   Rules summary: deny everything by default; each account may read/write
   only its own `users/{uid}` profile (known fields, no `private/`);
   provider connections are read-only for the owner; vault metadata,
   tokens, linking codes and OAuth states are backend-only.
5. **Service account for the backend** (Project settings → Service
   accounts → Generate new private key) — paste the JSON into the Vercel
   env var `FIREBASE_SERVICE_ACCOUNT_JSON` (below). This is the ONLY
   private credential the backend uses; it never reaches the browser.

Until steps 3–4 are done, the app still authenticates and all local/OPFS
storage works; provider-metadata features degrade with a clear message.

## Telegram Vault — optional

The vault is the user's **private chat with the Cloudex bot**: files
uploaded from Cloudex are sent to that chat (a real Telegram conversation,
so also visible in the user's Telegram app), and metadata lives in the
account's Firestore subtree. The bot cannot create folders inside a user's
Telegram account or write their Saved Messages — folder structure is
Cloudex metadata, stated plainly in the UI.

Owner setup:

1. Create the bot with **@BotFather** (`/newbot`) — you receive
   `TELEGRAM_BOT_TOKEN`.
2. Vercel env vars: `TELEGRAM_BOT_TOKEN` and a random
   `TELEGRAM_WEBHOOK_SECRET`.
3. Register the webhook once (after the first deployment):
   ```bash
   curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<your-vercel-domain>/api/telegram/webhook" \
     -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
   ```

Connection flow (implemented): the signed-in user opens Storage Manager →
Connect Telegram → Cloudex shows `https://t.me/<bot>?start=<CODE>` (a
single-use 10-minute code tied to their account) → the user presses Start
→ the webhook redeems the code and links the verified Telegram user ID (a
username alone never authorizes anything) → the UI polls and shows
Connected.

Limits (documented, never bypassed): uploads through the deployment are
capped at ~4.5 MB (Vercel serverless request body); Telegram bot downloads
at 20 MB; the bot may only delete messages it sent within 48 h (older
vault deletions remove the Cloudex metadata, the file stays in the user's
chat — the UI says so).

## Google Drive — optional

OAuth 2.0 with the **minimum scope** by default:
`https://www.googleapis.com/auth/drive.file` — Cloudex creates and manages
a "Cloudex" folder and sees only files it created; the rest of the user's
Drive is never exposed to the app. (The owner may widen this with
`GDRIVE_SCOPE` — trade-off documented in `api/gdrive/auth.ts`.)

Owner setup:

1. Google Cloud Console → APIs & Services → enable the **Google Drive API**.
2. OAuth consent screen (External, add the Cloudex scope).
3. Create OAuth 2.0 credentials → Web application → Authorized redirect
   URIs: `https://<your-vercel-domain>/api/gdrive/callback`.
4. Vercel env vars: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.

Tokens (including refresh tokens) are exchanged and stored server-side in
`users/{uid}/private/gdrive` — a Firestore subtree the security rules deny
to every client; the browser never sees a token. Disconnect revokes the
token at Google and deletes the stored copy.

Limits: uploads through the deployment ~4.5 MB (serverless body); Drive
storage quota is only readable with a wider scope (the Storage Manager
shows what the configured scope allows, never a made-up number).

## Vercel environment variables (all optional)

| Variable | What it enables |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT_JSON` | all server-side provider functions |
| `TELEGRAM_BOT_TOKEN` + `TELEGRAM_WEBHOOK_SECRET` | the Telegram Vault |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | Google Drive |
| `GDRIVE_SCOPE` (optional) | widen the Drive scope from the minimal default |

`GET /api/health` reports which integrations are configured (booleans
only). The Storage Manager uses it to tell the user the truth before they
try anything.

## TypeScript, the Vercel builder, and the DOM lib (important history)

The first deployment of the API functions compiled for `tsc` but logged
type errors in the Vercel build ("Property 'json' does not exist on type
'Response'", "Property 'method' does not exist on type 'RequestInit & …'")
while the deployment stayed **Ready** — @vercel/node's language service
prints diagnostics without failing the build. Root cause: `@types/node`
declares the fetch globals via
`var Response: typeof globalThis extends { onmessage: any; Response: infer T } ? T : typeof import('undici-types').Response`
— the DOM-lib-present branch is the designed one, and the builder's
language service fails to resolve the undici fallback through the pnpm
symlink, leaving the globals empty. The fix (in `api/tsconfig.json`) adds
`"lib": ["ES2022", "DOM"]` — the DOM declarations ARE the standard WHATWG
fetch types Node implements — and two permanent gates now run in the
production build:

- `scripts/verify_api_functions.mjs` — compiles every `api/**.ts` with the
  real @vercel/node builder (deploy-time parity; fails the build on any
  diagnostic),
- `scripts/test_api_runtime.mjs` — executes the compiled handlers and
  asserts the auth/error contract (401 without a session, webhook secret
  rejection, honest 503 setup responses without provider credentials).

Run both any time with `pnpm verify:api` and `pnpm test:api`.

## What is (and is not) claimed

- Local storage (Cloudex Shared, the Windows 7 shared disk): fully
  implemented and browser-tested.
- The provider architecture, transfer engine with verification,
  conflict copies, transfer history, the Storage Manager and the unified
  File Manager: implemented and unit-tested.
- Telegram Vault / Google Drive: implemented end-to-end against the
  documented APIs, unit-tested where testable without credentials. Live
  end-to-end testing requires the owner's env vars (bot token, OAuth
  client) — until then the integrations show honest "not configured"
  states, and live testing is blocked by configuration, not by code.
- Firebase email/password sign-up, sign-in, sign-out and session
  restoration: browser-tested against the real cloudex-os project.
  Google sign-in requires the provider to be enabled in the console
  (owner step) and cannot be completed by an automated browser (Google
  blocks automated sign-in) — verify once by hand.
- Cross-device: accounts sync across devices via Firebase Auth and
  provider metadata; the local Cloudex Shared tree and virtual disks are
  device-specific (browser storage), stated in the UI.
