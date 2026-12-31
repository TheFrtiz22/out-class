# Request rate limits

OutClass limits abusable endpoints at two layers. Each layer covers a gap the other one leaves.

| Layer | Where | Scope | Purpose |
|---|---|---|---|
| Global | Vercel Firewall custom rules (live in Log mode since Dec 15, 2026; the owner changes them in the dashboard) | All instances, before any function runs | Stops floods and enumeration across the fleet, at no function cost |
| Per instance | `lib/rate-limit-core.ts` (edge-safe core), `lib/rate-limit.ts` (route handlers), `lib/rate-limit-action.ts` (server actions), `middleware.ts` (`/q/*`, `/api/csp-report`) | One serverless instance | Bounds the cost of a burst that reaches one instance, returns a proper 429, works locally and on previews |
| Database (exports only) | `app/api/club-exports/route.ts` reads the caller's last `club.export.*` audit rows (at most 10) | All instances | Each export opens a snapshot transaction of up to 20 s, so the limit has to hold across instances. No new table or migration: every export already writes one `AuditLog` row, and `[actorId, createdAt]` is indexed |

The in-memory limits apply per instance. Vercel runs many instances and starts new ones under load, so an attacker spread across instances can make up to roughly (instances × limit) calls. The Firewall rules below are the global limit. The in-app limits are a second layer, not a replacement for the Firewall rules.

## Behaviour

- **Key.** A signed-in caller is keyed by account id where the handler already knows it (exports) or can verify it cheaply (club search reads the signed JWT claims). Otherwise the key is the first `x-forwarded-for` hop, validated with `net.isIP` (the middleware copy is edge-safe and tested against `net.isIP`). Requests with a missing or invalid address share one `ip:unknown` bucket per policy, so dropping the header does not bypass the limit; the first such request in each window logs a warning, since it usually means a proxy or header problem. The calendar feed is limited per address before the token lookup, then per token hash.
- **Window.** Fixed window per policy and key. Each policy has its own LRU of 10,000 callers per instance, so a flood against one policy cannot evict another policy's counters.
- **Over the limit.** Routes answer `429` with `Retry-After` (seconds), `Cache-Control: private, no-store` and `{"error":"Too many requests. Please wait a moment and try again."}`. `/q/*` answers the same message as plain text. Server actions cannot set a status. Signup returns the same message as its usual `{ error }`. Club search returns `null`, so Discover falls back to its local directory filter, the same path it uses when Typesense is unavailable.
- **Logging.** One `console.warn` per key and window, with the policy name and limit only. The address and account id are never logged.
- **Never limited.** The cron routes under `app/api/internal/*` (protected by the `CRON_SECRET` bearer token), sign-out (`app/api/auth/logout`), and ending a view-as session (`action: "end"`). `tests/rate-limit.test.cjs` fails if a new `app/api` POST route neither calls the limiter nor appears on the reviewed exemption list.

## Per-route limits (in app, per instance)

Policies are defined in `RATE_LIMITS` (`lib/rate-limit-core.ts`). Keep this table in step with that file.

| Endpoint | Key | Limit |
|---|---|---|
| Club search server action (`actions/typesense-search.ts`) | account when signed in / IP when not | 120 / min per account; 300 / min per IP |
| Club website import server action (`actions/club-website-import.ts`) | account | 20 / 10 min |
| `GET /api/club-exports` | account | 10 / 10 min per instance, **and** 10 / 10 min across instances (audit rows) |
| `/q/[code]` short links (middleware) | IP | 600 / min (a 200-person check-in on one campus address must work) |
| `POST /api/csp-report` (middleware) | IP | 20 / min; over the limit middleware answers 204 itself (no 429: browsers do not retry reports), so a burst does not invoke the report function |
| `GET /api/club-assets` | IP | 300 / min |
| `/api/mobile/v1/*` (native app API, `utils/mobile-api.ts`) | IP, then account | 6000 / min per IP before the token is verified; 600 / min per account; each operation also keeps the limits of the action it calls |
| `GET /api/calendar-feed/[token]` | IP, then token | 300 / min per IP (before the lookup; calendar services poll many feeds from shared addresses), 30 / 10 min per token |
| `POST /api/school-requests` | IP | 10 / h (plus the existing 100/h global and 3/day per email in Postgres) |
| `POST /api/auth/password-recovery` | IP | 120 / 15 min (a reset takes two requests; campus networks share addresses) |
| `POST /api/auth/two-step` | IP (plus per-account attempts) | 30 / 15 min |
| `POST /api/auth/confirm-email` | IP, plus failure counts in Postgres (see below) | 1200 / 15 min per instance (campus networks share addresses) |
| `POST /api/auth/student-claim` | IP | 30 / 15 min |
| Signup server action (`registerStudent`) | IP | 1000 / h (a launch wave can share one campus address) |
| `POST /api/platform/elevation` | IP | 20 / 15 min |
| `POST /api/platform/view-as` (not `end`) | IP | 60 / 10 min |
| "Find a meeting time" roster read (`getMeetingTimeRoster`, workspace read `meetingPlannerRoster`) | account and club | 30 / min (answers 429) |
| `/api/platform/view-as/blocked` (still answers 403 when over, without another audit row) | IP | 60 / min |
| `POST /api/demo` | IP | 30 / 10 min |
| `POST /api/email/unsubscribe` (RFC 8058 one-click; `GET` only shows a button) | IP | 300 / min (mail providers post from shared servers) |
| Graduation confirmation and alumni details server actions (`confirmGraduation`, `saveAlumniDetails`) | account | 20 / 10 min |
| Feedback screenshot upload URLs (`prepareFeedbackScreenshot`) | account | 10 / h (plus 10 platform reports / h per account in Postgres) |

