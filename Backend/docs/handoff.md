# Hand-off

Newest first. Each prompt adds a section.

## 00. Foundation

**Built.** Platform services, database, permissions, the deal state machine, contracts, fakes for every provider, HTTP conventions, events, streams, queues, uploads and the test kit. There is no feature behaviour: the API answers five endpoints.

**Endpoints.** `GET /v1/health`, `/v1/config`, `/v1/openapi.json`, `/v1/stream`, `/v1/deals/{id}/stream`.

**Ports bound.** None. Every port is on its default, so production refuses to start. The defaults are in `src/contracts/defaults.ts`. Sessions are a port too: until 01 binds it, no token is accepted.

**Events emitted.** `deal.state_changed` from `transitionDeal`; `upload.received` and `media.ready` from uploads.

**Config keys added** to the ones the prompt lists: `app.min_version`, `app.legal_versions`, `app.flags`. The policy placeholders for legal versions (`2026-01`) need real values before launch.

The settlement module emits `release.approved` itself, once the money side is recorded.

**New gaps.** G-40 to G-52 in `spec-gaps.md`. Read G-46 and G-49 before writing payments.

**Launch gates.** `ctx.assertLaunchGates()` returns Q1a, Q14 and Q22 until each is confirmed in config.

### Adding a module

1. Create `src/modules/<name>/index.ts` exporting a `KribbModule` and add it to `src/modules/index.ts`. `register(ctx)` binds ports, event consumers and jobs; `routes(app, ctx)` adds endpoints; `adapters()` supplies real providers.
2. Every route declares `config.access`. A POST also declares `idempotent`. A route that breaks the conventions stops the app from starting, with a message saying which rule.
3. Call `ctx.authorize()` before reading protected fields, and answer through a view from `policies/serializer.ts`.
4. Change a deal's status only through `ctx.transitionDeal()`, with the row's own facts written in the same transaction.
5. Use `kobo()`, `bps()` and the helpers in `platform/money`. Lint rejects raw arithmetic on money.
6. In tests, call `useHarness({ modules, http: true })`, control facts through `h.world` and time through `h.clock`, and run `contractTests()` on every endpoint. Start titles with the spec IDs, and add new IDs to `docs/spec-ids.json`.
7. Run `pnpm openapi:generate` after changing a route. A test fails if you forget.

### Not tested here

- S3, KMS and Sentry against the real services. Their code is exercised only up to the call. ClamAV is tested against a stand-in socket.
- The 14.1 latency targets. There is no feature endpoint to measure yet.

### Outside this scope

- `ops/alerts.yml` holds alert rules, but nothing loads them until the deployment prompt sets up monitoring.
- Spec IDs named in the prompt that depend on a later module are listed under `later` in `spec-ids.json`, each with the reason.
