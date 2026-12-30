const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// Reviewer scores and interview results from a sheet (lib/score-sheet.ts, actions/score-import.ts). Owner decisions
// (Dec 29): imported scores count in the round average, labelled imported; reviewers are matched to members by email or
// computing ID, otherwise kept as written; interview results keep their notes; scores are converted from the picked scale.
function load(file) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    name => name.startsWith('@/') ? load(`${name.slice(2)}.ts`) : require(name), mod, mod.exports)
  return mod.exports
}
const sheet = load('lib/score-sheet.ts')
const summary = load('lib/interview-review-summary.ts')
const read = file => fs.readFileSync(file, 'utf8')
const app = (id, inRound = true) => ({ applicationId: id, inRound })
const ctx = (over = {}) => ({
  roundName: 'First interview', scale: 10, kind: 'INTERVIEW', blind: false,
  byOutclassId: new Map([['00000000-0000-4000-8000-00000000000a', app('a')], ['00000000-0000-4000-8000-00000000000c', app('c', false)]]),
  byComputingId: new Map([['ab1c', app('a')], ['bc2d', app('b')]]),
  byEmail: new Map([['s1@virginia.edu', app('a')], ['s2@virginia.edu', app('b')]]),
  reviewerByEmail: new Map([['lead@virginia.edu', { memberId: 'm1' }]]), reviewerByComputingId: new Map([['ld9q', { memberId: 'm1' }]]),
  imported: new Set(), reviewed: new Set(), ...over,
})
const parse = lines => sheet.parseScoreSheet(lines.join('\n'))
const statuses = rows => rows.map(r => r.status)

test('reads the exports’ own columns back, and common variants', () => {
  const [row] = parse(['OutClass ID,Computing ID,First name,Last name,Round,Interviewer,Submitted,Score,Final thoughts,Applicant’s questions,Additional notes',
    '00000000-0000-4000-8000-00000000000a,ab1c,Mia,Chen,First interview,Lead Person,2026-12-01,8.5,Strong,Asked about budget,Follow up'])
  assert.deepEqual([row.outclassId, row.computingId, row.applicant, row.reviewer, row.round, row.score, row.finalThoughts, row.applicantQuestions, row.notes],
    ['00000000-0000-4000-8000-00000000000a', 'ab1c', 'Mia Chen', 'Lead Person', 'First interview', '8.5', 'Strong', 'Asked about budget', 'Follow up'])
  const [variant] = parse(['Applicant email,Reviewer email,Overall score,Comments', 's1@virginia.edu,lead@virginia.edu,4,Fine'])
  assert.deepEqual([variant.email, variant.reviewerEmail, variant.score, variant.notes], ['s1@virginia.edu', 'lead@virginia.edu', '4', 'Fine'])
  assert.throws(() => parse(['Name,Score', 'Mia,8']), /OutClass ID, Computing ID or Email/)
  assert.throws(() => parse(['Email,Score', 's1@virginia.edu,8']), /Reviewer/)
  assert.throws(() => parse(['Email,Reviewer', 's1@virginia.edu,Lead']), /Score column/)
  assert.throws(() => parse(['Email,Email,Reviewer,Score', 'a,b,c,8']), /same column twice/)
})

test('converts from the picked scale to /10, and refuses what can’t be a 1–10 score', () => {
  assert.deepEqual(sheet.convertScore('4', 5), { original: 4, score: 8 })
  assert.deepEqual(sheet.convertScore('80', 100), { original: 80, score: 8 })
  assert.deepEqual(sheet.convertScore('8.5', 10), { original: 8.5, score: 8.5 })
  assert.deepEqual(sheet.convertScore('4 / 5', 5), { original: 4, score: 8 })
  assert.deepEqual(sheet.convertScore('85%', 100), { original: 85, score: 8.5 })
  for (const [text, scale] of [['0', 10], ['6', 5], ['101', 100], ['five', 10], ['', 10], ['-2', 10], ['9', 100], ['1e1', 10]]) assert.equal(sheet.convertScore(text, scale), null, `${text} of ${scale}`)
})

