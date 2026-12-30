// What happens after scores are imported from a sheet (actions/score-import.ts): one reviewer counts once, every
// imported score can be found and removed on the review screen, labels say how many were imported, and imported final
// thoughts stay off the projector. Real SQL (migrated PGlite), real projections and the real slide model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { fixture } = require('./helpers/round-scoped-fixture.cjs');
const { load } = require('./helpers/voting-harness.cjs');

async function seeded() {
  const f = await fixture(), { ids, db } = f;
  await db.query(`INSERT INTO "User"(id,email) VALUES ($1,'importer@virginia.edu')`, [f.importer = randomUUID()]);
  const add = async (roundId, score, { member = null, name = 'Alex Alumni', kind = 'INTERVIEW', thoughts = null, questions = null, scale = 10 } = {}) => {
    const id = randomUUID();
    await db.query(`INSERT INTO "ImportedScore"(id,"clubId","applicationId","roundId",kind,"reviewerMemberId","reviewerName","reviewerKey",score,"originalScore",scale,"finalThoughts","applicantQuestions","fileHash","importedById")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [id, ids.club, ids.app, roundId, kind, member, name, member ? `member:${member}` : `name:${name.toLowerCase()}`, score, score * scale / 10, scale, thoughts, questions, 'a'.repeat(64), f.importer]);
    return id;
  };
  f.h.as(ids.owner);
  return { ...f, add, kits: f.h.load('actions/interview-kits.ts') };
}

test('one reviewer counts once: an imported score steps aside when that member reviews in OutClass, before or after', async () => {
  const f = await seeded(), { ids } = f;
  await f.moveTo(f.r2);
  await f.add(f.r2, 8, { member: ids.panelMember, name: 'Avery', thoughts: 'IMPORTED AVERY' });
  await f.add(f.r2, 6, { thoughts: 'IMPORTED ALEX' });
  const scope = { clubId: ids.club, applicationId: ids.app, roundId: f.r2 };
  const before = await f.kits.getInterviewRoundScore(scope);
  assert.deepEqual([before.average, before.submitted, before.imported], [7, 2, 2]);

  // Avery now submits their own review of the same applicant and round.
  await f.review_(ids.panelMember, f.r2, 4, 'OWN AVERY');
  const after = await f.kits.getInterviewRoundScore(scope);
  assert.deepEqual([after.average, after.submitted, after.imported], [5, 2, 1], '(4 + 6) / 2, not (8 + 6 + 4) / 3');
  assert.deepEqual(after.importedEntries.map(e => [e.reviewer, e.superseded]).sort(), [['Alex Alumni', false], ['Avery Panel', true]], 'still listed, marked as not counted');

  // The voting room reads the same: Avery once, with their own words.
  const slide = await f.voting(ids.owner, f.r2);
  assert.deepEqual([slide.interviewScore.current.average, slide.interviewScore.current.submitted, slide.interviewScore.current.imported], [5, 2, 1]);
  assert.deepEqual(slide.interviewFeedback.entries.map(e => [e.interviewer, e.score, e.summary, !!e.imported]), [['Alex Alumni (imported)', 6, 'IMPORTED ALEX', true], ['Avery Panel', 4, 'OWN AVERY', false]]);
  // Their review of another round leaves this round's import alone.
  await f.add(f.r1, 9, { member: ids.panelMember, name: 'Avery' });
  assert.equal((await f.kits.getInterviewRoundScore({ ...scope, roundId: f.r1 })).imported, 1);
});

test('the list, ranked and detail reads drop the same imported score, and the matched member never reaches the browser', () => {
  const { applicationReviewVisibility } = load('lib/application-review-visibility.ts');
  const viewer = { id: 'lead', userId: 'u', clubId: 'c', status: 'ACTIVE', isOwner: true, permissions: [], interviewOffices: ['PRESIDENT'] };
  const app = { studentId: 's', roundId: 'r', interviewAssignments: [], evaluations: [{ interviewerId: 'ravi', roundId: 'r', submittedAt: new Date(), score: 4 }],
    importedScores: [{ id: '1', roundId: 'r', score: 8, reviewerMemberId: 'ravi' }, { id: '2', roundId: 'r', score: 6, reviewerMemberId: null }] };
  assert.deepEqual(applicationReviewVisibility(app, viewer).roundScore, { average: 5, submitted: 2, required: 1, provisional: false, imported: 1 });
  // An unsubmitted draft replaces nothing.
  app.evaluations[0].submittedAt = null;
  assert.deepEqual(applicationReviewVisibility(app, viewer).roundScore, { average: 7, submitted: 2, required: 0, provisional: false, imported: 2 });
  for (const file of ['lib/pipeline-summary.ts', 'lib/pipeline-detail.ts', 'lib/ranked-review-read.ts', 'lib/imported-scores.ts']) assert.match(fs.readFileSync(file, 'utf8'), /score: true, reviewerMemberId: true/, file);
});

test('review screen: every imported score is listed with its notes, with or without a member’s own review; the count matches', async () => {
  const f = await seeded(), { ids } = f, scope = { clubId: ids.club, applicationId: ids.app, roundId: f.r2 };
  await f.moveTo(f.r2);
  await f.add(f.review, 8, { kind: 'REVIEW', name: 'Written Reader', scale: 5 });
  await f.add(f.r1, 7, { member: ids.panelMember, name: 'Avery' });
  await f.add(f.r2, 6, { thoughts: 'STRONG', questions: 'ASKED ABOUT DUES' });
  await f.review_(ids.panelMember, f.r1, 5, 'own');
  const { entries, canRemove } = await f.kits.getImportedScores(scope);
  assert.equal(canRemove, true);
  assert.deepEqual(entries.map(e => [e.roundName, e.reviewer, e.matched, e.superseded, e.score, e.originalScore, e.scale, e.finalThoughts ?? null, e.applicantQuestions ?? null]).sort(), [
    ['Application review', 'Written Reader', false, false, 8, 4, 5, null, null],
    ['Interview 1', 'Avery Panel', true, true, 7, 7, 10, null, null],
    ['Interview 2', 'Alex Alumni', false, false, 6, 6, 10, 'STRONG', 'ASKED ABOUT DUES'],
  ]);
  assert.doesNotMatch(JSON.stringify(entries), new RegExp(`${ids.panelMember}|reviewerMemberId|reviewerKey|@`));

  // The section's count comes with the applicant, from the same rows.
  const { pipelineDetailProjection } = load('lib/pipeline-detail.ts');
  const raw = (await f.db.query(`SELECT id,"roundId",score,"reviewerMemberId" FROM "ImportedScore" WHERE "applicationId"=$1`, [ids.app])).rows.map(r => ({ ...r, round: { anonymousReview: false } }));
  const member = { id: ids.ownerMember, userId: ids.owner, clubId: ids.club, status: 'ACTIVE', isOwner: true, permissions: [], interviewOffices: ['PRESIDENT'] };
  const detail = pipelineDetailProjection({ id: ids.app, clubId: ids.club, studentId: ids.student, roundId: f.r2, status: 'INTERVIEWING', round: { id: f.r2, anonymousReview: false, applicantDisplay: {} }, evaluations: [], interviewAssignments: [], importedScores: raw, answers: [], bookings: [], student: { email: 's@virginia.edu', studentProfile: null } }, member);
  assert.equal(detail.importedScoreCount, 3); assert.equal('importedScores' in detail, false);
  // Someone who isn't interview leadership is told of none.
  assert.equal(pipelineDetailProjection({ id: ids.app, clubId: ids.club, studentId: ids.student, roundId: f.r2, status: 'INTERVIEWING', round: { id: f.r2, anonymousReview: false, applicantDisplay: {} }, evaluations: [], interviewAssignments: [], importedScores: raw, answers: [], bookings: [], student: { email: 's@virginia.edu', studentProfile: null } }, { ...member, isOwner: false, permissions: ['applications.review', 'applicants.identify'], interviewOffices: [] }).importedScoreCount, 0);
});

test('review screen list: interview leadership only, after their own review when they owe one, never their own application', async () => {
  const f = await seeded(), { ids } = f, scope = { clubId: ids.club, applicationId: ids.app, roundId: f.r2 };
  await f.moveTo(f.r2);
  await f.add(f.r2, 6, { thoughts: 'STRONG' });
  await f.assign(ids.panelMember, f.r2); await f.review_(ids.panelMember, f.r2, 7, 'own');
  f.h.as(ids.panel); await assert.rejects(f.kits.getImportedScores(scope), /Submit your own review/, 'a panelist gets the average, not this list');
  f.h.as(ids.scheduler); await assert.rejects(f.kits.getImportedScores(scope));
  // A leader who also sits on this panel sees nothing until they submit their own review.
  f.h.as(ids.owner); await f.assign(ids.ownerMember, f.r2);
  await assert.rejects(f.kits.getImportedScores(scope), /Submit your own review/);
  await f.review_(ids.ownerMember, f.r2, 8, 'mine');
  assert.equal((await f.kits.getImportedScores(scope)).entries.length, 1);
  // Stepped away from the applicant, or the applicant themselves: nothing.
  await f.db.query(`INSERT INTO "ApplicantRecusal"(id,"clubId","applicationId","memberId","createdById") VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), ids.club, ids.app, ids.ownerMember, ids.owner]);
  await assert.rejects(f.kits.getImportedScores(scope));
  await f.db.query(`DELETE FROM "ApplicantRecusal"`); await f.db.query(`UPDATE "Application" SET "studentId"=$1 WHERE id=$2`, [ids.owner, ids.app]);
  await assert.rejects(f.kits.getImportedScores(scope));
});

