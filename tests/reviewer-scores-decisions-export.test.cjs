const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// Reviewer scores and decisions exports (lib/club-exports.ts reviewerScoresExport, decisionsExport): what each
// row shows, and that both follow the same on-screen rules as the applicant drawer and the decision sheet.
function load(file) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    n => n === 'server-only' ? {} : n.startsWith('@/') ? load(fs.existsSync(`${n.slice(2)}.ts`) ? `${n.slice(2)}.ts` : `${n.slice(2)}.tsx`) : require(n), mod, mod.exports)
  return mod.exports
}
const { reviewerScoresExport, decisionsExport, REVIEWER_SCORES_HEADER, DECISIONS_HEADER } = load('lib/club-exports.ts')
const { canExport, clubExportHref, clubExportLabels } = load('lib/club-exports-access.ts')
const { workbookTabOrder } = load('lib/club-export-workbook.ts')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const CAT_A = '11111111-1111-4111-8111-111111111111', CAT_B = '22222222-2222-4222-8222-222222222222', CAT_OLD = '33333333-3333-4333-8333-333333333333'
// Interview leadership with export and names (reviewer scores); decision access (decisions).
const leader = { id: 'm-lead', userId: 'u-lead', status: 'ACTIVE', permissions: ['data.export', 'applicants.identify', 'decisions.manage'], interviewOffices: ['BOARD'] }

test('access: reviewer scores need interview leadership, decisions need decision access; both need export and names', () => {
  assert.equal(canExport(leader, 'reviewer-scores'), true)
  assert.equal(canExport({ ...leader, interviewOffices: [] }, 'reviewer-scores'), false, 'reviewers without an office can’t read peers’ scores')
  assert.equal(canExport({ ...leader, permissions: ['applicants.identify'] }, 'reviewer-scores'), false, 'export must be granted')
  assert.equal(canExport({ isOwner: true, status: 'ACTIVE' }, 'reviewer-scores'), false, 'owners without an office hold no interview rights')
  assert.equal(canExport(leader, 'decisions'), true)
  assert.equal(canExport({ ...leader, permissions: ['data.export', 'applicants.identify'] }, 'decisions'), false, 'decisions need decision access')
  assert.equal(canExport({ ...leader, permissions: ['data.export', 'decisions.manage'] }, 'decisions'), false, 'and identified applicants')
  assert.equal(canExport({ isOwner: true, status: 'ACTIVE' }, 'decisions'), true)
  assert.equal(clubExportHref(id(1), 'decisions', id(2)), `/api/club-exports?clubId=${id(1)}&kind=decisions&roundId=${id(2)}`)
  assert.deepEqual([clubExportLabels['reviewer-scores'], clubExportLabels.decisions], ['Reviewer scores', 'Decisions'])
  assert.deepEqual(['interview-results', 'reviewer-scores', 'decisions'].map(k => workbookTabOrder.indexOf(k) - workbookTabOrder.indexOf('interview-results')), [0, 1, 2], 'recruiting results tabs sit together')
})

const review = (n, over = {}) => ({ applicationId: id(n), roundId: 'r1', interviewerId: 'm-ivy', submittedAt: new Date('2027-01-20T15:00:00Z'), score: 7.5, notes: 'Clear writing',
  rubricScores: { categories: [{ id: CAT_A, label: 'Fit', max: 5, score: 4 }, { id: CAT_B, label: 'Writing', max: 10, score: 7.5 }], overall: 7.8, overridden: false },
  stableRound: { name: 'Written review', order: 0, anonymousReview: false },
  interviewer: { user: { email: 'ivy@virginia.edu', studentProfile: { firstName: 'Ivy', lastName: 'Chen' } } },
  application: { roundId: 'r1', round: { anonymousReview: false }, student: { studentProfile: { firstName: 'Ada', lastName: `Lee${n}`, computingId: `ab${n}c` } } }, ...over })
