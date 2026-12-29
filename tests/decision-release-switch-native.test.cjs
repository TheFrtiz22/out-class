// Decision release switch (lib/decision-release.ts, docs/decision-release.md) on the disposable
// native PostgreSQL of the security runner (scripts/run-disposable-postgres.cjs security). With the
// switch off, every release path refuses, changes nothing a student can see and says why: Decide ›
// Send, scheduling a send, the scheduled-communications cron route, live-room Send, the
// mobile API, a direct decision and a platform-admin decision. With it on, the same calls publish.
// Release is on by default, so this suite sets the value explicitly for each phase and restores it.
// Synthetic users at a reserved domain only; never inherits DATABASE_URL or connects to a hosted project.
const { unwrapActions } = require('./helpers/action-result.cjs');
const { decisionPublicationGuard: guard } = require('./helpers/communications-loader.cjs').loader({})('lib/decision-publication-guard.ts');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const databaseUrl = process.env.OUTCLASS_SECURITY_TEST_DATABASE_URL;
const results = [];
const caps = ['recruitment.manage', 'applications.review', 'applicants.identify', 'interviews.manage', 'members.manage',
  'decisions.vote', 'decisions.start', 'decisions.manage', 'decisions.finish', 'decisions.publish'];

function loader(mocks) {
  const cache = new Map();
  function load(file) {
    file = path.resolve(file);
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    new Function('require', 'module', 'exports', code)(name => name in mocks ? mocks[name] : name.startsWith('@/') ? load(name.slice(2) + '.ts') : name.startsWith('.') ? load(path.resolve(path.dirname(file), name) + '.ts') : require(name), mod, mod.exports);
    return mod.exports;
  }
  return load;
}

