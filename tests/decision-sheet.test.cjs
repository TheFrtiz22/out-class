const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText)(n => n in mocks ? mocks[n] : n.startsWith('@/lib/') ? load(n.replace('@/', '') + '.ts', mocks) : require(n), mod, mod.exports)
  return mod.exports
}
const sheet = load('lib/decision-sheet.ts')
const { parseDecisionSheet, classifyDecisionSheet, decisionSheetSummary, decisionSheetPlanKey, DECISION_SHEET_HEADER, DECISION_SHEET_HINT, DECISION_SHEET_MAX_ROWS, decisionSheetOutcomes } = sheet
const { toCsv } = load('lib/csv.ts')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const rounds = [
  { id: id(901), name: 'Application', order: 1, type: 'APPLICATION_REVIEW' },
  { id: id(902), name: 'Interview', order: 2, type: 'INTERVIEW' },
  { id: id(903), name: 'Final vote', order: 3, type: 'VOTE' },
]
const candidate = (n, over = {}) => ({ id: id(n), status: 'IN_REVIEW', roundId: id(903), roundName: 'Final vote', anonymous: false,
  label: `Student ${n}`, computingId: `ab${n}c`, studentId: `student-${n}`, hasCycle: true, ...over })
const ctx = (candidates, over = {}) => ({ candidates, rounds, importerUserId: 'importer', recused: new Set(), staged: new Set(), canSaveNotes: true, hasBlindRound: false, ...over })
const csv = rows => toCsv([...DECISION_SHEET_HEADER], rows)
const row = (n, outcome, note = '', over = {}) => [id(n), `ab${n}c`, 'First', 'Last', over.round ?? 'Final vote', over.status ?? 'In review', outcome, note]

test('the exported header round-trips: download, fill in Outcome, upload', () => {
  const rows = parseDecisionSheet(csv([row(1, 'Accept'), row(2, 'reject'), row(3, '')]))
  assert.deepEqual(rows.map(r => [r.rowNumber, r.outclassId, r.computingId, r.outcome]), [[2, id(1), 'ab1c', 'Accept'], [3, id(2), 'ab2c', 'reject'], [4, id(3), 'ab3c', '']])
  const out = classifyDecisionSheet(rows, ctx([candidate(1), candidate(2), candidate(3)]))
  assert.deepEqual(out.map(r => [r.status, r.outcome, r.decision]), [['READY', 'ACCEPT', 'Accept'], ['READY', 'REJECT', 'Reject'], ['SKIPPED', null, '']])
  assert.deepEqual(decisionSheetSummary(out), { ready: 2, skipped: 1, problems: 0, notes: 0 })
})

test('a club\'s own sheet: extra columns ignored, Decision/Notes aliases, computing ID alone matches', () => {
  const text = 'Name,computing_id,Pass votes,Decision,Notes\r\nAda Lee,AB1C,12,Advance,12 pass / 3 not pass\r\n'
  const [r] = parseDecisionSheet(text)
  assert.equal(r.computingId, 'AB1C'); assert.equal(r.outcome, 'Advance'); assert.equal(r.note, '12 pass / 3 not pass')
  const [out] = classifyDecisionSheet([r], ctx([candidate(1, { roundId: id(901), roundName: 'Application' })]))
  assert.equal(out.status, 'READY')
  assert.deepEqual(out.target, { targetStatus: 'INTERVIEWING', targetRoundId: id(902) }, 'Advance into an interview round invites, like the board')
  assert.equal(out.decision, 'Advance to Interview')
  assert.equal(out.note, '12 pass / 3 not pass')
})

test('header problems are explained', () => {
  assert.throws(() => parseDecisionSheet('Name,Computing ID\r\nA,ab1c\r\n'), /Outcome column/)
  assert.throws(() => parseDecisionSheet('Name,Outcome\r\nA,Accept\r\n'), /OutClass ID or Computing ID/)
  assert.throws(() => parseDecisionSheet('Outcome,Decision,Computing ID\r\nAccept,Accept,ab1c\r\n'), /same column twice/)
  assert.throws(() => parseDecisionSheet('Outcome,Computing ID\r\n'), /no applicant rows/)
  assert.throws(() => parseDecisionSheet(''), /empty/)
})

test('blind rounds: never matched or revealed by computing ID; OutClass ID works and shows the anonymous label', () => {
  const blind = candidate(7, { anonymous: true, computingId: null, label: 'Applicant 0000000007' })
  const byComputing = classifyDecisionSheet(parseDecisionSheet('Computing ID,Outcome\r\nab7c,Accept\r\n'), ctx([blind], { hasBlindRound: true }))[0]
  assert.equal(byComputing.status, 'NOT_FOUND')
  assert.equal(byComputing.applicationId, null)
  assert.doesNotMatch(byComputing.message, /blind round\b.*this/i)
  const byId = classifyDecisionSheet(parseDecisionSheet(`OutClass ID,Outcome,Note\r\n${id(7)},Accept,strong\r\n`), ctx([blind]))[0]
  assert.equal(byId.status, 'READY'); assert.equal(byId.applicant, 'Applicant 0000000007')
  assert.equal(byId.note, null, 'no note is saved in a blind round'); assert.match(byId.warnings[0], /blind round/)
  const mismatch = classifyDecisionSheet(parseDecisionSheet(`OutClass ID,Computing ID,Outcome\r\n${id(7)},ab7c,Accept\r\n`), ctx([blind]))[0]
  assert.equal(mismatch.status, 'INVALID', 'pairing a blind ID with a computing ID confirms nothing')
})

