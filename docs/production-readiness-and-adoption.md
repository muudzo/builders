# Vaka — Production Readiness & Government Adoption Plan

> **Question this document answers:** _"What is stopping us from deploying and getting the
> government to adopt this?"_
>
> Grounded in the actual repo state as of 2026-07-05 (commit `79d4659`). Every claim below names
> the file, line, or config it comes from. Priorities: **P0** = blocks the first real transaction ·
> **P1** = pre-pilot · **P2** = scale. Each item: WHAT · WHY · EFFORT · OWNER · ACCEPTANCE CRITERIA.
> Owners: **ENG** (code, doable now) · **OPS** (infra/human) · **LEGAL** · **BD** (business/government).

---

## 1. Top-10 P0 blockers to the first real transaction

Ranked. #1–#2 are live money-safety issues **today**; do them before anything else.

| # | Blocker | Type | Where |
|---|---------|------|-------|
| 1 | **Rotate the exposed Paynow integration key.** Integration ID `23657` + key `7e068326-…` sit in `apps/api/.env` (lines 9–10) **and were pasted into a chat session**. The file is not git-tracked (verified: only `.env.example` is), but the key must be treated as burned. | OPS (5 min) + ENG | Paynow merchant dashboard → regenerate key; update local `.env`; store the new key **only** in GitHub Environment secrets (per `DEVOPS.md` §Secrets) and the production host's env. **AC:** old key rejected by Paynow; new key never appears in git history, CI logs, or chat. |
| 2 | **Live-mode silent fallback to simulation = stages unlock without money.** `PaynowService.initiate()` returns `simulateInitiate()` when a **live** Paynow call fails or throws (`apps/api/src/payments/paynow.service.ts:99–104, 116–122`). The resulting payment is created `simulated: true`, which triggers `scheduleSimulatedAutoPay()` → `markPaid()` after 5 s (`payments.service.ts:16, 76–78, 220–233`) → `stageGate.markPaidAwaitingInspection()`. A transient Paynow outage in production would mark statutory fees as PAID with **zero money moving**. This single bug would end a council pilot. | ENG (S: <½ day) | In live mode, a failed initiate must throw `502 BadGateway` ("payment provider unavailable, try again") — never simulate. Gate simulation behind an explicit `PAYNOW_MODE=simulation` env flag validated in `config/env.validation.ts`, and refuse to boot in `NODE_ENV=production` with simulation enabled unless `ALLOW_SIM_PAYMENTS=true` is deliberately set. **AC:** unit test — live client + failed `send()` ⇒ throws, no Payment row created with `simulated: true`. |
| 3 | **No public HTTPS result URL and no reconciliation cron — settlement depends on an open browser tab.** `PAYNOW_RESULT_URL=http://localhost:3001/...` (`apps/api/.env:11`); Paynow cannot call it. The only live settlement path is `PaymentsService.getStatus()` polling on client GET (`payments.service.ts:112–122`). If the applicant pays on their phone and closes the tab, the payment stays `PENDING` forever and the stage stays locked — with the citizen's money gone. | ENG (M: 1–2 days) + OPS (domain) | Add `@nestjs/schedule` cron sweeping `PENDING` non-simulated payments every 2 min (backoff, expire → `CANCELLED` after 24 h); deploy behind a public HTTPS domain and set `PAYNOW_RESULT_URL=https://api.<domain>/api/payments/paynow/callback`. **AC:** kill the browser after paying in Paynow sandbox → payment flips to PAID within 2 min, stage unlocks, audit row written. |
| 4 | **Amount is never verified at settlement.** `markPaid()` (`payments.service.ts:236–282`) and `pollStatus()` (`paynow.service.ts:126–144`) trust Paynow's `paid()` flag without comparing the settled amount against `payment.amountCents`. A partial payment settles a full statutory fee. | ENG (S) | Read the amount from `client.pollTransaction()` response and require `amount >= amountCents/100` (same currency) before `markPaid`; else flag `UNDERPAID` + audit. **AC:** unit test with mocked poll returning a lower amount ⇒ payment not marked PAID. |
| 5 | **Production database is SQLite.** `schema.prisma` provider is `sqlite` (line 11); both committed migrations are SQLite dialect (`apps/api/prisma/migrations/migration_lock.toml`); `docker-compose.yml` runs the "production-shaped" stack on `DATABASE_URL: file:/data/vaka.db` with `NODE_ENV=production`. Single-writer SQLite cannot survive concurrent payment callbacks + cron + users, and has no PITR story for a system of financial record. | ENG (M: 1–2 days) + OPS (host) | See §2.1. **AC:** staging runs on Postgres 16 with `prisma migrate deploy`, base backup + WAL archiving verified by an actual restore. |
| 6 | **No real deploy target, no TLS, no HSTS.** `deploy.yml` staging/production steps are `echo` stubs; `docker/nginx.conf` listens on plain :8080 with no TLS/HSTS/CSP. There is nowhere to point a Paynow result URL at. | OPS (M–L: 2–4 days incl. host procurement) + ENG | Provision one ZW-resident VM (data sovereignty — `CLAUDE.md` §5), Caddy or nginx+certbot edge with TLS + HSTS, wire `deploy.yml` to `docker compose pull && up -d` over SSH. **AC:** `https://api.<domain>/api/health` green with A grade on SSL Labs; deploy pipeline promotes a tagged image end-to-end. |
| 7 | **Demo credentials and auto-seed in the production path.** `docker-compose.yml` sets `SEED: "true"`; the seed creates `clerk@bcc.gov.zw`, `ps@mlgpw.gov.zw`, inspectors — all with password `password123` (`apps/api/prisma/seed.ts:5,13`). Deploying today ships government-role accounts with a public password. | ENG (S) | `SEED` must default false; entrypoint (`docker/api-entrypoint.sh`) refuses `SEED=true` when `NODE_ENV=production`; privileged accounts provisioned by an admin command with forced strong passwords. **AC:** prod container boots with zero seeded users. |
| 8 | **Refresh tokens are irrevocable for 7 days.** `AuthService.refresh()` (`auth.service.ts:89–104`) verifies the JWT and reissues — no server-side record, no rotation-reuse detection, no revocation; `logout` only clears the cookie (`auth.controller.ts:66–71`). A stolen `vaka_refresh` cookie is valid for its full 7-day TTL no matter what. No password reset, no lockout either (see §2.4). | ENG (M: 2 days) | `RefreshToken` Prisma model (hash, jti, expiresAt, revokedAt, replacedById); rotate + reuse-detection revokes the family; logout revokes server-side. **AC:** e2e test — reusing a rotated token 401s and kills the session family. |
| 9 | **Health endpoint lies and the app can't shut down cleanly.** `health.controller.ts` returns static `ok` without touching the DB; `main.ts` never calls `app.enableShutdownHooks()`, so `PrismaService.onModuleDestroy` (`prisma.service.ts:17–19`) never runs on SIGTERM; also no `trust proxy`, so behind nginx **every user shares one throttler bucket** (`ThrottlerModule` 120 req/min in `app.module.ts:26`) — the platform rate-limits itself at ~2 concurrent users. | ENG (S: ½ day) | `/api/health` runs `SELECT 1`; add readiness vs liveness; `enableShutdownHooks()`; `app.set('trust proxy', 1)`. **AC:** stopping Postgres flips health to 503; k6 with 10 virtual users no longer trips 429s. |
| 10 | **Fees are hardcoded placeholders and the merchant model is single-key.** `STAGE_DEFINITIONS` in `apps/api/src/common/domain.ts:74–109` carries invented amounts ($50/$40/$30/$60/$80) — the code comment itself says "placeholders pending the beachhead council's gazetted schedule". And `PaynowService` holds one global integration key, while the stated model (research.md §2) is *each council is its own Paynow merchant*. Collecting a wrong statutory fee, or into the wrong merchant, is a legal problem, not a bug. | BD/LEGAL (weeks — council-paced) + ENG (M) | Fee schedule moved to a `CouncilFeeSchedule` table sourced from the pilot council's gazetted schedule, signed off in the MOU annex; Paynow credentials configurable per council (single-council pilot: the council's own merchant keys). **AC:** the pilot council's engineer signs the fee annex; payments land in the council's Paynow merchant account. |

