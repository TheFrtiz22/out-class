const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// Applicant import rules (lib/applicant-import-sheet.ts): read a Google Forms export, match columns to the
// club's questions, convert answers to how the form stores them, and say why a row won't be imported.
function load(file) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText)(
    name => name.startsWith('@/') ? load(fs.existsSync(`${name.slice(2)}.ts`) ? `${name.slice(2)}.ts` : `${name.slice(2)}.tsx`) : require(name), mod, mod.exports)
  return mod.exports
}
const sheet = load('lib/applicant-import-sheet.ts')
const { toCsv } = load('lib/csv.ts')
const { planApplicantSheet, classifyApplicantSheet, convertAnswer, applicantSheetSummary, applicantSheetPlanKey, promptKey } = sheet

const q = (n, over = {}) => ({ id: `q${n}`, prompt: `Question ${n}`, type: 'ESSAY', options: [], ...over })
const questions = [
  q(1, { prompt: 'Why do you want to join?' }),
  q(2, { prompt: 'Year', type: 'MULTIPLE_CHOICE', options: ['First year', 'Second year', 'Third year', 'Fourth year'] }),
  q(3, { prompt: 'Which teams interest you?', type: 'MULTI_SELECT', options: ['Events', 'Finance, Ops', 'Design'] }),
  q(4, { prompt: 'Resume', type: 'FILE_UPLOAD' }),
  q(5, { prompt: 'Anything else?', type: 'SHORT_ANSWER' }),
]
const none = { pendingEmails: new Set(), appliedEmails: new Set() }
const run = (rows, ctx = none) => {
  const { plan, records } = planApplicantSheet(toCsv(rows[0], rows.slice(1)), questions)
  return { plan, rows: classifyApplicantSheet(records, plan, questions, ctx) }
}

test('a Google Forms export: email, timestamp, names, and question columns matched by wording', () => {
  const { plan, rows } = run([
    ['Timestamp', 'Email Address', 'First Name', 'Last Name', 'Why do you want to join? *', 'YEAR', 'Which teams interest you?', 'Resume', 'How did you hear about us?'],
    ['12/1/2026 14:03:22', 'Ada1@Virginia.edu', 'Ada', 'Lovelace', 'To build things.', 'second year', 'Events, Finance, Ops', 'https://drive.google.com/x', 'A friend'],
  ])
  assert.deepEqual(plan.matched.map(m => m.questionId), ['q1', 'q2', 'q3', 'q4'])
  assert.deepEqual(plan.unanswered.map(u => u.questionId), ['q5'])
  assert.deepEqual(plan.extraHeaders, ['How did you hear about us?'])
  const [row] = rows
  assert.equal(row.status, 'READY')
  assert.equal(row.email, 'ada1@virginia.edu')
  assert.equal(row.name, 'Ada Lovelace')
  assert.equal(row.submittedAt, '2026-12-01T14:03:22.000Z')
  assert.deepEqual(row.answers, [
    { questionId: 'q1', response: 'To build things.' },
    { questionId: 'q2', response: 'Second year' },
    { questionId: 'q3', response: JSON.stringify(['Events', 'Finance, Ops']) },
  ])
  // The file link and the extra column are kept as written for the student and the club to see.
  assert.deepEqual(row.extraAnswers, [{ label: 'Resume', response: 'https://drive.google.com/x' }, { label: 'How did you hear about us?', response: 'A friend' }])
  assert.equal(row.unconverted, 1)
  assert.match(row.message, /1 answer didn’t fit/)
})

