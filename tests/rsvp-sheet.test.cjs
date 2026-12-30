const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
// RSVP list rules (lib/rsvp-sheet.ts) and the action's guards (actions/rsvp-sheet.ts). Owner decision (Dec 29):
// an imported RSVP counts only on the club's side (list, headcount, capacity, export), marked imported, and
// never reaches the student's calendar or RSVP emails. Preview and approve are one step.
function load(file) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    name => name.startsWith('@/') ? load(`${name.slice(2)}.ts`) : require(name), mod, mod.exports)
  return mod.exports
}
const { parseRsvpSheet, classifyRsvpSheet, rsvpSheetSummary, rsvpSheetPlanKey, rsvpSheetRows, rsvpStatusLabels } = load('lib/rsvp-sheet.ts')
const read = file => fs.readFileSync(file, 'utf8')
const person = (n, over = {}) => ({ userId: `user-${n}`, rsvped: false, refusal: null, ...over })
const ctx = (people, seatsLeft = null) => ({
  byComputingId: new Map(people.map((p, i) => [`ab${i + 1}c`, p])),
  byEmail: new Map(people.map((p, i) => [`s${i + 1}@virginia.edu`, p])),
  seatsLeft,
})
const sheet = lines => parseRsvpSheet(['Name,Computing ID,Email', ...lines].join('\n'))
const statuses = rows => rows.map(r => r.status)

test('reads the list like a sign-in sheet: Computing ID or Email, names only shown back', () => {
  const rows = sheet(['Mia Chen,AB1C,', 'Sam Lee,,s2@virginia.edu', 'No Id,,'])
  assert.deepEqual(rows.map(r => [r.rowNumber, r.computingId, r.email, r.name]), [[2, 'AB1C', '', 'Mia Chen'], [3, '', 's2@virginia.edu', 'Sam Lee'], [4, '', '', 'No Id']])
  assert.throws(() => parseRsvpSheet('Name\nMia'), /Computing ID or Email column/)
})

test('explains every row it will not add, adds each person once, and never matches by name', () => {
  const people = [person(1), person(2, { rsvped: true }), person(3, { refusal: "They've graduated; alumni accounts can't RSVP." }), person(4)]
  const rows = classifyRsvpSheet(sheet(['Mia,ab1c,', 'Sam,ab2c,', 'Al,ab3c,', 'Mia again,,s1@virginia.edu', 'Who,zz9z,', 'Name only,,', 'Mixed,ab1c,s4@virginia.edu', 'Ok,AB4C,']), ctx(people))
  assert.deepEqual(statuses(rows), ['READY', 'ALREADY', 'NOT_ALLOWED', 'DUPLICATE', 'NOT_FOUND', 'SKIPPED', 'NOT_FOUND', 'READY'])
  assert.match(rows[1].message, /Already on this event/)
  assert.match(rows[4].message, /may not have signed up yet/)
  assert.match(rows[6].message, /different accounts/)
  assert.deepEqual(rsvpSheetSummary(rows), { ready: 2, already: 1, full: 0, checkNames: 0, skipped: 1, problems: 4 })
  for (const status of Object.keys(rsvpStatusLabels)) assert.ok(rsvpStatusLabels[status])
})

test('imported RSVPs count toward capacity: rows past it are full, in sheet order', () => {
  const people = [person(1), person(2), person(3, { rsvped: true }), person(4)]
  const rows = classifyRsvpSheet(sheet(['A,ab1c,', 'B,ab2c,', 'C,ab3c,', 'D,ab4c,']), ctx(people, 1))
  assert.deepEqual(statuses(rows), ['READY', 'FULL', 'ALREADY', 'FULL'], 'one seat left: the first ready row takes it; already-RSVP’d people hold their own seat')
  assert.match(rows[1].message, /at capacity/)
  assert.deepEqual(statuses(classifyRsvpSheet(sheet(['A,ab1c,', 'B,ab2c,']), ctx(people, 0))), ['FULL', 'FULL'])
  assert.deepEqual(statuses(classifyRsvpSheet(sheet(['A,ab1c,', 'B,ab2c,']), ctx(people, null))), ['READY', 'READY'], 'no capacity, no limit')
  assert.equal(rsvpSheetSummary(rows).full, 2)
})

