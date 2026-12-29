// ImportedEventRsvp (prisma/migrations/20261229120000_imported_event_rsvps): one per person per event, a
// SHA-256 file hash, rows go with their event or person, an importer's deletion keeps the row, and access is
// server-only (runtime: read, add, remove; never update). Replays every migration in an in-process
// PostgreSQL, so it also checks the new migration applies on top of the others.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { PGlite } = require('@electric-sql/pglite')
const root = path.join(__dirname, '..')

test('imported event RSVPs table: one per person per event, cascades, server-only access', { timeout: 300000 }, async () => {
  const db = new PGlite()
  try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE outclass_production_app;')
    await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;')
    const dir = path.join(root, 'prisma/migrations')
    for (const n of fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'migration.sql'))).sort()) await db.exec(fs.readFileSync(path.join(dir, n, 'migration.sql'), 'utf8'))
    await db.exec(`INSERT INTO "User"(id,email) VALUES('lead','lead@virginia.edu'),('ada','ada@virginia.edu'),('bo','bo@virginia.edu');
      INSERT INTO "Club"(id,name,slug,tagline,description,color,category) VALUES('c1','One','c1','','','#fff','Other');
      INSERT INTO "Event"(id,"clubId",title,date,location) VALUES('e1','c1','Fair',now() + interval '7 days','Newcomb'),('e2','c1','Mixer',now() + interval '8 days','Rotunda')`)
    const hash = 'a'.repeat(64)
    const add = (event, user, importer = 'lead', fileHash = hash) => db.exec(`INSERT INTO "ImportedEventRsvp"("eventId","userId","importedById","fileHash") VALUES('${event}','${user}',${importer ? `'${importer}'` : 'NULL'},'${fileHash}')`)
    await add('e1', 'ada')
    await assert.rejects(add('e1', 'ada'), /pkey|duplicate|unique/i, 'one per person per event')
    await add('e2', 'ada'); await add('e1', 'bo')
    await assert.rejects(add('e2', 'bo', 'lead', 'not-a-hash'), /fileHash_sha256/)
    await assert.rejects(add('nope', 'bo'), /foreign key/)
    const row = (await db.query(`SELECT "importedAt" FROM "ImportedEventRsvp" WHERE "eventId"='e1' AND "userId"='ada'`)).rows[0]
    assert.ok(row.importedAt instanceof Date, 'importedAt defaults to now')
    // The importer's account going away keeps the club's list; the person's takes their rows; the event takes its own.
    await db.exec(`DELETE FROM "User" WHERE id='lead'`)
    assert.deepEqual((await db.query(`SELECT DISTINCT "importedById" FROM "ImportedEventRsvp"`)).rows.map(r => r.importedById), [null])
    await db.exec(`DELETE FROM "User" WHERE id='bo'`)
    await db.exec(`DELETE FROM "Event" WHERE id='e2'`)
    assert.deepEqual((await db.query(`SELECT "eventId","userId" FROM "ImportedEventRsvp"`)).rows, [{ eventId: 'e1', userId: 'ada' }])
    // Nothing else changed: EventRsvp is untouched and still separate.
    assert.equal((await db.query(`SELECT count(*)::int n FROM "EventRsvp"`)).rows[0].n, 0)
    assert.equal((await db.query(`SELECT relrowsecurity FROM pg_class WHERE relname='ImportedEventRsvp'`)).rows[0].relrowsecurity, true)
    for (const role of ['anon', 'authenticated']) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      assert.equal((await db.query(`SELECT has_table_privilege($1,'"ImportedEventRsvp"',$2) ok`, [role, p])).rows[0].ok, false, `${role} ${p}`)
    for (const p of ['SELECT', 'INSERT', 'DELETE'])
      assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"ImportedEventRsvp"',$1) ok`, [p])).rows[0].ok, true, `runtime ${p}`)
    assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"ImportedEventRsvp"','UPDATE') ok`)).rows[0].ok, false, 'rows are added or removed, never changed')
    const policies = (await db.query(`SELECT policyname, cmd, roles::text FROM pg_policies WHERE tablename='ImportedEventRsvp' ORDER BY policyname`)).rows
    assert.deepEqual(policies.map(p => [p.policyname, p.cmd]), [['imported_event_rsvp_runtime_delete', 'DELETE'], ['imported_event_rsvp_runtime_insert', 'INSERT'], ['imported_event_rsvp_runtime_read', 'SELECT']])
    assert.ok(policies.every(p => p.roles.includes('outclass_production_app')))
  } finally { await db.close() }
})
