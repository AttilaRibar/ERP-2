This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

## Supabase

The whole backend runs on Supabase: Postgres (through Drizzle ORM), Supabase
Auth for sign-in and RBAC, and Supabase Storage for uploaded budget files.
There is no AWS dependency any more.

Add these to `.env.local`:

```bash
# Postgres (Supabase → Project Settings → Database → Connection string)
DATABASE_URL=postgresql://postgres.<project-ref>:<password>@<host>:6543/postgres

# Supabase project (Project Settings → API)
NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
SUPABASE_SECRET_KEY=sb_secret_...

NEXT_PUBLIC_APP_URL=http://localhost:3000

# Subcontractor settle portal session signing key — REQUIRED in production
SETTLE_JWT_SECRET=<random 32+ char string>
```

`SETTLE_JWT_SECRET` must be at least 32 characters in production. Without it
the subcontractor portal refuses every sign-in and session (fail closed) —
there is deliberately no built-in fallback, because a published default key
would let anyone forge a session for any contract. Generate one with
`openssl rand -base64 48`.

The legacy key names `NEXT_PUBLIC_SUPABASE_ANON_KEY` and
`SUPABASE_SERVICE_ROLE_KEY` are still accepted. Never expose the secret
(service-role) key with a `NEXT_PUBLIC_` prefix — it bypasses RLS.

### Authentication

Sign-in is e-mail + password through Supabase Auth:

- `/login` posts to the `loginAction` Server Action, which calls
  `supabase.auth.signInWithPassword()`. `@supabase/ssr` stores the session in
  httpOnly `sb-*` cookies.
- `proxy.ts` runs before every request, verifies the access token with
  `supabase.auth.getClaims()` (locally against the project JWKS when asymmetric
  signing keys are enabled), refreshes it when needed, and forwards the user
  context to Server Components and Server Actions as `x-user-*` headers.
- `/api/auth/callback` exchanges a PKCE `code` for a session, so magic links,
  invitations, password recovery and OAuth providers work. Register
  `${NEXT_PUBLIC_APP_URL}/api/auth/callback` under **Authentication → URL
  Configuration → Redirect URLs** in the Supabase dashboard.
- Logging out calls `supabase.auth.signOut()`, which clears the cookies.

Create users in the Supabase dashboard (**Authentication → Users**) or with the
secret key via `supabase.auth.admin`.

### Roles and permissions

RBAC roles live in the user's `app_metadata`, so they travel inside the access
token. The available roles are `erp-admin`, `erp-manager`, `erp-accountant` and
`erp-viewer` — the permission map is in `lib/auth/permissions.ts`.

```sql
UPDATE auth.users
   SET raw_app_meta_data =
         COALESCE(raw_app_meta_data, '{}'::jsonb)
         || '{"erp_roles": ["erp-admin"]}'::jsonb
 WHERE email = 'user@example.com';
```

The user has to sign in again for a role change to take effect.

Every Server Action starts with `requirePermission("<module>:<read|write>")`
(or a helper that calls it). The check reads the roles from the verified
Supabase access token in the session cookie (`getClaims()`), never from
request headers; `proxy.ts` also strips any client-sent `x-user-*` /
`x-settle-*` header. A user without roles gets `FORBIDDEN` in production, so
assign roles before giving someone access. New Server Actions must call
`requirePermission` as their first statement. In development,
a signed-in user with no roles is treated as `erp-admin`.

### Storage

Uploaded budget and import source files go to the `budget-files` bucket via the
Supabase Storage API (`lib/supabase/storage.ts`). Create the bucket as
**private** — downloads are handed out as 60-second signed URLs.

### Database migrations

SQL files live in `db/migrations/`, with a matching runner in `scripts/`:

```bash
DATABASE_URL=... node scripts/migrate-018.mjs
```

### Budget versions (költségvetés-verziók)

Every version stores its **complete** item and section list (full snapshot).
`versions.parent_id` only records which version a new one was derived from;
reading a version is a plain `WHERE version_id = ?`. The same physical item
keeps the same `item_code` across versions — the import recognises rows of the
parent version (tételszám, megnevezés, fejezet) in `lib/budget/item-matcher.ts`,
and the comparison engine (`lib/budget/compare.ts`) pairs items by that code.

Because nothing is inherited, any version can be overwritten — also one that
other versions were derived from; their content does not change. Overwrites
(saving edits into the current version, or restoring a version from its stored
source files with "A jelenlegi verzió felülírása") always ask the user to
confirm first. A restore that overwrites recognises the files' rows against the
version's previous content, so item codes — and comparisons with its children —
are kept. The parent version of an import is optional; without one, every row
gets a new item code.

Typical flow: szerződött (`contracted`) → árazatlan kiírás (`unpriced`, child of
the contracted one) → alvállalkozói ajánlatok (`offer`, imported with the
unpriced version as parent). Offer vs. unpriced shows quantity / text changes,
new and missing items and the items left without a price; offer vs. contracted
shows unit-price and total differences.

Migration 019 converts the earlier delta storage (changed rows + `is_deleted`
tombstones) into full snapshots. Run it together with deploying this version —
the previous code still reads `is_deleted`:

```bash
DATABASE_URL=... node scripts/migrate-019.mjs
```

