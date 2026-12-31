// Reviewer scores and interview results from a sheet against real PostgreSQL and Prisma: preview, approve once, the
// average, double-count protection, blind rounds, removal, and every refusal. Runs in the disposable `transactions`
// CI job (scripts/test-decision-transactions-local.cjs). This never inherits DATABASE_URL or connects to staging/production.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const databaseUrl = process.env.OUTCLASS_RECRUITMENT_TEST_DATABASE_URL;

function loader(prisma, userId) {
  const cache = {};
  const mocks = {
    '@/utils/prisma': { prisma },
    '@/utils/auth': {
      requireAuth: async () => ({ user: { id: userId } }),
      requireClubPermission: async (clubId, permissions) => {
        const membership = await prisma.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } });
        if (!membership || membership.status !== 'ACTIVE' || !permissions.every(p => membership.isOwner || membership.permissions.includes(p))) throw Error('Denied');
        return { user: { id: userId }, membership };
      },
    },
    '@/utils/support-audit': { auditSupportAction: async () => {}, supportContext: async () => null, supportRequested: async () => false, supportTransactionScope: new AsyncLocalStorage() },
    'next/cache': { revalidatePath() {}, revalidateTag() {} },
    'server-only': {},
  };
  function load(file) {
    file = path.resolve(file); if (cache[file]) return cache[file].exports;
    const mod = { exports: {} }; cache[file] = mod;
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    new Function('require', 'module', 'exports', code)(n => n in mocks ? mocks[n] : n.startsWith('@/') ? load(n.slice(2) + (fs.existsSync(n.slice(2) + '.ts') ? '.ts' : '.tsx')) : require(n), mod, mod.exports);
    return mod.exports;
  }
  // Interview reads return their denial as-is (not the uniform "no longer have access"), so a failure says which check refused.
  const access = load('utils/interview-access.ts');
  mocks['@/utils/interview-access'] = { ...access, interviewActionResult: async work => ({ ok: true, data: await work() }) };
  return load;
}

