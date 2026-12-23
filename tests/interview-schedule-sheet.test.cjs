const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// Interview schedule sheet rules (lib/interview-schedule-sheet.ts): parse, read times in the row's
// zone, match applicants and interviewers, and refuse anything the interview room couldn't use.
function load(file) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    name => name.startsWith('@/') ? load(`${name.slice(2)}.ts`) : require(name), mod, mod.exports)
  return mod.exports
}
const sheet = load('lib/interview-schedule-sheet.ts')
const { parseScheduleSheet, classifyScheduleSheet, scheduleSheetSummary, scheduleSheetPlanKey, readScheduleTimes, parseSheetDate, parseSheetTime, SCHEDULE_SHEET_HEADER, scheduleRoomKey } = sheet
const { toCsv } = load('lib/csv.ts')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const NY = 'America/New_York'
const now = Date.parse('2027-01-20T12:00:00Z')
const candidate = (n, over = {}) => ({ id: id(n), status: 'INTERVIEWING', roundId: id(902), roundName: 'Interview', roundType: 'INTERVIEW', roundAnonymous: false, roundArchived: false,
  label: `Student ${n}`, computingId: `ab${n}c`, studentId: `student-${n}`, booking: null, ...over })
const member = (n, over = {}) => [`m${n}@virginia.edu`, { id: id(500 + n), userId: `user-${n}`, email: `m${n}@virginia.edu`, name: `Member ${n}`, eligible: true, ...over }]
const ctx = (candidates, over = {}) => ({ candidates, members: new Map([member(1), member(2), member(3)]), busy: [], importerZone: NY, now, ...over })
const csv = rows => toCsv([...SCHEDULE_SHEET_HEADER], rows)
const row = (n, over = {}) => [id(n), `ab${n}c`, 'First', 'Last', over.round ?? 'Interview', over.date ?? '2/3/2027', over.start ?? '6:00 PM', over.end ?? '6:30 PM', over.zone ?? '', over.room ?? 'Room A', over.location ?? 'Rice 120', over.interviewers ?? 'm1@virginia.edu; m2@virginia.edu']

test('dates and times: the formats clubs type, read in the row zone, refusing ambiguous ones', () => {
  for (const [v, iso] of [['2027-02-03', '2027-02-03'], ['2/3/2027', '2027-02-03'], ['2/3/27', '2027-02-03'], ['Feb 3, 2027', '2027-02-03'], ['Wednesday, February 3 2027', '2027-02-03'], ['3 Feb 2027', '2027-02-03']]) assert.equal(parseSheetDate(v), iso, v)
  for (const v of ['2/30/2027', '13/1/2027', 'tomorrow', '']) assert.equal(parseSheetDate(v), null, v)
  for (const [v, t] of [['18:30', '18:30'], ['6:30 PM', '18:30'], ['6:30pm', '18:30'], ['6 PM', '18:00'], ['12:15 AM', '00:15'], ['12 pm', '12:00'], ['9.05', '09:05'], ['18:30:00', '18:30']]) assert.equal(parseSheetTime(v), t, v)
  for (const v of ['6', '25:00', '13 PM', 'noon']) assert.equal(parseSheetTime(v), null, v)
  // 6 PM in New York on Feb 3 is 23:00 UTC; the uploader's zone applies when the row gives none.
  const t = readScheduleTimes({ date: '2/3/2027', start: '6:00 PM', end: '6:30 PM', timezone: '' }, NY)
  assert.deepEqual([t.start.toISOString(), t.end.toISOString(), t.timezone], ['2027-02-03T23:00:00.000Z', '2027-02-03T23:30:00.000Z', NY])
  const la = readScheduleTimes({ date: '', start: '2027-02-03 15:00', end: '15:30', timezone: 'America/Los_Angeles' }, NY)
  assert.equal(la.start.toISOString(), '2027-02-03T23:00:00.000Z', 'a date in the Start cell, another zone on the row')
  assert.match(readScheduleTimes({ date: '', start: '6:00 PM', end: '6:30 PM', timezone: '' }, NY).error, /without a date/)
  assert.match(readScheduleTimes({ date: '2/3/2027', start: '6:30 PM', end: '6:00 PM', timezone: '' }, NY).error, /end is before the start/)
  assert.match(readScheduleTimes({ date: '2/3/2027', start: '6:00 PM', end: '6:30 PM', timezone: 'Mars/Base' }, NY).error, /isn’t one OutClass knows/)
  assert.match(readScheduleTimes({ date: '3/14/2027', start: '2:30 AM', end: '3:30 AM', timezone: '' }, NY).error, /daylight-saving/)
})

