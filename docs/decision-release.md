# Decision release switch

Decision release is **off** unless the server environment sets `OUTCLASS_DECISION_RELEASE_ENABLED=true`
(exactly `true`; anything else, or no value, is off). The check lives in `lib/decision-release.ts`.

## What is off

While it is off, each of these refuses before it writes anything, and the leader sees
"Decision release is turned off for now. Nothing was sent."

| Path | Where it refuses |
|---|---|
| Decide › Send | `actions/review-decisions.ts` `sendStagedDecisions` |
| Scheduling a decision send | `actions/decision-schedules.ts` `scheduleDecisionPublication` |
| A scheduled decision send coming due (cron) | `utils/scheduled-communications.ts`: the row becomes `FAILED` with `failureCode = DECISION_RELEASE_OFF`, and Scheduled decisions shows the reason |
| Live-room Finalize | `actions/voting-room-finalization.ts` `finalizeLiveVotingRoom` (returns `{ ok: false, message }`) |
| Live-room applicant notices | `sendLiveVotingNotifications` (returns `{ sent: 0, refused }`) |
| Live-room FINALIZE command (website or mobile API `voting.command`) | `actions/voting-room.ts` (`DECISION_RELEASE_OFF` room conflict) |
| Direct decision on the applicant page, platform-admin decision, and any other caller | `utils/recruitment-offers.ts` `publishRecruitmentDecision`: entering or leaving accepted, waitlisted or rejected |

Still available: staging decisions, previews, reading schedules and decisions, cancelling a
schedule, and moving one applicant between rounds (or to in review / interviewing) from the
applicant page. Offers that were already released can still be answered.

## Turning it on

It is an environment value, so it changes only with a deployment's environment, never from the
app. Turning it on for an environment is an owner decision (runbook O-03, gate G1). Schedules
that failed while it was off stay failed; leaders schedule them again.

Tests: `tests/decision-release.test.cjs` (the rule) and `tests/decision-release-switch-native.test.cjs`
(every path on disposable PostgreSQL). Other suites exercise release itself, so `pnpm run test`
(`scripts/run-unit-tests.cjs`, which keeps a value you set) and the CI workflows run with it on.
