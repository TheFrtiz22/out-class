const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// Sign-in sheet rules (lib/attendance-sheet.ts): read the sheet, match by computing ID or email only,
// and say plainly why each row won't be marked. The action's guards are checked from its source below.
function load(file) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    name => name.startsWith('@/') ? load(`${name.slice(2)}.ts`) : require(name), mod, mod.exports)
  return mod.exports
}
const { parseAttendanceSheet, classifyAttendanceSheet, attendanceSheetSummary, attendanceSheetPlanKey, attendanceSheetRows, signInNameDiffers, ATTENDANCE_SHEET_MAX_ROWS } = load('lib/attendance-sheet.ts')

const person = (n, over = {}) => ({ userId: `user-${n}`, attended: false, refusal: null, ...over })
const ctx = people => ({
  byComputingId: new Map(people.map((p, i) => [`ab${i + 1}c`, p])),
  byEmail: new Map(people.map((p, i) => [`s${i + 1}@virginia.edu`, p])),
})
const statuses = rows => rows.map(r => r.status)

test('reads the headers clubs actually type, joins name columns, and strips spreadsheet guards', () => {
  const rows = parseAttendanceSheet('First Name,Last Name,UVA ID,Email Address\nAda,Lovelace,AB1C,\n,,,\'=s2@virginia.edu\n')
  assert.deepEqual(rows, [
    { rowNumber: 2, computingId: 'AB1C', email: '', name: 'Ada Lovelace' },
    { rowNumber: 3, computingId: '', email: '=s2@virginia.edu', name: '' },
  ])
  assert.equal(parseAttendanceSheet('Computing ID (required)\nab1c').at(0).computingId, 'ab1c')
})

test('refuses sheets it cannot match from, with a message a leader can act on', () => {
  assert.throws(() => parseAttendanceSheet(''), /empty/)
  assert.throws(() => parseAttendanceSheet('Name\nAda'), /Computing ID or Email column/)
  assert.throws(() => parseAttendanceSheet('Email,Email\na,b'), /same column twice/)
  assert.throws(() => parseAttendanceSheet('Email\n'), /no rows/)
  assert.throws(() => parseAttendanceSheet('Email\n' + 'x@y.edu\n'.repeat(ATTENDANCE_SHEET_MAX_ROWS + 1)))
})

test('reads other common headings, and prefers the exact ones when a sheet has both', () => {
  for (const heading of ['UVA Email Address', 'Student Email', 'School email', 'Your UVA Email'])
    assert.equal(parseAttendanceSheet(`Name,${heading}\nAda,s1@virginia.edu`)[0].email, 's1@virginia.edu', heading)
  for (const heading of ['Comp ID', 'UVA Computing ID', 'ID', 'Username', 'Computing ID or Email', 'Email / Computing ID', 'Computing ID*'])
    assert.equal(parseAttendanceSheet(`Name,${heading}\nAda,ab1c`)[0].computingId, 'ab1c', heading)
  // Sheets that already worked keep reading the same column.
  const both = parseAttendanceSheet('Email,Student Email,ID,Computing ID\ns1@virginia.edu,other@gmail.com,17,ab1c')[0]
  assert.deepEqual([both.email, both.computingId], ['s1@virginia.edu', 'ab1c'])
  const read = csv => { const row = parseAttendanceSheet(csv)[0]; return [row.computingId, row.email] }
  assert.deepEqual(read('ID,Start time,Email,Name\n17,today,s1@virginia.edu,Ada'), ['', 's1@virginia.edu'], 'a response number is not an ID')
  assert.deepEqual(read('ID,Start time,Email,Name,UVA Computing ID\n17,today,s1@virginia.edu,Ada,ab1c'), ['ab1c', 's1@virginia.edu'])
  assert.deepEqual(read('Computing ID,Student Email,School Email\nab1c,s1@virginia.edu,s2@virginia.edu'), ['ab1c', 's1@virginia.edu'])
  assert.deepEqual(read('Email,Email?\ns1@virginia.edu,yes'), ['', 's1@virginia.edu'])
  assert.deepEqual(read('Email,Username\ns1@virginia.edu,ab2c'), ['', 's1@virginia.edu'])
  assert.deepEqual(read('Computing ID (UVA ID (like ab1c) only)\nab1c'), ['ab1c', ''])
})

