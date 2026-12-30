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
  assert.deepEqual(sheet.scoreSheetSummary(rows), { ready: 2, unmatched: 1, already: 0, skipped: 1, problems: 7, checkNames: 0, checkReviewers: 0, highest: 9 })
})

test('an email that isn’t a member’s is never kept as the reviewer: name only', () => {
  const rows = sheet.classifyScoreSheet(parse(['Email,Reviewer,Score', 's1@virginia.edu,alum@gmail.com,8', 's2@virginia.edu,lead@virginia.edu,8']), ctx())
  assert.deepEqual(statuses(rows), ['NO_REVIEWER', 'READY'])
  assert.match(rows[0].message, /Write the reviewer’s name/)
  assert.deepEqual([sheet.writtenReviewerName('  Alex  '), sheet.writtenReviewerName('lead@virginia.edu'), sheet.writtenReviewerName('')], ['Alex', 'Club member', 'Club member'])
  assert.match(read('actions/score-import.ts'), /reviewerName: writtenReviewerName\(r\.reviewerById \? "" : byRow\.get\(r\.rowNumber\)\?\.reviewer \?\? ""\),/, 'nor is a computing ID')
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

test('a score that says what it is out of must match the picked scale; a sheet with nothing above 5 is questioned at 10', () => {
  for (const [text, scale] of [['4/5', 10], ['4 / 5', 100], ['8/10', 5], ['80/100', 10], ['17/20', 10], ['4/x', 5]]) assert.equal(sheet.convertScore(text, scale), null, `${text} of ${scale}`)
  assert.deepEqual([sheet.convertScore('8/10', 10), sheet.convertScore('80/100', 100), sheet.convertScore('3.5/5', 5)], [{ original: 8, score: 8 }, { original: 80, score: 8 }, { original: 3.5, score: 7 }])
  const lines = ['Email,Reviewer,Score', 's1@virginia.edu,Alex,4/5', 's2@virginia.edu,Alex,5']
  const wrong = sheet.classifyScoreSheet(parse(lines), ctx())
  assert.deepEqual(statuses(wrong), ['BAD_SCORE', 'READY'])
  assert.match(wrong[0].message, /“4\/5” is out of 5, but the sheet is set to out of 10/)
  assert.deepEqual(statuses(sheet.classifyScoreSheet(parse(lines), ctx({ scale: 5 }))), ['READY', 'READY'])
  assert.equal(sheet.scoreSheetSummary(wrong).highest, 5)
  assert.deepEqual([sheet.looksOutOfFive(10, 5), sheet.looksOutOfFive(10, 5.5), sheet.looksOutOfFive(5, 5), sheet.looksOutOfFive(10, null)], [true, false, false, false])
  assert.match(read('components/score-sheet-importer.tsx'), /looksOutOfFive\(preview\.scale, preview\.summary\.highest\) && <p role="status"/)
})

test('a sheet with scores above the picked scale adds nothing until the scale is changed or checked', () => {
  const lines = ['Email,Reviewer,Score', 's1@virginia.edu,Alex,4', 's2@virginia.edu,Alex,8', 's2@virginia.edu,Kim,3', 'x@virginia.edu,Alex,9'], rows = parse(lines)
  const held = scale => sheet.holdForScale(sheet.classifyScoreSheet(rows, ctx({ scale })), sheet.rowsAboveScale(rows, scale))
  assert.deepEqual(sheet.rowsAboveScale(rows, 5), [3, 5], 'also on a row refused for another reason')
  assert.deepEqual(statuses(held(5)), ['CHECK_SCALE', 'BAD_SCORE', 'CHECK_SCALE', 'NOT_FOUND'], 'a 10-point sheet never adds its 4 and 3 as 8 and 6')
  assert.equal(sheet.scoreSheetSummary(held(5)).ready, 0); assert.equal(sheet.scoreSheetPlanKey(held(5)), '[]', 'so approve has nothing to add')
  assert.deepEqual(statuses(held(10)), ['READY', 'READY', 'READY', 'NOT_FOUND'])
  const above = (score, scale) => sheet.rowsAboveScale(parse(['Email,Reviewer,Score', `s1@virginia.edu,Alex,${score}`]), scale).length
  assert.deepEqual([above('88', 10), above('85%', 10), above('5', 5), above('5.0', 5), above('100', 100), above('8/10', 5), above('eleven', 10), above('', 10)], [1, 1, 0, 0, 0, 0, 0, 0])
  const src = read('actions/score-import.ts'), dialog = read('components/score-sheet-importer.tsx')
  assert.equal(src.match(/data\.scaleChecked \? classified : holdForScale\(classified, /g).length, 2, 'preview and approve both hold')
  assert.match(dialog, /setScaleChecked\(checked\)/); assert.match(dialog, /scaleChecked && next\.scale === scale\) \}/, 'another scale is a new question')
  assert.match(dialog, /NO_ANSWERS, false\) \}\}/, 'so is another sheet')
})

