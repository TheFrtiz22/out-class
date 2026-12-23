const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// Interview schedule upload preview (components/interview-schedule-importer.tsx): rows that need
// attention first, then the rows to book or move, then closed groups for unchanged rows and rows
// without a time, the way the decision sheet preview orders its rows.
function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText)(n => n in mocks ? mocks[n] : n.startsWith('@/lib/') ? load(n.replace('@/', '') + '.ts', mocks) : require(n), mod, mod.exports)
  return mod.exports
}
const sheet = load('lib/interview-schedule-sheet.ts')
const { parseScheduleSheet, classifyScheduleSheet, scheduleSheetSummary, scheduleSheetPlanKey, scheduleSheetPreviewList, SCHEDULE_SHEET_HEADER, scheduleRoomKey } = sheet
const { toCsv } = load('lib/csv.ts')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const now = Date.parse('2027-01-20T12:00:00Z')
const candidate = (n, over = {}) => ({ id: id(n), status: 'INTERVIEWING', roundId: id(902), roundName: 'Interview', roundType: 'INTERVIEW', roundAnonymous: false, roundArchived: false,
  label: `Student ${n}`, computingId: `ab${n}c`, studentId: `student-${n}`, booking: null, ...over })
const member = n => [`m${n}@virginia.edu`, { id: id(500 + n), userId: `user-${n}`, email: `m${n}@virginia.edu`, name: `Member ${n}`, eligible: true }]
const ctx = (candidates, over = {}) => ({ candidates, members: new Map([member(1), member(2)]), busy: [], importerZone: 'America/New_York', now, ...over })
const csv = rows => toCsv([...SCHEDULE_SHEET_HEADER], rows)
// Each applicant has their own room and interviewer-free hour unless a test says otherwise, so rows only clash on purpose.
const row = (n, over = {}) => [over.id ?? id(n), `ab${n}c`, 'First', 'Last', over.round ?? 'Interview', over.date ?? `2/${1 + (n % 27)}/2027`, over.start ?? '6:00 PM', over.end ?? '6:30 PM', '', over.room ?? `Room ${n}`, over.location ?? `Rice ${n}`, over.interviewers ?? 'm1@virginia.edu']
const blank = n => row(n, { date: '', start: '', end: '' })
const roomKey = n => scheduleRoomKey(id(902), `Room ${n}`, `Rice ${n}`, [id(501)])
/** An imported booking at exactly the time row(n) asks for: the row is unchanged. */
const booked = n => candidate(n, { booking: { id: `booking-${n}`, slotId: `slot-${n}`, roomId: `room-${n}`, imported: true, roomKey: roomKey(n),
  start: new Date(Date.UTC(2027, 1, 1 + (n % 27), 23, 0)), end: new Date(Date.UTC(2027, 1, 1 + (n % 27), 23, 30)) } })

// Sheet rows 2-14, one of every status, with the rows that need attention scattered among the rest.
const mixed = () => {
  const text = csv([
    row(1),                                                  // 2 unchanged
    row(2),                                                  // 3 ready
    row(3, { start: '6 o’clock' }),                          // 4 needs fixing
    blank(4),                                                // 5 no time given
    row(5),                                                  // 6 unchanged
    row(6),                                                  // 7 time conflict (applicant busy)
    row(7),                                                  // 8 not interviewing
    row(8, { start: '7:00 PM', end: '7:30 PM' }),            // 9 new time
    row(9, { round: 'Application' }),                        // 10 changed since download
    row(12),                                                 // 11 listed twice, with row 14
    row(10),                                                 // 12 unchanged
    row(11, { id: id(999) }).map((v, i) => i === 1 ? 'zz9zz' : v), // 13 not found
    row(12, { date: '2/20/2027' }),                          // 14 listed twice, with row 11
  ])
  return classifyScheduleSheet(parseScheduleSheet(text), ctx([booked(1), candidate(2), candidate(3), candidate(4), booked(5), candidate(6),
    candidate(7, { status: 'IN_REVIEW' }), booked(8), candidate(9), booked(10), candidate(12)],
  { busy: [{ who: 'user:student-6', start: new Date('2027-02-07T23:15:00Z'), end: new Date('2027-02-07T23:45:00Z'), label: 'their interview with another club' }] }))
}

