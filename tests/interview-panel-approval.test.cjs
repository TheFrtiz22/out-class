// Booked rooms whose interviewers wait for an owner: wording, the schedule-page notice's rooms, the
// owners' notice, and the interviewer's "waiting" answer on entry (and only theirs).
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs');
const { harness, id } = require('./helpers/interview-harness.cjs');

const WAITING = 'Waiting for an owner to approve this room’s interviewers.';
const DENIED = 'This interview isn’t available with your current access.';

test('wording names the real section, and the link opens it on the waiting round', () => {
  const api = harness().load('lib/interview-panel-approval.ts');
  assert.equal(api.INTERVIEWER_ACCESS_SECTION, 'Interviewer access and question editors');
  assert.equal(api.INTERVIEWER_ACCESS_PATH, 'Schedule › Edit schedule › “Interviewer access and question editors”');
  assert.equal(api.PANEL_WAITING_MESSAGE, WAITING);
  const href = new URL(api.interviewerAccessHref(id(1), id(3)), 'https://out-class.net');
  assert.equal(href.pathname, `/club/${id(1)}/workspace`);
  assert.deepEqual(Object.fromEntries(href.searchParams), { section: 'recruitment', tool: 'interviews', interviewTab: 'schedule', roundId: id(3), schedule: 'review', access: 'open' });
  assert.equal(new URL(api.interviewerAccessHref(id(1)), 'https://out-class.net').searchParams.has('roundId'), false);
  assert.equal(api.panelsWaitingSummary(1, true), '1 room’s interviewers can’t open their booked interviews until you approve them.');
  assert.equal(api.panelsWaitingSummary(3, false), 'Interviewers for 3 rooms can’t open their booked interviews until an owner approves them.');
  assert.deepEqual(api.panelsWaitingNotification('Mia Lee', 2), { title: 'Interviewers waiting for your approval',
    body: 'Mia Lee approved an interview schedule. Interviewers for 2 rooms can’t open their interviews until an owner approves them under Schedule › Edit schedule › “Interviewer access and question editors”.' });
  assert.match(api.panelsWaitingNotification(null, 1).body, /^A club leader approved an interview schedule\. Interviewers for 1 room can’t/);
});

test('the approval message says who acts, where, and only claims owners were told when they were', () => {
  const { scheduleApprovedMessage } = harness().load('lib/interview-panel-approval.ts');
  const waiting = 'Applicants were told their interview times. An owner approves the new rooms’ panels under Schedule › Edit schedule › “Interviewer access and question editors”; interviewers can open the interviews after that.';
  const now = 'Applicants were told their interview times. Interviewers can open these interviews now.';
  assert.equal(scheduleApprovedMessage({ panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 }), now);
  assert.equal(scheduleApprovedMessage({ panelsApproved: false, panelsWaiting: 1, ownersNotified: 0 }), waiting);
  assert.equal(scheduleApprovedMessage({ panelsApproved: false, panelsWaiting: 1, ownersNotified: 1 }), `${waiting} An owner has been notified.`);
  assert.equal(scheduleApprovedMessage({ panelsApproved: false, panelsWaiting: 2, ownersNotified: 2 }), `${waiting} 2 owners have been notified.`);
  // A non-owner's approval that only moved times within rooms an owner had already approved leaves nothing waiting.
  assert.equal(scheduleApprovedMessage({ panelsApproved: false, panelsWaiting: 0, ownersNotified: 0 }), now);
});

test('the review before approving says what happens to access: approved, kept, or left for an owner', () => {
  const { scheduleApprovalNote } = harness().load('lib/interview-panel-approval.ts');
  assert.equal(scheduleApprovalNote({ approvesPanels: true, leavesPanelsWaiting: false }), ' It also approves these panels.');
  assert.equal(scheduleApprovalNote({ approvesPanels: false, leavesPanelsWaiting: false }), ' Interviewers keep their access to these interviews.');
  assert.equal(scheduleApprovalNote({ approvesPanels: false, leavesPanelsWaiting: true }),
    ' New rooms’ panels then need an owner’s approval under Schedule › Edit schedule › “Interviewer access and question editors”; owners are notified.');
});

