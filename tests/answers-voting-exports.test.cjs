const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(n => n in mocks ? mocks[n] : n.startsWith('@/lib/') ? load(n.replace('@/', '') + '.ts', mocks) : require(n), mod, mod.exports)
  return mod.exports
}
const { answersExport, votingResultsExport } = load('lib/club-exports.ts')
const { canExport, clubExportHref } = load('lib/club-exports-access.ts')
const { toCsv } = load('lib/csv.ts')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const owner = { id: 'm-owner', userId: 'u-owner', isOwner: true, status: 'ACTIVE' }
const app = (n, over = {}) => ({ id: id(n), roundId: 'r1', status: 'IN_REVIEW', studentId: `s${n}`, round: { anonymousReview: false }, evaluations: [], interviewAssignments: [],
  anonymousReviewText: null, answers: [],
  student: { email: `ab${n}c@virginia.edu`, studentProfile: { firstName: 'Ada', lastName: `Lee${n}`, gradYear: 2028, computingId: `ab${n}c`, major: 'Econ', scholarStatus: null } }, ...over })
const q = (n, prompt, over = {}) => ({ id: id(100 + n), prompt, type: 'ESSAY', required: false, options: [], wordLimit: null, characterLimit: null, showIf: null, archivedAt: null, ...over })
function tx({ apps = [], questions = [], recused = [], sessions = [] } = {}) {
  const calls = {}
  return { calls,
    application: { findMany: async query => { (calls.apps ??= []).push(query); return query.where.id?.in ? apps.filter(a => query.where.id.in.includes(a.id)) : apps } },
    pipelineRound: { findMany: async () => [{ id: 'r1', name: 'Application' }, { id: 'r2', name: 'Blind essays' }] },
    applicationQuestion: { findMany: async query => { calls.questions = query; return questions } },
    applicantRecusal: { findMany: async () => recused.map(applicationId => ({ applicationId })) },
    votingSession: { findMany: async query => { calls.sessions = query; return sessions } },
  }
}

test('permissions and links: both need granted export plus the matching on-screen access', () => {
  assert.equal(canExport({ isOwner: true }, 'answers'), true)
  assert.equal(canExport({ permissions: ['data.export', 'recruitment.manage', 'applicants.identify'] }, 'answers'), true)
  assert.equal(canExport({ permissions: ['recruitment.manage', 'applicants.identify'] }, 'answers'), false, 'export must be granted')
  assert.equal(canExport({ permissions: ['data.export', 'applications.review'] }, 'answers'), false, 'reviewing alone is not enough')
  assert.equal(canExport({ permissions: ['data.export', 'decisions.manage', 'applicants.identify'] }, 'voting-results'), true)
  assert.equal(canExport({ permissions: ['data.export', 'decisions.vote', 'applications.review'] }, 'voting-results'), false, 'voters cannot export the room')
  assert.equal(clubExportHref(id(1), 'answers', id(2)), `/api/club-exports?clubId=${id(1)}&kind=answers&roundId=${id(2)}`)
  assert.equal(clubExportHref(id(1), 'voting-results', id(3)), `/api/club-exports?clubId=${id(1)}&kind=voting-results&sessionId=${id(3)}`)
})

test('answers: one column per question, choices readable, files noted not linked, typed links kept', async () => {
  const questions = [q(1, 'Why  us?\n(250 words)'), q(2, 'Pick tracks', { type: 'MULTI_SELECT', options: ['Fintech', 'Value'] }), q(3, 'Résumé', { type: 'FILE_UPLOAD' }), q(4, 'Portfolio link', { type: 'FILE_UPLOAD' })]
  const apps = [app(1, { answers: [{ questionId: id(101), response: 'Because =markets' }, { questionId: id(102), response: '["Fintech","Value"]' },
    { questionId: id(103), response: 'applications/u1/resume.pdf' }, { questionId: id(104), response: 'https://example.com/me' }] })]
  const t = tx({ apps, questions })
  const table = await answersExport(t, 'club', owner, null)
  assert.deepEqual(table.header, ['OutClass ID', 'First name', 'Last name', 'Computing ID', 'Round', 'Status', 'Why us? (250 words)', 'Pick tracks', 'Résumé', 'Portfolio link'])
  assert.deepEqual(table.rows[0], [id(1), 'Ada', 'Lee1', 'ab1c', 'Application', 'In review', 'Because =markets', 'Fintech, Value', 'Uploaded file (open in OutClass)', 'https://example.com/me'])
  assert.doesNotMatch(JSON.stringify(table.rows), /applications\/u1/, 'no private storage path')
  assert.match(toCsv(table.header, table.rows), /"'?Because =markets"|Because =markets/)
  assert.deepEqual(t.calls.apps[0].where, { clubId: 'club', status: { not: 'DRAFTING' } })
})

