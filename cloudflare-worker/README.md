# CHAOX Agent on Cloudflare Workers and D1

This adapter runs in your Cloudflare account. [The shared server](../server/) owns the protocol, tools, and SQLite migrations. BX, CSTEIX, and SX keep their existing HTTPS and MCP endpoints. CHAOX operates no backend. You can also [run the server without Cloudflare](../server/README.md).

## First installation

Use Node.js 22.23+, 24.22+, or 26.12+ within the respective major. Run commands from `cloudflare-worker/`. The lockfile installs the local `cf` CLI. No global CLI is needed.

```bash
cd cloudflare-worker
npm ci
npm run setup -- --dry-run
npx cf auth login
npm run setup
```

The preview reads local configuration and validates options without authentication, network access, builds, file writes, or secret generation. The last command changes your Cloudflare account. If you have more than one account, select it with `CLOUDFLARE_ACCOUNT_ID`. If a fresh account has no workers.dev subdomain, register one under **Workers & Pages** before deploying.

1. Setup checks `cf auth whoami --json`, verifies a saved D1 UUID or finds an exact database name, and only creates a database when there is no match. The defaults are `chaox-agent-worker` and `chaox-agent`.
2. It saves the target in Git-ignored `cloudflare.local.json`, builds with `cf build`, and compares the built Worker name and DB binding with the selected target.
3. It applies [shared migrations](../server/migrations/) by UUID, checks for pending migrations, then runs `cf deploy --prebuilt --no-provision`. This prevents a second, automatically provisioned D1 database.
4. It checks `/health`, lists existing Worker secret names, and preserves existing credentials on an ordinary rerun. With new split keys, setup also checks `/sync/sx/status`, MCP `tools/list`, and both cross-scope HTTP 403 responses.
5. When generating credentials, setup stores the app and AI client blocks in `cloudflare.client.local` with owner-only permissions. Open that file privately, store the credentials securely, then remove the plaintext copy when it is no longer needed. The CLI never prints the keys. A rerun cannot recover existing secret values from Cloudflare.

## Upgrade an existing Wrangler project

Keep your existing `wrangler.local.toml` in this directory. Use the new CLI's own login or a scoped API token. Import and preview locally before deploying.

```bash
npm ci
npm run config:import -- --dry-run
npm run config:import
npm run release -- --dry-run
```

The importer copies the existing Worker, DB name and UUID, account if specified, compatibility options, domains, routes, access switches, observability, and non-secret variables. It leaves the original TOML in place. Unsupported settings stop the import for review. If both files exist, `cloudflare.local.json` wins. Repeated imports never overwrite it. Once imported, edit the JSON for future changes. The adapter still reads the legacy file until import.

To undo a local import before deployment, move the JSON file aside and keep the TOML. This does not roll back remote changes.

### Release to an existing Worker

Use the same shell and profile that authenticated with `cf`. Supply `--url https://agent.example.com` if the configuration does not identify a single HTTPS origin, including projects with only a workers.dev address.

```bash
npm run --silent release -- --check --json
npm run --silent release -- --json
```

The first command checks the live account, Worker, D1 binding, migration history, credential names, and `/health`. It builds and previews the upload locally. It reports `action: "ready"` without changing any remote resources. The second command repeats these checks before uploading. Both require one version serving all traffic. If the schema differs, review the migrations separately. Release never creates a database, applies a migration, or generates or rotates credentials.

Before upload, the command saves the previous version and deployment identifiers in an owner-only file under `.cloudflare/releases/`. It tags the upload, then checks the active version, D1 binding, credential names and health again. Only a verified release reports `action: "deployed"` with a `receipt` and `rollbackRecord`. This verifies the presence of keys without retrieving their values. Check an existing client separately for end-to-end sync.

If verification fails after upload, inspect the live deployment before retrying. The command never retries the upload or automatically reverts another operator's change. For a [Worker rollback](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/), check the previous version from `rollbackRecord` against the current bindings and schema, then select that version in Workers & Pages. A rollback changes Worker code and configuration. D1 data is independent.

## Automation

```bash
npm run --silent setup -- --dry-run --json
npm run --silent setup -- --json
```

Use the first command to preview and the second for an authorized deployment. Parse stdout as one JSON object and check the process exit status and `ok`. A successful live run reports `url`, `mode`, `action`, and the checks actually performed in `verified`. When generated, `clientFile` points to a private file. Tell the owner the path and keep its contents out of chat, logs, CI artifacts, and source control. The agent can report the MCP tool count only when `toolCount` is present.