test('native score sheet: preview, approve once, counts in the average, never double counts; blind, permission and switch gated', { skip: !databaseUrl, timeout: 180000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async first => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@virginia.edu`, timezone: 'America/New_York',
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [lead, plain, rev, mia, ben, cal] = await Promise.all(['Lead', 'Plain', 'Rev', 'Mia', 'Ben', 'Cal'].map(person));
    const club = await prisma.club.create({ data: { name: `Scores ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    // Lead: the president-granted permission and interview leadership. Plain: the permission without an interview office.
    const leadM = await prisma.clubMember.create({ data: { clubId: club.id, userId: lead.id, accessRole: 'MEMBER', permissions: ['scores.import', 'applicants.identify', 'applications.review'], interviewOffices: ['VICE_PRESIDENT'] } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: plain.id, accessRole: 'MEMBER', permissions: ['scores.import', 'applicants.identify'] } });
    const revM = await prisma.clubMember.create({ data: { clubId: club.id, userId: rev.id, accessRole: 'MEMBER', permissions: ['applications.review', 'applicants.identify'] } });
    const review = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Written review', order: 0, type: 'APPLICATION_REVIEW' } });
    const interview = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'First interview', order: 1, type: 'INTERVIEW' } });
    const blind = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Blind review', order: 2, type: 'APPLICATION_REVIEW', anonymousReview: true } });
    const apply = (student, roundId) => prisma.application.create({ data: { clubId: club.id, studentId: student.id, roundId, status: 'IN_REVIEW', submittedAt: new Date() } });
    const [miaApp, benApp, calApp] = [await apply(mia, interview.id), await apply(ben, interview.id), await apply(cal, review.id)];
    // Rev already reviewed Ben in OutClass in the interview round: a sheet row from Rev for Ben must not count twice.
    await prisma.evaluation.create({ data: { applicationId: benApp.id, interviewerId: revM.id, roundId: interview.id, round: interview.name, score: 6, submittedAt: new Date() } });

    const leadActions = loader(prisma, lead.id)('actions/score-import.ts');
    const call = async (fn, args) => { const r = await fn(args); return r.ok ? r.data : Promise.reject(Object.assign(Error(r.error), r)); };
    const csv = ['Email,Reviewer,Reviewer email,Score,Final thoughts', `mia-${tag}@virginia.edu,Rev,rev-${tag}@virginia.edu,4,Strong`, `mia-${tag}@virginia.edu,Alex Alumni,,3,Good`,
      `ben-${tag}@virginia.edu,Rev,rev-${tag}@virginia.edu,5,Again`, `cal-${tag}@virginia.edu,Rev,rev-${tag}@virginia.edu,4,`, `nobody-${tag}@virginia.edu,Rev,,4,`].join('\n');
    const args = (extra = {}) => ({ clubId: club.id, roundId: interview.id, scale: 5, filename: 'scores.csv', csv, ...extra });

    // 1. Preview, out of 5: reads only, converts, explains every row.
    const preview = await call(leadActions.previewScoreSheet, args());
    assert.deepEqual(preview.rows.map(r => r.status), ['READY', 'READY', 'ALREADY_REVIEWED', 'NOT_IN_ROUND', 'NOT_FOUND']);
    assert.deepEqual(preview.rows.slice(0, 2).map(r => [r.original, r.score, r.reviewerMatched, r.hasNotes]), [[4, 8, true, true], [3, 6, false, true]]);
    assert.equal(preview.kind, 'INTERVIEW');
    const sent = JSON.stringify(preview);
    for (const id of [miaApp.id, benApp.id, revM.id, 'Strong']) assert.ok(!sent.includes(id), 'no IDs or note text reach the browser');
    assert.equal(await prisma.importedScore.count({ where: { clubId: club.id } }), 0, 'preview writes nothing');

    // 2. Without interview leadership, or with the switch off, nothing is read or written.
    await assert.rejects(call(loader(prisma, plain.id)('actions/score-import.ts').previewScoreSheet, args()), /interview leadership/);
    await prisma.club.update({ where: { id: club.id }, data: { features: { csvExport: false } } });
    await assert.rejects(call(leadActions.previewScoreSheet, args()), /aren't turned on/);
    await prisma.club.update({ where: { id: club.id }, data: { features: { csvExport: true } } });

    // 3. Approve adds exactly the ready rows, converted, with notes; never an Evaluation; a stale plan is refused.
    await assert.rejects(call(leadActions.confirmScoreSheet, args({ planKey: 'f'.repeat(64) })), /changed since the preview/);
    assert.deepEqual(await call(leadActions.confirmScoreSheet, args({ planKey: preview.planKey })), { added: 2 });
    const rows = await prisma.importedScore.findMany({ where: { clubId: club.id }, orderBy: { score: 'desc' } });
    assert.deepEqual(rows.map(r => [r.applicationId, r.reviewerMemberId, r.reviewerName, r.reviewerKey, r.score, r.originalScore, r.scale, r.kind, r.finalThoughts]),
      [[miaApp.id, revM.id, 'Rev', `member:${revM.id}`, 8, 4, 5, 'INTERVIEW', 'Strong'], [miaApp.id, null, 'Alex Alumni', 'name:alex alumni', 6, 3, 5, 'INTERVIEW', 'Good']]);
    assert.equal(await prisma.evaluation.count({ where: { applicationId: miaApp.id } }), 0, 'never a member’s own review');
    await assert.rejects(call(leadActions.confirmScoreSheet, args({ planKey: preview.planKey })), /changed since the preview|No row/, 'the same sheet again adds nothing');
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'recruitment.scores.sheet-import' } }), 1);

    // 4. The applicant's round score counts them and says so: (8 + 6) / 2, two imported.
    const kits = loader(prisma, lead.id)('actions/interview-kits.ts');
    const unwrap = async p => { const r = await p; return r && typeof r === 'object' && 'ok' in r ? (r.ok ? r.data : Promise.reject(Error(r.error))) : r; };
    const score = await unwrap(kits.getInterviewRoundScore({ clubId: club.id, applicationId: miaApp.id, roundId: interview.id }));
    assert.equal(score.average, 7); assert.equal(score.submitted, 2); assert.equal(score.imported, 2);
    assert.deepEqual(score.importedEntries.map(e => [e.reviewer, e.matched, e.score, e.originalScore, e.scale, e.finalThoughts]).sort((x, y) => y[2] - x[2]), [['Rev Test', true, 8, 4, 5, 'Strong'], ['Alex Alumni', false, 6, 3, 5, 'Good']]);
    assert.equal(score.canRemoveImported, true);

    // 5. Blind rounds match by OutClass ID only; a written-review round drops notes.
    const blindCsv = ['OutClass ID,Email,Reviewer,Score,Final thoughts', `${calApp.id},,Dana Alum,8,Ignored`, `,cal-${tag}@virginia.edu,Dana Alum,8,`].join('\n');
    await prisma.application.update({ where: { id: calApp.id }, data: { roundId: blind.id } });
    const blindPreview = await call(leadActions.previewScoreSheet, { clubId: club.id, roundId: blind.id, scale: 10, filename: 'blind.csv', csv: blindCsv });
    assert.deepEqual(blindPreview.rows.map(r => r.status), ['READY', 'NOT_FOUND']);
    assert.deepEqual([blindPreview.blind, blindPreview.kind, blindPreview.rows[0].hasNotes], [true, 'REVIEW', false]);

    // 6. Removal: only by the same people, only this club's rows; it changes the average.
    const alex = rows.find(r => r.reviewerKey === 'name:alex alumni');
    await assert.rejects(call(loader(prisma, plain.id)('actions/score-import.ts').removeImportedScore, { clubId: club.id, importedScoreId: alex.id }));
    assert.deepEqual(await call(leadActions.removeImportedScore, { clubId: club.id, importedScoreId: alex.id }), { removed: true });
    assert.deepEqual(await call(leadActions.removeImportedScore, { clubId: club.id, importedScoreId: alex.id }), { removed: false });
    const after = await unwrap(kits.getInterviewRoundScore({ clubId: club.id, applicationId: miaApp.id, roundId: interview.id }));
    assert.deepEqual([after.average, after.imported], [8, 1]);
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'recruitment.scores.import-remove' } }), 1);

    // 7. A participating panelist who isn't interview leadership sees the average, never each imported score or its notes.
    await prisma.importedScore.create({ data: { clubId: club.id, applicationId: miaApp.id, roundId: interview.id, kind: 'INTERVIEW', reviewerName: 'Alex Alumni', reviewerKey: 'name:alex alumni',
      score: 10, originalScore: 10, scale: 10, finalThoughts: 'Strong', fileHash: 'b'.repeat(64), importedById: lead.id } });
    await prisma.evaluation.create({ data: { applicationId: miaApp.id, interviewerId: revM.id, roundId: interview.id, round: interview.name, score: 6, submittedAt: new Date() } });
    const revSeat = await prisma.interviewPanelAssignment.create({ data: { applicationId: miaApp.id, roundId: interview.id, memberId: revM.id, grantedBy: lead.id } });
    const asRev = await unwrap(loader(prisma, rev.id)('actions/interview-kits.ts').getInterviewRoundScore({ clubId: club.id, applicationId: miaApp.id, roundId: interview.id }));
    // Rev's own review now counts instead of the score imported for them; the score kept as written still does: (6 + 10) / 2.
    assert.deepEqual([asRev.average, asRev.submitted, asRev.imported], [8, 2, 1]);
    assert.ok(!('importedEntries' in asRev) && !JSON.stringify(asRev).includes('Strong'), 'no individual imported scores or notes');
    await prisma.interviewPanelAssignment.delete({ where: { id: revSeat.id } });
    // The review screen lists both for interview leadership, the replaced one marked as not counted.
    const listed = await unwrap(kits.getImportedScores({ clubId: club.id, applicationId: miaApp.id, roundId: interview.id }));
    assert.deepEqual(listed.entries.map(e => [e.reviewer, e.superseded, e.roundName]).sort(), [['Alex Alumni', false, 'First interview'], ['Rev Test', true, 'First interview']]);

    // 8. As for members' own reviews: never the uploader's own application, nor one they're recused from.
    const leadApp = await apply(lead, interview.id);
    await prisma.applicantRecusal.create({ data: { clubId: club.id, applicationId: benApp.id, memberId: leadM.id, createdById: lead.id } });
    const guarded = await call(leadActions.previewScoreSheet, args({ csv: ['Email,Reviewer,Score', `lead-${tag}@virginia.edu,Alex,4`, `ben-${tag}@virginia.edu,Alex,4`].join('\n') }));
    assert.deepEqual(guarded.rows.map(r => r.status), ['NOT_FOUND', 'NOT_FOUND']);
    const ownRow = await prisma.importedScore.create({ data: { clubId: club.id, applicationId: leadApp.id, roundId: interview.id, kind: 'INTERVIEW', reviewerName: 'Sam', reviewerKey: 'name:sam',
      score: 8, originalScore: 8, scale: 10, fileHash: 'a'.repeat(64), importedById: plain.id } });
    assert.deepEqual(await call(leadActions.removeImportedScore, { clubId: club.id, importedScoreId: ownRow.id }), { removed: false }, 'can’t take a score off their own application');
    await prisma.importedScore.delete({ where: { id: ownRow.id } });

    // 8b. Someone who applied last season too: an email means this season's application, whichever was written last.
    const lastSeason = await prisma.recruitmentCycle.create({ data: { clubId: club.id, name: 'Last season', archivedAt: new Date() } });
    const thisSeason = await prisma.recruitmentCycle.create({ data: { clubId: club.id, name: 'This season' } });
    const [ora, pat] = await Promise.all(['Ora', 'Pat'].map(person));
    const oraNow = await prisma.application.create({ data: { clubId: club.id, studentId: ora.id, roundId: interview.id, status: 'IN_REVIEW', submittedAt: new Date(), recruitmentCycleId: thisSeason.id } });
    const old = student => prisma.application.create({ data: { clubId: club.id, studentId: student.id, roundId: interview.id, status: 'REJECTED', submittedAt: new Date('2025-09-01'), recruitmentCycleId: lastSeason.id } });
    const [oraOld, patOld] = [await old(ora), await old(pat)];
    const seasonCsv = ['OutClass ID,Email,Name,Reviewer,Score', `,ora-${tag}@virginia.edu,Ora Test,Alex,4`, `,pat-${tag}@virginia.edu,Pat Test,Alex,4`, `${patOld.id},,Pat Test,Sam,4`, `,ora-${tag}@virginia.edu,Cara Diaz,Kim,3`, `,ora-${tag}@virginia.edu,Ora Test,Rev Test,2`].join('\n');
    const seasons = await call(leadActions.previewScoreSheet, args({ csv: seasonCsv }));
    assert.deepEqual(seasons.rows.map(r => [r.status, r.checkName, r.checkReviewer]), [['READY', false, false], ['EARLIER_SEASON', false, false], ['READY', false, false], ['READY', true, false], ['ASK_REVIEWER', false, true]]);
    assert.ok(![oraNow.id, oraOld.id, revM.id].some(id => JSON.stringify(seasons).includes(id)));
    assert.equal(seasons.fromThisSheet, 0);
    // "Rev Test" is a member's name. The leader is asked, and says it is someone else with the same name.
    assert.deepEqual(seasons.askReviewers.map(q => [q.name, q.rows, q.options.map(o => o.label), q.answer]), [['Rev Test', [6], ['Rev Test'], undefined]]);
    const someoneElse = { csv: seasonCsv, reviewers: [{ name: 'Rev Test', member: null }] };
    const settled = await call(leadActions.previewScoreSheet, args(someoneElse));
    assert.deepEqual([settled.rows[4].status, settled.rows[4].reviewerMatched, settled.askReviewers[0].answer], ['READY', false, null]);
    await assert.rejects(call(leadActions.confirmScoreSheet, args({ csv: seasonCsv, planKey: settled.planKey })), /changed since the preview/, 'approve needs the same answers');
    assert.deepEqual(await call(leadActions.confirmScoreSheet, args({ ...someoneElse, planKey: settled.planKey })), { added: 4 });
    assert.deepEqual([await prisma.importedScore.count({ where: { applicationId: oraNow.id } }), await prisma.importedScore.count({ where: { applicationId: oraOld.id } })], [3, 0]);

    // 8b2. A sheet with first names only, then the member reviews in OutClass: only their own review counts.
    const nia = await person('Nia'), niaApp = await prisma.application.create({ data: { clubId: club.id, studentId: nia.id, roundId: interview.id, status: 'IN_REVIEW', submittedAt: new Date() } });
    const namesCsv = ['Email,Reviewer,Score', `nia-${tag}@virginia.edu,Rev,4`, `nia-${tag}@virginia.edu,Alex Alumni,3`].join('\n');
    const names = await call(leadActions.previewScoreSheet, args({ csv: namesCsv }));
    assert.deepEqual([names.rows.map(r => r.status), names.summary.ready], [['ASK_REVIEWER', 'READY'], 1]);
    const [question] = names.askReviewers; assert.ok(!JSON.stringify(names).includes(revM.id));
    assert.deepEqual((await call(leadActions.previewScoreSheet, args({ csv: namesCsv, reviewers: [{ name: 'Rev', member: 'f'.repeat(32) }] }))).rows[0].status, 'ASK_REVIEWER', 'only a member the name could be is accepted');
    const said = { csv: namesCsv, reviewers: [{ name: 'Rev', member: question.options[0].member }] }, his = await call(leadActions.previewScoreSheet, args(said));
    assert.deepEqual([his.rows[0].status, his.rows[0].reviewerMatched, his.rows[0].message], ['READY', true, 'Counts as Rev Test’s score.']);
    assert.deepEqual(await call(leadActions.confirmScoreSheet, args({ ...said, planKey: his.planKey })), { added: 2 });
    const niaScore = async () => { const s = await unwrap(kits.getInterviewRoundScore({ clubId: club.id, applicationId: niaApp.id, roundId: interview.id })); return [s.average, s.submitted, s.imported]; };
    assert.deepEqual(await niaScore(), [7, 2, 2]);
    await prisma.evaluation.create({ data: { applicationId: niaApp.id, interviewerId: revM.id, roundId: interview.id, round: interview.name, score: 2, submittedAt: new Date() } });
    assert.deepEqual(await niaScore(), [4, 2, 1], 'his own 2 and the outside 6, not the imported 8 as well');
    assert.deepEqual(await call(leadActions.undoScoreSheet, { clubId: club.id, roundId: interview.id, csv: namesCsv }), { removed: 2 });

    // 8b3. A 10-point sheet read as out of 5: nothing is added, on the server too, until the leader says the scale is right.
    const wrongScale = { csv: ['Email,Reviewer,Score', `nia-${tag}@virginia.edu,Dana Alum,4`, `mia-${tag}@virginia.edu,Dana Alum,8`].join('\n') };
    const heldBack = await call(leadActions.previewScoreSheet, args(wrongScale));
    assert.deepEqual([heldBack.rows.map(r => r.status), heldBack.summary.ready, heldBack.aboveScale], [['CHECK_SCALE', 'BAD_SCORE'], 0, [3]]);
    await assert.rejects(call(leadActions.confirmScoreSheet, args({ ...wrongScale, planKey: heldBack.planKey })), /No row on the sheet is ready/);
    const checked = await call(leadActions.previewScoreSheet, args({ ...wrongScale, scaleChecked: true }));
    assert.deepEqual(checked.rows.map(r => [r.status, r.score]), [['READY', 8], ['BAD_SCORE', null]]);
    await assert.rejects(call(leadActions.confirmScoreSheet, args({ ...wrongScale, planKey: checked.planKey })), /changed since the preview/, 'approve needs the same answer');
    assert.deepEqual((await call(leadActions.previewScoreSheet, args({ ...wrongScale, scale: 10 }))).rows.map(r => [r.status, r.score]), [['READY', 4], ['READY', 8]]);

    // 8b4. A corrected sheet: the difference is shown, nothing changes until the leader chooses it, and then the new score
    // takes the old one's place with its note kept. Two leaders at once, or a change since the preview: only one wins.
    const oldSheet = { scale: 10, csv: ['Email,Reviewer,Reviewer email,Score,Final thoughts', `mia-${tag}@virginia.edu,Dana Alum,,7,Solid`, `nia-${tag}@virginia.edu,Rev,rev-${tag}@virginia.edu,5,`].join('\n') };
    const miaScores = async () => (await prisma.importedScore.findMany({ where: { applicationId: miaApp.id, reviewerKey: 'name:dana alum' } })).map(r => [r.score, r.finalThoughts, r.reviewerName]);
    const firstTime = await call(leadActions.previewScoreSheet, args(oldSheet));
    assert.deepEqual(firstTime.rows.map(r => r.status), ['READY', 'ALREADY_REVIEWED']);
    assert.deepEqual(await call(leadActions.confirmScoreSheet, args({ ...oldSheet, planKey: firstTime.planKey })), { added: 1 });
    const fixed = { scale: 10, csv: ['Email,Reviewer,Score,Final thoughts', `mia-${tag}@virginia.edu,Dana Alum,9,`, `mia-${tag}@virginia.edu,Eli Alum,6,`].join('\n') };
    const noticed = await call(leadActions.previewScoreSheet, args(fixed));
    assert.deepEqual(noticed.rows.map(r => [r.status, r.earlierScore, r.score]), [['CHANGED', 7, 9], ['READY', null, 6]]);
    const chosen = await call(leadActions.previewScoreSheet, args({ ...fixed, replaceChanged: true }));
    assert.deepEqual(chosen.rows.map(r => r.status), ['REPLACE', 'READY']);
    const danaRow = await prisma.importedScore.findFirstOrThrow({ where: { applicationId: miaApp.id, reviewerKey: 'name:dana alum' } });
    assert.ok(!JSON.stringify(chosen).includes(danaRow.id), 'the earlier score’s ID stays on the server');
    await assert.rejects(call(leadActions.confirmScoreSheet, args({ ...fixed, planKey: chosen.planKey })), /changed since the preview/, 'approve needs the same choice');
    await assert.rejects(call(loader(prisma, plain.id)('actions/score-import.ts').confirmScoreSheet, args({ ...fixed, replaceChanged: true, planKey: chosen.planKey })), /interview leadership/);
    assert.deepEqual(await miaScores(), [[7, 'Solid', 'Dana Alum']], 'nothing changed yet');
    const both = await Promise.allSettled([1, 2].map(() => call(leadActions.confirmScoreSheet, args({ ...fixed, replaceChanged: true, planKey: chosen.planKey }))));
    assert.deepEqual(both.filter(r => r.status === 'fulfilled').map(r => r.value), [{ added: 1, replaced: 1 }]);
    assert.match(both.find(r => r.status === 'rejected').reason.message, /changed since the preview/);
    assert.deepEqual(await miaScores(), [[9, 'Solid', 'Dana Alum']]);
    const logged = await prisma.auditLog.findMany({ where: { clubId: club.id, action: 'recruitment.scores.import-replace' } });
    assert.deepEqual(logged.map(l => [l.targetId, l.actorId, l.details.importedScoreId, l.details.from, l.details.to]), [[miaApp.id, lead.id, danaRow.id, 7, 9]]);
    assert.ok(!JSON.stringify(logged).includes('Solid'), 'no note text in the log');
    // Undo takes off what this file put there; the earlier sheet brings the earlier score back.
    assert.deepEqual(await call(leadActions.undoScoreSheet, { clubId: club.id, roundId: interview.id, csv: fixed.csv }), { removed: 2 });
    const again = await call(leadActions.previewScoreSheet, args(oldSheet));
    assert.equal(again.rows[0].status, 'READY');
    assert.deepEqual(await call(leadActions.confirmScoreSheet, args({ ...oldSheet, planKey: again.planKey })), { added: 1 });
    assert.deepEqual(await call(leadActions.undoScoreSheet, { clubId: club.id, roundId: interview.id, csv: oldSheet.csv }), { removed: 1 });

    // 8b5. A form the reviewers filled in: its own Email Address says who scored, never who applied.
    const uma = await person('Uma'), umaApp = await prisma.application.create({ data: { clubId: club.id, studentId: uma.id, roundId: interview.id, status: 'IN_REVIEW', submittedAt: new Date() } });
    const form = { scale: 10, csv: ['Timestamp,Email Address,Applicant computing ID,Overall rating', `x,rev-${tag}@virginia.edu,uma${tag},8`, `x,lead-${tag}@virginia.edu,uma${tag},6`].join('\n') };
    const filled = await call(leadActions.previewScoreSheet, args(form));
    assert.deepEqual([filled.email, filled.rows.map(r => [r.status, r.reviewerMatched])], [{ heading: 'Email Address', use: 'reviewer' }, [['READY', true], ['READY', true]]]);
    assert.deepEqual(await call(leadActions.confirmScoreSheet, args({ ...form, planKey: filled.planKey })), { added: 2 });
    assert.deepEqual((await prisma.importedScore.findMany({ where: { applicationId: umaApp.id }, orderBy: { score: 'desc' } })).map(r => [r.reviewerMemberId, r.score]), [[revM.id, 8], [leadM.id, 6]]);
    assert.deepEqual(await call(leadActions.undoScoreSheet, { clubId: club.id, roundId: interview.id, csv: form.csv }), { removed: 2 });
    const onlyNames = await call(leadActions.previewScoreSheet, args({ scale: 10, csv: ['Email Address,Applicant,Your name,Score', `rev-${tag}@virginia.edu,Uma Test,Rev,8`].join('\n') }));
    assert.deepEqual([onlyNames.email, onlyNames.rows[0].status], [{ heading: 'Email Address', use: 'only' }, 'NOT_FOUND']);

    // Stepped away from someone's current application: an older one of theirs never takes the score instead.
    const benOld = await prisma.application.create({ data: { clubId: club.id, studentId: ben.id, roundId: interview.id, status: 'REJECTED', submittedAt: new Date('2025-09-01') } });
    const away = await call(leadActions.previewScoreSheet, args({ csv: ['OutClass ID,Email,Reviewer,Score', `,ben-${tag}@virginia.edu,Alex,4`, `${benApp.id},,Alex,4`].join('\n') }));
    assert.deepEqual(away.rows.map(r => r.status), ['NOT_FOUND', 'NOT_FOUND']); assert.equal(await prisma.importedScore.count({ where: { applicationId: benOld.id } }), 0);

    // 8c. The whole upload can be undone by the same people, and only what that file added to that round.
    const others = await prisma.importedScore.count({ where: { clubId: club.id } }) - 4;
    assert.equal((await call(leadActions.previewScoreSheet, args({ csv: seasonCsv }))).fromThisSheet, 4);
    const undo = { clubId: club.id, roundId: interview.id, csv: seasonCsv };
    await assert.rejects(call(loader(prisma, plain.id)('actions/score-import.ts').undoScoreSheet, undo), /interview leadership/);
    assert.deepEqual(await call(leadActions.undoScoreSheet, { ...undo, roundId: review.id }), { removed: 0 }, 'another round’s scores stay');
    assert.deepEqual(await call(leadActions.undoScoreSheet, undo), { removed: 4 });
    assert.deepEqual(await call(leadActions.undoScoreSheet, undo), { removed: 0 });
    assert.equal(await prisma.importedScore.count({ where: { clubId: club.id } }), others);
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'recruitment.scores.sheet-undo' } }), 5);

    // 9. A round holding imported scores can't be deleted, and the application takes its scores with it.
    await assert.rejects(prisma.pipelineRound.delete({ where: { id: interview.id } }));
    // (Mia's and Ben's applications hold submitted member reviews, which are immutable; the uploader's own holds none.)
    const onLead = await prisma.importedScore.create({ data: { clubId: club.id, applicationId: leadApp.id, roundId: interview.id, kind: 'INTERVIEW', reviewerName: 'Sam', reviewerKey: 'name:sam',
      score: 8, originalScore: 8, scale: 10, fileHash: 'a'.repeat(64), importedById: plain.id } });
    await prisma.application.delete({ where: { id: leadApp.id } });
    assert.equal(await prisma.importedScore.count({ where: { id: onLead.id } }), 0);
  } finally {
    await prisma.$disconnect();
  }
});

