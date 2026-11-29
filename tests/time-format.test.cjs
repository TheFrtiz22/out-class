const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(n => n in mocks ? mocks[n] : n.startsWith('@/lib/') ? load(n.replace('@/', '') + '.ts', mocks) : require(n), mod, mod.exports)
  return mod.exports
}
const read = file => fs.readFileSync(file, 'utf8')
const time = load('lib/time-format.ts')
const prompt = load('lib/time-zone-prompt.ts')
const { TIMEZONE_OPTIONS, timeZoneLabel } = load('lib/timezone-options.ts')
const { TIMEZONE_NAMES, humanTimeZone } = load('lib/timezones.ts')
const { zonedInstant, zonedInputValue } = load('lib/interview-rooms.ts')

const NY = 'America/New_York', LA = 'America/Los_Angeles', LONDON = 'Europe/London', KOLKATA = 'Asia/Kolkata'

test('UTC round trip: a wall time entered in a zone is stored as one UTC instant and reads back unchanged', () => {
  for (const [zone, day, clock, utc] of [
    [NY, '2026-11-20', '15:00', '2026-11-20T20:00:00.000Z'],
    [NY, '2026-06-20', '15:00', '2026-06-20T19:00:00.000Z'],
    [LA, '2026-11-20', '23:30', '2026-11-21T07:30:00.000Z'],
    [LONDON, '2026-07-01', '09:00', '2026-07-01T08:00:00.000Z'],
    [KOLKATA, '2026-11-20', '00:15', '2026-11-19T18:45:00.000Z'],
    ['UTC', '2026-11-20', '12:00', '2026-11-20T12:00:00.000Z'],
  ]) {
    const stored = zonedInstant(day, clock, zone)
    assert.equal(stored.toISOString(), utc, `${zone} ${day} ${clock}`)
    // What Postgres returns for a timestamptz is the same instant, whatever zone it is read in.
    assert.equal(zonedInputValue(new Date(stored.toISOString()), zone), `${day}T${clock}`)
    assert.equal(time.dayKeyIn(stored, zone), day)
  }
})

test('time fields: a leader types wall time in their own zone; it is stored in UTC and every reader sees their own time', () => {
  const wall = load('lib/wall-time.ts')
  // A leader in Los Angeles creates a 3:00 PM meeting.
  const stored = wall.wallTimeToInstant('2026-11-20T15:00', LA)
  assert.equal(stored.toISOString(), '2026-11-20T23:00:00.000Z')
  assert.equal(wall.instantToWallTime(stored.toISOString(), LA), '2026-11-20T15:00')
  assert.equal(wall.instantToWallTime(stored, NY), '2026-11-20T18:00')
  assert.equal(time.formatDateTime(stored, NY, { day: 'weekday', zone: 'short' }), 'Fri, Nov 20, 6:00 PM EST')
  assert.equal(time.formatDateTime(stored, LONDON, { day: 'weekday', zone: 'short' }), 'Fri, Nov 20, 11:00 PM GMT')
  // The label beside the field names the zone on the typed date.
  assert.equal(wall.wallTimeZoneName('2026-11-20T15:00', NY), 'Eastern Standard Time')
  assert.equal(wall.wallTimeZoneName('2026-06-20T15:00', NY), 'Eastern Daylight Time')
  assert.equal(wall.wallTimeZoneName('', LA), time.timeZoneName(LA))
  assert.equal(wall.instantToWallTime(null, NY), '')
  assert.equal(wall.instantToWallTime('nope', NY), '')
  assert.throws(() => wall.wallTimeToInstant('2026-11-20 15:00', NY), /valid date and time/)
  assert.throws(() => wall.wallTimeToInstant('2027-03-14T02:30', NY), /daylight-saving/)
  // Task due dates read in the reader's zone with a short label, and never fall back to the device's zone.
  const tasks = load('lib/task-presentation.ts', { '@/lib/recruitment-profile': {}, '@/lib/tasks': {} })
  assert.equal(tasks.taskDueLabel('2026-12-01T22:00:00Z', NY), 'Due Dec 1, 5:00 PM EST')
  assert.equal(tasks.taskDueLabel('2026-12-01T22:00:00Z', LA), 'Due Dec 1, 2:00 PM PST')
  assert.equal(tasks.taskDueLabel(null, LA), 'No due date')
  for (const file of ['components/meeting-workspace.tsx', 'components/tasks/task-assignment-builder.tsx'])
    assert.doesNotMatch(read(file), /getTimezoneOffset|your local time|toLocaleString\(\)/, file)
})

