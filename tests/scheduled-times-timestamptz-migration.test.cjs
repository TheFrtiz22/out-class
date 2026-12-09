// Scheduled-time columns become TIMESTAMPTZ, on PGlite over the full migration chain. The existing
// TIMESTAMP values are UTC, so no stored instant may move; the all-day event rule must keep meaning
// "New York midnights" whatever zone a session is in; and each scheduled item gains a nullable zone.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), { PGlite } = require('@electric-sql/pglite')

const NAME = '20261203130000_scheduled_times_timestamptz'
const COLUMNS = [['Event', 'date'], ['Event', 'endDate'], ['EventPublication', 'rsvpDeadline'], ['InterviewSlot', 'startTime'], ['InterviewSlot', 'endTime'],
  ['InterviewAvailabilityOverride', 'startTime'], ['InterviewAvailabilityOverride', 'endTime'], ['ClubTask', 'dueAt'], ['Club', 'applicationDeadline'], ['ScheduledCommunication', 'scheduledAt']]

test('scheduled times: TIMESTAMP -> TIMESTAMPTZ keeps every instant, in any session zone', { timeout: 240000 }, async () => {
  const db = new PGlite()
  try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE outclass_production_app;')
    await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;')
    const dir = 'prisma/migrations'
    const names = fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'migration.sql'))).sort()
    assert.ok(names.includes(NAME), 'the migration is in the chain') // later migrations are not applied here
    const sql = fs.readFileSync(path.join(dir, NAME, 'migration.sql'), 'utf8').replace(/\r\n/g, '\n')
    assert.match(sql, /^BEGIN;\nSET LOCAL lock_timeout = '5s';/)
    assert.match(sql, /\nSET LOCAL TIME ZONE 'UTC';\n/, 'existing values are read as UTC, whatever zone the migrating session uses')
    const statements = sql.replace(/^--.*$/gm, '')
    assert.doesNotMatch(statements, /\b(UPDATE|DELETE|TRUNCATE|GRANT|REVOKE|POLICY|DROP TABLE|DROP COLUMN)\b/i, 'no data is rewritten or removed, and access is unchanged')
    assert.equal((statements.match(/DROP CONSTRAINT/g) || []).length, 1, 'only the all-day rule is dropped, and it is restored')

    for (const n of names.filter(n => n < NAME)) await db.exec(fs.readFileSync(path.join(dir, n, 'migration.sql'), 'utf8'))
    const types = async () => Object.fromEntries((await db.query(`SELECT table_name, column_name, data_type, datetime_precision FROM information_schema.columns WHERE table_schema='public'`)).rows.map(r => [`${r.table_name}.${r.column_name}`, `${r.data_type}(${r.datetime_precision})`]))
    const before = await types()
    for (const [table, column] of COLUMNS) assert.equal(before[`${table}.${column}`], 'timestamp without time zone(3)', `${table}.${column} before`)

    // Rows as the app wrote them: UTC wall times in TIMESTAMP columns. A timed event at 3:00 PM Eastern (EST),
    // one in summer (EDT), and an all-day event whose ends are New York midnights.
    await db.exec(`INSERT INTO "School"(id,name,slug) VALUES('school-uva','UVA','uva') ON CONFLICT DO NOTHING;`).catch(() => {})
    await db.exec(`INSERT INTO "Club"(id,slug,name,tagline,description,color,category,"applicationDeadline") VALUES('club','club','Club','t','d','#000000','Other','2026-12-02 04:59:00');
      INSERT INTO "Event"(id,"clubId",title,date,"endDate",location) VALUES
        ('timed','club','Timed','2026-11-20 20:00:00','2026-11-20 21:00:00','Rice'),
        ('summer','club','Summer','2026-06-20 19:00:00','2026-06-20 20:00:00','Rice');
      INSERT INTO "Event"(id,"clubId",title,date,"endDate",location,"allDay") VALUES('allday','club','All day','2026-11-20 05:00:00','2026-11-21 05:00:00','Lawn',true);`)
    const epochs = async () => (await db.query(`SELECT id, extract(epoch FROM date AT TIME ZONE 'UTC')::bigint AS a, extract(epoch FROM "endDate" AT TIME ZONE 'UTC')::bigint AS b FROM "Event" ORDER BY id`)).rows
    const expected = { allday: [Date.parse('2026-11-20T05:00:00Z'), Date.parse('2026-11-21T05:00:00Z')], summer: [Date.parse('2026-06-20T19:00:00Z'), Date.parse('2026-06-20T20:00:00Z')], timed: [Date.parse('2026-11-20T20:00:00Z'), Date.parse('2026-11-20T21:00:00Z')] }
    for (const row of await epochs()) assert.deepEqual([Number(row.a) * 1000, Number(row.b) * 1000], expected[row.id], `${row.id} before`)

    // The migrating session is deliberately in another zone: the migration must not depend on it.
    await db.exec(`SET TIME ZONE 'America/Los_Angeles';`)
    await db.exec(sql)

    const after = await types()
    for (const [table, column] of COLUMNS) assert.equal(after[`${table}.${column}`], 'timestamp with time zone(3)', `${table}.${column} after`)
    for (const column of ['Event.timezone', 'ClubTask.timezone', 'Club.applicationDeadlineTimezone']) assert.equal(after[column], 'text(null)', column)
    // Bookkeeping columns are untouched in this migration.
    assert.equal(after['Event.createdAt'] ?? after['Club.claimedAt'], before['Event.createdAt'] ?? before['Club.claimedAt'])

    // Every instant is exactly what it was, read from sessions in three different zones.
    for (const zone of ['America/Los_Angeles', 'UTC', 'Asia/Tokyo']) {
      await db.exec(`SET TIME ZONE '${zone}';`)
      const rows = (await db.query(`SELECT id, (extract(epoch FROM date)*1000)::bigint AS a, (extract(epoch FROM "endDate")*1000)::bigint AS b, timezone FROM "Event" ORDER BY id`)).rows
      for (const row of rows) { assert.deepEqual([Number(row.a), Number(row.b)], expected[row.id], `${row.id} in ${zone}`); assert.equal(row.timezone, null) }
      const club = (await db.query(`SELECT (extract(epoch FROM "applicationDeadline")*1000)::bigint AS at, "applicationDeadlineTimezone" AS zone FROM "Club" WHERE id='club'`)).rows[0]
      assert.equal(Number(club.at), Date.parse('2026-12-02T04:59:00Z'), `deadline in ${zone}`)
      assert.equal(club.zone, null)
    }
    // 20:00 UTC is 3:00 PM in New York in November and the summer row is 3:00 PM too (EDT): the database agrees.
    const wall = (await db.query(`SELECT id, to_char(date AT TIME ZONE 'America/New_York','YYYY-MM-DD HH24:MI') AS ny FROM "Event" ORDER BY id`)).rows
    assert.deepEqual(wall.map(r => [r.id, r.ny]), [['allday', '2026-11-20 00:00'], ['summer', '2026-06-20 15:00'], ['timed', '2026-11-20 15:00']])

    // The all-day rule still means New York midnights, from a session in any zone.
    for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
      await db.exec(`SET TIME ZONE '${zone}';`)
      await db.exec(`INSERT INTO "Event"(id,"clubId",title,date,"endDate",location,"allDay") VALUES('ok-${zone}','club','ok','2026-07-04T04:00:00Z','2026-07-05T04:00:00Z','Lawn',true)`)
      await assert.rejects(db.exec(`INSERT INTO "Event"(id,"clubId",title,date,"endDate",location,"allDay") VALUES('bad-${zone}','club','bad','2026-07-04T00:00:00Z','2026-07-05T00:00:00Z','Lawn',true)`), /Event_all_day_dates/, `UTC midnights are not campus midnights (${zone})`)
      await assert.rejects(db.exec(`INSERT INTO "Event"(id,"clubId",title,date,"endDate",location,"allDay") VALUES('bad2-${zone}','club','bad','2026-07-04T04:00:00Z','2026-07-04T04:00:00Z','Lawn',true)`), /Event_all_day_dates|Meeting_end_check/, `the end must follow the start (${zone})`)
    }
    // The zone columns take an IANA id and refuse anything else.
    await db.exec(`UPDATE "Event" SET timezone='America/Los_Angeles' WHERE id='timed'; UPDATE "Club" SET "applicationDeadlineTimezone"='Europe/London' WHERE id='club';`)
    await assert.rejects(db.exec(`UPDATE "Event" SET timezone='not a zone; DROP' WHERE id='timed'`), /Event_timezone_shape/)
    await assert.rejects(db.exec(`UPDATE "Club" SET "applicationDeadlineTimezone"='' WHERE id='club'`), /Club_applicationDeadlineTimezone_shape/)
  } finally { await db.close() }
})

test('the Prisma schema matches: the ten scheduled-time fields are Timestamptz and items carry a zone', () => {
  const schema = fs.readFileSync('prisma/schema.prisma', 'utf8')
  const model = name => schema.slice(schema.indexOf(`model ${name} {`), schema.indexOf('\n}', schema.indexOf(`model ${name} {`)))
  for (const [name, field] of [['Meeting', 'date'], ['Meeting', 'endDate'], ['EventPublication', 'rsvpDeadline'], ['InterviewSlot', 'startTime'], ['InterviewSlot', 'endTime'],
    ['InterviewAvailabilityOverride', 'startTime'], ['InterviewAvailabilityOverride', 'endTime'], ['ClubTask', 'dueAt'], ['Club', 'applicationDeadline'], ['ScheduledCommunication', 'scheduledAt']])
    assert.match(model(name), new RegExp(`\\n\\s+${field}\\s+DateTime\\??\\s+@db\\.Timestamptz\\(3\\)`), `${name}.${field}`)
  assert.match(model('Meeting'), /\n\s+timezone\s+String\?/)
  assert.match(model('ClubTask'), /\n\s+timezone\s+String\?/)
  assert.match(model('Club'), /\n\s+applicationDeadlineTimezone\s+String\?/)
})