test('answers that do not fit a choice question are kept as written, never stored as a wrong choice', () => {
  assert.equal(convertAnswer(questions[1], 'Fifth year'), null)
  assert.equal(convertAnswer(questions[2], 'Events, Marketing'), null)
  assert.equal(convertAnswer(questions[2], ''), '')
  assert.equal(convertAnswer(questions[2], 'design'), JSON.stringify(['Design']))
  assert.equal(convertAnswer(q(9, { type: 'MULTIPLE_CHOICE', options: [] }), 'anything'), 'anything')
  assert.equal(convertAnswer(questions[0], '  line one\r\nline two  '), 'line one\nline two')
  assert.equal(promptKey('Why do you want to join? *'), promptKey('why do you want to JOIN'))
})

test('a computing ID stands in for the email; rows that cannot be claimed or would duplicate are explained', () => {
  const { rows } = run([
    ['Computing ID', 'Email', 'Name', 'Anything else?'],
    ['abc1de', '', 'Ann', 'hi'],
    ['', 'someone@gmail.com', 'Gus', ''],
    ['', 'ADA1@virginia.edu', 'Ada', ''],
    ['', 'ada1@virginia.edu', 'Ada again', ''],
    ['', 'bob2@virginia.edu', 'Bob', ''],
    ['', 'cy3@virginia.edu', 'Cy', ''],
    ['', '', '', ''],
    ['', '', 'Nameless', 'answer'],
  ], { pendingEmails: new Set(['bob2@virginia.edu']), appliedEmails: new Set(['cy3@virginia.edu']) })
  assert.deepEqual(rows.map(r => r.status), ['READY', 'INVALID_EMAIL', 'DUPLICATE', 'READY', 'ALREADY_IMPORTED', 'ALREADY_APPLIED', 'SKIPPED', 'INVALID_EMAIL'])
  assert.equal(rows[0].email, 'abc1de@virginia.edu')
  assert.match(rows[1].message, /@virginia\.edu/)
  assert.match(rows[2].message, /Same email as row 5, which comes later on the sheet, so that one is used/)
  assert.deepEqual(applicantSheetSummary(rows), { ready: 2, skipped: 4, problems: 2 })
  assert.equal(applicantSheetPlanKey(rows), JSON.stringify([[2, 'abc1de@virginia.edu'], [5, 'ada1@virginia.edu']]))
})

test('someone who sent the form twice: their newest response is used, by the form’s time, whatever order the sheet is in', () => {
  const answer = q(5, { prompt: 'Anything else?', type: 'SHORT_ANSWER' }), head = ['Timestamp', 'Email', 'Anything else?']
  const used = (...lines) => { const { rows } = run([head, ...lines.map(([time, text]) => [time, 'ada1@virginia.edu', text])])
    assert.equal(rows.filter(r => r.status === 'READY').length, 1); assert.ok(rows.every(r => ['READY', 'DUPLICATE'].includes(r.status)))
    return [rows.find(r => r.status === 'READY').answers.find(a => a.questionId === answer.id).response, rows] }
  // Oldest first (a form's own order), and newest first (a sorted sheet).
  assert.equal(used(['12/1/2026 9:00:00', 'old'], ['12/1/2026 14:00:00', 'new'])[0], 'new')
  const [text, rows] = used(['12/2/2026 9:00:00', 'new'], ['12/1/2026 14:00:00', 'old'], ['11/30/2026 14:00:00', 'oldest'])
  assert.equal(text, 'new')
  assert.equal(rows[0].message, 'The newest of 3 responses from this email.')
  assert.match(rows[1].message, /Same email as row 2, which is newer, so that one is used/)
  // Noon and midnight, a year change, and Google Forms' own download, across the end of daylight saving time.
  assert.equal(used(['12/1/2026 1:05:00 PM', 'new'], ['12/1/2026 11:59:00 AM', 'old'])[0], 'new')
  assert.equal(used(['12/1/2026 12:05:00 PM', 'new'], ['12/1/2026 12:59:00 AM', 'old'])[0], 'new')
  assert.equal(used(['2026/11/01 1:10:00 AM EST', 'new'], ['2026/11/01 1:40:00 AM EDT', 'old'])[0], 'new')
  assert.equal(used(['12/1/26 14:00:00', 'new'], ['12/31/25 14:00:00', 'old'])[0], 'new')
  // The same minute, or a time missing or unreadable on any of them: the last on the sheet, and it says so.
  assert.equal(used(['12/1/2026 9:00', 'old'], ['12/1/2026 9:00', 'new'])[0], 'new')
  const [last, untimed] = used(['12/2/2026 9:00', 'first'], ['', 'middle'], ['12/1/2026 9:00', 'last'])
  assert.deepEqual([last, untimed[2].message], ['last', 'The last of 3 responses from this email.'])
  assert.equal(used(['25/12/2026 9:00', 'first'], ['26/11/2026 9:00', 'last'])[0], 'last', 'no 25th month: not read as another date')
  assert.equal(used(['25/12/2026 9:00', 'first'], ['26/11/2026 9:00', 'last'])[1][0].submittedAt, null)
})