test('an exported sheet comes back without counting anyone twice: reviewer emails, “(imported)” rows and members written by name', () => {
  const exports = load('lib/club-exports.ts')
  for (const header of [exports.REVIEWER_SCORES_HEADER, exports.INTERVIEW_RESULTS_HEADER]) assert.match(header.at(-1), /er email$/, 'the reviewer’s email is in both exports')
  const id = '00000000-0000-4000-8000-00000000000a', members = { reviewed: new Set(['a:m1']), membersByName: new Map([['lead person', ['m1']], ['sam two', ['m2', 'm3']]]),
    members: [{ memberId: 'm1', first: 'Lead', last: 'Person' }, { memberId: 'm2', first: 'Sam', last: 'Two' }, { memberId: 'm3', first: 'Sam', last: 'Two' }],
    reviewerByEmail: new Map([['lead@virginia.edu', { memberId: 'm1', name: 'Lead Person' }]]) }
  const header = exports.REVIEWER_SCORES_HEADER.join(',')
  const back = sheet.classifyScoreSheet(parse([header, `${id},ab1c,Mia,Chen,First interview,Lead Person,2026-12-01,8,lead@virginia.edu`, `${id},ab1c,Mia,Chen,First interview,Priya Alum (imported),2026-12-02,6,`]), ctx(members))
  assert.deepEqual(statuses(back), ['ALREADY_REVIEWED', 'ALREADY_IMPORTED'])
  // An older export, or any sheet with names only: the member's own review still counts once.
  const names = sheet.classifyScoreSheet(parse(['Email,Reviewer,Score', 's1@virginia.edu,lead  person,8', 's2@virginia.edu,Lead Person,7', 's2@virginia.edu,Sam Two,6', 's2@virginia.edu,Alex,6']), ctx(members))
  assert.deepEqual(statuses(names), ['ALREADY_REVIEWED', 'ASK_REVIEWER', 'ASK_REVIEWER', 'READY'], 'a member written by name is never added until the leader says who it is')
  assert.deepEqual(names.map(r => r.checkReviewer), [false, true, true, false]); assert.match(names[1].message, /This could be a club member/)
  assert.equal(sheet.scoreSheetSummary(names).checkReviewers, 2)
  // The same reviewer by email on one row or upload and by name on another is one reviewer.
  const mixed = parse(['Email,Reviewer,Reviewer email,Score', 's2@virginia.edu,Lead,lead@virginia.edu,8', 's2@virginia.edu,Lead Person,,7'])
  assert.deepEqual(statuses(sheet.classifyScoreSheet(mixed, ctx(members))), ['READY', 'DUPLICATE'])
  assert.deepEqual(statuses(sheet.classifyScoreSheet(mixed.slice(0, 1), ctx({ ...members, imported: new Set(['b:name:lead person']) }))), ['ALREADY_IMPORTED'])
  // Two members with the same name, each matched by email, are two reviewers.
  const twins = { membersByName: new Map([['sam two', ['m2', 'm3']]]), reviewerByEmail: new Map([['sam2@virginia.edu', { memberId: 'm2', name: 'Sam Two' }], ['sam3@virginia.edu', { memberId: 'm3', name: 'Sam Two' }]]) }
  assert.deepEqual(statuses(sheet.classifyScoreSheet(parse(['Email,Reviewer,Reviewer email,Score', 's2@virginia.edu,Sam Two,sam2@virginia.edu,8', 's2@virginia.edu,Sam Two,sam3@virginia.edu,6']), ctx(twins))), ['READY', 'READY'])
  assert.deepEqual(statuses(sheet.classifyScoreSheet(mixed.slice(1), ctx({ ...members, imported: new Set(['b:member:m1']) }))), ['ALREADY_IMPORTED'])
})