test('the downloaded header round-trips; a club’s own columns and aliases also work', () => {
  const rows = parseScheduleSheet(csv([row(1), row(2, { start: '', end: '', date: '' })]))
  assert.deepEqual(rows.map(r => [r.rowNumber, r.outclassId, r.room, r.interviewers]), [[2, id(1), 'Room A', 'm1@virginia.edu; m2@virginia.edu'], [3, id(2), 'Room A', 'm1@virginia.edu; m2@virginia.edu']])
  const own = parseScheduleSheet('Name,Computing ID,Start time,End time,Room,Zoom link,Panel\r\nAda,ab1c,2/3/2027 6:00 PM,6:30 PM,Zoom 1,https://zoom.us/j/1,m1@virginia.edu m2@virginia.edu\r\n')
  assert.deepEqual([own[0].computingId, own[0].start, own[0].location, own[0].interviewers], ['ab1c', '2/3/2027 6:00 PM', 'https://zoom.us/j/1', 'm1@virginia.edu m2@virginia.edu'])
  assert.throws(() => parseScheduleSheet('Computing ID,Start,End,Room\r\nab1c,6,7,A\r\n'), /needs a Interviewers column|needs an? Interviewers column/)
  assert.throws(() => parseScheduleSheet('Name,Start,End,Room,Interviewers\r\nAda,6,7,A,x\r\n'), /OutClass ID or Computing ID/)
  assert.throws(() => parseScheduleSheet('Computing ID,Room,Room,Start,End,Interviewers\r\n'), /same column twice/)
})

test('ready rows: the plan, a shared slot for a group, and the preview in the uploader’s zone', () => {
  const out = classifyScheduleSheet(parseScheduleSheet(csv([row(1), row(2), row(3, { start: '6:30 PM', end: '7:00 PM' })])), ctx([candidate(1), candidate(2), candidate(3)]))
  assert.deepEqual(out.map(r => r.status), ['READY', 'READY', 'READY'])
  assert.equal(out[0].when, 'Wed, Feb 3, 6:00 PM EST – 6:30 PM')
  assert.deepEqual(out[0].interviewers, ['Member 1', 'Member 2'])
  assert.deepEqual(out[0].plan.memberIds, [id(501), id(502)])
  assert.equal(out[0].plan.location, 'Rice 120')
  // Same room, panel and time: one slot with two applicants. The next half hour is a second slot in the same room.
  assert.equal(out[0].plan.slotKey, out[1].plan.slotKey)
  assert.notEqual(out[0].plan.slotKey, out[2].plan.slotKey)
  assert.equal(out[0].plan.roomKey, out[2].plan.roomKey)
  assert.deepEqual(scheduleSheetSummary(out), { ready: 3, moves: 0, unchanged: 0, skipped: 0, problems: 0 })
  // The panel's order or case in the cell doesn't make a new room.
  const swapped = classifyScheduleSheet(parseScheduleSheet(csv([row(1, { interviewers: 'M2@Virginia.edu, m1@virginia.edu' })])), ctx([candidate(1)]))
  assert.equal(swapped[0].plan.roomKey, out[0].plan.roomKey)
})

