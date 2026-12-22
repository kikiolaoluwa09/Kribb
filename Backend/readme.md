# Kribb backend

The API and worker for Kribb, a Lagos rental marketplace. TypeScript on Node 22, Fastify, PostgreSQL 16 with PostGIS, Redis 7.

This folder is its own pnpm package. It doesn't share a workspace with `Mobile/`.

## Set up

You need Node 22, pnpm 10 and Docker.

```bash
pnpm install
docker run -d --name kribb-pg -e POSTGRES_USER=owner -e POSTGRES_PASSWORD=owner -e POSTGRES_DB=kribb -p 5432:5432 postgis/postgis:16-3.4
docker run -d --name kribb-redis -p 6379:6379 redis:7-alpine
cp .env.example .env
```

Fill in `.env`. For local work these are enough, and anything left empty uses its default:

| Variable | Value |
|---|---|
| `MIGRATION_DATABASE_URL` | `postgres://owner:owner@localhost:5432/kribb` |
| `DATABASE_URL` | `postgres://api:api@localhost:5432/kribb` |
| `REDIS_URL` | `redis://localhost:6379` |
| `LOCAL_MASTER_KEY`, `LOOKUP_HMAC_KEY` | a separate `openssl rand -base64 32` for each |

Create the tables, the app's limited login, and demo data:

```bash
pnpm db:migrate
docker exec kribb-pg psql -U owner -d kribb -c "CREATE ROLE api LOGIN PASSWORD 'api' IN ROLE kribb_app"
pnpm db:seed --demo
```

## Run

```bash
pnpm dev          # API on http://localhost:3000/v1/health
pnpm dev:worker   # jobs and events; needed for live streams and uploads
```

Both serve Prometheus metrics on `METRICS_PORT` (9464), so give the worker another port when they share a machine: `METRICS_PORT=9465 pnpm dev:worker`.

Payments, SMS, identity checks and the other providers are in-memory fakes. Production refuses to start while any of them, or any module port, is a stand-in.

## Check

| Command | Does |
|---|---|
| `pnpm lint`, `pnpm typecheck` | Includes the money arithmetic and module boundary rules |
| `pnpm test` | Starts its own Postgres and Redis in Docker |
| `pnpm test:coverage` | Fails under 80% lines for money, deals and policies, or 60% overall |
| `pnpm spec:coverage` | Lists which spec IDs have tests |
| `pnpm openapi:generate` | Updates `openapi.json` and `api-client/` after a route changes |
| `pnpm db:generate` | Writes a migration after `src/platform/db/schema.ts` changes |

## Find your way

- `src/contracts`: the interfaces modules use to reach each other, and every event
- `src/platform`: database, money, time, config, HTTP, queues, streams, uploads
- `src/policies`: who may do what, and who sees which fields
- `src/domain/deal`: the deal state machine
- `src/adapters`: one folder per provider
- `src/open-policies`: product questions without an answer yet
- `docs/hard-constraints.md`: rules every change must keep
- `docs/spec-gaps.md`: where the spec is unclear, and what was chosen
- `docs/handoff.md`: what exists, and how to add a module
