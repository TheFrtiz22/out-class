// Decision sheet round trip against real PostgreSQL and Prisma: download, fill in, preview, stage.
// Runs in the disposable `transactions` CI job (scripts/test-decision-transactions-local.cjs).
// This never inherits DATABASE_URL or connects to staging/production.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { randomUUID } = require('node:crypto');
const databaseUrl = process.env.OUTCLASS_RECRUITMENT_TEST_DATABASE_URL;

// sessionCheck: false lets anyone past the first permission check, to reach the one inside the transaction.
function loader(prisma, userId, { sessionCheck = true } = {}) {
  const cache = {};
  const mocks = {
    '@/utils/prisma': { prisma },
    // Synthetic session; the capability check reads the real membership row.
    '@/utils/auth': { requireClubPermission: async (clubId, permissions) => {
      const membership = await prisma.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } });
      if (sessionCheck && (!membership || membership.status !== 'ACTIVE' || !permissions.every(p => membership.isOwner || membership.permissions.includes(p)))) throw Error('Denied');
      return { user: { id: userId }, membership };
    } },
    '@/utils/support-audit': { auditSupportAction: async () => {}, supportContext: async () => null },
    '@/utils/club-write-transaction': { clubWriteTransaction: (work, limits) => prisma.$transaction(work, limits) },
    'next/cache': { revalidatePath() {} },
    'server-only': {},
  };
  function load(file) {
    file = path.resolve(file); if (cache[file]) return cache[file].exports;
    const mod = { exports: {} }; cache[file] = mod;
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    new Function('require', 'module', 'exports', code)(n => n in mocks ? mocks[n] : n.startsWith('@/') ? load(n.slice(2) + (fs.existsSync(n.slice(2) + '.ts') ? '.ts' : '.tsx')) : require(n), mod, mod.exports);
    return mod.exports;
  }
  return load;
}