The script is idempotent (it skips when `budget_items.is_deleted` no longer
exists) and prints item counts and totals per version.

### Data API lock-down (migration 020)

The app reads and writes the database only on the server, through Drizzle and
`DATABASE_URL`; the browser uses the Supabase client for sign-in only. Migration
020 therefore enables RLS on every `public` table (no policies), switches the
views to `security_invoker`, and revokes all `anon` / `authenticated`
privileges, so the publishable key cannot read or change ERP data through the
Supabase Data API. The `postgres` role used by `DATABASE_URL` owns the tables
and bypasses RLS, so the app is unaffected.

```bash
DATABASE_URL=... node scripts/migrate-020.mjs
```

The script is idempotent and fails if any table or view is still reachable by
the Data API roles. Any future table in `public` must also get
`ENABLE ROW LEVEL SECURITY`.

### Excel import integrity

The import preview and the stored version always show the same numbers:

- `lib/budget/money.ts` is the single rule set: quantities are rounded to 4,
  unit prices to 2 decimals (the database precision), and every line total is
  quantity × unit price. The parser, the preview, the import payload and the
  server use it — nobody shows an Excel-stored total as if it were imported.
- The preview renders, and the import sends, one and the same payload object.
  The server recomputes its totals and refuses the import if they differ, then
  reads every stored row back inside the transaction and compares it field by
  field, plus the database's own totals (`insertVerifiedVersion` in
  `lib/budget/storage.ts`). Any difference rolls the import back.
- The parser never drops money silently: a missing unit price is derived from
  the Excel line total (and reported), totals that contradict
  quantity × unit price, unreadable numbers, numbers in unrecognised price-like
  columns and sheets without a recognisable header are all reported as import
  issues and saved with the version.

```bash
npx tsx scripts/test-budget-engine.ts                          # pure checks
DATABASE_URL=postgres://... npx tsx scripts/test-import-db.ts  # throw-away DB with the schema pushed
```

### User feedback (migration 021)

The **Visszajelzés** button in the top bar lets every user send a bug report or
an improvement idea with a description and screenshots (drag & drop, file
picker or Ctrl+V from the clipboard). The active tab, open tabs, browser and
window size are attached automatically. Rows go to `feedback`, screenshots to
the `budget-files` bucket under `feedback/` with their metadata in
`feedback_attachments`. The **Visszajelzések** tab lists the user's own
feedback; admins (`erp-admin`) see everyone's and can set the status and reply.
For a quick look straight from SQL: `SELECT * FROM v_feedback_overview ORDER BY created_at DESC;`

```bash
DATABASE_URL=... node scripts/migrate-021.mjs
```

Server Actions accept request bodies up to 60 MB (`next.config.ts`, kept equal
to `proxyClientMaxBodySize`) so large imports, source files and screenshots fit.

## AI Provider

The ERP assistant uses LangChain with OpenRouter's OpenAI-compatible API.
Configure the server-side environment with:

```bash
OPENROUTER_API_KEY=...
OPENROUTER_MODEL=anthropic/claude-sonnet-4.5
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
OPENROUTER_SITE_URL=http://localhost:3000
OPENROUTER_APP_NAME=ERP2

LANGSMITH_TRACING=true
LANGSMITH_ENDPOINT=https://api.smith.langchain.com
LANGSMITH_API_KEY=...
LANGSMITH_PROJECT=ERP2-local
```

Do not expose the OpenRouter or LangSmith keys with a `NEXT_PUBLIC_` prefix.

## Excel MCP Server

The ERP chat agent edits uploaded `.xlsx` workbooks through
[`haris-musa/excel-mcp-server`](https://github.com/haris-musa/excel-mcp-server),
not through in-process ExcelJS mutation. The Next.js app connects to that server
with LangChain's `@langchain/mcp-adapters` package. The default integration uses
MCP stdio, so the Next.js server starts the Excel MCP process on demand.

1. Install `uv` on the machine running Next.js. On Windows, use:

	```powershell
	winget install Astral.UV
	```

2. Verify the MCP server can start:

	```powershell
	uvx excel-mcp-server stdio
	```

	Stop it after the first successful start. In normal local development the
	app starts it through LangChain's MCP adapter.

3. Add these optional values to `.env.local` if you want to be explicit:

	```bash
	EXCEL_MCP_COMMAND=uvx
	EXCEL_MCP_ARGS=["excel-mcp-server","stdio"]
	EXCEL_MCP_FILES_DIR=.tmp/agent-excel
	EXCEL_MCP_TIMEOUT_MS=60000
	```

For a separately running MCP process, use streamable HTTP instead:

```powershell
$env:EXCEL_FILES_PATH="D:\PROG\ERP2\.tmp\agent-excel"
$env:FASTMCP_PORT="8017"
uvx excel-mcp-server streamable-http
```

Then configure the Next.js app to use the same file directory:

```bash
EXCEL_MCP_URL=http://localhost:8017/mcp
EXCEL_MCP_FILES_DIR=D:\PROG\ERP2\.tmp\agent-excel
EXCEL_MCP_TIMEOUT_MS=60000
```

With HTTP transport, `EXCEL_MCP_FILES_DIR` must point to the same directory as
the MCP server's `EXCEL_FILES_PATH`, because the MCP server only accepts file
paths relative to that directory.

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