test('events: timed events are typed in the creator\'s zone and read in each viewer\'s; all-day events stay campus days', () => {
  const events = load('lib/campus-events.ts')
  // A leader in Los Angeles schedules 3:00 PM for an hour.
  const timed = events.eventSchedule('2026-11-20T15:00', '', '60', false, '', undefined, LA)
  assert.equal(timed.date.toISOString(), '2026-11-20T23:00:00.000Z')
  assert.equal(timed.endDate.toISOString(), '2026-11-21T00:00:00.000Z')
  assert.equal(events.newYorkInput(timed.date.toISOString(), LA), '2026-11-20T15:00')
  const stored = { date: timed.date.toISOString(), endDate: timed.endDate.toISOString(), allDay: false }
  assert.equal(events.eventScheduleLabel(stored, LA), 'Fri, Nov 20, 2026 · 3:00 PM – 4:00 PM PST')
  assert.equal(events.eventScheduleLabel(stored, NY), 'Fri, Nov 20, 2026 · 6:00 PM – 7:00 PM EST')
  // Across midnight for a reader further east, the end names its own day.
  assert.equal(events.eventScheduleLabel(stored, LONDON), 'Fri, Nov 20, 2026 · 11:00 PM – Sat, Nov 21, 2026 · 12:00 AM GMT')
  // Without a reader's zone the label is unchanged campus time, as before.
  assert.equal(events.eventScheduleLabel(stored), 'Fri, Nov 20, 2026 · 6:00 PM – 7:00 PM')
  // Re-saving an untouched event keeps its exact instants.
  const again = events.eventSchedule('2026-11-20T15:00', '', '60', false, '', stored, LA)
  assert.equal(again.date.toISOString(), stored.date)
  // All-day events are campus calendar days whatever zone the creator or reader is in.
  const allDay = events.eventSchedule('2026-11-20T09:00', '', '60', true, '2026-11-21', undefined, LA)
  assert.equal(allDay.date.toISOString(), '2026-11-20T05:00:00.000Z')
  assert.equal(allDay.endDate.toISOString(), '2026-11-22T05:00:00.000Z')
  const days = { date: allDay.date.toISOString(), endDate: allDay.endDate.toISOString(), allDay: true }
  assert.equal(events.eventScheduleLabel(days, LA), 'Fri, Nov 20, 2026 – Sat, Nov 21, 2026 · All day')
  assert.equal(events.eventScheduleLabel(days, LA), events.eventScheduleLabel(days))
  assert.throws(() => events.eventSchedule('2027-03-14T02:30', '', '60', false, '', undefined, NY), /daylight saving/)
})

test('calendar: an event sits on the reader\'s own day and time; all-day and undated events do not move', () => {
  const { eventInZone } = load('lib/calendar.ts', { './data': {} })
  // 9:30 PM Eastern on Friday is 2:30 AM Saturday in London and 6:30 PM Friday in Los Angeles.
  const event = { id: 'e', title: 'GBM', club: 'c', date: '2026-11-20', day: 20, time: '9:30 PM', startTime: '2026-11-21T02:30:00.000Z' }
  assert.equal(eventInZone(event, NY), event)
  assert.deepEqual((({ date, day, time }) => ({ date, day, time }))(eventInZone(event, LONDON)), { date: '2026-11-21', day: 21, time: '2:30 AM' })
  assert.deepEqual((({ date, day, time }) => ({ date, day, time }))(eventInZone(event, LA)), { date: '2026-11-20', day: 20, time: '6:30 PM' })
  const allDay = { ...event, allDay: true }, undated = { ...event, startTime: undefined }
  assert.equal(eventInZone(allDay, LONDON), allDay)
  assert.equal(eventInZone(undated, LONDON), undated)
  const view = read('components/views/calendar-view.tsx')
  assert.match(view, /storedEvents\.map\(event => eventInZone\(event, timeZone\)\)/)
  assert.doesNotMatch(view, /SCHEDULING_TIMEZONE/)
})

test('the zone name is date-specific: standard in November, daylight in June', () => {
  assert.equal(time.formatTime('2026-11-20T20:00:00Z', NY), '3:00 PM Eastern Standard Time')
  assert.equal(time.formatTime('2026-06-20T19:00:00Z', NY), '3:00 PM Eastern Daylight Time')
  assert.equal(time.formatTime('2026-11-20T20:00:00Z', NY, { zone: 'short' }), '3:00 PM EST')
  assert.equal(time.formatTime('2026-06-20T19:00:00Z', NY, { zone: 'short' }), '3:00 PM EDT')
  assert.equal(time.formatTime('2026-11-20T20:00:00Z', NY, { zone: false }), '3:00 PM')
  assert.equal(time.timeZoneName(NY, '2026-11-20T20:00:00Z'), humanTimeZone(NY, new Date('2026-11-20T20:00:00Z')))
  assert.equal(time.timeZoneName(LONDON, '2026-07-01T08:00:00Z'), 'British Summer Time')
})