function scoresTx({ reviews = [], rubric = { categories: [{ id: CAT_A, label: 'Fit', max: 5 }, { id: CAT_B, label: 'Writing', max: 10 }] }, recused = [], panels = [], own = [] } = {}) {
  const calls = {}
  let evaluationCall = 0
  return { calls,
    importedScore: { findMany: async () => [] },
    evaluation: { findMany: async query => { evaluationCall++; if (evaluationCall === 1) { calls.reviews = query; return reviews } calls.own = query; return own } },
    club: { findUniqueOrThrow: async () => ({ reviewRubric: rubric }) },
    applicantRecusal: { findMany: async () => recused.map(applicationId => ({ applicationId })) },
    interviewPanelAssignment: { findMany: async () => panels },
  }
}

test('reviewer scores: one row per submitted written review, reviewer and overall score only', async () => {
  const t = scoresTx({ reviews: [review(1),
    review(2, { interviewerId: 'm-ian', score: 6, notes: null, rubricScores: null, interviewer: { user: { email: 'ian@virginia.edu', studentProfile: null } } }),
    review(3, { rubricScores: { categories: [{ id: CAT_OLD, label: 'Leadership', max: 5, score: 3 }], overall: 6, overridden: false } })] })
  const out = await reviewerScoresExport(t, 'club', leader, 'r1')
  assert.deepEqual(out.header, [...REVIEWER_SCORES_HEADER])
  assert.deepEqual(out.rows, [
    [id(1), 'ab1c', 'Ada', 'Lee1', 'Written review', 'Ivy Chen', '2027-01-20T15:00:00.000Z', '7.5', 'ivy@virginia.edu'],
    [id(2), 'ab2c', 'Ada', 'Lee2', 'Written review', 'ian@virginia.edu', '2027-01-20T15:00:00.000Z', '6', 'ian@virginia.edu'],
    [id(3), 'ab3c', 'Ada', 'Lee3', 'Written review', 'Ivy Chen', '2027-01-20T15:00:00.000Z', '7.5', 'ivy@virginia.edu'],
  ])
  const where = t.calls.reviews.where
  assert.deepEqual([where.submittedAt, where.roundId, where.stableRound, where.interviewer, where.application.clubId, where.application.studentId],
    [{ not: null }, 'r1', { clubId: 'club', type: { notIn: ['INTERVIEW', 'GROUP_INTERVIEW'] } }, { clubId: 'club' }, 'club', { not: 'u-lead' }], 'submitted reviews outside interview rounds, in this club, never the reader’s own application')
  assert.deepEqual(['notes', 'rubricScores'].filter(k => k in t.calls.reviews.select), [], 'neither notes nor the category breakdown are read: the screen shows other reviewers’ overall scores only')
  assert.deepEqual((await reviewerScoresExport(scoresTx({ reviews: [] }), 'club', leader, undefined)).rows, [])
  const all = scoresTx(); await reviewerScoresExport(all, 'club', leader)
  assert.deepEqual(all.calls.reviews.where.roundId, { not: null }, 'without a round filter: every round, never legacy unrounded rows')
})

test('reviewer scores: an imported score is left out once its matched member has reviewed the applicant themselves', async () => {
  const imported = (n, reviewerMemberId, name) => ({ applicationId: id(n), roundId: 'r1', score: 6, reviewerName: name, reviewerMemberId, importedAt: new Date('2027-01-22T15:00:00Z'), finalThoughts: null, applicantQuestions: null, notes: null,
    round: { name: 'Written review', order: 0, anonymousReview: false }, reviewerMember: reviewerMemberId ? { clubId: 'club', user: { email: 'ivy@virginia.edu', studentProfile: { firstName: 'Ivy', lastName: 'Chen' } } } : null, application: review(n).application })
  const t = scoresTx({ reviews: [review(1)] }), base = t.evaluation.findMany
  t.importedScore = { findMany: async () => [imported(1, 'm-ivy', 'Ivy'), imported(1, null, 'Priya Alum'), imported(2, 'm-ivy', 'Ivy')] }
  t.evaluation.findMany = async query => query.where.interviewerId?.in ? [{ applicationId: id(1), roundId: 'r1', interviewerId: 'm-ivy' }] : base(query)
  const { rows } = await reviewerScoresExport(t, 'club', leader, 'r1')
  assert.deepEqual(rows.map(r => [r[0], r[5], r[7], r[8]]), [[id(1), 'Ivy Chen', '7.5', 'ivy@virginia.edu'], [id(1), 'Priya Alum (imported)', '6', ''], [id(2), 'Ivy Chen (imported)', '6', 'ivy@virginia.edu']])
})