test('native decision sheet: download, fill in, preview and stage; blind rounds, notes, other clubs and changes since preview', { skip: !databaseUrl, timeout: 120000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async first => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@virginia.edu`,
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [leader, ada, ben, hidden, done, outsider, otherLeader] = [await person('Leader'), await person('Ada'), await person('Ben'), await person('Hidden'), await person('Done'), await person('Outsider'), await person('Otherlead')];
    const club = name => prisma.club.create({ data: { name, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    const [clubA, clubB] = [await club(`Sheet A ${tag}`), await club(`Sheet B ${tag}`)];
    await prisma.clubMember.create({ data: { clubId: clubA.id, userId: leader.id, isOwner: true, accessRole: 'OWNER' } });
    await prisma.clubMember.create({ data: { clubId: clubB.id, userId: otherLeader.id, isOwner: true, accessRole: 'OWNER' } });
    const cycle = await prisma.recruitmentCycle.create({ data: { clubId: clubA.id, name: 'Spring 2027' } });
    const round = (clubId, name, order, type, anonymousReview = false) => prisma.pipelineRound.create({ data: { clubId, name, order, type, anonymousReview } });
    const r1 = await round(clubA.id, 'Application', 0, 'APPLICATION_REVIEW');
    const r2 = await round(clubA.id, 'Interview', 1, 'INTERVIEW');
    const blind = await round(clubA.id, 'Blind essays', 2, 'APPLICATION_REVIEW', true);
    const apply = (clubId, studentId, roundId, status) => prisma.application.create({ data: { clubId, studentId, roundId, status, submittedAt: new Date(), recruitmentCycleId: clubId === clubA.id ? cycle.id : null } });
    const [appAda, appBen, appHidden] = [await apply(clubA.id, ada.id, r1.id, 'IN_REVIEW'), await apply(clubA.id, ben.id, r1.id, 'SUBMITTED'), await apply(clubA.id, hidden.id, blind.id, 'SUBMITTED')];
    await apply(clubA.id, done.id, r1.id, 'ACCEPTED');
    const roundB = await round(clubB.id, 'Open', 0, 'APPLICATION_REVIEW');
    const appOutsider = await apply(clubB.id, outsider.id, roundB.id, 'SUBMITTED');

    const load = loader(prisma, leader.id);
    // 1. Download through the real export route.
    const { GET } = load('app/api/club-exports/route.ts');
    const res = await GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&kind=decision-sheet`));
    assert.equal(res.status, 200);
    const { parseDecisionSheet, DECISION_SHEET_HINT } = load('lib/decision-sheet.ts');
    const downloadedText = await res.text();
    // The hint row sits right under the header, names the outcomes, and is not an applicant or a counted row.
    assert.equal(downloadedText.split('\r\n')[1], ',,,,,,"Write one of: Advance, Hold, Reject, Waitlist, Accept",Optional');
    const downloaded = parseDecisionSheet(downloadedText);
    assert.equal((await prisma.auditLog.findFirst({ where: { clubId: clubA.id, action: 'club.export.decision-sheet' }, orderBy: { createdAt: 'desc' } })).details.rows, 3, 'the audit row counts applicants');
    assert.deepEqual(downloaded.map(r => r.outclassId).sort(), [appAda.id, appBen.id, appHidden.id].sort(), 'pending applicants only, this club only');
    // The Excel workbook is for reading: its Decision sheet tab (after Summary) has no hint row, and counts applicants only.
    const wb = await GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&format=xlsx&kinds=decision-sheet`));
    assert.equal(wb.status, 200);
    const buf = Buffer.from(await wb.arrayBuffer());
    const entry = name => { for (let i = 0; buf.readUInt32LE(i) === 0x04034b50;) { const size = buf.readUInt32LE(i + 18), n = buf.readUInt16LE(i + 26), start = i + 30 + n + buf.readUInt16LE(i + 28);
      if (buf.subarray(i + 30, i + 30 + n).toString() === name) return require('node:zlib').inflateRawSync(buf.subarray(start, start + size)).toString(); i = start + size } };
    const tab = entry('xl/worksheets/sheet2.xml');
    assert.match(tab, /Outcome/); assert.doesNotMatch(tab, /Write one of|Optional/);
    assert.equal((tab.match(/<row /g) || []).length, 4, 'header and three applicants');
    assert.deepEqual((await prisma.auditLog.findFirst({ where: { clubId: clubA.id, action: 'club.export.workbook' } })).details.rows, { 'decision-sheet': 3 });
    const blindRow = downloaded.find(r => r.outclassId === appHidden.id);
    assert.equal(blindRow.computingId, '', 'no identity in a blind round');
    assert.equal(downloaded.find(r => r.outclassId === appAda.id).round, 'Application');
    // One round: the file is named for it and rows are in the Applicants list's name order; another club's round names nothing.
    const oneRound = await GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&kind=decision-sheet&roundId=${r1.id}`));
    assert.match(oneRound.headers.get('content-disposition'), /^attachment; filename="sheet-a-[a-z0-9]+-decision-sheet-application-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.deepEqual(parseDecisionSheet(await oneRound.text()).map(r => r.outclassId), [appAda.id, appBen.id]);
    const foreignRound = await GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&kind=decision-sheet&roundId=${roundB.id}`));
    assert.match(foreignRound.headers.get('content-disposition'), /^attachment; filename="sheet-a-[a-z0-9]+-decision-sheet-\d{4}-\d{2}-\d{2}\.csv"$/);

    // 2. Fill it in the way a club would, plus a row from another club and a computing ID in the blind round.
    const { toCsv } = load('lib/csv.ts');
    const header = ['OutClass ID', 'Computing ID', 'Round', 'Status', 'Outcome', 'Note'];
    const filled = rows => toCsv(header, rows);
    // The hint row is left where the download put it, so applicants start at row 3.
    const csv = filled([
      ['', '', '', '', DECISION_SHEET_HINT[6], DECISION_SHEET_HINT[7]],
      [appAda.id, '', 'Application', 'In review', 'Advance', '14 pass / 2 not pass'],
      ['', `ben${tag}`.toUpperCase(), 'Application', 'Submitted', 'Reject', ''],
      [appHidden.id, '', 'Blind essays', 'Submitted', 'Hold', 'note in a blind round'],
      [appOutsider.id, '', '', '', 'Accept', ''],
      ['', `hidden${tag}`, '', '', 'Accept', ''],
    ]);
    const { previewDecisionSheet, confirmDecisionSheet } = load('actions/decision-sheet.ts');
    const input = { clubId: clubA.id, filename: 'vote.csv', csv };
    const preview = await previewDecisionSheet(input);
    assert.equal(preview.ok, true, preview.error);
    assert.deepEqual(preview.data.rows.map(r => r.status), ['READY', 'READY', 'READY', 'NOT_FOUND', 'NOT_FOUND']);
    assert.deepEqual(preview.data.rows.map(r => r.rowNumber), [3, 4, 5, 6, 7], 'the hint row is left out; numbers match the file');
    assert.equal(preview.data.alreadyImportedAt, null);
    assert.match(preview.data.rows[2].applicant, /^Applicant [0-9A-F]{10}$/);
    assert.equal(preview.data.rows[2].note, null);
    assert.match(preview.data.rows[4].message, /blind rounds/, 'club A has a blind round');
    // Club B has no blind round: the same miss says nothing about blind rounds.
    const previewB = await loader(prisma, otherLeader.id)('actions/decision-sheet.ts').previewDecisionSheet({ clubId: clubB.id, filename: 'b.csv', csv: filled([['', `hidden${tag}`, '', '', 'Accept', '']]) });
    assert.equal(previewB.ok, true, previewB.error);
    assert.equal(previewB.data.rows[0].message, 'No applicant with this computing ID.');
    assert.equal(await prisma.stagedDecision.count({ where: { clubId: clubA.id } }), 0, 'preview writes nothing');

    // 3. Confirm stages exactly the previewed rows; the note becomes an additional observation.
    const confirmed = await confirmDecisionSheet({ ...input, planKey: preview.data.planKey });
    assert.equal(confirmed.ok, true, confirmed.error);
    assert.deepEqual(confirmed.data, { staged: 3, notes: 1 });
    const staged = await prisma.stagedDecision.findMany({ where: { clubId: clubA.id }, orderBy: { applicationId: 'asc' } });
    const byApp = Object.fromEntries(staged.map(s => [s.applicationId, [s.outcome, s.targetStatus, s.targetRoundId, s.expectedStatus, s.expectedRoundId]]));
    assert.deepEqual(byApp[appAda.id], ['ADVANCE', 'INTERVIEWING', r2.id, 'IN_REVIEW', r1.id]);
    assert.deepEqual(byApp[appBen.id], ['REJECT', 'REJECTED', null, 'SUBMITTED', r1.id]);
    assert.deepEqual(byApp[appHidden.id], ['HOLD', 'IN_REVIEW', null, 'SUBMITTED', blind.id]);
    assert.equal(await prisma.stagedDecision.count({ where: { clubId: clubB.id } }), 0);
    const notes = await prisma.applicantObservation.findMany({ where: { clubId: clubA.id } });
    assert.deepEqual(notes.map(n => [n.applicationId, n.kind, n.body, n.interactionContext, n.cycleId, n.roundId, n.authorId]),
      [[appAda.id, 'ADDITIONAL', '14 pass / 2 not pass', 'Decision sheet', cycle.id, r1.id, leader.id]]);
    assert.equal((await prisma.application.findUnique({ where: { id: appAda.id } })).status, 'IN_REVIEW', 'nothing is sent');
    assert.equal(await prisma.auditLog.count({ where: { clubId: clubA.id, action: 'recruitment.decision-sheet.import' } }), 1);

    // 4. The same file again: flagged, and the note is not duplicated.
    const again = await previewDecisionSheet(input);
    assert.ok(again.data.alreadyImportedAt);
    assert.equal(again.data.planKey, preview.data.planKey);
    assert.equal((await confirmDecisionSheet({ ...input, planKey: again.data.planKey })).data.notes, 0);
    assert.equal(await prisma.applicantObservation.count({ where: { clubId: clubA.id } }), 1);

    // 4b. The same sheet saved again by a spreadsheet app (no byte-order mark, LF line ends): the hint row is
    // still left out and the same plan is staged with no second note. Its bytes differ, so it reads as a new file.
    const resaved = { ...input, csv: csv.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') };
    assert.notEqual(resaved.csv, csv);
    const resavedPreview = await previewDecisionSheet(resaved);
    assert.equal(resavedPreview.data.planKey, preview.data.planKey);
    assert.equal(resavedPreview.data.alreadyImportedAt, null);
    assert.deepEqual((await confirmDecisionSheet({ ...resaved, planKey: resavedPreview.data.planKey })).data, { staged: 3, notes: 0 });
    assert.equal(await prisma.stagedDecision.count({ where: { clubId: clubA.id } }), 3);
    assert.equal(await prisma.applicantObservation.count({ where: { clubId: clubA.id } }), 1);

    // 4c. Decide › Send reads staleness with the list, from the check sending skips on. A round move (Hidden)
    // and a status-only change (Ben) after staging both mark the decision out of date; Ada's stays current.
    const { listStagedDecisions, sendStagedDecisions } = load('actions/review-decisions.ts');
    const staleByApp = async () => Object.fromEntries((await listStagedDecisions(clubA.id)).map(row => [row.applicationId, row.stale]));
    assert.deepEqual(await staleByApp(), { [appAda.id]: false, [appBen.id]: false, [appHidden.id]: false });
    await prisma.application.update({ where: { id: appHidden.id }, data: { roundId: r1.id } });
    await prisma.application.update({ where: { id: appBen.id }, data: { status: 'IN_REVIEW' } });
    assert.deepEqual(await staleByApp(), { [appAda.id]: false, [appBen.id]: true, [appHidden.id]: true });
    const skipped = await sendStagedDecisions({ clubId: clubA.id, applicationIds: [appBen.id, appHidden.id], confirmed: true });
    assert.equal(skipped.ok, true, skipped.error);
    assert.equal(skipped.data.sent, 0, 'what the list marks out of date is what sending skips');
    assert.deepEqual(skipped.data.stale.map(item => item.applicationId).sort(), [appBen.id, appHidden.id].sort());
    assert.equal(await prisma.stagedDecision.count({ where: { clubId: clubA.id } }), 3, 'skipped decisions stay saved');
    await prisma.application.update({ where: { id: appHidden.id }, data: { roundId: blind.id } });
    await prisma.application.update({ where: { id: appBen.id }, data: { status: 'SUBMITTED' } });
    assert.deepEqual(await staleByApp(), { [appAda.id]: false, [appBen.id]: false, [appHidden.id]: false });

    // 5. An applicant moved after the preview: confirm refuses and stages nothing new.
    await prisma.stagedDecision.deleteMany({ where: { clubId: clubA.id } });
    const fresh = await previewDecisionSheet(input);
    await prisma.application.update({ where: { id: appBen.id }, data: { status: 'IN_REVIEW' } });
    const stale = await confirmDecisionSheet({ ...input, planKey: fresh.data.planKey });
    assert.equal(stale.ok, false); assert.match(stale.error, /changed since the preview/);
    assert.equal(await prisma.stagedDecision.count({ where: { clubId: clubA.id } }), 0);

    // 6. The other club's leader can't use club A's sheet.
    const outsiderActions = loader(prisma, otherLeader.id)('actions/decision-sheet.ts');
    await assert.rejects(outsiderActions.previewDecisionSheet(input), /Denied/);
  } finally { await prisma.$disconnect(); }
});

test('native decision sheet: decisions.manage and applicants.identify without decisions.import is refused and writes nothing', { skip: !databaseUrl, timeout: 60000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async first => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@virginia.edu`,
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [owner, decider, ada] = [await person('Owner'), await person('Decider'), await person('Ada')];
    const club = await prisma.club.create({ data: { name: `Sheet ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER' } });
    const membership = await prisma.clubMember.create({ data: { clubId: club.id, userId: decider.id, accessRole: 'MEMBER', permissions: ['decisions.manage', 'applicants.identify'] } });
    const cycle = await prisma.recruitmentCycle.create({ data: { clubId: club.id, name: 'Spring 2027' } });
    const round = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Application', order: 0, type: 'APPLICATION_REVIEW' } });
    const app = await prisma.application.create({ data: { clubId: club.id, studentId: ada.id, roundId: round.id, status: 'IN_REVIEW', submittedAt: new Date(), recruitmentCycleId: cycle.id } });
    // No note: whether notes can be saved depends on a permission this member doesn't have, and would change the plan.
    const sheet = { clubId: club.id, filename: 'vote.csv', csv: `OutClass ID,Computing ID,Round,Status,Outcome,Note\n${app.id},,,,Reject,` };
    // A current plan from the owner, so only the missing permission can refuse the confirm.
    const plan = await loader(prisma, owner.id)('actions/decision-sheet.ts').previewDecisionSheet(sheet);
    assert.equal(plan.ok, true, plan.error);
    assert.deepEqual(plan.data.rows.map(r => r.status), ['READY']);
    const confirm = { ...sheet, planKey: plan.data.planKey };
    const written = async () => ({ staged: await prisma.stagedDecision.count({ where: { clubId: club.id } }), notes: await prisma.applicantObservation.count({ where: { clubId: club.id } }), audits: await prisma.auditLog.count({ where: { clubId: club.id } }) });
    const before = await written();
    assert.equal(before.staged, 0);

    const actions = loader(prisma, decider.id)('actions/decision-sheet.ts');
    await assert.rejects(actions.previewDecisionSheet(sheet), /Denied/);
    await assert.rejects(actions.confirmDecisionSheet(confirm), /Denied/);
    // The transaction checks the membership row itself and refuses too.
    const inside = loader(prisma, decider.id, { sessionCheck: false })('actions/decision-sheet.ts');
    for (const refused of [await inside.previewDecisionSheet(sheet), await inside.confirmDecisionSheet(confirm)])
      assert.deepEqual([refused.ok, refused.code], [false, 'FORBIDDEN']);
    assert.deepEqual(await written(), before, 'nothing staged, noted or audited');

    // The same upload goes through once decisions.import is added: that permission alone was missing.
    await prisma.clubMember.update({ where: { id: membership.id }, data: { permissions: ['decisions.manage', 'applicants.identify', 'decisions.import'] } });
    const allowed = await actions.confirmDecisionSheet(confirm);
    assert.equal(allowed.ok, true, allowed.error);
    assert.deepEqual(allowed.data, { staged: 1, notes: 0 });
  } finally { await prisma.$disconnect(); }
});
