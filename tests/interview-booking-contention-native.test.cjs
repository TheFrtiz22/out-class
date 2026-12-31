const {unwrapActions}=require('./helpers/action-result.cjs');
// Interview self-booking bursts on isolated native PostgreSQL with simulated statement latency.
// Every invited student reserves a distinct published slot at once through the real
// reserveInterview (ReadCommitted atomic(), the platform-wide panel publication advisory
// lock, club/user/application/slot row locks, live staffing coverage, panel sync, audit).
// Each club's bookable round is built through the real leader workflow: generate ->
// review -> publish panel schedule, then publish booking. Students are split evenly
// across OUTCLASS_BOOKING_CLUBS clubs and all clubs burst together, so one-club versus
// multi-club runs show what the single global lock costs. Only request auth is synthetic.
// Run: node scripts/run-contention-benchmark.cjs
// Optional: OUTCLASS_BOOKING_STUDENTS=20,60 OUTCLASS_BOOKING_CLUBS=1,3 OUTCLASS_BOOKING_RTT_MS=0,2 OUTCLASS_BOOKING_REPORT=out.json
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { PrismaClient } = require('@prisma/client');

const databaseUrl = process.env.OUTCLASS_CONTENTION_TEST_DATABASE_URL;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const list = (value, fallback) => (value || fallback).split(',').map(Number);
const STUDENT_SCENARIOS = list(process.env.OUTCLASS_BOOKING_STUDENTS, '20,60');
const CLUB_SCENARIOS = list(process.env.OUTCLASS_BOOKING_CLUBS, '1,3');
const RTT_SCENARIOS = list(process.env.OUTCLASS_BOOKING_RTT_MS, '0,2');
const ROOMS_PER_CLUB = 6; // parallel rooms; each needs one interviewer per 30-minute hourly session
const leaderCaps = ['interviews.manage', 'applications.review', 'applicants.identify', 'recruitment.manage'];
const interviewerCaps = ['interviews.manage', 'applications.review', 'applicants.identify'];
const weekly = { timezone: 'UTC', weeklySubmitted: true, weekly: Array.from({ length: 7 }, () => [[0, 1440]]), exceptions: {} };

function loader(mocks, overrides = {}) {
  const cache = new Map();
  function load(file) {
    file = path.resolve(file);
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const text = overrides[path.relative(process.cwd(), file)] ?? fs.readFileSync(file, 'utf8');
    const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    new Function('require', 'module', 'exports', code)(name => name in mocks ? mocks[name] : name.startsWith('@/') ? load(name.slice(2) + '.ts') : name.startsWith('.') ? load(path.resolve(path.dirname(file), name) + '.ts') : require(name), mod, mod.exports);
    return mod.exports;
  }
  return load;
}
const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
};

