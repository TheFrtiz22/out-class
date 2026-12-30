const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// Interview results export (lib/club-exports.ts interviewResultsExport): submitted interview reviews,
// under the review screen's rules (actions/interview-kits.ts).
function load(file) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    n => n === 'server-only' ? {} : n.startsWith('@/') ? load(`${n.slice(2)}.ts`) : require(n), mod, mod.exports)
  return mod.exports
}
const { interviewResultsExport, INTERVIEW_RESULTS_HEADER } = load('lib/club-exports.ts')
const { canExport, clubExportHref, clubExportLabels } = load('lib/club-exports-access.ts')
const { toCsv } = load('lib/csv.ts')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
// The reader: on the Board (interview leadership), with export and names.
const leader = { id: 'm-lead', userId: 'u-lead', status: 'ACTIVE', permissions: ['data.export', 'applicants.identify'], interviewOffices: ['BOARD'] }
const draft = over => ({ questionNotes: [], additionalQuestions: [], overallReview: '', score: null, finalInterviewThoughts: 'Sharp on markets', applicantQuestions: 'Asked about mentoring', additionalNotes: 'Draft notes', ...over })
const record = (n, over = {}) => ({ applicationId: id(n), roundId: 'r2', interviewerId: 'm-ivy', anonymousReview: false, completedAt: new Date('2027-02-03T23:40:00Z'), draft: draft(),
  evaluation: { score: 8.5, applicantQuestions: 'Asked about mentoring', notes: 'Strong fit' },
  round: { name: 'Interview', order: 1, anonymousReview: false },
  interviewer: { user: { email: 'ivy@virginia.edu', studentProfile: { firstName: 'Ivy', lastName: 'Chen' } } },
  application: { roundId: 'r2', round: { anonymousReview: false }, student: { studentProfile: { firstName: 'Ada', lastName: `Lee${n}`, computingId: `ab${n}c` } } }, ...over })
function tx({ records = [], recused = [], panels = [], own = [] } = {}) {
  const calls = {}
  return { calls,
    interviewRecord: { findMany: async query => { calls.records = query; return records } },
    applicantRecusal: { findMany: async query => { calls.recusals = query; return recused.map(applicationId => ({ applicationId })) } },
    interviewPanelAssignment: { findMany: async query => { calls.panels = query; return panels } },
    evaluation: { findMany: async query => { calls.own = query; return own } },
    importedScore: { findMany: async () => [] },
  }
}

test('access: export, names and an interview office; the link narrows to a round', () => {
  assert.equal(canExport(leader, 'interview-results'), true)
  assert.equal(canExport({ ...leader, interviewOffices: [] }, 'interview-results'), false, 'interviewers without an office can’t read peers’ reviews')
  assert.equal(canExport({ ...leader, permissions: ['applicants.identify'] }, 'interview-results'), false, 'export must be granted')
  assert.equal(canExport({ ...leader, permissions: ['data.export'] }, 'interview-results'), false)
  // An owner without an office has no interview rights (interviewCapabilities ignores the owner bypass).
  assert.equal(canExport({ isOwner: true, status: 'ACTIVE' }, 'interview-results'), false)
  assert.equal(canExport({ isOwner: true, status: 'ACTIVE', interviewOffices: ['PRESIDENT'] }, 'interview-results'), true)
  assert.equal(canExport({ ...leader, handOverOnly: true }, 'interview-results'), false, 'a graduate kept as owner holds no interview rights')
  assert.equal(clubExportHref(id(1), 'interview-results', id(2)), `/api/club-exports?clubId=${id(1)}&kind=interview-results&roundId=${id(2)}`)
  assert.equal(clubExportLabels['interview-results'], 'Interview results')
})

