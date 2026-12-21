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
const { parseAttendanceSheet, classifyAttendanceSheet, attendanceSheetSummary, attendanceSheetPlanKey, attendanceSheetRows, ATTENDANCE_SHEET_MAX_ROWS } = load('lib/attendance-sheet.ts')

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
  assert.deepEqual(Object.keys(shown[0]).sort(), ['message', 'rowNumber', 'status', 'written'])
  assert.deepEqual(attendanceSheetSummary(rows), { ready: 2, already: 1, skipped: 1, problems: 5 })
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
  assert.doesNotMatch(src, /firstName|lastName|anonymousReview/, 'no profile names or review status are read')
  assert.match(src, /meeting\.attendance\.sheet-import/)
  assert.doesNotMatch(src, /deleteMany|\.delete\(/, 'the import only adds attendance')
})