test('the forms’ times are read as written, with the zone when they give one', () => {
  const at = time => run([['Timestamp', 'Email'], [time, 'ada1@virginia.edu']]).rows[0].submittedAt
  for (const [time, iso] of [['12/1/2026 14:03:22', '2026-12-01T14:03:22.000Z'], ['12/1/2026 2:03:22 PM', '2026-12-01T14:03:22.000Z'], ['2026/12/01 2:03:22 PM EST', '2026-12-01T19:03:22.000Z'],
    ['2026/10/01 12:00:00 AM EDT', '2026-10-01T04:00:00.000Z'], ['12/1/26 14:03', '2026-12-01T14:03:00.000Z'], ['2026-12-01 14:03:22', at('2026-12-01 14:03:22')], ['2/30/2026 9:00', null], ['12/1/2026 25:00', null], ['soon', null], ['12/1/2099 9:00', null]]) assert.equal(at(time), iso, time)
  assert.equal(run([['Completion time', 'Email'], ['12/1/26 14:03', 'ada1@virginia.edu']]).rows[0].submittedAt, '2026-12-01T14:03:00.000Z')
})

test('someone the club already rejected is left out and says why; a newer response than the one waiting is pointed out', () => {
  const lines = [['Timestamp', 'Email', 'Name'], ['12/3/2026 9:00', 'ada1@virginia.edu', 'Ada'], ['12/3/2026 9:00', 'bob2@virginia.edu', 'Bob'], ['12/3/2026 9:00', 'cy3@virginia.edu', 'Cy'], ['12/3/2026 9:00', 'di4@virginia.edu', 'Di']]
  const { rows } = run(lines, { pendingEmails: new Set(['bob2@virginia.edu', 'cy3@virginia.edu']), pendingSubmitted: new Map([['bob2@virginia.edu', '2026-12-01T09:00:00.000Z'], ['cy3@virginia.edu', '2026-12-03T09:00:00.000Z']]),
    appliedEmails: new Set(['di4@virginia.edu']), rejectedEmails: new Set(['ada1@virginia.edu', 'di4@virginia.edu']) })
  assert.deepEqual(rows.map(r => r.status), ['ALREADY_REJECTED', 'ALREADY_IMPORTED', 'ALREADY_IMPORTED', 'ALREADY_APPLIED'], 'an open application wins over an older rejection')
  assert.match(rows[0].message, /already rejected them\. They can’t apply again until your next recruitment cycle/)
  assert.match(rows[1].message, /use this newer one, withdraw that one/); assert.match(rows[2].message, /the earlier import stays/)
  assert.deepEqual(applicantSheetSummary(rows), { ready: 0, skipped: 4, problems: 0 })
  assert.equal(applicantSheetPlanKey(rows), '[]')
})