Turnstile, Supabase Auth limits and the existing per-feature quotas (invitations, task files, platform reports) still apply on top of these limits.

### Email code verification (`POST /api/auth/confirm-email`)

Across instances, `lib/email-confirmation.ts` counts attempts in `AuditLog` (insert-only rows keyed by keyed digests of the address and network, never the raw values), under a transaction-scoped advisory lock on each key, in 15-minute windows:

| Key | Counts | Limit |
|---|---|---|
| Address and client network | failed attempts (a verified code refunds one) | 8 |
| Address, all networks | failed attempts (a verified code refunds one) | 50 |
| Client network | failed attempts (a verified code refunds one) | 120 |

Failures from one network therefore do not stop the address owner on another network, and guessing against one address stays bounded across all networks. Requests without a valid client address share one network bucket per address. Over a limit the route answers `429` with `{"error":"Too many attempts. Wait 15 minutes, then request a new code."}` (`EMAIL_CODE_LIMITED`), before calling Supabase Auth.

When Supabase Auth itself answers `429`, the code was never checked: the attempt is refunded and the student is told the code still works (`EMAIL_CODE_BUSY`), so they do not request another email.

These limits apply only to requests that come through this route. A client can also call Supabase Auth's verify endpoint directly with the publishable key; those calls are bounded by Supabase Auth's own verification rate limits (**Authentication → Rate Limits**), which remain the backstop.

### Caching that absorbs load

- **Published club images** (`/api/club-assets` without `preview=1`) are sent with `public, max-age=300, s-maxage=300, stale-while-revalidate=60`, so the Vercel CDN serves repeat requests without running the function or downloading from Storage. Every upload gets a new UUID reference, so a replaced image never reuses a cached URL. An unpublished image or a suspended club's images clear from the CDN within about 5 minutes (`s-maxage` plus the 60 s revalidation window); a browser that already loaded the image may keep it for up to `max-age` (5 minutes) more. Preview images and all 404s stay `private, no-store`.
- **Calendar feed.** Every request still looks up the token, so a revoked link or a disabled account stops working immediately. The built feed is then reused on that instance for 60 s (at most 100 feeds are held). A failed build logs its cause with `console.error` and answers 503. Responses carry an `ETag` and `Last-Modified` and are sent as `private, no-cache`, and a matching `If-None-Match` returns `304`. Error responses stay `no-store`.

### Not covered in the app

- **Signup code resend.** `supabase.auth.resend` and the email-code sign-in are called from the browser directly to Supabase Auth, so the app never handles them. They are bounded by Supabase's auth rate limits and by Turnstile or captcha. Owner: review **Authentication → Rate Limits** (email sent, OTP, verify) and enable Bot and Abuse Protection.
- **Signup and Supabase's per-address limits.** `registerStudent` calls Supabase Auth from the server. When the request has a valid address and `SUPABASE_SECRET_KEY` is a `sb_secret_` key, it calls Auth with that key and sends the student's address as `sb-forwarded-for` (`forwardedAuthClient`), so Auth's per-address sign-up limit counts each student, not the server. Supabase skips its captcha check on secret-key calls, so OutClass runs Turnstile siteverify itself on that call even when `TURNSTILE_AUTH_ENFORCED_BY_SUPABASE` is `1`. Hosted projects honor the header only with **Authentication → Rate Limits → IP address forwarding** on; until then Auth counts the server's address, as before. `tests/signup-address-e2e.test.cjs` checks this against local Auth.
- **Other authenticated server actions** are not limited individually. They require a session, and the Firewall rule on server-action POSTs below covers them.

### Supabase Auth limits a sign-up wave needs

Each new account makes one `/signup`, two `/verify` and two `PUT /user` calls to Supabase Auth. Auth counts each endpoint per address, in a bucket of 30 that refills at the configured rate, and counts all emails per project. For 500 new accounts in 10 minutes behind one campus address, set under **Authentication → Rate Limits**:

| Setting | Default | Needed |
|---|---|---|
| Emails sent | 30 / h | 1000 / h, with a Resend plan that has no daily cap (the free plan stops at 100 a day) |
| Sign-ups and sign-ins (`rate_limit_otp`) | 30 / 5 min | 1200 / 5 min |
| Token verifications (`rate_limit_verify`) | 30 / 5 min | 1200 / 5 min |
| Token refreshes, which also covers password sign-in (`rate_limit_token_refresh`) | 150 / 5 min | 1200 / 5 min |