test('explains every row it won’t add, matches applicants never by name, and reviewers by email or computing ID', () => {
  const rows = sheet.classifyScoreSheet(parse(['Email,Computing ID,Name,Reviewer,Reviewer email,Round,Score',
    's1@virginia.edu,,Mia,Lead,lead@virginia.edu,,8',     // READY, matched member
    's2@virginia.edu,,Ben,Alex From Sheet,,,7',            // READY, kept as written
    's1@virginia.edu,,Mia,Lead,lead@virginia.edu,,9',      // DUPLICATE (same applicant and reviewer)
    'x@virginia.edu,,Nobody,Lead,,,8',                     // NOT_FOUND
    ',,Mia Chen,Lead,,,8',                                 // NOT_FOUND: names don't match applicants
    's1@virginia.edu,bc2d,Mixed,Lead,,,8',                 // NOT_FOUND: two applicants
    's2@virginia.edu,,Ben,Sam,,Second interview,8',         // WRONG_ROUND
    's2@virginia.edu,,Ben,Sam,,,eleven',                   // BAD_SCORE
    's2@virginia.edu,,Ben,,,,8',                           // NO_REVIEWER
    ',,,,,,']), ctx())                                     // SKIPPED
  assert.deepEqual(statuses(rows), ['READY', 'READY', 'DUPLICATE', 'NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND', 'WRONG_ROUND', 'BAD_SCORE', 'NO_REVIEWER', 'SKIPPED'])
  assert.deepEqual([rows[0].reviewerMatched, rows[0].reviewerMemberId, rows[0].reviewerKey], [true, 'm1', 'member:m1'])
  assert.deepEqual([rows[1].reviewerMatched, rows[1].reviewerMemberId, rows[1].reviewerKey], [false, null, 'name:alex from sheet'])
  assert.match(rows[1].message, /kept as written/)
  assert.deepEqual(sheet.scoreSheetSummary(rows), { ready: 2, unmatched: 1, already: 0, skipped: 1, problems: 7 })
})

test('an email that isn’t a member’s is never kept as the reviewer: name only', () => {
  const rows = sheet.classifyScoreSheet(parse(['Email,Reviewer,Score', 's1@virginia.edu,alum@gmail.com,8', 's2@virginia.edu,lead@virginia.edu,8']), ctx())
  assert.deepEqual(statuses(rows), ['NO_REVIEWER', 'READY'])
  assert.match(rows[0].message, /Write the reviewer’s name/)
  assert.deepEqual([sheet.writtenReviewerName('  Alex  '), sheet.writtenReviewerName('lead@virginia.edu'), sheet.writtenReviewerName('')], ['Alex', 'Club member', 'Club member'])
  assert.match(read('actions/score-import.ts'), /reviewerName: writtenReviewerName\(byRow\.get\(r\.rowNumber\)\?\.reviewer \?\? ""\),/)
})

test('never double counts: a member’s own OutClass review wins, an earlier import isn’t added twice; the round must be reached', () => {
  const lines = ['Email,Reviewer,Reviewer email,Score', 's1@virginia.edu,Lead,lead@virginia.edu,8', 's2@virginia.edu,Alex,,7']
  const rows = sheet.classifyScoreSheet(parse(lines), ctx({ reviewed: new Set(['a:m1']), imported: new Set(['b:name:alex']) }))
  assert.deepEqual(statuses(rows), ['ALREADY_REVIEWED', 'ALREADY_IMPORTED'])
  const notReached = sheet.classifyScoreSheet(parse(['OutClass ID,Reviewer,Score', '00000000-0000-4000-8000-00000000000c,Lead,8']), ctx())
  assert.equal(notReached[0].status, 'NOT_IN_ROUND')
})

test('blind rounds match by OutClass ID only, so an upload never ties an anonymous applicant to a name', () => {
  const blind = ctx({ blind: true, byComputingId: new Map(), byEmail: new Map() })
  const rows = sheet.classifyScoreSheet(parse(['OutClass ID,Email,Reviewer,Score', '00000000-0000-4000-8000-00000000000a,,Lead,8', ',s1@virginia.edu,Lead,8']), blind)
  assert.deepEqual(statuses(rows), ['READY', 'NOT_FOUND'])
  assert.match(rows[1].message, /blind: use the OutClass ID/)
})

