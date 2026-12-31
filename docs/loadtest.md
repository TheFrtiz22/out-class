# Apply surge load test

Measures what happens when 10,000 students press Apply within about 60 seconds. Students send the
real `submitApplication` Server Action (`actions/applications.ts`) to a Vercel Preview of the
`loadtest/apply-10k` branch, backed by a disposable Supabase branch database. While they apply,
a few hundred background users load Explore, a club page and Home, so the report also shows what
the surge does to browsing.

Nothing here touches production. Every script refuses to run when any value it is given names the
production project (`htlgjluegmdwfjkzzwic`) or `out-class.net`, or does not name the load-test
branch (`rwotkyakwecibdpzvcms`) and a `*.vercel.app` preview whose host contains `loadtest`
(`scripts/loadtest/guard.mjs`).

## What runs

`.github/workflows/loadtest.yml` (manual `workflow_dispatch` only, GitHub environment `loadtest`).
Pick a stage with the `stage` input:

| Stage | Does |
| --- | --- |
| `schema` | Creates the bounded runtime role `outclass_production_app` (NOLOGIN), runs `prisma migrate deploy`, gives the role the application tables and `auth.sessions` read access, as production and `scripts/run-disposable-postgres.cjs` do. |
| `seed` | 200 open UVA clubs (one review round, one active recruitment cycle, five questions: required ESSAY, required MULTIPLE_CHOICE, optional ESSAY, optional MULTI_SELECT, required ESSAY), then `students` Supabase Auth users (confirmed, created through the GoTrue admin API) and their `User` and `StudentProfile` rows. Idempotent; safe to re-run. |
| `run` | Plans a synchronized start, finds the deployed action id, then N runners each mint their students' sessions and run k6. A report job merges the results; a verify job prints database counts. |
| `verify` | Database counts only (also runs automatically after `run`). |
| `reset` | Deletes the load-test students' applications, notifications, outbox rows and Auth sessions, then reopens the clubs. Re-run `run` without reseeding. |

Students and clubs: student `i` is `lt-0000i@virginia.edu` (the app accepts only `@virginia.edu`
accounts, `lib/auth.ts`) and applies to exactly one club. Every fifth student (20%) applies to one
of five hot clubs (400 each at 10,000 students) so row-lock contention on popular clubs shows up;
the rest spread evenly over the other 195 clubs (41 or 42 each). Ids are deterministic
(`scripts/loadtest/layout.mjs`, `functions.sql`). Passwords are an HMAC of the student number
keyed by `LOADTEST_SUPABASE_SERVICE_ROLE_KEY`; no password is in the repository.

How each student submits (`scripts/loadtest/apply.k6.js`):

1. Before the start, the runner signs the student in with the password grant and builds the
   `sb-rwotkyakwecibdpzvcms-auth-token` cookie exactly as `@supabase/ssr` 0.12 writes it
   (`base64-` + base64url JSON, split into `.0`, `.1` chunks of 3,180 characters). A test decodes
   it with the real `@supabase/ssr` (`tests/loadtest-harness.test.cjs`). Sessions exist only in a
   private file on the runner and are deleted after k6 finishes.
2. At its moment in the ramp, the student optionally loads `/club/<slug>` (`get_page`), then POSTs
   to the same URL with `Next-Action: <id>`, `Next-Router-State-Tree` (the encoded tree a browser
   on that page sends), `Accept: text/x-component`, `Content-Type: text/plain;charset=UTF-8`,
   `Origin`, and React's `encodeReply` JSON body `[{"clubId", "answers"}]`. This is the path a new
   applicant's submit takes; the `startClubApplication` draft step and autosave are not exercised.
3. The response is classified: success only when the RSC payload holds
   `{"$action":"outclass.action/v1","ok":true,...,"applicationId":...}`. Refusals
   (`ok:false`, HTTP 200) are grouped by code and message, thrown errors by HTTP status, Vercel
   errors by `x-vercel-error`, auth failures by `x-action-redirect`.
