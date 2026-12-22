// A decision saved before the applicant's round or status changed is skipped by Send. Applicants marks it
// "Out of date: <outcome>"; Decide › Send showed it ticked and counted it in "Send all N". Decide now reads the
// send check itself (`stagedIsStale`) with the list, so the row is labelled, unticked and left out of the count.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { harness } = require('./helpers/demo-harness.cjs')

test('a Hold saved before Move round now is out of date in Decide, is not counted, and is what Send skips', async () => {
  const h = harness(), { demoStore } = h.load('lib/demo/store.ts'), api = h.load('lib/workspace-api.ts'), { stagedToSend } = h.load('lib/staged-decisions.ts')
  demoStore.start()
  const club = demoStore.get().clubs[0]
  demoStore.mutate(s => { s.perspective = { role: 'leader', clubId: club.id } })
  const pipeline = await api.getClubPipeline(club.id), me = demoStore.get().students[0].id
  const [moved, kept] = pipeline.applications.filter(a => ['SUBMITTED', 'IN_REVIEW', 'INTERVIEWING'].includes(a.status) && !a.studentId.startsWith('anonymous-') && a.studentId !== me)
  assert.ok(moved && kept, 'two pending applicants')
  for (const app of [moved, kept]) await api.stageDecision({ clubId: club.id, applicationId: app.id, outcome: 'HOLD', expectedStatus: app.status, expectedRoundId: app.roundId })
  let rows = await api.listStagedDecisions(club.id)
  assert.deepEqual(rows.map(row => row.stale), [false, false], 'freshly saved decisions are current')
  assert.equal(stagedToSend(rows).length, 2)

  const other = club.rounds.find(round => round.id !== moved.roundId)
  await api.moveApplicantRound({ clubId: club.id, applicationId: moved.id, newRoundId: other.id, expectedRoundId: moved.roundId })
  rows = await api.listStagedDecisions(club.id)
  assert.equal(rows.find(row => row.applicationId === moved.id).stale, true, 'the moved applicant’s Hold is out of date')
  assert.equal(rows.find(row => row.applicationId === kept.id).stale, false)
  assert.deepEqual(stagedToSend(rows).map(row => row.applicationId), [kept.id], 'Send all counts only what will go')
  // The moved applicant's decision stays listed under the round it was saved in, and is not counted there either.
  assert.equal(stagedToSend(rows, moved.roundId).some(row => row.applicationId === moved.id), false)

  // The label and the send agree: exactly the rows marked out of date are the ones sending skips.
  const result = await api.sendStagedDecisions({ clubId: club.id, applicationIds: rows.map(row => row.applicationId), confirmed: true })
  assert.equal(result.sent, stagedToSend(rows).length)
  assert.deepEqual(result.stale.map(item => item.applicationId), rows.filter(row => row.stale).map(row => row.applicationId))
  assert.deepEqual((await api.listStagedDecisions(club.id)).map(row => [row.applicationId, row.stale]), [[moved.id, true]], 'it stays saved, still marked')
})

test('the server list marks a decision out of date with the check sending skips on', () => {
  const src = fs.readFileSync('actions/review-decisions.ts', 'utf8')
  const view = src.slice(src.indexOf('function view('), src.indexOf('const viewSelect'))
  assert.match(view, /stale: stagedIsStale\(row, row\.application\)/)
  assert.match(src, /application: \{ select: \{ status: true, roundId: true,/, 'read in the same query as the decision')
  assert.match(src, /if \(stagedIsStale\(item, app\)\) \{ skip\(/, 'sending skips on the same function')
})

test('Decide › Send labels out-of-date decisions, leaves them unticked and counts only sendable ones', () => {
  const panel = fs.readFileSync('components/applicant-review/staged-decisions-panel.tsx', 'utf8')
  assert.match(panel, /const sendable = useMemo\(\(\) => stagedToSend\(rows\)/)
  assert.match(panel, /const chosen = selected === null \? sendable : selected\.filter\(id => sendable\.includes\(id\)\)/, 'never ticked, never sent')
  assert.match(panel, /disabled=\{busy \|\| row\.stale\}/, 'the checkbox cannot be ticked')
  assert.match(panel, /`Send all \$\{sendable\.length\}`/)
  assert.doesNotMatch(panel, /Send all \$\{rows\.length\}/)
  assert.match(panel, /Out of date: \{stagedLabel\(row, \[\]\)\}/)
  const page = fs.readFileSync('components/live-voting/decide-page.tsx', 'utf8')
  assert.match(page, /const stagedCount = stagedToSend\(staged\.items\.values\(\), roundId\)\.length/, 'the Send badge agrees with the button')
})
