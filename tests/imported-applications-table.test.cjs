// ImportedApplication (prisma/migrations/20261221120000_imported_applications): one waiting import per
// email per club, scores need a scorer, emails queue only on open rows, a claim names the student and
// application, account deletion's erase leaves only the club's score, and access is server-only.
// Replays every migration in an in-process PostgreSQL, so it also checks the new migration applies on top.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { PGlite } = require('@electric-sql/pglite')
const root = path.join(__dirname, '..')

test('imported applications table: states, scores, email queue, erase, server-only access', { timeout: 300000 }, async () => {
  const db = new PGlite()
  try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE outclass_production_app;')
    await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;')
    const dir = path.join(root, 'prisma/migrations')
    for (const n of fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'migration.sql'))).sort()) await db.exec(fs.readFileSync(path.join(dir, n, 'migration.sql'), 'utf8'))
    await db.exec(`INSERT INTO "User"(id,email) VALUES('u1','lead@virginia.edu'),('u2','ada1@virginia.edu');
      INSERT INTO "Club"(id,name,slug,tagline,description,color,category) VALUES('c1','One','c1','','','#fff','Other'),('c2','Two','c2','','','#fff','Other');
      INSERT INTO "PipelineRound"(id,"clubId",name,"order") VALUES('r1','c1','Application',0),('r2','c2','Application',0)`)
    const hash = 'a'.repeat(64)
    const add = (id, club = 'c1', email = 'ada1@virginia.edu', extra = '') => db.exec(`INSERT INTO "ImportedApplication"(id,"clubId","roundId",email,"fileHash","importedById"${extra ? ',' + extra.split('=')[0] : ''})
      VALUES('${id}','${club}','${club === 'c1' ? 'r1' : 'r2'}','${email}','${hash}','u1'${extra ? ',' + extra.split('=').slice(1).join('=') : ''})`)
    await add('i1')
    await assert.rejects(add('i2'), /one_pending_per_email|duplicate|unique/i, 'one waiting import per email per club')
    await add('i3', 'c2')
    await assert.rejects(add('i4', 'c1', 'Bob@virginia.edu'), /email_shape/, 'emails are stored lower-cased')
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET score=7 WHERE id='i1'`), /_scored/, 'a score names its scorer')
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET score=11,"scoredById"='u1',"scoredAt"=now() WHERE id='i1'`), /score_range/)
    await db.exec(`UPDATE "ImportedApplication" SET score=7,note='Strong',"scoredById"='u1',"scoredAt"=now() WHERE id='i1'`)
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET "emailStatus"='QUEUED' WHERE id='i1'`), /email_state/, 'a queued email has a due time and requester')
    await db.exec(`UPDATE "ImportedApplication" SET "emailStatus"='QUEUED',"emailNextAttemptAt"=now(),"emailRequestedById"='u1' WHERE id='i1'`)
    await db.exec(`INSERT INTO "Application"(id,"studentId","clubId","roundId",status,"submittedAt") VALUES('a1','u2','c1','r1','SUBMITTED',now())`)
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET status='CLAIMED',"claimedUserId"='u2',"claimedAt"=now(),"applicationId"='a1' WHERE id='i1'`), /queue_open_only/, 'claiming clears the queue')
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET status='CLAIMED',"emailStatus"='NONE',"emailNextAttemptAt"=NULL,"emailRequestedById"=NULL WHERE id='i1'`), /ImportedApplication_state/, 'a claim names the student')
    await db.exec(`UPDATE "ImportedApplication" SET status='CLAIMED',"claimedUserId"='u2',"claimedAt"=now(),"applicationId"='a1',"emailStatus"='NONE',"emailNextAttemptAt"=NULL,"emailRequestedById"=NULL WHERE id='i1'`)
    await add('i5')
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET status='CLAIMED',"claimedUserId"='u2',"claimedAt"=now(),"applicationId"='a1' WHERE id='i5'`), /claimed_applicationId|duplicate|unique/i, 'one claim per application')
    await db.exec(`UPDATE "ImportedApplication" SET status='ALREADY_APPLIED',"claimedUserId"='u2',"claimedAt"=now(),"applicationId"='a1' WHERE id='i5'`)
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET status='WITHDRAWN' WHERE id='i3'`), /ImportedApplication_state/, 'a withdrawal names who closed it')
    await db.exec(`UPDATE "ImportedApplication" SET status='WITHDRAWN',"closedById"='u1',"closedAt"=now() WHERE id='i3'`)
    // The same rows and values utils/account-deletion.ts writes: everything tied to the person or their email loses their data.
    const del = fs.readFileSync(path.join(root, 'utils/account-deletion.ts'), 'utf8')
    assert.match(del, /status: "ERASED", email: `erased\+\$\{row\.id\}@outclass\.invalid`, name: "", answers: \[\], extraAnswers: \[\], claimedUserId: null, applicationId: null/)
    const sql = `UPDATE "ImportedApplication" i SET status='ERASED', email='erased+'||i.id||'@outclass.invalid', name='', answers='[]', "extraAnswers"='[]', "claimedUserId"=NULL, "applicationId"=NULL,
      "emailNextAttemptAt"=NULL, revision=i.revision+1, "emailStatus"=CASE WHEN i."emailStatus"='QUEUED' THEN 'NONE' ELSE i."emailStatus" END,
      "emailRequestedById"=CASE WHEN i."emailStatus"='QUEUED' THEN NULL ELSE i."emailRequestedById" END
      FROM "User" u WHERE u.id='u2' AND (i."claimedUserId"=u.id OR i.email=lower(u.email)) AND i.status<>'ERASED'`
    await db.exec(sql)
    const rows = (await db.query(`SELECT id,status,email,name,answers,score,note,"claimedUserId","applicationId" FROM "ImportedApplication" ORDER BY id`)).rows
    assert.deepEqual(rows.map(r => [r.id, r.status]), [['i1', 'ERASED'], ['i3', 'ERASED'], ['i5', 'ERASED']], 'claimed, already-applied and withdrawn imports with their email, in any club')
    await add('i6', 'c1', 'lead@virginia.edu')
    await db.exec(sql)
    assert.equal((await db.query(`SELECT status FROM "ImportedApplication" WHERE id='i6'`)).rows[0].status, 'PENDING', 'other people’s imports are untouched')
    assert.deepEqual([rows[0].email, rows[0].claimedUserId, rows[0].applicationId, rows[0].score, rows[0].note], ['erased+i1@outclass.invalid', null, null, 7, 'Strong'], 'only the club’s score and note remain')
    await assert.rejects(db.exec(`UPDATE "ImportedApplication" SET name='Ada' WHERE id='i1'`), /ImportedApplication_state/, 'an erased row stays erased')
    await assert.rejects(db.exec(`DELETE FROM "User" WHERE id='u1'`), /foreign key/, 'an importer’s account isn’t deleted out from under the record')
    await db.exec(`DELETE FROM "Application" WHERE id='a1'`)
    await db.exec(`DELETE FROM "Club" WHERE id='c2'`)
    assert.deepEqual((await db.query(`SELECT id FROM "ImportedApplication" ORDER BY id`)).rows.map(r => r.id), ['i1', 'i5', 'i6'], 'imports go with their club')
    assert.equal((await db.query(`SELECT relrowsecurity FROM pg_class WHERE relname='ImportedApplication'`)).rows[0].relrowsecurity, true)
    for (const role of ['anon', 'authenticated']) for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      assert.equal((await db.query(`SELECT has_table_privilege($1,'"ImportedApplication"',$2) ok`, [role, p])).rows[0].ok, false, `${role} ${p}`)
    for (const p of ['SELECT', 'INSERT', 'UPDATE'])
      assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"ImportedApplication"',$1) ok`, [p])).rows[0].ok, true, `runtime ${p}`)
    assert.equal((await db.query(`SELECT has_table_privilege('outclass_production_app','"ImportedApplication"','DELETE') ok`)).rows[0].ok, false, 'rows are kept, never deleted')
  } finally { await db.close() }
})