test('answers: blind rounds show only the manager summary; recused members see no answers; hidden follow-ups left out', async () => {
  const questions = [q(1, 'Pick one', { type: 'MULTIPLE_CHOICE', options: ['Yes', 'No'] }), q(2, 'Tell us more', { showIf: { questionId: id(101), anyOf: ['Yes'] } })]
  const apps = [
    app(1, { answers: [{ questionId: id(101), response: 'No' }, { questionId: id(102), response: 'stale follow-up' }] }),
    app(2, { roundId: 'r2', round: { anonymousReview: true }, anonymousReviewText: 'Manager summary', answers: [{ questionId: id(101), response: 'Yes' }, { questionId: id(102), response: 'identifying detail' }] }),
    app(3, { answers: [{ questionId: id(101), response: 'Yes' }, { questionId: id(102), response: 'private' }] }),
  ]
  const table = await answersExport(tx({ apps, questions, recused: [id(3)] }), 'club', owner, null)
  assert.equal(table.header.at(-1), 'Anonymous review summary')
  assert.deepEqual(table.rows[0].slice(6), ['No', '', ''], 'a follow-up the applicant can no longer see is left out')
  const blind = table.rows[1]
  assert.equal(blind[1], 'Applicant'); assert.equal(blind[3], '', 'no computing ID'); assert.doesNotMatch(String(blind[2]), /Lee/)
  assert.deepEqual(blind.slice(6), ['', '', 'Manager summary'])
  assert.doesNotMatch(JSON.stringify(table.rows), /identifying detail|private/)
  assert.deepEqual(table.rows[2].slice(1, 3), ['Ada', 'Lee3'], 'a recused member keeps the row and name, like the pipeline')
  assert.deepEqual(table.rows[2].slice(6), ['', '', ''])
})

test('answers: removed questions only appear when someone answered them; repeated prompts are told apart', async () => {
  const questions = [q(1, 'Essay'), q(2, 'Essay'), q(3, 'Old question', { archivedAt: new Date() }), q(4, 'Old unanswered', { archivedAt: new Date() })]
  const apps = [app(1, { answers: [{ questionId: id(103), response: 'kept' }] })]
  const table = await answersExport(tx({ apps, questions }), 'club', owner, 'r1')
  assert.deepEqual(table.header.slice(6), ['Essay', 'Essay (2)', 'Old question (removed question)'])
  assert.equal(table.rows[0].at(-1), 'kept')
})

const session = (over = {}) => ({ id: id(900), mode: 'LIVE', autoAdvance: 'NONE', threshold: 0, leaderMemberIds: [], _count: { participants: 4 }, startedAt: new Date('2027-02-10T23:30:00Z'), createdAt: new Date('2027-02-01T00:00:00Z'), endedAt: null, finalizedAt: null,
  round: { name: 'Final vote' }, candidates: [{ applicationId: id(1), position: 0 }, { applicationId: id(2), position: 1 }], passes: [], ...over })
const ballots = (...d) => d.map(decision => ({ decision }))

test('voting results: counts per pass and outcomes; open ballots hidden; never who voted', async () => {
  const s = session({ passes: [
    { number: 1, state: 'COMPLETED', candidates: [
      { applicationId: id(1), ballotState: 'CONFIRMED', confirmedDecision: 'PASS', withoutVote: false, override: null, ballots: ballots('PASS', 'PASS', 'NOT_PASS', 'HOLD') },
      { applicationId: id(2), ballotState: 'CONFIRMED', confirmedDecision: 'HOLD', withoutVote: false, override: null, ballots: ballots('HOLD', 'PASS', 'NOT_PASS', 'HOLD') }] },
    { number: 2, state: 'OPEN', candidates: [
      { applicationId: id(2), ballotState: 'OPEN', confirmedDecision: null, withoutVote: false, override: null, ballots: ballots('PASS', 'PASS') }] },
  ] })
  const t = tx({ apps: [app(1), app(2)], sessions: [s] })
  const table = await votingResultsExport(t, 'club', owner, id(900))
  assert.deepEqual(table.header, ['Session', 'OutClass ID', 'First name', 'Last name', 'Pass 1: Pass', 'Pass 1: Not pass', 'Pass 1: Hold', 'Pass 1: Outcome',
    'Pass 2: Pass', 'Pass 2: Not pass', 'Pass 2: Hold', 'Pass 2: Outcome', 'Final outcome', 'Decided without a vote'])
  assert.deepEqual(table.rows[0], ['Final vote · 2027-02-10', id(1), 'Ada', 'Lee1', 2, 1, 1, 'Pass', '', '', '', '', 'Pass', 'No'], 'session date is the Eastern date')
  assert.deepEqual(table.rows[1].slice(4), [1, 1, 2, 'Hold', '', '', '', '', 'Hold', 'No'], 'an open ballot shows no counts yet')
  assert.deepEqual(t.calls.sessions.where, { clubId: 'club', id: id(900) })
  const ballotSelect = t.calls.sessions.select.passes.select.candidates.select.ballots.select
  assert.deepEqual(ballotSelect, { decision: true }, 'the query never reads who cast a ballot')
  // Once the session ends, every count is final.
  const ended = await votingResultsExport(tx({ apps: [app(1), app(2)], sessions: [{ ...s, endedAt: new Date() }] }), 'club', owner, id(900))
  assert.deepEqual(ended.rows[1].slice(8, 12), [2, 0, 0, ''])
})