test('skips a title above the headings and keeps the spreadsheet row numbers', () => {
  const rows = parseAttendanceSheet('Winter kickoff sign-in,,\n"Dec 27, Newcomb",,\nName,Computing ID,Email\nAda,ab1c,\nBo,,s2@virginia.edu')
  assert.deepEqual(rows.map(r => [r.rowNumber, r.computingId || r.email]), [[4, 'ab1c'], [5, 's2@virginia.edu']])
  assert.throws(() => parseAttendanceSheet('Winter kickoff,\nName,Computing ID\n'), /no rows/)
  // Someone's answer of "Email" further down never replaces the headings, whichever wording those use.
  for (const id of ['Comp ID', 'Computing ID']) assert.deepEqual(
    parseAttendanceSheet(`Name,${id},Preferred contact\nAda,ab1c,Email\nBo,ab2c,Email\nCy,ab3c,Text`).map(r => [r.rowNumber, r.computingId, r.email]),
    [[2, 'ab1c', ''], [3, 'ab2c', ''], [4, 'ab3c', '']])
  // "Username" or "ID" alone in a line above doesn't hide the real headings.
  assert.deepEqual(parseAttendanceSheet('Username,jk2ab\nName,Computing ID\nAda,ab1c').map(r => [r.rowNumber, r.computingId]), [[3, 'ab1c']])
  // Headings far down the sheet are data, not headings.
  assert.throws(() => parseAttendanceSheet('Title\n'.repeat(12) + 'Email\ns1@virginia.edu'), /Computing ID or Email column/)
})

test('a sheet it cannot read says what its first line has', () => {
  assert.throws(() => parseAttendanceSheet('Ada Lovelace,ab1c\nBo,ab2c'), /headings look like “Ada Lovelace”, “ab1c”\. Name the column with their IDs “Computing ID”/)
  assert.throws(() => parseAttendanceSheet('Winter kickoff,\nName,Student contact\nAda,ab1c'), /headings look like “Name”, “Student contact”/, 'not the title')
  assert.throws(() => parseAttendanceSheet(`${'x'.repeat(200)}\nab1c`), error => error.message.length < 220)
})

test('an ID under Email, or an email under Computing ID, is read as what it is', () => {
  const rows = parseAttendanceSheet('Computing ID,Email\ns1@virginia.edu,\n,ab2c\nab3c,s3@virginia.edu\ns4@virginia.edu,s5@virginia.edu\ns6@virginia.edu,ab6c')
  assert.deepEqual(rows.map(r => [r.computingId, r.email]), [['', 's1@virginia.edu'], ['ab2c', ''], ['ab3c', 's3@virginia.edu'], ['s4@virginia.edu', 's5@virginia.edu'], ['ab6c', 's6@virginia.edu']])
})

test('a typed name that clearly is not the account asks the leader to check, and never blocks', () => {
  const gia = { first: 'Gia', last: 'Lopez' }
  for (const typed of ['Gia Lopez', 'Lopez, Gia', 'gia', 'Gia L.', 'G. Lopez', 'GG Lopez', 'Gía López', 'Lopez-Diaz', '', '  ', '李雷', '123'])
    assert.equal(signInNameDiffers(typed, gia), typed === '李雷', typed)
  for (const typed of ['Jack Moore', 'Gia Moore', 'Jack', 'J. M.']) assert.equal(signInNameDiffers(typed, gia), true, typed)
  // Only something that could be one person's name is compared.
  const long = Array.from({ length: 40 }, (_, i) => `name${String.fromCharCode(97 + i % 26)}x`).join(' ')
  assert.equal(signInNameDiffers(long, gia), signInNameDiffers(`${long} Lopez`, gia))
  assert.equal(signInNameDiffers('Alexander', { first: 'Alex', last: 'Dean' }), false)
  assert.equal(signInNameDiffers('Mike', { first: 'Michael', last: 'Stone' }), true, 'a nickname alone can set it off, so it only warns')
  assert.equal(signInNameDiffers('Jack Moore', null), false, 'an account without a profile has nothing to compare')

  const people = [person(1, { name: gia }), person(2, { name: gia, refusal: 'Members only.' }), person(3, { name: gia, attended: true })]
  const rows = classifyAttendanceSheet(parseAttendanceSheet('Name,Computing ID,Email\nJack Moore,ab1c,\nJack Moore,ab2c,\nJack Moore,ab3c,\nJack Moore,zz9z,'), ctx(people))
  assert.deepEqual(statuses(rows), ['READY', 'NOT_ALLOWED', 'ALREADY', 'NOT_FOUND'])
  assert.deepEqual(rows.map(r => r.checkName), [true, false, false, false], 'only people the button would mark')
  assert.match(rows[0].message, /name doesn’t match the account with this computing ID/)
  assert.equal(rows[0].typedId, 'ab1c')
  assert.equal(attendanceSheetSummary(rows).checkNames, 1)
  assert.equal(attendanceSheetPlanKey(rows), JSON.stringify([[2, 'user-1']]), 'still marked if the leader goes ahead')
  assert.doesNotMatch(JSON.stringify(attendanceSheetRows(rows)), /Gia|Lopez|user-1/, 'the account name never reaches the browser')
})