4. The student then retries exactly as the Apply form does (`lib/busy-retry.ts`, mirrored as
   `submitWithRetries` in `scripts/loadtest/lib.mjs`; a test keeps the numbers equal):

   | Response class | Browser and virtual student |
   | --- | --- |
   | `refused:WRITE_TIMEOUT`, `refused:WRITE_CONFLICT`, `refused:AUTH_UNAVAILABLE` (busy) | retry |
   | `network:*` (no response, or the 30 s per-attempt timeout) | retry |
   | `thrown:http-500`, `thrown:http-200`, `http-5xx`, `http-429` (a thrown error, a platform 5xx/429/timeout) | retry, at most 4 attempts in all |
   | `refused:ACTION_REFUSED:this-application-has-already-been-submitted…` on a retry | success: an earlier attempt committed |
   | any other refusal, other `http-4xx` (a firewall 403, a 413), `redirect:*`, `action-not-found`, `unparsed-200` | stop |

   One deliberate difference: the browser also retries other 4xx a few times (Next rejects every
   non-RSC answer with the same plain `Error`, so the form cannot tell them apart), while the load
   test stops on them so a firewall or size limit shows up as its own failure class. The browser
   has no per-attempt timeout either: a Server Action cannot be cancelled, so an attempt in flight
   runs to its server-side limits (pool wait 5 s, statement and transaction timeouts, 60 s function
   limit) and only new retries respect the 150 s budget.

   Waits use full jitter: uniform between 250 ms and min(20 s, 1.5 s × 2^(retry−1)). No retry
   starts later than 150 s after the first send, and each request may take up to 30 s (the k6
   per-attempt `timeout`), so a student is done within about 180 s. The server answers busy
   quickly rather than holding a request: pool waits end after `pool_timeout` (5 s,
   `lib/prisma-pool.ts`) and a refused pooler client (`EMAXCONN`), including in the session check,
   is returned as `WRITE_TIMEOUT` (`actions/applications.ts`). The scenario's `gracefulStop` is
   300 s so the last students of the ramp can finish retrying; the load job's 90-minute timeout
   still covers minting, the ramp and that tail.

   In the app, a submit confirmed by "already submitted" re-reads the application from the server,
   so if another tab submitted first, the page shows that tab's stored answers, not this one's.
   Retries also stop, sending nothing more, when another account signs in or the session signs out
   in another tab (`SIGN_IN_CHANGED`). A routine access-token refresh for the same account does not
   stop them.

The action id is found by the `prepare` job (`discover-action.mjs`): it loads a load-test club
page, scans the client chunks for Next's `createServerReference("<id>", …, "submitApplication")`,
requires exactly one id, and proves it with an unauthenticated call that must come back as an auth
redirect (nothing is written). The `action_id` input overrides discovery.

## One-time setup (owner)

### 1. Supabase branch `rwotkyakwecibdpzvcms`

- **Auth rate limits** (Authentication → Rate Limits on the branch): password sign-in is limited
  per IP, 30 per 5 minutes by default, which cannot mint 10,000 sessions. Raise **"sign-ups and
  sign-ins"** (and **"token refreshes"**, used if a session expires before submit) to at least
  `students / runners` per 5 minutes per IP, for example 5,000. The minting step backs off on 429
  and fails the runner if it cannot finish 15 seconds before the start; the report shows how many
  429s it met. If the dashboard does not offer these for a branch, the Management API's
  `PATCH /v1/projects/rwotkyakwecibdpzvcms/config/auth` exposes the `rate_limit_*` fields
  (which field maps to password sign-in was not verified here).
- **CAPTCHA / Bot and Abuse Protection** must be off on the branch: a password grant without a
  captcha token is refused when it is on.
- Leave the branch without custom SMTP. Nothing in this test sends an Auth email (users are created
  confirmed through the admin API; password sign-in sends nothing).

### 2. GitHub environment `loadtest`

Settings → Environments → New environment `loadtest`. Recommended: Deployment branches = Selected,
`loadtest/apply-10k` only; Required reviewers = the owner. Secrets (exact names):

| Secret | Value |
| --- | --- |
| `LOADTEST_DATABASE_URL` | Branch Postgres as the `postgres` operator, **session pooler (5432) or direct** (Supabase → branch → Connect). Used for migrations, seeding, verify and reset. |
| `LOADTEST_SUPABASE_URL` | `https://rwotkyakwecibdpzvcms.supabase.co` |
| `LOADTEST_SUPABASE_SERVICE_ROLE_KEY` | Branch secret / service-role key (API Keys). Admin API for seeding; also keys the password derivation. |
| `LOADTEST_SUPABASE_PUBLISHABLE_KEY` | Branch publishable (or anon) key. Password sign-in. |
| `LOADTEST_BASE_URL` | The preview's branch URL, e.g. `https://<project>-git-loadtest-apply-10k-<team>.vercel.app` |
| `LOADTEST_BYPASS_SECRET` | Vercel → Project → Settings → Deployment Protection → Protection Bypass for Automation secret. Sent as `x-vercel-protection-bypass`. |

### 3. Schema

