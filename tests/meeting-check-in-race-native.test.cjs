const {unwrapActions}=require('./helpers/action-result.cjs');
// Two simultaneous QR check-ins by the same member on isolated native PostgreSQL,
// through the real issueMeetingCheckIn and checkInMeeting (meeting row FOR UPDATE,
// unique (eventId, studentId)). Run: node scripts/run-disposable-postgres.cjs security
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { databaseUrl, raceFixture } = require('./helpers/race-native.cjs');

test('two simultaneous check-ins by one member record one attendance', { skip: !databaseUrl, timeout: 120000 }, async t => {
  const { operator, load, as, race, user, club } = await raceFixture(t);
  const meetings = unwrapActions(load('actions/meetings.ts'));
  const c = await club();
  const leader = await user('leader'), member = await user('member');
  await operator.clubMember.create({ data: { clubId: c.id, userId: leader.id, isOwner: true } });
  await operator.clubMember.create({ data: { clubId: c.id, userId: member.id } });
  const meeting = await operator.meeting.create({ data: { clubId: c.id, title: 'General meeting', date: new Date(), location: 'Rice Hall', audience: 'MEMBERS', isPublic: false } });
  const { token } = await as(leader, () => meetings.issueMeetingCheckIn(c.id, meeting.id));

  const results = await race([member, () => meetings.checkInMeeting(meeting.id, token)], [member, () => meetings.checkInMeeting(meeting.id, token)]);
  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  assert.deepEqual(results.map(r => r.value.status).sort(), ['already-checked-in', 'checked-in']);
  assert.equal(results[0].value.checkedInAt, results[1].value.checkedInAt, 'both report the stored check-in');
  assert.equal(await operator.eventAttendance.count({ where: { eventId: meeting.id, studentId: member.id } }), 1);
});

// A whole room scans the same QR code within seconds. Each check-in may serialize with
// the leader closing or rotating the code, but members must not queue behind each other.
async function checkInFixture(t, options) {
  const fixture = await raceFixture(t, options);
  const meetings = unwrapActions(fixture.load('actions/meetings.ts'));
  const c = await fixture.club(), leader = await fixture.user('leader');
  await fixture.operator.clubMember.create({ data: { clubId: c.id, userId: leader.id, isOwner: true } });
  const meeting = await fixture.operator.meeting.create({ data: { clubId: c.id, title: 'Info session', date: new Date(), location: 'Rice Hall', audience: 'MEMBERS', isPublic: false } });
  const { token } = await fixture.as(leader, () => meetings.issueMeetingCheckIn(c.id, meeting.id));
  const member = async label => { const u = await fixture.user(label); await fixture.operator.clubMember.create({ data: { clubId: c.id, userId: u.id } }); return u; };
  return { ...fixture, meetings, meeting, token, member };
}