test('labels say how many were imported wherever people decide', () => {
  const s = load('lib/interview-review-summary.ts');
  assert.equal(s.reviewProgressLabel({ submitted: 2, required: 1, imported: 1 }), '1/1 reviews, 1 imported');
  assert.equal(s.reviewProgressLabel({ submitted: 1, required: 2 }), '1/2 reviews');
  const read = f => fs.readFileSync(f, 'utf8');
  assert.match(read('components/applicant-review/applicant-review-flow.tsx'), /· \{reviewProgressLabel\(app\.roundScore\)\}/);
  assert.match(read('components/applicant-review/applicant-board.tsx'), /score\.imported \? ` · \$\{score\.imported\} imported` : ""/);
  assert.match(read('components/views/leader-dashboard/live-applicant-views.tsx'), /!!summary\.imported && <span className="oc-dt-muted" aria-hidden="true"> · \{summary\.imported\} imported<\/span>/);
  const flow = read('components/applicant-review/applicant-review-flow.tsx');
  assert.match(flow, /importedCount > 0 && <ReviewSection[^>]*title="Imported scores" count=\{importedCount\}/);
});

test('voting: every view counts imported scores aloud; the projector leaves their final thoughts to the leader screen', async () => {
  const f = await seeded(), { ids } = f;
  await f.moveTo(f.r1); await f.review_(ids.peerMember, f.r1, 5, ''); await f.add(f.r1, 9, { name: 'Priya Alum', thoughts: 'EARLIER IMPORTED' });
  await f.moveTo(f.r2);
  await f.review_(ids.panelMember, f.r2, 8, 'OWN WORDS'); await f.add(f.r2, 6, { thoughts: 'IMPORTED WORDS' });
  const evidence = await f.voting(ids.owner, f.r2), { slideModel } = load('components/live-voting/slide-model.ts');
  const data = { applicationId: ids.app, roundId: f.r2, anonymous: false, visible: [], photo: null, sections: [{ field: 'name', items: ['Cara Diaz'] }], requestedFields: ['name', 'interviewScore', 'finalInterviewThoughts'], ...evidence };
  const leader = slideModel(data), projector = slideModel(data, { projector: true });
  for (const model of [leader, projector]) assert.equal(model.facts[0].meta[0], 'Average of 2 scored evaluations, 1 imported');
  const said = model => model.notes.flatMap(n => n.paragraphs.map(p => [p.text, p.meta ?? null]));
  assert.deepEqual(said(leader), [['IMPORTED WORDS', 'Alex Alumni (imported)'], ['OWN WORDS', null], ['EARLIER IMPORTED', 'Priya Alum (imported)']], 'the leader reads both, imported ones named');
  assert.deepEqual(said(projector), [['OWN WORDS', null], ['Imported final thoughts are on the leader screen only.', null]]);
  assert.doesNotMatch(JSON.stringify(projector), /IMPORTED WORDS|EARLIER IMPORTED|Alex|Priya/);
  // Only the projector component asks for the projector model; the setup preview uses the same component.
  const view = fs.readFileSync('components/live-voting/audience-slide.tsx', 'utf8');
  assert.match(view, /function AudienceApplicant[\s\S]*?slideModel\(data,\{projector:true\}\)/); assert.match(view, /function LeaderApplicant[\s\S]*?slideModel\(data\)/);
  // A voter who isn't interview leadership still gets the score and count, never the imported words.
  await f.assign(ids.peerMember, f.r2); await f.review_(ids.peerMember, f.r2, 7, 'PEER');
  const voter = await f.voting(ids.peer, f.r2);
  assert.equal(voter.interviewScore.current.imported, 1); assert.doesNotMatch(JSON.stringify(voter), /IMPORTED/);
});