const blindSentence = /Applicants in blind rounds can only be matched by OutClass ID\./
test('computing ID not found: the blind-round sentence appears only when the club has a blind round', () => {
  const rows = parseDecisionSheet('Computing ID,Outcome\r\nzz9z,Accept\r\n')
  const none = classifyDecisionSheet(rows, ctx([candidate(1)]))[0]
  assert.equal(none.status, 'NOT_FOUND')
  assert.equal(none.message, 'No applicant with this computing ID.')
  const some = classifyDecisionSheet(rows, ctx([candidate(1)], { hasBlindRound: true }))[0]
  assert.equal(some.status, 'NOT_FOUND')
  assert.equal(some.message, 'No applicant with this computing ID. Applicants in blind rounds can only be matched by OutClass ID.')
  // The wording follows the club, never the row: a computing ID that does belong to a blind applicant reads the same as one that belongs to nobody.
  const hiddenOne = classifyDecisionSheet(parseDecisionSheet('Computing ID,Outcome\r\nab7c,Accept\r\n'),
    ctx([candidate(1), candidate(7, { anonymous: true, computingId: null })], { hasBlindRound: true }))[0]
  assert.equal(hiddenOne.message, some.message)
  // An OutClass ID that isn't found never mentions blind rounds.
  assert.doesNotMatch(classifyDecisionSheet(parseDecisionSheet(`OutClass ID,Outcome\r\n${id(99)},Accept\r\n`), ctx([candidate(1)], { hasBlindRound: true }))[0].message, blindSentence)
})

test('rows that must not be staged', () => {
  const c = [candidate(1), candidate(2, { status: 'ACCEPTED' }), candidate(3, { studentId: 'importer' }), candidate(4), candidate(5), candidate(6)]
  const out = classifyDecisionSheet(parseDecisionSheet(csv([
    row(1, 'Maybe'), row(2, 'Reject'), row(3, 'Accept'), row(4, 'Accept'), row(5, 'Accept', '', { round: 'Interview' }), row(6, 'Accept', '', { status: 'Submitted' }),
  ]) + `${id(99)},,,,,,Accept,\r\nnot-an-id,,,,,,Accept,\r\n,,,,,,Accept,\r\n`), ctx(c, { recused: new Set([id(4)]) }))
  assert.deepEqual(out.map(r => r.status), ['INVALID', 'FINAL', 'NOT_ALLOWED', 'NOT_ALLOWED', 'CHANGED', 'CHANGED', 'NOT_FOUND', 'NOT_FOUND', 'INVALID'])
  assert.match(out[0].message, /Advance, Hold, Reject, Waitlist or Accept/)
  assert.match(out[4].message, /now Final vote · In review/)
  assert.ok(out.every(r => r.status === 'READY' || r.target === null))
  assert.deepEqual(decisionSheetSummary(out), { ready: 0, skipped: 0, problems: 9, notes: 0 })
})

test('an applicant listed twice is not staged at all', () => {
  const out = classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Accept'), row(2, 'Accept'), row(1, 'Reject')])), ctx([candidate(1), candidate(2)]))
  assert.deepEqual(out.map(r => r.status), ['DUPLICATE', 'READY', 'DUPLICATE'])
})

test('staging rules match the board: waitlisted applicants and invalid moves', () => {
  const out = classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Waitlist', '', { status: 'Waitlisted' }), row(2, 'Advance', '', { status: 'Waitlisted' }), row(3, 'Hold')])),
    ctx([candidate(1, { status: 'WAITLISTED' }), candidate(2, { status: 'WAITLISTED' }), candidate(3)]))
  assert.equal(out[0].status, 'INVALID'); assert.match(out[0].message, /already waitlisted/)
  assert.deepEqual([out[1].status, out[1].target], ['READY', { targetStatus: 'ACCEPTED', targetRoundId: null }])
  assert.deepEqual([out[2].status, out[2].decision], ['READY', 'Hold'])
})

test('notes: word limit, permission and cycle; replacing an existing staged decision is flagged', () => {
  const long = Array.from({ length: 51 }, () => 'word').join(' ')
  const out = classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Accept', long), row(2, 'Accept', 'ok'), row(3, 'Accept', 'ok')])),
    ctx([candidate(1), candidate(2, { hasCycle: false }), candidate(3)], { staged: new Set([id(3)]) }))
  assert.equal(out[0].status, 'INVALID'); assert.match(out[0].message, /50 words/)
  assert.deepEqual([out[1].status, out[1].note], ['READY', null]); assert.match(out[1].warnings[0], /recruitment cycle/)
  assert.deepEqual([out[2].note, out[2].warnings], ['ok', ['Replaces the decision already staged for this applicant.']])
  const noReview = classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Accept', 'ok')])), ctx([candidate(1)], { canSaveNotes: false }))[0]
  assert.deepEqual([noReview.status, noReview.note], ['READY', null]); assert.match(noReview.warnings[0], /Review applications/)
})

test('the plan key changes when anything that would be staged changes', () => {
  const rows = parseDecisionSheet(csv([row(1, 'Advance'), row(2, 'Reject')]))
  const a = decisionSheetPlanKey(classifyDecisionSheet(rows, ctx([candidate(1), candidate(2)])))
  assert.equal(a, decisionSheetPlanKey(classifyDecisionSheet(rows, ctx([candidate(1), candidate(2)]))))
  assert.notEqual(a, decisionSheetPlanKey(classifyDecisionSheet(rows, ctx([candidate(1, { roundId: id(902), roundName: 'Interview', status: 'INTERVIEWING' }), candidate(2)]))))
  assert.notEqual(a, decisionSheetPlanKey(classifyDecisionSheet(rows, ctx([candidate(1), candidate(2, { status: 'ACCEPTED' })]))))
})