test('reviewer scores: blind rounds show label, reviewer and score only; recusal and unsubmitted own review hide peers', async () => {
  const blind = review(4, { stableRound: { name: 'Blind review', order: 0, anonymousReview: true } })
  const mine = review(5, { interviewerId: 'm-lead' })
  const peerBeforeMine = review(5, { interviewerId: 'm-ivy' })
  const peerOfPending = review(6, { interviewerId: 'm-ivy' })
  const out = await reviewerScoresExport(scoresTx({ reviews: [blind, mine, peerBeforeMine, peerOfPending, review(7)], recused: [id(7)],
    panels: [{ applicationId: id(5), roundId: 'r1' }, { applicationId: id(6), roundId: 'r1' }], own: [{ applicationId: id(5), roundId: 'r1' }] }), 'club', leader, 'r1')
  const byApp = out.rows.map(r => r[0])
  assert.deepEqual(byApp, [id(4), id(5), id(5)], 'assigned to 6 without submitting: no peer scores; recused from 7: nothing')
  const [blindRow] = out.rows
  assert.deepEqual([blindRow[1], blindRow[3], blindRow[6], blindRow[7]], ['', '', '', '7.5'], 'no computing ID, last name or time')
  assert.notEqual(blindRow[2], 'Ada')
  assert.equal(blindRow[5], 'Ivy Chen', 'the reviewer is shown, as in the applicant drawer')
  await assert.rejects(reviewerScoresExport(scoresTx(), 'club', { ...leader, interviewOffices: [] }), /interview leadership/)
  // Owing a review in the applicant's current round hides peers' reviews from earlier rounds too; the reader keeps their own.
  const firstRead = { name: 'First read', order: 0, anonymousReview: false }
  const app8 = { ...review(8).application, roundId: 'r1' }
  const peerEarlier = review(8, { roundId: 'r0', stableRound: firstRead, application: app8 })
  const mineEarlier = review(8, { interviewerId: 'm-lead', roundId: 'r0', stableRound: firstRead, application: app8, interviewer: { user: { email: 'lea@virginia.edu', studentProfile: { firstName: 'Lea', lastName: 'Lead' } } } })
  const owed = await reviewerScoresExport(scoresTx({ reviews: [peerEarlier, mineEarlier], panels: [{ applicationId: id(8), roundId: 'r1' }] }), 'club', leader)
  assert.deepEqual(owed.rows.map(r => r[5]), ['Lea Lead'], 'only the reader’s own review until they submit in the current round')
  const done = await reviewerScoresExport(scoresTx({ reviews: [peerEarlier, mineEarlier], panels: [{ applicationId: id(8), roundId: 'r1' }], own: [{ applicationId: id(8), roundId: 'r1' }] }), 'club', leader)
  assert.deepEqual(done.rows.map(r => r[5]), ['Ivy Chen', 'Lea Lead'], 'after submitting, peers’ earlier reviews show')
})

const app = (n, over = {}) => ({ id: id(n), roundId: 'r3', status: 'ACCEPTED', studentId: `u${n}`, decisionVersion: 1, recruitmentOffer: { status: 'PENDING' },
  round: { anonymousReview: false },
  student: { email: `s${n}@virginia.edu`, studentProfile: { firstName: `First${n}`, lastName: `Last${n}`, major: null, gradYear: 2028, transferStudent: false, gpa: null, satScore: null, actScore: null, scholarStatus: null, computingId: `cd${n}e`, phone: '+14345550123' } },
  evaluations: [], interviewAssignments: [], ...over })
function decisionsTx({ apps = [], notices = [], letters = [], sends = [], recused = [], users = [] } = {}) {
  const calls = {}
  return { calls,
    application: { findMany: async query => { calls.apps = query; return apps } },
    pipelineRound: { findMany: async () => [{ id: 'r3', name: 'Final round' }] },
    userNotification: { findMany: async query => { calls.notices = query; return notices } },
    decisionLetter: { findMany: async () => letters },
    auditLog: { findMany: async query => { calls.sends = query; return sends } },
    applicantRecusal: { findMany: async () => recused.map(applicationId => ({ applicationId })) },
    user: { findMany: async query => { calls.users = query; return users } },
  }
}