test('a reviewer written by name only who could be a member is a question for the leader, and the answer decides whose score it is', () => {
  const people = [['m1', 'Ravi', 'Shah'], ['m2', 'Lena', 'Ortiz'], ['m3', 'Sam', 'Lee'], ['m4', 'Sam', 'Lee'], ['m5', 'José', 'Núñez Ortega']].map(([memberId, first, last]) => ({ memberId, first, last }))
  const could = name => sheet.likelyMembers(name, people).map(m => m.memberId).join()
  for (const [name, ids] of [['Ravi Shah', 'm1'], ['ravi', 'm1'], ['Shah, Ravi', 'm1'], ['Ravi S.', 'm1'], ['R. Shah', 'm1'], ['Bobby Shah', 'm1'], ['Lena O.', 'm2'], ['Sam Lee', 'm3,m4'], ['Sue Lee', 'm3,m4'], ['Jose Nunez', 'm5'],
    ['Priya Alum', ''], ['R', ''], ['', ''], ['Ravi & Lena', ''], ['ravi@gmail.com', '']]) assert.equal(could(name), ids, name || 'blank')
  assert.deepEqual(sheet.likelyMembers('Ravi Shah', [...people, { memberId: 'm6', first: 'Anya', last: 'Shah' }]).map(m => m.memberId), ['m1'], 'exactly the name: nobody else with that last name')

  const members = { members: people, membersByName: new Map([['ravi shah', ['m1']], ['lena ortiz', ['m2']], ['sam lee', ['m3', 'm4']]]), reviewerByEmail: new Map([['ravi@virginia.edu', { memberId: 'm1', name: 'Ravi Shah' }]]), reviewerByComputingId: new Map([['rs5rv', { memberId: 'm1', name: 'Ravi Shah' }]]) }
  const classify = (lines, over = {}) => sheet.classifyScoreSheet(parse(['Email,Reviewer,Reviewer email,Score', ...lines]), ctx({ ...members, ...over }))
  const ravi = ['s1@virginia.edu,Ravi,,8', 's2@virginia.edu,ravi,,7'], says = (...pairs) => ({ answers: new Map(pairs) })
  // Not answered: nothing is added, and one question covers every row with that name.
  const asked = classify([...ravi, 's1@virginia.edu,Priya Alum,,6'])
  assert.deepEqual(statuses(asked), ['ASK_REVIEWER', 'ASK_REVIEWER', 'READY'])
  assert.deepEqual(sheet.reviewerQuestions(asked), [{ name: 'Ravi', key: 'ravi', couldBe: ['m1'], rows: [2, 3] }])
  assert.deepEqual([sheet.scoreSheetSummary(asked).ready, sheet.scoreSheetSummary(asked).checkReviewers], [1, 2])
  // The member: the score is theirs, so their own review counts instead, whichever came first.
  const his = classify(ravi, { ...says(['ravi', 'm1']), reviewed: new Set(['a:m1']) })
  assert.deepEqual(his.map(r => [r.status, r.reviewerKey, r.reviewerMemberId, r.reviewerMatched]), [['ALREADY_REVIEWED', 'member:m1', 'm1', true], ['READY', 'member:m1', 'm1', true]])
  assert.match(his[1].message, /^Counts as Ravi Shah’s score\.$/)
  assert.equal(sheet.reviewerQuestions(his, new Map([['ravi', 'm1']])).length, 1, 'an answer can still be changed')
  // Someone else: kept as written, and never mixed up with the member, even with exactly the same name.
  const other = classify(['s1@virginia.edu,Ravi Shah,,8', 's1@virginia.edu,Ravi Shah,ravi@virginia.edu,5'], { ...says(['ravi shah', null]), reviewed: new Set(['b:m1']) })
  assert.deepEqual(other.map(r => [r.status, r.reviewerKey]), [['READY', 'name:ravi shah'], ['READY', 'member:m1']])
  assert.deepEqual(statuses(classify(['s1@virginia.edu,Ravi Shah,,8'], { ...says(['ravi shah', null]), reviewed: new Set(['a:m1']) })), ['READY'], 'an outside reviewer isn’t dropped for a member’s review')
  // One of two members with the same name; and the same person by nickname, by full name and by email is one reviewer.
  assert.deepEqual(classify(['s1@virginia.edu,Sam Lee,,8'], says(['sam lee', 'm4'])).map(r => [r.status, r.reviewerKey]), [['READY', 'member:m4']])
  assert.deepEqual(statuses(classify(['s1@virginia.edu,Ravi,,8', 's1@virginia.edu,Ravi Shah,,8', 's1@virginia.edu,R,ravi@virginia.edu,8'], says(['ravi', 'm1'], ['ravi shah', 'm1']))), ['READY', 'DUPLICATE', 'DUPLICATE'])
  assert.deepEqual(statuses(classify(['s1@virginia.edu,Ravi,,8'], { ...says(['ravi', 'm1']), imported: new Set(['a:name:ravi']) })), ['ALREADY_IMPORTED'], 'added by name before')
  // An answer for somebody the name can't be is no answer.
  assert.deepEqual(statuses(classify(['s1@virginia.edu,Ravi,,8'], says(['ravi', 'm2']))), ['ASK_REVIEWER'])
  // A computing ID typed under Reviewer is that member, and is never kept as a name.
  assert.deepEqual(classify(['s1@virginia.edu,RS5RV,,8', 's1@virginia.edu,zz9zz,,8']).map(r => [r.status, r.reviewerKey, r.reviewerById]), [['READY', 'member:m1', true], ['READY', 'name:zz9zz', false]])
  // No member IDs reach the browser, and each answer is part of what approve must find unchanged.
  const sent = JSON.stringify(sheet.scoreSheetRows(his)); for (const hidden of ['"m1"', 'couldBe', 'reviewerById']) assert.ok(!sent.includes(hidden), hidden)
  assert.notEqual(sheet.scoreSheetPlanKey(classify(ravi, says(['ravi', 'm1']))), sheet.scoreSheetPlanKey(classify(ravi, says(['ravi', null]))))
  const src = read('actions/score-import.ts'), dialog = read('components/score-sheet-importer.tsx')
  assert.match(src, /const memberToken = \(clubId: string, memberId: string\) => hash\(/)
  assert.equal(src.match(/user\.id, rows, (true|false), data\.reviewers\);/g).length, 2, 'preview and approve use the same answers')
  assert.match(dialog, /disabled=\{busy \|\| !preview\.summary\.ready \|\| !settled\}/, 'approve waits for every answer')
})