test('preview list: rows that need attention first, then rows to book or move, each in sheet order; unchanged and untimed rows are folded', () => {
  const out = mixed()
  assert.deepEqual(out.map(r => r.status), ['UNCHANGED', 'READY', 'INVALID', 'SKIPPED', 'UNCHANGED', 'CONFLICT', 'NOT_INTERVIEWING', 'MOVE', 'CHANGED', 'DUPLICATE', 'UNCHANGED', 'NOT_FOUND', 'DUPLICATE'], 'classification itself keeps sheet order')
  const list = scheduleSheetPreviewList(out)
  assert.deepEqual(list.rows.map(r => [r.rowNumber, r.status]), [[4, 'INVALID'], [7, 'CONFLICT'], [8, 'NOT_INTERVIEWING'], [10, 'CHANGED'], [11, 'DUPLICATE'], [13, 'NOT_FOUND'], [14, 'DUPLICATE'], [3, 'READY'], [9, 'MOVE']])
  assert.deepEqual(list.unchanged.map(r => r.rowNumber), [2, 6, 12])
  assert.deepEqual(list.skipped.map(r => r.rowNumber), [5])
  const summary = scheduleSheetSummary(out)
  assert.deepEqual(summary, { ready: 1, moves: 1, unchanged: 3, skipped: 1, problems: 7 })
  assert.equal(list.rows.length, summary.problems + summary.ready + summary.moves, 'the counts at the top match the rows listed')
  assert.equal(list.rows.length + list.unchanged.length + list.skipped.length, out.length, 'every sheet row is in exactly one group')
  assert.equal(scheduleSheetPlanKey(list.rows), scheduleSheetPlanKey(out), 'reordering never changes what approval books')
})

test('preview list: a booking made in OutClass or already started also needs attention', () => {
  const at = (s, e) => ({ start: new Date(s), end: new Date(e) })
  const out = classifyScheduleSheet(parseScheduleSheet(csv([row(1), row(2), row(3)])), ctx([booked(1),
    candidate(2, { booking: { id: 'b2', slotId: 's2', roomId: 'r2', imported: false, roomKey: null, ...at('2027-02-10T20:00:00Z', '2027-02-10T20:30:00Z') } }),
    candidate(3, { booking: { id: 'b3', slotId: 's3', roomId: 'r3', imported: true, roomKey: 'another room', ...at('2027-01-20T11:00:00Z', '2027-01-20T11:30:00Z') } })]))
  const list = scheduleSheetPreviewList(out)
  assert.deepEqual(list.rows.map(r => [r.rowNumber, r.status]), [[3, 'BOOKED_IN_OUTCLASS'], [4, 'STARTED']])
  assert.deepEqual(list.unchanged.map(r => r.rowNumber), [2])
})

const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const passthrough = tag => function Passthrough({ asChild, variant, ...props }) { return React.createElement(tag, props) }
const action = async () => ({})
const { SchedulePreviewList } = load('components/interview-schedule-importer.tsx', {
  '@/actions/interview-schedule': { approveInterviewSchedule: action, discardInterviewSchedule: action, getPendingInterviewSchedule: action, previewInterviewSchedule: action, saveInterviewSchedule: action },
  '@/contexts/time-zone': { useTimeZone: () => 'America/New_York' }, '@/components/product/action-workflow': { ActionWorkflow: passthrough('div') },
  '@/components/ui/button': { Button: passthrough('button') }, '@/components/ui/confirm-dialog': { useConfirm: () => async () => false }, '@/components/ui/input': { Input: passthrough('input') },
})
const render = (rows, page = 0) => renderToStaticMarkup(React.createElement(SchedulePreviewList, { rows, page, onPage() {} }))
const statuses = html => [...html.matchAll(/<span class="font-medium">([^<]+)<\/span>/g)].map(m => m[1])
/** The part of the page a leader sees without opening anything. */
const open = html => html.replace(/<details[\s\S]*?<\/details>/g, '')