test('daylight-saving changeover: both sides of the fall-back hour are told apart, and the spring gap is refused', () => {
  // 1 Nov 2026, New York: 1:30 AM happens twice. The two instants are an hour apart and are labelled differently.
  const first = '2026-11-01T05:30:00Z', second = '2026-11-01T06:30:00Z'
  assert.equal(time.formatDateTime(first, NY), 'Nov 1, 2026, 1:30 AM Eastern Daylight Time')
  assert.equal(time.formatDateTime(second, NY), 'Nov 1, 2026, 1:30 AM Eastern Standard Time')
  assert.equal(time.formatTimeRange(first, second, NY, { zone: false }), '1:30 AM – 1:30 AM')
  // An ambiguous or nonexistent wall time is never guessed when it is entered.
  assert.throws(() => zonedInstant('2026-11-01', '01:30', NY), /daylight-saving/)
  assert.throws(() => zonedInstant('2027-03-14', '02:30', NY), /daylight-saving/)
  // The hours around the change convert exactly, and a slot that spans it keeps its real length.
  assert.equal(zonedInstant('2026-11-01', '00:30', NY).toISOString(), '2026-11-01T04:30:00.000Z')
  assert.equal(zonedInstant('2026-11-01', '02:00', NY).toISOString(), '2026-11-01T07:00:00.000Z')
  assert.equal(zonedInstant('2027-03-14', '01:59', NY).toISOString(), '2027-03-14T06:59:00.000Z')
  assert.equal(zonedInstant('2027-03-14', '03:00', NY).toISOString(), '2027-03-14T07:00:00.000Z')
  assert.equal(time.formatTime('2027-03-14T07:00:00Z', NY), '3:00 AM Eastern Daylight Time')
  // A zone that does not change that night shows the same two instants an hour apart.
  assert.equal(time.formatTimeRange(first, second, LONDON), '5:30 AM – 6:30 AM Greenwich Mean Time')
})

test('two people in different zones see the same slot in their own time', () => {
  const slot = { start: '2026-11-20T20:00:00Z', end: '2026-11-20T20:30:00Z' }
  assert.equal(time.formatTime(slot.start, NY), '3:00 PM Eastern Standard Time')
  assert.equal(time.formatTime(slot.start, LONDON), '8:00 PM Greenwich Mean Time')
  assert.equal(time.formatTimeRange(slot.start, slot.end, LA), '12:00 PM – 12:30 PM Pacific Standard Time')
  assert.equal(time.formatDateTime(slot.start, KOLKATA), 'Nov 21, 2026, 1:30 AM India Standard Time')
  // The calendar day can differ too.
  assert.equal(time.formatDate(slot.start, NY, { day: 'long' }), 'Friday, November 20, 2026')
  assert.equal(time.formatDate(slot.start, KOLKATA, { day: 'long' }), 'Saturday, November 21, 2026')
  assert.equal(time.dayKeyIn(slot.start, NY), '2026-11-20')
  assert.equal(time.dayKeyIn(slot.start, KOLKATA), '2026-11-21')
})

test('formatting never depends on the server\'s own zone: the zone is always passed in', () => {
  const before = process.env.TZ
  try {
    for (const serverZone of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) {
      process.env.TZ = serverZone
      assert.equal(time.formatDateTime('2026-11-20T20:00:00Z', NY), 'Nov 20, 2026, 3:00 PM Eastern Standard Time', serverZone)
      assert.equal(time.formatDateTime('2026-11-20T20:00:00Z', LONDON), 'Nov 20, 2026, 8:00 PM Greenwich Mean Time', serverZone)
    }
  } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before }
})

test('a missing or invalid zone falls back to America/New_York; invalid instants format as empty', () => {
  assert.equal(time.DEFAULT_TIMEZONE, NY)
  for (const zone of [null, undefined, '', 'Mars/Olympus', 'x'.repeat(200), 42]) {
    assert.equal(time.isTimeZone(zone), false, String(zone))
    assert.equal(time.resolveTimeZone(zone), NY)
    assert.equal(time.formatTime('2026-11-20T20:00:00Z', zone), '3:00 PM Eastern Standard Time')
  }
  assert.equal(time.isTimeZone(LA), true)
  assert.equal(time.formatTime('nope', NY), '')
  assert.equal(time.formatDateTime(undefined, NY), '')
  assert.equal(time.formatTimeRange('nope', '2026-11-20T20:00:00Z', NY), '')
  assert.equal(time.dayKeyIn('nope', NY), '')
})