// Someone whose name is on a sheet joins the club after the upload and then reviews the same applicant. Nobody could be
// asked at the upload, so the score was kept as written; from their own review on, they count once.
test('native score sheet: a reviewer who joins the club after the upload and then reviews counts once', { skip: !databaseUrl, timeout: 180000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const tag = randomUUID().slice(0, 8);
    const person = async (first, last = 'Test') => prisma.user.create({ data: { email: `${first.toLowerCase()}-${randomUUID().slice(0, 8)}@virginia.edu`, timezone: 'America/New_York',
      studentProfile: { create: { firstName: first, lastName: last, computingId: randomUUID().slice(0, 12), major: 'Economics', gradYear: 2028 } } } });
    const [lead, zed, sam, ann, bob, cat, dee] = [await person('Lead'), await person('Zed', 'Young'), await person('Sam', 'Reed'), await person('Ann'), await person('Bob'), await person('Cat'), await person('Dee')];
    const club = await prisma.club.create({ data: { name: `Late ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: lead.id, accessRole: 'MEMBER', permissions: ['scores.import', 'applicants.identify', 'applications.review'], interviewOffices: ['VICE_PRESIDENT'] } });
    const interview = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'First interview', order: 0, type: 'INTERVIEW' } });
    const blind = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Written review', order: 1, type: 'APPLICATION_REVIEW', anonymousReview: true } });
    const apply = (student, roundId) => prisma.application.create({ data: { clubId: club.id, studentId: student.id, roundId, status: 'INTERVIEWING', submittedAt: new Date() } });
    const [annApp, bobApp, catApp, deeApp] = [await apply(ann, interview.id), await apply(bob, interview.id), await apply(cat, blind.id), await apply(dee, interview.id)];
    const actions = loader(prisma, lead.id)('actions/score-import.ts'), kits = loader(prisma, lead.id)('actions/interview-kits.ts');
    const call = async (fn, args) => { const r = await fn(args); return r.ok ? r.data : Promise.reject(Object.assign(Error(r.error), r)); };
    const upload = async (roundId, lines, reviewers = []) => {
      const args = { clubId: club.id, roundId, scale: 10, filename: 'scores.csv', csv: ['OutClass ID,Reviewer,Score,Final thoughts', ...lines].join('\n'), reviewers };
      const preview = await call(actions.previewScoreSheet, args);
      return { preview, args, approve: () => call(actions.confirmScoreSheet, { ...args, planKey: preview.planKey }) };
    };
    const [a, b, c, d] = [annApp, bobApp, catApp, deeApp].map(app => app.id);
    await (await upload(interview.id, [`${a},zed  YOUNG,8,From the sheet`, `${a},Priya Alum,6,`, `${b},Z. Young,8,`, `${d},Zed Young,9,`])).approve();
    await (await upload(blind.id, [`${c},Zed Young,8,`])).approve();
    const rows = () => prisma.importedScore.findMany({ where: { clubId: club.id }, orderBy: { id: 'asc' } }), before = await rows();
    assert.deepEqual(before.map(r => r.reviewerMemberId), [null, null, null, null, null]);

    // Zed joins, then reviews Ann and Bob in the interview room, and Cat in the other round.
    const join = user => prisma.clubMember.create({ data: { clubId: club.id, userId: user.id, accessRole: 'MEMBER', permissions: ['applications.review', 'applicants.identify', 'interviews.participate'] } });
    const zedM = await join(zed), as = loader(prisma, zed.id), room = as('actions/interview-kits.ts');
    const score = async (roundId, applicationId) => { const v = await call(kits.getInterviewRoundScore, { clubId: club.id, applicationId, roundId }); return [v.average, v.submitted, v.imported ?? 0]; };
    const review = async (applicationId, value) => {
      await prisma.interviewPanelAssignment.create({ data: { applicationId, roundId: interview.id, memberId: zedM.id, grantedBy: lead.id } });
      const scope = { clubId: club.id, applicationId, roundId: interview.id }, { draft } = await call(room.openInterviewSession, scope);
      // A saved draft replaces nothing yet.
      await call(room.saveInterviewSession, { ...scope, revision: 0, draft: { ...draft, score: value } });
      const waiting = await rows(); assert.equal(waiting.filter(r => r.applicationId === applicationId && r.reviewerMemberId).length, 0);
      const own = { ...draft, score: value, finalInterviewThoughts: 'My own words' };
      await call(room.saveInterviewSession, { ...scope, revision: 1, draft: own, complete: true });
      return call(room.saveInterviewSession, { ...scope, revision: 1, draft: own, complete: true });
    };
    assert.deepEqual(await score(interview.id, a), [7, 2, 2]);
    await review(a, 4);
    assert.deepEqual(await score(interview.id, a), [5, 2, 1], '(4 + 6) / 2: Zed’s own review and Priya’s score, not Zed twice');
    // The same score, notes, file and time, now tied to Zed; submitting twice ties it once.
    const pick = list => list.find(r => r.applicationId === a && r.reviewerKey === 'name:zed young');
    assert.deepEqual(pick(await rows()), { ...pick(before), reviewerMemberId: zedM.id });
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, targetId: a, action: 'recruitment.scores.import-link' } }), 1);
    const list = async applicationId => (await call(kits.getImportedScores, { clubId: club.id, applicationId, roundId: interview.id })).entries.map(e => [e.reviewer, e.superseded, !!e.byName, e.mayBe ?? null]).sort();
    assert.deepEqual(await list(a), [['Priya Alum', false, false, null], ['Zed Young', true, true, null]]);

    // The other way to submit a review ties it too.
    const sent = await as('actions/evaluations.ts').submitEvaluation({ clubId: club.id, applicationId: c, roundId: blind.id, roundName: blind.name, score: 5 });
    assert.equal(sent.ok, true, sent.error);
    assert.deepEqual(await score(blind.id, c), [5, 1, 0]);

    // "Z. Young" only resembles Zed: it keeps counting, and the leader is told whose it may be.
    await review(b, 4);
    assert.deepEqual(await score(interview.id, b), [6, 2, 1]);
    assert.deepEqual(await list(b), [['Z. Young', false, false, 'Zed Young']]);
    // Nothing is tied where Zed hasn't reviewed.
    assert.deepEqual(await score(interview.id, d), [9, 1, 1]); assert.deepEqual(await list(d), [['Zed Young', false, false, null]]);

    // The same sheet again adds nobody twice. If it was somebody else's score, it comes off and goes back on under another name.
    const again = await upload(interview.id, [`${a},Zed Young,8,`]); assert.equal(again.preview.rows[0].status, 'ALREADY_REVIEWED');
    assert.deepEqual(await call(actions.removeImportedScore, { clubId: club.id, importedScoreId: pick(before).id }), { removed: true });
    const other = await upload(interview.id, [`${a},Zed Young (alum),8,`], [{ name: 'Zed Young (alum)', member: null }]); assert.equal(other.preview.rows[0].status, 'READY');
    await other.approve(); assert.deepEqual(await score(interview.id, a), [6, 3, 2]);

    // A member at the time of the upload was the leader's to answer: "someone else" stays someone else.
    const samM = await join(sam);
    const asked = await upload(interview.id, [`${d},Sam Reed,7,`]); assert.equal(asked.preview.rows[0].status, 'ASK_REVIEWER');
    await (await upload(interview.id, [`${d},Sam Reed,7,`], [{ name: 'Sam Reed', member: null }])).approve();
    const { linkImportedScore } = as('lib/imported-scores.ts'), scope = { clubId: club.id, applicationId: d, roundId: interview.id };
    await prisma.$transaction(tx => linkImportedScore(tx, scope, samM));
    // Two members with the name on the sheet: neither is picked.
    await join(await person('Zed', 'Young')); await prisma.$transaction(tx => linkImportedScore(tx, scope, zedM));
    assert.equal(await prisma.importedScore.count({ where: { applicationId: d, reviewerMemberId: { not: null } } }), 0);
  } finally {
    await prisma.$disconnect();
  }
});