test('one member held inside check-in does not block another member', { skip: !databaseUrl, timeout: 120000 }, async t => {
  let holdUser = null, held, release;
  const holding = new Promise(resolve => { held = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await checkInFixture(t, { roundTripMs: 0, beforeStatement: async ({ model, operation, args }) => {
    // Pause the first member after their transaction has taken its meeting lock.
    if (holdUser && model === 'EventAttendance' && operation === 'findUnique' && args?.where?.eventId_studentId?.studentId === holdUser) { held(); await gate; }
  } });
  const first = await f.member('first'), second = await f.member('second');
  holdUser = first.id;
  const firstCall = f.as(first, () => f.meetings.checkInMeeting(f.meeting.id, f.token));
  await holding;
  const secondCall = f.as(second, () => f.meetings.checkInMeeting(f.meeting.id, f.token));
  const outcome = await Promise.race([secondCall.then(r => r.status), new Promise(resolve => setTimeout(() => resolve('waited'), 3000))]);
  release();
  await Promise.all([firstCall, secondCall]);
  assert.equal(outcome, 'checked-in', 'the second member checked in while the first was still in progress');
  assert.equal(await f.operator.eventAttendance.count({ where: { eventId: f.meeting.id } }), 2);
});

test('closing check-in still waits for check-ins in progress', { skip: !databaseUrl, timeout: 120000 }, async t => {
  let holdUser = null, held, release;
  const holding = new Promise(resolve => { held = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await checkInFixture(t, { roundTripMs: 0, beforeStatement: async ({ model, operation, args }) => {
    if (holdUser && model === 'EventAttendance' && operation === 'findUnique' && args?.where?.eventId_studentId?.studentId === holdUser) { held(); await gate; }
  } });
  const first = await f.member('first'); holdUser = first.id;
  const firstCall = f.as(first, () => f.meetings.checkInMeeting(f.meeting.id, f.token));
  await holding;
  const leader = await f.operator.clubMember.findFirst({ where: { clubId: f.meeting.clubId, isOwner: true } });
  const leaderUser = await f.operator.user.findUnique({ where: { id: leader.userId } });
  let closed = false;
  const closeCall = f.as(leaderUser, () => f.meetings.closeMeetingCheckIn(f.meeting.clubId, f.meeting.id)).then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(closed, false, 'closing waits for the check-in that already holds the meeting');
  release();
  assert.equal((await firstCall).status, 'checked-in');
  await closeCall;
});

// Real numbers for the launch question "can a full room check in at once?". The 2 ms
// round trip is the co-located iad1 functions to us-east-1 database path
// (docs/performance/region-co-location-20261104.md). OUTCLASS_CHECKIN_BURST=60,150 overrides sizes.
test('a room-sized burst of QR check-ins records each member exactly once', { skip: !databaseUrl, timeout: 600000 }, async t => {
  const sizes = (process.env.OUTCLASS_CHECKIN_BURST || '60,150').split(',').map(Number);
  for (const size of sizes) {
    const f = await checkInFixture(t, { roundTripMs: 2 });
    const members = [];
    for (let i = 0; i < size; i++) members.push(await f.member(`burst${i}`));
    const started = Date.now();
    const results = await f.race(...members.map(m => [m, async () => { const at = Date.now(); const r = await f.meetings.checkInMeeting(f.meeting.id, f.token); return { ...r, ms: Date.now() - at }; }]));
    const wall = Date.now() - started;
    const good = results.filter(r => r.ok).map(r => r.value.ms).sort((a, b) => a - b);
    const failed = results.filter(r => !r.ok);
    const pct = p => good.length ? good[Math.min(good.length - 1, Math.floor(p * good.length))] : null;
    const stored = await f.operator.eventAttendance.count({ where: { eventId: f.meeting.id } });
    t.diagnostic(`check-in burst members=${size}: ${good.length}/${size} checked in, stored ${stored}, p50=${pct(0.5)}ms p95=${pct(0.95)}ms max=${pct(1)}ms wall=${wall}ms errors=${JSON.stringify([...new Set(failed.map(r => r.error))])}`);
    assert.equal(stored, good.length, 'every successful check-in is stored exactly once');
    assert.equal(failed.length, 0, `every member in a ${size}-person room checks in`);
  }
});

// Removing a mistaken record (actions/meeting-attendance.ts), through the production database role.
test('a leader removes one mistaken record: once, only in their club, and the person can check in again', { skip: !databaseUrl, timeout: 120000 }, async t => {
  const f = await checkInFixture(t);
  const remove = unwrapActions(f.load('actions/meeting-attendance.ts')).removeMeetingAttendance;
  const { operator, meeting } = f, clubId = meeting.clubId;
  const jack = await f.member('jack'), gia = await f.member('gia');
  const lead = await f.member('lead'), viewer = await f.member('viewer'), uploader = await f.member('uploader'), outsider = await f.user('outsider');
  const grant = (user, permissions) => operator.clubMember.update({ where: { userId_clubId: { userId: user.id, clubId } }, data: { permissions } });
  await grant(lead, ['meetings.attendance', 'meetings.manage']); await grant(viewer, ['meetings.attendance']); await grant(uploader, ['meetings.attendance', 'attendance.import']);
  const record = async user => (await operator.eventAttendance.findFirstOrThrow({ where: { eventId: meeting.id, studentId: user.id } })).id;
  for (const user of [jack, gia]) await f.as(user, () => f.meetings.checkInMeeting(meeting.id, f.token));
  const target = { clubId, meetingId: meeting.id, attendanceId: await record(jack) };
  const present = () => operator.eventAttendance.count({ where: { eventId: meeting.id } });

  // Viewing attendance is not enough; neither is being the person or a leader of another club.
  await assert.rejects(f.as(viewer, () => remove(target)), /can see attendance but not change it/);
  await assert.rejects(f.as(jack, () => remove(target)), /Permission denied/);
  await assert.rejects(f.as(outsider, () => remove(target)), /Permission denied/);
  const other = await f.club(); await operator.clubMember.create({ data: { clubId: other.id, userId: outsider.id, isOwner: true } });
  const otherMeeting = await operator.meeting.create({ data: { clubId: other.id, title: 'Theirs', date: new Date(), location: 'Clark', audience: 'MEMBERS', isPublic: false } });
  await assert.rejects(f.as(outsider, () => remove({ ...target, clubId: other.id })), /no longer on the list/);
  await assert.rejects(f.as(outsider, () => remove({ ...target, clubId: other.id, meetingId: otherMeeting.id })), /no longer on the list/);
  await operator.club.update({ where: { id: clubId }, data: { suspendedAt: new Date() } });
  await assert.rejects(f.as(lead, () => remove(target)), /suspended/i);
  await operator.club.update({ where: { id: clubId }, data: { suspendedAt: null } });
  assert.equal(await present(), 2);

  // Two leaders press Remove together: one removal, one audit row, and the other is told.
  const results = await f.race([lead, () => remove(target)], [uploader, () => remove(target)]);
  assert.deepEqual(results.map(r => r.ok).sort(), [false, true], JSON.stringify(results));
  assert.match(results.find(r => !r.ok).error, /no longer on the list/);
  assert.equal(await present(), 1);
  assert.ok(await record(gia), 'nobody else is touched');
  const audits = await operator.auditLog.findMany({ where: { clubId, action: 'meeting.attendance.remove' } });
  assert.equal(audits.length, 1); assert.equal(audits[0].targetId, meeting.id); assert.equal(audits[0].details.studentId, jack.id);

  assert.equal((await f.as(jack, () => f.meetings.checkInMeeting(meeting.id, f.token))).status, 'checked-in');
  assert.equal(await present(), 2);
});
