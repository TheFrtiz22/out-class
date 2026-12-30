// Answers and voting-results exports against real PostgreSQL and Prisma, through the real route.
// Runs in the disposable `transactions` CI job (scripts/test-decision-transactions-local.cjs).
// This never inherits DATABASE_URL or connects to staging/production.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { randomUUID } = require('node:crypto');
const databaseUrl = process.env.OUTCLASS_RECRUITMENT_TEST_DATABASE_URL;

function loader(prisma, userId) {
  const cache = {};
  const mocks = {
    '@/utils/prisma': { prisma },
    // Synthetic session; the capability check reads the real membership row.
    '@/utils/auth': { requireClubPermission: async (clubId, permissions) => {
      const membership = await prisma.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } });
      if (!membership || membership.status !== 'ACTIVE' || !permissions.every(p => membership.isOwner || membership.permissions.includes(p))) throw Error('Denied');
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

test('native answers and voting-results exports: privacy rules, counts only, club-scoped', { skip: !databaseUrl, timeout: 120000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async first => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@virginia.edu`,
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [leader, v1, v2, v3, ada, bea, cal, other] = [await person('Leader'), await person('Votera'), await person('Voterb'), await person('Voterc'), await person('Ada'), await person('Bea'), await person('Cal'), await person('Otherlead')];
    const club = name => prisma.club.create({ data: { name, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    const [clubA, clubB] = [await club(`Answers A ${tag}`), await club(`Answers B ${tag}`)];
    await prisma.clubMember.create({ data: { clubId: clubA.id, userId: leader.id, isOwner: true, accessRole: 'OWNER' } });
    const voters = [];
    for (const v of [v1, v2, v3]) voters.push(await prisma.clubMember.create({ data: { clubId: clubA.id, userId: v.id } }));
    await prisma.clubMember.create({ data: { clubId: clubB.id, userId: other.id, isOwner: true, accessRole: 'OWNER' } });
    const round = (clubId, name, order, anonymousReview = false) => prisma.pipelineRound.create({ data: { clubId, name, order, type: 'APPLICATION_REVIEW', anonymousReview } });
    const r1 = await round(clubA.id, 'Application', 0), blind = await round(clubA.id, 'Blind essays', 1, true), rb = await round(clubB.id, 'Open', 0);
    const question = (clubId, prompt, order, extra = {}) => prisma.applicationQuestion.create({ data: { clubId, prompt, order, type: 'ESSAY', ...extra } });
    const qWhy = await question(clubA.id, 'Why this club?', 0), qTracks = await question(clubA.id, 'Tracks', 1, { type: 'MULTI_SELECT', options: ['Fintech', 'Value'] }), qFile = await question(clubA.id, 'Résumé', 2, { type: 'FILE_UPLOAD' });
    const apply = (clubId, studentId, roundId, extra = {}) => prisma.application.create({ data: { clubId, studentId, roundId, status: 'IN_REVIEW', submittedAt: new Date(), ...extra } });
    const appAda = await apply(clubA.id, ada.id, r1.id, { answers: { create: [{ questionId: qWhy.id, response: 'I love =markets' }, { questionId: qTracks.id, response: '["Fintech","Value"]' }, { questionId: qFile.id, response: `applications/${ada.id}/resume.pdf` }] } });
    const appBea = await apply(clubA.id, bea.id, blind.id, { anonymousReviewText: 'Manager-reviewed summary', answers: { create: [{ questionId: qWhy.id, response: 'My name is Bea and I run the Bea Fund' }] } });
    const appCal = await apply(clubA.id, cal.id, r1.id);
    await apply(clubB.id, other.id, rb.id);

    const { GET } = loader(prisma, leader.id)('app/api/club-exports/route.ts');
    const { parseCsvRecords } = loader(prisma, leader.id)('lib/csv.ts');
    const read = async query => { const res = await GET(new Request(`https://out-class.net/api/club-exports?${query}`)); assert.equal(res.status, 200, query);
      return parseCsvRecords(await res.text(), { maxBytes: 1e7, maxRows: 10000, maxColumns: 100, tooManyColumns: 'x' }) };

    // Answers.
    const [header, ...rows] = await read(`clubId=${clubA.id}&kind=answers`);
    assert.deepEqual(header, ['OutClass ID', 'First name', 'Last name', 'Computing ID', 'Round', 'Status', 'Why this club?', 'Tracks', 'Résumé', 'Anonymous review summary']);
    const row = idv => rows.find(r => r[0] === idv);
    assert.deepEqual(row(appAda.id).slice(1, 6), ['Ada', 'Test', `ada${tag}`, 'Application', 'In review']);
    assert.equal(row(appAda.id)[6], 'I love =markets', 'formula-safe text reads back unchanged');
    assert.deepEqual(row(appAda.id).slice(7), ['Fintech, Value', 'Uploaded file (open in OutClass)', '']);
    const bRow = row(appBea.id);
    assert.equal(bRow[3], ''); assert.notEqual(bRow[2], 'Test');
    assert.deepEqual(bRow.slice(6), ['', '', '', 'Manager-reviewed summary']);
    assert.equal(rows.length, 3, 'this club only');
    assert.doesNotMatch(JSON.stringify(rows), /Bea Fund|applications\//);

    // Voting results: a finished legacy session, three voters, one pass.
    const session = await prisma.votingSession.create({ data: { clubId: clubA.id, roundId: r1.id, targetSize: 1, createdBy: leader.id, state: 'COMPLETED', currentPass: 1, endedAt: new Date(),
      candidates: { create: [{ applicationId: appAda.id, position: 0, expectedStatus: 'IN_REVIEW' }, { applicationId: appCal.id, position: 1, expectedStatus: 'IN_REVIEW' }] },
      participants: { create: voters.map(v => ({ memberId: v.id })) } } });
    // A confirmed entry carries its whole timeline (VotingPassCandidate_live_state).
    const opened = new Date(Date.now() - 60_000), closed = new Date(Date.now() - 30_000), at = new Date(Date.now() - 10_000);
    const confirmed = confirmedDecision => ({ ballotState: 'CONFIRMED', openedAt: opened, closedAt: closed, confirmedDecision, confirmedBy: leader.id, confirmedAt: at });
    await prisma.votingPass.create({ data: { sessionId: session.id, number: 1, state: 'COMPLETED', candidates: { create: [
      { applicationId: appAda.id, position: 0, ...confirmed('PASS') },
      { applicationId: appCal.id, position: 1, ...confirmed('HOLD') }] } } });
    const votes = [[appAda.id, 'PASS'], [appAda.id, 'PASS'], [appAda.id, 'NOT_PASS'], [appCal.id, 'HOLD'], [appCal.id, 'HOLD'], [appCal.id, 'PASS']];
    for (const [i, [applicationId, decision]] of votes.entries())
      await prisma.votingBallot.create({ data: { sessionId: session.id, passNumber: 1, applicationId, memberId: voters[i % 3].id, decision } });
    const [vHeader, ...vRows] = await read(`clubId=${clubA.id}&kind=voting-results&sessionId=${session.id}`);
    assert.deepEqual(vHeader, ['Session', 'OutClass ID', 'First name', 'Last name', 'Pass 1: Pass', 'Pass 1: Not pass', 'Pass 1: Hold', 'Pass 1: Outcome', 'Final outcome', 'Decided without a vote']);
    // A board (legacy) session: outcomes come from its rule (majority of three) and no per-choice counts are written,
    // exactly as its screens show it (lib/voting-engine.ts projectLegacyVoting).
    assert.deepEqual(vRows.map(r => r.slice(1)), [[appAda.id, 'Ada', 'Test', '', '', '', 'Pass', 'Pass', 'No'], [appCal.id, 'Cal', 'Test', '', '', '', 'Hold', 'Hold', 'No']]);
    assert.match(vRows[0][0], /^Application · \d{4}-\d{2}-\d{2}$/);
    const voterNames = ['Votera', 'Voterb', 'Voterc', ...voters.map(v => v.id)];
    assert.ok(!voterNames.some(n => JSON.stringify(vRows).includes(n)), 'no voter appears');

    // Club-scoped: club A's session asked for through club B returns no rows; a voter without export is refused.
    const [, ...cross] = await loader(prisma, other.id)('app/api/club-exports/route.ts').GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubB.id}&kind=voting-results&sessionId=${session.id}`))
      .then(r => r.text()).then(t => parseCsvRecords(t, { maxBytes: 1e7, maxRows: 100, maxColumns: 100, tooManyColumns: 'x' }));
    assert.deepEqual(cross, []);
    const voter = await loader(prisma, v1.id)('app/api/club-exports/route.ts').GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&kind=voting-results&sessionId=${session.id}`));
    assert.equal(voter.status, 403);
    assert.equal(await prisma.auditLog.count({ where: { clubId: clubA.id, action: { in: ['club.export.answers', 'club.export.voting-results'] } } }), 2);

    // Interview results: submitted reviews only, for interview leadership; drafts never leave OutClass.
    const leaderMember = await prisma.clubMember.findUniqueOrThrow({ where: { userId_clubId: { userId: leader.id, clubId: clubA.id } } });
    const interviewRound = await prisma.pipelineRound.create({ data: { clubId: clubA.id, name: 'Interview', order: 2, type: 'INTERVIEW' } });
    const reviewDraft = { questionNotes: [], additionalQuestions: [], overallReview: '', score: 8.5, finalInterviewThoughts: 'Sharp on =markets', applicantQuestions: 'Asked about mentoring', additionalNotes: 'Draft-only text' };
    const evaluation = await prisma.evaluation.create({ data: { applicationId: appAda.id, interviewerId: voters[0].id, roundId: interviewRound.id, round: 'Interview', score: 8.5, notes: 'Strong fit', applicantQuestions: 'Asked about mentoring', submittedAt: new Date('2030-02-04T23:40:00Z') } });
    await prisma.interviewRecord.create({ data: { applicationId: appAda.id, interviewerId: voters[0].id, roundId: interviewRound.id, questions: [], draft: reviewDraft, anonymousReview: false, completedAt: new Date('2030-02-04T23:40:00Z'), evaluationId: evaluation.id } });
    await prisma.interviewRecord.create({ data: { applicationId: appCal.id, interviewerId: voters[1].id, roundId: interviewRound.id, questions: [], draft: { ...reviewDraft, finalInterviewThoughts: 'Unsubmitted draft' }, anonymousReview: false } });
    const refusedResults = await GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&kind=interview-results`));
    assert.equal(refusedResults.status, 403, 'an owner without an interview office has no interview rights');
    await prisma.clubMember.update({ where: { id: leaderMember.id }, data: { interviewOffices: ['PRESIDENT'] } });
    const [resultsHeader, ...resultRows] = await read(`clubId=${clubA.id}&kind=interview-results&roundId=${interviewRound.id}`);
    assert.deepEqual(resultsHeader, ['OutClass ID', 'Computing ID', 'First name', 'Last name', 'Round', 'Interviewer', 'Submitted', 'Score', 'Final thoughts', 'Applicant’s questions', 'Additional notes', 'Interviewer email']);
    assert.deepEqual(resultRows, [[appAda.id, `ada${tag}`, 'Ada', 'Test', 'Interview', 'Votera Test', '2030-02-04T23:40:00.000Z', '8.5', 'Sharp on =markets', 'Asked about mentoring', 'Strong fit', `votera-${tag}@virginia.edu`]]);
    assert.doesNotMatch(JSON.stringify(resultRows), /Unsubmitted draft|Draft-only text/);
    assert.equal(await prisma.auditLog.count({ where: { clubId: clubA.id, action: 'club.export.interview-results' } }), 1, 'the refused attempt wrote no audit row');

    // The same two as one Excel workbook, read back from the real database: one tab each, same privacy, one audit row.
    const wb = await GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&format=xlsx&kinds=answers,voting-results`));
    assert.equal(wb.status, 200);
    const buf = Buffer.from(await wb.arrayBuffer());
    const entry = name => { for (let i = 0; buf.readUInt32LE(i) === 0x04034b50;) { const size = buf.readUInt32LE(i + 18), n = buf.readUInt16LE(i + 26), start = i + 30 + n + buf.readUInt16LE(i + 28);
      if (buf.subarray(i + 30, i + 30 + n).toString() === name) return require('node:zlib').inflateRawSync(buf.subarray(start, start + size)).toString(); i = start + size } };
    // Tabs in the workbook's fixed order (lib/club-export-workbook.ts), whatever order they were asked for.
    assert.match(entry('xl/workbook.xml'), /<sheet name="Summary"[^>]*\/><sheet name="Voting results"[^>]*\/><sheet name="Answers"/);
    const votesTab = entry('xl/worksheets/sheet2.xml'), answersTab = entry('xl/worksheets/sheet3.xml');
    // Both applicant tabs start with the same seven columns.
    for (const tab of [votesTab, answersTab]) assert.deepEqual([...tab.match(/<row r="1">.*?<\/row>/s)[0].matchAll(/<t[^>]*>(.*?)<\/t>/g)].slice(0, 7).map(m => m[1]),
      ['Last name', 'First name', 'Computing ID', 'Email', 'Round', 'Status', 'Outcome']);
    assert.match(answersTab, />I love =markets</); assert.doesNotMatch(answersTab, /<f>|Bea Fund/);
    assert.match(votesTab, />Pass</); assert.ok(!voterNames.some(n => votesTab.includes(n)), 'no voter appears in the workbook');
    const wbAudit = await prisma.auditLog.findMany({ where: { clubId: clubA.id, action: 'club.export.workbook' } });
    assert.equal(wbAudit.length, 1); assert.deepEqual(wbAudit[0].details.kinds, ['answers', 'voting-results']);
    const voterWb = await loader(prisma, v1.id)('app/api/club-exports/route.ts').GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&format=xlsx&kinds=voting-results`));
    assert.equal(voterWb.status, 403);

    // Reviewer scores: written reviews only (not Ada's interview review), overall score per reviewer, blind rounds anonymous.
    const CAT_FIT = randomUUID(), CAT_WRITING = randomUUID();
    await prisma.club.update({ where: { id: clubA.id }, data: { reviewRubric: { categories: [{ id: CAT_FIT, label: 'Fit', max: 5 }, { id: CAT_WRITING, label: 'Writing', max: 10 }] } } });
    // Saved the way the review screen saves an identified written review: an evaluation linked from an interview record.
    const calReview = await prisma.evaluation.create({ data: { applicationId: appCal.id, interviewerId: voters[1].id, roundId: r1.id, round: 'Application', score: 7.5, notes: 'Clear writing', submittedAt: new Date('2030-01-20T15:00:00Z'),
      rubricScores: { categories: [{ id: CAT_FIT, label: 'Fit', max: 5, score: 4 }, { id: CAT_WRITING, label: 'Writing', max: 10, score: 7.5 }], overall: 7.8, overridden: false } } });
    await prisma.interviewRecord.create({ data: { applicationId: appCal.id, interviewerId: voters[1].id, roundId: r1.id, questions: [], draft: reviewDraft, anonymousReview: false, completedAt: new Date('2030-01-20T15:00:00Z'), evaluationId: calReview.id } });
    await prisma.evaluation.create({ data: { applicationId: appBea.id, interviewerId: voters[2].id, roundId: blind.id, round: 'Blind essays', score: 6, notes: 'Mentions her fund', submittedAt: new Date('2030-01-21T15:00:00Z') } });
    await prisma.evaluation.create({ data: { applicationId: appCal.id, interviewerId: voters[2].id, roundId: r1.id, round: 'Application', score: 3, notes: 'Unsubmitted' } });
    const [scoresHeader, ...scoreRows] = await read(`clubId=${clubA.id}&kind=reviewer-scores`);
    assert.deepEqual(scoresHeader, ['OutClass ID', 'Computing ID', 'First name', 'Last name', 'Round', 'Reviewer', 'Submitted', 'Overall score', 'Reviewer email']);
    assert.deepEqual(scoreRows[0], [appCal.id, `cal${tag}`, 'Cal', 'Test', 'Application', 'Voterb Test', '2030-01-20T15:00:00.000Z', '7.5', `voterb-${tag}@virginia.edu`]);
    assert.equal(scoreRows.length, 2, 'the interview-round review and the unsubmitted one are left out');
    assert.deepEqual([scoreRows[1][0], scoreRows[1][1], scoreRows[1][4], scoreRows[1][5], scoreRows[1][6], scoreRows[1][7]], [appBea.id, '', 'Blind essays', 'Voterc Test', '', '6']);
    assert.doesNotMatch(JSON.stringify(scoreRows), /Bea|Mentions her fund|Unsubmitted|Strong fit|Clear writing/, 'no notes, no blind names');
    await prisma.clubMember.update({ where: { id: leaderMember.id }, data: { interviewOffices: [] } });
    assert.equal((await GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&kind=reviewer-scores`))).status, 403, 'interview leadership only');
    await prisma.clubMember.update({ where: { id: leaderMember.id }, data: { interviewOffices: ['PRESIDENT'] } });

    // Decisions: sent time from the decision notice, sender from that send's audit row (not the leader who finalized), offer-call phone for accepted.
    await prisma.studentProfile.update({ where: { userId: ada.id }, data: { phone: '+14345550123' } });
    await prisma.application.update({ where: { id: appAda.id }, data: { status: 'ACCEPTED', decisionVersion: 1 } });
    await prisma.application.update({ where: { id: appCal.id }, data: { status: 'REJECTED', decisionVersion: 1 } });
    // The offer every published acceptance creates (utils/recruitment-offers.ts); the phone number follows it.
    await prisma.clubInvitation.create({ data: { applicationId: appAda.id, clubId: clubA.id, email: ada.email, invitedBy: leader.id, requestedRole: 'MEMBER', purpose: 'MEMBERSHIP', authoritySource: 'CLUB_MEMBER', permissions: [], expiresAt: new Date(Date.now() + 30 * 86400000) } });
    for (const app of [appAda, appCal]) await prisma.auditLog.create({ data: { actorId: voters[1].userId, clubId: clubA.id, targetId: app.id, action: 'recruitment.decision.published', details: { previousStatus: 'IN_REVIEW', status: app === appAda ? 'ACCEPTED' : 'REJECTED' } } });
    const adaLetter = await prisma.decisionLetter.create({ data: { applicationId: appAda.id, clubId: clubA.id, version: 1, decision: 'ACCEPTED', content: {} } });
    await prisma.auditLog.create({ data: { actorId: leader.id, clubId: clubA.id, targetId: adaLetter.id, action: 'recruitment.notification.created', details: { applicationId: appAda.id, version: 1 } } });
    await prisma.userNotification.create({ data: { userId: ada.id, clubId: clubA.id, eventKey: `decision:${appAda.id}:1`, type: 'DECISION', title: 'Decision', body: 'Open it', href: '/applications', createdAt: new Date('2030-02-10T22:00:00Z') } });
    const [decisionsHeader, ...decisionRows] = await read(`clubId=${clubA.id}&kind=decisions`);
    assert.deepEqual(decisionsHeader, ['OutClass ID', 'Computing ID', 'First name', 'Last name', 'Round', 'Decision', 'Sent', 'Sent by', 'Decision version', 'Formal letter', 'Offer', 'Phone']);
    const ada1 = decisionRows.find(r => r[0] === appAda.id), cal1 = decisionRows.find(r => r[0] === appCal.id);
    assert.deepEqual(ada1, [appAda.id, `ada${tag}`, 'Ada', 'Test', 'Application', 'Accepted', '2030-02-10T22:00:00.000Z', 'Leader Test', '1', 'Yes', 'Waiting for a reply', '(434) 555-0123']);
    assert.deepEqual(cal1.slice(5), ['Not selected', 'Not sent yet', '', '1', 'No', '', '']);
    assert.equal(decisionRows.length, 2, 'only applicants with a decision');
    assert.equal((await loader(prisma, other.id)('app/api/club-exports/route.ts').GET(new Request(`https://out-class.net/api/club-exports?clubId=${clubA.id}&kind=decisions`))).status, 403, 'another club’s owner gets nothing');
    assert.equal(await prisma.auditLog.count({ where: { clubId: clubA.id, action: { in: ['club.export.reviewer-scores', 'club.export.decisions'] } } }), 2);
  } finally { await prisma.$disconnect(); }
});