test('the screens use that wording: no "Interview access" screen, one section name, the notice and its link', () => {
  const importer = fs.readFileSync('components/interview-schedule-importer.tsx', 'utf8');
  assert.doesNotMatch(importer, /on Interview access/);
  assert.match(importer, /\{scheduleApprovalNote\(pending\)\}/, 'the review uses the shared note');
  assert.equal(fs.readFileSync('lib/interview-panel-approval.ts', 'utf8').match(/approval under \$\{INTERVIEWER_ACCESS_PATH\}; owners are notified/g)?.length, 1, 'the review names the real path');
  assert.match(importer, /\{scheduleApprovedMessage\(done\)\}/);
  const manager = fs.readFileSync('components/interviews/room-manager.tsx', 'utf8');
  assert.doesNotMatch(manager, /Interviewer access and question editors/, 'the heading comes from the shared constant');
  assert.match(manager, /<summary[^>]*>\{INTERVIEWER_ACCESS_SECTION\}<\/summary>/);
  assert.match(manager, /Panels waiting for approval/);
  assert.match(manager, /href=\{interviewerAccessHref\(clubId, waitingRound\)\}/);
  assert.match(manager, /\{interviewerAccess && <Button asChild[^>]*><a href=\{interviewerAccessHref/, 'only an owner gets the link');
  assert.doesNotMatch(fs.readFileSync('actions/interview-schedule.ts', 'utf8'), /on Interview access/);
});

test('rooms waiting: open, booked in their own round, a panel chosen, no owner approval, not per-slot panels', () => {
  const { roomsWaitingForPanelApproval } = harness().load('lib/interview-panel-approval.ts');
  const room = (n, extra = {}) => ({ id: id(n), roundId: id(3), isOpen: true, panelMemberIds: [id(20)], approvedPanelMemberIds: [], slots: [{ id: id(100 + n), panelScheduleVersionId: null }], ...extra });
  const rooms = [room(1), room(2, { approvedPanelMemberIds: [id(20)] }), room(3, { isOpen: false }), room(4, { panelMemberIds: [] }),
    room(5, { slots: [{ id: id(105), panelScheduleVersionId: id(9) }] }), room(6), room(7), room(8, { approvedPanelMemberIds: undefined })];
  const bookings = [1, 2, 3, 4, 5, 8].map(n => ({ roomId: id(n), roundId: id(3) })).concat([{ roomId: id(7), roundId: id(4) }]);
  // 6 has no booking; 7's only booking belongs to another round.
  assert.deepEqual(roomsWaitingForPanelApproval(rooms, bookings).map(r => r.id), [id(1), id(8)]);
  assert.deepEqual(roomsWaitingForPanelApproval(rooms, []), []);
});

test('owners are told once per approved schedule: other active owners only, no applicant in the text, nothing when no room waits', async () => {
  const created = [], h = harness();
  const owner = n => ({ userId: id(n), isOwner: true, status: 'ACTIVE', alumniSince: null });
  // 12 graduated and is kept as owner only to hand the club over: they can't approve, so they aren't told.
  const owners = [owner(10), owner(11), owner(12)];
  let ownerWhere;
  const tx = { $queryRaw: async (_sql, userId) => [{ graduatedAt: userId === id(12) ? new Date('2020-05-20') : null }],
    clubMember: { findMany: async ({ where }) => { ownerWhere = where; return owners.filter(o => o.userId !== where.userId.not); } },
    user: { findUnique: async () => ({ studentProfile: { firstName: 'Mia', lastName: 'Lee' } }) },
    userNotification: { createMany: async args => { created.push(args); return { count: args.data.length }; } } };
  const { notifyOwnersPanelsWaiting, panelsWaitingNotificationPrefix } = h.load('utils/interview-panel-approval.ts');
  assert.equal(await notifyOwnersPanelsWaiting(tx, { clubId: id(1), actorId: id(10), importId: id(7), rooms: [] }), 0);
  assert.equal(created.length, 0, 'no room waiting, no notice');
  assert.equal(await notifyOwnersPanelsWaiting(tx, { clubId: id(1), actorId: id(10), importId: id(7), rooms: [{ id: id(6), roundId: id(3) }, { id: id(8), roundId: id(4) }] }), 1);
  assert.deepEqual([ownerWhere.clubId, ownerWhere.isOwner, ownerWhere.userId, ownerWhere.status, ownerWhere.alumniSince, ownerWhere.user], [id(1), true, { not: id(10) }, 'ACTIVE', null, { disabledAt: null }]);
  assert.equal(created[0].skipDuplicates, true);
  assert.deepEqual(created[0].data, [{ userId: id(11), clubId: id(1), type: 'INTERVIEW', eventKey: `${panelsWaitingNotificationPrefix}${id(7)}`, title: 'Interviewers waiting for your approval',
    body: 'Mia Lee approved an interview schedule. Interviewers for 2 rooms can’t open their interviews until an owner approves them under Schedule › Edit schedule › “Interviewer access and question editors”.',
    href: `/club/${id(1)}/workspace?section=recruitment&tool=interviews&interviewTab=schedule&roundId=${id(3)}&schedule=review&access=open` }]);
  // Only the graduate is left besides the approver: nobody to tell, and no claim that someone was.
  owners.splice(1, 1);
  assert.equal(await notifyOwnersPanelsWaiting(tx, { clubId: id(1), actorId: id(10), importId: id(9), rooms: [{ id: id(6), roundId: id(3) }] }), 0);
  assert.equal(created.length, 1);
});

/** Member 11 (an interviewer, not an owner) is on a booked room's panel that no owner has approved; no grant exists yet. */
function waitingRoom() {
  const h = harness(), api = h.load('actions/interview-entry.ts');
  h.as(11);
  const me = h.members[1], other = h.members[2];
  h.assignments.splice(0, h.assignments.length);
  const room = { id: id(6), clubId: h.scope.clubId, roundId: h.scope.roundId, isOpen: true, panelApprovedBy: null, panelMemberIds: [me.id], approvedPanelMemberIds: [] };
  const booking = { id: id(4), applicationId: h.scope.applicationId, roundId: h.scope.roundId, slotId: id(5), slot: { id: id(5), roomId: room.id, room, panelScheduleVersionId: null, publishedPanelMemberIds: [] } };
  h.app.round.archivedAt = null;
  const state = { booking, recused: false };
  h.tx.interviewBooking.findUnique = async ({ where }) => state.booking && where.applicationId_roundId.applicationId === booking.applicationId && where.applicationId_roundId.roundId === booking.roundId ? state.booking : null;
  h.tx.clubMember.findFirst = async ({ where }) => h.members.find(m => m.userId === where.userId && m.clubId === where.clubId && m.isOwner && m.status === 'ACTIVE');
  h.tx.applicantRecusal.findFirst = async () => state.recused ? { id: id(70) } : null;
  // The real filters: club, application, status and (for the waiting check) the round.
  h.tx.application.findFirst = async ({ where }) => where.id === h.app.id && where.clubId === h.app.clubId
    && (typeof where.status === 'string' ? h.app.status === where.status : h.app.status !== 'DRAFTING') && (!where.roundId || where.roundId === h.app.roundId) ? h.app : null;
  return { h, api, me, other, room, booking, state, entry: (extra = {}) => api.resolveInterviewRoomEntry({ ...h.scope, ...extra }) };
}

test('an interviewer on an unapproved booked panel is told what the interview is waiting for; approval opens it', async () => {
  const x = waitingRoom();
  assert.deepEqual(await x.entry(), { unavailable: WAITING, waitingForApproval: true });
  assert.deepEqual(await x.entry({ bookingId: x.booking.id, slotId: x.booking.slotId, roomId: x.room.id }), { unavailable: WAITING, waitingForApproval: true });
  // An owner approves: the grant follows (syncBookingPanel) and the same request opens.
  Object.assign(x.room, { panelApprovedBy: x.h.members[0].userId, approvedPanelMemberIds: [x.me.id] });
  x.h.assignments.push({ id: id(500), applicationId: x.h.app.id, roundId: x.h.round.id, memberId: x.me.id, revokedAt: null, bookingManaged: true });
  assert.deepEqual(await x.entry(), { applicationId: x.h.scope.applicationId, roundId: x.h.scope.roundId });
});

test('also waiting: approval withdrawn by a panel edit, an approver who is no longer an owner, a grant given by hand', async () => {
  // A panel edit revoked the booking's grant and cleared the approval.
  let x = waitingRoom();
  x.h.assignments.push({ id: id(500), applicationId: x.h.app.id, roundId: x.h.round.id, memberId: x.me.id, revokedAt: new Date(), bookingManaged: true });
  assert.equal((await x.entry()).waitingForApproval, true);
  // The approving owner left: the room needs an owner again.
  x = waitingRoom();
  Object.assign(x.room, { panelApprovedBy: id(98), approvedPanelMemberIds: [x.me.id] });
  x.h.assignments.push({ id: id(500), applicationId: x.h.app.id, roundId: x.h.round.id, memberId: x.me.id, revokedAt: null, bookingManaged: true });
  assert.deepEqual(await x.entry(), { unavailable: WAITING, waitingForApproval: true });
  // Access given by hand, then the applicant was booked into a room nobody approved.
  x = waitingRoom();
  x.h.assignments.push({ id: id(500), applicationId: x.h.app.id, roundId: x.h.round.id, memberId: x.me.id, revokedAt: null, bookingManaged: false });
  assert.deepEqual(await x.entry(), { unavailable: WAITING, waitingForApproval: true });
});

test('every other block keeps the ordinary answer, so "waiting" reveals nothing but the member’s own place on that panel', async () => {
  const denied = async (change, extra) => { const x = waitingRoom(); await change(x); return x.entry(extra); };
  // Not on the room's panel: the same answer as an application that doesn't exist.
  const outsider = await denied(x => { x.room.panelMemberIds = [x.other.id]; });
  assert.deepEqual(outsider, { unavailable: DENIED });
  assert.deepEqual(await denied(() => {}, { applicationId: id(9) }), outsider);
  assert.deepEqual(await denied(() => {}, { clubId: id(8) }), outsider);
  assert.deepEqual(await denied(() => {}, { roundId: id(8) }), outsider);
  // Named on the panel, but something else is in the way.
  assert.deepEqual(await denied(x => { x.me.permissions = ['applicants.identify']; }), outsider, 'no longer an interviewer');
  assert.deepEqual(await denied(x => { x.me.status = 'REMOVED'; }), outsider, 'no longer a member');
  assert.deepEqual(await denied(x => { x.h.app.studentId = x.me.userId; }), outsider, 'their own application');
  assert.deepEqual(await denied(x => { x.h.round.anonymousReview = true; }), outsider, 'anonymous round');
  assert.deepEqual(await denied(x => { x.h.app.status = 'IN_REVIEW'; }), outsider, 'no longer interviewing');
  assert.deepEqual(await denied(x => { x.h.round.archivedAt = new Date(); }), outsider, 'archived round');
  assert.deepEqual(await denied(x => { x.room.isOpen = false; }), outsider, 'room closed');
  assert.deepEqual(await denied(x => { x.room.roundId = id(8); }), outsider, 'room of another round');
  assert.deepEqual(await denied(x => { x.booking.slot.panelScheduleVersionId = id(9); }), outsider, 'interviewers set per time slot');
  assert.deepEqual(await denied(x => { x.state.booking = null; }), outsider, 'no booking');
  assert.deepEqual(await denied(x => { x.h.assignments.push({ id: id(500), applicationId: x.h.app.id, roundId: x.h.round.id, memberId: x.me.id, revokedAt: new Date(), bookingManaged: false }); }), outsider, 'access an owner removed by hand');
  // A recusal keeps its own refusal path (never "waiting").
  const recused = waitingRoom(); recused.state.recused = true;
  await assert.rejects(recused.entry(), /stepped out/);
  // A link to another room or time is stale, not waiting.
  for (const key of ['bookingId', 'slotId', 'roomId']) assert.deepEqual(await denied(() => {}, { [key]: id(77) }), outsider, key);
  // An approved panel that simply doesn't include this member is not waiting either.
  const removed = await denied(x => { Object.assign(x.room, { panelApprovedBy: x.h.members[0].userId, panelMemberIds: [x.other.id], approvedPanelMemberIds: [x.other.id] });
    x.h.assignments.push({ id: id(500), applicationId: x.h.app.id, roundId: x.h.round.id, memberId: x.me.id, revokedAt: null, bookingManaged: false }); });
  assert.deepEqual(removed, { unavailable: 'This room assignment is no longer available.' });
});

test('a failure while checking for "waiting" keeps the ordinary denial instead of failing the page', async () => {
  const x = waitingRoom();
  // The denial comes first (no grant), so this lookup belongs to the waiting check alone.
  x.h.tx.interviewBooking.findUnique = async () => { throw Error('connection lost'); };
  const logged = [], original = console.error; console.error = (...args) => logged.push(args);
  try { assert.deepEqual(await x.entry(), { unavailable: DENIED }); } finally { console.error = original; }
  assert.deepEqual(logged, [['interview.entry.waiting_check_failed', { kind: 'Error' }]], 'logged without any applicant detail');
});
