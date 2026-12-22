const { unwrapActions, refused } = require('./helpers/action-result.cjs');
// A question keeps the meaning it had when it was answered, on isolated native PostgreSQL with every
// migration, through the real server actions (club settings, application save and submit, the
// student's application read, the receipt read and the reviewer pipeline). Real Prisma, locks,
// triggers and constraints as the non-superuser runtime role; only request authentication is
// synthetic (tests/helpers/race-native.cjs).
// Run: node scripts/run-disposable-postgres.cjs security
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { databaseUrl, raceFixture } = require('./helpers/race-native.cjs');
const { schoolScope } = require('./helpers/school-scope.cjs');

const FORM_VERSION = /^fv1:[0-9a-f]{64}$/;

test('a question keeps the meaning it had when answered', { skip: !databaseUrl, timeout: 240000 }, async t => {
  let beforeCall = null;
  const beforeStatement = async ({ operation, args }) => {
    if (!beforeCall || !operation.startsWith('$')) return;
    if (!JSON.stringify(args).includes('outclass_save_application')) return;
    const run = beforeCall; beforeCall = null; await run();
  };
  const { operator, load, as, user, club } = await raceFixture(t, { roundTripMs: 0, beforeStatement, mocks: { '@/utils/school-scope': schoolScope() } });
  const settings = unwrapActions(load('actions/club-settings.ts'));
  const applications = unwrapActions(load('actions/applications.ts'));
  const crm = unwrapActions(load('actions/crm.ts'));
  await operator.school.upsert({ where: { id: 'school-uva' }, update: {}, create: { id: 'school-uva', key: 'uva', name: 'University of Virginia' } });

  const essay = (prompt, extra = {}) => ({ id: randomUUID(), prompt, type: 'ESSAY', required: true, wordLimit: null, characterLimit: null, options: [], showIf: null, ...extra });

  /** A club with an owner, a first round and the given questions saved through the real settings action. */
  async function setup(questions) {
    const c = await club({ applicationOpen: true });
    await operator.pipelineRound.create({ data: { clubId: c.id, name: 'Applied', order: 0 } });
    await operator.recruitmentCycle.create({ data: { clubId: c.id, name: 'Fall' } });
    const leader = await user('leader');
    await operator.clubMember.create({ data: { userId: leader.id, clubId: c.id, isOwner: true } });
    const student = await user('student');
    await operator.studentProfile.create({ data: { userId: student.id, firstName: 'Form', lastName: 'Version', computingId: student.email.split('@')[0], major: 'Economics', gradYear: 2028, phone: '+14345550123' } });
    const f = {
      club: c, leader, student,
      lead: fn => as(leader, fn),
      apply: fn => as(student, fn),
      /** Saves `items` as the club's questions, as the editor would, and returns the action's result. */
      async configure(items) {
        const current = await f.lead(() => settings.getApplicationSettings(c.id));
        return f.lead(() => settings.saveApplicationSettings({ clubId: c.id, version: current.applicationVersion, open: true, deadline: null, questions: items }));
      },
      /** The student's own read of this club's application (Applications page and form). */
      async mine() {
        const apps = await f.apply(() => applications.getStudentApplications());
        return apps.find(app => app.clubId === c.id);
      },
      stored: () => operator.application.findFirst({ where: { studentId: student.id, clubId: c.id }, include: { answers: true } }),
    };
    if (questions) await f.configure(questions);
    return f;
  }

  await t.test('editing an answered prompt creates a replacement question; an unanswered prompt is edited in place', async () => {
    const answered = essay('Why do you want to join?'), untouched = essay('Anything else?', { required: false });
    const f = await setup([answered, untouched]);
    await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [{ questionId: answered.id, response: 'To build things.' }] }));

    const result = await f.configure([{ ...answered, prompt: 'Why do you want to join, and what will you build?' }, { ...untouched, prompt: 'Anything else we should know?' }]);
    assert.ok(Array.isArray(result.questions), 'the settings save returns the saved questions, so the editor keeps their new ids');
    assert.match(result.formVersion ?? '', FORM_VERSION, 'the settings save returns the new form version');

    const original = await operator.applicationQuestion.findUnique({ where: { id: answered.id } });
    assert.equal(original.prompt, 'Why do you want to join?', 'the answered question keeps the prompt it was answered under');
    assert.ok(original.archivedAt, 'the answered question leaves the form');
    const replacement = await operator.applicationQuestion.findFirst({ where: { clubId: f.club.id, archivedAt: null, replacesId: answered.id } });
    assert.ok(replacement, 'a replacement question points at the question it replaces');
    assert.notEqual(replacement.id, answered.id);
    assert.equal(replacement.prompt, 'Why do you want to join, and what will you build?');
    assert.equal(replacement.type, 'ESSAY'); assert.equal(replacement.required, true); assert.equal(replacement.order, 0);
    assert.deepEqual(result.questions.map(q => q.id), [replacement.id, untouched.id], 'the editor gets the replacement id in place of the old one');

    const edited = await operator.applicationQuestion.findUnique({ where: { id: untouched.id } });
    assert.equal(edited.prompt, 'Anything else we should know?', 'a question nobody answered is edited in place');
    assert.equal(edited.archivedAt, null);

    const answers = await operator.applicationAnswer.findMany({ where: { questionId: answered.id } });
    assert.equal(answers.length, 1, 'the stored answer still belongs to the question it answered');

    // Saving again with the ids the action returned works; an editor still holding the old id is told to reload.
    const again = await f.configure(result.questions.map(q => ({ ...q, showIf: q.showIf ?? null, characterLimit: q.characterLimit ?? null })));
    assert.deepEqual(again.questions.map(q => q.id), [replacement.id, untouched.id]);
    const current = await f.lead(() => settings.getApplicationSettings(f.club.id));
    await refused(f.lead(() => settings.saveApplicationSettings({ clubId: f.club.id, version: current.applicationVersion, open: true, deadline: null, questions: [{ ...answered, prompt: 'Stale editor copy' }, untouched] })), /replaced|reload/i);
  });

  await t.test('a follow-up keeps pointing at a choice question that was replaced', async () => {
    const parent = { id: randomUUID(), prompt: 'Which team?', type: 'MULTIPLE_CHOICE', required: true, wordLimit: null, characterLimit: null, options: ['Design', 'Code'], showIf: null };
    const child = essay('Tell us about a design you made.', { showIf: { questionId: parent.id, anyOf: ['Design'] } });
    const f = await setup([parent, child]);
    await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [{ questionId: parent.id, response: 'Design' }] }));
    const result = await f.configure([{ ...parent, prompt: 'Which team would you join?' }, child]);
    const replacement = result.questions[0];
    assert.notEqual(replacement.id, parent.id);
    const savedChild = await operator.applicationQuestion.findUnique({ where: { id: child.id } });
    assert.equal(savedChild.showIf?.questionId, replacement.id, 'the follow-up now depends on the replacement');
  });

  await t.test('the database refuses changing what an answered question asks', async () => {
    const q = essay('Original prompt');
    const f = await setup([q]);
    await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [{ questionId: q.id, response: 'Answer' }] }));
    await assert.rejects(operator.applicationQuestion.update({ where: { id: q.id }, data: { prompt: 'Rewritten prompt' } }), /answer/i, 'a direct write cannot change an answered prompt');
    assert.equal((await operator.applicationQuestion.findUnique({ where: { id: q.id } })).prompt, 'Original prompt');
    const open = essay('Nobody answered this');
    await operator.applicationQuestion.create({ data: { id: open.id, clubId: f.club.id, prompt: open.prompt, type: 'ESSAY', required: false, order: 5 } });
    await operator.applicationQuestion.update({ where: { id: open.id }, data: { prompt: 'Still nobody answered this' } });
  });

  await t.test('save and submit carry the form version, and a stale one is refused with nothing written', async () => {
    const q = essay('Describe a project.');
    const f = await setup([q]);
    await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [{ questionId: q.id, response: 'Start' }] }));
    const form = await f.mine();
    assert.match(form.club.formVersion ?? '', FORM_VERSION, 'the student read names the form version on screen');
    const formVersion = form.club.formVersion;

    const saved = await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, formVersion, answers: [{ questionId: q.id, response: 'Draft on v1' }] }));
    assert.equal((await f.stored()).formVersion, formVersion, 'the draft records the form version it was saved against');
    assert.equal(saved.receipt.formVersion, formVersion, 'the receipt names the form version');

    // The leader rewrites the answered prompt: a replacement question and a new form version.
    const result = await f.configure([{ ...q, prompt: 'Describe a project you led.' }]);
    assert.notEqual(result.formVersion, formVersion);
    const before = await f.stored();
    await refused(f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, formVersion, answers: [{ questionId: q.id, response: 'Typed under the old prompt' }] })), /changed/i)
      .then(outcome => assert.equal(outcome.code, 'FORM_CHANGED'));
    await refused(f.apply(() => applications.submitApplication({ clubId: f.club.id, formVersion, answers: [{ questionId: result.questions[0].id, response: 'Typed under the old prompt' }] })), /changed/i)
      .then(outcome => assert.equal(outcome.code, 'FORM_CHANGED'));
    const after = await f.stored();
    assert.equal(after.status, 'DRAFTING'); assert.deepEqual(after.answers.map(a => a.response), before.answers.map(a => a.response), 'nothing was written');

    const submitted = await f.apply(() => applications.submitApplication({ clubId: f.club.id, formVersion: result.formVersion, answers: [{ questionId: result.questions[0].id, response: 'Answer to the new prompt' }] }));
    assert.equal(submitted.receipt.formVersion, result.formVersion);
    assert.equal((await f.stored()).formVersion, result.formVersion, 'the submission records the form version it was submitted against');
  });

  await t.test('a prompt edited between the early read and the one-statement save is not saved under the old meaning', async () => {
    const q = essay('First prompt');
    const f = await setup([q]);
    const form = await f.mine() ?? { club: {} };
    // Nobody has answered yet, so the leader's edit is in place; it lands after the action's early read.
    const formVersion = form.club.formVersion ?? (await f.lead(() => settings.getApplicationSettings(f.club.id))).formVersion;
    assert.match(formVersion ?? '', FORM_VERSION);
    beforeCall = () => operator.applicationQuestion.update({ where: { id: q.id }, data: { prompt: 'A different question' } });
    await refused(f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, formVersion, answers: [{ questionId: q.id, response: 'Answered under the first prompt' }] })), /changed/i)
      .then(outcome => assert.equal(outcome.code, 'FORM_CHANGED'));
    assert.equal(beforeCall, null, 'the edit ran before the statement');
    assert.equal(await operator.applicationAnswer.count({ where: { questionId: q.id } }), 0, 'no answer was stored under the changed prompt');
  });

  await t.test('an outdated draft gets a comparison before resubmitting', async () => {
    const q = essay('What is your favorite class?'), kept = essay('Your major?', { required: false });
    const f = await setup([q, kept]);
    await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [{ questionId: q.id, response: 'Physics 1425' }, { questionId: kept.id, response: 'Physics' }] }));
    const result = await f.configure([{ ...q, prompt: 'What class changed how you think?' }, kept]);
    const replacement = result.questions[0];

    const draft = await f.mine();
    assert.equal(draft.status, 'DRAFTING');
    assert.notEqual(draft.formVersion, draft.club.formVersion, 'the draft is marked as saved against an older form');
    assert.deepEqual(draft.club.questions.map(x => x.id), [replacement.id, kept.id], 'the form shows only the current questions');
    assert.deepEqual(draft.formChanges, [{
      kind: 'replaced',
      previous: { questionId: q.id, prompt: 'What is your favorite class?', response: 'Physics 1425' },
      current: { questionId: replacement.id, prompt: 'What class changed how you think?' },
    }], 'the comparison shows the old prompt, the student\'s answer and the new prompt');
    assert.equal((await f.stored()).answers.length, 2, 'reading the comparison drops nothing');
  });

  await t.test('the old receipt and the reviewer view keep the original prompt', async () => {
    const q = essay('Why us?');
    const skipped = essay('Anything else?', { required: false });
    const f = await setup([q, skipped]);
    const submitted = await f.apply(() => applications.submitApplication({ clubId: f.club.id, answers: [{ questionId: q.id, response: 'Because of the people.' }] }));
    const receipt = await f.apply(() => applications.getApplicationReceipt({ clubId: f.club.id }));
    await f.configure([{ ...q, prompt: 'Why this club and not another?' }, skipped]);

    const later = await f.apply(() => applications.getApplicationReceipt({ clubId: f.club.id }));
    assert.equal(later.receipt.digest, submitted.receipt.digest, 'the receipt still proves the same stored answers');
    assert.equal(later.receipt.formVersion, receipt.receipt.formVersion, 'the receipt still names the form it was submitted on');
    assert.match(later.receipt.formVersion ?? '', FORM_VERSION);

    const mine = await f.mine();
    const shown = mine.club.questions.find(x => x.id === q.id);
    assert.equal(shown?.prompt, 'Why us?', 'the student sees the prompt they answered');
    assert.deepEqual(mine.club.questions.map(x => x.id), [q.id, skipped.id], 'the submitted responses list the question answered, not its unanswered replacement, and still the optional question left blank');

    const pipeline = await f.lead(() => crm.getClubPipeline(f.club.id));
    const app = pipeline.applications.find(a => a.id === submitted.applicationId);
    assert.ok(app, 'the reviewer sees the application');
    assert.deepEqual(app.answers.map(a => [a.question.prompt, a.response]), [['Why us?', 'Because of the people.']], 'reviewers see the prompt the applicant answered');
  });

  await t.test('saving the draft again keeps the earlier answer until the student submits', async () => {
    const q = essay('What is your favorite class?'), kept = essay('Your major?', { required: false });
    const f = await setup([q, kept]);
    await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [{ questionId: q.id, response: 'Physics 1425' }, { questionId: kept.id, response: 'Physics' }] }));
    const result = await f.configure([{ ...q, prompt: 'What class changed how you think?' }, kept]);
    const replacement = result.questions[0];

    // The reloaded form shows only the current questions' answers, and saves only those.
    const opened = await f.mine();
    assert.deepEqual(opened.answers.map(a => a.questionId).sort(), [kept.id], 'the draft lists answers to the current questions only');
    const formVersion = opened.club.formVersion;
    // Both the one-statement path and the interactive fallback must keep it: one save each way.
    for (const response of ['Physics and math', 'Physics, math and art']) {
      if (response !== 'Physics and math') process.env.OUTCLASS_APPLY_SINGLE_STATEMENT = 'off';
      const saved = await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, formVersion, answers: [{ questionId: replacement.id, response: '' }, { questionId: kept.id, response }] }));
      assert.equal(saved.receipt.formVersion, formVersion);
      const stored = (await f.stored()).answers.map(a => [a.questionId, a.response]).sort();
      assert.deepEqual(stored, [[kept.id, response], [q.id, 'Physics 1425'], [replacement.id, '']].sort(), 'the earlier answer is still stored');
      const draft = await f.mine();
      assert.equal(draft.formChanges.length, 1, 'the comparison is still shown');
      assert.equal(draft.formChanges[0].previous.response, 'Physics 1425');
      const receipt = await f.apply(() => applications.getApplicationReceipt({ clubId: f.club.id }));
      assert.equal(receipt.receipt.digest, saved.receipt.digest, 'the draft receipt covers the answers the form shows');
      delete process.env.OUTCLASS_APPLY_SINGLE_STATEMENT;
    }

    // Submitting answers the current form; the earlier answer is not part of the submission.
    const submitted = await f.apply(() => applications.submitApplication({ clubId: f.club.id, formVersion, answers: [{ questionId: replacement.id, response: 'Linear algebra' }, { questionId: kept.id, response: 'Physics' }] }));
    const after = (await f.stored()).answers.map(a => [a.questionId, a.response]).sort();
    assert.deepEqual(after, [[kept.id, 'Physics'], [replacement.id, 'Linear algebra']].sort(), 'the submission holds exactly the answers the student submitted');
    const receipt = await f.apply(() => applications.getApplicationReceipt({ clubId: f.club.id }));
    assert.equal(receipt.receipt.digest, submitted.receipt.digest);
  });

  await t.test('a replacement and an edit stay inside one club', async () => {
    const mine = essay('Ours?'), theirs = essay('Theirs?');
    const a = await setup([mine]);
    const b = await setup([theirs]);
    await assert.rejects(
      operator.applicationQuestion.create({ data: { clubId: a.club.id, prompt: 'Borrowed', type: 'ESSAY', order: 5, replacesId: theirs.id } }),
      /same club/i, 'a replacement cannot name another club\'s question');
    await refused(a.configure([mine, { ...theirs, prompt: 'Taken over' }]), /replaced or removed|reload/i);
    assert.equal((await operator.applicationQuestion.findUniqueOrThrow({ where: { id: theirs.id } })).prompt, 'Theirs?', 'the other club\'s question is untouched');
    assert.equal(await operator.applicationQuestion.count({ where: { clubId: a.club.id } }), 1, 'nothing was added to this club');
    void b;
  });

  await t.test('only the trigger runs the answered-question guard', async () => {
    const rows = await operator.$queryRawUnsafe(`SELECT r AS role, has_function_privilege(r, 'public.outclass_answered_question_guard()', 'EXECUTE') AS allowed FROM unnest(ARRAY['anon','authenticated']) r`);
    assert.deepEqual(Object.fromEntries(rows.map(r => [r.role, r.allowed])), { anon: false, authenticated: false });
  });

  await t.test('the database refuses changing the type, options or club of an answered question', async () => {
    const q = essay('Pick one', { type: 'MULTIPLE_CHOICE', options: ['A', 'B'] });
    const f = await setup([q]);
    const other = await club({ applicationOpen: true });
    await f.apply(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [{ questionId: q.id, response: 'A' }] }));
    for (const data of [{ type: 'ESSAY' }, { options: ['A', 'C'] }, { clubId: other.id }])
      await assert.rejects(operator.applicationQuestion.update({ where: { id: q.id }, data }), /answered question/i, `changing ${Object.keys(data)[0]} is refused`);
  });
});