test('one row per submitted review, as the review screen shows it; never the reader’s own application', async () => {
  const t = tx({ records: [record(1), record(2, { interviewerId: 'm-ian', interviewer: { user: { email: 'ian@virginia.edu', studentProfile: null } }, evaluation: null, draft: draft({ score: 7, additionalNotes: undefined, overallReview: 'Legacy review' }) })] })
  const out = await interviewResultsExport(t, 'club', leader, 'r2')
  assert.deepEqual(out.header, [...INTERVIEW_RESULTS_HEADER])
  assert.deepEqual(out.rows, [
    [id(1), 'ab1c', 'Ada', 'Lee1', 'Interview', 'Ivy Chen', '2027-02-03T23:40:00.000Z', '8.5', 'Sharp on markets', 'Asked about mentoring', 'Strong fit', 'ivy@virginia.edu'],
    [id(2), 'ab2c', 'Ada', 'Lee2', 'Interview', 'ian@virginia.edu', '2027-02-03T23:40:00.000Z', '7', 'Sharp on markets', 'Asked about mentoring', 'Legacy review', 'ian@virginia.edu'],
  ])
  const where = t.calls.records.where
  assert.deepEqual([where.completedAt, where.roundId, where.round, where.interviewer, where.application.clubId, where.application.studentId], [{ not: null }, 'r2', { clubId: 'club' }, { clubId: 'club' }, 'club', { not: 'u-lead' }], 'submitted only, this club only, never the reader’s own application')
  assert.equal(t.calls.records.select.draft, true, 'drafts are read only to fill in submitted fields')
  assert.equal(JSON.stringify(t.calls.records.select).includes('submittedQuestions'), false, 'per-question notes stay in OutClass')
  assert.match(toCsv(out.header, out.rows), /^\uFEFF?OutClass ID,Computing ID,First name,Last name,Round,Interviewer,Submitted,Score,/)
})

test('privacy: no office, recused, independent scoring on the reader’s own panel, anonymous reviews', async () => {
  await assert.rejects(interviewResultsExport(tx(), 'club', { ...leader, interviewOffices: [] }, null), /leadership/)
  const records = [
    record(1), // recused: left out entirely
    record(2), // the reader is on Ada 2's current panel and hasn't submitted: peers hidden
    record(2, { interviewerId: 'm-lead', interviewer: { user: { email: 'lead@virginia.edu', studentProfile: { firstName: 'Lee', lastName: 'Ader' } } } }), // their own review shows
    record(3), // on the panel and submitted: peers show
    record(4, { roundId: 'r1', round: { name: 'Earlier', order: 0, anonymousReview: false } }), // panel in an earlier round, applicant has moved on: shows
    record(5, { anonymousReview: true }), // anonymous: score only
  ]
  const t = tx({ records, recused: [id(1)], panels: [{ applicationId: id(2), roundId: 'r2' }, { applicationId: id(3), roundId: 'r2' }, { applicationId: id(4), roundId: 'r1' }], own: [{ applicationId: id(3), roundId: 'r2' }] })
  const out = await interviewResultsExport(t, 'club', leader, null)
  assert.deepEqual(out.rows.map(r => [r[0], r[5]]), [[id(2), 'Lee Ader'], [id(3), 'Ivy Chen'], [id(4), 'Ivy Chen'], [id(5), 'Ivy Chen']])
  const anonymous = out.rows[3]
  assert.deepEqual(anonymous.slice(1), ['', anonymous[2], '', 'Interview review', 'Ivy Chen', '', '8.5', '', '', '', 'ivy@virginia.edu'])
  assert.match(anonymous[2], /^Applicant /, 'an anonymous label, not a name')
  assert.ok(!JSON.stringify(out.rows).includes('Lee5') && !JSON.stringify(out.rows).includes('ab5c'))
  assert.deepEqual([t.calls.recusals.where.memberId, t.calls.panels.where.memberId, t.calls.own.where.interviewerId], ['m-lead', 'm-lead', 'm-lead'], 'the reader’s own recusals, panels and reviews')
  assert.deepEqual([t.calls.panels.where.revokedAt, t.calls.own.where.submittedAt, t.calls.recusals.where.liftedAt], [null, { not: null }, null])
})

test('owing a review in the applicant’s current round hides peers’ reviews from earlier rounds too', async () => {
  // Assigned to the applicant's current round (r2), not yet submitted there: a peer's r1 interview is hidden.
  const earlier = record(9, { roundId: 'r1', round: { name: 'First interview', order: 0, anonymousReview: false } })
  const hidden = await interviewResultsExport(tx({ records: [earlier], panels: [{ applicationId: id(9), roundId: 'r2' }] }), 'club', leader)
  assert.deepEqual(hidden.rows, [])
  const shown = await interviewResultsExport(tx({ records: [earlier], panels: [{ applicationId: id(9), roundId: 'r2' }], own: [{ applicationId: id(9), roundId: 'r2' }] }), 'club', leader)
  assert.equal(shown.rows.length, 1, 'after submitting their own, the earlier review shows')
})