Run the workflow from the branch: Actions → "Load test (Apply surge)" → Run workflow →
Use workflow from `loadtest/apply-10k`, stage `schema`.

If the log shows the warning "Could not grant auth.sessions", run in the branch SQL editor:
`GRANT USAGE ON SCHEMA auth TO outclass_production_app; GRANT SELECT ON auth.sessions TO outclass_production_app;`
(the app checks each session against `auth.sessions`, `utils/auth.ts`).

**Runtime login (manual SQL, recommended):** production's Vercel runtime connects as the bounded
`outclass_production_app` role, not `postgres`. To match that, in the branch SQL editor run
`ALTER ROLE outclass_production_app LOGIN PASSWORD '<new random password>';` and use the
user `outclass_production_app.rwotkyakwecibdpzvcms` in the preview's pooler URLs below. The schema
stage creates the role NOLOGIN and never sets a password, because no password may live in this
repository or in the fixed secret list. Using `postgres` in the preview also works (it is a member
of the role) but is less like production.

### 4. Vercel preview environment for the branch

Project → Settings → Environment Variables → Preview, **Git branch `loadtest/apply-10k` only**, so
no other preview gets them and they override generic Preview values. Then redeploy the branch.
Names come from `utils/prisma.ts`, `prisma/schema.prisma`, `utils/supabase/*`, `utils/auth.ts`,
`lib/notification-email.ts` and `.env.example`.