test('matches by computing ID or email, case-insensitively, never by name', () => {
  const people = [person(1), person(2), person(3)]
  const rows = classifyAttendanceSheet(parseAttendanceSheet('Name,Computing ID,Email\nStudent 1,AB1C,\n,,S2@Virginia.edu\nStudent 3,,\n'), ctx(people))
  assert.deepEqual(statuses(rows), ['READY', 'READY', 'SKIPPED'])
  assert.match(rows[2].message, /names aren’t used/)
  assert.deepEqual(rows.slice(0, 2).map(r => r.userId), ['user-1', 'user-2'])
})

test('explains every row it will not mark, and marks each person once', () => {
  const people = [person(1), person(2, { attended: true }), person(3, { refusal: 'Only members can attend this meeting.' }), person(4)]
  const csv = 'Computing ID,Email\nab1c,\nab1c,\n,s1@virginia.edu\nab2c,\nab3c,\nzz9z,\nab1c,s4@virginia.edu\nab4c,\n,\n'
  const rows = classifyAttendanceSheet(parseAttendanceSheet(csv), ctx(people))
  assert.deepEqual(statuses(rows), ['READY', 'DUPLICATE', 'DUPLICATE', 'ALREADY', 'NOT_ALLOWED', 'NOT_FOUND', 'NOT_FOUND', 'READY', 'SKIPPED'])
  assert.match(rows[1].message, /row 2/)
  assert.match(rows[6].message, /different accounts/)
  assert.equal(rows[6].userId, null)
  // The browser gets only what the sheet said: no account IDs, no profile names.
  const shown = attendanceSheetRows(rows)
  assert.ok(shown.every(r => !('userId' in r) && !('person' in r)))
  assert.deepEqual(Object.keys(shown[0]).sort(), ['checkName', 'message', 'rowNumber', 'status', 'typedId', 'written'])
  assert.deepEqual(attendanceSheetSummary(rows), { ready: 2, already: 1, checkNames: 0, skipped: 1, problems: 5 })
  assert.equal(attendanceSheetPlanKey(rows), JSON.stringify([[2, 'user-1'], [9, 'user-4']]))
})

test('the action checks permission, the CSV switch, the meeting and the plan before it writes', () => {
  const src = fs.readFileSync('actions/attendance-sheet.ts', 'utf8')
  assert.match(src, /^"use server"/)
  assert.match(src, /"meetings\.attendance"/)
  assert.match(src, /csvExport/)
  assert.match(src, /canReadMeeting/)
  assert.match(src, /resolveAccountSchool/)
  assert.match(src, /planKey/)
  assert.match(src, /skipDuplicates: true/)
  assert.match(src, /isAlumniProfile/)
  assert.match(src, /UPLOAD_DAYS/)
  assert.match(src, /assertUnderRateLimit\(user\.id\)[\s\S]*assertUnderRateLimit\(user\.id\)/, 'both preview and confirm are rate limited')
  assert.match(src, /attendanceSheetRows\(preview\)/)
  assert.match(src, /planKey: hash\(/)
  assert.doesNotMatch(src, /anonymousReview/, 'no review status is read')
  // Profile names are read in one place, only for signInNameDiffers; the payload tests prove they are never sent.
  assert.equal(src.match(/firstName|lastName/g).length, 4)
  assert.match(src, /name: u\.studentProfile \? \{ first: u\.studentProfile\.firstName, last: u\.studentProfile\.lastName \} : null/)
  assert.match(src, /meeting\.attendance\.sheet-import/)
  assert.doesNotMatch(src, /deleteMany|\.delete\(/, 'the import only adds attendance')
})

test('the attendance buttons wrap below the heading on a phone, and the preview points at rows to check', () => {
  const page = fs.readFileSync('components/meeting-workspace.tsx', 'utf8')
  assert.match(page, /<div className="flex flex-wrap items-center gap-x-4 gap-y-1">\s*<h3 className="oc-card-heading ">Attendance history/)
  const importer = fs.readFileSync('components/attendance-sheet-importer.tsx', 'utf8')
  assert.match(importer, /preview\.summary\.checkNames > 0/)
  assert.match(importer, /disabled=\{busy \|\| !preview\.summary\.ready\}/, 'the warning never blocks the button')
})