test('upload limits and malformed files', () => {
  assert.throws(() => parseDecisionSheet('Outcome,Computing ID\r\n"Accept,ab1c\r\n'), /unclosed/)
  const big = 'Outcome,Computing ID\r\n' + Array.from({ length: 1001 }, () => 'Accept,ab1c').join('\r\n')
  assert.throws(() => parseDecisionSheet(big), /1000 data rows/)
})

// ---- export: the decision-sheet kind, through the real route ----
test('decision-sheet export: needs data.export plus decision access, gives pending applicants with blank Outcome and Note', async () => {
  const { canExport, clubExportHref } = load('lib/club-exports-access.ts')
  assert.equal(canExport({ permissions: ['data.export', 'decisions.manage', 'applicants.identify'] }, 'decision-sheet'), true)
  assert.equal(canExport({ permissions: ['decisions.manage', 'applicants.identify'] }, 'decision-sheet'), false)
  assert.equal(canExport({ permissions: ['data.export', 'recruitment.manage', 'applicants.identify'] }, 'decision-sheet'), false)
  assert.equal(clubExportHref(id(1), 'decision-sheet', id(903)), `/api/club-exports?clubId=${id(1)}&kind=decision-sheet&roundId=${id(903)}`)

  const { decisionSheetExport } = load('lib/club-exports.ts')
  const app = (n, over = {}) => ({ id: id(n), roundId: id(903), status: 'IN_REVIEW', studentId: `s${n}`, round: { anonymousReview: false }, evaluations: [],
    student: { email: `ab${n}c@virginia.edu`, studentProfile: { firstName: 'Ada', lastName: `Lee${n}`, gradYear: 2028, computingId: `ab${n}c`, major: 'Econ', scholarStatus: null } }, ...over })
  let where
  const tx = {
    application: { findMany: async q => { where = q.where; return [app(1), app(2, { round: { anonymousReview: true } })] } },
    pipelineRound: { findMany: async () => rounds },
  }
  const table = await decisionSheetExport(tx, id(500), { id: 'm1', userId: 'u1', isOwner: true, status: 'ACTIVE' }, id(903))
  assert.deepEqual(where, { clubId: id(500), status: { in: ['SUBMITTED', 'IN_REVIEW', 'INTERVIEWING', 'WAITLISTED'] }, roundId: id(903) })
  assert.deepEqual(table.header, [...DECISION_SHEET_HEADER])
  assert.deepEqual(table.rows[0], [id(1), 'ab1c', 'Ada', 'Lee1', 'Final vote', 'In review', '', ''])
  assert.equal(table.rows[1][0], id(2)); assert.equal(table.rows[1][1], '', 'no computing ID in a blind round')
  assert.equal(table.rows[1][2], 'Applicant'); assert.doesNotMatch(String(table.rows[1][3]), /Lee/)
  // And it parses straight back in.
  const back = parseDecisionSheet(toCsv(table.header, table.rows))
  assert.deepEqual(back.map(r => [r.outclassId, r.round, r.status, r.outcome]), [[id(1), 'Final vote', 'In review', ''], [id(2), 'Final vote', 'In review', '']])
})

// ---- server actions: preview reads only; confirm re-checks, stages, saves notes, audits ----
function actions({ features = { csvExport: true }, apps = [], staged = [], blindRounds = 0, recused = [], existingNote = null, member = { id: 'm1', isOwner: true, status: 'ACTIVE' }, deny = false } = {}) {
  const state = { upserts: [], audits: [], observations: [], locks: 0, checks: [] }
  const tx = {
    club: { findUnique: async () => ({ features }) },
    application: { findMany: async q => apps.filter(a => q.where.id?.in ? q.where.id.in.includes(a.id) : true) },
    pipelineRound: { findMany: async () => rounds, count: async q => { state.blindQuery = q.where; return blindRounds } },
    applicantRecusal: { findMany: async () => recused.map(applicationId => ({ applicationId })) },
    stagedDecision: { findMany: async () => staged.map(applicationId => ({ applicationId })), upsert: async q => { state.upserts.push(q) } },
    applicantObservation: { findFirst: async () => existingNote, create: async q => { state.observations.push(q.data) } },
    auditLog: { findFirst: async () => null, create: async q => { state.audits.push(q.data) } },
    $queryRaw: async () => { state.locks++ },
  }
  const mod = load('actions/decision-sheet.ts', {
    'next/cache': { revalidatePath() {} },
    'server-only': {},
    '@/utils/club-features': load('utils/club-features.ts', { 'server-only': {} }),
    '@/utils/support-audit': { auditSupportAction: async () => {} },
    '@/utils/prisma': { prisma: { $transaction: async fn => fn(tx) } },
    '@/utils/club-write-transaction': { clubWriteTransaction: async fn => fn(tx) },
    '@/utils/auth': { requireClubPermission: async (clubId, perms) => { state.checks.push(perms); if (deny) throw new Error('denied'); return { user: { id: 'importer' } } } },
    '@/lib/club-transaction-authorization': { authorizeClubTransaction: async (_tx, _c, _u, perms, opts) => { state.checks.push([perms, opts]); return member } },
  })
  return { ...mod, state }
}
const dbApp = (n, over = {}) => ({ id: id(n), status: 'IN_REVIEW', roundId: id(903), studentId: `s${n}`, recruitmentCycleId: 'cycle', round: { name: 'Final vote', anonymousReview: false },
  student: { studentProfile: { firstName: 'Ada', lastName: `Lee${n}`, computingId: `ab${n}c` } }, ...over })
const upload = rows => ({ clubId: id(500), filename: 'vote.csv', csv: csv(rows) })