**Near-P0 (formally P1 but start now because it is slow):** POTRAZ data-controller licensing + DPO
appointment under the Cyber & Data Protection Act — processing citizens' PII in a pilot without it
is a legal exposure and the lead time is weeks-to-months (§4).

## 2. Backend production readiness

### 2.1 Database: SQLite → PostgreSQL, migrations, backups & PITR — **P0**

**WHAT.** Move staging/production to PostgreSQL 16 and make the migration + backup story real.

Current state: `apps/api/prisma/schema.prisma` datasource is `sqlite`; the two migrations
(`20260626202614_init`, `20260629193127_permit_owner`) are SQLite SQL and `migration_lock.toml`
pins `provider = "sqlite"` — **they cannot be replayed on Postgres**. `docker-compose.yml` has the
`postgres` service commented out. `docker/api-entrypoint.sh` already runs `prisma migrate deploy`,
which is the right deploy mechanism once the migrations are Postgres-dialect.

Concrete steps (there is no production data yet, so re-baselining is free — do it now, it gets
expensive the day real permits exist):

1. `apps/api/prisma/schema.prisma`: `provider = "postgresql"`. While editing, convert stringly
   enums to native Postgres `enum`s (the comment on line 3 says strings exist *only* because
   SQLite lacks enums) and add missing FKs' indexes (`@@index([permitId])` on Stage/Payment/
   Inspection, `@@index([status])` on Payment for the reconciliation cron).
2. Delete `apps/api/prisma/migrations/*` and re-baseline:
   `DATABASE_URL=postgresql://vaka:vaka@localhost:5432/vaka npx prisma migrate dev --name init_pg`.
3. Un-comment the `postgres:16-alpine` service in `docker-compose.yml`, point the api service at
   it, drop the `vaka-data` SQLite volume from the prod profile. Local dev either runs the same
   compose Postgres (recommended — kills the dev/prod dialect split) or keeps SQLite behind a
   separate `schema.sqlite.prisma` if zero-infra demos still matter.
4. Backups/PITR on the ZW host: `wal-g` (or `pgbackrest`) — nightly base backup + continuous WAL
   archiving to an S3-compatible bucket on ZW infra (or an encrypted second host). Config lives
   next to `docker-compose.yml` as a `backup` sidecar. Retention: 30 days PITR + 12 monthly
   snapshots (financial record).
5. Snapshot before every production migration (already stated in `DEVOPS.md` §Rollback — make it a
   step in `deploy.yml`, not prose).

**WHY.** Payments callback + reconciliation cron + interactive users are concurrent writers;
SQLite serializes them and corrupts the ops story (no online backup, no PITR). A system of
financial record for a council must be restorable to a point in time.
**EFFORT:** ENG M (1–2 days) + OPS S (bucket/host). **OWNER:** ENG/OPS.
**ACCEPTANCE:** staging on Postgres via `prisma migrate deploy`; a rehearsed restore-to-timestamp
executed and documented; CI runs API tests against Postgres (service container in `ci.yml`).

### 2.2 Secrets management & Paynow key rotation — **P0**

