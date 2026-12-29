// ImportedScore (prisma/migrations/20261229140000_imported_scores): one score per reviewer per applicant per round, a 1–10
// score that matches its scale, notes only on interview results, rows go with their application, a removed reviewer
// member or deleted importer leaves the row, rounds holding scores can't be deleted, and access is server-only.
// Replays every migration in an in-process PostgreSQL, so it also checks the new migration applies on top of the others.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { PGlite } = require('@electric-sql/pglite')
const root = path.join(__dirname, '..')

test('imported scores table: rules, cascades, server-only access', { timeout: 300000 }, async () => {
  const db = new PGlite()
  try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE outclass_production_app;')
    await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;')
    const dir = path.join(root, 'prisma/migrations')
    for (const n of fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'migration.sql'))).sort()) await db.exec(fs.readFileSync(path.join(dir, n, 'migration.sql'), 'utf8'))
    await db.exec(`INSERT INTO "User"(id,email) VALUES('lead','lead@virginia.edu'),('ada','ada@virginia.edu'),('rev','rev@virginia.edu');
      INSERT INTO "Club"(id,name,slug,tagline,description,color,category) VALUES('c1','One','c1','','','#fff','Other');
      INSERT INTO "PipelineRound"(id,"clubId",name,"order",type) VALUES('r1','c1','Interview',0,'INTERVIEW'),('r2','c1','Review',1,'APPLICATION_REVIEW');
      INSERT INTO "ClubMember"(id,"clubId","userId") VALUES('m1','c1','rev');
      INSERT INTO "Application"(id,"studentId","clubId","roundId",status,"submittedAt") VALUES('a1','ada','c1','r1','SUBMITTED',now())`)
    const hash = 'a'.repeat(64)
    let n = 0
    const add = (over = {}) => {
      const v = { round: 'r1', kind: 'INTERVIEW', member: 'NULL', name: 'Sam', key: 'name:sam', score: 8, original: 8, scale: 10, notes: 'NULL', ...over }
      return db.exec(`INSERT INTO "ImportedScore"(id,"clubId","applicationId","roundId",kind,"reviewerMemberId","reviewerName","reviewerKey",score,"originalScore",scale,notes,"fileHash","importedById")
        VALUES('s${++n}','c1','a1','${v.round}','${v.kind}',${v.member},'${v.name}','${v.key}',${v.score},${v.original},${v.scale},${v.notes},'${hash}','lead')`)
    }
    await add({ notes: `'Strong'` })
    await assert.rejects(add(), /reviewerKey_key|duplicate|unique/i, 'one score per reviewer per applicant per round')
    await add({ member: `'m1'`, name: 'Rev', key: 'member:m1', score: 8, original: 4, scale: 5 })
    await assert.rejects(add({ key: 'name:x', score: 11, original: 11 }), /score_range/)
    await assert.rejects(add({ key: 'name:y', score: 0.5, original: 0.5 }), /score_range/)
    await assert.rejects(add({ key: 'name:z', score: 9, original: 4, scale: 5 }), /converted/, 'the score is the original on its scale')
    await assert.rejects(add({ key: 'name:w', score: 8, original: 5.6, scale: 7 }), /ImportedScore_scale/)
    await assert.rejects(add({ key: 'Name:Upper' }), /ImportedScore_reviewer/, 'keys are lower-cased')
    await assert.rejects(add({ round: 'r2', kind: 'REVIEW', key: 'name:v', notes: `'No notes on reviews'` }), /ImportedScore_notes/)
    await add({ round: 'r2', kind: 'REVIEW', key: 'name:v' })
    await assert.rejects(add({ key: 'name:u', kind: 'OTHER' }), /ImportedScore_kind/)
    await assert.rejects(db.exec(`DELETE FROM "PipelineRound" WHERE id='r2'`), /foreign key/, 'a round holding scores is archived, never deleted with them')
    // A removed reviewer member or deleted importer leaves the score; the written name stays.
    await db.exec(`DELETE FROM "ClubMember" WHERE id='m1'`)
    assert.deepEqual((await db.query(`SELECT "reviewerMemberId","reviewerName" FROM "ImportedScore" WHERE "reviewerKey"='member:m1'`)).rows, [{ reviewerMemberId: null, reviewerName: 'Rev' }])
    await db.exec(`DELETE FROM "User" WHERE id='lead'`)
    assert.equal((await db.query(`SELECT count(*)::int n FROM "ImportedScore" WHERE "importedById" IS NULL`)).rows[0].n, 3)
    // The application takes its imported scores with it; members' own reviews are a separate table, untouched.
    await db.exec(`DELETE FROM "Application" WHERE id='a1'`)
    assert.equal((await db.query(`SELECT count(*)::int n FROM "ImportedScore"`)).rows[0].n, 0)
    // A club's deletion takes its scores and rounds together (the round RESTRICT doesn't block it).
    await db.exec(`INSERT INTO "Application"(id,"studentId","clubId","roundId",status,"submittedAt") VALUES('a2','ada','c1','r1','SUBMITTED',now())`)
    await db.exec(`INSERT INTO "ImportedScore"(id,"clubId","applicationId","roundId",kind,"reviewerName","reviewerKey",score,"originalScore",scale,"fileHash") VALUES('sx','c1','a2','r1','INTERVIEW','Sam','name:sam',8,8,10,'${hash}')`)
    await db.exec(`DELETE FROM "Club" WHERE id='c1'`)
    assert.equal((await db.query(`SELECT count(*)::int n FROM "ImportedScore"`)).rows[0].n, 0)
    assert.equal((await db.query(`SELECT relrowsecurity FROM pg_class WHERE relname='ImportedScore'`)).rows[0].relrowsecurity, true)
    for (const role of ['anon', 'authenticated']) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      assert.equal((await db.query(`SELECT has_table_privilege($1,'"ImportedScore"',$2) ok`, [role, p])).rows[0].ok, false, `${role} ${p}`)
    for (const p of ['SELECT', 'INSERT', 'DELETE'])
      assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"ImportedScore"',$1) ok`, [p])).rows[0].ok, true, `runtime ${p}`)
    assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"ImportedScore"','UPDATE') ok`)).rows[0].ok, false, 'scores are added or removed, never changed')
    assert.deepEqual((await db.query(`SELECT policyname FROM pg_policies WHERE tablename='ImportedScore' ORDER BY policyname`)).rows.map(r => r.policyname),
      ['imported_score_runtime_delete', 'imported_score_runtime_insert', 'imported_score_runtime_read'])
  } finally { await db.close() }
})