- Local use can also start interactive authorization with `npm run setup -- --login`. Use separate login for JSON output. The `authenticated` field matters even when `cf auth whoami` exits successfully.
- In CI, supply `CLOUDFLARE_API_TOKEN` from a secret manager, `CLOUDFLARE_ACCOUNT_ID`, and optionally `CHAOX_D1_DATABASE_ID`. Conflicts with a saved target fail before deployment. Provide access to the intended Worker, secrets, D1, and any configured routes or domains.
- To supply existing values on a new installation, inject both `CHAOX_SYNC_TOKEN` and `CHAOX_MCP_TOKEN` through a private environment. Explicit values **replace** remote values. Omit them for routine upgrades. Supplied keys are only saved locally if you specify `--output`. Never put keys on the command line.
- For multiple domains or wildcard routes, pass `--url https://agent.example.com`. Use only a trusted HTTPS origin you control. Verification rejects redirects.
- `--overwrite-config` rewrites the current normalized JSON target. It cannot override an account or UUID mismatch. `--output path` writes a private client file on a key change and refuses to overwrite an existing file. Use a secure location outside the repository or a Git-ignored `.local` filename.

## Project commands

| Command | Effect |
|---|---|
| `npm run typecheck` / `npm test` | Check both configurations and run the Worker, setup, release and import tests offline. |
| `npm run dev` | Run `cf dev` with local resources. Use local-only credentials in `.dev.vars`. |
| `npm run build` | Create the Cloudflare Build Output in `.cloudflare/`. |
| `npm run db:migrate:local` | Apply the shared SQL files to the local D1 simulation for the configured UUID. |
| `npm run db:migrate:remote` | Verify the account and D1 target, apply and check remote migrations. |
| `npm run release` | Check, upload, and verify an existing deployment. Use `-- --check` for read-only live checks or `-- --dry-run` for an offline build. |
| `npm run deploy` | Verify the target, build and deploy code. Run migrations first when updating the schema. `deploy:local-config` remains an alias. |
| `npm run deploy -- --dry-run` | Build and validate the upload locally. No traffic or cloud resources change. |

Setup, credential splitting, import, migration and deployment scripts all accept `--json`. Use `npm run --silent deploy -- --dry-run --json` for an automated build and upload check. The database commands report `arguments-checked` on a dry run because the CLI does not execute SQL in that mode.