test('decisions: sent time from the decision notice, sender from that send’s audit row, letter, offer and offer-call phone', async () => {
  const sent = new Date('2027-02-10T22:00:00Z')
  const t = decisionsTx({
    apps: [app(1), app(2, { status: 'REJECTED', recruitmentOffer: null }), app(3, { decisionVersion: 2 }), app(4, { studentId: 'u-lead' }), app(5), app(6, { round: { anonymousReview: true } }), app(7, { recruitmentOffer: { status: 'REVOKED' } })],
    notices: [1, 2, 3, 4, 5, 6, 7].map(n => ({ eventKey: `decision:${id(n)}:1`, createdAt: sent })),
    letters: [{ id: 'letter-1', applicationId: id(1), version: 1 }, { id: 'letter-3', applicationId: id(3), version: 1 }],
    sends: [{ targetId: 'letter-1', actorId: 'u-pres', details: { applicationId: id(1), version: 1 } }, { targetId: id(2), actorId: 'u-vp', details: { applicationId: id(2), version: 1 } },
      { targetId: id(3), actorId: 'u-pres', details: { applicationId: id(3), version: 1 } }, { targetId: id(6), actorId: 'u-pres', details: { applicationId: id(6), version: 1 } }],
    recused: [id(5)],
    users: [{ id: 'u-pres', email: 'pres@virginia.edu', studentProfile: { firstName: 'Pat', lastName: 'Pres' } }, { id: 'u-vp', email: 'vp@virginia.edu', studentProfile: null }],
  })
  const out = await decisionsExport(t, 'club', leader, 'r3')
  assert.deepEqual(out.header, [...DECISIONS_HEADER])
  const row = n => out.rows.find(r => r[0] === id(n))
  assert.deepEqual(row(1), [id(1), 'cd1e', 'First1', 'Last1', 'Final round', 'Accepted', sent.toISOString(), 'Pat Pres', 1, 'Yes', 'Waiting for a reply', '(434) 555-0123'])
  assert.deepEqual(row(2).slice(5, 12), ['Not selected', sent.toISOString(), 'vp@virginia.edu', 1, 'No', '', ''], 'the sender of the decision they have now, found without a letter; no offer or phone for a rejection')
  assert.deepEqual(row(3).slice(6, 10), ['Not sent yet', '', 2, 'No'], 'a changed decision is a new version, not yet sent, so an earlier send names no one')
  assert.equal(row(3)[11], '', 'no phone until the current decision is sent')
  assert.equal(row(4)[11], '', 'no phone on the exporter’s own application')
  assert.equal(row(5)[11], '', 'no phone for an applicant the exporter is recused from')
  assert.deepEqual(row(7).slice(10, 12), ['Withdrawn', ''], 'no phone once the offer is withdrawn')
  assert.deepEqual([row(6)[1], row(6)[7], row(6)[11]], ['', '', ''], 'blind round: no computing ID, sender or phone')
  assert.ok(!row(6).slice(2, 4).some(cell => /First6|Last6/.test(String(cell))), 'and only the anonymous label, never the name')
  const where = t.calls.apps.where
  assert.deepEqual([where.clubId, where.status, where.decisionVersion, where.roundId], ['club', { in: ['ACCEPTED', 'WAITLISTED', 'REJECTED'] }, { gt: 0 }, 'r3'])
  assert.deepEqual(t.calls.sends.where, { clubId: 'club', action: 'recruitment.notification.created', targetId: { in: ['letter-1', id(2), id(3), id(4), id(5), id(6), id(7)] } })
  assert.deepEqual(t.calls.users.where.memberships, { some: { clubId: 'club' } }, 'a sender who isn’t in the club (OutClass support) is never named')
  assert.equal(out.applicants.length, out.rows.length, 'workbook applicant columns line up with rows')
  assert.deepEqual((await decisionsExport(decisionsTx(), 'club', leader)).rows, [])
  // Without decision access the phone is never included, even if the builder were reached.
  assert.equal((await decisionsExport(decisionsTx({ apps: [app(1)], notices: [{ eventKey: `decision:${id(1)}:1`, createdAt: sent }] }), 'club', { ...leader, permissions: ['data.export', 'applicants.identify'] })).rows[0][11], '')
})
