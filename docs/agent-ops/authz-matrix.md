# Authorization matrix

Appended by `outclass-authz-matrix`. Release metric: count of `untested` cells on P0 resources (target 0 before pilot).


## 2026-11-05 · AUTH-PATHS · Student workspace paths (branch `routes/student-paths`)

Resource: the personal workspace entry (`/home`, `/explore`, `/explore/categories`, `/applications`, `/applications/status`, `/clubs`, `/clubs/meetings`, `/clubs/tasks`, `/calendar`, `/inbox`, `/profile`) through `components/student-workspace-page.tsx`, plus the signed-in redirect on `/`. No new data access: pages call the same session-scoped `getStudentDashboardData()` the homepage did. Operation covered: read (page render). Create/edit/delete/export/Storage are unchanged server actions and out of scope.

| Actor | Read a student path | `/` | Notification href (trigger) | Test |
|---|---|---|---|---|
| Logged-out visitor | deny → `/login?next=<path>`; no DB or dashboard read | landing | n/a | `tests/student-paths.test.cjs` (authz: logged-out…), browser check |
| Expired session / auth error | deny, same | landing | n/a | same |
| Unconfirmed email | deny, same | landing | n/a | same |
| Non-UVA email | deny, same | landing | n/a | same |
| Disabled account | notice; no dashboard read | notice on `/` itself, including with `?next=` (no redirect) | n/a | `student-paths` (disabled…; / redirect…) |
| Demo (allowed) | fictional client data; no session, DB or dashboard read | landing (unchanged) | n/a | `student-paths` (demo…) |
| Demo cookie without access | falls through to live auth (deny if signed out) | landing | n/a | `student-paths` (demo…) |
| Platform view-as | identity from `requireAuth()` (viewed student) | → `/home` | n/a | `student-paths` (platform view-as…) |
| Student A (confirmed UVA) | own workspace view; onboarding kept without profile | → `/home`, or same-origin `?next` | `/applications` | `student-paths`, `auth-navigation`, `test:migrations` |
| Student A, `?next=` off-site (`//`, `https:`, `\`) | n/a | → `/home` (rejected) | n/a | `student-paths` (/ redirect…) |
| Student B / Student C (other school) | only their own session data; path carries no user, club or school id | same | own rows only (trigger unchanged except href) | **inherited**: `getStudentDashboardData` scoping is unchanged and not re-tested here |
| Expired or invalid platform view-as session | `requireAuth()` throws, as on `/` | same | n/a | **inherited** from `app/page.tsx`; not re-tested |
| Demo cookie + view-as cookie | view-as identity; middleware blocks demo mutations | same | n/a | **inherited**; not re-tested |

Untested cells: 0 for the new entry gates; 3 rows inherited from the homepage are marked above. Mutation-checked: removing the sign-in redirect fails 2 tests; reading dashboard data before the disabled check fails 1.

Second opinion (`authz-reviewer`): no high findings. M1 (branch base predated #127) resolved by fast-forwarding to `2427d3b8`. L1 fixed (disabled check now precedes the `/` redirect) with a test; L2 pinned by test; L3 relabeled above; L4: migration wrapped in BEGIN/COMMIT and `test:migrations` now asserts invoker security, no SET clause and no PUBLIC execute.

Update (same day): E2E against a production build showed Next rewrites a 127.0.0.1/[::1] host to `localhost` in middleware redirects, which dropped host-scoped session cookies (local/CI only; real hostnames unaffected). Middleware now 307s on every other host; loopback-IP requests fall through to `legacyStudentRedirect()` in `app/page.tsx`, whose page redirect keeps the browser's host. Destination is still path-only from `STUDENT_ROUTES`, so no open redirect. Tests: `student-paths` (middleware real host vs loopback; page fallback), `student-paths-e2e` (signed-in, real stack), `application-writing-e2e` (old URL while signed in).

Update (pre-PR review): nextjs-reviewer H1 — profile-less students sent to `/?next=<page>` by `requireCompletedStudentProfile` were redirected straight back (loop). `/` now redirects signed-in visitors only when they have a profile or no `next`; otherwise onboarding runs on `/` and continues to `next` as before. Test: `student-paths` (onboarding hand-off; mutation-checked). Migration reviewer: both trigger functions now `SET search_path = pg_catalog, public`; `test:migrations` asserts it, checks each trigger on its own table, and fires the application trigger to read the stored `/applications` href.

## 2026-11-06 · AUTH-FOCUS · Interview room route and focus frame (branch `ui/focus-frame`)

Resource: the interview room, moved from `/club/[clubId]/workspace?section=recruitment&tool=interviews&interview=1` to `/club/[clubId]/interview` (`app/(focus)/club/[clubId]/interview/page.tsx` → `components/interviews/club-interview-room.tsx` → the unchanged `InterviewWorkspaceView`). Candidate data still comes only from the existing server actions (`getInterviewWorkspace`, `resolveInterviewRoomEntry`, `openInterviewSession`, …), which keep their own checks. The other focus routes only moved into the `(focus)` route group; URLs, pages and their auth are unchanged.

| Actor | Open `/club/x/interview` | Old `?interview=1` URL | Test |
|---|---|---|---|
| Logged-out visitor | deny → `/login?next=/club/x/interview?…` (same room after sign-in) | → new route, then the same sign-in | `focus-frame-e2e` (signed out…), `focus-frame.test` (route rules) |
| Demo (allowed) | fictional demo data, as in the workspace | → new route | `demo-interview-navigation-browser` |
| Student without membership | "Interview room unavailable"; no candidate read | → new route; same | `focus-frame-e2e` (old URL…), `club-interview-recovery` |
| Member without `applications.review` | same as above | same | `club-interview-recovery` (denied) |
| Member of a suspended club | suspended notice; no room | same | `focus-frame.test` (route rules: suspendedAt) |
| Reviewer of club x | room for club x after club selection; Exit and the room's Back return to the filtered list | → new route keeping `interviewTab`, `date`, `roundId`, `applicationId`, `bookingId`, `slotId`, `roomId` | `club-interview-recovery`, `interview-entry`, `interview-entry-browser`, `interview-room-layout` |
| Reviewer of club y opening club x | treated as no membership in x (membership is looked up by the URL's clubId): unavailable notice, no candidate read | same | `focus-frame-e2e` (old URL…: random club id) |

Exit targets: `safeExitHref` accepts only same-site, non-focus paths (no `//`, backslash, scheme or focus route); the stored last product page is re-validated on read (`focus-frame.test`).

## 2026-11-06 · UI-GLASS-1 · Club home member counts (branch `ui/club-home-glass`)

Change: `getClubWorkspaceOverview` (`actions/club-overview.ts`) adds `members: { active, pendingInvitations } | null` — two **counts** (`clubMember.count` for ACTIVE, non-disabled members; `clubInvitation.count` for PENDING, unexpired, unrevoked member invitations: `requestedRole: MEMBER`, purpose MEMBERSHIP or ACCESS_GRANT, `applicationId: null`; owner designations, leader-role grants and offers are not counted, per owner decision). No identities, emails or invitation rows are returned. Gate: `organizationCapabilities(membership)` `canManageMembers || canChangeRoles`, the same gate as `getOrganizationMemberManagement` (the member directory, which already returns every member and invitation in full). Membership comes from `requireClubMembership(clubId)` (validated session), re-checked after the reads as before. Demo mode returns counts computed from the read-only demo store (`lib/workspace-api.ts`).

| Actor | Overview read | `members` counts | Test |
|---|---|---|---|
| Logged-out / expired session | deny (`requireClubMembership` throws) | not queried | **inherited**: `club-workspace.test` (revoked membership rejects) |
| Owner of club X | allow | counts for club X only (`where.clubId`) | `club-home.test` (overview action…), `club-workspace.test` (review-only… owner) |
| Leader with `members.manage` or `leaders.manage` | allow | counts | `club-home.test` (leaders.manage) |
| Member without member-directory access (plain, reviewer, meetings/tasks manager) | allow (existing subset) | `null`, and neither count is queried | `club-home.test`, `club-workspace.test` (reviewer: `queries.members` undefined) |
| Leader of club Y requesting club X | deny (no membership in X) | not queried | **inherited**: `club-workspace.test` (`id !== clubId` → Denied) |
| Membership revoked between reads | throws "Workspace access changed" (existing post-read recheck) | discarded | **untested for the overview** (pre-existing code; the same recheck is tested for the review queue in `operational-dashboards.test`) |
| Demo | demo store counts only; no server read, no writes | demo counts | `club-home-browser.test` fixture is isolated; demo adapter typed against the action |

Untested cells: 0 for the new counts; 1 pre-existing recheck cell untested; 2 inherited rows marked. `pnpm run test:migrations`: 71 migrations, 85 RLS tables (unchanged; no schema change). Not run against disposable Postgres: the change adds two club-scoped counts behind an existing gate, proven with recorded query shapes.

## 2026-11-07 · PUBLIC-SITE-1 · Signed-out Explore and link previews (branch `ui/public-site-cleanup`)

Changes: (1) signed-out `/explore` renders a Server Component from the existing public projection `getClubDirectory()` (`actions/club-directory.ts`, explicit public fields; `isDiscoverable`, `suspendedAt: null`), filtered to claimed database clubs and projected to card fields only (`lib/public-explore.ts`: id, name, logo text/url/colour, logo presentation keys, category, tagline, applications open, deadline). Search is a GET form evaluated on the server over that projection; no search key or club list is sent to the browser. (2) `lib/public-link-preview.ts` adds two signed-out reads: invitation preview (club name + offered role for a PENDING, unexpired, unanswered, unrevoked invitation of an unsuspended club; selects only `requestedRole`, `schoolIdentityId`, `club.name`) and club link preview (`club.name` of an unsuspended club, the same field public SEO already exposes). (3) `/invitations`, `/club-access`, `/club-claims` layouts become `optional`; each page still runs its existing identity checks for any signed-in session. Accept, claim and access edits are unchanged.

| Actor | Public Explore | Invitation preview `/invitations/[id]` | Club link preview `/club-access`, `/club-claims` | Test |
|---|---|---|---|---|
| Logged-out visitor | allow: claimed, discoverable, unsuspended clubs; card fields only; Apply/Follow → `/login?next=/club/<id>` | allow: club name + role only for a valid pending link; unknown, expired, revoked, answered, suspended-club and malformed ids all return the same "isn't valid" card (no existence or reason leak); no email, inviter, identity | allow: club name; editor data (`getClubAccess`) and claims are never read | `public-entry-points.test` (projection keys, unclaimed/preview excluded; preview where/select; forbidden mocks prove no identity or access read) |
| Expired session | treated as logged out (no `getSessionUser` user) | same as logged out | same | inherited: `getSessionUser` verification (`auth-session` tests) |
| Student A (signed in) | existing student Explore (`StudentWorkspacePage`, unchanged) | existing flow: `requireAuth({verifyEmail})`, completed profile, school identity match; invitation for someone else → "Invitation unavailable" | existing editor/claim flow | inherited: `invitations-*`, `club-access*`, `club-claims*` tests |
| Student C (other school) | same public projection (UVA clubs only exist today) | existing identity match denies | existing | inherited |
| Platform admin view-as | not public: platform cookie forces `requireAuth()` | unchanged | unchanged | inherited |
| Demo | unchanged demo Explore | unchanged | unchanged | inherited |

Untested cells: 0 new. The link-holder disclosure (club name and role to anyone holding a valid invitation id, a 122-bit UUID sent by email) is an owner decision recorded in the PUBLIC-SITE-1 report. `pnpm run test:migrations` unchanged (no schema change).

Update 2026-11-07 (owner decision): Explore stays private. The signed-out Explore view, `lib/public-explore.ts` and the `signedOut` render prop were removed before merge; signed-out `/explore` redirects to `/login?next=/explore` as on main. The Public Explore column above no longer applies. `getPublicClub` now returns the public view of marketing (`presentPublicMarketing`) for the club page, Explore's profile view and `/api/workspace` "publicClub" (`admin-clubs.test`).

## 2026-11-08 · SHELL-1 · Overview views and the persistent shell (branch `ui/shell-persistence-and-dashboard-split`)

Changes: `getClubWorkspaceOverview(clubId, view)` (`actions/club-overview.ts`) takes `view` ∈ `all | club | recruiting | strip` (zod enum; `/api/workspace` accepts `[clubId]` or `[clubId, view]`). A view only **skips** queries; every query that runs keeps its existing gate. New fields: `operations.teamTasks` (per task: title, due, outstanding count; `tasks.manage`, never per person), `operations.rounds[].reviewed` (inside the existing rounds query and its `read` gate), `members.recent` (30-day count, member-directory gate). Part 1 moved routes into `app/(workspace)`: `AuthenticatedPageLayout` keeps each route's rule (now a gate only) and `workspaceFrame()` only picks the chrome; pages keep `requireAuth` / `requireClubPermission` / `requirePlatformAdmin`.

| Actor | Overview any view | `teamTasks` | `rounds[].reviewed` | `members.recent` | Test |
|---|---|---|---|---|---|
| Logged-out / expired session | deny (401/403) | not queried | not queried | not queried | `overview-view-authz-e2e` (signed out, club + strip) |
| Owner of club X | allow, every view | listed (club/all views) | counts | counts | `overview-view-authz-e2e` (5 views 200), `club-home.test` (view scoping, members) |
| Plain member of X | allow | `[]`, no `clubTask` query | `[]`, no raw query | `null`, not queried | `club-home.test` (authz: new fields keep their gates, all 4 views) |
| Reviewer of X | allow | `[]` | counts (existing rounds gate) | `null` | `club-home.test`, `operational-dashboards.test` |
| Leader of club Y requesting X | deny | not queried | not queried | not queried | `overview-view-authz-e2e` (other club, 3 views) |
| Unknown `view` value | 400 at the route, throws in the action | — | — | — | `overview-view-authz-e2e`, `club-home.test` (`'everything'` rejects) |
| Membership revoked between reads | existing post-read recheck throws | discarded | discarded | discarded | untested for the overview (pre-existing, unchanged) |
| Demo | demo store only; adapter ignores `view`; no server read | demo per-task list | demo counts | 0 | `club-home-browser.test` fixture (isolated) |

Shell (Part 1): signed-out on a required route → the route's gate redirects/denies (`settings-navigation.test`); the client shell derives the rail from the account's own memberships (`workspace-shell.test`: no leader rail for a club without workspace access, suspended club → personal rail); access loss still runs the existing `router.replace` reconciliation (unchanged code in `ProductShell`).

Untested cells: 0 new; 1 pre-existing recheck cell untested (unchanged). `pnpm run test:migrations`: see validation-report (no schema change).

## 2026-11-09 · CLUB-SHORTNAME-1 · Club short name (branch `feature/club-short-name`, local only)

Changes: nullable `Club.shortName` (migration `20261109120000_club_short_name`, CHECK `Club_shortName_format`). Written only through the existing `updateClubSettings` (`club.settings` at request and inside the write transaction, revision compare now includes `shortName`, unchanged `club.settings.update` audit) and the existing platform-admin club editor (`requirePlatformAdmin` unchanged; its `editable` projection now includes `shortName` so an admin save keeps it and its version check sees a concurrent change). Read through `accountClubSelect`: the signed-in user's own active memberships (workspace pill) and the clubs on their own applications (RSC bootstrap, `/api/users/me`). Not indexed, not on public pages, not in the club switcher or phone account menu. Not private data: a club-chosen display label.

| Actor | Write `shortName` | Read in shell | Test |
|---|---|---|---|
| Logged-out / expired session | deny (`requireClubPermission` throws before any read) | n/a | existing `club-marketing.test` (denied publish writes 0) |
| Leader of X with `club.settings` | allow; trimmed, 2–8 `[A-Za-z0-9& -]`, empty → `null`; audit row | own club | `club-short-name.test` (save, clear, reject, audit, both capability checks) |
| Member of X without `club.settings` | deny, 0 writes | own club (via membership) | `club-short-name.test` (denied leader writes nothing) |
| Leader of club Y sending X's id | deny: both checks use `data.clubId` and the update uses the same id | n/a | mocked denial only (`club-short-name.test`, `club-marketing.test`); no real cross-club membership run, so **untested** with real memberships |
| Concurrent editor with a stale snapshot | conflict error, 0 writes | — | `club-short-name.test` (revision check includes shortName; a pre-deploy snapshot without the key still detects other edits and cannot be used to overwrite a concurrent shortName change) |
| Direct SQL / other writer bypassing zod | rejected by `Club_shortName_format` | — | `club-short-name.test` (PGlite, all migrations, as non-superuser table owner `outclass_production_app`) |
| Suspended club / expired admin impersonation | deny (inherited `assertClubOperational`, `clubWriteTransaction`) | — | inherited, existing `club-suspension.test` |
| Platform admin | allow via existing admin club editor; keeps shortName on other edits; conflict on concurrent change | — | `admin-clubs.test` (new: short name kept, concurrent change → "Club changed") |
| Demo | demo store only (`Object.assign` on demo club); no server write | demo club | existing demo isolation (`demo-public-boundary.test`) |

Untested cells: 1 (cross-club write with a real membership in Y; covered by mocked denial and code review). Applicants also read the shortName of clubs they applied to; it is a public display label, not private data. `pnpm run test:migrations`: see validation-report.

## 2026-11-06 · AUTH-TURNSTILE · Bot checks on signed-out writes (branch `security/turnstile`)

Resource: Supabase Auth email-sending and password operations, and school-request rows. No new data access; this adds a precondition. Enforcement: Supabase Auth Bot and Abuse Protection (owner setting) for Auth; `verifyTurnstile` for `/api/school-requests`.

| Actor | Signup / resend / code request / password sign-in / recovery email / Admin password | School request | Test |
|---|---|---|---|
| Visitor with a fresh token for any action | allow (token passed as `captchaToken`) | allow only if the token's action is `school-request` | `turnstile.test` (signup passes token; action mismatch rejected) |
| Visitor or script without a token, with a spent token, or calling Supabase Auth directly | deny by Supabase once enforcement is on; message "security check expired" | deny before storage | `turnstile.test` (captcha_failed mapping; missing/reused/mismatched) |
| Any caller when keys are unset | unchanged | unchanged | `turnstile.test` (unconfigured skip; params unchanged) |
| Signed-in account settings reset | same as recovery (token required) | n/a | `turnstile.test` (widget present) |
| Admin view or Demo | unchanged existing denials | unchanged | existing tests |
## 2026-11-06 · AUTH-OUTLOOK · Outlook busy-time lookup (branch `scheduling/outlook-busy`)
Resource: the requester's own Microsoft calendar (start, end, showAs, isCancelled, isAllDay for one week) and their own availability editor. No OutClass data is read or written by the routes; edits go through the existing availability actions.
| Actor | GET /api/calendar/outlook/start | GET /api/calendar/outlook/callback | Test |
| Signed-in account | allow; cookie binds state, PKCE verifier, week, nonce, account ID for 10 min | allow only with matching state and the same account; cookie cleared on every response | `outlook-busy.test` (routes) |
| Signed out | popup message "sign-in expired", no redirect | same | `outlook-busy.test` (session before requireAuth) |
| Admin view or Demo | deny (popup message) | deny | `outlook-busy.test` (routes) |
| Attacker page / other origin | cannot receive results: postMessage targets the site origin; editor accepts only its own popup, nonce and week | attacker code cannot be injected: state and PKCE verifier are in the victim's httpOnly cookie | `outlook-busy.test` (popup escaping, widget checks) |
| Account in another Microsoft tenant | refused by Microsoft: single required tenant | n/a | `outlook-busy.test` (config refuses common/organizations) |
| Unconfigured deployment | 404 popup message; button hidden | 404 | `outlook-busy.test` (config) |
## 2026-11-10 · S1-1 · Per-club pilot feature switches (branch `feature/club-feature-switches`)
Resource: `Club.features` (JSON switches). Written only by `setAdminClubFeature` in `actions/admin-clubs.ts`; read on the server by `clubHasFeature` (`utils/club-features.ts`). No client-supplied switch state is trusted; NULL, malformed and unknown keys read as off.
| Actor | Read switches (admin editor) | Change a switch | Test |
|---|---|---|---|
| Platform admin, MFA aal2, fresh elevation, live session | allow | allow, under `FOR UPDATE` + `authorizeAdminTransaction`, compare-and-set on `expected`, audit `platform.club.feature` with reason | `club-features.test` |
| Platform admin in view-as (impersonation) session | deny (`requirePlatformAdmin`) | deny, nothing written | `club-features.test` (real guard, view cookie) |
| Signed-in non-admin, club leader of the club, student | deny | deny, nothing written | `club-features.test` (guard throws AdminAccessError) |
| Logged-out visitor / expired session | deny (`requireAuth`) | deny | existing `platform-admin.test` |
| Feature code at request time | reads via `clubHasFeature` only | n/a | `club-features.test` |
## 2026-11-11 · S1-2 · CSV exports gated by the `csvExport` pilot switch (branch `feature/csv-export-gate`)
Resource: `GET /api/club-exports` (applicants, roster, attendance, RSVPs). Unchanged: request-time `requireClubPermission` and in-snapshot `authorizeClubTransaction` with `clubExportPermissions`, club scoping in every builder, CSV formula neutralizing, one `club.export.<kind>` audit row per export, support view-as audit. New: after both capability checks, `clubHasFeature(tx, clubId, "csvExport")` in the same RepeatableRead snapshot; the switch defaults off (S1-1 registry). UI: `ClubExportLink` reads the switch from the signed-in account's own active memberships (`accountMembershipClubSelect`, display only) and shows a one-line note instead of the link while off.
| Actor | Feature on | Feature off | Test |
|---|---|---|---|
| Leader with the kind's capability (incl. owner) | allow, audited | 403 "CSV export is not enabled for this club.", no rows read, no audit | `club-exports.test` (each kind), `club-exports-native.test` |
| Platform admin in view-as as such a leader | allow, club audit + `platform.impersonation.club-export.<kind>` | 403, no audits | `club-exports.test` |
| Leader of a suspended club | allow (`allowSuspendedRead` at both checks) | 403 | `club-exports.test` |
| Member without the capability, other club's leader, removed member | 403 "Export unavailable" (switch never read, so its state is not revealed) | same | `club-exports.test` |
| Logged-out visitor | redirect/deny (`requireClubPermission`) | same | existing |
| UI | link shown | note shown to capable leaders; nothing for others, demo, or before the account loads | `club-exports.test` (render) |
## 2026-11-12 · PROFILE-PHONE-1 · Applicant phone number (branch `profile/applicant-phone`)
Resource: `StudentProfile.phone`. Written only by its owner (`upsertStudentProfile`, `updateStudentProfileSection` section `contact`; identity from the session). Read paths for other people (APPLICANT-CONTACT-SCOPE, one rule in `lib/offer-phone.ts`): pipeline detail (`offerPhone`, top level, outside the recruiter profile) and the Decisions export. Saved decisions carry no number. `recruitmentProfile` omits it by type, so list, summary, voting, interview, search, roster and view-as projections cannot carry it.
| Actor | Read another student's phone | Test |
|---|---|---|
| Member with `decisions.manage` + `applicants.identify` (incl. owner), acceptance sent and not withdrawn, identified round | allow | `applicant-phone.test`, `offer-phone-native.test` |
| Same member, any other status, a saved decision, an acceptance not sent yet, a reversed acceptance or a withdrawn offer | deny (null) | `applicant-phone.test`, `offer-phone-native.test` |
| Same member, anonymous-review round; own application; recused from the applicant | deny (null) | `applicant-phone.test`, `offer-phone-native.test` |
| Reviewer, interviewer, `decisions.view`, `recruitment.manage` without `decisions.manage`, removed or suspended member | deny (null; staged list refuses outright) | `applicant-phone.test`, `offer-phone-native.test` |
| Leader of another club | deny (club-scoped reads; `requireClubPermission` + `authorizeClubTransaction`) | existing `authorization.test`, `profile-field-authz.test`; `offer-phone-native.test` |
| Platform admin view-as | deny (explicit column select without phone) | `applicant-phone.test` (source) |
| Browser roles via PostgREST | deny (no table privilege; unchanged by the migration) | `student-profile-phone-migration.test`, `test:migrations` |
| Logged-out visitor | deny (`requireAuth`) | existing |
Untested cells: a second-club leader against the two new fields on a running stack (covered by code scoping only); include in the next attacker pass.

## 2026-11-16 · AVAIL-REQUIRED · Required weekly availability and "Find a meeting time" (branch `feature/availability-required`)

Resources: the caller's own `UserAvailability` (requirement gate and completion) and a club's active members' saved availability, projected to per-start-time free counts and, for one chosen time, names in free / busy / no-availability groups (no contact details, no member's full week). Reads: `getMeetingTimePlanner`, `getMeetingTimeRoster` (workspace read kinds `meetingPlanner`, `meetingPlannerRoster`). Write: `completeAvailabilityRequirement` (own account; declaration is an audit row).