**WHAT.**
- **Rotate the Paynow key now** (Top-10 #1). Also rotate anything else that ever transited chat.
- Real secrets only in: GitHub Environment secrets (`staging`/`production` — already designed in
  `DEVOPS.md` §Required GitHub config) and the host's env file with `0600` perms; never in
  `apps/api/.env` beyond local dev values.
- Add `PAYNOW_INTEGRATION_ID/KEY`, `PAYNOW_RESULT_URL`, `SENTRY_DSN` to the required/validated set
  in `apps/api/src/config/env.validation.ts` when `NODE_ENV=production` — it currently validates
  only DB URL + JWT secrets (lines 5–9). Fail fast if Paynow live vars are half-set (ID without
  key, or a localhost result URL in production).
- `docker-compose.yml` currently defaults `JWT_ACCESS_SECRET: change-me-access` — the env
  validation will refuse those in production (good), but make the failure obvious: remove the
  `change-me` fallbacks so compose fails loudly on missing env instead of booting to a validation
  stack trace.
- Keep `gitleaks` (already in `.github/workflows/security.yml`) and add it as a pre-commit hook so
  a key never reaches a PR in the first place.

**WHY.** The single most damaging artifact this repo could leak is a council's live payment key.
**EFFORT:** S (½ day) after the 5-minute rotation. **OWNER:** ENG + OPS.
**ACCEPTANCE:** old key dead; `validateEnv` unit tests cover the new production rules; gitleaks
pre-commit blocks a planted test key.

### 2.3 Paynow: merchant onboarding, result-URL callback, reconciliation cron, amount verification — **P0**

**WHAT.**
1. **Merchant onboarding (external, slow).** The production model (research.md §2: "each council
   is its own Paynow merchant → keeps us out of money-transmission licensing") means the *pilot
   council* must open/confirm its Paynow merchant account and issue integration credentials for
   Vaka. Councils in Harare/Bulawayo already accept Paynow for bills (research.md §3), which
   shortens this — but it is BD work on council time: expect 2–6 weeks including the finance
   department. Until then, develop against Paynow's sandbox/test keys, never the exposed live key.
2. **Public HTTPS result URL.** Set `PAYNOW_RESULT_URL=https://api.<domain>/api/payments/paynow/callback`
   once §2.5's edge exists. The callback handler is already safe-by-design — it ignores the POSTed
   status and re-polls the stored `pollUrl` (`payments.service.ts:173–183`, explicitly defending
   against blind SSRF). Keep that. Add per-route throttling on the public callback (it is exempt
   from auth but currently shares only the global 120/min bucket).
3. **Reconciliation cron.** New `payments.reconciliation.service.ts` using `@nestjs/schedule`
   (add dependency): every 2 minutes, `findMany({ status: 'PENDING', simulated: false })`, poll
   each `pollUrl`, settle via the existing `markPaid`/`markFailed`; exponential backoff per
   payment; after 24 h mark `CANCELLED` + audit. This also becomes the daily **fee reconciliation
   report** the council finance office will ask for (they reconcile Paynow settlement statements
   against `Payment` rows — expose it on the existing `/dashboard/reconciliation`).
4. **Amount + currency verification** before `markPaid` (Top-10 #4).
5. **Remove `/confirm` from production surface entirely.** It is correctly blocked for live
   payments (`payments.service.ts:141–147`), but a sim-only endpoint reachable in production is
   pure attack surface — 404 the route when simulation is disabled.

**WHY.** Settlement must be autonomous, verified, and reconcilable — that *is* the product pitch
(leakage-proof fees). **EFFORT:** ENG M (2–3 days) for 2–5; BD weeks for 1. **OWNER:** ENG + BD.
**ACCEPTANCE:** sandbox end-to-end: initiate EcoCash → approve on phone → cron settles with amount
check → stage unlocks → row appears in reconciliation view; `/confirm` 404s in live mode.

### 2.4 Auth hardening — **P0/P1**

Current state: argon2id + short-lived access JWT + httpOnly `SameSite=Lax` refresh cookie scoped
to `/api/auth` (`auth.controller.ts:78–87`) is a solid base. Missing lifecycle:

| Gap | Fix | Prio |
|---|---|---|
| No refresh rotation/revocation (Top-10 #8) | `RefreshToken` model: `id, userId, tokenHash (sha256), jti, expiresAt, revokedAt, replacedById`. `refresh()` verifies JWT **and** DB row, rotates, revokes old; reuse of a revoked token revokes the whole family. `logout` revokes. | P0 |
| No account lockout | `failedLoginAttempts`, `lockedUntil` on `User`; lock 15 min after 10 failures (per-account, on top of the existing per-IP `AUTH_THROTTLE` 8/min in `auth.controller.ts:7`). | P1 |
| No password reset | Token table + email. Requires an email provider (see below). Rate-limit; tokens single-use, 30-min TTL, argon2/sha256-hashed at rest. | P1 |
| No email verification | Same email plumbing; unverified APPLICANTs may browse but not initiate payment. | P1 |
| Privileged account provisioning | Self-serve `register` correctly forces `APPLICANT` (`auth.service.ts:54`). Add an admin CLI/endpoint (MINISTRY-only) to create COUNCIL/INSPECTOR users with forced password change on first login — today they exist only via seed. | P1 |
| Email provider | ZW-realistic: SMTP relay (e.g. council's own mail or ZOHO/SES) behind a `MailService` interface with a log-only dev mode, mirroring the PaynowService seam. | P1 |

**EFFORT:** P0 slice M (2 days); the rest L (3–5 days). **OWNER:** ENG.
**ACCEPTANCE:** e2e specs for rotation-reuse, lockout, reset flow; no privileged user creatable
without MINISTRY auth.

### 2.5 TLS / HSTS / reverse proxy / trust proxy — **P0**

**WHAT.**
- Put a TLS-terminating edge in front of the compose stack on the ZW host. Simplest robust option:
  **Caddy** (auto-Let's Encrypt, HSTS one-liner) proxying `web:8080` and `api:3001`; alternative
  nginx + certbot. Add it as a `caddy` service in `docker-compose.yml` so the stack stays
  one-command.
- Headers at the edge: `Strict-Transport-Security: max-age=31536000; includeSubDomains`, plus the
  CSP from §3.7 (the inner `docker/nginx.conf` already sets nosniff/frame/referrer/permissions
  headers, lines 8–12 — keep those, add HSTS+CSP at the outer edge only).
- `apps/api/src/main.ts`: `const express = app.getHttpAdapter().getInstance(); express.set('trust proxy', 1);`
  so `req.ip` is the real client behind nginx/Caddy — without this the ThrottlerGuard buckets all
  users together (Top-10 #9) and audit/who-did-what logs record the proxy IP.
- Cookie check: `secure: NODE_ENV === 'production'` (`auth.controller.ts:82`) becomes correct only
  once HTTPS exists — another reason this is P0.

**EFFORT:** M (1 day once the VM + domain exist). **OWNER:** OPS + ENG.
**ACCEPTANCE:** SSL Labs A; `curl -I` shows HSTS; throttler distinguishes two client IPs in staging.
### 2.6 Edge rate limiting, WAF, DDoS — **P1**

**WHAT.** The in-app `@nestjs/throttler` (120/min global, 8/min auth) is memory-backed and
app-local — fine for one node, invisible to volumetric attacks. Two options, choose by data-
residency posture:

- **Option A (pragmatic):** Cloudflare proxied DNS (free tier) → WAF managed rules, bot fight,
  rate limiting on `/api/auth/*` and `/api/payments/paynow/callback`. **Caveat for LEGAL:** citizen
  PII then transits Cloudflare's global edge — must be disclosed in the POTRAZ filing / council
  data-sharing clause, or use…
- **Option B (sovereign):** keep everything in-country — nginx `limit_req` zones at the Caddy/nginx
  edge (e.g. `10r/s` general, `2r/s` auth), `fail2ban`/CrowdSec on the host, and accept weaker
  volumetric-DDoS cover. For a single-council pilot with low public profile this is acceptable.

Also: swap the throttler storage for Redis (`@nest-lab/throttler-storage-redis`) **only when** a
second API replica exists — not before (YAGNI).

**WHY.** Auth and the public payment callback are the two internet-facing abuse magnets.
**EFFORT:** S–M (½–1 day). **OWNER:** OPS. **ACCEPTANCE:** `ab`/`k6` burst against `/api/auth/login`
from one IP is clamped at the edge before reaching Nest logs.

### 2.7 Observability: logs, errors, metrics, uptime, audit-log tamper evidence — **P0 floor, P1 full**

Current state: Nest's default pretty logger, zero error tracking, zero metrics, audit rows in a
plain table (`AuditLog`, `schema.prisma:174–186`) written best-effort (`audit.service.ts` swallows
write failures by design).

**P0 floor (you cannot run other people's money blind):**
- **Structured JSON logs:** `nestjs-pino` replacing the default logger in `main.ts`; redact
  `req.headers.authorization`, `req.headers.cookie`, `payerPhone`. Ship to journald/file with
  logrotate on the host (no external log SaaS needed for pilot).
- **Error tracking:** `@sentry/nestjs` (api) + `@sentry/react` (web, §3.2). Self-hostable
  (GlitchTip is API-compatible and light) if residency review nixes SaaS.
- **Uptime:** external probe (UptimeRobot/Better Stack) on `https://api.<domain>/api/health` +
  alert to a phone that is actually answered.

**P1 full:**
- **Metrics:** `prom-client` via `@willsoto/nestjs-prometheus`; `/metrics` bound to localhost or
  basic-auth; node_exporter + postgres_exporter; Grafana on the same host. Key dashboards: payment
  initiate→settle latency, PENDING-payment age (the leakage canary), 5xx rate, DB connections.
- **Audit-log retention + tamper evidence:** the audit trail is a *pitch asset* (`CLAUDE.md` §5) —
  make it provable: add `prevHash`/`hash` columns (SHA-256 over `prevHash‖actorId‖action‖entity‖entityId‖metadata‖createdAt`)
  computed in `AuditService.record`, and in Postgres `REVOKE UPDATE, DELETE ON "AuditLog" FROM vaka_app`
  (separate migration role vs runtime role). Nightly job re-verifies the chain and exports a
  signed daily anchor to object storage. Retention: keep forever for pilot; ≥ 7 years for
  financial actions (align with §4 retention policy).
- **Audit gap to close:** `AuditService.record` failures only log — for `PAYMENT_*` actions,
  write the audit row **inside the same transaction** as the state change (the repo already does
  atomic gate transitions in `StageGateService`; extend the pattern) so money moves ⇔ audit row
  exists.

**EFFORT:** floor M (1–2 days); full L (3–5 days). **OWNER:** ENG.
**ACCEPTANCE:** a thrown test error appears in Sentry with release tag; `SELECT` shows hash chain
verifying end-to-end; killing the app mid-payment leaves audit+payment consistent.

### 2.8 Graceful shutdown, liveness/readiness probes — **P0 (small)**

**WHAT** (all in `apps/api/src`):
- `main.ts`: `app.enableShutdownHooks();` — today SIGTERM (every `docker compose up` restart and
  deploy) kills the process without draining requests or running `PrismaService.onModuleDestroy`.
- Health: replace the static `health.controller.ts` with `@nestjs/terminus`:
  `GET /api/health/live` (process up) and `GET /api/health/ready` (Prisma `SELECT 1`, and in live
  mode a cheap Paynow-config sanity flag). Keep `/api/health` as an alias of `ready` because
  `docker-compose.yml`'s healthcheck and `scripts/smoke.sh` already point at it.
- The docker-compose healthcheck then genuinely gates `web`'s `depends_on: condition: service_healthy`.

**WHY.** Deploys currently drop in-flight payment initiations on the floor; a dead DB looks
"healthy". **EFFORT:** S (½ day). **OWNER:** ENG.
**ACCEPTANCE:** `docker stop` drains cleanly (log line from Prisma disconnect); stopping Postgres
turns `ready` 503 within one probe interval.

### 2.9 Load & performance testing — **P1**

**WHAT.** k6 scripts in `scripts/load/` against **staging on Postgres** (pointless on SQLite):
1. `login.js` — auth burst (also validates lockout + edge limits).
2. `applicant-flow.js` — login → `GET /api/permits` → `GET /api/permits/:ref` → initiate (sim) →
   poll → book.
3. `callback-storm.js` — 100 concurrent POSTs to `/api/payments/paynow/callback` with mixed
   known/unknown references (idempotency check — the handler's `status !== 'PENDING'` early-return
   in `payments.service.ts:169–171` should hold under race; verify with a `SELECT ... FOR UPDATE`
   or optimistic status-guard `updateMany` if duplicates appear).

Targets for pilot scale (one council ≈ thousands of permits/year → tens of concurrent users):
p95 < 400 ms at 50 VU sustained, zero 5xx, zero double-settlements. That is deliberately modest —
this product's risk is correctness, not throughput.

**EFFORT:** M (1–2 days). **OWNER:** ENG. **ACCEPTANCE:** k6 run archived in CI artifacts; the
callback race test proves single settlement per payment.

### 2.10 PII encryption at rest — **P1**

**WHAT.** PII inventory from `schema.prisma`: `User.email/phone/name`, `Permit.ownerName/
ownerPhone/standNumber`, `Payment.payerPhone`, `Inspection.photoUrl` (site photos as data-URLs —
also *bulk* : they live inline in the DB, which is why the body limit is 2 MB in `main.ts:9`).

Layered plan:
1. **Disk:** LUKS full-disk encryption on the ZW host + encrypted backups (wal-g `libsodium`).
   Cheap, covers everything, do first.
2. **Field-level (the POTRAZ-visible control):** AES-256-GCM app-layer encryption for
   `ownerPhone`, `payerPhone`, `User.phone` via a Prisma client extension (`$extends` query
   hooks); key from env (`PII_KEY`, 32 bytes) with a `keyId` prefix for rotation. Accept that
   encrypted fields lose LIKE-search; none of these are searched today (verified: lookups are by
   id/ref/regNumber).
3. **Photos out of the DB (P2 unless pilot volume bites):** move `Inspection.photoUrl` to
   S3-compatible object storage (MinIO on the same host keeps residency), store the object key,
   serve via short-lived signed URLs; drops DB size an order of magnitude and shrinks the body
   limit back to ~100 kb.

**EFFORT:** 1 = S; 2 = M (1–2 days); 3 = M–L. **OWNER:** ENG/OPS.
**ACCEPTANCE:** `SELECT ownerPhone FROM "Permit"` shows ciphertext; restore of an encrypted backup
rehearsed; DPO can point at the control in the POTRAZ filing.

## 3. Frontend production readiness

### 3.1 Bundle budgets & code-splitting — **P1**

**WHAT.** `apps/web/src/App.tsx` statically imports every page for all three personas (applicant,
inspector, dashboard) — an applicant on a 2G connection in Cowdray Park downloads the council
dashboard too. Fix:
- `React.lazy()` + `<Suspense>` per feature area (`features/applicant`, `features/inspector`,
  `features/dashboard`, `features/public`) — four route-level chunks. React Router v7 supports
  route `lazy` loaders; either works.
- Add `rollup-plugin-visualizer` to `apps/web/vite.config.ts` behind `ANALYZE=1`; enforce budget
  in CI with a `scripts/check-bundle.sh` size gate.
- Budget (per the app-page rule the repo already follows): initial JS **< 300 kb gz**, per-persona
  chunk < 100 kb gz, CSS < 50 kb. Current deps (react 19, react-router 7, tanstack-query 5) leave
  ample headroom once split.

**EFFORT:** S–M (½–1 day). **OWNER:** ENG.
**ACCEPTANCE:** `vite build` emits ≥ 4 async chunks; CI fails if the entry chunk exceeds budget;
Lighthouse perf ≥ 85 on a throttled `Moto G4 / Slow 4G` profile for `/login` and `/permits`.

### 3.2 Error tracking — **P1**

`@sentry/react` wired in `apps/web/src/main.tsx`; hook the existing `ErrorBoundary.tsx` fallback
to `Sentry.captureException`; upload source maps in `deploy.yml` via `@sentry/vite-plugin` and
**strip public maps** from the served bundle. Tag releases with the git SHA already computed by
`docker/metadata-action` in `deploy.yml`. **EFFORT:** S. **OWNER:** ENG.
**ACCEPTANCE:** a forced render error in staging shows a symbolicated stack in Sentry.

### 3.3 Per-environment API config — **P1 (one real bug here)**

- **Bug:** `docker/web.Dockerfile:11–12` and `docker-compose.yml` pass `VITE_API_URL`, but the
  client reads `VITE_API_BASE_URL` (`apps/web/src/lib/api.ts:25`). It works today only because the
  fallback `'/api'` happens to match the nginx proxy. Rename the Docker arg to `VITE_API_BASE_URL`
  (keep same-origin `/api` as the default — same-origin is also what keeps the refresh cookie
  simple).
- Add `apps/web/.env.example` documenting `VITE_API_BASE_URL` and (if Sentry lands)
  `VITE_SENTRY_DSN` — remembering **every `VITE_*` var is public**.
- Environments: local (Vite proxy in `vite.config.ts`), staging & prod (nginx same-origin proxy).
  No code change needed beyond the rename.

**EFFORT:** S (30 min). **OWNER:** ENG. **ACCEPTANCE:** grep shows one canonical var name; a
staging build with a deliberate wrong value visibly fails (proving the var is actually consumed).

### 3.4 WCAG 2.2 accessibility — **P1 (hard government requirement)**

**WHAT.** A government-adopted citizen service will be held to WCAG 2.2 AA (and it's the right
bar for a form-heavy app used on cheap Androids in sunlight).
- **Automated floor:** `@axe-core/playwright` sweep over the seeded surfaces (`/login`,
  `/permits`, `/permits/:ref`, pay modal, `/inspect`, `/inspect/:stageId`, `/dashboard`,
  `/verify/:qrToken`) in a new `apps/web/e2e/` Playwright project; zero serious/critical
  violations gate CI.
- **Manual pass, prioritized by flow:** keyboard-only permit payment end-to-end; focus trap +
  return-focus in `components/ui/Modal.tsx`; visible focus states on `Button.tsx`/`Field.tsx`
  (design tokens exist in `styles/tokens.css` — verify contrast of the green `#0e5a43` theme on
  status pills against WCAG 1.4.3); `aria-live` for async status changes (payment PENDING→PAID
  polling in `PayStageModal.tsx` must announce); labels/error binding in `Field.tsx`
  (`aria-describedby` for validation errors); target size ≥ 24 px (WCAG 2.2 §2.5.8) on
  `StageTimeline` touch targets for the inspector's phone.
- **2.2-specific criteria to check:** 3.3.8 accessible authentication (no cognitive puzzle at
  login — fine today, keep it true when adding password reset), 2.4.11 focus-not-obscured with
  the sticky `AppShell` header.

**EFFORT:** M–L (2–4 days incl. fixes). **OWNER:** ENG.
**ACCEPTANCE:** axe CI job green; documented manual keyboard test script executed; contrast report
archived — this artifact goes straight into the government tender/PPP annex.

### 3.5 Offline / PWA for the inspector surface — **P1 for pilot usefulness, P2 for full sync**

**WHAT.** The pitch says "Inspector: mobile (offline-first)" (`CLAUDE.md` §2) — the code today is
fully online-only. On-site coverage in peri-urban Bulawayo will drop mid-sign-off. Staged plan:
1. **P1 — survive a dead zone:** `vite-plugin-pwa` (app-shell precache, installable icon on the
   inspector's phone); persist TanStack Query cache (`@tanstack/query-persist-client` →
   localStorage) so the morning's queue (`/api/inspections/queue`) is readable offline; hold
   sign-off form state in IndexedDB (photo data-URL + GPS already captured client-side) and
   auto-retry the `POST /api/inspections/sign-off` when `navigator.onLine` returns, with an
   explicit "pending upload" badge.
2. **P2 — true offline-first:** background sync, conflict rules (stage re-requested while
   offline), idempotency keys on sign-off (`stageId` is already `@unique` on `Inspection` —
   the server dedupes naturally; surface a friendly "already signed" instead of a 409).

**WHY.** An inspector whose sign-off vanishes with the signal will go back to the paper card in a
week — this is adoption-critical, not polish. **EFFORT:** P1 slice M–L (3 days); P2 XL.
**OWNER:** ENG. **ACCEPTANCE:** airplane-mode demo: open queue offline, complete a sign-off,
reconnect, watch it settle and the stage advance — this demo also belongs in the council pitch.

### 3.6 Loading / empty / error states & resilient API failure handling — **P1 (mostly present)**

Honest read: this is one of the stronger areas. `Spinner`, `EmptyState`, app-wide `ErrorBoundary`,
typed `ApiError` with single-flight refresh retry (`api.ts:68–116`), and `retry: 1` +
`staleTime` in `query-client.ts` all exist. Remaining gaps:
- **Global offline/degraded banner:** `useSyncExternalStore` on `online`/`offline` events in
  `AppShell.tsx`; TanStack `onError` global hook → toast for mutation failures (several mutations
  currently rely on local component state only).
- **Retry policy:** `retry: 1` is right for queries; ensure **mutations never auto-retry**
  (payment initiation is not idempotent client-side — a retried initiate creates a second
  `Payment` row; the server tolerates it but the payer sees two prompts). Add an
  idempotency-key header on `POST /payments/initiate` (server: unique on `(stageId, idemKey)`) —
  small change, real-money benefit.
- **Timeouts:** `fetch` has none — wrap `request()` with `AbortSignal.timeout(15_000)` so a hung
  proxy doesn't spin forever.

**EFFORT:** S–M (1 day). **OWNER:** ENG. **ACCEPTANCE:** Playwright test with route interception:
kill network mid-payment-poll → banner appears, poll resumes, no duplicate initiate.

### 3.7 Production CSP & third-party origins — **P1**

**WHAT.**
- **Fonts are the only third-party origin:** `apps/web/index.html:8–13` loads Fraunces + Plus
  Jakarta Sans from Google Fonts. Self-host them (`public/fonts/*.woff2`, `@font-face` with
  `font-display: swap` in `styles/tokens.css`): removes a POTRAZ-visible data flow to Google,
  makes the inspector PWA work offline, and lets CSP drop to `'self'`.
- **CSP header at the edge** (Caddy/nginx, §2.5), for the SPA (no inline scripts in the Vite
  build output, so no nonce machinery needed):
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
  — `img-src data: blob:` is required by the inspector photo capture and QR rendering;
  `style-src 'unsafe-inline'` only if measurement shows Vite injects inline styles, otherwise
  drop it. Note the Paynow card flow is a full **redirect** (`redirectUrl` in
  `paynow.service.ts:109`), not an iframe/XHR — so no Paynow origin is needed in `connect-src`.
- Serve the same CSP as a `<meta http-equiv>` fallback only if edge config drift is a worry;
  prefer the header.

**EFFORT:** S–M (½–1 day). **OWNER:** ENG. **ACCEPTANCE:** zero CSP console violations across all
persona flows in staging; `curl -I` shows the header; app fully usable with no network egress
except same-origin.

## 4. Compliance & data protection (Zimbabwe-specific)

This is the slow lane — **start all of it in parallel with engineering**, because none of it
compresses. `CLAUDE.md` §5 already lists "Cyber & Data Protection Act (POTRAZ) alignment" as an
open follow-up; here is the concrete plan.

| Item | WHAT / HOW | WHY | EFFORT (calendar) | OWNER | ACCEPTANCE |
|---|---|---|---|---|---|
| **Cyber & Data Protection Act [Chapter 12:07] compliance + POTRAZ licensing** | Register with POTRAZ (the designated Data Protection Authority) as a **data controller** (and processor, since councils may be joint controllers of permit data). File the processing inventory: identity data (User), property + owner data (Permit), payment metadata (Payment — note: no card/PAN data ever touches Vaka; Paynow holds that), geolocation + photos (Inspection). The 2024 Data Protection Regulations (SI 155/2024) set licence tiers and fees — budget for the tier covering a data controller with sensitive data. | Processing citizens' personal data without a licence is an offence; a council/Ministry buyer will ask for the licence number in due diligence — it is a *sales asset*. | **4–12 weeks**, POTRAZ-paced | LEGAL (+ ENG for the processing inventory) | Licence certificate on file; referenced in the MOU |
| **DPO appointment** | Appoint and register a Data Protection Officer with POTRAZ (the regulations require a POTRAZ-recognised/trained DPO). For a company this size: one founder takes the accredited DPO course, or retain a fractional DPO from a ZW law firm. | Statutory precondition for the licence; also the named breach-notification contact. | 2–6 weeks (course schedules) | LEGAL | DPO named in POTRAZ filing and in the app's privacy notice |
| **Data residency / self-host** | Production on Zimbabwe-based infrastructure (TelOne Cloud, Liquid/​Dandemutande data centres) as `DEVOPS.md` §Environments already commits. Document every cross-border flow: Sentry SaaS? GitHub (code only, no PII)? Cloudflare (if §2.6 Option A)? Google Fonts (removed by §3.7). Each flow either eliminated or covered by a transfer clause. | Government buyers treat residency as a hard requirement (`CLAUDE.md` §4 chose self-hosting for exactly this); the Act restricts cross-border transfer of sensitive data. | 1–3 weeks to provision; decision-making is the slow part | OPS + LEGAL | Architecture diagram with zero undocumented cross-border PII flows |
| **Independent penetration test** | Commission an external pen test (ZW or regional firm) scoped to: auth/session (the refresh flow), payment callback forgery attempts, IDOR on permit ownership (the repo just shipped ownership scoping — commit `e156ec5` — verify it independently), rate-limit bypass, and the public certificate-verify endpoint. Fix criticals/highs; get the re-test letter. | Councils cannot evaluate the security posture themselves; the Ministry will ask "has it been tested by a third party?" — the letter is the answer. Also mandated by any serious PPP security annex. | 2–4 weeks + remediation | OPS/LEGAL to procure; ENG to remediate | Clean re-test letter; findings tracked to closure |
| **Data-retention & deletion policy** | Written policy: financial/audit records (Payment, AuditLog, Certificate) ≥ 7 years (align with ZW public-finance record norms — confirm exact period with counsel); inspection photos 5 years post-certificate; account data until closure + 90 days; automated anonymisation job for expired data. Certificates and the audit chain are deliberately permanent. Publish a citizen-facing privacy notice in the web app (static route). | The Act grants data-subject rights (access, correction, deletion) — you need a policy to answer requests, and POTRAZ asks for it at licensing. | 1 week to draft with counsel; S (ENG) for the deletion job | LEGAL + ENG | Policy published; deletion job has a test; DSR request playbook exists |
| **Breach response plan** | One-pager: detect (Sentry/monitoring §2.7) → contain → assess → notify POTRAZ within the statutory window (the Act requires notification within 24 hours of becoming aware, where feasible) → notify affected subjects + the council. Named roles; rehearse once. | 24 hours is unforgiving without a pre-agreed plan. | 2 days | LEGAL + OPS | Tabletop exercise done; plan referenced in MOU |

**Honest note:** nothing in this section is a code problem, and none of it is fast. The licence +
DPO track is the single longest pole outside government sales itself — start it the same week as
the Paynow key rotation.

## 5. Government adoption pathway

### 5.1 Legal entity & registrations — **P0 for any contract**

**WHAT.** Incorporate a Zimbabwean private limited company (Companies and Other Business Entities
Act registration), then the standard vendor stack: ZIMRA registration + tax clearance (ITF263),
NSSA, and **PRAZ supplier registration** (required to receive any public-entity payment or tender
award later). Open the company bank account Paynow settlement/ fees will run against.
**WHY.** No council can sign an MOU with, or pay, an unincorporated project; PRAZ registration has
lead time and is cheap to do early. **EFFORT:** 2–6 weeks calendar, mostly waiting. **OWNER:**
LEGAL/BD. **ACCEPTANCE:** certificate of incorporation + ITF263 + PRAZ vendor number on file.

### 5.2 Two routes in: pilot MOU vs unsolicited PPP (ZIDA) — run both, sequenced

Grounded in `research.md` §4: the **ZIDA Act [Chapter 14:37]** governs PPPs; unsolicited proposals
are referred by the contracting authority (the council or Ministry) to **ZIDA's PPP Unit**; ZIDA
published PPP Guidelines in **March 2026** and has received 26 PPP proposals (19 unsolicited)
since late 2023 — the route is real and actively used, but it is a **6–18 month** institutional
process with evaluation, possible competitive exposure of your proposal, and Ministry-level
approvals.

**Strategy (recommendation):**
1. **Now → month 3: no-cost pilot MOU with one council** (§5.3). An MOU below procurement
   thresholds, with no exclusivity and no council spend, avoids triggering PRAZ tender rules —
   this is the fast, legal way to get real usage and data. Counsel must confirm the no-cost
   framing per the council's standing financial orders.
2. **Month 2 onward, in parallel: prepare the unsolicited PPP submission** (project concept,
   feasibility, revenue model per the ZIDA Guidelines) so that pilot results feed straight into
   it. The pilot's measured numbers (leakage recovered, approval-time reduction) are the
   feasibility study's core evidence.
3. The PPP (or a PRAZ tender, §5.5) is the **scaling contract**; the MOU is the **beachhead**.

**EFFORT:** MOU track 4–12 weeks (council committee cycles); PPP track 6–18 months. **OWNER:** BD
(+ LEGAL). **ACCEPTANCE:** signed MOU; ZIDA submission acknowledged.

### 5.3 The pilot-council MOU (Bulawayo or Harare) — **the** gating artifact for a real transaction

**Pick Bulawayo first** (recommendation): `research.md` already models the by-law stage sequence
on Bulawayo (§1), the seed data is BCC-flavoured (`prisma/seed.ts` — `clerk@bcc.gov.zw`), BCC
already runs Paynow for bills (`research.md` §3), and a mid-size council has fewer political
layers than Harare. Harare remains the fast-follow.

**MOU must contain (annexes are where deals die — draft them first):**
- **Scope:** one district/suburb or one permit class (e.g. new residential ≤ 2 storeys), 6-month
  term, paper process runs **in parallel** (§5.6) — the gate rule in Vaka mirrors, not replaces,
  the by-law sequence during pilot.
- **Payments annex:** the **council's own Paynow merchant account** receives all statutory fees
  directly (platform never holds funds — this is what keeps Vaka out of money-transmission
  licensing, `research.md` §2); Vaka's integration credentials issued by the council; settlement
  reconciliation report format (the §2.3 cron output).
- **Fee schedule annex:** the gazetted amounts (§5.4), signed by the council's chief building
  officer / town engineer.
- **Data annex (POTRAZ):** joint-controller allocation, residency commitment, breach notification
  flow, retention (§4) — the DPO drafts this.
- **KPIs:** % of stage fees collected digitally, mean days permit-submission→final, inspector
  visits/day, leakage delta vs prior-year cash takings on the pilot scope.
- **Exit & data handover:** council keeps its data (export format defined) — removes the lock-in
  objection cold.

**EFFORT:** 4–12 weeks of council-side committee time; 1 week of drafting. **OWNER:** BD/LEGAL.
**ACCEPTANCE:** signed MOU + the council's Paynow integration keys in hand — *this line item is
the true unlock for "first real transaction"*.

### 5.4 Statutory fee-schedule accuracy, by-law stage mapping, Ministry sign-off — **P0**

- **Fees:** `STAGE_DEFINITIONS` (`apps/api/src/common/domain.ts:74–109`) are placeholders and say
  so. `research.md` Open Question #1 flags exactly this. Obtain the pilot council's **gazetted**
  fee schedule (they are set by council resolution and gazetted; amounts may be ZWG-denominated or
  USD-indexed — the schema's `currency` default `"USD"` on `Stage`/`Payment` must follow the
  gazette, and multi-currency handling (USD/ZWG dual pricing) may be forced here; scope it before
  code).
- **ENG change:** move fees from const to a `CouncilFeeSchedule` table (councilId, stageKey,
  amountCents, currency, effectiveFrom, gazetteRef) read at permit creation
  (`permits.service.ts:91–95` is the injection point); keeps history when fees change mid-permit.
- **Stage mapping:** confirm with the council engineer that the five stages
  (FOUNDATION→DPC→DRAINAGE→SUPERSTRUCTURE→FINAL, `CLAUDE.md` §3) match their by-law inspection
  card 1:1 for the pilot permit class; any mismatch is config, not code, once fees are data-driven.
- **Ministry:** an endorsement letter from the Ministry of Local Government & Public Works (even
  "no objection" grade) de-risks every council conversation; the certificate of occupation flow
  (`certificates/`) is the Ministry-visible artifact — demo it to them specifically.

**EFFORT:** BD weeks (council-paced) + ENG M (1–2 days). **OWNER:** BD + ENG.
**ACCEPTANCE:** fee table content equals the gazette line-for-line, signed annex; Ministry letter
on file.

### 5.5 Public procurement route — the scale path, not the entry path

When a council later *spends money* on Vaka (subscription, §5.7) above de-minimis thresholds, the
Public Procurement and Disposal of Public Assets Act applies and PRAZ processes kick in (tender or
direct procurement with justification). Positioning: the pilot MOU (no council spend) builds the
performance record; the PPP route (§5.2) can embed the commercial model without a classic tender;
if a tender happens anyway, incumbency + the WCAG/pen-test/POTRAZ artifacts from this plan are the
technical-evaluation moat. **EFFORT:** months, episodic. **OWNER:** BD/LEGAL.
**ACCEPTANCE:** PRAZ registration current (§5.1); tender-ready compliance pack maintained.

### 5.6 Change management — where govtech pilots actually die

- **Inspectors (the make-or-break users):** half-day hands-on training; the offline PWA (§3.5) on
  their own Android or a council-issued device; per-diem/data-bundle politics settled in the MOU
  (an inspector paying for their own data to *reduce their* cash-handling role has no incentive —
  budget SIM data in the pilot cost). Success metric: an inspector completes a sign-off in < 3
  minutes on site.
- **Applicants/builders:** poster + WhatsApp onboarding at the council banking hall where fees are
  paid today; the certificate QR verify page (`/verify/:qrToken`, already public) is the trust
  hook. **USSD/WhatsApp channel** (`CLAUDE.md` §2 defers it): WhatsApp Business API status
  notifications are the pragmatic P1 (builders already use WhatsApp universally); true USSD needs
  an aggregator shortcode (Econet/NetOne via e.g. an approved USSD aggregator) — 8–16 weeks and
  real money; defer USSD to scale phase unless pilot data shows smartphone gaps.
- **Council back office:** the clerk keeps a read-only dashboard week 1; dual-running (paper card
  + Vaka) for 60–90 days with weekly reconciliation meetings; only after two clean months does the
  council switch the by-law workflow to Vaka-primary.
- **Anti-corruption realism:** the system removes cash discretion — expect passive resistance.
  The countermeasure is the council treasurer seeing **revenue go up** in the reconciliation
  view; make that chart the first thing they see (`features/dashboard/ReconciliationPage.tsx`).

**EFFORT:** continuous through pilot; materials 1 week. **OWNER:** BD + council champion.
**ACCEPTANCE:** ≥ 80% of pilot-scope stage fees paid digitally by month 3 of the pilot.

### 5.7 Commercial model — who pays the transaction fee

Constraints: Paynow already charges the merchant (council) a gateway fee per transaction;
`research.md` Open Question #3 flags that whether a council can add a **processing/convenience
fee** without re-gazetting by-laws is *unconfirmed* — resolve with counsel before pricing is
promised. Model options, in order of preference:

1. **Applicant-side convenience fee** (e.g. 2.5–3% capped at ~US$2 per stage payment), disclosed
   as a separate line at initiate time. Cleanest incentives (council keeps 100% of the statutory
   fee — the pitch stays "we recover your leakage, we don't tax you"), but hinges on the
   Open-Question-#3 legal answer. ENG note: requires a `feeCents` split on `Payment` and a second
   Paynow line item in `paynow.service.ts:82–85` — S effort.
2. **Council SaaS subscription** (flat annual per council, tiered by permit volume) — procurement-
   heavier (§5.5) but by-law-clean; right model to embed in the PPP.
3. **Revenue share on recovered leakage** — attractive story, audit-nightmare in practice; use
   only inside a PPP with defined baselines.

Pilot pricing: **free** (MOU), with the commercial schedule pre-agreed in the MOU as the
conversion path ("on success, pricing per Annex X applies from month 7").
**EFFORT:** decision + counsel 2–4 weeks. **OWNER:** BD/LEGAL. **ACCEPTANCE:** signed pricing
annex; if option 1: legal opinion on the convenience fee filed.

### 5.8 SLA & support model

Pilot-appropriate and honest:
- **Availability:** 99.5% measured monthly on `/api/health` from the §2.7 external probe, business
  hours (07:00–18:00 CAT) priority; planned maintenance windows Sunday nights, announced 48 h.
- **Support tiers:** WhatsApp line for the council clerk + inspectors (P1 response < 1 h business
  hours); payment-affecting incidents (a citizen paid, stage did not unlock): **respond < 1 h,
  resolve or manually reconcile < 4 h** — the §2.3 reconciliation view is the tooling; a
  documented manual-settlement runbook (COUNCIL-role action + audit trail, never raw SQL) is
  required before the first live payment.
- **On-call:** one engineer reachable during pilot business hours; Sentry alert → phone.
- **Reporting:** monthly SLA + KPI report to the council (auto-generated from the dashboard data).

**EFFORT:** S (docs + runbook 2 days). **OWNER:** ENG/OPS + BD. **ACCEPTANCE:** runbook tested by
manually reconciling a sandbox payment; SLA annex in the MOU.

## 6. Phased roadmap

Assumes ~1.5 engineers + 1 founder on BD/legal. Engineering weeks are realistic; the
government-side dates are **council-paced estimates, not promises** — the plan is sequenced so
engineering is never the critical path.

### Phase 0 — HARDEN (weeks 1–4) · "safe to point at real money"
- Week 1: Paynow key rotation (#1) · kill sim-fallback in live mode (#2) · amount verification
  (#4) · seed/`SEED=true` lockdown (#7) · health+shutdown+trust-proxy (#9). **Start in the same
  week:** company registration (§5.1), POTRAZ/DPO track (§4), first council meeting request (§5.3).
- Weeks 2–3: Postgres migration + backups (§2.1) · refresh-token rotation/revocation (§2.4 P0
  slice) · secrets into GitHub Environments + env-validation extensions (§2.2) · reconciliation
  cron on sandbox (§2.3).
- Week 4: ZW host + domain + Caddy TLS/HSTS (§2.5) · `deploy.yml` wired to the host · observability
  floor: pino JSON logs, Sentry api+web, uptime probe (§2.7) · staging live on Paynow **sandbox**.
- **Exit criteria:** full sandbox payment settles autonomously (browser closed) on staging over
  HTTPS on Postgres, with Sentry + logs capturing it; restore-from-backup rehearsed.

### Phase 1 — PILOT-READY (weeks 5–10) · "a council could rely on it"
- Auth lifecycle: password reset, lockout, email verification, admin provisioning (§2.4).
- Fee schedule → `CouncilFeeSchedule` table (§5.4, ENG side ready to receive gazette data).
- Frontend: route code-splitting + budgets (§3.1), env-var rename bug (§3.3), CSP + self-hosted
  fonts (§3.7), WCAG 2.2 pass with axe CI gate (§3.4), offline P1 slice for inspectors (§3.5),
  idempotent initiate + timeouts (§3.6).
- k6 load + callback-race tests (§2.9) · PII field encryption + LUKS (§2.10) · audit hash chain +
  Postgres REVOKE (§2.7).
- **External (parallel):** pen test scheduled week 8, remediation weeks 9–10 (§4) · MOU
  negotiation cycles · council Paynow merchant credentials requested · Ministry demo booked.
- **Exit criteria:** pen-test re-test letter · WCAG report · signed MOU with fee annex · council
  merchant keys received · POTRAZ filing submitted (licence may still be pending — counsel to
  advise whether pilot start can precede issuance).

### Phase 2 — PILOT (months 3–8, one council, one district) · "prove the numbers"
- Go-live gate: Top-10 list all green + MOU signed + runbook tested (§5.8).
- Month 1: inspectors trained, dual-running paper+Vaka, weekly reconciliation meetings, WhatsApp
  support line staffed.
- Months 2–5: iterate on friction telemetry (Sentry + queue metrics); WhatsApp notification
  channel (§5.6); monthly KPI reports (leakage delta, days-to-approval, % digital).
- **Exit criteria (also the PPP feasibility evidence):** ≥ 80% of pilot-scope stage fees digital ·
  measurable approval-time drop · zero unreconciled payments · council letter of satisfaction.

### Phase 3 — SCALE (months 8–18+) · "from pilot to platform"
- Multi-council tenancy hardening: per-council Paynow credentials (config table + `PaynowService`
  factory), council-scoped RBAC review, fee schedules per council (§5.4 already built for this).
- Unsolicited PPP submission via ZIDA with pilot data (§5.2) · second council (Harare) · USSD
  shortcode if data shows the need (§5.6) · photos to object storage (§2.10.3) · full
  offline-sync inspector app (§3.5 P2) · Redis throttler + second API replica when load says so.
- **Exit criteria:** PPP or procurement contract signed with council #2+; Ministry dashboard in
  production use.

## 7. Engineering execution checklist

Ordered for immediate execution. Every item names the file(s) to touch or the command to run in
**this** repo. Human/external items are marked ⚠ EXTERNAL.

### 7.1 Immediate (this week — P0 code)

- [ ] ⚠ EXTERNAL **Rotate Paynow key** in the Paynow merchant dashboard (integration `23657`);
      update `apps/api/.env` locally; add new values to GitHub → Settings → Environments →
      `staging`/`production` secrets. Never re-paste the key anywhere.
- [ ] **Kill live sim-fallback:** `apps/api/src/payments/paynow.service.ts` — in `initiate()`,
      replace both fallback returns (`:99–104` on `!response.success`, `:116–122` in `catch`) with
      `throw new BadGatewayException('Payment provider unavailable')` when `this.client !== null`;
      keep simulation only when the client is null. Add spec in
      `apps/api/src/payments/payments.service.spec.ts`: live+failed initiate ⇒ throws, no Payment
      row, no auto-pay timer.
- [ ] **Explicit payment mode:** `apps/api/src/config/env.validation.ts` — in production require
      `PAYNOW_INTEGRATION_ID`+`PAYNOW_INTEGRATION_KEY`+HTTPS `PAYNOW_RESULT_URL`, or an explicit
      `ALLOW_SIM_PAYMENTS=true`; reject half-configured Paynow. Unit tests alongside.
- [ ] **Amount verification:** `apps/api/src/payments/paynow.service.ts#pollStatus` — surface
      `amount` from `client.pollTransaction`; `apps/api/src/payments/payments.service.ts#markPaid`
      — require polled amount/currency to cover `payment.amountCents` for non-simulated payments;
      audit `PAYMENT_UNDERPAID` otherwise.
- [ ] **Seed lockdown:** `docker/api-entrypoint.sh` — exit 1 if `SEED=true && NODE_ENV=production`;
      `docker-compose.yml` — `SEED: "false"` default and delete the `change-me` JWT fallbacks.
- [ ] **Health + shutdown + proxy:** `apps/api/src/main.ts` — `app.enableShutdownHooks()` and
      `(app.getHttpAdapter().getInstance()).set('trust proxy', 1)`;
      `apps/api/src/health/health.controller.ts` — inject `PrismaService`, `SELECT 1` on
      `/health` (readiness) + add `/health/live`; keep `docker-compose.yml` healthcheck URL as-is.
- [ ] **Retire `/confirm` outside simulation:** `apps/api/src/payments/payments.controller.ts:41–48`
      — guard route with `PaynowService.isSimulationMode()`, else 404.

### 7.2 Payments integrity (P0)

- [ ] **Reconciliation cron:** `npm i @nestjs/schedule -w api`; new
      `apps/api/src/payments/payments-reconciliation.service.ts` (`@Cron(CronExpression.EVERY_2_MINUTES)`:
      sweep `PENDING && !simulated`, poll via existing `PaynowService.pollStatus`, settle via
      `markPaid`/`markFailed`, expire >24 h → `CANCELLED`); register in
      `apps/api/src/payments/payments.module.ts`; `ScheduleModule.forRoot()` in
      `apps/api/src/app.module.ts`. Spec with mocked clock + poll.
- [ ] **Callback race hardening:** `payments.service.ts#markPaid` — replace read-then-update with
      guarded `updateMany({ where: { id, status: 'PENDING' }, data: { status: 'PAID', paidAt } })`
      and only advance the stage gate when `count === 1` (idempotent under the §2.9
      callback-storm test).
- [ ] **Idempotent initiate:** accept `Idempotency-Key` header in
      `payments.controller.ts#initiate`; unique index `(stageId, idemKey)` via new migration;
      return the existing pending payment on replay.
- [ ] ⚠ EXTERNAL **Council Paynow merchant onboarding** (§2.3.1) — sandbox keys now, council's
      live keys via the MOU.

### 7.3 Postgres & data (P0/P1)

- [ ] `apps/api/prisma/schema.prisma` — `provider = "postgresql"`; native enums for
      role/status/stage-key strings; add `@@index([permitId])` (Stage, Payment, Inspection),
      `@@index([status, simulated])` (Payment).
- [ ] Re-baseline: `rm -rf apps/api/prisma/migrations && npx prisma migrate dev --name init_pg`
      against local compose Postgres (uncomment `postgres` service in `docker-compose.yml`, point
      `DATABASE_URL` at it, drop SQLite volume from the prod path).
- [ ] `.github/workflows/ci.yml` — add `services: postgres:16` and switch `DATABASE_URL` from
      `file:./ci.db` to the service; run `prisma migrate deploy` before tests.
- [ ] Backups: add `wal-g` sidecar/cron on the host; document restore in `DEVOPS.md`; rehearse
      restore once and record the date.
- [ ] PII encryption: `apps/api/src/prisma/` — Prisma `$extends` extension encrypting
      `User.phone`, `Permit.ownerPhone`, `Payment.payerPhone` (AES-256-GCM, `PII_KEY` env, keyId
      prefix); LUKS on the host (⚠ OPS).

### 7.4 Auth lifecycle (P0/P1)

- [ ] **Rotation/revocation (P0):** new `RefreshToken` model in `schema.prisma`
      (`userId, tokenHash, jti, expiresAt, revokedAt, replacedById`); rework
      `apps/api/src/auth/auth.service.ts#refresh/issueTokens` to persist+rotate+detect reuse;
      revoke on `logout` in `auth.controller.ts`; e2e spec for reuse ⇒ family revoked.
- [ ] Lockout: `failedLoginAttempts`, `lockedUntil` on `User`; enforce in `auth.service.ts#login`.
- [ ] `MailService` seam (log-only in dev, SMTP in prod) → password reset + email verification
      controllers under `apps/api/src/auth/`; tight throttle like `AUTH_THROTTLE`.
- [ ] MINISTRY-only user-provisioning endpoint (no more seed-only COUNCIL/INSPECTOR accounts).

### 7.5 Infra & deploy (P0/P1)

- [ ] ⚠ EXTERNAL Procure ZW-resident VM + domain; DNS.
- [ ] Add `caddy` service to `docker-compose.yml` (TLS, HSTS, CSP from §3.7, `limit_req`-equivalent
      rate limits) in front of `web`/`api`; keep `docker/nginx.conf` headers as inner defence.
- [ ] `.github/workflows/deploy.yml` — replace the two `echo` stub jobs with SSH deploy
      (`appleboy/ssh-action` or `docker compose pull && up -d` over SSH; secrets per environment);
      add a pre-migration `pg_dump` snapshot step.
- [ ] `scripts/smoke.sh` — extend to hit `/api/health/ready` + one authenticated round-trip post-
      deploy; wire as the deploy job's verification step.

### 7.6 Observability (P1)

- [ ] `npm i nestjs-pino pino-http -w api`; wire in `main.ts` with redaction
      (`authorization`, `cookie`, `payerPhone`); remove default Logger noise.
- [ ] `npm i @sentry/nestjs -w api && npm i @sentry/react -w web`; DSNs via env
      (`SENTRY_DSN`, `VITE_SENTRY_DSN`); hook `apps/web/src/components/ErrorBoundary.tsx`; source
      maps uploaded in `deploy.yml`, stripped from `apps/web/dist`.
- [ ] Audit tamper evidence: migration adding `prevHash`,`hash` to `AuditLog`; chain logic in
      `apps/api/src/common/audit/audit.service.ts`; Postgres role split migration
      (`REVOKE UPDATE, DELETE`); nightly verify job.
- [ ] `/metrics` via `@willsoto/nestjs-prometheus`; uptime probe on `/api/health` (⚠ EXTERNAL
      account).

### 7.7 Frontend (P1)

- [ ] Route-level `React.lazy` in `apps/web/src/App.tsx` (4 persona chunks) + `Suspense` fallback
      using existing `Spinner`.
- [ ] Fix env-var mismatch: `docker/web.Dockerfile:11–12` and `docker-compose.yml` arg →
      `VITE_API_BASE_URL` (matches `apps/web/src/lib/api.ts:25`); add `apps/web/.env.example`.
- [ ] Self-host fonts: download Fraunces + Plus Jakarta Sans woff2 → `apps/web/public/fonts/`;
      `@font-face` in `apps/web/src/styles/tokens.css`; delete the three Google Fonts lines from
      `apps/web/index.html:8–13`.
- [ ] Request timeouts: wrap `fetch` with `AbortSignal.timeout(15000)` in
      `apps/web/src/lib/api.ts#request`.
- [ ] Offline banner via `useSyncExternalStore` in `apps/web/src/components/layout/AppShell.tsx`.
- [ ] Playwright + `@axe-core/playwright` project in `apps/web/e2e/`; axe gate in `ci.yml`;
      manual keyboard/contrast pass per §3.4 (fix findings in `components/ui/*`).
- [ ] `vite-plugin-pwa` + TanStack Query persistence + IndexedDB sign-off queue for
      `features/inspector/InspectorSignOffPage.tsx` (§3.5 P1 slice).
- [ ] Bundle report: `rollup-plugin-visualizer` in `apps/web/vite.config.ts`; size gate script in
      CI.

### 7.8 Scale prep (P2)

- [ ] Per-council Paynow credentials: `CouncilPaymentConfig` table + factory in
      `apps/api/src/payments/paynow.service.ts` (constructor currently binds one global key,
      `:46–66`).
- [ ] `CouncilFeeSchedule` table replacing `STAGE_DEFINITIONS` amounts
      (`apps/api/src/common/domain.ts:74–109` keeps keys/labels/order; money moves to DB).
- [ ] Inspection photos → MinIO/S3 signed URLs; shrink `BODY_LIMIT` in `apps/api/src/main.ts:9`.
- [ ] Redis throttler storage when replica #2 exists; WhatsApp Business API notifications; USSD
      aggregator (⚠ EXTERNAL, 8–16 weeks) only if pilot data demands it.

## Appendix A — What is genuinely hard/slow vs a quick code change

**Quick code (days, fully in-repo — start immediately):** live sim-fallback kill · amount
verification · seed lockdown · health/shutdown/trust-proxy · refresh rotation · reconciliation
cron · Postgres re-baseline · code-splitting · env-var rename · fonts/CSP · pino/Sentry wiring.
Everything in §7.1–7.3 is roughly **two focused engineering weeks**.

**Genuinely hard/slow (external, calendar-dominated — start them all in week 1):**

| Track | Realistic duration | Why it's slow |
|---|---|---|
| Council pilot MOU + their Paynow merchant keys | 4–12 weeks | Committee cycles, finance dept, legal review — the true gate on the first real transaction |
| POTRAZ licence + DPO | 4–12 weeks | Regulator-paced; DPO accreditation scheduling |
| Company + ZIMRA + PRAZ registrations | 2–6 weeks | Bureaucratic queues |
| Gazetted fee schedule + Ministry sign-off | 2–8 weeks | Council records + Ministry access are relationship work |
| Independent pen test | 2–4 weeks + remediation | Vendor scheduling |
| ZW hosting procurement | 1–3 weeks | Contracts, payment, provisioning |
| Unsolicited PPP via ZIDA | 6–18 months | Statutory evaluation process (Ch 14:37 + 2026 Guidelines) |
| USSD shortcode | 8–16 weeks | MNO/aggregator approvals |

**The honest critical path to the first real transaction:** rotate key → two weeks of P0 code →
council MOU signed with fee annex + council's Paynow merchant keys (the long pole) → HTTPS host
live → one real EcoCash prompt settles a FOUNDATION fee, autonomously, with the audit row to
prove it.