test('preview: decision access required, nothing written; switch off refuses', async () => {
  const a = actions({ apps: [dbApp(1), dbApp(2)] })
  const res = await a.previewDecisionSheet(upload([row(1, 'Accept', 'great'), row(2, '')]))
  assert.equal(res.ok, true)
  assert.deepEqual(a.state.checks[0], ['decisions.import', 'decisions.manage', 'applicants.identify'], 'the president-granted upload permission, with decision access')
  assert.deepEqual(res.data.summary, { ready: 1, skipped: 1, problems: 0, notes: 1 })
  assert.equal(res.data.rows[0].applicant, 'Ada Lee1')
  assert.deepEqual([a.state.upserts.length, a.state.audits.length, a.state.observations.length, a.state.locks], [0, 0, 0, 0])
  const off = actions({ features: { csvExport: false }, apps: [dbApp(1)] })
  const refused = await off.previewDecisionSheet(upload([row(1, 'Accept')]))
  assert.equal(refused.ok, false); assert.match(refused.error, /aren't turned on/)
})

test('preview: the action tells the classifier whether the club has a blind round', async () => {
  const file = { clubId: id(500), filename: 'vote.csv', csv: 'Computing ID,Outcome\r\nzz9z,Accept\r\n' }
  const plain = actions({ apps: [dbApp(1)] })
  assert.equal((await plain.previewDecisionSheet(file)).data.rows[0].message, 'No applicant with this computing ID.')
  assert.deepEqual(plain.state.blindQuery, { clubId: id(500), anonymousReview: true, OR: [{ archivedAt: null }, { applications: { some: { status: { not: 'DRAFTING' } } } }] })
  const withBlind = actions({ apps: [dbApp(1)], blindRounds: 1 })
  assert.match((await withBlind.previewDecisionSheet(file)).data.rows[0].message, blindSentence)
})

test('confirm: stages ready rows like the board, saves the note once, audits the import', async () => {
  const a = actions({ apps: [dbApp(1), dbApp(2), dbApp(3, { status: 'REJECTED' })] })
  const file = upload([row(1, 'Accept', '12 pass / 3 not pass'), row(2, 'Hold'), row(3, 'Accept', '', { status: 'Not selected' })])
  const preview = (await a.previewDecisionSheet(file)).data
  const res = await a.confirmDecisionSheet({ ...file, planKey: preview.planKey })
  assert.deepEqual(res.data, { staged: 2, notes: 1 })
  assert.ok(a.state.locks >= 1, 'applications are locked before they are re-read')
  assert.deepEqual(a.state.upserts.map(u => [u.where.applicationId, u.create.outcome, u.create.targetStatus, u.create.expectedStatus, u.create.expectedRoundId, u.create.stagedById]),
    [[id(1), 'ACCEPT', 'ACCEPTED', 'IN_REVIEW', id(903), 'm1'], [id(2), 'HOLD', 'IN_REVIEW', 'IN_REVIEW', id(903), 'm1']])
  assert.equal(a.state.observations.length, 1)
  assert.deepEqual([a.state.observations[0].kind, a.state.observations[0].interactionContext, a.state.observations[0].body, a.state.observations[0].anonymousReview], ['ADDITIONAL', 'Decision sheet', '12 pass / 3 not pass', false])
  const actions_ = a.state.audits.map(x => x.action)
  assert.deepEqual(actions_.filter(x => x === 'recruitment.decision.staged').length, 2)
  assert.equal(actions_.at(-1), 'recruitment.decision-sheet.import')
  assert.deepEqual({ ...a.state.audits.at(-1).details, fileHash: 'h' }, { fileHash: 'h', filename: 'vote.csv', rows: 3, staged: 2, skipped: 0, problems: 1, notes: 1 })
})

test('confirm: refuses when anything changed since the preview, and stages nothing', async () => {
  const before = actions({ apps: [dbApp(1)] })
  const file = upload([row(1, 'Advance')])
  const { planKey } = (await before.previewDecisionSheet(file)).data
  const after = actions({ apps: [dbApp(1, { status: 'INTERVIEWING', roundId: id(902), round: { name: 'Interview', anonymousReview: false } })] })
  const res = await after.confirmDecisionSheet({ ...file, planKey })
  assert.equal(res.ok, false); assert.match(res.error, /changed since the preview/)
  assert.deepEqual([after.state.upserts.length, after.state.audits.length], [0, 0])
})

test('confirm: the same note from the same leader is not saved twice', async () => {
  const a = actions({ apps: [dbApp(1)], existingNote: { id: 'old' } })
  const file = upload([row(1, 'Accept', 'same note')])
  const { planKey } = (await a.previewDecisionSheet(file)).data
  const res = await a.confirmDecisionSheet({ ...file, planKey })
  assert.deepEqual(res.data, { staged: 1, notes: 0 })
  assert.equal(a.state.observations.length, 0)
})

test('without decision access nothing is read', async () => {
  const a = actions({ deny: true, apps: [dbApp(1)] })
  await assert.rejects(a.previewDecisionSheet(upload([row(1, 'Accept')])), /denied/)
  assert.equal(a.state.checks.length, 1, 'refused at the request check, before any transaction')
})

test('review fix: a round name the download protects with an apostrophe reads back unchanged', () => {
  const plus = [{ id: id(904), name: '+1 Final', order: 4, type: 'VOTE' }]
  const text = toCsv([...DECISION_SHEET_HEADER], [[id(1), 'ab1c', 'A', 'B', '+1 Final', 'In review', 'Accept', '=SUM(A1)']])
  assert.match(text, /'\+1 Final/, 'the download keeps its formula protection')
  const [r] = parseDecisionSheet(text)
  assert.equal(r.round, '+1 Final'); assert.equal(r.note, '=SUM(A1)')
  const [out] = classifyDecisionSheet([r], ctx([candidate(1, { roundId: id(904), roundName: '+1 Final' })], { rounds: [...rounds, ...plus] }))
  assert.equal(out.status, 'READY')
})

test('review fix: a sheet without Round/Status columns still notices a move after the preview', () => {
  const rows = parseDecisionSheet('Computing ID,Outcome\r\nab1c,Reject\r\n')
  const before = decisionSheetPlanKey(classifyDecisionSheet(rows, ctx([candidate(1)])))
  const moved = decisionSheetPlanKey(classifyDecisionSheet(rows, ctx([candidate(1, { roundId: id(902), roundName: 'Interview', status: 'INTERVIEWING' })])))
  const statusOnly = decisionSheetPlanKey(classifyDecisionSheet(rows, ctx([candidate(1, { status: 'SUBMITTED' })])))
  assert.notEqual(before, moved, 'Reject targets the same status either way, so the expected state must be in the key')
  assert.notEqual(before, statusOnly)
})

// The hint row a downloaded sheet carries under its header (lib/club-exports.ts writes it there).
const withHint = rows => toCsv([...DECISION_SHEET_HEADER], [[...DECISION_SHEET_HINT], ...rows])
const OUTCOME_HINT = 'Write one of: Advance, Hold, Reject, Waitlist, Accept'

test('hint row: names every outcome the upload accepts and says Note is optional', () => {
  assert.equal(DECISION_SHEET_HINT.length, DECISION_SHEET_HEADER.length)
  const cell = name => DECISION_SHEET_HINT[DECISION_SHEET_HEADER.indexOf(name)]
  assert.equal(cell('Outcome'), OUTCOME_HINT)
  assert.equal(cell('Note'), 'Optional')
  assert.deepEqual(cell('Outcome').split(': ')[1].split(', ').map(word => word.toLowerCase()), Object.keys(decisionSheetOutcomes), 'the hint and the parser share one list')
  assert.deepEqual(DECISION_SHEET_HEADER.filter((_, i) => DECISION_SHEET_HINT[i] === ''), ['OutClass ID', 'Computing ID', 'First name', 'Last name', 'Round', 'Status'])
  const lines = withHint([row(1, '')]).replace(/^\uFEFF/, '').split('\r\n')
  assert.equal(lines[1], `,,,,,,"${OUTCOME_HINT}",Optional`, 'right under the header, written as plain text')
})

test('hint row: skipped on upload, and row numbers stay the file\'s own', () => {
  const rows = parseDecisionSheet(withHint([row(1, 'Accept'), row(2, '')]))
  assert.deepEqual(rows.map(r => [r.rowNumber, r.outclassId, r.outcome]), [[3, id(1), 'Accept'], [4, id(2), '']])
  const out = classifyDecisionSheet(rows, ctx([candidate(1), candidate(2)]))
  assert.deepEqual(out.map(r => [r.rowNumber, r.status]), [[3, 'READY'], [4, 'SKIPPED']])
  assert.deepEqual(decisionSheetSummary(out), { ready: 1, skipped: 1, problems: 0, notes: 0 }, 'the hint is neither a problem nor a row without an outcome')
  assert.throws(() => parseDecisionSheet(withHint([])), /no applicant rows/, 'a sheet with only the hint has no applicants')
})

test('hint row: still recognized after a spreadsheet app saves the file again', () => {
  const header = DECISION_SHEET_HEADER.join(','), a = row(1, 'Accept').join(','), b = row(2, 'Reject').join(',')
  const expectRows = (text, numbers, why) => assert.deepEqual(parseDecisionSheet(text).map(r => [r.rowNumber, r.outclassId, r.outcome]), numbers.map((n, i) => [n, id(i + 1), ['Accept', 'Reject'][i]]), why)
  const quoteAll = line => line.map(value => `"${value}"`).join(',')
  expectRows(`${header}\n,,,,,,"${OUTCOME_HINT}",Optional\n${a}\n${b}\n`, [3, 4], 'no byte-order mark, LF line ends')
  expectRows(`\uFEFF${header},,\r\n,,,,,,"${OUTCOME_HINT}",Optional,,\r\n${a},,\r\n${b},,\r\n`, [3, 4], 'padded with empty trailing columns')
  expectRows([quoteAll([...DECISION_SHEET_HEADER]), quoteAll([...DECISION_SHEET_HINT]), quoteAll(row(1, 'Accept')), quoteAll(row(2, 'Reject'))].join('\r\n'), [3, 4], 'every cell quoted, no final line end')
  expectRows(`${header}\r\n,,,,,,"  write one of:  advance; hold; reject; waitlist; accept ", OPTIONAL \r\n${a}\r\n${b}\r\n`, [3, 4], 'spacing, capitals and punctuation changed')
  expectRows(`${header}\r\n${a}\r\n${b}\r\n,,,,,,"${OUTCOME_HINT}",Optional\r\n`, [2, 3], 'sorted to the bottom')
  expectRows(`${header}\r\n,,,,,,"${OUTCOME_HINT}",\r\n${a}\r\n${b}\r\n`, [3, 4], 'Note hint cleared')
  expectRows(`${header}\r\n,,,,,,,Optional\r\n${a}\r\n${b}\r\n`, [3, 4], 'Outcome hint cleared')
  // Columns removed or moved: the hint is found by its cells, not by its position.
  assert.deepEqual(parseDecisionSheet(`Outcome,Computing ID\r\n"${OUTCOME_HINT}",\r\nAccept,ab1c\r\n`).map(r => [r.rowNumber, r.computingId]), [[3, 'ab1c']])
})

test('hint row: only a row without an applicant is ever left out', () => {
  // The hint dragged down over applicants, or typed beside an ID, is a mistake the preview must show.
  const dragged = parseDecisionSheet(withHint([row(1, OUTCOME_HINT, 'Optional'), [id(2), '', '', '', '', '', OUTCOME_HINT, '']]) + `,ab3c,,,,,"${OUTCOME_HINT}",Optional\r\n`)
  assert.deepEqual(dragged.map(r => r.rowNumber), [3, 4, 5])
  const out = classifyDecisionSheet(dragged, ctx([candidate(1), candidate(2), candidate(3)]))
  assert.deepEqual(out.map(r => r.status), ['INVALID', 'INVALID', 'INVALID'])
  assert.match(out[0].message, /Outcome must be Advance, Hold, Reject, Waitlist or Accept/)
  // A row with no ID and a real outcome or a real note is still reported, not dropped.
  const loose = parseDecisionSheet(`${DECISION_SHEET_HEADER.join(',')}\r\n,,,,,,Accept,Optional\r\n,,,,,,"${OUTCOME_HINT}",12 pass\r\n,,,,,,,\r\n${row(1, 'Accept').join(',')}\r\n`)
  assert.deepEqual(loose.map(r => r.rowNumber), [2, 3, 4, 5])
  assert.deepEqual(classifyDecisionSheet(loose, ctx([candidate(1)])).map(r => r.status), ['INVALID', 'INVALID', 'INVALID', 'READY'])
})

test('hint row: does not count against the row limit', () => {
  const many = count => Array.from({ length: count }, (_, i) => [id(i + 1), '', '', '', '', '', 'Hold', ''])
  assert.equal(parseDecisionSheet(withHint(many(DECISION_SHEET_MAX_ROWS))).length, DECISION_SHEET_MAX_ROWS, 'a full download uploads')
  assert.equal(parseDecisionSheet(csv(many(DECISION_SHEET_MAX_ROWS))).length, DECISION_SHEET_MAX_ROWS)
  assert.throws(() => parseDecisionSheet(withHint(many(DECISION_SHEET_MAX_ROWS + 1))), /cannot exceed 1000 data rows/)
  assert.throws(() => parseDecisionSheet(csv(many(DECISION_SHEET_MAX_ROWS + 1))), /cannot exceed 1000 data rows/)
})

test('hint row: the same decisions make the same plan apart from row numbers', () => {
  const c = ctx([candidate(1), candidate(2)])
  const plan = text => JSON.parse(decisionSheetPlanKey(classifyDecisionSheet(parseDecisionSheet(text), c)))
  const rows = [row(1, 'Accept', 'unanimous'), row(2, 'Reject')]
  const plain = plan(csv(rows)), hinted = plan(withHint(rows))
  assert.deepEqual(plain.map(r => r[0]), [2, 3]); assert.deepEqual(hinted.map(r => r[0]), [3, 4])
  assert.deepEqual(hinted.map(r => r.slice(1)), plain.map(r => r.slice(1)))
})

test('a mistyped outcome gets a "Did you mean" hint and is never staged', () => {
  const { suggestDecisionSheetOutcome } = sheet
  for (const [typed, word] of [['Acept', 'Accept'], ['ACCPET', 'Accept'], ['advnce', 'Advance'], ['hodl', 'Hold'], ['Rejected', 'Reject'], [' waitlst ', 'Waitlist'], ['Waitlisted', 'Waitlist']])
    assert.equal(suggestDecisionSheetOutcome(typed), word, typed)
  for (const typed of ['Maybe', 'Yes', 'no', 'Pass', 'Deny', 'had', 'x', '', 'Move to Interview', 'Accept', 'hold'])
    assert.equal(suggestDecisionSheetOutcome(typed), null, typed)

  const out = classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Acept'), row(2, 'Maybe'), row(3, 'Accept')])), ctx([candidate(1), candidate(2), candidate(3)]))
  assert.deepEqual(out.map(r => [r.status, r.outcome, r.target, r.decision]), [['INVALID', null, null, ''], ['INVALID', null, null, ''], ['READY', 'ACCEPT', { targetStatus: 'ACCEPTED', targetRoundId: null }, 'Accept']])
  assert.equal(out[0].message, 'Outcome must be Advance, Hold, Reject, Waitlist or Accept. Did you mean Accept?')
  assert.equal(out[1].message, 'Outcome must be Advance, Hold, Reject, Waitlist or Accept.', 'nothing close: only the allowed words')
  assert.deepEqual(decisionSheetSummary(out), { ready: 1, skipped: 0, problems: 2, notes: 0 })
  assert.deepEqual(JSON.parse(decisionSheetPlanKey(out)).map(r => r[0]), [4], 'only the correctly spelled row is in the plan that confirm stages')
})

test('an Outcome cell naming a built-in object property is not an outcome', () => {
  const words = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']
  const out = classifyDecisionSheet(parseDecisionSheet(csv(words.map((word, i) => row(i + 1, word)))), ctx(words.map((_, i) => candidate(i + 1))))
  for (const r of out) {
    assert.deepEqual([r.status, r.outcome, r.target, r.decision], ['INVALID', null, null, ''], `row ${r.rowNumber}`)
    assert.equal(r.message, 'Outcome must be Advance, Hold, Reject, Waitlist or Accept.')
  }
  assert.deepEqual(decisionSheetSummary(out), { ready: 0, skipped: 0, problems: 5, notes: 0 })
  assert.equal(decisionSheetPlanKey(out), '[]')
  for (const word of words) assert.equal(sheet.suggestDecisionSheetOutcome(word), null, word)
})

test('a typo equally close to two outcomes gets no hint; hints stop at the length limits', () => {
  const { suggestDecisionSheetOutcome } = sheet
  assert.equal(suggestDecisionSheetOutcome('recept'), null, 'two edits from both Reject and Accept')
  assert.equal(suggestDecisionSheetOutcome('recect'), 'Reject', 'one edit from Reject, three from Accept')
  assert.equal(suggestDecisionSheetOutcome('ho'), null, 'under three letters')
  assert.equal(suggestDecisionSheetOutcome('hol'), 'Hold', 'three letters, one edit')
  assert.equal(suggestDecisionSheetOutcome('hxxd'), null, 'four letters, two edits')
  assert.equal(suggestDecisionSheetOutcome('rexxct'), 'Reject', 'six letters, two edits')
  assert.equal(suggestDecisionSheetOutcome('rexxxt'), null, 'three edits')
})

test('Accept or Waitlist from an early round says which later rounds it skips; it never blocks staging', () => {
  const inApp = { roundId: id(901), roundName: 'Application' }, inInterview = { roundId: id(902), roundName: 'Interview' }
  const out = classifyDecisionSheet(parseDecisionSheet(csv([
    row(1, 'Accept', '', { round: 'Application' }), row(2, 'Waitlist', '', { round: 'Interview' }), row(3, 'Accept'),
    row(4, 'Advance', '', { round: 'Application' }), row(5, 'Reject', '', { round: 'Application' }), row(6, 'Hold', '', { round: 'Application' }),
  ])), ctx([candidate(1, inApp), candidate(2, inInterview), candidate(3), candidate(4, inApp), candidate(5, inApp), candidate(6, inApp)]))
  assert.deepEqual(out.map(r => r.status), ['READY', 'READY', 'READY', 'READY', 'READY', 'READY'])
  assert.deepEqual(out[0].warnings, ['Skips 2 later rounds: Interview, Final vote.'])
  assert.deepEqual(out[1].warnings, ['Skips 1 later round: Final vote.'])
  // Last round, a normal advance, a rejection or a hold: nothing is skipped.
  for (const r of out.slice(2)) assert.deepEqual(r.warnings, [], r.applicant)
  // Listed before the replaces-a-staged-decision notice.
  const both = classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Accept', '', { round: 'Application' })])), ctx([candidate(1, inApp)], { staged: new Set([id(1)]) }))[0]
  assert.deepEqual(both.warnings, ['Skips 2 later rounds: Interview, Final vote.', 'Replaces the decision already staged for this applicant.'])
})

// ---- file name and row order of the download ----
test('file name: the round is added in a filesystem-safe form, and left out when nothing safe remains', () => {
  const { csvFilename, exportFilename, filenamePart } = load('lib/csv.ts')
  const day = new Date('2026-12-18T15:00:00Z')
  assert.equal(csvFilename('Test Club', 'decision-sheet', day, 'Final vote'), 'test-club-decision-sheet-final-vote-2026-12-18.csv')
  assert.equal(csvFilename('Test Club', 'decision-sheet', day), 'test-club-decision-sheet-2026-12-18.csv', 'no round: the name is what it was')
  assert.equal(exportFilename('Test Club', 'export', 'xlsx', day), 'test-club-export-2026-12-18.xlsx')
  assert.equal(filenamePart('Entrevista Final – Otoño'), 'entrevista-final-otono', 'accents fold to plain letters')
  assert.equal(filenamePart('  Round 2: Coffee/Chats  '), 'round-2-coffee-chats')
  // Path separators, traversal, quotes, header breaks, reserved characters and control characters never reach the name.
  for (const hostile of ['../../etc/passwd', 'a\\b:c*d?e"f<g>h|i', 'x"\r\nSet-Cookie: a=b', 'CON .', 'tab\there\0', '%2e%2e%2f']) {
    const name = csvFilename('Test Club', 'decision-sheet', day, hostile)
    assert.match(name, /^[a-z0-9]+(-[a-z0-9]+)*\.csv$/, hostile)
  }
  assert.equal(csvFilename('Test Club', 'decision-sheet', day, '面接 🎉 …'), 'test-club-decision-sheet-2026-12-18.csv', 'nothing safe left: no empty segment')
  const long = filenamePart('Final '.repeat(30))
  assert.ok(long.length <= 40); assert.doesNotMatch(long, /^-|-$/)
})

const sheetApp = (n, firstName, lastName, over = {}) => ({ id: id(n), roundId: id(903), status: 'IN_REVIEW', studentId: `s${n}`, round: { anonymousReview: false }, evaluations: [],
  student: { email: `ab${n}c@virginia.edu`, studentProfile: { firstName, lastName, gradYear: 2028, computingId: `ab${n}c`, major: 'Econ', scholarStatus: null } }, ...over })
const owner = { id: 'm1', userId: 'u1', isOwner: true, status: 'ACTIVE' }

test('row order: the download follows the Applicants list name order, whatever order the database returns', async () => {
  const { decisionSheetExport } = load('lib/club-exports.ts')
  const { compareApplicants } = load('lib/live-applicant-sorting.ts')
  const { pipelineSummaryProjection } = load('lib/pipeline-summary.ts')
  // Submission order (what the sheet used before) differs from name order; two applicants share a full name.
  const apps = [sheetApp(1, 'Zoe', 'Adams'), sheetApp(2, 'ben', 'Young'), sheetApp(3, 'Ada', 'Zhou'), sheetApp(5, 'Ada', 'Lee'), sheetApp(4, 'Ada', 'Lee'), sheetApp(6, 'Émile', 'Brun')]
  const tx = { application: { findMany: async () => [...apps] }, pipelineRound: { findMany: async () => rounds } }
  const table = await decisionSheetExport(tx, id(500), owner, id(903))
  assert.deepEqual(table.rows.map(r => `${r[2]} ${r[3]}`), ['Ada Lee', 'Ada Lee', 'Ada Zhou', 'ben Young', 'Émile Brun', 'Zoe Adams'])
  assert.deepEqual(table.rows.slice(0, 2).map(r => r[0]), [id(4), id(5)], 'the same name falls back to the OutClass ID, as the list does')
  // The same comparison the Applicants list runs (lib/pipeline-page.ts, default sort "name").
  const listed = apps.map(app => pipelineSummaryProjection(app, owner)).sort((a, b) => compareApplicants(a, b, 'name', false, rounds)).map(a => a.id)
  assert.deepEqual(table.rows.map(r => r[0]), listed)
  // A different database order gives the same file.
  const reversed = await decisionSheetExport({ ...tx, application: { findMany: async () => [...apps].reverse() } }, id(500), owner, id(903))
  assert.deepEqual(reversed.rows, table.rows)
})

test('row order in a blind round comes from the anonymous labels, never from real names', async () => {
  const { decisionSheetExport } = load('lib/club-exports.ts')
  const blind = { round: { anonymousReview: true } }
  // Real-name order would be 3 (Aaron), 2 (Mia), 1 (Zed).
  const apps = [sheetApp(3, 'Aaron', 'Abel', blind), sheetApp(1, 'Zed', 'Zimmer', blind), sheetApp(2, 'Mia', 'Moss', blind)]
  const viewer = { id: 'm2', userId: 'u2', isOwner: false, status: 'ACTIVE', permissions: ['data.export', 'decisions.manage', 'applicants.identify'] }
  const table = await decisionSheetExport({ application: { findMany: async () => apps }, pipelineRound: { findMany: async () => rounds } }, id(500), viewer, id(903))
  const labels = table.rows.map(r => `${r[2]} ${r[3]}`)
  assert.ok(labels.every(l => /^Applicant /.test(l)), 'still anonymous')
  assert.deepEqual(labels, [...labels].sort((a, b) => a.localeCompare(b)), 'ordered by label')
  assert.notDeepEqual(table.rows.map(r => r[0]), [id(3), id(2), id(1)], 'not the real-name order')
})

function sheetRoute(roundRows) {
  const state = { roundQueries: [] }
  const tx = {
    club: { findUniqueOrThrow: async () => ({ name: 'Test Club', profileFieldVisibility: null }), findUnique: async () => ({ features: { csvExport: true } }) },
    application: { findMany: async () => [sheetApp(2, 'Zoe', 'Adams'), sheetApp(1, 'Ada', 'Lee')] },
    pipelineRound: { findMany: async () => rounds, findFirst: async q => { state.roundQueries.push(q.where); return roundRows.find(r => r.id === q.where.id && r.clubId === q.where.clubId) ?? null } },
    stagedDecision: { findMany: async () => [] },
    applicantRecusal: { findMany: async () => [] }, clubMember: { findMany: async () => [] },
    auditLog: { create: async () => {} },
  }
  const { GET } = load('app/api/club-exports/route.ts', {
    'server-only': {},
    '@/utils/club-features': load('utils/club-features.ts', { 'server-only': {} }),
    '@/utils/support-audit': { auditSupportAction: async () => {} },
    '@/utils/prisma': { prisma: { $transaction: async fn => fn(tx), auditLog: { findMany: async () => [] } } },
    '@/utils/auth': { requireClubPermission: async () => ({ user: { id: 'u1' } }) },
    '@/lib/club-transaction-authorization': { authorizeClubTransaction: async () => owner },
  })
  state.get = q => GET(new Request(`https://out-class.net/api/club-exports?clubId=${id(500)}&${q}`))
  return state
}
// The date in the name is the download day; matched by shape so a run across midnight UTC cannot fail.
const named = (res, stem) => assert.match(res.headers.get('content-disposition'), new RegExp(`^attachment; filename="${stem}-\\d{4}-\\d{2}-\\d{2}\\.csv"$`))

test('download through the route: the file is named for the chosen round and rows come in name order', async () => {
  const state = sheetRoute([{ id: id(903), clubId: id(500), name: 'Final vote' }, { id: id(904), clubId: id(500), name: '../Round "2"\r\n: Coffee/Chats' }, { id: id(905), clubId: id(777), name: 'Other club secret round' }])
  const res = await state.get(`kind=decision-sheet&roundId=${id(903)}`)
  assert.equal(res.status, 200)
  named(res, 'test-club-decision-sheet-final-vote')
  assert.deepEqual(state.roundQueries, [{ id: id(903), clubId: id(500) }], 'the round is looked up inside this club only')
  assert.deepEqual(parseDecisionSheet(await res.text()).map(r => r.outclassId), [id(1), id(2)], 'Ada Lee before Zoe Adams')

  const hostile = await state.get(`kind=decision-sheet&roundId=${id(904)}`)
  named(hostile, 'test-club-decision-sheet-round-2-coffee-chats')

  const every = await state.get('kind=decision-sheet')
  named(every, 'test-club-decision-sheet')

  const foreign = await state.get(`kind=decision-sheet&roundId=${id(905)}`)
  named(foreign, 'test-club-decision-sheet')
})

test('other exports keep their file names: a round filter on Applicants adds nothing', async () => {
  const state = sheetRoute([{ id: id(903), clubId: id(500), name: 'Final vote' }])
  state.roundQueries.length = 0
  const res = await state.get(`kind=applicants&roundId=${id(903)}`)
  assert.equal(res.status, 200)
  named(res, 'test-club-applicants')
  assert.deepEqual(state.roundQueries, [])
})