test('the dropdown lists every zone in the table with a friendly label, and every zone is usable', () => {
  assert.equal(TIMEZONE_OPTIONS.length, Object.keys(TIMEZONE_NAMES).length)
  assert.equal(new Set(TIMEZONE_OPTIONS.map(option => option.value)).size, TIMEZONE_OPTIONS.length)
  assert.equal(timeZoneLabel(NY), 'Eastern Time (UTC-05:00)')
  assert.equal(timeZoneLabel(LA), 'Pacific Time (UTC-08:00)')
  assert.equal(timeZoneLabel('Mars/Olympus'), 'Mars/Olympus')
  const eastern = TIMEZONE_OPTIONS.find(option => option.value === NY)
  assert.deepEqual({ label: eastern.label, city: eastern.city }, { label: 'Eastern Time (UTC-05:00)', city: 'New York' })
  assert.match(eastern.search, /Eastern Daylight Time/)
  const unusable = TIMEZONE_OPTIONS.filter(option => !time.isTimeZone(option.value)).map(option => option.value)
  assert.deepEqual(unusable, [])
  const index = zone => TIMEZONE_OPTIONS.findIndex(option => option.value === zone)
  assert.ok(index(LA) < index(NY) && index(NY) < index(LONDON) && index(LONDON) < index(KOLKATA), 'west to east')
})

test('the device prompt asks only when the clocks really differ, and is remembered per pair', () => {
  const now = new Date('2026-11-20T12:00:00Z')
  assert.equal(prompt.sameWallClock(NY, 'America/Detroit', now), true)
  assert.equal(prompt.sameWallClock('Asia/Calcutta', KOLKATA, now), true)
  assert.equal(prompt.sameWallClock(NY, LA, now), false)
  // Same offset in winter, different in summer: still two different clocks.
  assert.equal(prompt.sameWallClock('America/Phoenix', 'America/Denver', now), false)
  assert.equal(prompt.sameWallClock(NY, 'Mars/Olympus', now), false)
  assert.equal(prompt.zoneGenericName(LA, now), 'Pacific Time')
  assert.equal(prompt.zoneGenericName('Mars/Olympus', now), 'Mars/Olympus')
  assert.notEqual(prompt.timeZonePromptKey(NY, LA), prompt.timeZonePromptKey(LA, NY))
})

test('the account zone is saved only by its holder, and detection never replaces a saved zone', () => {
  const action = read('actions/timezone.ts')
  assert.match(action, /updateMany\(\{ where: \{ id: holder\.user\.id, timezone: null \}/)
  assert.match(action, /jar\.has\(PLATFORM_VIEW_COOKIE\)/)
  assert.match(action, /DEMO_COOKIE/)
  assert.equal((action.match(/if \(!isTimeZone\(input\)\) return/g) || []).length, 2)
  const sync = read('components/time-zone/time-zone-sync.tsx'), setting = read('contexts/time-zone.tsx')
  // The only automatic write is the first detection; a differing device opens a prompt instead.
  assert.match(sync, /if \(!canChange \|\| saved \|\| !device \|\| recorded\.current\) return\s+recorded\.current = true\s+void recordDetectedTimezone\(device\)/)
  assert.match(sync, /Your device is set to \$\{zoneGenericName\(device\)\}\. Update your timezone\?/)
  assert.equal(/saveTimezone/.test(sync), false, 'the prompt saves only through the person\'s Update click')
  assert.match(sync, /action: \{ label: "Update", onClick: \(\) => \{ void change\(device\)/)
  assert.equal((setting.match(/saveTimezone\(/g) || []).length, 1)
  // Demo Mode and support sessions never write the account's zone.
  assert.match(setting, /const canChange = !!user && !demo && !auth\?\.isImpersonating/)
  assert.match(read('components/shell/workspace-shell.tsx'), /<TimeZoneSync \/>/)
  assert.match(read('prisma/schema.prisma'), /\n  timezone\s+String\?\r?\n/)
  assert.match(read('prisma/migrations/20261126210000_user_timezone/migration.sql'), /ALTER TABLE "User" ADD COLUMN "timezone" TEXT,/)
})