test('an email or computing ID means this season’s application; an earlier season’s needs its OutClass ID', () => {
  const at = n => new Date(Date.UTC(2026, 0, n)), app = (id, over = {}) => ({ id, status: 'IN_REVIEW', submittedAt: at(1), recruitmentCycle: { archivedAt: null }, ...over })
  const order = (...apps) => [apps, [...apps].reverse()].map(list => [...list].sort(sheet.currentApplicationFirst).map(a => a.id).join())
  const last = app('last', { status: 'REJECTED', submittedAt: at(20), recruitmentCycle: { archivedAt: at(25) } }), now = app('now', { submittedAt: null })
  assert.deepEqual(order(last, now), ['now,last', 'now,last'], 'whichever order the database lists them in')
  assert.deepEqual(order(app('rejected', { status: 'REJECTED', submittedAt: at(9) }), app('open')), ['open,rejected', 'open,rejected'])
  assert.deepEqual(order(app('older', { status: 'REJECTED' }), app('newer', { status: 'REJECTED', submittedAt: at(5) }), app('legacy', { status: 'REJECTED', recruitmentCycle: null })), ['newer,legacy,older', 'newer,legacy,older'])

  const old = { applicationId: 'old', inRound: true, personId: 'p1', earlierSeason: true }, current = { applicationId: 'a', inRound: true, personId: 'p1' }
  const id = '00000000-0000-4000-8000-0000000000ff', only = { byEmail: new Map([['s1@virginia.edu', old]]), byOutclassId: new Map([[id, old]]) }
  const rows = sheet.classifyScoreSheet(parse(['OutClass ID,Email,Reviewer,Score', ',s1@virginia.edu,Alex,8', `${id},,Alex,8`]), ctx(only))
  assert.deepEqual(statuses(rows), ['EARLIER_SEASON', 'READY']); assert.match(rows[0].message, /use its OutClass ID/)
  assert.equal(sheet.scoreSheetSummary(rows).problems, 1)
  // Both columns, same person, two seasons: the OutClass ID decides.
  const both = sheet.classifyScoreSheet(parse(['OutClass ID,Email,Reviewer,Score', `${id},s1@virginia.edu,Alex,8`]), ctx({ ...only, byEmail: new Map([['s1@virginia.edu', current]]) }))
  assert.deepEqual([both[0].status, both[0].applicationId], ['READY', 'old'])
})

