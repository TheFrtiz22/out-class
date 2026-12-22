const { unwrapActions } = require('./helpers/action-result.cjs');
// The one-statement application save (public.outclass_save_application, migration
// 20261130120000) on isolated native PostgreSQL through the real submitApplication and
// saveApplicationDraft: real Prisma, locks, triggers and the partial unique index. Changes made
// between the action's early read and the statement exercise the function's own re-checks.
// Run: node scripts/run-disposable-postgres.cjs security
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { databaseUrl, raceFixture } = require('./helpers/race-native.cjs');
const { schoolScope } = require('./helpers/school-scope.cjs');

const SIGNATURE = 'public.outclass_save_application(text,text,text,boolean,timestamp with time zone,text,text,text,text,text,boolean,text,text,text)';
const MIGRATION = require('node:fs').readFileSync(require('node:path').join(__dirname, '../prisma/migrations/20261130120000_application_single_statement_save/migration.sql'), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('application saves run as one statement with the interactive path\'s refusals and triggers', { skip: !databaseUrl, timeout: 180000 }, async t => {
  // Each test arms `beforeCall` to change the database just before the statement runs.
  let beforeCall = null;
  const statements = [];
  const beforeStatement = async ({ operation, args }) => {
    const text = operation.startsWith('$') ? JSON.stringify(args) : '';
    statements.push({ operation, text });
    if (text.includes('outclass_save_application') && beforeCall) { const run = beforeCall; beforeCall = null; await run(); }
  };
  const { operator, load, as, race, user, club } = await raceFixture(t, { roundTripMs: 6, beforeStatement, mocks: { '@/utils/school-scope': schoolScope() } });
  const applications = unwrapActions(load('actions/applications.ts'));
  const [{ installed }] = await operator.$queryRawUnsafe(`SELECT to_regprocedure('${SIGNATURE}') IS NOT NULL AS installed`);
  assert.equal(installed, true, 'migration 20261130120000 is applied');
  await operator.school.upsert({ where: { id: 'school-uva' }, update: {}, create: { id: 'school-uva', key: 'uva', name: 'University of Virginia' } });

  async function setup(clubData = {}) {
    const c = await club({ applicationOpen: true, ...clubData });
    const round = await operator.pipelineRound.create({ data: { clubId: c.id, name: 'Applied', order: 0 } });
    const question = await operator.applicationQuestion.create({ data: { clubId: c.id, prompt: 'Why?', type: 'ESSAY', required: true, order: 0 } });
    const cycle = await operator.recruitmentCycle.create({ data: { clubId: c.id, name: 'Fall' } });
    const student = await user('student');
    await operator.studentProfile.create({ data: { userId: student.id, firstName: 'One', lastName: 'Statement', computingId: student.email.split('@')[0], major: 'Economics', gradYear: 2028, phone: '+14345550123' } });
    const input = response => ({ clubId: c.id, answers: [{ questionId: question.id, response }] });
    return { club: c, round, question, cycle, student, input, call: fn => as(student, fn) };
  }
  /** Runs `fn` and reports whether the statement wrote (no interactive transaction ran). */
  async function track(fn) {
    statements.length = 0;
    const result = await fn().then(value => ({ ok: true, value }), error => ({ ok: false, error: String(error?.message || error), refused: error?.refused === true, code: error?.code }));
    const statement = statements.some(s => s.text.includes('outclass_save_application'));
    const interactive = statements.some(s => /FOR UPDATE/.test(s.text));
    return { ...result, statement, interactive };
  }
  const notifications = studentId => operator.userNotification.findMany({ where: { userId: studentId, eventKey: { startsWith: 'application:' } } });

  await t.test('draft, then submit: one statement each, same rows, triggers and cycle as the interactive path', async () => {
    const f = await setup();
    const draft = await track(() => f.call(() => applications.saveApplicationDraft(f.input('First'))));
    assert.ok(draft.ok, JSON.stringify(draft)); assert.equal(draft.statement, true); assert.equal(draft.interactive, false);
    let app = await operator.application.findUnique({ where: { id: draft.value.applicationId }, include: { answers: true } });
    assert.equal(app.status, 'DRAFTING'); assert.equal(app.submittedAt, null); assert.equal(app.recruitmentCycleId, null); assert.equal(app.roundId, f.round.id);
    assert.deepEqual(app.answers.map(a => a.response), ['First']);
    assert.equal((await notifications(f.student.id)).length, 0, 'a draft notifies no one');

    const submit = await track(() => f.call(() => applications.submitApplication(f.input('Final'))));
    assert.ok(submit.ok, JSON.stringify(submit)); assert.equal(submit.statement, true); assert.equal(submit.interactive, false);
    assert.equal(submit.value.applicationId, draft.value.applicationId);
    app = await operator.application.findUnique({ where: { id: draft.value.applicationId }, include: { answers: true } });
    assert.equal(app.status, 'SUBMITTED'); assert.ok(app.submittedAt); assert.equal(app.recruitmentCycleId, f.cycle.id);
    assert.equal(app.decisionStateRevision, 1, 'the BEFORE UPDATE revision trigger ran once');
    assert.deepEqual(app.answers.map(a => a.response), ['Final'], 'answers are replaced, not appended');

    // Parity with the interactive path: same notification and outbox rows for an identical submit.
    const g = await setup();
    process.env.OUTCLASS_APPLY_SINGLE_STATEMENT = 'off';
    try {
      const legacy = await track(() => g.call(() => applications.submitApplication(g.input('Final'))));
      assert.ok(legacy.ok); assert.equal(legacy.statement, false); assert.equal(legacy.interactive, true);
    } finally { delete process.env.OUTCLASS_APPLY_SINGLE_STATEMENT; }
    const fast = await notifications(f.student.id), slow = await notifications(g.student.id);
    assert.equal(fast.length, 1, 'exactly one submit notification');
    assert.equal(slow.length, 1);
    for (const key of ['type', 'title', 'body', 'href']) assert.equal(fast[0][key], slow[0][key]);
    const outbox = await operator.$queryRaw`SELECT count(*)::int AS n FROM "NotificationEmailOutbox" WHERE "notificationId" = ${fast[0].id}`;
    const legacyOutbox = await operator.$queryRaw`SELECT count(*)::int AS n FROM "NotificationEmailOutbox" WHERE "notificationId" = ${slow[0].id}`;
    assert.equal(outbox[0].n, legacyOutbox[0].n, 'the email outbox trigger ran the same way'); assert.ok(outbox[0].n <= 1);
  });

  await t.test('identical answers keep their rows; changed answers replace them', async () => {
    const f = await setup();
    const first = await f.call(() => applications.saveApplicationDraft(f.input('Same')));
    const before = await operator.applicationAnswer.findMany({ where: { applicationId: first.applicationId } });
    await f.call(() => applications.saveApplicationDraft(f.input('Same')));
    const after = await operator.applicationAnswer.findMany({ where: { applicationId: first.applicationId } });
    assert.deepEqual(after.map(a => a.id), before.map(a => a.id));
    await f.call(() => applications.saveApplicationDraft({ clubId: f.club.id, answers: [] }));
    assert.equal(await operator.applicationAnswer.count({ where: { applicationId: first.applicationId } }), 0);
  });

  await t.test('re-submit is refused with the interactive wording and code, without a transaction', async () => {
    const f = await setup();
    await f.call(() => applications.submitApplication(f.input('Once')));
    for (const action of ['submitApplication', 'saveApplicationDraft']) {
      const again = await track(() => f.call(() => applications[action](f.input('Twice'))));
      assert.equal(again.ok, false); assert.equal(again.refused, true); assert.equal(again.code, 'ACTION_REFUSED');
      assert.match(again.error, /already been submitted/); assert.equal(again.statement, true); assert.equal(again.interactive, false);
    }
    const rows = await operator.application.findMany({ where: { studentId: f.student.id }, include: { answers: true } });
    assert.equal(rows.length, 1); assert.deepEqual(rows[0].answers.map(a => a.response), ['Once']);
    assert.equal((await notifications(f.student.id)).length, 1);
  });

  await t.test('concurrent double submits from one student create exactly one application and one notification', async () => {
    for (const withDraft of [false, true]) {
      const f = await setup();
      if (withDraft) await f.call(() => applications.saveApplicationDraft(f.input('Draft')));
      const results = await race(...Array.from({ length: 4 }, () => [f.student, () => applications.submitApplication(f.input('Same'))]));
      assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
      for (const r of results.filter(r => !r.ok)) { assert.match(r.error, /already been submitted/); assert.equal(r.code, 'ACTION_REFUSED'); }
      const rows = await operator.application.findMany({ where: { studentId: f.student.id, clubId: f.club.id }, include: { answers: true } });
      assert.equal(rows.length, 1); assert.equal(rows[0].status, 'SUBMITTED'); assert.equal(rows[0].answers.length, 1);
      assert.equal((await notifications(f.student.id)).length, 1);
    }
  });

  await t.test('state that changes between the early read and the locks is decided under the locks', async () => {
    // Closed, past deadline, suspended, or submitted by another tab: refused by the statement itself.
    const cases = [
      ['closed', c => operator.club.update({ where: { id: c.id }, data: { applicationOpen: false } }), /Applications are closed/, 'ACTION_REFUSED'],
      ['deadline', c => operator.club.update({ where: { id: c.id }, data: { applicationDeadline: new Date(Date.now() - 1000) } }), /Applications are closed/, 'ACTION_REFUSED'],
      ['suspended', c => operator.club.update({ where: { id: c.id }, data: { suspendedAt: new Date() } }), /club is suspended/, 'CLUB_SUSPENDED'],
    ];
    for (const [label, change, message, code] of cases) {
      const f = await setup();
      await f.call(() => applications.saveApplicationDraft(f.input('Draft')));
      beforeCall = () => change(f.club);
      const result = await track(() => f.call(() => applications.submitApplication(f.input('Final'))));
      assert.equal(result.ok, false, label); assert.match(result.error, message, label); assert.equal(result.code, code, label);
      assert.equal(result.statement, true, label); assert.equal(result.interactive, false, label);
      const app = await operator.application.findFirst({ where: { studentId: f.student.id }, include: { answers: true } });
      assert.equal(app.status, 'DRAFTING', label); assert.deepEqual(app.answers.map(a => a.response), ['Draft'], `${label}: nothing written`);
    }
    // A draft save after closing still saves (only submission is held).
    const d = await setup();
    beforeCall = () => operator.club.update({ where: { id: d.club.id }, data: { applicationOpen: false } });
    assert.ok((await track(() => d.call(() => applications.saveApplicationDraft(d.input('Kept'))))).ok);

    // A deadline that passes while the save waits between its early read and the statement: the
    // function judges it by the database clock after the locks, as the interactive path would.
    const late = await setup();
    await late.call(() => applications.saveApplicationDraft(late.input('Draft')));
    await operator.club.update({ where: { id: late.club.id }, data: { applicationDeadline: new Date(Date.now() + 300) } });
    beforeCall = () => sleep(500);
    const missed = await track(() => late.call(() => applications.submitApplication(late.input('Final'))));
    assert.equal(missed.ok, false); assert.match(missed.error, /Applications are closed/); assert.equal(missed.statement, true); assert.equal(missed.interactive, false);
    const kept = await operator.application.findFirst({ where: { studentId: late.student.id }, include: { answers: true } });
    assert.equal(kept.status, 'DRAFTING'); assert.equal(kept.submittedAt, null); assert.deepEqual(kept.answers.map(a => a.response), ['Draft'], 'nothing written');

    const s = await setup();
    await s.call(() => applications.saveApplicationDraft(s.input('Draft')));
    beforeCall = () => operator.application.updateMany({ where: { studentId: s.student.id }, data: { status: 'SUBMITTED', submittedAt: new Date() } });
    const raced = await track(() => s.call(() => applications.saveApplicationDraft(s.input('Late'))));
    assert.equal(raced.ok, false); assert.match(raced.error, /already been submitted/); assert.equal(raced.interactive, false);
  });

  await t.test('the server clock decides at the deadline: one second before, at and after closing, and after a lock wait', async () => {
    const statementLib = load('utils/application-statement.ts');
    const { applicationAvailability } = load('lib/club-settings.ts');
    const { applicationFormVersion } = load('lib/application-form-version.ts');
    const second = 1000;
    // The interactive path's rule (actions/applications.ts prepareApplication): open strictly before the deadline.
    const deadline = new Date(Date.now() + 60 * second);
    assert.equal(applicationAvailability({ applicationOpen: true, applicationDeadline: deadline }, new Date(+deadline - second)), true, 'interactive: one second before');
    assert.equal(applicationAvailability({ applicationOpen: true, applicationDeadline: deadline }, new Date(+deadline)), false, 'interactive: at closing');
    assert.equal(applicationAvailability({ applicationOpen: true, applicationDeadline: deadline }, new Date(+deadline + second)), false, 'interactive: one second after');

    // The statement's rule, with the server's clock reading given as p_now (the database clock is earlier here,
    // so the given reading decides): one second before writes, at and after closing refuse and write nothing.
    const statementInput = async (f, now) => {
      const draft = await operator.application.findFirst({ where: { studentId: f.student.id, clubId: f.club.id } });
      const questions = [{ id: f.question.id, prompt: f.question.prompt, type: f.question.type, required: f.question.required, options: f.question.options, wordLimit: f.question.wordLimit, characterLimit: f.question.characterLimit ?? null, showIf: f.question.showIf ?? null }];
      return {
        studentId: f.student.id, clubId: f.club.id, schoolId: f.club.schoolId, submit: true, now,
        testRequirement: f.club.testRequirement, profile: { alumni: false, phone: '+14345550123', sat: null, act: null },
        questions,
        roundId: f.round.id, applicationId: draft.id, checkCycle: true, cycleId: f.cycle.id, expectedAnswers: null,
        answers: [{ questionId: f.question.id, response: 'Final' }],
        formVersion: applicationFormVersion(questions),
      };
    };
    for (const [label, delta, accepted] of [['one second before', -second, true], ['at closing', 0, false], ['one second after', second, false]]) {
      const f = await setup({ applicationDeadline: new Date(Date.now() + 60 * second) });
      await f.call(() => applications.saveApplicationDraft(f.input('Draft')));
      const at = new Date(+f.club.applicationDeadline + delta);
      const outcome = await statementLib.runApplicationStatement(operator, await statementInput(f, at)).then(value => ({ ok: true, value }), error => ({ ok: false, error: String(error?.message || error) }));
      const app = await operator.application.findFirst({ where: { studentId: f.student.id }, include: { answers: true } });
      if (accepted) {
        assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`); assert.equal(outcome.value.kind, 'written', `${label}: ${JSON.stringify(outcome.value)}`);
        assert.equal(app.status, 'SUBMITTED', label); assert.deepEqual(app.answers.map(a => a.response), ['Final'], label);
      } else {
        assert.equal(outcome.ok, false, label); assert.match(outcome.error, /Applications are closed/, label);
        assert.equal(app.status, 'DRAFTING', label); assert.deepEqual(app.answers.map(a => a.response), ['Draft'], `${label}: nothing written`);
      }
    }

    // A submit sent before closing that waits on a lock (a leader's change to the club holds it) until after
    // closing is decided by the server's clock once it holds the lock: refused, nothing written, on both paths.
    // A control with a later deadline shows the same wait alone does not refuse it.
    const holdClub = clubId => {
      let taken; const ready = new Promise(resolve => { taken = resolve; });
      const done = operator.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Club" WHERE id = ${clubId} FOR UPDATE`;
        taken(); await sleep(2000);
      }, { timeout: 10000, maxWait: 5000 });
      return { ready, done };
    };
    for (const [path, statementOff] of [['one statement', false], ['interactive', true]]) {
      for (const [label, closesIn, accepted] of [['closes during the wait', 800, false], ['control: closes later', 60 * second, true]]) {
        const f = await setup();
        await f.call(() => applications.saveApplicationDraft(f.input('Draft')));
        await operator.club.update({ where: { id: f.club.id }, data: { applicationDeadline: new Date(Date.now() + closesIn) } });
        const lock = holdClub(f.club.id);
        await lock.ready;
        if (statementOff) process.env.OUTCLASS_APPLY_SINGLE_STATEMENT = 'off';
        let result; const started = Date.now();
        try { result = await track(() => f.call(() => applications.submitApplication(f.input('Final')))); } finally { delete process.env.OUTCLASS_APPLY_SINGLE_STATEMENT; }
        await lock.done;
        const app = await operator.application.findFirst({ where: { studentId: f.student.id }, include: { answers: true } });
        const name = `${path}, ${label}`;
        // The submit really waited on the lock (an early refusal before closing would prove nothing), on the path named.
        assert.ok(Date.now() - started >= 1200, `${name}: waited ${Date.now() - started} ms`);
        assert.equal(statementOff ? result.interactive : result.statement, true, `${name}: ran on the ${path} path`);
        if (accepted) {
          assert.equal(result.ok, true, `${name}: ${JSON.stringify(result)}`);
          assert.equal(app.status, 'SUBMITTED', name);
        } else {
          assert.equal(result.ok, false, name); assert.match(result.error, /Applications are closed/, name);
          assert.equal(app.status, 'DRAFTING', name); assert.equal(app.submittedAt, null, name);
          assert.deepEqual(app.answers.map(a => a.response), ['Draft'], `${name}: nothing written`);
        }
      }
    }
  });

  await t.test('a changed input hands the save to the interactive path, which decides it as before', async () => {
    // A required question added after the early read: the statement reports STALE, writes nothing,
    // and the interactive path refuses the submit for the missing answer.
    const f = await setup();
    await f.call(() => applications.saveApplicationDraft(f.input('Draft')));
    beforeCall = () => operator.applicationQuestion.create({ data: { clubId: f.club.id, prompt: 'New', type: 'ESSAY', required: true, order: 1 } });
    const stale = await track(() => f.call(() => applications.submitApplication(f.input('Final'))));
    assert.equal(stale.ok, false); assert.match(stale.error, /needs a response before you submit/);
    assert.equal(stale.statement, true); assert.equal(stale.interactive, true);
    assert.equal((await operator.application.findFirst({ where: { studentId: f.student.id } })).status, 'DRAFTING');

    // Another tab saved different answers after this tab's early other-tab check.
    const g = await setup();
    await g.call(() => applications.saveApplicationDraft(g.input('Mine')));
    beforeCall = async () => {
      const app = await operator.application.findFirst({ where: { studentId: g.student.id } });
      await operator.applicationAnswer.updateMany({ where: { applicationId: app.id }, data: { response: 'Other tab' } });
    };
    const key = JSON.stringify([[g.question.id, 'Mine']]);
    const tab = await track(() => g.call(() => applications.saveApplicationDraft({ ...g.input('Mine, edited'), expectedAnswers: key })));
    assert.equal(tab.ok, false); assert.match(tab.error, /changed in another tab/); assert.equal(tab.interactive, true);

    // The student's profile phone removed after the early read: the interactive path refuses.
    const h = await setup();
    beforeCall = () => operator.studentProfile.update({ where: { userId: h.student.id }, data: { phone: null } });
    const phone = await track(() => h.call(() => applications.submitApplication(h.input('Final'))));
    assert.equal(phone.ok, false); assert.equal(phone.interactive, true);
    assert.equal(await operator.application.count({ where: { studentId: h.student.id } }), 0);
  });

  await t.test('a rejection recorded in this cycle after the early read is decided by the interactive path', async () => {
    const f = await setup();
    const old = await operator.recruitmentCycle.create({ data: { clubId: f.club.id, name: 'Spring', archivedAt: new Date() } });
    const rejected = await operator.application.create({ data: { studentId: f.student.id, clubId: f.club.id, roundId: f.round.id, status: 'REJECTED', submittedAt: new Date(Date.now() - 86400000), recruitmentCycleId: old.id } });
    beforeCall = () => operator.application.update({ where: { id: rejected.id }, data: { recruitmentCycleId: f.cycle.id } });
    const again = await track(() => f.call(() => applications.submitApplication(f.input('Again'))));
    assert.equal(again.ok, false); assert.match(again.error, /again in its next recruitment cycle/); assert.equal(again.interactive, true);
    assert.equal(await operator.application.count({ where: { studentId: f.student.id } }), 1);
  });

  await t.test('a lone UTF-16 surrogate or U+0000 in an answer fails on both paths and stores nothing', async () => {
    for (const bad of ['a\uD800b', 'a\u0000b']) {
      const f = await setup(), g = await setup();
      const fast = await track(() => f.call(() => applications.saveApplicationDraft(f.input(bad))));
      process.env.OUTCLASS_APPLY_SINGLE_STATEMENT = 'off';
      let slow;
      try { slow = await track(() => g.call(() => applications.saveApplicationDraft(g.input(bad)))); } finally { delete process.env.OUTCLASS_APPLY_SINGLE_STATEMENT; }
      assert.equal(fast.ok, false, JSON.stringify(bad)); assert.equal(slow.ok, false, JSON.stringify(bad));
      assert.equal(fast.refused, false); assert.equal(slow.refused, false);
      assert.equal(await operator.application.count({ where: { studentId: { in: [f.student.id, g.student.id] } } }), 0);
    }
  });

  await t.test('the migration aborts when a browser role or PUBLIC can still execute the function', async () => {
    const grants = /DO \$grants\$[\s\S]*?END \$grants\$;/.exec(MIGRATION)[0];
    await operator.$executeRawUnsafe(grants); // clean state: passes
    await operator.$executeRawUnsafe(`DROP ROLE IF EXISTS outclass_test_grantor`);
    await operator.$executeRawUnsafe(`CREATE ROLE outclass_test_grantor`);
    try {
      await operator.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION ${SIGNATURE} TO outclass_test_grantor WITH GRANT OPTION`);
      for (const grantee of ['authenticated', 'PUBLIC']) {
        // A grant made by another grantor survives the migration's revokes.
        await operator.$transaction([operator.$executeRawUnsafe(`SET LOCAL ROLE outclass_test_grantor`), operator.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION ${SIGNATURE} TO ${grantee}`)]);
        await assert.rejects(operator.$executeRawUnsafe(grants), new RegExp(`still executable by ${grantee}`), grantee);
        await operator.$transaction([operator.$executeRawUnsafe(`SET LOCAL ROLE outclass_test_grantor`), operator.$executeRawUnsafe(`REVOKE EXECUTE ON FUNCTION ${SIGNATURE} FROM ${grantee}`)]);
      }
      await operator.$executeRawUnsafe(grants);
    } finally {
      await operator.$executeRawUnsafe(`REVOKE ALL ON FUNCTION ${SIGNATURE} FROM outclass_test_grantor CASCADE`);
      await operator.$executeRawUnsafe(`DROP ROLE outclass_test_grantor`);
    }
  });

  await t.test('only the server runtime role may execute the function', async () => {
    const rows = await operator.$queryRawUnsafe(`SELECT r AS role, has_function_privilege(r, '${SIGNATURE}', 'EXECUTE') AS allowed FROM unnest(ARRAY['anon','authenticated','outclass_production_app']) r`);
    assert.deepEqual(Object.fromEntries(rows.map(r => [r.role, r.allowed])), { anon: false, authenticated: false, outclass_production_app: true });
    const [{ definer, config }] = await operator.$queryRawUnsafe(`SELECT prosecdef AS definer, array_to_string(proconfig, ',') AS config FROM pg_proc WHERE oid = to_regprocedure('${SIGNATURE}')`);
    assert.equal(definer, false, 'SECURITY INVOKER');
    assert.match(config, /lock_timeout=3s/); assert.match(config, /search_path=pg_catalog, public/);
  });
});