The [Cloudflare configuration](cloudflare.config.ts) defines the Worker and its bindings. This plain TypeScript Worker uses [Wrangler as the build tool selected by cf](https://developers.cloudflare.com/cf/projects/). The small [bundler configuration](wrangler.config.ts) disables redundant generated types. Operations all use `cf`.

`npm run dev` and `npm run db:migrate:local` share local D1 state. If only `.wrangler/state/v3/d1` exists, both reuse it via `--persist-to .wrangler/state`. New projects and projects with both D1 directories use `.cloudflare/state`. No local files are copied, merged or deleted. When invoking `cf` directly, specify the same directory if you use legacy state.

## Optional custom domain

Default `*.workers.dev` hostnames can be throttled on mobile cellular networks in mainland China. If you own a domain whose DNS is managed on Cloudflare:

1. Open **Cloudflare Dashboard -> Workers & Pages -> `chaox-agent-worker` -> Settings -> Domains & Routes**.
2. Click **Add -> Custom Domain** and enter e.g. `agent.yourdomain.com`.
3. Add the hostname to the `domains` array in `cloudflare.local.json` to keep the binding on future deployments. Once the certificate is ready, use `https://agent.yourdomain.com` in SX, BX, CSTEIX, and your AI clients.

---

## Connect SX, BX & CSTEIX on iPhone

1. Open **SX -> Settings -> AI Assistant** (similarly **BX** and **CSTEIX**).
2. Enter your **Server URL** (e.g. `https://chaox-agent-worker.<subdomain>.workers.dev` or custom domain — **without** `/mcp`, though trailing `/mcp` is also stripped automatically) and your **`CHAOX_SYNC_TOKEN`**, or paste the **App Client Config** snippet containing both `Sync Token` and `MCP Token` (saving both enables one-tap AI MCP client config export directly inside the iOS apps, while iOS sync requests continue using only `CHAOX_SYNC_TOKEN`).
3. Configure granular permissions (`Read` / `Add` / `Edit` / `Delete` + domain scopes) and tap **Connect & Sync**.

Your token is stored in the iOS Keychain (`AfterFirstUnlockThisDeviceOnly`) and never written to UserDefaults.

---

## Connect Any Mobile or Desktop AI Client

Point any Streamable HTTP MCP client at:
- **URL**: `https://<your-worker-url>/mcp`
- **Authorization Header**: `Authorization: Bearer <your-CHAOX_MCP_TOKEN>`

Example config snippet (for MCP clients supporting remote HTTP JSON config):

```json
{
  "mcpServers": {
    "chaox-agent": {
      "url": "https://<your-worker-url>/mcp",
      "headers": {
        "Authorization": "Bearer <your-CHAOX_MCP_TOKEN>"
      }
    }
  }
}
```

### Built-in Tools, Skills & Preferences

Once connected, any MCP-capable client automatically discovers:
- **MCP tools** across **SX** (projects, expenses, refunds, incomes, reversals, tags, slogans, opt-in credential metadata/links), **BX** (daily summary, read-only Apple Health sleep & workout frames, workout exercises/sets, food, skin/medication, toilet), **CSTEIX** (read-only dwell/meditation/marks, opt-in places, immediate CRUD + Trash restore + **Stage Couplets (`0005`)** for private Wuxu articles), and cross-app `chaox_get_status` / `chaox_get_briefing` / `chaox_list_pending` / `chaox_cancel_pending` / `chaox_get_preferences` / `chaox_update_preferences`.
- **`instructions` + Resource `chaox://guide/skill`**: Explains field semantics (`YYYY-MM-DD-HH` local clock hour, FIFO patches, tag inheritance) and privacy boundaries.
- **Resource `chaox://guide/wuxu-couplets`**: Selectivity rules, PivotText symmetry math, CSTEIX terminology (`我求` -> `IX`), and worked examples for Wuxu Stage Couplets (`0005`, `couplets_json`).
- **Resource Template `chaox://wuxu/{slug}`**: Reads any private CSTEIX Wuxu article (including optional Stage Couplets) as Markdown by lowercase kebab-case slug.
- **Prompts**: `log_meal_photo`, `daily_review`, `weekly_review`, `log_workout_session`, and `write_wuxu`.
- **Resource `chaox://guide/preferences`**: Personal Markdown rules stored in your database (`GET` / `PUT /preferences`).
- **Automatic Chunked Datasets (`0006`)**: Large synced dataset domains exceeding `1 MB` (1,000,000 UTF-8 bytes) are automatically split across rows in `app_dataset_chunks` so snapshots stay well under D1's `2 MB` single-row limit and reassemble transparently on reads.

---

## Optional Security & Deployment Variables

Place non-secret variables in the `vars` object in `cloudflare.local.json`. Use `npx cf workers secrets update NAME --worker WORKER --type secret_text` to set a secret through the hidden prompt or standard input. Substitute the actual secret name and Worker name.

| Variable | Scope | Description |
|---|---|---|
| `CHAOX_MCP_READONLY_TOKEN` | Worker secret | Optional read-only AI Bearer token (forces server-side `readonly` on `/mcp` and returns `403` on `/sync/*` and `PUT /preferences`). |
| `CHAOX_ALLOWED_ORIGINS` | Worker var | Comma-separated browser `Origin` allowlist (defaults to `*`; returns `403` on mismatch while non-browser clients without `Origin` stay allowed). |
| `CHAOX_ALLOW_MCP_PREFERENCES_WRITE` | Worker var | Defaults to `true`. Set to `false` to block `chaox_update_preferences` over MCP while still permitting `PUT /preferences` via `CHAOX_SYNC_TOKEN`. |
| `CLOUDFLARE_ACCOUNT_ID` | Local CLI env | For multi-account Cloudflare users: pass `CLOUDFLARE_ACCOUNT_ID=<id> npm run setup` (or export before running cf commands). |

---

## Split or rotate credentials

To upgrade a legacy Worker, keep its existing `CHAOX_AUTH_TOKEN` active while moving clients to separate keys. This command changes secrets only. It can infer a single custom domain from the configuration.

```bash
npm run split-tokens -- --url https://agent.example.com
```

If both keys already exist, the command leaves them alone. After **all** clients have switched, the owner can explicitly remove the legacy key with `npx cf workers secrets delete CHAOX_AUTH_TOKEN --worker WORKER`. Replace `WORKER` with the verified Worker name. Setup never deletes that key.

- For an intentional rotation, use `npm run split-tokens -- --url https://agent.example.com --rotate-tokens --output rotation.local`. A rotation requires updating clients. The same flags work with `setup`, which also applies migrations and deploys code.
- The sync key is for the iOS apps. The MCP key is for AI clients. Generating credentials writes a private recovery file **before** the first Worker secret update. If the second update fails, retry with both saved values supplied privately or deliberately rotate the pair. A partial pair blocks ordinary setup.
- Legacy installations can use `--legacy-token` or supply only `CHAOX_AUTH_TOKEN` for a shared key. This key grants both kinds of access. Prefer split keys for new installations.

## Troubleshooting

- On HTTP 401, check that the client and Worker have the same credentials. A newly updated Worker can take a few seconds to propagate.
- HTTP 403 on a cross-scope request is expected. Use the sync key on `/sync/*` and the MCP key on `/mcp`.
- If an app has no synced data yet, tap **Connect & Sync** in that app on iPhone.
- If D1 verification fails, compare the selected account, database name and UUID before retrying. Do not create a replacement database to work around a mismatch.
- To leave Cloudflare, follow the [self-hosted migration instructions](../server/README.md).