test('a typed name that clearly is not the account asks the leader to check, and never blocks', () => {
  const rows = classifyRsvpSheet(sheet(['Jordan Park,ab1c,']), ctx([person(1, { name: { first: 'Mia', last: 'Chen' } })]))
  assert.equal(rows[0].status, 'READY'); assert.equal(rows[0].checkName, true)
  assert.equal(rsvpSheetSummary(rows).checkNames, 1)
})

test('the browser gets no account IDs; the plan key is exactly who will be added', () => {
  const rows = classifyRsvpSheet(sheet(['A,ab1c,', 'B,ab2c,']), ctx([person(1), person(2, { rsvped: true })]))
  assert.ok(rsvpSheetRows(rows).every(r => !('userId' in r)))
  assert.equal(rsvpSheetPlanKey(rows), JSON.stringify([[2, 'user-1']]))
})

test('the action checks permission, the switch, the event and the plan before it writes, and only adds', () => {
  const src = read('actions/rsvp-sheet.ts')
  assert.match(src, /^"use server";/)
  assert.match(src, /const caps = RSVP_SHEET_IMPORT_PERMISSIONS;/)
  assert.match(src, /await authorizeClubTransaction\(tx, clubId, userId, caps, lock \? \{ sharedClubLock: true \} : \{ readOnly: true \}\)/)
  assert.match(src, /if \(!\(await clubHasFeature\(tx, clubId, "csvExport"\)\)\) throw new ActionError/)
  assert.match(src, /if \(!eventIsPublished\(event\)\) throw/)
  assert.match(src, /<= Date\.now\(\)\) throw new ActionError\("This event has ended/)
  assert.match(src, /SELECT id FROM "Event" WHERE id=\$\{eventId\} AND "clubId"=\$\{clubId\} FOR UPDATE/, 'the event row lock setCampusEventRsvp takes, so RSVPs and capacity can’t change mid-upload')
  assert.match(src, /if \(hash\(rsvpSheetPlanKey\(preview\)\) !== data\.planKey\) throw new ActionError\([^)]*"STALE"\)/)
  assert.match(src, /tx\.importedEventRsvp\.createMany\(/)
  assert.doesNotMatch(src, /eventRsvp\.(create|createMany|upsert)\(/, 'never writes a real RSVP: imported RSVPs stay out of calendars and emails')
  assert.doesNotMatch(src, /importedEventRsvp\.(update|upsert)/)
  // Another school's account reads like no account; alumni can't RSVP.
  assert.match(src, /resolveAccountSchool\(u\.id, tx\)\)\.id !== event\.club\.schoolId\) continue/)
  assert.match(src, /isAlumniProfile\(u\.studentProfile\)/)
  // Every preview, approve and removal is audited; uploads are rate-limited by those audit rows.
  for (const action of ['event.rsvp.sheet-import', 'event.rsvp.sheet-preview', 'event.rsvp.import-remove']) assert.ok(src.includes(action), action)
  // No exported helpers: in a "use server" file each export is a callable action.
  assert.deepEqual([...src.matchAll(/^export async function (\w+)/gm)].map(m => m[1]), ['previewRsvpSheet', 'confirmRsvpSheet', 'removeImportedRsvp'])
  // Removal goes by an event-bound key, never an account ID from the browser.
  assert.match(src, /rsvpKey: z\.string\(\)\.regex\(\/\^\[0-9a-f\]\{64\}\$\/\)/)
  // The key is a one-way hash of the event and account; the browser never gets the account ID.
  assert.match(read('lib/imported-rsvp-key.ts'), /createHash\("sha256"\)\.update\(`imported-rsvp:\$\{eventId\}:\$\{userId\}`\)/)
})