test('rows the interview room couldn’t use are refused with a reason', () => {
  const out = classifyScheduleSheet(parseScheduleSheet(csv([
    row(1, { interviewers: 'stranger@virginia.edu' }), row(2, { interviewers: 'm3@virginia.edu' }), row(3, { room: '' }), row(4, { date: '1/2/2027' }),
    row(5), row(6, { round: 'Vote' }), row(7), row(8), row(9, { round: 'Application' }), row(11), ['', '', '', '', '', '2/3/2027', '6:00 PM', '6:30 PM', '', 'A', '', 'm1@virginia.edu'],
    row(10, { interviewers: 'm1@virginia.edu' }),
  ])), ctx([candidate(1), candidate(2), candidate(3), candidate(4), candidate(5, { status: 'IN_REVIEW' }), candidate(6, { roundType: 'VOTE', roundName: 'Vote' }),
    candidate(7, { roundAnonymous: true }), candidate(8, { roundArchived: true }), candidate(9), candidate(10, { studentId: 'user-1' })],
    { members: new Map([member(1), member(2), member(3, { eligible: false })]) }))
  assert.deepEqual(out.map(r => r.status), ['INVALID', 'INVALID', 'INVALID', 'INVALID', 'NOT_INTERVIEWING', 'NOT_INTERVIEWING', 'NOT_INTERVIEWING', 'NOT_INTERVIEWING', 'CHANGED', 'NOT_FOUND', 'NOT_FOUND', 'INVALID'])
  assert.match(out[0].message, /stranger@virginia.edu isn’t an active member/)
  assert.match(out[1].message, /Member 3 can’t interview/)
  assert.match(out[3].message, /already passed/)
  assert.match(out[6].message, /anonymous/)
  assert.match(out[11].message, /own panel/)
  assert.ok(out.every(r => !r.plan || r.status === 'READY'), 'refused rows carry no plan')
  assert.equal(scheduleSheetPlanKey(out), '[]')
})

test('an applicant listed twice: every one of their rows needs attention and none is booked', () => {
  const classify = (rows, candidates, over) => classifyScheduleSheet(parseScheduleSheet(csv(rows)), ctx(candidates, over))
  // Student 1 at 6:00 and again at 7:00; student 2 once.
  const out = classify([row(1), row(2), row(1, { start: '7:00 PM', end: '7:30 PM' })], [candidate(1), candidate(2)])
  assert.deepEqual(out.map(r => r.status), ['DUPLICATE', 'READY', 'DUPLICATE'], 'the first row is not kept as Ready')
  assert.match(out[0].message, /also on row 4\. Keep the row with the right time and delete the other\./)
  assert.match(out[2].message, /also on row 2\. Keep the row with the right time and delete the other\./)
  assert.deepEqual([out[0].plan, out[2].plan], [null, null], 'neither row carries a plan')
  assert.deepEqual([out[0].when, out[2].when], ['Wed, Feb 3, 6:00 PM EST – 6:30 PM', 'Wed, Feb 3, 7:00 PM EST – 7:30 PM'], 'both times stay visible to choose between')
  assert.deepEqual(JSON.parse(scheduleSheetPlanKey(out)).map(r => r[1]), [id(2)], 'only the applicant listed once is booked')
  assert.deepEqual(scheduleSheetSummary(out), { ready: 1, moves: 0, unchanged: 0, skipped: 0, problems: 2 })

  // Matched by OutClass ID on one row and computing ID on the other; three rows name the other two.
  const mixed = classify([row(1), ['', 'AB1C', '', '', 'Interview', '2/3/2027', '7:00 PM', '7:30 PM', '', 'Room A', 'Rice 120', 'm1@virginia.edu'], row(1, { start: '8:00 PM', end: '8:30 PM' })], [candidate(1)])
  assert.deepEqual(mixed.map(r => r.status), ['DUPLICATE', 'DUPLICATE', 'DUPLICATE'])
  assert.match(mixed[0].message, /also on rows 3 and 4\. .* delete the others\./)
  assert.equal(scheduleSheetPlanKey(mixed), '[]')

  // A row that would be refused, left blank, a move or no change alone is still one of two rows for the applicant.
  const booking = { id: 'booking-3', slotId: 'slot-3', roomId: 'room-a', start: new Date('2027-02-03T23:00:00Z'), end: new Date('2027-02-03T23:30:00Z'), imported: true,
    roomKey: scheduleRoomKey(id(902), 'Room A', 'Rice 120', [id(501), id(502)]) }
  const kinds = classify([
    row(1, { room: '' }), row(1), row(2, { start: '', end: '', date: '' }), row(2),
    row(3), row(3, { start: '7:00 PM', end: '7:30 PM' }),
  ], [candidate(1), candidate(2), candidate(3, { booking })])
  assert.deepEqual(kinds.map(r => r.status), Array(6).fill('DUPLICATE'))
  assert.equal(scheduleSheetPlanKey(kinds), '[]', 'a booking is not moved while its applicant is listed twice')

  // The times of a twice-listed applicant are not claimed: another row at one of them is not refused for it,
  // and a booking they keep stays busy for everyone else.
  const other = classify([row(1), row(1, { start: '7:00 PM', end: '7:30 PM' }), row(2, { start: '7:00 PM', end: '7:30 PM', room: 'Room B', location: 'Rice 130' })], [candidate(1), candidate(2)])
  assert.deepEqual(other.map(r => r.status), ['DUPLICATE', 'DUPLICATE', 'READY'])
  const kept = classify([row(3, { start: '8:00 PM', end: '8:30 PM' }), row(3, { start: '9:00 PM', end: '9:30 PM' }), row(2, { location: 'Clark 1', room: 'Room C' })], [candidate(2), candidate(3, { booking })],
    { busy: [{ who: 'user:user-1', start: booking.start, end: booking.end, label: 'Member 1’s other interview', bookingId: 'booking-3' }] })
  assert.deepEqual(kept.map(r => r.status), ['DUPLICATE', 'DUPLICATE', 'CONFLICT'])
  assert.match(kept[2].message, /Member 1’s other interview/)

  // Rows that match nobody are not each other's duplicates.
  const unmatched = classify([row(8), row(8)], [candidate(1)])
  assert.deepEqual(unmatched.map(r => r.status), ['NOT_FOUND', 'NOT_FOUND'])
})