test('a question whose wording looks like a special column still counts as the question', () => {
  const qs = [q(1, { prompt: 'Name' })]
  const { plan, records } = planApplicantSheet(toCsv(['Email', 'Name'], [['a1@virginia.edu', 'Pat']]), qs)
  assert.deepEqual(plan.matched.map(m => m.questionId), ['q1'])
  assert.deepEqual(classifyApplicantSheet(records, plan, qs, none)[0].answers, [{ questionId: 'q1', response: 'Pat' }])
})

test('a long written answer is kept whole; one past the limit is refused with its row; other sheets keep their own limit', () => {
  const essay = 'word '.repeat(1200).trim()
  const { rows } = run([['Email', 'Why do you want to join?', 'Extra'], ['a1@virginia.edu', essay, essay]])
  assert.equal(rows[0].status, 'READY')
  assert.equal(rows[0].answers[0].response, essay)
  assert.equal(rows[0].extraAnswers[0].response, essay)
  const tooLong = [['a1@virginia.edu', 'ok'], ['b2@virginia.edu', 'line\nbreak'], ['c3@virginia.edu', 'x'.repeat(30001)]]
  assert.throws(() => planApplicantSheet(toCsv(['Email', 'Why do you want to join?'], tooLong), questions), /^\w*Error: Row 4 has an answer longer than 30,000 characters\. Shorten it/)
  assert.doesNotThrow(() => planApplicantSheet(toCsv(['Email', 'Why do you want to join?'], [['c3@virginia.edu', 'x'.repeat(30000)]]), questions))
  const { parseCsvRecords } = load('lib/csv.ts')
  assert.throws(() => parseCsvRecords(`a,${'x'.repeat(2001)}`, { maxBytes: 1e6, maxRows: 5, maxColumns: 5, tooManyColumns: '' }), /cannot exceed 2,000 characters/)
})

test('who applied: the applicant’s own email with a school address, then a computing ID; never someone else’s email by guess', () => {
  const plan = (header, ...rows) => sheet.matchApplicantColumns(sheet.readApplicantSheet(toCsv(header, rows)), questions)
  const uses = (...args) => { const p = plan(...args); return [p.uses, p.needsEmail, p.emailHint] }
  // Google Forms' own column is a personal account; the form asked for the UVA email separately.
  assert.deepEqual(uses(['Email Address', 'What is your UVA email?', 'Why?'], ['pat@gmail.com', 'pat1@virginia.edu', 'x']), [['extra', 'email', 'extra'], false, null])
  assert.deepEqual(uses(['Email Address', 'Please enter your UVA email'], ['pat1@virginia.edu', 'pat1@virginia.edu'], ['sam@gmail.com', 'sam2@virginia.edu']), [['extra', 'email'], false, null])
  assert.deepEqual(uses(['Email', 'UVA Email'], ['pat1@virginia.edu', 'pat1@virginia.edu']), [['email', 'extra'], false, null], 'a tie keeps the first')
  // A computing ID identifies them when no email of theirs is a school one.
  assert.deepEqual(uses(['Email Address', 'Computing ID'], ['pat@gmail.com', 'pat1ab']), [['extra', 'computingId'], false, null])
  assert.deepEqual(uses(['Name', 'Computing ID', 'Faculty reference email'], ['Pat', 'aa1aa', 'prof1@virginia.edu']), [['name', 'computingId', 'extra'], false, null])
  // Whoever holds the email can read the application, so another column is only pointed out.
  assert.deepEqual(uses(['Email Address', 'Reference email'], ['pat@gmail.com', 'prof1@virginia.edu']), [['extra', 'extra'], true, 'Reference email'])
  assert.throws(() => planApplicantSheet(toCsv(['Email Address', 'Reference email'], [['pat@gmail.com', 'prof1@virginia.edu']]), questions), /Email column/)
  assert.deepEqual(uses(['Email', 'Contact'], ['pat1@virginia.edu', 'pat1@virginia.edu'], ['sam@gmail.com', 'sam2@virginia.edu']), [['email', 'extra'], false, 'Contact'])
  assert.deepEqual(uses(['Email'], ['pat@gmail.com']), [['email'], false, null], 'the rows say why they can’t be claimed')
})

