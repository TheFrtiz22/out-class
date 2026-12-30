# OutClass mobile architecture

Status: in progress (branch `mobile/app-build`). Written 2026-11-18.

## Shape

```
out-class/
  app/api/mobile/v1/[operation]/route.ts   the native app's HTTP boundary
  lib/mobile-api/operations.ts             allowlist: operation name -> existing action/loader
  lib/mobile-api/views.ts                  screen-shaped reads built from the web's own helpers
  utils/mobile-api.ts                      bearer auth, input bounds, refusal -> HTTP mapping
  utils/mobile-request.ts                  request context (AsyncLocalStorage)
  utils/auth.ts                            getSessionState: cookie session OR mobile bearer token
  packages/shared/                         tokens (single source for web CSS + RN theme), motion
  mobile/                                  Expo SDK 58 app (Expo Router, React Native 0.88)
```

## Authorization: one source of truth

Chosen option: **(a) an identity adapter**. `getSessionState()` in `utils/auth.ts` is the single place
every action, loader and page gets its identity from. It now has two entries that share one
verification function (`verifiedSessionState`): the cookie session (unchanged) and a bearer token
supplied by a mobile API request. Both run the same three checks: Supabase `getUser(token)`, a live
`auth.sessions` row for the token's session, and the second-factor rule.

Why (a) and not (b) extracting action bodies: (a) changed **one existing web file** (`utils/auth.ts`,
+26/-10) and no action. (b) would have touched every action file the app calls (about 20).

How the bearer path is selected: only `utils/mobile-api.ts` opens the mobile request context
(`runMobileRequest`), and only for a request to `app/api/mobile/v1`. Shared code never reads an
`Authorization` header, so a browser request cannot opt in. A mobile request that carries the Demo
Mode or support-session cookie is refused outright.

What the mobile API adds: nothing about permissions. Each operation in
`lib/mobile-api/operations.ts` names an existing Server Action or loader; identity, club capability,
ownership, alumni, revision and audit checks run inside that action exactly as for the web. Writes
(`POST`) get the same maintenance-mode refusal as Server Actions.

Wire format: `GET /api/mobile/v1/<operation>?input=<json>` for reads, `POST` with a JSON (or
multipart) body for writes. Success is `{ "data": ... }`; a refusal is
`{ "error": { "code", "message" } }` with the action's own message and an HTTP status
(401 signed out, 403 forbidden/alumni/revoked, 404, 409 conflict, 422 other refusals, 429, 503).

Not changed: `middleware.ts`, `lib/auth*`, `app/api/auth/`.

### Two-step sign-in

An account with two-step sign-in on (`OUTCLASS_USER_MFA=1`, a verified TOTP factor) that has not
passed its code gets `401 TWO_STEP_REQUIRED` from every operation, exactly as the website holds it on
`/auth/two-step`. Two operations are marked `secondFactor` and answer while the code is pending:
`auth.twoStep.status` and `auth.twoStep`. They are not product writes, so maintenance mode does not
block finishing sign-in.

The rules are the website's own, in `lib/two-step-core.ts` (shared with `app/api/auth/two-step`):
re-authentication before a factor is added, the durable per-account cap on code attempts written
before the provider sees a code, a fresh code to turn it off, platform administrators keeping theirs,
the audit rows and the notice emails. `lib/mobile-api/two-step.ts` runs them with a provider client
that acts as the app's bearer session for one request (an in-memory store with the verified token, no
refresh token, refreshing off). When the provider accepts a code it issues a verified (aal2) session;
the operation returns it and the app adopts it (`supabase.auth.setSession`), only for the account
already signed in on the phone. App refusals are never 401, so the app never refreshes and re-sends a
code on its own.

App: the root layout sends an account to `src/app/two-step.tsx` whenever `me` answers
`TWO_STEP_REQUIRED`, keeps a link that opened the app for after the code, and lets it go once `me`
reads with the verified session. Settings > Account & Security > Two-step sign-in
(`src/app/settings/two-step.tsx`) turns it on (password re-check with the sign-in Turnstile, then an
`otpauth://` link to the authenticator on the phone, the setup key, or the provider's QR for another
device) and off (current code). There are no backup codes, as on the website.

## Server-computed views

The web derives Home and Calendar in the browser from `getStudentDashboardData` using pure helpers
(`lib/student-home.ts`, `lib/student-calendar-data.ts`). `lib/mobile-api/views.ts` runs the same
loaders and helpers on the server (`home.view`, `calendar.view`), so the app shows the same items,
order and counts and never re-counts.

## App

- Auth: Supabase Auth (email + password, the provider staging and production use), session in the
  Keychain/Keystore via `expo-secure-store` (chunked). The app ships only the Supabase URL and
  publishable key; it never queries tables or Storage directly.
- Configuration: `mobile/app.config.ts` reads `EXPO_PUBLIC_*` or the git-ignored
  `mobile/config.local.json`. The API base URL is configurable; nothing hardcodes a school host.
  With neither, the app uses production: `https://www.out-class.net` (never the apex, which
  308-redirects to www and so drops the Authorization header; `apiBase` rewrites it) and the production Supabase
  project's public URL and publishable key, so a fresh clone signs in from Expo Go with no extra
  file. The Supabase URL and key always come as a pair from one place (env, then the local file,
  then production); a placeholder or half-filled pair is skipped. Password sign-in asks for the Turnstile check only when Supabase answers `captcha_failed`;
  development builds add the real Supabase error under the sign-in message.
- Data: TanStack Query over `src/lib/api.ts`; refusals are shown with the server's wording.
- Theme: `@outclass/shared/tokens` `resolveTheme(scheme, school)`; follows the system light/dark
  setting. Glass header and dock: Liquid Glass (`expo-glass-effect`) where available, blur
  (`expo-blur`) otherwise, solid under Reduce Transparency.
- Motion: `src/lib/motion.ts` (Reanimated springs from `@outclass/shared/motion`, a port of
  `lib/spring.ts`); off under Reduce Motion. Sheets drag to dismiss (`src/components/sheet.tsx`).
- Icons: `src/components/icons.ts`, generated from the web's `components/icons` (same semantic
  names, Phosphor).
- Private data: leader-private data stays in memory (`src/lib/private-memory.ts`, query scope
  `"leader"`), cleared on sign-out, account change and after 5 minutes in the background.
- Opening fast: the app opens on the session stored on the phone (`src/lib/stored-session.ts`) without
  waiting for Auth to renew it, and on the last answers behind the main tabs
  (`src/lib/saved-screens.ts`), then asks the server for current ones. Only the reads listed there are
  written to the phone: the person's own account, Home, applications, calendar and saved lists, and the
  public directory. They are per account and per build, unused after 7 days, and deleted on sign-out,
  account change or a session Auth refuses. Never add a leader-private read to that list.
  Modules load when first used (`metro.config.js` inlineRequires), so a module that must act at launch is
  imported for its side effect in `src/app/_layout.tsx`. Fonts are built into the app (`app.config.ts`).

## Local development

1. `node scripts/staging/deploy-schema.cjs status` (fail-closed staging guard), `node scripts/staging/seed.cjs`.
2. Web: `pnpm exec next dev -p 3000` (this clone's `.env` points at staging).
3. App: copy `mobile/config.example.json` to `mobile/config.local.json`; `cd mobile && npx expo prebuild -p ios && (cd ios && pod install)`, build with Xcode or `xcodebuild`, then `npx expo start --dev-client`.
4. Flows: `node scripts/staging/maestro.cjs e2e/<flow>.yaml`.