## Vercel Firewall rules (global)

The eight rate-limit rules below are live in the project's Firewall (**Project → Firewall → Configure → Custom Rules**). They have run in **Log** mode since Dec 15, 2026, so they count matching requests but block nothing yet. After the match logs have been reviewed, each rule switches from **Log** to **Rate Limit** with a 429 response, one rule at a time: rule 1 first and rule 8 last, at least 24 hours apart, with the logs checked again before each switch. Firewall changes are made in the dashboard by the project owner; update the **Status** column here when a rule switches.

All eight use the **Fixed Window** algorithm and the **IP Address** key. Each rule has one condition group; the conditions in a group are combined with AND.

**Window limit.** Vercel Pro accepts rate-limit windows of at most 600 seconds. Rules 1 and 2 were first written with longer windows (60 per 900 s and 10 per 3600 s) and now use 600 s windows with lower counts, as shown below. Keep every window at 600 s or less unless the plan changes.

| # | Name | Conditions | Window / limit | Status | Action once enforced |
|---|---|---|---|---|---|
| 1 | Auth and public forms | Request Path **starts with** `/api/auth/` **AND** Method **equals** `POST` **AND** Request Path **does not equal** `/api/auth/logout` | 600 s / 40 | Log | 429 (Too Many Requests) |
| 2 | School requests | Request Path **equals** `/api/school-requests` **AND** Method **equals** `POST` | 600 s / 2 | Log | 429 |
| 3 | Exports | Request Path **equals** `/api/club-exports` | 600 s / 20 | Log | 429 |
| 4 | Short links | Request Path **starts with** `/q/` | 60 s / 600 | Log | 429 |
| 5 | Calendar feed | Request Path **starts with** `/api/calendar-feed/` | 60 s / 300 | Log | 429 |
| 6 | Club images | Request Path **equals** `/api/club-assets` | 60 s / 600 | Log | 429 |
| 7 | Server actions | Method **equals** `POST` **AND** Request Header `next-action` **exists** | 60 s / 1200 | Log | 429 |
| 8 | API catch-all | Request Path **starts with** `/api/` **AND** Request Path **does not start with** `/api/internal/` | 60 s / 600 | Log | 429 |

The same conditions in the Firewall API/CLI form, for rules that are fiddly in the dashboard:

```text
rule 1: {"type":"path","op":"pre","value":"/api/auth/"}  {"type":"method","op":"eq","value":"POST"}  {"type":"path","op":"eq","value":"/api/auth/logout","neg":true}
rule 7: {"type":"method","op":"eq","value":"POST"}  {"type":"header","key":"next-action","op":"ex"}
rule 8: {"type":"path","op":"pre","value":"/api/"}  {"type":"path","op":"pre","value":"/api/internal/","neg":true}
```

Notes:

- **Never limit cron.** Rule 8 excludes `/api/internal/`, and no other rule matches it. Vercel Cron calls those routes with the bearer secret.
- **Order.** Rules 1–7 sit above rule 8 so the narrow limits apply first. Keep rule 8 last.
- **Campus networks.** Rules 4 and 7 count per IP, and many students can share one university address during an event. Rule 4 matches the in-app 600/min so a 200-person check-in fits. Rule 7 covers every signed-in server action (search, saves) from a shared address, which is why it sits well above the per-account search limit. Rule 1 is tighter than the in-app auth limits, so check the logs for campus addresses near 40 per 10 minutes before it is enforced. If the logs show legitimate traffic near a limit, raise the Firewall rule rather than lowering the in-app limit.
- **Rule 1 must be raised before it is enforced.** Every new account and every code sign-in sends one `POST /api/auth/confirm-email`, so 40 per 600 s would stop the 41st student on a shared campus address. Set it to 1200 per 600 s first; the in-app limits still bound guessing.
- **Signup** (1000/h in the app) is a server action, so the only Firewall rule that covers it is rule 7, plus Turnstile and Supabase's auth limits.
- **Sign-out** is excluded from rule 1 so it always works.
- **Attack Challenge Mode** stays available as an emergency switch. It challenges every visitor, including calendar clients, so turn it off again once an attack ends.
- Leave the platform's default managed DDoS mitigation on. These rules add to it.

## Tests

`tests/rate-limit.test.cjs` covers:

- the window, reset and once-per-window logging, with no key written to logs;
- key isolation and the bounded key table;
- account, address and unknown keys;
- edge IP validation against `net.isIP`;
- the 429 response and its `Retry-After` header;
- `limitRequest`;
- the POST-route source gate and its exemption list;
- calls to the limiter from exports, assets, the calendar feed, search, signup and `/q/*`;
- per-policy key tables and the `ip:unknown` warning;
- search keyed per account, so one user at the limit does not affect others on the same address;
- 130 short-link hits from one address passing, and the address limit on random calendar tokens;
- cron routes never being limited;
- public and private cache headers for club images;
- a `/q/*` middleware burst;
- calendar-feed reuse, `304` responses and immediate revocation.