test('the leader can choose what each column is used for; anything else is refused', () => {
  const { matchApplicantColumns, readApplicantSheet } = sheet
  const file = readApplicantSheet(toCsv(['Contact', 'Motivation', 'Which year are you?', 'Internal'], [['ada1@virginia.edu', 'To build.', 'second year', 'x']]))
  assert.equal(matchApplicantColumns(file, questions).needsEmail, true)
  const uses = ['email', 'question:q1', 'question:q2', 'ignored']
  const plan = matchApplicantColumns(file, questions, uses)
  assert.equal(plan.needsEmail, false)
  assert.deepEqual(plan.unanswered.map(u => u.questionId), ['q3', 'q4', 'q5'])
  const [row] = classifyApplicantSheet(file.records, plan, questions, none)
  assert.deepEqual([row.status, row.email, row.answers, row.extraAnswers], ['READY', 'ada1@virginia.edu', [{ questionId: 'q1', response: 'To build.' }, { questionId: 'q2', response: 'Second year' }], []])
  for (const [bad, message] of [[['email'], /columns changed/], [['email', 'question:gone', 'extra', 'extra'], /questions changed/], [['email', 'constructor', 'extra', 'extra'], /questions changed/], [['email', 'question:q1', 'question:q1', 'extra'], /one column only/], [['email', 'email', 'extra', 'extra'], /one column only/]])
    assert.throws(() => matchApplicantColumns(file, questions, bad), message)
  assert.equal(matchApplicantColumns(file, questions, ['extra', 'extra', 'extra', 'extra']).needsEmail, true)
})

test('applications closed: the leader is told why students can’t submit', () => {
  const { closedApplicationsWarning } = sheet, now = new Date('2027-01-03T12:00:00Z'), zone = 'America/New_York'
  assert.equal(closedApplicationsWarning({ applicationOpen: true, applicationDeadline: null }, zone, now), null)
  assert.equal(closedApplicationsWarning({ applicationOpen: true, applicationDeadline: '2027-01-04T04:59:00Z' }, zone, now), null)
  assert.match(closedApplicationsWarning({ applicationOpen: false, applicationDeadline: null }, zone, now), /applications are closed\..*until you reopen/)
  assert.match(closedApplicationsWarning({ applicationOpen: false, applicationDeadline: '2027-01-03T04:59:00Z' }, zone, now), /reopen applications and extend the deadline/)
  assert.match(closedApplicationsWarning({ applicationOpen: true, applicationDeadline: '2027-01-03T04:59:00Z' }, zone, now), /deadline was Jan 2, 2027, 11:59 PM EST\..*unless you extend it/)
})

test('the carried note always fits a reviewer note: the score prefix counts toward the 50-word limit', () => {
  const { importedNoteBody, IMPORT_NOTE_WORDS, IMPORT_NOTE_CHARS } = sheet
  const { wordCount } = load('lib/student-applications.ts')
  assert.equal(IMPORT_NOTE_WORDS, 46)
  const longest = importedNoteBody(10, 'word '.repeat(IMPORT_NOTE_WORDS).trim())
  assert.equal(wordCount(longest), 50)
  assert.ok(importedNoteBody(10, 'x'.repeat(IMPORT_NOTE_CHARS)).length <= 3000)
  assert.equal(importedNoteBody(null, 'Only a note.'), 'Only a note.')
  assert.equal(importedNoteBody(7, null), 'Score before claim: 7/10.')
})

test('refuses sheets with no way to tell who applied', () => {
  assert.throws(() => planApplicantSheet('Why?\nBecause', questions), /Email column/)
  assert.throws(() => planApplicantSheet('', questions), /empty/)
  assert.throws(() => planApplicantSheet('Email\n', questions), /no rows/)
})