test('a Round cell that doesn’t match: never invited reads Not interviewing; moved between interview rounds reads Changed since download', () => {
  const NOT_INVITED = 'Only applicants invited to interview can be scheduled. Move them to an interview round first.'
  const out = classifyScheduleSheet(parseScheduleSheet(csv([row(1), row(2), row(3), row(4, { round: 'interview ' }), row(5), row(6, { round: '' })])), ctx([
    // Typed into the sheet with "Interview" in the Round cell, but still in Application Review.
    candidate(1, { status: 'IN_REVIEW', roundId: id(901), roundName: 'Application Review', roundType: 'APPLICATION_REVIEW' }),
    // In a round that isn't an interview round: downloading again wouldn't help either.
    candidate(2, { roundId: id(903), roundName: 'Final Vote', roundType: 'VOTE' }),
    // Really moved after the download: still interviewing, in another interview round.
    candidate(3, { roundId: id(904), roundName: 'Final Interview', roundType: 'GROUP_INTERVIEW' }),
    candidate(4),
    candidate(5, { status: 'REJECTED' }),
    candidate(6, { status: 'IN_REVIEW', roundId: id(901), roundName: 'Application Review', roundType: 'APPLICATION_REVIEW' }),
  ]))
  assert.deepEqual(out.map(r => [r.status, r.message]), [
    ['NOT_INTERVIEWING', NOT_INVITED],
    ['NOT_INTERVIEWING', 'Final Vote isn’t an interview round.'],
    ['CHANGED', 'This applicant is now in Final Interview, not Interview. Download the sheet again.'],
    ['READY', ''],
    ['NOT_INTERVIEWING', NOT_INVITED],
    ['NOT_INTERVIEWING', NOT_INVITED],
  ])
  assert.ok(out.every(r => r.status === 'READY' || r.plan === null), 'only the ready row is planned')
  assert.deepEqual(scheduleSheetSummary(out), { ready: 1, moves: 0, unchanged: 0, skipped: 0, problems: 5 })
  // A blank row for someone who isn't interviewing is still left alone.
  const blank = classifyScheduleSheet(parseScheduleSheet(csv([row(1, { date: '', start: '', end: '' })])), ctx([candidate(1, { status: 'IN_REVIEW', roundName: 'Application Review', roundType: 'APPLICATION_REVIEW' })]))
  assert.equal(blank[0].status, 'SKIPPED')
})

