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
  assert.deepEqual(rows.map(r => r.status), ['READY', 'INVALID_EMAIL', 'READY', 'DUPLICATE', 'ALREADY_IMPORTED', 'ALREADY_APPLIED', 'SKIPPED', 'INVALID_EMAIL'])
  assert.equal(rows[0].email, 'abc1de@virginia.edu')
  assert.match(rows[1].message, /@virginia\.edu/)
  assert.match(rows[3].message, /row 4/)
  assert.deepEqual(applicantSheetSummary(rows), { ready: 2, skipped: 4, problems: 2 })
  assert.equal(applicantSheetPlanKey(rows), JSON.stringify([[2, 'abc1de@virginia.edu'], [4, 'ada1@virginia.edu']]))
})

test('a question whose wording looks like a special column still counts as the question', () => {
  const qs = [q(1, { prompt: 'Name' })]
  const { plan, records } = planApplicantSheet(toCsv(['Email', 'Name'], [['a1@virginia.edu', 'Pat']]), qs)
  assert.deepEqual(plan.matched.map(m => m.questionId), ['q1'])
  assert.deepEqual(classifyApplicantSheet(records, plan, qs, none)[0].answers, [{ questionId: 'q1', response: 'Pat' }])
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
  assert.throws(() => applicationClaimEmail({ importId: '../admin', organizationName: 'x', siteUrl: 'https://out-class.net' }))
})
