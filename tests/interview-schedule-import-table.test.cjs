// InterviewScheduleImport (prisma/migrations/20261219120000_interview_schedule_imports): one pending
// upload per club, a decided row holds a decision and no file, and access is server-only.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { PGlite } = require('@electric-sql/pglite')
const root = path.join(__dirname, '..')

test('interview schedule import table: one pending per club, file cleared once decided, server-only access', { timeout: 240000 }, async () => {
  const db = new PGlite()
  try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE outclass_production_app;')
    // Browser roles get every new table by default, as in Supabase: the migration must take that back.
    await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;')
    const dir = path.join(root, 'prisma/migrations')
    for (const n of fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'migration.sql'))).sort()) await db.exec(fs.readFileSync(path.join(dir, n, 'migration.sql'), 'utf8'))
    await db.exec(`INSERT INTO "User"(id,email) VALUES('u1','u1@virginia.edu'),('u2','u2@virginia.edu');
      INSERT INTO "Club"(id,name,slug,tagline,description,color,category) VALUES('c1','One','c1','','','#fff','Other'),('c2','Two','c2','','','#fff','Other')`)
    const hash = 'a'.repeat(64)
    const pending = (id, club) => db.exec(`INSERT INTO "InterviewScheduleImport"(id,"clubId",filename,"fileHash",csv,"uploadedById") VALUES('${id}','${club}','s.csv','${hash}','OutClass ID,Start','u1')`)
    await pending('i1', 'c1')
    await assert.rejects(pending('i2', 'c1'), /one_pending_per_club|duplicate|unique/i, 'one pending upload per club')
    await pending('i3', 'c2')
    await assert.rejects(db.exec(`INSERT INTO "InterviewScheduleImport"(id,"clubId",filename,"fileHash","uploadedById") VALUES('i4','c1','s.csv','${hash}','u1')`), /_state/, 'a pending row holds its file')
    await assert.rejects(db.exec(`INSERT INTO "InterviewScheduleImport"(id,"clubId",filename,"fileHash",csv,"uploadedById") VALUES('i5','c9','s.csv','${hash.toUpperCase()}','x','u1')`), /fileHash_sha256|foreign key/)
    await assert.rejects(db.exec(`UPDATE "InterviewScheduleImport" SET status='MAYBE', csv=NULL, "decidedById"='u2', "decidedAt"=now() WHERE id='i1'`), /InterviewScheduleImport_status/)
    await assert.rejects(db.exec(`UPDATE "InterviewScheduleImport" SET status='APPROVED' WHERE id='i1'`), /_state/, 'approving must clear the file and record who decided')
    await db.exec(`UPDATE "InterviewScheduleImport" SET status='APPROVED', csv=NULL, "decidedById"='u2', "decidedAt"=now() WHERE id='i1'`)
    await pending('i6', 'c1')
    await assert.rejects(db.exec(`DELETE FROM "User" WHERE id='u1'`), /foreign key/, 'an uploader’s account isn’t deleted out from under the record')
    await db.exec(`DELETE FROM "Club" WHERE id='c2'`)
    assert.deepEqual((await db.query(`SELECT id FROM "InterviewScheduleImport" ORDER BY id`)).rows.map(r => r.id), ['i1', 'i6'], 'uploads go with their club')
    assert.equal((await db.query(`SELECT relrowsecurity FROM pg_class WHERE relname='InterviewScheduleImport'`)).rows[0].relrowsecurity, true)
    for (const role of ['anon', 'authenticated']) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      assert.equal((await db.query(`SELECT has_table_privilege($1,'"InterviewScheduleImport"',$2) ok`, [role, p])).rows[0].ok, false, `${role} ${p}`)
    for (const p of ['SELECT', 'INSERT', 'UPDATE'])
      assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"InterviewScheduleImport"',$1) ok`, [p])).rows[0].ok, true, `runtime ${p}`)
    assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"InterviewScheduleImport"','DELETE') ok`)).rows[0].ok, false, 'uploads are kept, never deleted')
    assert.deepEqual((await db.query(`SELECT policyname FROM pg_policies WHERE tablename='InterviewScheduleImport' ORDER BY 1`)).rows.map(r => r.policyname),
      ['interview_schedule_import_runtime_insert', 'interview_schedule_import_runtime_read', 'interview_schedule_import_runtime_update'])
  } finally { await db.close() }
})