test('the actions: permissions, switch, plan check, send-only emails, claim bound to the account, no browser-callable claim', () => {
  const src = fs.readFileSync('actions/applicant-import.ts', 'utf8')
  assert.match(src, /^"use server"/)
  assert.match(src, /IMPORT_CAPS: ClubPermission\[\] = \["applicants\.import", "applicants\.identify"\]/)
  assert.match(src, /REVIEW_CAPS: ClubPermission\[\] = \["applications\.review", "applicants\.identify"\]/)
  assert.match(src, /csvExport/)
  assert.match(src, /planKey/)
  assert.match(src, /row\.email !== account\.email\.toLowerCase\(\)/, 'claim is bound to the signed-in account email')
  assert.match(src, /requireAuth\(\{ verifyEmail: true \}\)[\s\S]*hasConfirmedUniversityEmail\(account\)[\s\S]*prepareVerifiedSchoolAccount\(account\)/, 'the claim needs a mailbox-proven school email, as invitations do')
  assert.match(src, /You can't review your own application/)
  assert.doesNotMatch(src, /export async function claimImportedApplications/, 'the userId-taking claim step must not be a server action')
  assert.doesNotMatch(src, /deleteMany|\.delete\(/)
  const exported = [...src.matchAll(/^export async function (\w+)/gm)].map(m => m[1]).sort()
  assert.deepEqual(exported, ['confirmApplicantImport', 'getImportedApplication', 'listImportedApplications', 'previewApplicantImport', 'scoreImportedApplication', 'sendClaimEmails', 'startImportedApplication', 'withdrawImportedApplication'])
  const submit = fs.readFileSync('actions/applications.ts', 'utf8')
  assert.match(submit, /if \(submit && account\.supabaseUser && hasConfirmedUniversityEmail\(account\)\) await claimImportedApplications\(user\.id, parsed\.clubId, applicationId\)/)
})

test('claim email: the link names only the import, and is refused for anything but an id', () => {
  const { applicationClaimEmail } = load('lib/application-claim-email.ts')
  const id = '11111111-2222-4333-8444-555555555555'
  const mail = applicationClaimEmail({ importId: id, organizationName: 'Chess\r\nClub', siteUrl: 'https://out-class.net' })
  assert.equal(mail.subject, 'Your application to Chess  Club is on OutClass')
  assert.match(mail.text, new RegExp(`https://out-class.net/claim/${id}`))
  assert.match(mail.html, new RegExp(`/claim/${id}`))
  // The deadline, in the student's zone; or that applications are closed.
  const now = new Date('2026-12-28T00:00:00Z'), base = { importId: id, organizationName: 'Chess Club', siteUrl: 'https://out-class.net', applicationOpen: true, applicationDeadline: new Date('2027-01-03T04:59:00Z') }
  const due = applicationClaimEmail(base, now)
  assert.match(due.text, /Submit by: Saturday, January 2, 2027 at 11:59 PM EST\. After that you can’t submit\./)
  assert.match(due.html, /January 2, 2027 at 11:59 PM EST/)
  assert.match(applicationClaimEmail({ ...base, timeZone: 'America/Los_Angeles' }, now).text, /January 2, 2027 at 8:59 PM PST/)
  for (const closed of [{ applicationOpen: false }, { applicationDeadline: new Date('2026-12-27T00:00:00Z') }]) {
    const late = applicationClaimEmail({ ...base, ...closed }, now)
    assert.match(late.text, /Applications are closed right now: You can check your answers, but you can’t submit until Chess Club reopens applications\./)
    assert.doesNotMatch(late.text, /Submit by/)
  }
  assert.doesNotMatch(applicationClaimEmail({ ...base, applicationDeadline: null }, now).text, /Submit by|closed right now/)
  assert.throws(() => applicationClaimEmail({ importId: '../admin', organizationName: 'x', siteUrl: 'https://out-class.net' }))
})