test('decision release switch: every release path refuses while off and publishes while on', { skip: !databaseUrl, timeout: 300000 }, async t => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, '/outclass_security_test', 'Requires the disposable security fixture database');
  const previousSwitch = process.env.OUTCLASS_DECISION_RELEASE_ENABLED, previousCron = process.env.CRON_SECRET;
  t.after(() => { for (const [k, v] of [['OUTCLASS_DECISION_RELEASE_ENABLED', previousSwitch], ['CRON_SECRET', previousCron]]) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  process.env.OUTCLASS_DECISION_RELEASE_ENABLED = 'false';
  process.env.CRON_SECRET = 'disposable-' + randomUUID();
  const { PrismaClient } = require('@prisma/client');
  const operator = new PrismaClient({ datasourceUrl: databaseUrl });
  const runtime = new URL(databaseUrl); runtime.username = 'outclass_production_app';
  const db = new PrismaClient({ datasourceUrl: runtime.toString() });
  t.after(async () => { await db.$disconnect(); await operator.$disconnect(); });
  class Client { constructor() { return db; } }
  const request = new AsyncLocalStorage();
  let hasPermission;
  const mocks = {
    '@prisma/client': { ...require('@prisma/client'), PrismaClient: Client },
    'next/headers': { cookies: async () => ({ has: () => false, get: () => undefined, getAll: () => [] }), headers: async () => new Headers() },
    'next/cache': { revalidatePath() {}, revalidateTag() {}, unstable_cache: fn => fn },
    'next/server': { after() {} },
    'server-only': {},
    '@/utils/auth': {
      requireAuth: async () => { const user = request.getStore(); if (!user) throw Error('Unauthenticated'); return { user }; },
      getSessionUser: async () => request.getStore() ?? null,
      requireClubPermission: async (clubId, permissions = []) => {
        const actor = request.getStore(); if (!actor) throw Error('Unauthenticated');
        const user = await db.user.findUnique({ where: { id: actor.id } });
        const membership = await db.clubMember.findUnique({ where: { userId_clubId: { userId: actor.id, clubId } } });
        if (!user || !membership || membership.status !== 'ACTIVE' || !permissions.every(p => hasPermission(membership, p))) throw Error('Denied');
        return { user, membership };
      },
    },
  };
  delete global.outclassPrismaBase;
  const load = loader(mocks);
  ({ hasPermission } = load('lib/permissions.ts'));
  const crm = unwrapActions(load('actions/crm.ts')), review = unwrapActions(load('actions/review-decisions.ts'));
  const schedules = unwrapActions(load('actions/decision-schedules.ts')), worker = load('utils/scheduled-communications.ts');
  const cron = load('app/api/internal/scheduled-communications/route.ts');
  const voting = { ...load('actions/voting-room.ts'), ...load('actions/voting-room-setup.ts'), ...load('actions/voting-room-finalization.ts') };
  const mobile = load('lib/mobile-api/operations.ts').mobileOperations;
  const as = (user, fn) => request.run(user, fn);

  const tag = randomUUID().slice(0, 8);
  const person = label => operator.user.create({ data: { email: `release-switch-${label}-${tag}@release-switch.invalid` } });
  const club = await operator.club.create({ data: { name: 'Release switch fixture club', slug: `release-switch-${tag}`, tagline: '', description: '', color: '#142d45', category: 'Other', applicationOpen: true } });
  const cycle = await operator.recruitmentCycle.create({ data: { clubId: club.id, name: 'Fixture cycle' } });
  const r1 = await operator.pipelineRound.create({ data: { clubId: club.id, name: 'Review', type: 'APPLICATION_REVIEW', order: 0 } });
  const r2 = await operator.pipelineRound.create({ data: { clubId: club.id, name: 'Interview', type: 'INTERVIEW', order: 1 } });
  const leader = await person('leader');
  const leaderMember = await operator.clubMember.create({ data: { clubId: club.id, userId: leader.id, isOwner: true, accessRole: 'OWNER', permissions: caps, interviewOffices: ['PRESIDENT'] } });
  let n = 0;
  async function applicant(status = 'IN_REVIEW', roundId = r1.id) {
    const user = await person(`student-${n}`);
    await operator.studentProfile.create({ data: { userId: user.id, firstName: 'Testfirst', lastName: `Fakeperson${n}`, computingId: `rs${tag}${n++}`, major: 'Undeclared', gradYear: 2029 } });
    const app = await operator.application.create({ data: { studentId: user.id, clubId: club.id, roundId, status, submittedAt: new Date(), recruitmentCycleId: cycle.id } });
    return { user, app };
  }
  async function seen(app) {
    const row = await operator.application.findUniqueOrThrow({ where: { id: app.id } });
    return { status: row.status, roundId: row.roundId,
      offers: await operator.clubInvitation.count({ where: { applicationId: app.id } }),
      letters: await operator.decisionLetter.count({ where: { applicationId: app.id } }),
      notices: await operator.userNotification.count({ where: { userId: app.studentId, clubId: club.id } }) };
  }
  async function probe(name, apps, run) {
    const before = await Promise.all(apps.map(seen));
    let refusal = null, value;
    try { value = await run(); if (value && value.ok === false) refusal = value.message ?? value.error; else if (value?.refused) refusal = value.refused; }
    catch (e) { refusal = e.message; }
    const after = await Promise.all(apps.map(seen));
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    const namesSwitch = !!refusal && /release|turned off|switched off/i.test(refusal);
    results.push({ path: name, refused: !!refusal, refusal, studentVisibleChange: changed, before, after, value });
    return { refusal, changed, namesSwitch, before, after, value };
  }
  const expectOff = r => { assert.equal(r.changed, false, 'student-visible state changed'); assert.ok(r.refusal, 'did not refuse'); assert.ok(r.namesSwitch, `refusal does not say why: ${r.refusal}`); };

  await t.test('1. website: direct decision from the applicant page (setApplicationStatus)', async () => {
    const { app } = await applicant();
    expectOff(await probe('direct decision ACCEPTED', [app], () => as(leader, () => crm.setApplicationStatus({ clubId: club.id, applicationId: app.id, status: 'ACCEPTED', expectedStatus: 'IN_REVIEW' }))));
  });
  await t.test('2. website: moving one applicant between rounds stays available (moveApplicantRound)', async () => {
    const { app } = await applicant();
    const r = await probe('round move', [app], () => as(leader, () => crm.moveApplicantRound({ clubId: club.id, applicationId: app.id, newRoundId: r2.id, expectedRoundId: r1.id })));
    assert.equal(r.refusal, null); assert.equal(r.after[0].roundId, r2.id); assert.equal(r.after[0].offers, 0); assert.equal(r.after[0].letters, 0);
  });
  await t.test('3. website: Decide > Send of staged decisions (sendStagedDecisions)', async () => {
    const a = await applicant(), b = await applicant();
    await as(leader, () => review.stageDecision({ clubId: club.id, applicationId: a.app.id, outcome: 'ACCEPT', expectedStatus: 'IN_REVIEW', expectedRoundId: r1.id }));
    await as(leader, () => review.stageDecision({ clubId: club.id, applicationId: b.app.id, outcome: 'REJECT', expectedStatus: 'IN_REVIEW', expectedRoundId: r1.id }));
    expectOff(await probe('Decide > Send', [a.app, b.app], () => as(leader, () => review.sendStagedDecisions({ clubId: club.id, applicationIds: [a.app.id, b.app.id], confirmed: true }))));
  });
  let scheduled;
  await t.test('4. website: creating a scheduled send (scheduleDecisionPublication)', async () => {
    const { app } = await applicant();
    scheduled = { app, id: randomUUID() };
    const input = { id: scheduled.id, clubId: club.id, localTime: new Date(Date.now() + 3600000).toISOString().slice(0, 16), timeZone: 'UTC', occurrence: 'EARLIER', selection: { kind: 'DIRECT', applicationId: app.id, expectedGuard: guard(app), status: 'ACCEPTED' } };
    const r = await probe('schedule a decision send', [app], () => as(leader, () => schedules.scheduleDecisionPublication(input)));
    results.at(-1).scheduleRow = await operator.scheduledCommunication.findUnique({ where: { id: scheduled.id }, select: { status: true } });
    assert.ok(r.refusal, 'scheduling was accepted while release is off'); assert.ok(r.namesSwitch, `refusal does not say why: ${r.refusal}`);
  });
  await t.test('5. scheduled job: a due decision send (cron route /api/internal/scheduled-communications)', async () => {
    // A send scheduled while release was on, which comes due after it is switched off.
    if (!await operator.scheduledCommunication.findUnique({ where: { id: scheduled.id } })) {
      process.env.OUTCLASS_DECISION_RELEASE_ENABLED = 'true';
      await as(leader, () => schedules.scheduleDecisionPublication({ id: scheduled.id, clubId: club.id, localTime: new Date(Date.now() + 3600000).toISOString().slice(0, 16), timeZone: 'UTC', occurrence: 'EARLIER', selection: { kind: 'DIRECT', applicationId: scheduled.app.id, expectedGuard: guard(scheduled.app), status: 'ACCEPTED' } }));
      process.env.OUTCLASS_DECISION_RELEASE_ENABLED = 'false';
    }
    await operator.scheduledCommunication.update({ where: { id: scheduled.id }, data: { scheduledAt: new Date(Date.now() - 1000) } });
    const r = await probe('scheduled job publishes a due send', [scheduled.app], async () => {
      const res = await cron.POST(new Request('http://127.0.0.1/api/internal/scheduled-communications', { method: 'POST', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
      return { http: res.status, body: await res.json() };
    });
    const row = await operator.scheduledCommunication.findUniqueOrThrow({ where: { id: scheduled.id }, select: { status: true, failureCode: true } });
    results.at(-1).scheduleRow = row;
    assert.equal(r.changed, false, 'the job released the decision');
    assert.ok(row.status !== 'PUBLISHED' && /RELEASE/i.test(row.failureCode ?? ''), `schedule row does not tell the leader why: ${JSON.stringify(row)}`);
  });
  let room;
  async function endedRoom() {
    const a = await applicant('INTERVIEWING', r2.id), b = await applicant('INTERVIEWING', r2.id);
    const voterUser = await person('voter-' + randomUUID().slice(0, 6));
    const voter = await operator.clubMember.create({ data: { clubId: club.id, userId: voterUser.id, permissions: ['applications.review', 'applicants.identify', 'decisions.vote'] } });
    const sessionId = randomUUID(), scope = { clubId: club.id, sessionId };
    await as(leader, () => voting.createLiveVotingRoom({ ...scope, cycleId: cycle.id, roundId: r2.id, applicationIds: [a.app.id, b.app.id], participantIds: [voter.id], leaderMemberIds: [leaderMember.id], targetSize: 1 }));
    const ok = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r.result; };
    const command = async (action, extra = {}) => ok(await as(leader, async () => voting.commandLiveVotingRoom({ ...scope, action, requestId: randomUUID(), revision: (await voting.getLiveVotingRoom(scope)).revision, confirmed: true, ...extra })));
    await command('START');
    await as(voterUser, () => voting.joinLiveVotingRoom(scope));
    for (let i = 0; i < 2; i++) {
      const s = await as(leader, () => voting.getLiveVotingRoom(scope));
      const choice = s.currentApplicantId === a.app.id ? 'ACCEPT' : 'REJECT';
      await command('OPEN_VOTING');
      await as(voterUser, async () => { const v = await voting.getLiveVotingRoom(scope); const entry = v.history.find(p => p.number === v.passNumber).candidates.find(c => c.applicationId === v.currentApplicantId); return ok(await voting.castLiveVotingBallot({ ...scope, applicationId: v.currentApplicantId, passNumber: v.passNumber, ballotRevision: entry.ownBallot?.revision ?? null, choice, requestId: randomUUID() })); });
      await command('CLOSE_VOTING'); await command('CONFIRM', { choice, reason: 'Fixture outcome' }); await command('ADVANCE');
    }
    await command('END');
    return { a, b, scope };
  }
  const stagedCount = (...people) => operator.stagedDecision.count({ where: { applicationId: { in: people.map(p => p.app.id) } } });
  async function finalize({ a, b, scope }, mapping) {
    const plan = await as(leader, () => voting.previewLiveVotingFinalization({ ...scope, mapping }));
    return probe('live-room Finalize', [a.app, b.app], () => as(leader, () => voting.finalizeLiveVotingRoom({ ...scope, mapping, guard: plan.guard, revision: plan.revision, requestId: randomUUID(), confirmed: true })));
  }
  const sendRoom = ({ a, b, scope }) => probe('live-room Send', [a.app, b.app], () => as(leader, () => voting.sendLiveVotingNotifications({ ...scope, requestId: randomUUID(), confirmed: true })));
  await t.test('6. website: live-room Finalize only stages outcomes, so it stays available (finalizeLiveVotingRoom)', async () => {
    room = await endedRoom();
    const r = await finalize(room, { kind: 'ADMISSION' });
    assert.equal(r.refusal, null); assert.equal(r.changed, false, 'Finalize showed an applicant something');
    assert.equal(await stagedCount(room.a, room.b), 2);
  });
  await t.test('7. mobile API: a student has no offer to answer before Send (offers.respond)', async () => {
    assert.equal(await operator.clubInvitation.count({ where: { applicationId: room.a.app.id } }), 0);
    const r = await probe('mobile offers.respond', [room.a.app], () => as(room.a.user, () => mobile['offers.respond'].run({ applicationId: room.a.app.id, response: 'ACCEPT' })));
    assert.equal(r.changed, false); assert.ok(r.refusal, 'answering a missing offer was not refused');
    assert.equal(await operator.clubMember.count({ where: { clubId: club.id, userId: room.a.user.id } }), 0);
  });
  await t.test('8. website: live-room Send refuses and keeps the staged outcomes (sendLiveVotingNotifications)', async () => {
    expectOff(await sendRoom(room)); assert.equal(await stagedCount(room.a, room.b), 2);
  });
  let advancing;
  await t.test('9. website: a room that advances applicants to another round also waits at Send', async () => {
    const r3 = await operator.pipelineRound.create({ data: { clubId: club.id, name: 'Final interview', type: 'INTERVIEW', order: 2 } });
    advancing = { ...await endedRoom(), roundId: r3.id };
    assert.equal((await finalize(advancing, { kind: 'ADVANCE', roundId: r3.id })).changed, false);
    const r = await sendRoom(advancing); expectOff(r); assert.equal(r.after[0].roundId, r2.id);
  });
  await t.test('10. platform admin: a decision from the admin console (changePlatformResource)', async () => {
    const adminLoad = loader({ ...mocks, '@/utils/platform-admin': { requirePlatformAdmin: async () => request.getStore() } });
    const admin = unwrapActions(adminLoad('actions/platform-admin.ts'));
    const { app } = await applicant();
    const operatorUser = await person('platform-admin');
    expectOff(await probe('platform-admin decision', [app], () => as(operatorUser, () => admin.changePlatformResource({ kind: 'application', id: app.id, expectedStatus: 'IN_REVIEW', status: 'REJECTED' }, 'Fixture decision while release is off'))));
    globalThis.releaseSwitchAdmin = { admin, operatorUser };
  });
  await t.test('11. switched on, the same paths publish (direct, admin, Send, scheduled job)', async () => {
    process.env.OUTCLASS_DECISION_RELEASE_ENABLED = 'true';
    try {
      const direct = await applicant(), byAdmin = await applicant(), staged = await applicant(), later = await applicant();
      await as(leader, () => crm.setApplicationStatus({ clubId: club.id, applicationId: direct.app.id, status: 'ACCEPTED', expectedStatus: 'IN_REVIEW' }));
      const { admin, operatorUser } = globalThis.releaseSwitchAdmin;
      await as(operatorUser, () => admin.changePlatformResource({ kind: 'application', id: byAdmin.app.id, expectedStatus: 'IN_REVIEW', status: 'REJECTED' }, 'Fixture decision while release is on'));
      await as(leader, () => review.stageDecision({ clubId: club.id, applicationId: staged.app.id, outcome: 'REJECT', expectedStatus: 'IN_REVIEW', expectedRoundId: r1.id }));
      assert.equal((await as(leader, () => review.sendStagedDecisions({ clubId: club.id, applicationIds: [staged.app.id], confirmed: true }))).sent, 1);
      const id = randomUUID();
      await as(leader, () => schedules.scheduleDecisionPublication({ id, clubId: club.id, localTime: new Date(Date.now() + 3600000).toISOString().slice(0, 16), timeZone: 'UTC', occurrence: 'EARLIER', selection: { kind: 'DIRECT', applicationId: later.app.id, expectedGuard: guard(later.app), status: 'WAITLISTED' } }));
      await operator.scheduledCommunication.update({ where: { id }, data: { scheduledAt: new Date(Date.now() - 1000) } });
      assert.equal((await worker.processScheduledCommunications()).published, 1);
      const [d, a, st, l] = await Promise.all([direct.app, byAdmin.app, staged.app, later.app].map(seen));
      assert.deepEqual([d.status, d.offers, d.letters], ['ACCEPTED', 1, 1]);
      assert.deepEqual([a.status, a.letters], ['REJECTED', 1]);
      assert.deepEqual([st.status, st.letters], ['REJECTED', 1]);
      assert.deepEqual([l.status, l.letters], ['WAITLISTED', 1]);
      // The rooms that waited at Send now release: an admission room and one that advances to another round.
      for (const waiting of [room, advancing]) {
        const r = await as(leader, () => voting.sendLiveVotingNotifications({ ...waiting.scope, requestId: randomUUID(), confirmed: true }));
        assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.data.sent, await stagedCount(waiting.a, waiting.b) + 2, 'nothing left staged');
      }
      const [won, lost, moved] = await Promise.all([room.a.app, room.b.app, advancing.a.app].map(seen));
      assert.deepEqual([won.status, won.offers, won.letters], ['ACCEPTED', 1, 1]);
      assert.deepEqual([lost.status, lost.offers, lost.letters], ['REJECTED', 0, 1]);
      assert.deepEqual([moved.roundId, moved.offers], [advancing.roundId, 0]);
    } finally { process.env.OUTCLASS_DECISION_RELEASE_ENABLED = 'false'; delete globalThis.releaseSwitchAdmin; }
  });
});