test('notes come only with interview results; the browser gets no IDs or note text, and the plan includes the notes', () => {
  const lines = ['Email,Reviewer,Score,Final thoughts,Additional notes', 's1@virginia.edu,Lead,8,Strong,Follow up']
  const interview = sheet.classifyScoreSheet(parse(lines), ctx())
  assert.deepEqual([interview[0].finalThoughts, interview[0].notes, interview[0].hasNotes], ['Strong', 'Follow up', true])
  const review = sheet.classifyScoreSheet(parse(lines), ctx({ kind: 'REVIEW' }))
  assert.deepEqual([review[0].finalThoughts, review[0].notes, review[0].hasNotes], [null, null, false])
  const sent = JSON.stringify(sheet.scoreSheetRows(interview))
  for (const hidden of ['"a"', 'Strong', 'Follow up', 'name:lead', 'member:m', 'reviewerKey', 'applicationId']) assert.ok(!sent.includes(hidden), hidden)
  assert.match(sheet.scoreSheetPlanKey(interview), /Strong/)
  assert.equal(sheet.scoreKindForRound('GROUP_INTERVIEW'), 'INTERVIEW'); assert.equal(sheet.scoreKindForRound('APPLICATION_REVIEW'), 'REVIEW')
})

test('the average counts imported scores and says so; they never fill or excuse a panel seat', () => {
  const s = summary.submittedScoreSummary([{ interviewerId: 'm1', score: 8, submittedAt: new Date() }], ['m1', 'm2'], [{ id: 'i1', score: 6 }, { id: 'i2', score: 11 }])
  assert.deepEqual(s, { average: 7, submitted: 2, required: 2, provisional: true, imported: 1 }, 'm2 still owes a review; the out-of-range import is ignored')
  assert.deepEqual(summary.submittedScoreSummary([], [], [{ id: 'i1', score: 9 }]), { average: 9, submitted: 1, required: 0, provisional: false, imported: 1 })
  assert.equal(summary.submittedScoreSummary([{ interviewerId: 'm1', score: 8, submittedAt: new Date() }], ['m1']).imported, undefined, 'no imported field without imports')
  assert.equal(summary.scoredEvaluationsLabel(3, 1), '3 scored evaluations, 1 imported')
  assert.equal(summary.compactRoundScore({ average: 9, submitted: 1, imported: 1 }), '9.0 / 10 · 1 scored evaluation, 1 imported')
  assert.equal(summary.compactRoundScore({ average: 9, submitted: 1 }), '9.0 / 10')
})