test('voting results: leader decisions without a vote are flagged; blind rounds stay anonymous; all sessions when none is chosen', async () => {
  const s1 = session({ passes: [{ number: 1, state: 'COMPLETED', candidates: [
    { applicationId: id(1), ballotState: 'CONFIRMED', confirmedDecision: 'NOT_PASS', withoutVote: true, override: null, ballots: [] },
    { applicationId: id(2), ballotState: 'CONFIRMED', confirmedDecision: 'PASS', withoutVote: false, override: 'PASS', ballots: ballots('NOT_PASS', 'NOT_PASS') }] }] })
  const s2 = session({ id: id(901), round: { name: 'Interview vote' }, candidates: [{ applicationId: id(3), position: 0 }], passes: [] })
  const blind = app(2, { round: { anonymousReview: true } })
  const table = await votingResultsExport(tx({ apps: [app(1), blind, app(3)], sessions: [s1, s2] }), 'club', owner, null)
  assert.deepEqual(table.rows.map(r => [r[0].split(' · ')[0], r.at(-2), r.at(-1)]), [['Final vote', 'Not pass', 'Yes'], ['Final vote', 'Pass', 'Yes'], ['Interview vote', '', '']])
  assert.equal(table.rows[1][2], 'Applicant'); assert.doesNotMatch(String(table.rows[1][3]), /Lee/)
})

test('review fix: board (legacy) sessions use their own rule, outcomes only, no per-choice counts', async () => {
  const legacy = session({ mode: 'LEGACY', autoAdvance: 'NONE', threshold: 0, _count: { participants: 3 }, passes: [
    { number: 1, state: 'COMPLETED', candidates: [
      { applicationId: id(1), ballotState: 'PENDING', confirmedDecision: null, withoutVote: false, override: null, ballots: ballots('PASS', 'PASS', 'NOT_PASS') },
      { applicationId: id(2), ballotState: 'PENDING', confirmedDecision: null, withoutVote: false, override: 'NOT_PASS', ballots: ballots('PASS', 'PASS', 'PASS') }] },
    { number: 2, state: 'OPEN', candidates: [
      { applicationId: id(1), ballotState: 'PENDING', confirmedDecision: null, withoutVote: false, override: null, ballots: ballots('HOLD', 'HOLD', 'HOLD') }] }] })
  const table = await votingResultsExport(tx({ apps: [app(1), app(2)], sessions: [legacy] }), 'club', owner, id(900))
  assert.deepEqual(table.rows[0].slice(4), ['', '', '', 'Pass', '', '', '', '', 'Pass', 'No'], 'majority Pass; the open pass shows nothing yet')
  assert.deepEqual(table.rows[1].slice(4, 8), ['', '', '', 'Not pass'], 'a leader override wins')
  assert.equal(table.rows[1].at(-1), 'Yes')
  assert.ok(table.rows.every(r => r.slice(4).every(c => c === '' || typeof c === 'string')), 'no counts for board sessions')
  const ended = await votingResultsExport(tx({ apps: [app(1), app(2)], sessions: [{ ...legacy, endedAt: new Date() }] }), 'club', owner, id(900))
  assert.equal(ended.rows[0][11], 'Hold', 'once the session ends the last pass settles')
})

test('review fix: the exporter\'s own application never shows counts, and no outcome unless they lead the session', async () => {
  const me = { id: 'm-me', userId: 's1', isOwner: true, status: 'ACTIVE' }
  const s = session({ endedAt: new Date(), passes: [{ number: 1, state: 'COMPLETED', candidates: [
    { applicationId: id(1), ballotState: 'CONFIRMED', confirmedDecision: 'PASS', withoutVote: false, override: null, ballots: ballots('PASS', 'NOT_PASS') },
    { applicationId: id(2), ballotState: 'CONFIRMED', confirmedDecision: 'HOLD', withoutVote: false, override: null, ballots: ballots('HOLD') }] }] })
  const notLeading = await votingResultsExport(tx({ apps: [app(1), app(2)], sessions: [s] }), 'club', me, id(900))
  assert.deepEqual(notLeading.rows[0].slice(4), ['', '', '', '', '', ''], 'own row: nothing')
  assert.deepEqual(notLeading.rows[1].slice(4), [0, 0, 1, 'Hold', 'Hold', 'No'], 'other rows unchanged')
  const leading = await votingResultsExport(tx({ apps: [app(1), app(2)], sessions: [{ ...s, leaderMemberIds: ['m-me'] }] }), 'club', me, id(900))
  assert.deepEqual(leading.rows[0].slice(4), ['', '', '', 'Pass', 'Pass', 'No'], 'a leader sees the outcome, still no counts')
})