test('review screen: a reviewer who joined after the import is named beside a score that may be theirs, or that was matched to them', () => {
  const { renderToStaticMarkup } = require('react-dom/server');
  const ts = require('typescript'), mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync('components/imported-scores.tsx', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'module', 'exports', code)(n => n === '@/components/ui/button' ? { Button: 'button' } : n === '@/lib/interview-review-summary' ? load('lib/interview-review-summary.ts') : n === '@/lib/action-result' ? { unwrapped: f => f } : n.startsWith('@/') ? {} : require(n), mod, mod.exports);
  const { ImportedScoreList } = mod.exports;
  const entry = { id: '1', roundName: 'R', reviewer: 'Zed Young', matched: true, superseded: true, score: 8, originalScore: 8, scale: 10, importedAt: new Date().toISOString() };
  const text = (extra, canRemove = true) => renderToStaticMarkup(require('react').createElement(ImportedScoreList, { entries: [{ ...entry, ...extra }], canRemove, removing: null, onRemove() {} })).replace(/<[^>]+>/g, ' ');
  assert.match(text({ byName: true }), /Not counted: this member reviewed them in OutClass\. They joined after this import and were matched by name\. If someone else gave this score, remove it/);
  // Matched by the sheet's email or the leader's answer: as before.
  assert.match(text({}), /Not counted: this member reviewed them in OutClass\./); assert.doesNotMatch(text({}), /matched by name/);
  const maybe = { reviewer: 'Z. Young', matched: false, superseded: false, mayBe: 'Zed Young' };
  assert.match(text(maybe), /Zed Young joined after this import and also reviewed them\. If this is their score, remove it so they count once\./);
  assert.doesNotMatch(text(maybe, false), /remove it/, 'nobody is told to do what they can’t');
});