test('the action: president-only permission, interview leadership, the switch, the plan; it never writes an Evaluation', () => {
  const src = read('actions/score-import.ts')
  assert.match(src, /^"use server";/)
  assert.match(src, /const caps = SCORE_IMPORT_PERMISSIONS;/)
  assert.match(src, /if \(!interviewCapabilities\(member\)\.readClosing\) throw new ActionError/)
  assert.match(src, /if \(!\(await clubHasFeature\(tx, clubId, "csvExport"\)\)\) throw new ActionError/)
  assert.match(src, /findFirst\(\{ where: \{ id: roundId, clubId, archivedAt: null \}/)
  assert.match(src, /if \(hash\(scoreSheetPlanKey\(preview\)\) !== data\.planKey\) throw new ActionError\([^)]*"STALE"\)/)
  assert.match(src, /tx\.importedScore\.createMany\(/)
  assert.doesNotMatch(src, /evaluation\.(create|update|upsert|delete)/, 'never a member’s own review')
  assert.match(src, /SELECT id FROM "Application" WHERE id=ANY\(\$\{lockIds\}::text\[\]\) ORDER BY id FOR SHARE/)
  assert.match(src, /const computingIds = blind \? \[\] : lower/, 'blind rounds read no computing IDs or emails')
  assert.match(src, /removeImportedScoreCommand[\s\S]*const member = await authorize\(tx, data\.clubId, user\.id, true\);/, 'removal: same people as the upload')
  assert.match(src, /const notOwnOrRecused = \(userId: string, memberId: string\) => \(\{ studentId: \{ not: userId \}, recusals: \{ none: \{ memberId, liftedAt: null \} \} \}\);/)
  assert.equal(src.match(/\.\.\.notOwnOrRecused\(/g).length, 2, 'matching and removal both skip own and recused applications')
  for (const a of ['recruitment.scores.sheet-import', 'recruitment.scores.sheet-preview', 'recruitment.scores.import-remove']) assert.ok(src.includes(a), a)
  assert.deepEqual([...src.matchAll(/^export async function (\w+)/gm)].map(m => m[1]), ['previewScoreSheet', 'confirmScoreSheet', 'removeImportedScore'])
})

test('every average that other reviewers’ scores feed takes imported scores under the same check', () => {
  assert.match(read('lib/application-review-visibility.ts'), /submittedScoreSummary\([^;]*\(app\.importedScores \?\? \[\]\)\.filter\(r => r\.roundId === app\.roundId\)\) : null;/)
  for (const file of ['lib/pipeline-summary.ts', 'lib/pipeline-detail.ts', 'lib/ranked-review-read.ts']) assert.match(read(file), /importedScores: \{ select: \{ id: true, roundId: true, score: true, reviewerMemberId: true\b/, file)
  assert.match(read('lib/pipeline-detail.ts'), /delete \(safe as Partial<typeof raw>\)\.importedScores;/, 'raw imported scores never reach the browser')
  const kits = read('actions/interview-kits.ts')
  assert.match(kits, /submittedScoreSummary\(evaluations, assignments[^;]*, imported\);/)
  assert.match(kits, /imported\.get\(importedPairKey\(row\.applicationId, row\.roundId\)\) \?\? \[\]\);/)
  assert.match(kits, /if \(!imported\.length \|\| !access\.caps\.readClosing\) return summary;/, 'individual imported scores and notes only for interview leadership')
  assert.match(read('utils/voting-room-presentation.ts'), /if\(selected\.thoughts&&viewer\.readClosing\)for\(const r of importedRows\)/, 'voting: imported thoughts only for interview leadership')
  assert.match(read('lib/pipeline-page-read.ts'), /importedScores: _importedScores, \.\.\.metadataSelect/, 'the cheap page read carries no scores')
  const room = read('utils/voting-room-presentation.ts')
  assert.match(room, /tx\.importedScore\.findMany\(\{where:\{clubId,applicationId,roundId:\{in:ids\},kind:"INTERVIEW"/, 'voting: only the rounds this viewer may already read')
  assert.match(room, /\(imported\)`/)
  assert.match(read('actions/applicant-intelligence.ts'), /round: \{ clubId: data\.clubId, anonymousReview: false \}/)
  // Per-member calibration and the interviewer's own history are about members' own scoring: imported scores stay out.
  for (const file of ['actions/recruiting-insights.ts', 'lib/interview-score-history.ts']) assert.doesNotMatch(read(file), /importedScore/, file)
  const exports = read('lib/club-exports.ts')
  assert.match(exports, /for \(const r of await importedScoreRows\(tx, clubId, member, "INTERVIEW", roundId\)\) rows\.push/)
  assert.match(exports, /for \(const r of await importedScoreRows\(tx, clubId, member, "REVIEW", roundId\)\) rows\.push/)
  assert.match(exports, /\(imported\)`/)
})

test('the migration adds one server-only table, and rounds holding imported scores are archived, never deleted', () => {
  const sql = read('prisma/migrations/20261229140000_imported_scores/migration.sql')
  const statements = sql.replace(/--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)
  assert.ok(statements.every(s => !/^(ALTER TABLE "(?!ImportedScore")|DROP|UPDATE|DELETE FROM|TRUNCATE)/i.test(s)), 'additive only')
  assert.match(sql, /GRANT SELECT,INSERT,DELETE ON "ImportedScore" TO outclass_production_app/)
  assert.match(sql, /"ImportedScore_score_range" CHECK \("score" >= 1 AND "score" <= 10\)/)
  assert.match(sql, /"roundId"\) REFERENCES "PipelineRound"\("id"\) ON DELETE RESTRICT/)
  assert.match(read('actions/club-settings.ts'), /importedApplications: true,\n\s+importedScores: true,/)
})

test('the menu offers it only with the permission, interview leadership and the switch', () => {
  const ws = read('components/views/leader-dashboard/live-leader-workspace.tsx')
  assert.match(ws, /const scoreImport = csvOn && SCORE_IMPORT_PERMISSIONS\.every\(permission => hasPermission\(membership, permission\)\) && interviewCapabilities\(membership\)\.readClosing/)
  assert.match(ws, /\{scoreImport && <DropdownMenuItem className="pl-8" onSelect=\{\(\) => requestAnimationFrame\(\(\) => setScoresOpen\(true\)\)\}>Scores or interview results…<\/DropdownMenuItem>\}/)
  assert.match(read('components/score-sheet-importer.tsx'), /Approve and add \{plural\(preview\.summary\.ready, "score"\)\}/)
})