test('preview on screen: attention rows above rows to book, unchanged rows closed under "N unchanged"', () => {
  const html = render(mixed())
  assert.deepEqual(statuses(open(html)), ['Needs fixing', 'Time conflict', 'Not interviewing', 'Changed since download', 'Listed twice', 'Not found', 'Listed twice', 'Ready', 'New time'])
  assert.ok(html.indexOf('their interview with another club') < html.indexOf('Student 2'), 'the reason is shown, above the first row to book')
  const groups = [...html.matchAll(/<details data-folded-rows="(\w+)"([^>]*)><summary[^>]*>([^<]+)<\/summary>([\s\S]*?)<\/details>/g)]
  assert.deepEqual(groups.map(g => [g[1], g[3]]), [['unchanged', '3 unchanged'], ['skipped', '1 with no time given']])
  for (const g of groups) assert.doesNotMatch(g[2], /\bopen\b/, 'closed until the leader opens it')
  assert.deepEqual(statuses(groups[0][4]), ['No change', 'No change', 'No change'])
  assert.deepEqual(statuses(groups[1][4]), ['No time given'])
  assert.ok(html.indexOf('<details') > html.indexOf('New time'), 'the folded groups come last')
  assert.equal((html.match(/<tr class/g) ?? []).length, 13, 'every sheet row is on the page once')

  const allReady = render(classifyScheduleSheet(parseScheduleSheet(csv([row(1)])), ctx([candidate(1)])))
  assert.doesNotMatch(allReady, /<details/, 'no group when nothing is unchanged or untimed')
  const allUnchanged = render(classifyScheduleSheet(parseScheduleSheet(csv([row(1), row(2)])), ctx([booked(1), booked(2)])))
  assert.equal(open(allUnchanged).includes('<table'), false, 'nothing listed above the group'); assert.match(allUnchanged, />2 unchanged</)
})

test('preview on screen: with many booked applicants the rows that need attention are still the first rows of page one', () => {
  const later = n => row(n, { start: '8:00 PM', end: '8:30 PM' }) // clear of the booked 6 PM interviews with the same interviewer
  // 120 applicants already booked, then two typos and three new bookings at the bottom of the sheet.
  const rows = [...Array(120)].map((_, i) => row(i + 1)).concat([row(201, { start: 'six' }), later(202), row(203, { end: 'late' }), later(204), later(205)])
  const out = classifyScheduleSheet(parseScheduleSheet(csv(rows)), ctx([...Array(120)].map((_, i) => booked(i + 1)).concat([201, 202, 203, 204, 205].map(n => candidate(n)))))
  assert.deepEqual(scheduleSheetSummary(out), { ready: 3, moves: 0, unchanged: 120, skipped: 0, problems: 2 })
  const html = render(out)
  assert.deepEqual(statuses(open(html)), ['Needs fixing', 'Needs fixing', 'Ready', 'Ready', 'Ready'])
  assert.match(html, />120 unchanged</)
  assert.equal((html.match(/<details[\s\S]*<\/details>/)[0].match(/<tr class/g) ?? []).length, 120, 'the group holds every unchanged row')
  assert.doesNotMatch(html, /Page \d+ of/, 'unchanged rows no longer push the list onto more pages')

  // 60 rows needing attention and 5 to book: page two ends the attention rows, then the ones to book.
  const many = [...Array(60)].map((_, i) => row(i + 1, { start: 'six' })).concat([...Array(5)].map((_, i) => row(i + 101)), [row(150)])
  const big = classifyScheduleSheet(parseScheduleSheet(csv(many)), ctx([...Array(60)].map((_, i) => candidate(i + 1)).concat([...Array(5)].map((_, i) => candidate(i + 101)), [booked(150)])))
  assert.deepEqual(statuses(open(render(big, 0))), Array(50).fill('Needs fixing'))
  assert.deepEqual(statuses(open(render(big, 1))), [...Array(10).fill('Needs fixing'), ...Array(5).fill('Ready')])
  assert.match(render(big, 1), /Page 2 of 2/); assert.match(render(big, 1), />1 unchanged</)
  assert.match(render(big, 0), /<button disabled="">Previous<\/button>/); assert.match(render(big, 0), /<button>Next<\/button>/)
  assert.match(render(big, 1), /<button>Previous<\/button>/); assert.match(render(big, 1), /<button disabled="">Next<\/button>/)
  assert.equal(render(big, 7), render(big, 1), 'a page past the end shows the last page')
})

test('preview on screen: the uploader and the approver both read the ordered list, with the same counts at the top', () => {
  const src = fs.readFileSync('components/interview-schedule-importer.tsx', 'utf8')
  assert.match(src, /<SchedulePreviewList rows=\{preview\.rows\} page=\{page\} onPage=\{setPage\} \/>/)
  assert.equal((src.match(/<ScheduleRows preview=/g) ?? []).length, 2, 'upload check and Approve new times')
  assert.match(src, /\{preview\.summary\.unchanged\} unchanged · \{preview\.summary\.problems\} need attention/)
  assert.equal((src.match(/<table/g) ?? []).length, 1, 'one table markup for every group')
})