| Variable | Value | Source |
| --- | --- | --- |
| `POSTGRES_PRISMA_URL` | Runtime URL: **transaction pooler (6543)**, `?pgbouncer=true` plus the same `connection_limit` / pool parameters production uses | Supabase branch → Connect |
| `DATABASE_URL` | Same runtime URL (Prisma's schema `env("DATABASE_URL")` and the app fallback) | Supabase branch → Connect |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://rwotkyakwecibdpzvcms.supabase.co` | Supabase branch → API |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Branch publishable key | Supabase branch → API Keys |
| `SUPABASE_SECRET_KEY` | Branch secret key (or set `SUPABASE_SERVICE_ROLE_KEY`) | Supabase branch → API Keys |
| `COMMUNICATIONS_EMAIL_ENABLED` | `false` | Email kill switch, below |

Leave unset on this preview (check that no all-Preview value leaks in): `RESEND_API_KEY`,
`RESEND_FROM_EMAIL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM_EMAIL`,
`OUTCLASS_SITE_URL` (previews use their own origin, `lib/site-origin.ts`), `CRON_SECRET`,
`TYPESENSE_URL`, `TYPESENSE_SEARCH_KEY`, `VAPID_*`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`,
`TURNSTILE_SECRET_KEY`, `OUTCLASS_USER_MFA`, `OUTCLASS_PLATFORM_ADMIN_IDS`, `EMAIL_UNSUBSCRIBE_SECRET`,
`MICROSOFT_*`, `NEXT_PUBLIC_SENTRY_DSN` / `SENTRY_DSN` (or point them at a non-production Sentry
project if you want error traces from the run).

Also check before a full run:

- **Region.** `vercel.json` pins functions to `pdx1`. Every Apply makes about 15 sequential database
  round trips inside one transaction, so the branch must be in the same region as production's
  database or the result measures distance, not the app.
- **Firewall.** Ten thousand requests a minute from five GitHub runner IPs can trip Vercel's
  system mitigations or Attack Challenge Mode. Keep Attack Challenge Mode off for the run; whether to
  add a temporary WAF bypass rule for the preview host is an owner decision.
- **Compute.** The branch's compute and `max_connections` (60 today, the same as production) and the
  pooler's pool size decide most of the result; record them with the report.

### How email is disabled

There is an explicit kill switch: `COMMUNICATIONS_EMAIL_ENABLED=false`.

- `communicationEmailConfig()` returns `null` unless it is exactly `"true"`
  (`lib/notification-email.ts:14`), and `processNotificationEmails` then returns before reading the
  queue (`utils/notification-delivery.ts:40-41`). No Resend call is made and nothing errors.
- Invitation SMTP pauses on `"false"` (`utils/invitation-delivery.ts:89`).
- Vercel runs cron jobs only for production deployments, so the delivery routes are not called on
  this preview at all.
- Submissions still create `UserNotification` and `NotificationEmailOutbox` rows (database
  triggers); they stay `PENDING`. `verify` counts them and reports any that are not `PENDING`,
  and any `NotificationEmailDelivery` row, as a sign something tried to send.
- Auth: admin-created confirmed users and password sign-in send no email.

## Running

Smoke first (minutes, a few dozen requests):

1. `stage=seed`, `students=10000` once (later seeds are no-ops). A smaller seed also works.
2. `stage=run`, `students=50`, `runners=1`, `ramp_seconds=10`, `readers=10`, `start_at=now+3m`.
3. Read the run's summary (report and database sections). Expect 50 successes, `duplicate_open_pairs`
   0, 50 application notifications and 50 pending outbox rows.
4. `stage=reset`.

Full run: `stage=run` with the defaults (10,000 students, 5 runners, 60 s ramp, 300 readers,
start `now+5m`). `start_at` also takes an ISO time (UTC) and must be 2 minutes to 6 hours ahead; all
runners wait in k6's setup until 30 seconds before it (browsing starts then for a baseline), and the
Apply ramp starts exactly at it. Reset between runs.

Outputs: the run's job summary (merged report, then database counts), artifact `loadtest-report`
(markdown and JSON) and per-runner artifacts `loadtest-runner-<n>` (k6 summary, the load-test metric
points, mint counts). None contains a cookie, token, password, connection string or response body.

The report leads with students: how many eventually submitted (k6 rate `lt_apply_eventual_success`),
on the first try or after retries, how many were confirmed by "already submitted" on a retry, how
many gave up and their final classes, attempts used per student (`lt_apply_attempts`) and time from
first send to success (`lt_apply_time_to_success`), p50/p90/p95/p99/max, and time from start to the
last eventual success. Below that, per attempt (`lt_apply`, tagged `try` first/retry): total
attempts, successes, failures by class, latency p50/p90/p95/p99/max (send to full response, all
attempts and successes), sent/succeeded per 10-second bucket and time from start to the last
success; then minting counts and 429s, and browsing latency before, during and after the ramp.

## One pool per instance (Dec 30, 2026)

Run on one 4-core machine with local copies of Supabase's own Postgres 17, Auth and pooler images
(60 connections, 200 pooler clients, pool size 15) and three copies of the production build, not on
Vercel or hosted Supabase. The machine's processor was at its limit in every run, so times are only
comparable with each other.

- 500 and 1,000 students within 60 s, 40 people browsing: everyone submitted on the first try, no
  duplicates, every application complete, no email.
- With 5 of the pooler's 200 clients free: 0 of 250 students submitted, after about 18 tries each. Next.js bundles
  `utils/prisma.ts` separately for pages and Server Actions, so each instance had two pools of 2 and
  the pages' pool kept the connections. With one shared client (limit 4), 250 of 250 submitted, 85 of
  them after a retry, the slowest after 26 s.
- Shared limit of 4, submit p50 / p95: 329 / 592 ms at 500 students (367 / 586 before) and
  1,053 / 3,711 ms at 1,000 (566 / 867 before; pages got faster, club page p50 1,631 to 612 ms).
  A shared limit of 2 took 4,670 / 7,486 ms at 1,000.
- Not fixed: with the pooler that full, page loads still fail, because a query that is refused a new
  connection fails at once instead of waiting for one the instance already has, and an instance with no
  connection cannot get one. In the 5-free case 57 of 250 club pages failed before and 138 of 250 after:
  one instance can now take 4 of the 5. (With a shared limit of 2 it was 50 of 250.)
- A club deadline is exact: 138 of 139 submits sent before it were accepted, the one refused was sent
  81 ms before it, and none sent after it was stored. A busy retry that runs past the deadline is refused too.

## Teardown

1. Delete the Supabase branch `rwotkyakwecibdpzvcms` (Supabase → Branches). That removes all
   seeded data, Auth users and sessions.
2. Vercel: remove the `loadtest/apply-10k` branch-scoped environment variables; the bypass secret
   can be regenerated if it was created only for this test.
3. GitHub: delete the `loadtest` environment (and its secrets); delete run artifacts if wanted.
4. Delete the `loadtest/apply-10k` git branch when the results are recorded.

## Files

- `.github/workflows/loadtest.yml`
- `scripts/loadtest/guard.mjs` production guard; `layout.mjs` fixture shape and ids;
  `lib.mjs` request encoding, response classification, aggregation (shared by k6 and Node)
- `scripts/loadtest/functions.sql`, `seed-catalog.sql`, `seed-students.sql`, `seed-auth-users.mjs`
- `scripts/loadtest/schema-pre.sql`, `schema-post.sql`
- `scripts/loadtest/discover-action.mjs`, `mint-sessions.mjs`, `apply.k6.js`, `merge-results.mjs`
- `scripts/loadtest/verify.sql`, `reset.sql`
- `tests/loadtest-harness.test.cjs`
