// Emails, inbox items and calendar feeds are built on the server, whose own zone is UTC and which has no
// browser. Anything they say about a time is written in the recipient's saved zone (User.timezone).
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
const NY = 'America/New_York', LA = 'America/Los_Angeles', LONDON = 'Europe/London'

/** Runs `check` with the process in several zones, as a server in any region would be. */
function onAnyServer(check) {
  const before = process.env.TZ
  try { for (const zone of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) { process.env.TZ = zone; check(zone) } }
  finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before }
}

test('task "due soon" notification states the time in the recipient\'s zone, whatever the server\'s zone', () => {
  const { taskNotifications } = load('lib/task-notifications.ts', { '@/lib/club-assets': { clubMonogram: () => 'CL' } })
  const now = Date.parse('2026-11-30T12:00:00Z')
  const record = { id: 'a1', assignedAt: '2026-11-25T15:00:00Z', submittedAt: null, reviewedAt: null, revisionRequestedAt: null, feedback: '', task: { id: 't1', clubId: 'c1', title: 'Deck', kind: 'TASK', status: 'OPEN', dueAt: '2026-12-01T22:00:00Z', club: { name: 'Club', color: null } } }
  onAnyServer(server => {
    assert.equal(taskNotifications([record], now, NY)[0].preview, 'Due Dec 1, 2026, 5:00 PM EST. Open the task to submit your work.', server)
    assert.equal(taskNotifications([record], now, LA)[0].preview, 'Due Dec 1, 2026, 2:00 PM PST. Open the task to submit your work.', server)
    assert.equal(taskNotifications([record], now, LONDON)[0].preview, 'Due Dec 1, 2026, 10:00 PM GMT. Open the task to submit your work.', server)
    // No saved zone: the default, not the server's.
    assert.equal(taskNotifications([record], now)[0].preview, 'Due Dec 1, 2026, 5:00 PM EST. Open the task to submit your work.', server)
    assert.equal(taskNotifications([record], now, null)[0].preview, 'Due Dec 1, 2026, 5:00 PM EST. Open the task to submit your work.', server)
    // An "assigned" item's dates follow the recipient too.
    const assigned = taskNotifications([{ ...record, task: { ...record.task, dueAt: null }, assignedAt: '2026-11-26T03:30:00Z' }], now, LA)[0]
    assert.equal(assigned.timestamp, 'Nov 25, 2026', server)
    assert.equal(assigned.fullDate, 'Nov 25, 2026, 7:30 PM PST', server)
  })
  assert.doesNotMatch(read('lib/task-notifications.ts'), /toLocale(String|DateString|TimeString)\(/)
  assert.match(read('actions/tasks.ts'), /return taskNotifications\(records, Date\.now\(\), user\.timezone\);/)
})

test('account deletion email names the date on the recipient\'s calendar', () => {
  const stub = new Proxy({}, { get: (_, key) => key === 'emailSiteOrigin' ? url => url : (...args) => args.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ') })
  const { accountDeletionEmail } = load('lib/account-deletion-email.ts', { '@/lib/transactional-email': stub })
  // 03:00 UTC on Dec 15 is still Dec 14 in New York and Los Angeles, and already Dec 15 in London.
  const scheduledFor = new Date('2026-12-15T03:00:00Z'), siteUrl = 'https://out-class.net'
  onAnyServer(server => {
    assert.match(accountDeletionEmail({ scheduledFor, siteUrl, timeZone: NY }).text, /scheduled for deletion on December 14, 2026\./, server)
    assert.match(accountDeletionEmail({ scheduledFor, siteUrl, timeZone: LONDON }).text, /scheduled for deletion on December 15, 2026\./, server)
    assert.match(accountDeletionEmail({ scheduledFor, siteUrl }).text, /scheduled for deletion on December 14, 2026\./, server)
    assert.match(accountDeletionEmail({ scheduledFor, siteUrl, timeZone: 'Mars/Olympus' }).text, /December 14, 2026/, server)
  })
  assert.match(read('utils/email.ts'), /accountDeletionEmail\(\{ scheduledFor: input\.scheduledFor, siteUrl: config\.siteUrl, timeZone: input\.timeZone \}\)/)
  assert.match(read('actions/account-deletion.ts'), /requestId: request\.row\.id, timeZone: user\.timezone \}\)/)
})

test('interview assignment line is written for its recipient at delivery, in their zone', () => {
  const source = read('utils/interview-assignment-notifications.ts')
  // Stored content stays generic; the time is added per recipient when the inbox item or email is built.
  assert.match(source, /const reader = await tx\.user\.findUnique\(\{ where: \{ id: userId \}, select: \{ timezone: true \} \}\);/)
  assert.match(source, /\$\{formatDateTime\(booking\.slot\.startTime, reader\?\.timezone \?\? ""\)\}/)
  assert.doesNotMatch(source, /schedulingDateTime|SCHEDULING_TIMEZONE/)
  const { formatDateTime } = load('lib/time-format.ts')
  onAnyServer(server => {
    assert.equal(formatDateTime('2026-11-20T20:00:00Z', NY), 'Nov 20, 2026, 3:00 PM Eastern Standard Time', server)
    assert.equal(formatDateTime('2026-11-20T20:00:00Z', LONDON), 'Nov 20, 2026, 8:00 PM Greenwich Mean Time', server)
    assert.equal(formatDateTime('2026-11-20T20:00:00Z', ''), 'Nov 20, 2026, 3:00 PM Eastern Standard Time', server)
  })
})

test('calendar files use UTC instants, so Google and Apple Calendar place them correctly in any zone', () => {
  const { calendarEventFile, calendarFeedFile } = load('lib/ical.ts')
  const event = { id: 'booking-1', title: 'Interview', description: '', location: 'Rice 130', start: new Date('2026-11-20T20:00:00Z'), end: new Date('2026-11-20T20:30:00Z') }
  const stamp = new Date('2026-11-01T00:00:00Z')
  onAnyServer(server => {
    const single = calendarEventFile(event, stamp)
    assert.match(single, /DTSTART:20261120T200000Z\r\n/, server)
    assert.match(single, /DTEND:20261120T203000Z\r\n/, server)
    assert.doesNotMatch(single, /TZID|DTSTART:\d{8}T\d{6}\r\n/, 'no floating or zone-less local times')
    // A summer event is the same: an instant, with no daylight-saving arithmetic left to the calendar.
    assert.match(calendarEventFile({ ...event, start: new Date('2026-06-20T19:00:00Z'), end: new Date('2026-06-20T19:30:00Z') }, stamp), /DTSTART:20260620T190000Z\r\n/)
    assert.match(calendarFeedFile('OutClass', [event], stamp, LA), /X-WR-TIMEZONE:America\/Los_Angeles\r\n/, server)
    assert.match(calendarFeedFile('OutClass', [event], stamp, LA), /DTSTART:20261120T200000Z\r\n/, server)
  })
  // No saved zone, or anything that is not a plain IANA id, falls back to the default and cannot inject a line.
  for (const zone of [undefined, null, '', 'America/New_York\r\nX-EVIL:1', 'x'.repeat(200)])
    assert.match(calendarFeedFile('OutClass', [event], stamp, zone), /X-WR-TIMEZONE:America\/New_York\r\n/)
  assert.match(read('app/api/calendar-feed/[token]/route.ts'), /calendarFeedEvents\(tx, feed\.userId\), undefined, feed\.user\.timezone\)/)
})