test('re-upload: unchanged rows stay, new times move imported bookings, OutClass bookings and started ones are left alone', () => {
  const at = (s, e) => ({ start: new Date(s), end: new Date(e) })
  const roomKey = scheduleRoomKey(id(902), 'Room A', 'Rice 120', [id(501), id(502)])
  const imported = (n, when, over = {}) => ({ id: `booking-${n}`, slotId: `slot-${n}`, roomId: 'room-a', ...when, imported: true, roomKey, ...over })
  const out = classifyScheduleSheet(parseScheduleSheet(csv([row(1), row(2, { start: '7:00 PM', end: '7:30 PM' }), row(3), row(4), row(5, { start: '', end: '', date: '' })])), ctx([
    candidate(1, { booking: imported(1, at('2027-02-03T23:00:00Z', '2027-02-03T23:30:00Z')) }),
    candidate(2, { booking: imported(2, at('2027-02-03T23:00:00Z', '2027-02-03T23:30:00Z')) }),
    candidate(3, { booking: imported(3, at('2027-02-03T21:00:00Z', '2027-02-03T21:30:00Z'), { imported: false }) }),
    candidate(4, { booking: imported(4, at('2027-01-20T11:00:00Z', '2027-01-20T11:30:00Z')) }),
    candidate(5, { booking: imported(5, at('2027-02-03T22:00:00Z', '2027-02-03T22:30:00Z')) }),
  ]))
  assert.deepEqual(out.map(r => r.status), ['UNCHANGED', 'MOVE', 'BOOKED_IN_OUTCLASS', 'STARTED', 'SKIPPED'])
  assert.match(out[1].message, /^Moves from Wed, Feb 3, 6:00 PM EST/)
  assert.match(out[2].message, /They change it there/)
  // Their own OutClass booking at the same time, as the downloaded sheet shows it: no change, not a refusal.
  const same = classifyScheduleSheet(parseScheduleSheet(csv([row(3)])), ctx([candidate(3, { booking: imported(3, at('2027-02-03T23:00:00Z', '2027-02-03T23:30:00Z'), { imported: false, roomKey: null }) })]))
  assert.deepEqual([same[0].status, same[0].message], ['UNCHANGED', 'Booked this time in OutClass.'])
  assert.equal(out[1].expectedBookingId, 'booking-2')
  assert.deepEqual(JSON.parse(scheduleSheetPlanKey(out)).map(r => r[0]), [3], 'only the move is written')
})

