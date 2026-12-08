# Edge Ops Dashboard

[![CI](https://github.com/alexandrumarcus98/malex-dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/alexandrumarcus98/malex-dashboard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Serverless operations & monitoring console running on **Cloudflare Workers + Static Assets + D1 + Cron Triggers**, gated by **Cloudflare Zero Trust Access** (`$0/month`, zero steady-state host RAM overhead).

## Architecture

```mermaid
flowchart LR
  User["Operator Browser"] -->|"Access User JWT"| Worker["Cloudflare Worker + Assets"]
  Host["Host Watchdog / Azure Probe"] -->|"Access Service Token + Bearer"| Worker
  Cron["Cron Trigger (*/5m)"] --> Worker
  Worker --> D1["Cloudflare D1 (SQLite)"]
  Worker -->|"Probes & Read-only Sync"| Ext["Target URLs / Healthchecks.io / CF GraphQL"]
```

- **Frontend (`public/`):** Single-page operations UI served via Worker Assets.
- **Worker (`src/`):**
  - `scheduled()` (`*/5 * * * *`): probes endpoints configured via `PROBE_TARGETS_JSON`, syncs Healthchecks.io (read-only API), optionally refreshes Cloudflare GraphQL Analytics (every 15m when `CF_ZONE_ID` and `CF_ANALYTICS_TOKEN` are set), detects stale node heartbeats (`>35m`), and prunes rows older than 30d.
  - `POST /api/ingest/vps` & `POST /api/ingest/node`: authenticated by Cloudflare Access Service Token (`CF-Access-Client-Id`/`Secret`) + `Bearer` token (`timingSafeEqual`). Receives JSON snapshots from host watchdogs or remote probes (`azure-probe/`).
  - `GET /api/overview`, `GET /api/history`, `GET /api/db/tables`, `GET /api/incidents`, `POST /api/cron/run`: authenticated by Cloudflare Access user JWT (`cf-access-jwt-assertion`).

## Setup

1. Copy `wrangler.example.jsonc` to `wrangler.jsonc` (gitignored) and fill in your domain, D1 `database_id`, and `CF_ACCESS_TEAM_DOMAIN`.
2. Set secrets via `wrangler secret put`: `CF_ACCESS_AUD`, `CF_INGEST_ACCESS_AUD`, `INGEST_BEARER_TOKEN`, and optionally `HEALTHCHECKS_API_KEY`, `CF_ANALYTICS_TOKEN`.
3. Optionally configure `ALLOWED_EMAILS` (comma-separated allowlist for user JWT emails, case-insensitive), `SERVICE_TOKEN_EXPIRIES_JSON` (e.g. `{"vps":"2027-03-01"}` — opens a `warn` incident 14 days before expiry), `DASHBOARD_NAME`, `PRIMARY_NODE_ID`, `PROBE_TARGETS_JSON`, `DASHBOARD_LINKS_JSON`, `HEARTBEAT_NODES_JSON`, `AUX_CONTAINERS_LABEL`, and `BACKUP_LABELS_JSON` in `wrangler.jsonc` `vars`.

## Commands

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm db:migrate:local   # apply D1 migrations locally
pnpm dev                # run local Wrangler dev server
pnpm db:migrate:remote  # apply D1 migrations to remote D1
pnpm deploy
```

### Local development

Add these values to `.dev.vars` (gitignored and read by `wrangler dev`):

- `LOCAL_DEV_BYPASS=true` — skips the Cloudflare Access check for dashboard requests on `localhost` / `127.0.0.1` only.
- `INGEST_BEARER_TOKEN=<local-test-token>` — enables local `/api/ingest/*` requests.

Keep `LOCAL_DEV_BYPASS` unset in production configuration.