| Actor | Workspace gate | Complete requirement | Planner heatmap / roster | Test |
|---|---|---|---|---|
| Student of any school with a profile, no saved time | ask (rendered on the server in place of the workspace) | own row only; empty week needs explicit choice; one declaration per account | n/a | `availability-requirement.test` |
| Alumni, active platform admin, disabled account | pass (exempt) | n/a | n/a | same |
| Signed in, no student profile yet | pass (pages send it to the signup wizard first; asked once the profile exists) | own row only | n/a | same, `onboarding-e2e` scenario A |
| Demo Mode (requireAuth's cookie test), support session validated by `platformViewSession()` | pass | refused in a support session | n/a | same |
| Signed-in student with a forged or invalid view-as cookie | ask | own row only | n/a | same |
| Member with `meetings.manage`, operational club | n/a | n/a | allow (active, enabled members of that club only; this week through 8 weeks ahead; roster 30 reads / min per leader and club) | same |
| Member without `meetings.manage`, alumni member, leader of another club (same school or another school) | n/a | n/a | deny "Club access denied" | same |
| Leader of a suspended club | n/a | n/a | deny `CLUB_SUSPENDED` | same |
Responses: heatmap = counts only; roster = names only (no emails, user or member ids, phones). Repeated roster reads can still reveal one member's week for planned weeks; the week window and rate limit bound that, by the owner's choice to show names per time.

## 2026-11-16 · VOTING-OPEN-ELECTORATE-1 · Live voting voters join instead of being picked (branch `voting/open-electorate`)

Resource: live voting session roster (`VotingParticipant`), ballots (`VotingBallot`) and the threshold electorate snapshot (`VotingBallotRule`). Sessions created or edited from now on carry `presentationOptions.electorate = "OPEN"`; sessions without it keep their saved voter list. Voter = current (`ACTIVE`, non-alumni) member of the session's club on an enabled account with `applications.review` + `decisions.vote` (+ `applicants.identify` in identified rounds), and no graduated profile. Membership is per club and each club belongs to one school, so the club check is the school check.

| Actor | Join (open) | Ballot | Room read | Counted in "all eligible" | Test |
|---|---|---|---|---|---|
| Voting member who joined (any time, incl. after start) | allow | allow from the applicant on screen onward | allow | yes, snapshotted as each ballot closes | `tests/voting-open-electorate.test.cjs` (late joiners…, all eligible…) |
| Voting member, not joined | allow | deny `JOIN_REQUIRED` | allow (may join) | no | `tests/voting-ballot-privacy.test.cjs`, `tests/voting-open-electorate.test.cjs` |
| The applicant on their own slide (a voting member) | allow | deny `OWN_APPLICATION` | allow (own slide; interview evidence and observations already withheld from self) | no | `tests/voting-open-electorate.test.cjs` (no one votes on their own application) |
| Alumni (membership `alumniSince` or graduated profile) | deny | deny | deny / DENIED | no | `tests/voting-open-electorate.test.cjs` (join eligibility) |
| Member without `decisions.vote` | deny | deny | deny | no | same; `tests/voting-room-foundation.test.cjs` |
| Disabled account | deny | deny | deny | no | same |
| Other club / other school / applicant-only account | deny (generic DENIED) | deny | deny | no | same; `tests/voting-room-native.test.cjs` (applicant, outsider) |
| Legacy session, member not on the saved list | deny | deny | deny unless observer | n/a (legacy remove-only resolution) | `tests/voting-open-electorate.test.cjs` (saved voter list) |
| Database (any client) | roster row after start only for open sessions, only as a join, same club, never after completion; join time immutable | unchanged | n/a | closing snapshot names only joined members, rule unchanged, reason required, only while open | `tests/voting-open-electorate-migration.test.cjs` |

Review follow-up (2026-11-17), same resource: the applicant on screen is also refused their own slide, tally, rule result, outcome (unless leading) and hand-raise; the applicant display refuses voting slides and setup previews of your own application; recused members don't count for that applicant in open sessions; support (impersonation) sessions cannot join, vote or raise a hand; non-leaders in anonymous rounds see the uncorrected room count. Tests: `tests/voting-open-electorate.test.cjs` (5 new cases), `tests/voting-display-snapshot.test.cjs`.

## 2026-11-18 · MOBILE-1 · Native app API, door mode, native push (branch `mobile/app-build`, not merged)

Resource: `app/api/mobile/v1/[operation]` and `app/api/mobile/v1/media/[kind]`. The boundary authenticates a Supabase bearer token with the cookie session's own checks (`utils/auth.ts` `verifiedSessionState`) and then calls an existing Server Action, loader or media handler, which authorizes as it does for the web. New authorization code exists only in `actions/check-in-pass.ts` (door mode) and the native-device functions of `actions/push-subscriptions.ts`.

Evidence: `scripts/staging/api-authz.cjs` (live HTTP against the production build on staging, 82 checks, 0 failed, 2026-11-18); `tests/check-in-pass.test.cjs`, `tests/native-push.test.cjs`; reviewer findings and fixes in `validation-report.md`.

| Actor | Any operation | Own records (applications, letters, offers, schedule, profile, inbox) | Leader operations (overview parts, pipeline, attendance, issue check-in, announce, vote command) | Door scan (`checkInPass.scan`) | Own pass (`checkInPass.issue`) | Private media | Test |
|---|---|---|---|---|---|---|---|
| No token | 401; public directory and public event board answer as signed out | deny | deny | deny | deny | 401 | matrix "signed out", "signed-out write" |
| Forged or truncated token | 401 | deny | deny | deny | deny | 401 | matrix "forged token" |
| Bearer plus a browser session, Demo or support cookie | 403 `UNSUPPORTED_SESSION` before any action | deny | deny | deny | deny | 403 | matrix "bearer plus a browser session cookie", "demo cookie refused" |
| Student (member, no permissions) | allow own | allow | deny (403/422); club home parts for recruiting come back empty | deny 403 | allow, 45 s, single use | own photo and resume only | matrix sections 2, 3, 5 |
| Another account (cross-user) | — | "no letter" (null), schedule and offer refused | — | — | — | guessed paths 403/404 | matrix "cross-user …", "media: another account …" |
| Leader of the club | allow | own only | allow | allow in own club for a meeting of that club inside the attendance window | allow | applicant media only with the web handlers' context checks | matrix "leader of the club" |
| Leader, another club (cross-club) | — | — | deny 403/404 | deny 403; meeting not in the club 404 | — | deny | matrix "leader, in a club they do not lead", "door scan in a club…" |
| Alumni (read-only) | reads allow | reads allow | deny | deny | deny 403 `ALUMNI_ACCOUNT` | own | matrix section 4 |
| Support (view-as) session | refused at the boundary (cookie) | — | — | refused in the action | refused in the action | refused | `tests/check-in-pass.test.cjs` (source), boundary check |
| Database (anon / authenticated roles) | `MeetingCheckInPass`: no privileges, RLS on; `WebPushSubscription` unchanged | | | | | | `tests/check-in-pass.test.cjs`, `tests/native-push.test.cjs` |

Untested cells (carried to docs/mobile/FINAL_REPORT.md): cross-school (staging has one school); the `not-eligible` door answer and name withholding in anonymous review against live data; two concurrent scans of one pass from two clubs (fixed by claim-by-delete, not yet raced on PostgreSQL); maintenance mode on a mobile write; `voting.command` reached past input validation by a non-leader; revoked-member mid-session on the voting and interview operations.

## 2026-11-18 · MULTISCHOOL-DIRECTORY-SCOPE-1 · Public listings scoped to the viewer's school (branch `multischool/directory-scope`)

Resource: public club directory and Explore (`getClubDirectory`), club pages and their metadata/share cards (`getPublicClub`, `getPublicClubSeo`, `loadClubShareProfile`), Typesense club search (`searchPublicClubIds`) and account search (`searchWorkspace` clubs), campus events board and shared event links (`getPublicCorkboard`, `getDefaultPublicCorkboard`, `getPublicCampusEvent`), saved clubs (`getCorkboard`, `setCorkboardClub`), student calendar and meeting list public branch (`getStudentDashboardData`, `listMeetings`), sitemap, launch-club strip. School = `utils/school-scope.ts` `resolveViewerSchool()`: signed-in account's verified `SchoolIdentity` school, else the active school claiming its email domain (`SchoolIdentifierType.emailDomain`), else the `<key>.out-class.net` host's school (inactive school: empty scope), else the launch school (`school-uva`). Support sessions use the target account. Nothing is read from client input.

| Actor | Directory / Explore list | Club page by id or slug | Search (DB + Typesense) | Events board / event link | Save club | Sitemap | Test |
|---|---|---|---|---|---|---|---|
| Student at school A (signed in, any host) | allow, A's clubs only | allow A; deny B (404, no title/description/share card) | A only; B hits dropped in query and on each hit, IDs re-validated in DB | A's events only; `clubId` of B returns nothing; B event link resolves to "Events" | A only; B refused "no longer available" | n/a | `tests/school-directory-scope.test.cjs` (uva × 4 cases) |
| Student at school C (second school) | allow, C's clubs only | deny A (404) | C only | C only | C only | n/a | same (tech × 4 cases) |
| Logged-out visitor, main domain | launch school only (unchanged behaviour) | launch school only | launch school only | launch school only | n/a (sign-in required) | launch school clubs at www | same; resolver precedence case |
| Logged-out visitor, `<key>.out-class.net` | that school only; inactive school: nothing | that school only | that school only | that school only | n/a | that school's clubs at its origin | same (sitemap tech case, host cases) |
| Student of A on B's host | A (identity wins over host) | A only | A only | A only | A only | n/a | same (resolver precedence) |
| Support session (platform admin viewing as target) | target's school | target's school | target's school | target's school | refused upstream as before | n/a | same (support session case) |
| Forged host / preview host / nested subdomain | launch school (no school named) | launch school | launch school | launch school | n/a | www | same (school hosts case) |

Untested cells: none at unit level; the cross-school cells are not yet proven against disposable Postgres (no Docker on this machine) — CI disposable-integration must confirm. Direct RSVP/save-event by a known event id of another school is not a listing and was left unchanged (follow-up).

Review follow-up (2026-11-18), same resource:
- **Shared-cache responses are host-scoped, never viewer-scoped.** Club share cards (`loadClubShareProfile`, OG/Twitter images, `public, s-maxage=3600`), the share-card fallback, the sitemap (`force-dynamic`) and public club images (`/api/club-assets`, `s-maxage=300`) use `resolveHostSchool()`. A school host serves only its own clubs' images. The shared main domain keeps serving every school's images, because every school's signed-in students and platform admins use it and those bytes are public.
- **Per-request responses are viewer-scoped.** Page metadata (`getPublicClubSeo`, `getPublicCampusEvent`) belongs to dynamic pages that read cookies, so it is never shared-cached.
- **Invalid support sessions.** An invalid view-as cookie falls back to the signed-in account's school, never to the host.
- **By-id refusals.** These now refuse another school's id: `getMeeting`, `clubLinkPreview`, public `/api/event-flyers` (private, no-store), RSVP (`going: true`) and save-event (`saved: true`). Cancelling an existing RSVP and removing a saved event stay allowed.
- **Tests.** `tests/school-directory-scope.test.cjs`: the share-card host-only case, fallback card text, the sitemap dynamic case, by-id refusals for both schools, the club images host case, and the junk view-cookie case.

## 2026-11-23 · UI-SAVE-ASSIGN-ME · "Assign me" on applicant grading (branch `ui/save-and-assign-me`)

Resource: `InterviewPanelAssignment` (per applicant and round), written only by the existing audited `setInterviewPanelAssignment` (`actions/organization-members.ts`, audit `interview.panel.change`). Assign me is that call with the actor's own member id; no new grant path. Scope comes from the session (`requireAuth` → `clubMember` by `userId_clubId`); the client-supplied club, application, round and member ids are re-checked against that club. Two additions apply only when the target is the actor: an active recusal refuses the grant, and no assignment notice is sent to yourself.

| Actor | Assign self (create grant) | Then grade (open interview / canEvaluate) | Notification | Test |
|---|---|---|---|---|
| Active owner, identified round | allow, audited | allow | none to self; assigning others still notifies them | `tests/interview-assign-me.test.cjs` cases 1–2 |
| Member with review only (non-manager) | deny "Member management access denied" | deny (no grant) | none | same, case 3 |
| Non-owner with members/leaders/interviews.manage | deny "Only an active owner…" | deny | none | same, case 3 |
| Owner recused from this applicant | deny (recusal message), no audit | deny | none | same, case 4 |
| Graduate kept as owner (handOverOnly) | deny | deny | none | same, case 5 |
| Graduated leader (non-owner) | deny | deny | none | same, case 5 |
| Owner, anonymous-review round | deny "Active identified reviewer…" | n/a (anonymous grading unchanged) | none | same, case 6 |
| Owner of a suspended club | deny `CLUB_SUSPENDED` | deny | none | same, case 6 |
| Leader of another club (no membership here) | deny | deny | none | same, case 8 |
| Logged-out / expired session | deny at `requireAuth` | deny | none | existing `requireAuth` contract (not re-tested here) |

Untested cells: none at unit level (fake-transaction harness). Not proven against disposable Postgres (no Docker on this machine): CI disposable-integration must confirm. UI visibility (owners only, identified round, not own application, not already gradable) is a convenience, not the boundary.

## 2026-12-15 · O-07 · Application receipt read (branch `test/application-receipt`)

Resource: `getApplicationReceipt({ clubId })` (`actions/applications.ts`), a new read of the caller's own application: its status and a receipt (application id, server time, a SHA-256 digest of the stored answers). It returns no answer text. Scope comes from the session (`requireAuth` → `currentApplication(prisma, user.id, clubId)`); the only input is a club id, validated by the same schema as save and submit. Save and submit now also return a receipt of what they stored; their own checks are unchanged.

| Actor | Read a receipt for a club | Test |
|---|---|---|
| Student with an application to that club | allow: own status and receipt | `tests/application-receipt-e2e.test.cjs` test 1 (real Auth and PostgreSQL) |
| Student with no application to that club | allow, empty: status and receipt null | same, test 1 |
| Another student (an application exists for someone else) | allow, empty: status and receipt null, nothing of the other application | same, test 1 |
| Logged-out / expired session | deny at `requireAuth` | existing `requireAuth` contract (not re-tested here) |

Untested cells: none on the P0 path. The form treats a receipt as a confirmation only when its application id is the one on screen.
## 2026-12-17 · DECISION-SHEET · Decision sheet download and upload (branch `recruiting/decision-sheet`)
Resources: `GET /api/club-exports?kind=decision-sheet` (download) and `previewDecisionSheet` / `confirmDecisionSheet` (actions/decision-sheet.ts, upload). Download needs `data.export` + `decisions.manage` + `applicants.identify`; upload needs `decisions.manage` + `applicants.identify` (the staging capability, `decideCaps`). Both need the club's `csvExport` switch, read on the server. Upload writes staged decisions (same rules as `stageDecision`) and, for a note, an additional observation; nothing is sent.
| Actor / case | Download | Upload preview | Upload confirm | Test |
|---|---|---|---|---|
| Owner, or member with the listed capabilities | allow, audited `club.export.decision-sheet` | allow, reads only | stages ready rows, audited per row + `recruitment.decision-sheet.import` | `decision-sheet.test`, `decision-sheet-native.test` |
| Member without them / other club's leader | 403 | refused at `requireClubPermission`, nothing read | same | `decision-sheet.test`, `decision-sheet-native.test` |
| `csvExport` off | 403 | refused, nothing staged | refused | `decision-sheet.test` |
| Applicant in a blind round | OutClass ID + anonymous label only, no computing ID | matched by OutClass ID only; a computing ID never matches; no note saved | staged by OutClass ID; no note | `decision-sheet.test`, `decision-sheet-native.test` |
| Importer's own application / recused applicant | row exported | `NOT_ALLOWED`, not staged, no note | same | `decision-sheet.test` |
| Final decision (Accepted / Not selected) | not exported | `FINAL`, not staged | same | `decision-sheet.test`, native |
| Another club's OutClass ID | never exported (club-scoped query) | `NOT_FOUND` | same | `decision-sheet-native.test` |
| Applicant changed between preview and confirm | n/a | n/a | refused, nothing staged (plan key) | `decision-sheet.test`, native |
| Note without “Review applications” or outside a cycle | n/a | warning, outcome still staged | outcome staged, no observation | `decision-sheet.test` |
## 2026-12-17 · EXPORTS-P3 · Answers and voting-results exports (branch `exports/answers-and-votes`)
Resource: `GET /api/club-exports?kind=answers` (optional `roundId`) and `?kind=voting-results` (optional `sessionId`). Answers need `data.export` + `recruitment.manage` + `applicants.identify` (as the applicant export); voting results need `data.export` + `decisions.manage` + `applicants.identify`. Both need the club's `csvExport` switch, read on the server; both audited (`club.export.answers`, `club.export.voting-results`).
| Case | Answers | Voting results | Test |
|---|---|---|---|
| Member without the listed capabilities / a voter / another club | 403, nothing read | 403; another club's session id yields no rows | `answers-voting-exports.test`, `answers-voting-exports-native.test` |
| Applicant in a blind round | anonymous label, no computing ID, **no answers**, only the manager-reviewed anonymous summary (same as `anonymousApplication`) | anonymous label | both |
| Member recused from an applicant | row and name kept, answers blank (as the pipeline detail) | n/a | `answers-voting-exports.test` |
| Follow-up question the applicant can no longer see | left out (`visibleQuestionIds`) | n/a | `answers-voting-exports.test` |
| Uploaded document | "Uploaded file (open in OutClass)", never the storage path or a link | n/a | both |
| Ballots | n/a | counts only, and only once that applicant's ballot closed or the session ended; the query reads `decision` alone, never `memberId` | both |
| (review fix) Board (legacy) session | n/a | outcomes from the session's rule or the leader's override once the pass completes; no per-choice counts, as on its screens | `answers-voting-exports.test`, native |
| (review fix) Exporter is an applicant in the session | n/a | own row: never counts; no outcome unless they lead the session (`getLiveVotingRoom`) | `answers-voting-exports.test` |

## 2026-12-18 · EXPORTS-MULTI · Several exports in one workbook (branch `exports/workbook`)
Resource: `GET /api/club-exports?format=xlsx&kinds=<kind,…>` (optional `roundId`, applied only to kinds that take a round). Authorization is the union of every chosen kind's `clubExportPermissions`, asked once at the request and again inside the snapshot; if the member lacks any one kind's permissions the whole request is refused (403, no rows, no audit). Same `csvExport` switch, same builders (so the same blind-round, recusal, hidden-question and own-application masking), one audit row `club.export.workbook` `{ kinds, rows, roundId? }`, support view-as audited. Counts as one export against the shared 10-per-10-minutes limit. Separate CSVs from the picker are ordinary single exports.

## 2026-12-19 · SCHEDULE-IMPORT · Interview schedule import (branch `interviews/schedule-import`)
Resources: `actions/interview-schedule.ts` (preview, save, getPending, approve, discard) and the `interview-schedule` export. All need `interviews.import` + `applicants.identify` (export also `data.export`), checked by requireClubPermission and again in the transaction, plus the club's `csvExport` switch. InterviewScheduleImport is server-only (RLS on; anon/authenticated revoked; runtime SELECT/INSERT/UPDATE, no DELETE). Panel access stays owner-approved: approve sets `panelApprovedBy` only when the approver has `interviewCapabilities().manageGrants`; a non-owner's rows never join an owner-approved room and new rooms wait for `approveInterviewRoomPanel`. Conflict messages describe only this club's calendar. Discarding or replacing someone else's pending schedule writes one UserNotification to its uploader in the same transaction (in OutClass only; its queued email is suppressed), only while the uploader is still an active member of that club; the notice carries the actor's name and the uploader's own filename, nothing from the file.
Update 2026-12-21 (SCHEDULE-MOVE-IN-PLACE, owner request): an applicant already in an owner-approved imported room may be moved to a new time in it by any approver, when round, room name, location and panel are all unchanged. The same people keep access to the same applicant, so nobody gains any. A time in the room for which an owner published its own panel (`panelScheduleVersionId`) counts as a different panel, for the time left and the time joined. New applicants, and moves to a different room or panel, still never join an owner-approved room without an owner. Queued "time changed" emails and pushes to interviewers recheck current access, like assignment notices. Test: `interview-schedule-native.test` steps 7 to 8.

## 2026-12-18 · EXPORTS-WORKBOOK-LAYOUT · Readable workbook: shared applicant columns and a Summary tab (branch `claude/eager-albattani-jixwp0`)
Resource: `GET /api/club-exports?format=xlsx&kinds=<kind,…>` only. Permissions, the `csvExport` switch, the all-or-nothing check, the audit row and the rate limit are unchanged, and so is every single-kind CSV (header and rows). What is new in the workbook (owner decision Dec 18, 2026): the four applicant tabs start with Last name, First name, Computing ID, Email, Round, Status, Outcome. So the Answers, Decision sheet and Voting results tabs gain Email, and Voting results also gains Computing ID, the applicant's current round and status. These values come from the same `pipelineSummaryProjection` each builder already used for the row.

| Case | Result | Test |
| --- | --- | --- |
| Identified applicant, exporter holds `applicants.identify` (every applicant kind requires it) | name, computing ID and email filled; the projection already gives this member the email on screen | `club-export-workbook.test` |
| Blind (anonymous-review) round | anonymous label only; computing ID and email blank on every tab; real name nowhere in the file | `club-export-workbook.test` |
| Exporter's own application in Voting results, not leading the session | Status and Outcome blank; counted as "Not shown" in the Summary | `club-export-workbook.test` |
| Summary tab | counted only from the rows of one ticked tab (Applicants, else Answers, else Decision sheet, else Voting results); no query of its own | `club-export-workbook.test` |
| Round name in the Summary and file name | read with the club id; another club's round id is "Unknown round" and returns no rows | `club-export-workbook.test` |
| Single-kind CSVs | unchanged: no Email in the answers, decision-sheet or voting-results CSV | `club-export-workbook.test`, existing export tests |

## 2026-12-19 · EXPORT-INTERVIEW-RESULTS · Interview results export (branch `exports/interview-results`)
`/api/club-exports?kind=interview-results[&roundId]`: `data.export` + `applicants.identify`, and `interviewCapabilities(member).readClosing` (an interview office; owners without one are refused), checked by `canExport` for the menu and by the builder inside the export transaction. Rows follow actions/interview-kits.ts getSubmittedInterviewReview and listRoundScores: submitted records only, this club, not the reader's own application, recusals excluded, peers hidden on the reader's own current-round panel until they submit, anonymous reviews score-only.

## 2026-12-21 · PANEL-APPROVAL-NOTICE · Waiting for panel approval (branch `claude/stoic-ride-vtpcer`)
`resolveInterviewRoomEntry` may answer `waitingForApproval` after a denial (utils/interview-panel-approval.ts). Only for a current interviewer of this club named on the open, booked room's own panel, for an INTERVIEWING applicant in an identified, unarchived round. Not on the panel, unknown application, other club or round, own application, recused, access removed by hand, per-slot panels and stale links keep the uniform denial. It grants nothing. Notice recipients: other active owners who aren't graduates; text has the approver's name and a room count only. Tests: `tests/interview-panel-approval.test.cjs`, `tests/interview-schedule-native.test.cjs`.
## 2026-12-21 · ATTENDANCE-SHEET-IMPORT · Attendance from a sign-in sheet (branch `meetings/attendance-import`)
Resources: `actions/attendance-sheet.ts` (previewAttendanceSheet reads only; confirmAttendanceSheet inserts EventAttendance rows and one audit row). Both need `meetings.attendance`, checked by requireClubPermission and again by authorizeClubTransaction, plus the club's `csvExport` switch; demo mode hides the button. No new table, grant or permission.

| Case | Result | Test |
| --- | --- | --- |
| Member without `meetings.attendance` | refused before any read | native |
| `csvExport` off | refused ("aren't turned on") | native |
| Meeting of another club | "Meeting unavailable", nothing read | native |
| Meeting not yet started | refused | native |
| Person at another school | same row as no account: "Not found" | native |
| Non-member at a members-only meeting | "Can't attend", not marked (reveals only that a same-school account exists; accepted) | native |
| Alumni account | "Can't attend", as `assertNotAlumni` at check-in | native |
| Meeting ended over 14 days ago | refused (check-in's own window is 1 h before to 6 h after) | native |
| Any preview | shows only what the sheet said: no profile names (since Dec 28 a ready row says when the typed name doesn't fit the account, a yes or no compared on the server; the account's name is never sent), membership or review status (an anonymous-review applicant looks like any student); no account IDs sent; plan key is a SHA-256 | `attendance-sheet.test`, native |
| Many uploads | every preview and confirm audited; 30 an hour per account, counted from audit rows | native |
| Two uploads at once listing each other's leader | attendee rows locked FOR SHARE (CI caught a deadlock with FOR UPDATE): no deadlock; one marks, the other is told the sheet changed | native |
| Already checked in / listed twice | not marked again (`skipDuplicates`, unique eventId+studentId) | native |
| Attendance or membership changed after preview | whole confirm refused, nothing written | native |
## 2026-12-21 · APPLICANT-IMPORT · Applicants from another form (branch `recruiting/applicant-import`)
Resources: `actions/applicant-import.ts` (8 server actions), `utils/imported-application-claim.ts` (server-only, called after a submission commits), `utils/application-claim-delivery.ts` (cron and after-Send), `app/(workspace)/claim/[id]`. New grantable permission `applicants.import`. Table `ImportedApplication`: RLS on, browser roles revoked, runtime SELECT/INSERT/UPDATE only.

| Case | Result | Test |
| --- | --- | --- |
| Member without `applicants.import` previews, imports, sends or withdraws | refused before any read | native |
| `csvExport` off | import and send refused; the list still reads | native |
| Member with only `applicants.identify` opens the list | refused | native |
| Importer without `applications.review` scores | refused | native |
| Reviewer scores an import of their own email | refused | native |
| Stale revision on score or withdraw; changed roster on import | refused, nothing written | native |
| Signed-in account whose email differs opens or starts a claim | "isn't available to your account" (same as no row) | native |
| Signed-out visitor opens a claim link | generic sign-in card; no club, name or answers | page |
| Student already applied in OutClass | their application kept; import ALREADY_APPLIED, answers untouched | native |
| Decision, interview, vote or offer on an unclaimed import | impossible: no Application row exists | design |
| Withdrawn import | can't be claimed; queued email cancelled | native |
| Column choices from the browser: another club's or an archived question, an unknown use, one question twice, or other choices than the preview showed | refused, nothing written | native, `applicant-import-sheet.test` |
| Send while the club's applications are closed or past the deadline, without the leader's confirmation | refused, nothing queued; students still can't submit after the deadline | native, `applicant-import-browser.test` |
| Claim step with an arbitrary user ID from the browser | not reachable: not exported from a "use server" module | `applicant-import-sheet.test` |
| Account deletion | rows claimed by or emailed to the person become ERASED; club's score and note stay | `imported-applications-table`, `account-deletion` |
| Account whose school email isn't mailbox-proven (autoconfirm, skipped verification) opens, starts or submits | refused ("Verify your UVA email"); a submit never claims | native, `applicant-import-sheet.test` |
| Account that just signed up and entered its emailed code opens, starts or submits | allowed: the server records the code with the account (`lib/mailbox-proof.ts`); the same check guards club invitations | `email-confirmation.test` |
| Reviewer lists an import of their own email | score, note and scorer hidden | native |
| Score carried at claim | only with an active cycle, a non-blind round, a scorer who still reviews, and within limits; otherwise kept on the import (Claimed tab) and audited | native |
| Recusal before claim | can't be known before the application exists; a carried note is an ordinary reviewer note (recused readers are still refused; moderators can remove it). Accepted | — |
| Claim emails | Send refused while email is paused or the club's invitation emails are off; 15-min cooldown, 3 per person ever, 500/hour per club and 200/hour per sender counted from sent emails; an uncertain send is never repeated; sender's permission re-checked at send | native, `invitation-cron-route` |
| Round deleted in Settings | a round holding imports is archived (counted in use); the FK is RESTRICT | `imported-applications-table` |

## 2026-12-23 · EXPORT-REVIEWER-SCORES-DECISIONS · Reviewer scores and decisions exports (branch `exports/reviewer-scores-decisions`)
Resources: `GET /api/club-exports?kind=reviewer-scores|decisions` (optional `roundId`) and the same kinds in the workbook. Same route, switch, rate limit and audit (`club.export.<kind>`) as every export.

| Case | Result | Test |
| --- | --- | --- |
| Reviewer scores without an interview office | refused (403), no audit row | unit, native |
| Reader assigned to an applicant's current round, own review not submitted | no other reviewer's score for that applicant from any round (same fix in interview results) | unit |
| Reader recused from an applicant | none of that applicant's reviews | unit |
| Reader's own application | never included | unit (query) |
| Blind (anonymous-review) round | anonymous label, reviewer and overall score; no computing ID, time or category breakdown | unit, native |
| Reviewer notes and category breakdown | never read or exported: the screen shows other reviewers' overall scores only (owner decision Dec 23) | unit, native |
| Decision sent by OutClass support (not a club member) | Sent by left blank | unit (query) |
| Finalized by one leader, sent by another | Sent by names the sender, read from the audit row for the current decision version; blank until that version is sent | unit, native |
| Interview-round and unsubmitted reviews | not in reviewer scores; written reviews are chosen by round type, since identified ones have an interview record | unit (query), native |
| Decisions without decisions.manage | refused (403) | unit (canExport), route |
| Another club's owner | refused (403) | native |
| Phone number | only an acceptance that was sent and not withdrawn, identified, not the reader's own application, not recused, with decision access (the drawer's offer-call rule) | unit, native |
| Blind round decision | anonymous label only; no computing ID, sender or phone | unit |

## 2026-12-27 · ROSTER-IMPORT-GATES · Member roster upload (branch `access/roster-import-gates`)
Resources: `previewRosterImport`, `confirmRosterImport` (`actions/roster-import.ts`) and the unused `recordRosterImport` (`actions/club-onboarding.ts`). All need `members.import` + `members.manage` at request time and again under the club lock, then the club's `csvExport` switch. Uploader-only confirmation, club scoping and support audit unchanged.

| Case | Result | Test |
| --- | --- | --- |
| Owner, switch on or never set | allowed | `roster-import.test` |
| Admin or manager with `members.manage` only | refused, nothing written | `roster-import.test` |
| `members.import` without `members.manage` | refused, nothing written | `roster-import.test` |
| Member granted both by an owner | allowed | `roster-import.test` |
| Permission removed, or switch turned off, between preview and confirm | confirm refused, no invitation created | `roster-import.test` |
| Non-owner grants or removes `members.import`, or invites with it | refused | `authorization.test` |

## 2026-12-28 · ATTENDANCE-REMOVE · Remove one attendance record (branch `meetings/remove-attendance`)
Resources: `actions/meeting-attendance.ts` (`removeMeetingAttendance` deletes one EventAttendance row and writes one audit row, `meeting.attendance.remove`, in the same transaction). Needs `canRemoveAttendance`: `meetings.attendance` plus `meetings.manage` or `attendance.import`, checked under the club lock. No new table, grant or permission.

| Case | Result | Test |
| --- | --- | --- |
| Owner; attendance + manage meetings; attendance + upload sign-in sheets | allowed | unit, native |
| `meetings.attendance` only | sees the list, no Remove button; the action refuses | unit, native |
| Any other single permission, former member, alumni | refused | unit |
| Record of another meeting or another club | "no longer on the list", nothing deleted | native |
| Two leaders at once, or a double press | one delete and one audit row; the other is told | unit, native |
| Extra or malformed input | refused | unit |

## 2026-12-29 · APP-REVIEW-1 · Store reviewer account (branch `auth/app-review-account`)

Resource: every signed-in operation, through `requireAuth` (`utils/auth.ts`). One fixed non-school address is admitted on the native app's verified bearer requests while `OUTCLASS_APP_REVIEW=true`. No other gate changed. Test file: `tests/app-review-account.test.cjs`, unless named.

| Actor | App (bearer) | Website (cookie) | Sign-up, code, recovery | Test |
|---|---|---|---|---|
| Reviewer, switch on | allow, as a student of its own school | deny | deny | "the reviewer signs in to the app…"; "sign-up, email codes…" |
| Reviewer, switch off | deny | deny | deny | same |
| Reviewer: unconfirmed, revoked session or disabled | deny | deny | deny | same |
| Any other out-class.net or lookalike address | deny | deny | deny; the Auth trigger refuses it | "the switch admits no other address…"; "the Auth trigger…" |
| Student (virginia.edu) | allow, unchanged | allow, unchanged | unchanged | same |
| Reviewer listing another school's clubs and events | deny | deny | n/a | **inherited**: `tests/school-directory-scope.test.cjs` (scope comes from the account) |
| Student listing the demo clubs | deny | deny | n/a | **inherited**, same |

Untested cells: 0 new; 2 rows inherited.

## Club blocks (`getBlockedClubs`, `setClubBlock`), Dec 31

All cells: `tests/club-blocks-native.test.cjs`.

| Actor | Read own blocks | Block | Unblock | Learn that someone blocked the club |
| --- | --- | --- | --- | --- |
| Student, club at their school | allow | allow | allow, own only | n/a |
| Student, club at another school | n/a | deny, same answer as a missing club | n/a | n/a |
| Another student | own list only | own only | deny for others' blocks | deny |
| Club member without a workspace | allow | allow; membership stays | allow | deny |
| Club leader | own list only | deny for a club they help run | own only | deny: announcement counts do not change |
| Support session | n/a | deny | deny | n/a |
| Signed out | deny | deny | deny | deny |
| Browser database roles | deny | deny | deny | deny |

Untested cells: 0.