test('conflicts: other commitments of the applicant, an interviewer or the location, and clashes inside the file', () => {
  const busy = (who, s, e, label, over = {}) => ({ who, start: new Date(s), end: new Date(e), label, ...over })
  const out = classifyScheduleSheet(parseScheduleSheet(csv([
    row(1), row(2, { interviewers: 'm3@virginia.edu', location: 'Clark 108' }), row(3, { location: 'Clark 107', interviewers: 'm3@virginia.edu', start: '8:00 PM', end: '8:30 PM' }),
    row(4, { start: '9:00 PM', end: '9:30 PM', interviewers: 'm3@virginia.edu', location: 'Gilmer 1' }), row(5, { start: '9:15 PM', end: '9:45 PM', interviewers: 'm3@virginia.edu', location: 'Gilmer 2' }),
    row(6, { start: '10:00 PM', end: '10:30 PM', interviewers: 'm3@virginia.edu', location: 'Rice 9' }),
  ])), ctx([candidate(1), candidate(2), candidate(3), candidate(4), candidate(5),
    candidate(6, { booking: { id: 'moving', slotId: 's6', roomId: 'r6', start: new Date('2027-02-04T03:00:00Z'), end: new Date('2027-02-04T03:30:00Z'), imported: true, roomKey: 'another room' } })], { busy: [
    busy('user:student-1', '2027-02-03T23:15:00Z', '2027-02-03T23:45:00Z', 'their interview with another club'),
    busy('user:user-3', '2027-02-03T23:00:00Z', '2027-02-03T23:30:00Z', 'Member 3’s other interview'),
    busy('location:clark 107', '2027-02-04T01:00:00Z', '2027-02-04T01:30:00Z', 'another room at Clark 107'),
    // A booking this upload moves frees its old time; an imported slot the row joins is shared, not a clash.
    busy('user:user-3', '2027-02-04T03:00:00Z', '2027-02-04T03:30:00Z', 'old time', { bookingId: 'moving' }),
  ] }))
  assert.deepEqual(out.map(r => r.status), ['CONFLICT', 'CONFLICT', 'CONFLICT', 'CONFLICT', 'CONFLICT', 'MOVE'])
  assert.match(out[0].message, /their interview with another club/)
  assert.match(out[1].message, /Member 3’s other interview/)
  assert.match(out[2].message, /another room at Clark 107/)
  assert.equal(out[3].message, 'Member 3 is also in row 6 at this time.'); assert.equal(out[4].message, 'Member 3 is also in row 5 at this time.')
})

test('conflicts inside the file name the cause: the interviewer, the location or the applicant, each with its rows', () => {
  const people = [candidate(1), candidate(2), candidate(3), candidate(4), candidate(5), candidate(6), candidate(7, { studentId: 'user-3', label: 'Quinn Lee' })]
  const members = new Map([member(1, { name: 'Ada Park' }), member(2, { name: 'Ben Ortiz' }), member(3, { name: 'Quinn Lee' })])
  const out = classifyScheduleSheet(parseScheduleSheet(csv([
    // Rows 2 and 3: one interviewer in two places. Rows 3 and 4: one place, two panels, overlapping times.
    row(1, { interviewers: 'm1@virginia.edu', location: 'Rice 120' }),
    row(2, { interviewers: 'm1@virginia.edu; m2@virginia.edu', location: 'rotunda 103', room: 'Room B' }),
    row(3, { interviewers: 'm2@virginia.edu', location: 'Rotunda 103', room: 'Room C', start: '6:15 PM', end: '6:45 PM' }),
    // Rows 5 and 6 share one slot (a group interview): no clash between them.
    row(4, { start: '8:00 PM', end: '8:30 PM' }), row(5, { start: '8:00 PM', end: '8:30 PM' }),
    // Row 7's interviewer is the applicant of row 8 at the same time.
    row(6, { start: '9:00 PM', end: '9:30 PM', interviewers: 'm3@virginia.edu', location: 'Gilmer 1' }),
    row(7, { start: '9:00 PM', end: '9:30 PM', interviewers: 'm1@virginia.edu', location: 'Gilmer 2' }),
  ])), ctx(people, { members }))
  assert.deepEqual(out.map(r => [r.rowNumber, r.status, r.message]), [
    [2, 'CONFLICT', 'Ada Park is also in row 3 at this time.'],
    [3, 'CONFLICT', 'Ada Park is also in row 2 at this time. Ben Ortiz is also in row 4 at this time. rotunda 103 is also used in row 4 at this time.'],
    [4, 'CONFLICT', 'Ben Ortiz is also in row 3 at this time. Rotunda 103 is also used in row 3 at this time.'],
    [5, 'READY', ''], [6, 'READY', ''],
    [7, 'CONFLICT', 'Quinn Lee is also the applicant in row 8 at this time.'],
    [8, 'CONFLICT', 'Quinn Lee is also an interviewer in row 7 at this time.'],
  ])
  // One cause, several rows: listed once, rows in order.
  const many = classifyScheduleSheet(parseScheduleSheet(csv([1, 2, 3].map(n => row(n, { interviewers: 'm1@virginia.edu', location: `Clark ${n}`, room: `Room ${n}` })))), ctx(people, { members }))
  assert.deepEqual(many.map(r => r.message), ['Ada Park is also in rows 3 and 4 at this time.', 'Ada Park is also in rows 2 and 4 at this time.', 'Ada Park is also in rows 2 and 3 at this time.'])
  // One student with two applications, booked in two places at once.
  const twice = classifyScheduleSheet(parseScheduleSheet(csv([row(1, { interviewers: 'm1@virginia.edu', location: 'Clark 1' }), row(2, { interviewers: 'm2@virginia.edu', location: 'Clark 2', room: 'Room B' })])),
    ctx([candidate(1, { label: 'Dana Reed' }), candidate(2, { label: 'Dana Reed', studentId: 'student-1' })], { members }))
  assert.deepEqual(twice.map(r => r.message), ['Dana Reed is also in row 3 at this time.', 'Dana Reed is also in row 2 at this time.'])
  // A row already booked at its time stays as it is, and still blocks a new row.
  const kept = classifyScheduleSheet(parseScheduleSheet(csv([row(1, { interviewers: 'm1@virginia.edu', location: 'Clark 1' }), row(2, { interviewers: 'm1@virginia.edu', location: 'Clark 2', room: 'Room B' })])),
    ctx([candidate(1, { booking: { id: 'kept', slotId: 's1', roomId: 'r1', start: new Date('2027-02-03T23:00:00Z'), end: new Date('2027-02-03T23:30:00Z'), imported: false, roomKey: null } }), candidate(2)], { members }))
  assert.deepEqual(kept.map(r => [r.status, r.message]), [['UNCHANGED', 'Booked this time in OutClass.'], ['CONFLICT', 'Ada Park is also in row 2 at this time.']])
  for (const r of [...out, ...many, ...twice, ...kept]) assert.doesNotMatch(r.message, /same applicant, interviewer or location/)
})