test('a name that doesn’t fit the matched person is flagged, never revealed, and never asked where names are hidden', () => {
  const people = { byEmail: new Map([['s1@virginia.edu', { applicationId: 'a', inRound: true, name: { first: 'Ana', last: 'Brooks' } }], ['s2@virginia.edu', { applicationId: 'b', inRound: true, name: null }]]) }
  const rows = sheet.classifyScoreSheet(parse(['Email,Name,Reviewer,Score', 's1@virginia.edu,Cara Diaz,Alex,8', 's1@virginia.edu,Annie Brooks,Sam,8', 's1@virginia.edu,,Kim,8', 's2@virginia.edu,Cara Diaz,Alex,8']), ctx(people))
  assert.deepEqual(rows.map(r => [r.status, r.checkName]), [['READY', true], ['READY', false], ['READY', false], ['READY', false]])
  assert.match(rows[0].message, /^Check this row\. The name doesn’t match the applicant with this email\./)
  assert.equal(sheet.scoreSheetSummary(rows).checkNames, 1)
  const sent = JSON.stringify(sheet.scoreSheetRows(rows)); for (const hidden of ['Ana', '"Brooks"', 'first', 'personId']) assert.ok(!sent.includes(hidden), hidden)
  assert.match(read('actions/score-import.ts'), /name: profile && !blind && !a\.round\.anonymousReview \? /)
})

test('an upload can be undone as a whole, right away or by choosing the same file again', () => {
  const src = read('actions/score-import.ts'), dialog = read('components/score-sheet-importer.tsx')
  assert.match(src, /undoScoreSheetCommand[\s\S]*?await authorize\(tx, data\.clubId, user\.id, true\);[\s\S]*?importedScore\.deleteMany\(\{ where: thisSheet\(data\.clubId, data\.roundId, fileHash, user\.id, member\.id\) \}\)/, 'same people as the upload; only this file, only this round')
  assert.match(dialog, /onClick=\{\(\) => void undo\(\)\}>Undo this upload<\/Button>/)
  assert.match(dialog, /preview\.fromThisSheet > 0 && [\s\S]*?Undo that upload<\/Button>/)
  assert.match(dialog, /confirmDialog\(\{ title: "Undo this upload\?"/)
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
  assert.equal(src.match(/\.\.\.notOwnOrRecused\(/g).length, 2, 'removal and undo skip own and recused applications')
  assert.match(src, /OR: or, studentId: \{ not: userId \} \},\n\s+select: \{ id: true, studentId: true, recusals: \{ where: \{ memberId: member\.id, liftedAt: null \}/, 'and so does matching')
  assert.match(src, /if \(!steppedAway\.has\(a\.id\)\) byOutclassId\.set/)
  for (const a of ['recruitment.scores.sheet-import', 'recruitment.scores.sheet-preview', 'recruitment.scores.import-remove', 'recruitment.scores.sheet-undo']) assert.ok(src.includes(a), a)
  assert.deepEqual([...src.matchAll(/^export async function (\w+)/gm)].map(m => m[1]), ['previewScoreSheet', 'confirmScoreSheet', 'undoScoreSheet', 'removeImportedScore'])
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