test('interview self-booking bursts under simulated latency', { skip: !databaseUrl, timeout: 1800000 }, async t => {
  const url = new URL(databaseUrl);
  // Only the two reserved loopback fixtures: the contention benchmark's own database
  // (scripts/run-contention-benchmark.cjs) or the CI security suite's (scripts/run-disposable-postgres.cjs security).
  const reserved = { 58455: '/outclass_contention_test', 58454: '/outclass_security_test' };
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, reserved[url.port], 'reserved disposable fixture only');
  const operator = new PrismaClient({ datasourceUrl: databaseUrl });
  const base = new PrismaClient({ datasourceUrl: databaseUrl.replace('fixture_superuser@', 'outclass_production_app@') });
  t.after(async () => { await base.$disconnect(); await operator.$disconnect(); });

  // Each statement pays half the round trip before and half after it runs, while
  // any locks taken earlier in the transaction (including the advisory lock) stay held.
  let rttMs = 0, statements = 0;
  const delayed = base.$extends({ query: { async $allOperations({ args, query }) {
    statements++;
    if (rttMs) await sleep(rttMs / 2);
    const result = await query(args);
    if (rttMs) await sleep(rttMs / 2);
    return result;
  } } });
  class Client { constructor() { return delayed; } }
  const request = new AsyncLocalStorage();
  let hasPermission;
  const mocks = {
    '@prisma/client': { ...require('@prisma/client'), PrismaClient: Client },
    'next/headers': { cookies: async () => ({ has: () => false, get: () => undefined }), headers: async () => new Headers() },
    'next/cache': { revalidatePath() {}, revalidateTag() {} },
    'server-only': {},
    '@/utils/auth': {
      requireAuth: async () => ({ user: request.getStore() }),
      getSessionUser: async () => request.getStore() ?? null,
      requireClubPermission: async (clubId, permissions) => {
        const user = request.getStore();
        const m = await delayed.clubMember.findUnique({ where: { userId_clubId: { userId: user.id, clubId } } });
        assert.ok(m && m.status === 'ACTIVE' && permissions.every(p => hasPermission(m, p)), 'Denied');
        return { user, membership: m };
      },
    },
  };
  const load = loader(mocks);
  ({ hasPermission } = load('lib/permissions.ts'));
  // Opt-in: OUTCLASS_BOOKING_PROFILE=1 attributes reservation time and statements to its helpers.
  const profile = {};
  if (process.env.OUTCLASS_BOOKING_PROFILE) for (const [file, names] of [['utils/interview-booking.ts', ['interviewBookingCoverage']], ['utils/official-panel-conflicts.ts', ['assertOfficialPanelConflicts']], ['utils/interview-scheduling-access.ts', ['syncBookingPanel']], ['utils/panel-publication.ts', ['lockSchedulingPeople']], ['utils/panel-planning.ts', ['loadPanelPlanningScene']], ['utils/interviewer-pool.ts', ['loadInterviewerPool']], ['lib/panel-proposals.ts', ['validatePanelDocument']]]) {
    const mod = load(file);
    for (const name of names) { const real = mod[name]; if (name === 'validatePanelDocument') { mod[name] = (...args) => { const t0 = performance.now(); try { return real(...args); } finally { const p = profile[name] ??= { calls: 0, ms: 0, statements: 0 }; p.calls++; p.ms += performance.now() - t0; } }; continue; } mod[name] = async (...args) => { const t0 = performance.now(), s0 = statements; try { return await real(...args); } finally { const p = profile[name] ??= { calls: 0, ms: 0, statements: 0 }; p.calls++; p.ms += performance.now() - t0; p.statements += statements - s0; } }; }
  }
  const rooms = unwrapActions(load('actions/interview-rooms.ts')), proposals = unwrapActions(load('actions/panel-proposals.ts'));
  const publication = load('actions/panel-publication.ts'), booking = load('actions/interview-booking-publication.ts');
  const as = (user, fn) => request.run(user, fn);
  const ok = r => { assert.equal(r.ok, true, r.error); return r.value; };
  const user = async label => operator.user.create({ data: { email: `${label}-${randomUUID()}@virginia.edu` } });

  // One club with a published, fully staffed, bookable interview round and `count` invited students.
  async function bookableClub(count) {
    const club = await operator.club.create({ data: { name: 'Booking contention', slug: `booking-${randomUUID()}`, tagline: '', description: '', color: '#142d45', category: 'Other' } });
    const cycle = await operator.recruitmentCycle.create({ data: { clubId: club.id, name: 'Cycle' } });
    const round = await operator.pipelineRound.create({ data: { clubId: club.id, name: 'Interview', type: 'INTERVIEW', order: 1, anonymousReview: false } });
    const ownerUser = await user('owner');
    await operator.clubMember.create({ data: { clubId: club.id, userId: ownerUser.id, isOwner: true, permissions: leaderCaps, interviewOffices: ['PRESIDENT'] } });
    const roomCount = Math.min(ROOMS_PER_CLUB, count), perRoom = Math.ceil(count / roomCount);
    // Interviewers mirror tests/helpers/panel-publication-fixture.cjs: INTERVIEWER access,
    // interview permissions and confirmed all-day availability for this round.
    for (let i = 0; i < roomCount + 2; i++) {
      const member = await operator.clubMember.create({ data: { clubId: club.id, userId: (await user('interviewer')).id, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
      await operator.interviewRoundParticipation.create({ data: { clubId: club.id, memberId: member.id, roundId: round.id, availability: weekly, confirmedAt: new Date() } });
    }
    // Hourly 30-minute sessions on one future day leave every interviewer a break.
    const day = Date.UTC(2030, 9, 12, 8);
    const slotIds = [];
    for (let r = 0; r < roomCount; r++) {
      const room = await operator.interviewRoom.create({ data: { clubId: club.id, roundId: round.id, name: `Room ${r}`, location: `Room ${r}`, kind: 'IN_PERSON', timezone: 'UTC', duration: 30, interviewersNeeded: 1 } });
      for (let s = 0; s < perRoom; s++) {
        const slot = await operator.interviewSlot.create({ data: { clubId: club.id, roomId: room.id, startTime: new Date(day + s * 3600000), endTime: new Date(day + s * 3600000 + 1800000), location: room.location } });
        slotIds.push(slot.id);
      }
    }
    const students = [];
    for (let i = 0; i < count; i++) {
      const student = await user('student');
      const app = await operator.application.create({ data: { clubId: club.id, studentId: student.id, roundId: round.id, recruitmentCycleId: cycle.id, status: 'INTERVIEWING', submittedAt: new Date() } });
      students.push({ user: student, app });
    }
    const scope = { clubId: club.id, roundId: round.id };
    await as(ownerUser, async () => {
      const window = { start: new Date(day - 3600000).toISOString(), end: new Date(day + (perRoom + 1) * 3600000).toISOString() };
      const draft = (await proposals.generatePanelProposal({ ...scope, revision: 0, window, options: { maxConsecutiveMinutes: null, breakMinutes: 15 }, mode: 'REGENERATE' })).proposal;
      assert.equal(draft.validation.filled, slotIds.length, JSON.stringify(draft.validation.issues?.slice(0, 3)));
      const current = (await proposals.getPanelProposalWorkspace(scope)).proposal;
      const reviewed = ok(await publication.reviewPanelPublication({ ...scope, proposalId: current.id, revision: current.revision }));
      assert.equal(reviewed.unfilled, 0);
      ok(await publication.publishPanelSchedule({ ...scope, proposalId: reviewed.proposalId, revision: reviewed.revision, approvalToken: reviewed.approvalToken }));
      await booking.setInterviewBookingPublication({ ...scope, revision: 0, action: 'PUBLISH', cycleId: cycle.id, allowCancellation: true, allowRescheduling: true });
    });
    // What a student sees: every slot is offered as bookable.
    const visible = await as(students[0].user, () => rooms.getApplicantSchedule(students[0].app.id));
    assert.equal(visible.publicationState, 'PUBLISHED');
    const offered = visible.rooms.flatMap(r => r.slots.map(s => s.id));
    assert.equal(offered.length, slotIds.length, 'every staffed slot must be bookable');
    return { club, students: students.map((s, i) => ({ ...s, slotId: offered[i] })) };
  }

  async function burst(clubs) {
    const everyone = clubs.flatMap(c => c.students);
    statements = 0;
    const results = await Promise.all(everyone.map(s => as(s.user, async () => {
      const start = performance.now();
      try {
        await rooms.reserveInterview({ applicationId: s.app.id, slotId: s.slotId });
        return { ok: true, ms: performance.now() - start };
      } catch (error) { return { ok: false, ms: performance.now() - start, error: String(error?.code ? `${error.code} ` : '') + String(error?.message || error).replace(/\s+/g, ' ').slice(0, 160) }; }
    })));
    const statementsPerCall = Math.round(statements / results.length);
    const good = results.filter(r => r.ok), failed = results.filter(r => !r.ok);
    const clubIds = clubs.map(c => c.club.id);
    const stored = await operator.interviewBooking.count({ where: { slot: { clubId: { in: clubIds } } } });
    const overCapacity = await operator.$queryRaw`SELECT s.id FROM "InterviewSlot" s JOIN "InterviewBooking" b ON b."slotId"=s.id WHERE s."clubId"=ANY(${clubIds}::text[]) GROUP BY s.id, s.capacity HAVING count(*) > s.capacity`;
    return { attempted: results.length, succeeded: good.length, failed: failed.length, stored, overCapacity: overCapacity.length, statementsPerCall,
      p50: percentile(good.map(r => r.ms), 0.5), p95: percentile(good.map(r => r.ms), 0.95), max: percentile(good.map(r => r.ms), 1),
      failedMaxMs: percentile(failed.map(r => r.ms), 1), errors: [...new Set(failed.map(r => r.error))] };
  }

  const report = [];
  for (const rtt of RTT_SCENARIOS) for (const students of STUDENT_SCENARIOS) for (const clubCount of CLUB_SCENARIOS) {
    rttMs = 0;
    const setupStart = performance.now(), clubs = [];
    for (let c = 0; c < clubCount; c++) clubs.push(await bookableClub(Math.floor(students / clubCount) + (c < students % clubCount ? 1 : 0)));
    const setupMs = Math.round(performance.now() - setupStart);
    for (const k of Object.keys(profile)) delete profile[k];
    rttMs = rtt; const result = await burst(clubs); rttMs = 0;
    if (process.env.OUTCLASS_BOOKING_PROFILE) t.diagnostic(`profile rtt=${rtt}ms students=${students} clubs=${clubCount}: ` + Object.entries(profile).map(([k, p]) => `${k} ${Math.round(p.ms / p.calls)}ms/${Math.round(p.statements / p.calls)} stmts per call`).join('; '));
    report.push({ rttMs: rtt, students, clubs: clubCount, setupMs, ...result });
    t.diagnostic(`rtt=${rtt}ms students=${students} clubs=${clubCount}: ${result.succeeded}/${result.attempted} booked (stored ${result.stored}, over-capacity slots ${result.overCapacity}, ~${result.statementsPerCall} statements/call), p50=${result.p50}ms p95=${result.p95}ms max=${result.max}ms${result.errors.length ? ` failedMax=${result.failedMaxMs}ms errors=` + JSON.stringify(result.errors) : ''}`);
  }
  if (process.env.OUTCLASS_BOOKING_REPORT) fs.writeFileSync(process.env.OUTCLASS_BOOKING_REPORT, JSON.stringify(report, null, 2));
  // Every confirmed reservation is stored exactly once and no session exceeds capacity.
  for (const row of report) { assert.equal(row.stored, row.succeeded, JSON.stringify(row)); assert.equal(row.overCapacity, 0, JSON.stringify(row)); }

  // Correctness under real concurrency, with latency so the transactions overlap.
  const attempt = (student, slotId) => as(student.user, async () => {
    try { await rooms.reserveInterview({ applicationId: student.app.id, slotId }); return { ok: true }; }
    catch (error) { return { ok: false, error: String(error?.message || error), refused: error?.refused === true, code: error?.code }; }
  });

  await t.test('two students racing for the last seat of one session: exactly one is booked', async () => {
    rttMs = 0; const club = await bookableClub(2); const slotId = club.students[0].slotId;
    const capacity = (await operator.interviewSlot.findUnique({ where: { id: slotId } })).capacity;
    assert.equal(capacity, 1, 'fixture sessions hold one applicant');
    rttMs = 2; const results = await Promise.all(club.students.map(s => attempt(s, slotId))); rttMs = 0;
    assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
    assert.match(results.find(r => !r.ok).error, /just booked|no longer available|fully staffed|changed while saving/i);
    assert.equal(results.find(r => !r.ok).refused, true, 'the losing booking is a returned { ok: false } refusal');
    assert.equal(await operator.interviewBooking.count({ where: { slotId } }), 1);
  });

  await t.test('a rush for the same few times, then everyone booked cancels at once', async () => {
    rttMs = 0; const club = await bookableClub(40), wanted = club.students.slice(0, 4).map(s => s.slotId);
    rttMs = 2; const results = await Promise.all(club.students.map((s, i) => attempt(s, wanted[i % 4]))); rttMs = 0;
    assert.equal(results.filter(r => r.ok).length, 4, JSON.stringify(results.filter(r => !r.ok).slice(0, 3)));
    for (const lost of results.filter(r => !r.ok)) { assert.equal(lost.refused, true); assert.match(lost.error, /just booked/); }
    for (const slotId of wanted) assert.equal(await operator.interviewBooking.count({ where: { slotId } }), 1);
    // Fill more times, then cancel all of them together: every cancellation goes through.
    await Promise.all(club.students.slice(4, 24).map(s => attempt(s, s.slotId)));
    const booked = await operator.interviewBooking.findMany({ where: { slot: { clubId: club.club.id } }, select: { id: true, application: { select: { studentId: true } } } });
    assert.ok(booked.length >= 20);
    rttMs = 2; await Promise.all(booked.map(b => as({ id: b.application.studentId }, () => rooms.cancelRoomBooking(b.id)))); rttMs = 0;
    assert.equal(await operator.interviewBooking.count({ where: { slot: { clubId: club.club.id } } }), 0);
    assert.equal(await operator.interviewPanelAssignment.count({ where: { application: { clubId: club.club.id }, revokedAt: null } }), 0, 'every interviewer’s access ended with the booking');
  });

  await t.test('one student booking overlapping interviews in two clubs at once: exactly one is booked', async () => {
    rttMs = 0; const [a, b] = [await bookableClub(1), await bookableClub(1)];
    const student = a.students[0];
    // The same student is also invited by club B; both clubs' first sessions start at the same time.
    const bRound = await operator.application.findUnique({ where: { id: b.students[0].app.id }, select: { roundId: true, recruitmentCycleId: true, clubId: true } });
    const second = { user: student.user, app: await operator.application.create({ data: { clubId: bRound.clubId, studentId: student.user.id, roundId: bRound.roundId, recruitmentCycleId: bRound.recruitmentCycleId, status: 'INTERVIEWING', submittedAt: new Date() } }) };
    const [slotA, slotB] = await Promise.all([a.students[0].slotId, b.students[0].slotId].map(id => operator.interviewSlot.findUnique({ where: { id } })));
    assert.equal(+slotA.startTime, +slotB.startTime, 'fixture sessions overlap');
    rttMs = 2; const results = await Promise.all([attempt(student, slotA.id), attempt(second, slotB.id)]); rttMs = 0;
    assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
    assert.match(results.find(r => !r.ok).error, /already have an interview at that time|changed while saving/i);
    assert.equal(results.find(r => !r.ok).refused, true, 'the losing booking is a returned { ok: false } refusal');
    assert.equal(await operator.interviewBooking.count({ where: { application: { studentId: student.user.id } } }), 1);
  });

  // An upload may book over an open time nobody has booked (tests/interview-schedule-native.test.cjs).
  // From then on that open time is taken: students no longer see it, and can't book it from an older page.
  const schedule = unwrapActions(load('actions/interview-schedule.ts'));
  const uploadRow = (student, slot, location, email) => ['OutClass ID,Date,Start,End,Time zone,Room,Location,Interviewers',
    `${student.app.id},${slot.startTime.toISOString().slice(0, 10)},${slot.startTime.toISOString().slice(11, 16)},${slot.endTime.toISOString().slice(11, 16)},UTC,Uploaded room,${location},${email}`].join('\n');
  // Four rooms with one open time each, all at the same hour. A manager may upload but isn't an owner.
  async function uploadClub() {
    const { club, students } = await bookableClub(4);
    await operator.club.update({ where: { id: club.id }, data: { features: { csvExport: true } } });
    const owner = await operator.clubMember.findFirstOrThrow({ where: { clubId: club.id, isOwner: true }, include: { user: true } });
    const manager = await user('manager');
    await operator.clubMember.create({ data: { clubId: club.id, userId: manager.id, accessRole: 'ADMIN', permissions: ['interviews.import', ...leaderCaps] } });
    const slots = new Map((await operator.interviewSlot.findMany({ where: { clubId: club.id }, include: { room: true } })).map(s => [s.id, s]));
    const staffed = [...slots.values()].flatMap(s => s.publishedPanelMemberIds);
    const spare = await operator.clubMember.findFirstOrThrow({ where: { clubId: club.id, accessRole: 'INTERVIEWER', id: { notIn: staffed } }, include: { user: true } });
    const emailOf = async slot => (await operator.clubMember.findUniqueOrThrow({ where: { id: slot.publishedPanelMemberIds[0] }, include: { user: true } })).user.email;
    const save = async (actor, csv) => as(actor, async () => {
      await schedule.saveInterviewSchedule({ clubId: club.id, filename: 'schedule.csv', csv });
      return schedule.getPendingInterviewSchedule(club.id);
    });
    const approve = (actor, pending) => as(actor, () => schedule.approveInterviewSchedule({ clubId: club.id, importId: pending.id, planKey: pending.planKey }));
    const offered = student => as(student.user, async () => (await rooms.getApplicantSchedule(student.app.id)).rooms.flatMap(r => r.slots.map(s => s.id)));
    return { club, students, owner: owner.user, manager, slots, spare: spare.user, emailOf, save, approve, offered };
  }

  await t.test('an uploaded interview takes an open time at its location, for everyone but its own applicant', async () => {
    const c = await uploadClub(), [uploaded, student] = c.students, slot = c.slots.get(student.slotId);
    const pending = await c.save(c.owner, uploadRow(uploaded, slot, `  ${slot.room.location.toUpperCase()} `, c.spare.email));
    assert.deepEqual([pending.rows[0].status, pending.rows[0].warnings], ['READY', [`Overlaps an open OutClass interview time in ${slot.room.name}.`]]);
    assert.equal((await c.approve(c.owner, pending)).booked, 1);
    assert.deepEqual((await c.offered(student)).sort(), c.students.map(s => s.slotId).filter(id => id !== slot.id).sort(), 'only the time at that location is gone');
    const refused = await attempt(student, slot.id);
    assert.deepEqual([refused.ok, refused.refused], [false, true]); assert.match(refused.error, /Choose another time/);
    assert.equal(await operator.interviewBooking.count({ where: { slotId: slot.id } }), 0);
    // Closing the uploaded room keeps its booked interview, so the location stays taken.
    const uploadedRoom = await operator.interviewRoom.findFirstOrThrow({ where: { clubId: c.club.id, name: 'Uploaded room' } });
    await operator.interviewRoom.update({ where: { id: uploadedRoom.id }, data: { isOpen: false } });
    assert.equal((await attempt(student, slot.id)).ok, false);
    // Moving into it frees the uploaded interview, so its own applicant isn't blocked by themselves.
    assert.ok((await c.offered(uploaded)).includes(slot.id));
    assert.deepEqual(await attempt(uploaded, slot.id), { ok: true });
    assert.equal(await operator.interviewBooking.count({ where: { applicationId: uploaded.app.id } }), 1);
  });

  await t.test('an uploaded interview whose panel waits for an owner takes its interviewer’s open time; removing it frees the time', async () => {
    const c = await uploadClub(), [uploaded, student] = c.students, slot = c.slots.get(student.slotId);
    const pending = await c.save(c.manager, uploadRow(uploaded, slot, 'Somewhere else', await c.emailOf(slot)));
    assert.equal(pending.rows[0].status, 'READY');
    const done = await c.approve(c.manager, pending);
    assert.deepEqual([done.booked, done.panelsApproved], [1, false]);
    assert.equal((await c.offered(student)).includes(slot.id), false);
    assert.equal((await attempt(student, slot.id)).ok, false);
    // The same once an owner approves that panel, and if that owner later steps down.
    const uploadedRoom = await operator.interviewRoom.findFirstOrThrow({ where: { clubId: c.club.id, name: 'Uploaded room' } });
    await operator.interviewRoom.update({ where: { id: uploadedRoom.id }, data: { panelApprovedBy: c.manager.id, approvedPanelMemberIds: uploadedRoom.panelMemberIds } });
    assert.equal((await attempt(student, slot.id)).ok, false);
    // A booking no upload made keeps the earlier rules, even at the same place.
    const ordinary = c.slots.get(c.students[2].slotId);
    assert.deepEqual(await attempt(c.students[2], ordinary.id), { ok: true });
    await operator.interviewRoom.update({ where: { id: ordinary.roomId }, data: { location: c.slots.get(c.students[3].slotId).room.location } });
    assert.ok((await c.offered(c.students[3])).includes(c.students[3].slotId));
    await operator.interviewBooking.deleteMany({ where: { applicationId: uploaded.app.id } });
    assert.deepEqual(await attempt(student, slot.id), { ok: true });
  });

  await t.test('another club’s uploaded interview with a waiting panel takes the shared interviewer’s open time here', async () => {
    const [here, there] = [await uploadClub(), await uploadClub()], student = here.students[1], slot = here.slots.get(student.slotId);
    const shared = await operator.clubMember.findUniqueOrThrow({ where: { id: slot.publishedPanelMemberIds[0] }, include: { user: true } });
    await operator.clubMember.create({ data: { clubId: there.club.id, userId: shared.userId, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
    const pending = await there.save(there.manager, uploadRow(there.students[0], slot, 'Somewhere else', shared.user.email));
    assert.equal((await there.approve(there.manager, pending)).booked, 1);
    assert.deepEqual((await here.offered(student)).sort(), here.students.map(s => s.slotId).filter(id => id !== slot.id).sort());
    assert.equal((await attempt(student, slot.id)).ok, false);
  });

  await t.test('an uploaded interview with a published panel keeps its interviewer busy for later uploads after its room closes', async () => {
    const c = await uploadClub(), [booked, next] = c.students, slot = c.slots.get(booked.slotId);
    assert.deepEqual(await attempt(booked, slot.id), { ok: true });
    // As if an upload had made this booking before its panel was published.
    const booking = await operator.interviewBooking.findFirstOrThrow({ where: { slotId: slot.id } });
    await operator.auditLog.create({ data: { actorId: c.owner.id, clubId: c.club.id, targetId: booking.id, action: 'interview.schedule-import.booking' } });
    await as(c.owner, () => rooms.setInterviewRoomOpen({ roomId: slot.roomId, open: false }));
    assert.equal(await operator.interviewPanelAssignment.count({ where: { applicationId: booked.app.id, revokedAt: null } }), 0, 'closing ends the interviewer’s access, so only the panel shows they are busy');
    const pending = await as(c.owner, async () => schedule.previewInterviewSchedule({ clubId: c.club.id, filename: 'schedule.csv', csv: uploadRow(next, slot, 'Somewhere else', await c.emailOf(slot)) }));
    assert.equal(pending.rows[0].status, 'CONFLICT'); assert.match(pending.rows[0].message, /another interview on this interviewer’s panel/);
  });

  await t.test('approving an upload while a student books the open time it overlaps: exactly one interview is booked', async () => {
    const outcomes = [];
    // Both reasons a time is taken: the location (no person in common) and the interviewer.
    for (const [round, byPlace] of [true, false, true, false, true, false].entries()) {
      rttMs = 0; const c = await uploadClub(), [uploaded, student] = c.students, slot = c.slots.get(student.slotId);
      const pending = await c.save(c.manager, uploadRow(uploaded, slot, byPlace ? slot.room.location : 'Somewhere else', byPlace ? c.spare.email : await c.emailOf(slot)));
      assert.equal(pending.rows[0].status, 'READY');
      rttMs = 2;
      // Staggered both ways so each side gets to go first.
      const [upload, booked] = await Promise.all([
        sleep(round < 3 ? 0 : 60).then(() => c.approve(c.manager, pending)).then(() => ({ ok: true }), e => ({ ok: false, error: String(e?.message || e) })),
        sleep(round < 3 ? 25 : 0).then(() => attempt(student, slot.id)),
      ]);
      rttMs = 0;
      assert.equal(Number(upload.ok) + Number(booked.ok), 1, JSON.stringify({ byPlace, upload, booked }));
      assert.equal(await operator.interviewBooking.count({ where: { slot: { clubId: c.club.id } } }), 1);
      outcomes.push(upload.ok ? 'upload' : 'student');
    }
    t.diagnostic(`upload/booking races won by: ${outcomes.join(', ')}`);
  });
});