test('an open time nobody has booked never blocks a row: it is a note naming the room; booked interviews still clash', () => {
  const busy = (who, label, over = {}) => ({ who, start: new Date('2027-02-03T23:00:00Z'), end: new Date('2027-02-03T23:30:00Z'), label, ...over })
  const open = { open: { room: 'Club room' } }
  const rows = parseScheduleSheet(csv([row(1, { interviewers: 'm3@virginia.edu', location: 'Clark 107' }), row(2, { start: '8:00 PM', end: '8:30 PM' })]))
  // The same open time reaches the row twice (its interviewer and its location): one note. Another club's is never named.
  const out = classifyScheduleSheet(rows, ctx([candidate(1), candidate(2)], { busy: [
    busy('user:user-3', 'another interview on this interviewer’s panel (Wed)', open), busy('location:clark 107', 'another interview room at Clark 107 (Wed)', open),
    busy('user:user-3', 'another interview on this interviewer’s panel at that time', { open: { room: null } }),
  ] }))
  assert.deepEqual(out.map(r => [r.status, r.message, r.warnings]), [
    ['READY', '', ['Overlaps an open OutClass interview time in Club room.', 'Overlaps an open OutClass interview time in another club.']],
    ['READY', '', []],
  ])
  assert.deepEqual(JSON.parse(scheduleSheetPlanKey(out)).map(r => r[0]), [2, 3], 'both rows are still booked on approval')
  // Once someone books that time it is a real interview: the row is refused, with no softer note.
  const booked = classifyScheduleSheet(rows, ctx([candidate(1), candidate(2)], { busy: [
    busy('user:user-3', 'another interview on this interviewer’s panel (Wed)'), busy('location:clark 107', 'another interview room at Clark 107 (Wed)', open),
  ] }))
  assert.deepEqual([booked[0].status, booked[0].message, booked[0].warnings], ['CONFLICT', 'Overlaps another interview on this interviewer’s panel (Wed).', []])
})