test('imported RSVPs count in headcount and capacity, never in calendars or RSVP emails', () => {
  const events = read('actions/campus-events.ts')
  assert.match(events, /_count: \{ select: \{ rsvps: true, importedRsvps: true \} \}/)
  assert.match(events, /rsvpCount: rsvpHeadcount\(e\)/)
  assert.match(events, /if \(d\.capacity !== null && d\.capacity < rsvpHeadcount\(e\)\)/, 'capacity can’t drop below imported RSVPs either')
  assert.match(events, /if \(!imported && p\.capacity !== null && rsvpHeadcount\(e\) >= p\.capacity\)/, 'a student whose RSVP was imported keeps their seat')
  assert.match(events, /if \(imported\) await tx\.importedEventRsvp\.delete\(/, 'their own RSVP replaces the imported one: never both')
  assert.match(events, /\+ await tx\.importedEventRsvp\.count\(\{ where: \{ eventId: d\.eventId \} \}\)/)
  for (const file of ['utils/calendar-feed.ts', 'utils/recipient-audience.ts']) assert.doesNotMatch(read(file), /importedEventRsvp|importedRsvps|importedEventRsvps/, `${file} must not see imported RSVPs`)
  assert.match(read('lib/club-exports.ts'), /header: \["Event", "Event date", "First name", "Last name", "Email", "RSVP at", "Source"\]/)
  assert.match(read('utils/account-deletion.ts'), /tx\.importedEventRsvp\.deleteMany\(\{ where: \{ userId \} \}\)/)
})

test('the migration adds one server-only table and changes nothing else', () => {
  const sql = read('prisma/migrations/20261229120000_imported_event_rsvps/migration.sql')
  const statements = sql.replace(/--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)
  assert.ok(statements.every(s => !/^(ALTER TABLE "(?!ImportedEventRsvp")|DROP|UPDATE|DELETE FROM|TRUNCATE)/i.test(s)), 'additive only')
  assert.match(sql, /CREATE TABLE "ImportedEventRsvp"/)
  assert.match(sql, /PRIMARY KEY \("eventId", "userId"\)/, 'one per person per event')
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/)
  assert.match(sql, /REVOKE ALL ON "ImportedEventRsvp" FROM PUBLIC/)
  assert.match(sql, /GRANT SELECT,INSERT,DELETE ON "ImportedEventRsvp" TO outclass_production_app/)
  assert.doesNotMatch(sql, /GRANT[^;]*UPDATE[^;]*"ImportedEventRsvp"/)
  assert.match(sql, /SET LOCAL lock_timeout = '5s'/)
  assert.match(sql, /"eventId"\) REFERENCES "Event"\("id"\) ON DELETE CASCADE/)
  assert.match(sql, /"userId"\) REFERENCES "User"\("id"\) ON DELETE CASCADE/)
  assert.match(sql, /"importedById"\) REFERENCES "User"\("id"\) ON DELETE SET NULL/)
})

test('the Events screen offers the upload only with both permissions, the switch on, and a live published event', () => {
  const ui = read('components/events/club-events.tsx')
  assert.match(ui, /<RsvpSheetUpload event=\{event\} membership=\{membership\}/)
  const upload = read('components/rsvp-sheet-upload.tsx')
  assert.match(upload, /if \(demo\.isDemoEnabled \|\| !clubFeatureOn\(club, "csvExport"\) \|\| !RSVP_SHEET_IMPORT_PERMISSIONS\.every\(permission => hasPermission\(membership, permission\)\)\s*\|\| event\.status !== "PUBLISHED" \|\| \+new Date\(event\.endDate\) <= Date\.now\(\)\) return null/)
  assert.match(ui, /\{a\.imported && <span[^>]*>Imported<\/span>\}/)
  assert.match(ui, /\{a\.imported && a\.importKey && data\.canRemoveImported && <Button/)
  const importer = read('components/rsvp-sheet-importer.tsx')
  assert.match(importer, /Approve and add \{plural\(preview\.summary\.ready, "RSVP"\)\}/, 'approving is part of the upload')
  assert.match(importer, /don’t go on students’ calendars or into RSVP emails/)
})
