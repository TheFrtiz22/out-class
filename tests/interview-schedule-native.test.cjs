// Interview schedule upload against real PostgreSQL and Prisma: download the sheet, fill in times
// booked outside OutClass, preview, confirm, and open the interview as an interviewer; and the notice an
// uploader gets when someone else discards or replaces their pending schedule.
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
    // Synthetic session; capability checks read the real membership rows.
    '@/utils/auth': {
      requireAuth: async () => ({ user: { id: userId } }),
      requireClubPermission: async (clubId, permissions) => {
        const membership = await prisma.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } });
        if (!membership || membership.status !== 'ACTIVE' || !permissions.every(p => membership.isOwner || membership.permissions.includes(p))) throw Error('Denied');
        return { user: { id: userId }, membership };
      },
    },
    '@/utils/support-audit': { auditSupportAction: async () => {}, supportContext: async () => null },
    '@/utils/club-write-transaction': { clubWriteTransaction: (work, limits) => prisma.$transaction(work, limits), contentionResult: (_path, run) => run(), retryTransactionConflict: run => run() },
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
  return load;
}

test('native interview schedule: download, fill in, save for approval, approve, interview, move in place (non-owner and owner), re-panel; permission-gated; owner panels', { skip: !databaseUrl, timeout: 180000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async first => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@virginia.edu`, timezone: 'America/New_York',
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [owner, manager, ivy, ian, rex, ada, ben, cara, dan, eve] = await Promise.all(['Owner', 'Manager', 'Ivy', 'Ian', 'Rex', 'Ada', 'Ben', 'Cara', 'Dan', 'Eve'].map(person));
    const club = await prisma.club.create({ data: { name: `Schedule ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    const interviewerCaps = ['applications.review', 'applicants.identify'];
    await prisma.clubMember.create({ data: { clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER', interviewOffices: ['PRESIDENT'] } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: manager.id, accessRole: 'ADMIN', permissions: ['interviews.import', 'interviews.manage', 'applicants.identify', 'applications.review', 'data.export'] } });
    const ivyM = await prisma.clubMember.create({ data: { clubId: club.id, userId: ivy.id, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
    const ianM = await prisma.clubMember.create({ data: { clubId: club.id, userId: ian.id, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
    // Rex manages interviews and sees names but wasn't granted the upload permission; he also can't be on a panel.
    await prisma.clubMember.create({ data: { clubId: club.id, userId: rex.id, accessRole: 'MEMBER', permissions: ['interviews.manage', 'applicants.identify'] } });
    const r1 = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Application', order: 0, type: 'APPLICATION_REVIEW' } });
    const r2 = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Interview', order: 1, type: 'INTERVIEW' } });
    const apply = (studentId, roundId, status) => prisma.application.create({ data: { clubId: club.id, studentId, roundId, status, submittedAt: new Date() } });
    const [appAda, appBen, appCara, appDan, appEve] = [await apply(ada.id, r2.id, 'INTERVIEWING'), await apply(ben.id, r2.id, 'INTERVIEWING'), await apply(cara.id, r2.id, 'INTERVIEWING'), await apply(dan.id, r1.id, 'IN_REVIEW'), await apply(eve.id, r2.id, 'INTERVIEWING')];
    await prisma.userNotification.deleteMany({ where: { userId: { in: [ada.id, ben.id, cara.id, eve.id] } } });
    const applicantNotices = () => prisma.userNotification.count({ where: { userId: { in: [ada.id, ben.id] } } });
    // Cara booked herself in OutClass earlier: an ordinary room with an approved panel.
    const selfRoom = await prisma.interviewRoom.create({ data: { clubId: club.id, roundId: r2.id, name: 'Club room', location: 'Clark 101', kind: 'IN_PERSON', timezone: 'America/New_York', duration: 30,
      panelMemberIds: [ivyM.id], approvedPanelMemberIds: [ivyM.id], panelApprovedBy: owner.id } });
    const selfSlot = await prisma.interviewSlot.create({ data: { clubId: club.id, roomId: selfRoom.id, startTime: new Date('2030-02-05T23:00:00Z'), endTime: new Date('2030-02-05T23:30:00Z'), location: 'Clark 101' } });
    const caraBooking = await prisma.interviewBooking.create({ data: { slotId: selfSlot.id, applicationId: appCara.id, roundId: r2.id } });

    const ownerLoad = loader(prisma, owner.id);
    // 1. Download the sheet through the real export route: everyone interviewing in this round, Cara's time filled in.
    const { GET } = ownerLoad('app/api/club-exports/route.ts');
    const res = await GET(new Request(`https://out-class.net/api/club-exports?clubId=${club.id}&kind=interview-schedule&roundId=${r2.id}`));
    assert.equal(res.status, 200);
    const { parseScheduleSheet } = ownerLoad('lib/interview-schedule-sheet.ts');
    const downloaded = parseScheduleSheet(await res.text());
    assert.deepEqual(downloaded.map(r => r.outclassId).sort(), [appAda.id, appBen.id, appCara.id, appEve.id].sort(), 'interviewing applicants in the round only');
    const caraRow = downloaded.find(r => r.outclassId === appCara.id);
    assert.deepEqual([caraRow.date, caraRow.start, caraRow.end, caraRow.timezone, caraRow.room, caraRow.location, caraRow.interviewers],
      ['2030-02-05', '18:00', '18:30', 'America/New_York', 'Club room', 'Clark 101', ivy.email]);

    // 2. Fill in Ada and Ben for the same group slot; Cara's row is left as downloaded.
    const { toCsv } = ownerLoad('lib/csv.ts');
    const header = ['OutClass ID', 'Computing ID', 'Round', 'Date', 'Start', 'End', 'Time zone', 'Room', 'Location', 'Interviewers'];
    const sheet = rows => toCsv(header, rows);
    const panel = `${ivy.email}; ${ian.email.toUpperCase()}`;
    const rowFor = (app, start, end, over = {}) => [app.id, '', 'Interview', over.date ?? '2/4/2030', start, end, 'America/New_York', over.room ?? 'Room A', over.location ?? 'Rice 120', over.panel ?? panel];
    const csv = sheet([rowFor(appAda, '6:00 PM', '6:30 PM'), rowFor(appBen, '6:00 PM', '6:30 PM'),
      [appCara.id, '', 'Interview', caraRow.date, caraRow.start, caraRow.end, caraRow.timezone, caraRow.room, caraRow.location, caraRow.interviewers],
      rowFor(appDan, '7:00 PM', '7:30 PM', { panel: rex.email })]);
    const input = { clubId: club.id, filename: 'schedule.csv', csv };

    // 3. Without the "Upload and approve interview schedules" permission: refused, even with interview management.
    const rexActions = loader(prisma, rex.id)('actions/interview-schedule.ts');
    await assert.rejects(rexActions.previewInterviewSchedule(input), /Denied/);

    // 4. The manager (granted the permission, not an owner) checks and saves it. Nothing is booked, no one is told.
    const managerActions = loader(prisma, manager.id)('actions/interview-schedule.ts');
    const preview = await managerActions.previewInterviewSchedule(input);
    assert.equal(preview.ok, true, preview.error);
    assert.deepEqual(preview.data.rows.map(r => r.status), ['READY', 'READY', 'UNCHANGED', 'NOT_INTERVIEWING']);
    assert.match(preview.data.rows[3].message, /^Only applicants invited to interview can be scheduled/, 'Dan is still in Application Review, whatever the Round cell says');
    assert.equal(preview.data.rows[0].when, 'Mon, Feb 4, 6:00 PM EST – 6:30 PM');
    assert.deepEqual(preview.data.rows[0].interviewers, ['Ivy Test', 'Ian Test']);
    const saved = await managerActions.saveInterviewSchedule(input);
    assert.equal(saved.ok, true, saved.error);
    const stored = await prisma.interviewScheduleImport.findUniqueOrThrow({ where: { id: saved.data.id } });
    assert.deepEqual([stored.status, stored.csv === csv, stored.uploadedById], ['PENDING', true, manager.id]);
    assert.equal(await prisma.interviewBooking.count({ where: { slot: { clubId: club.id } } }), 1, 'saving books nothing');
    assert.equal(await applicantNotices(), 0, 'saving tells no applicant');

    // 5. The owner reviews it (approving also approves the panels) and approves.
    const { getPendingInterviewSchedule, approveInterviewSchedule, discardInterviewSchedule, saveInterviewSchedule } = ownerLoad('actions/interview-schedule.ts');
    const pending = await getPendingInterviewSchedule(club.id);
    assert.equal(pending.ok, true, pending.error);
    assert.deepEqual([pending.data.id, pending.data.filename, pending.data.uploadedBy, pending.data.approvesPanels, pending.data.leavesPanelsWaiting, pending.data.summary.ready], [saved.data.id, 'schedule.csv', 'Manager Test', true, false, 2]);
    const confirmed = await approveInterviewSchedule({ clubId: club.id, importId: pending.data.id, planKey: pending.data.planKey });
    assert.equal(confirmed.ok, true, confirmed.error);
    assert.deepEqual(confirmed.data, { booked: 2, moved: 0, rooms: 1, panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 });
    assert.equal(await prisma.userNotification.count({ where: { clubId: club.id, eventKey: { startsWith: 'interview-panels-waiting:' } } }), 0, 'an owner’s approval leaves nothing waiting');
    const room = await prisma.interviewRoom.findFirstOrThrow({ where: { clubId: club.id, name: 'Room A' }, include: { slots: { include: { bookings: true } } } });
    assert.deepEqual([room.roundId, room.location, room.kind, room.panelApprovedBy, [...room.approvedPanelMemberIds].sort(), [...room.panelMemberIds].sort()],
      [r2.id, 'Rice 120', 'IN_PERSON', owner.id, [ivyM.id, ianM.id].sort(), [ivyM.id, ianM.id].sort()]);
    assert.equal(room.slots.length, 1);
    // The schedule page knows which rooms came from a sheet. This round also has a room of OutClass times, so it
    // keeps its scheduling steps; a round of sheet rooms only would show what the sheets booked instead.
    const workspace = await ownerLoad('actions/interview-rooms.ts').getRoomWorkspace(club.id);
    assert.deepEqual(workspace.rooms.filter(r => r.roundId === r2.id).map(r => [r.name, r.imported]).sort(), [['Club room', false], ['Room A', true]]);
    const { sheetOnlyRound } = ownerLoad('lib/interview-scheduling-ui.ts');
    assert.equal(sheetOnlyRound(workspace.rooms, r2.id), false, 'a round with OutClass times is not sheet-only');
    assert.equal(sheetOnlyRound(workspace.rooms.filter(r => r.imported), r2.id), true);
    assert.deepEqual([room.slots[0].startTime.toISOString(), room.slots[0].capacity, room.slots[0].bookings.map(b => b.applicationId).sort()],
      ['2030-02-04T23:00:00.000Z', 2, [appAda.id, appBen.id].sort()]);
    const grants = await prisma.interviewPanelAssignment.findMany({ where: { roundId: r2.id, revokedAt: null, applicationId: { in: [appAda.id, appBen.id] } } });
    assert.deepEqual(grants.map(g => `${g.applicationId}:${g.memberId}:${g.bookingManaged}:${g.grantedBy}`).sort(),
      [appAda.id, appBen.id].flatMap(a => [ivyM.id, ianM.id].map(m => `${a}:${m}:true:${owner.id}`)).sort());
    assert.equal(await applicantNotices(), 2, 'applicants get the usual booking notice on approval');
    assert.ok(await prisma.userNotification.count({ where: { userId: ivy.id, type: 'INTERVIEW' } }) >= 2, 'interviewers get the usual assignment notice');
    assert.equal((await prisma.interviewBooking.findUnique({ where: { id: caraBooking.id } })).slotId, selfSlot.id, 'Cara’s own booking is untouched');
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'interview.schedule-import.booking' } }), 2);
    const decided = await prisma.interviewScheduleImport.findUniqueOrThrow({ where: { id: saved.data.id } });
    assert.deepEqual([decided.status, decided.csv, decided.decidedById], ['APPROVED', null, owner.id], 'the stored file is cleared once approved');
    assert.equal((await getPendingInterviewSchedule(club.id)).data, null);
    const twice = await approveInterviewSchedule({ clubId: club.id, importId: pending.data.id, planKey: pending.data.planKey });
    assert.equal(twice.ok, false); assert.match(twice.error, /already approved or discarded/);

    // 6. Ivy opens the interview room and sees both applicants, ready to open.
    const entries = await loader(prisma, ivy.id)('actions/interview-entry.ts').getAssignedInterviewRooms(club.id);
    const imported = entries.filter(e => e.roomName === 'Room A');
    assert.deepEqual(imported.map(e => [e.applicationId, e.canOpen, e.cancelled]).sort(), [[appAda.id, true, false], [appBen.id, true, false]].sort());
    const entry = await loader(prisma, ian.id)('actions/interview-entry.ts').resolveInterviewRoomEntry({ clubId: club.id, applicationId: appAda.id, roundId: r2.id });
    assert.deepEqual(entry, { applicationId: appAda.id, roundId: r2.id });

    // 7. The schedule changed: Ada moves to 7 PM in the same room with the same panel; Ben stays. The manager
    // (not an owner) saves and approves it. Ada isn't being added to the panel the owner approved (she is
    // already on it), so she stays in that room: same booking, same access, one "time changed" notice.
    const titles = async userId => (await prisma.userNotification.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } })).map(n => n.title);
    const clearNotices = () => prisma.userNotification.deleteMany({ where: { userId: { in: [ada.id, ben.id, ivy.id, ian.id] } } });
    const roomsNamedA = () => prisma.interviewRoom.findMany({ where: { clubId: club.id, name: 'Room A' }, include: { slots: { include: { bookings: true }, orderBy: { startTime: 'asc' } } }, orderBy: { createdAt: 'asc' } });
    const shape = rooms => rooms.map(r => [r.panelApprovedBy, r.slots.map(s => [s.startTime.toISOString(), s.capacity, s.bookings.map(b => b.applicationId)])]);
    const adaGrants = async () => (await prisma.interviewPanelAssignment.findMany({ where: { applicationId: appAda.id, roundId: r2.id }, orderBy: { memberId: 'asc' } })).map(g => [g.id, g.memberId, g.bookingId, g.grantedBy, g.revokedAt]);
    const adaBefore = await prisma.interviewBooking.findUniqueOrThrow({ where: { applicationId_roundId: { applicationId: appAda.id, roundId: r2.id } } });
    const grantsBefore = await adaGrants();
    assert.deepEqual(grantsBefore.map(g => [g[2], g[3], g[4]]), [[adaBefore.id, owner.id, null], [adaBefore.id, owner.id, null]]);
    await clearNotices();
    const moved = sheet([rowFor(appAda, '7:00 PM', '7:30 PM'), rowFor(appBen, '6:00 PM', '6:30 PM')]);
    assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: moved })).ok, true);
    const movePending = await managerActions.getPendingInterviewSchedule(club.id);
    assert.deepEqual([movePending.data.rows.map(r => r.status), movePending.data.approvesPanels, movePending.data.leavesPanelsWaiting], [['MOVE', 'UNCHANGED'], false, false], 'a move within the approved room leaves no panel waiting');
    const moveDone = await managerActions.approveInterviewSchedule({ clubId: club.id, importId: movePending.data.id, planKey: movePending.data.planKey });
    assert.equal(moveDone.ok, true, moveDone.error);
    assert.deepEqual(moveDone.data, { booked: 0, moved: 1, rooms: 0, panelsApproved: false, panelsWaiting: 0, ownersNotified: 0 }, 'no second room');
    assert.deepEqual(shape(await roomsNamedA()), [[owner.id, [['2030-02-04T23:00:00.000Z', 2, [appBen.id]], ['2030-02-05T00:00:00.000Z', 1, [appAda.id]]]]],
      'one Room A, still approved by the owner, holding Ben at 6 and Ada at 7');
    const adaMoved = await prisma.interviewBooking.findUniqueOrThrow({ where: { applicationId_roundId: { applicationId: appAda.id, roundId: r2.id } } });
    assert.equal(adaMoved.id, adaBefore.id, 'the same booking, at a new time');
    assert.deepEqual(await adaGrants(), grantsBefore, 'the panel keeps the very same access: not revoked, not granted again');
    const ivyRooms = () => loader(prisma, ivy.id)('actions/interview-entry.ts').getAssignedInterviewRooms(club.id);
    assert.deepEqual((await ivyRooms()).filter(e => e.applicationId === appAda.id).map(e => [e.roomName, e.canOpen, e.cancelled]), [['Room A', true, false]], 'Ivy still opens Ada’s interview');
    assert.deepEqual(await titles(ada.id), ['Interview time changed'], 'one notice, not a cancellation and a confirmation');
    assert.deepEqual(await titles(ben.id), [], 'Ben, unchanged, is told nothing');
    assert.deepEqual([await titles(ivy.id), await titles(ian.id)], [['Interview time changed'], ['Interview time changed']], 'each interviewer is told once');
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'interview.schedule-import.booking' } }), 2, 'still marked as the import’s booking');
    assert.deepEqual((await prisma.auditLog.findMany({ where: { clubId: club.id, action: 'interview.schedule-import.booking.move' } })).map(a => [a.targetId, a.actorId, a.details.keptRoom]), [[adaBefore.id, manager.id, true]]);

    // Ivy's inbox says the time changed, with the interview's current details and a link to it.
    const ivyInbox = async () => (await loader(prisma, ivy.id)('actions/communications.ts').getDurableNotifications()).items.map(n => [n.title, n.body, n.href]);
    const [inboxTitle, inboxBody, inboxHref] = (await ivyInbox())[0];
    assert.equal(inboxTitle, 'Interview time changed · Interview');
    assert.match(inboxBody, /^Ada Test · Room A · .*7:00/);
    assert.ok(inboxHref.includes(adaBefore.id) && inboxHref.includes(adaMoved.slotId), 'opens the interview at its new time');
    // An email or push still waiting to go out is dropped once she loses access, like an assignment notice.
    const { notificationStillCurrent } = ownerLoad('utils/notification-currency.ts');
    const movedNotice = await prisma.userNotification.findFirstOrThrow({ where: { userId: ivy.id } });
    const current = () => prisma.$transaction(tx => notificationStillCurrent(tx, movedNotice, ivy.id, 'https://out-class.net'));
    assert.equal(await current(), true);
    const ivyGrant = { applicationId_roundId_memberId: { applicationId: appAda.id, roundId: r2.id, memberId: ivyM.id } };
    await prisma.interviewPanelAssignment.update({ where: ivyGrant, data: { revokedAt: new Date() } });
    assert.equal(await current(), false);
    await prisma.interviewPanelAssignment.update({ where: ivyGrant, data: { revokedAt: null } });

    // 7b. An owner approves a move too: Ben and Ada swap times (Ben's row first, so he joins Ada's slot before
    // she leaves it). Same room, same bookings, same access, one notice each, and no seat left over at 7.
    await clearNotices();
    const swap = sheet([rowFor(appBen, '7:00 PM', '7:30 PM'), rowFor(appAda, '6:00 PM', '6:30 PM')]);
    assert.equal((await saveInterviewSchedule({ ...input, csv: swap })).ok, true);
    const swapPending = (await getPendingInterviewSchedule(club.id)).data;
    assert.deepEqual([swapPending.rows.map(r => r.status), swapPending.approvesPanels], [['MOVE', 'MOVE'], true]);
    const swapDone = await approveInterviewSchedule({ clubId: club.id, importId: swapPending.id, planKey: swapPending.planKey });
    assert.equal(swapDone.ok, true, swapDone.error);
    assert.deepEqual(swapDone.data, { booked: 0, moved: 2, rooms: 0, panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 });
    assert.deepEqual(shape(await roomsNamedA()), [[owner.id, [['2030-02-04T23:00:00.000Z', 1, [appAda.id]], ['2030-02-05T00:00:00.000Z', 1, [appBen.id]]]]]);
    assert.equal((await prisma.interviewBooking.findUniqueOrThrow({ where: { applicationId_roundId: { applicationId: appAda.id, roundId: r2.id } } })).id, adaBefore.id);
    assert.deepEqual(await adaGrants(), grantsBefore);
    assert.deepEqual([await titles(ada.id), await titles(ben.id)], [['Interview time changed'], ['Interview time changed']]);
    assert.deepEqual((await titles(ivy.id)).sort(), ['Interview time changed', 'Interview time changed'], 'Ivy: one notice per moved interview');
    assert.deepEqual((await ivyRooms()).filter(e => e.roomName === 'Room A').map(e => [e.applicationId, e.canOpen]).sort(), [[appAda.id, true], [appBen.id, true]].sort());

    // Ada joins Ben at 7, goes back to 6, and joins him again: Ben's slot is the same one both times, and
    // everyone is still told about every change.
    await clearNotices();
    for (const [start, end] of [['7:00 PM', '7:30 PM'], ['6:00 PM', '6:30 PM'], ['7:00 PM', '7:30 PM'], ['6:00 PM', '6:30 PM']]) {
      assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: sheet([rowFor(appAda, start, end), rowFor(appBen, '7:00 PM', '7:30 PM')]) })).ok, true);
      const next = (await managerActions.getPendingInterviewSchedule(club.id)).data;
      const result = await managerActions.approveInterviewSchedule({ clubId: club.id, importId: next.id, planKey: next.planKey });
      assert.deepEqual(result.data, { booked: 0, moved: 1, rooms: 0, panelsApproved: false, panelsWaiting: 0, ownersNotified: 0 }, result.error);
    }
    for (const userId of [ada.id, ivy.id, ian.id]) assert.deepEqual(await titles(userId), Array(4).fill('Interview time changed'));
    assert.deepEqual(await titles(ben.id), []);
    assert.deepEqual(await adaGrants(), grantsBefore);

    // 7c. A different panel is a different room. The manager moves Ada to Ivy alone: a non-owner never adds
    // an applicant to a panel an owner approved, so Ada goes to a new Room A whose panel waits for an owner,
    // the old booking is cancelled and the new one confirmed, and nobody can open her interview until then.
    await clearNotices();
    const repanel = sheet([rowFor(appAda, '6:00 PM', '6:30 PM', { panel: ivy.email }), rowFor(appBen, '7:00 PM', '7:30 PM')]);
    assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: repanel })).ok, true);
    const repanelPending = (await managerActions.getPendingInterviewSchedule(club.id)).data;
    assert.deepEqual([repanelPending.rows.map(r => r.status), repanelPending.leavesPanelsWaiting], [['MOVE', 'UNCHANGED'], true], 'a new panel is a new room an owner approves');
    const repanelDone = await managerActions.approveInterviewSchedule({ clubId: club.id, importId: repanelPending.id, planKey: repanelPending.planKey });
    assert.equal(repanelDone.ok, true, repanelDone.error);
    assert.deepEqual(repanelDone.data, { booked: 0, moved: 1, rooms: 1, panelsApproved: false, panelsWaiting: 1, ownersNotified: 1 });
    // The owner is told once, with a link straight to the section; the approver is not, and no applicant is named.
    const waitingNotice = key => prisma.userNotification.findMany({ where: { clubId: club.id, eventKey: `interview-panels-waiting:${key}` } });
    const moveNotices = await waitingNotice(repanelPending.id);
    assert.deepEqual(moveNotices.map(n => [n.userId, n.type, n.title]), [[owner.id, 'INTERVIEW', 'Interviewers waiting for your approval']]);
    assert.match(moveNotices[0].body, /^Manager Test approved an interview schedule\. Interviewers for 1 room can’t open their interviews until an owner approves them under Schedule › Edit schedule › “Interviewer access and question editors”\.$/);
    assert.doesNotMatch(moveNotices[0].body, /Ada/);
    const moveHref = new URL(moveNotices[0].href, 'https://out-class.net');
    assert.deepEqual([moveHref.pathname, ...['section', 'tool', 'interviewTab', 'roundId', 'schedule', 'access'].map(k => moveHref.searchParams.get(k))],
      [`/club/${club.id}/workspace`, 'recruitment', 'interviews', 'schedule', r2.id, 'review', 'open']);
    // Ivy is on the waiting room's panel: opening Ada's interview says what it is waiting for.
    const entryFor = (userId, applicationId) => loader(prisma, userId)('actions/interview-entry.ts').resolveInterviewRoomEntry({ clubId: club.id, applicationId, roundId: r2.id });
    const waitingEntry = { unavailable: 'Waiting for an owner to approve this room’s interviewers.', waitingForApproval: true };
    assert.deepEqual(await entryFor(ivy.id, appAda.id), waitingEntry);
    // Ben's room is still approved, so nothing about him changed.
    assert.deepEqual(await entryFor(ivy.id, appBen.id), { applicationId: appBen.id, roundId: r2.id });
    const roomsA = await roomsNamedA();
    assert.deepEqual(shape(roomsA), [
      [owner.id, [['2030-02-05T00:00:00.000Z', 2, [appBen.id]]]],
      [null, [['2030-02-04T23:00:00.000Z', 1, [appAda.id]]]],
    ], 'the owner-approved room keeps Ben; Ada waits in a new room');
    assert.deepEqual(roomsA[1].panelMemberIds, [ivyM.id]);
    assert.equal(await prisma.interviewPanelAssignment.count({ where: { applicationId: appAda.id, roundId: r2.id, revokedAt: null } }), 0);
    assert.deepEqual(await titles(ada.id), ['Interview booking cancelled', 'Interview confirmed']);
    // The owner approves that panel on Interview access, and access follows Ada's new booking.
    const approvedA = await ownerLoad('actions/interview-access-setup.ts').approveInterviewRoomPanel({ confirm: true, clubId: club.id, roomId: roomsA[1].id, revision: roomsA[1].panelApprovalRevision, panelMemberIds: roomsA[1].panelMemberIds });
    assert.notEqual(approvedA?.ok, false, approvedA?.error);
    const adaBooking = roomsA[1].slots[0].bookings[0];
    assert.deepEqual((await prisma.interviewPanelAssignment.findMany({ where: { applicationId: appAda.id, roundId: r2.id, revokedAt: null } })).map(g => [g.memberId, g.bookingId]), [[ivyM.id, adaBooking.id]], 'panel access follows the new booking once an owner approves');
    assert.deepEqual(await entryFor(ivy.id, appAda.id), { applicationId: appAda.id, roundId: r2.id }, 'the owner’s approval ends the wait');
    const again = parseScheduleSheet(await (await GET(new Request(`https://out-class.net/api/club-exports?clubId=${club.id}&kind=interview-schedule&roundId=${r2.id}`))).text());
    assert.deepEqual([again.find(r => r.outclassId === appAda.id).start, again.find(r => r.outclassId === appAda.id).interviewers], ['18:00', ivy.email]);

    // 8. A new room approved by the manager: Eve is booked (and told), but her panel waits for an owner;
    // Ian can't open her interview until the owner approves it; he is told what it is waiting for.
    const eveSheet = sheet([rowFor(appEve, '8:00 PM', '8:30 PM', { room: 'Room B', location: 'https://zoom.us/j/123', panel: ian.email })]);
    assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: eveSheet })).ok, true);
    const evePending = (await managerActions.getPendingInterviewSchedule(club.id)).data;
    const eveDone = await managerActions.approveInterviewSchedule({ clubId: club.id, importId: evePending.id, planKey: evePending.planKey });
    assert.deepEqual(eveDone.data, { booked: 1, moved: 0, rooms: 1, panelsApproved: false, panelsWaiting: 1, ownersNotified: 1 });
    assert.deepEqual((await waitingNotice(evePending.id)).map(n => n.userId), [owner.id], 'one notice per approved schedule');
    assert.equal(await prisma.userNotification.count({ where: { clubId: club.id, eventKey: { startsWith: 'interview-panels-waiting:' } } }), 2);
    const roomB = await prisma.interviewRoom.findFirstOrThrow({ where: { clubId: club.id, name: 'Room B' } });
    assert.deepEqual([roomB.kind, roomB.panelMemberIds, roomB.approvedPanelMemberIds, roomB.panelApprovedBy], ['VIRTUAL', [ianM.id], [], null]);
    assert.equal(await prisma.interviewPanelAssignment.count({ where: { applicationId: appEve.id, revokedAt: null } }), 0);
    assert.equal(await prisma.userNotification.count({ where: { userId: eve.id } }), 1, 'Eve is told her time on approval');
    const ianEntries = () => loader(prisma, ian.id)('actions/interview-entry.ts').getAssignedInterviewRooms(club.id);
    assert.equal((await ianEntries()).some(e => e.applicationId === appEve.id), false);
    // Only Ian is on Room B's panel. Ivy (an interviewer, not on it) and Rex (not an interviewer) get the
    // ordinary denial, identical to the one for an application that doesn't exist.
    assert.deepEqual(await entryFor(ian.id, appEve.id), waitingEntry);
    const denied = { unavailable: 'This interview isn’t available with your current access.' };
    assert.deepEqual(await entryFor(ivy.id, appEve.id), denied);
    assert.deepEqual(await entryFor(rex.id, appEve.id), denied);
    assert.deepEqual(await entryFor(ivy.id, randomUUID()), denied);
    // A wrong room in the link is not "waiting": the link itself is stale.
    assert.deepEqual(await loader(prisma, ian.id)('actions/interview-entry.ts').resolveInterviewRoomEntry({ clubId: club.id, applicationId: appEve.id, roundId: r2.id, roomId: roomsA[0].id }), denied);
    const approvedPanel = await ownerLoad('actions/interview-access-setup.ts').approveInterviewRoomPanel({ confirm: true, clubId: club.id, roomId: roomB.id, revision: roomB.panelApprovalRevision, panelMemberIds: [ianM.id] });
    assert.notEqual(approvedPanel?.ok, false, approvedPanel?.error);
    assert.equal((await ianEntries()).find(e => e.applicationId === appEve.id)?.canOpen, true, 'the owner’s approval opens it');
    // An owner moving Eve to another location: a different room, approved with the times.
    assert.equal((await saveInterviewSchedule({ ...input, csv: sheet([rowFor(appEve, '8:00 PM', '8:30 PM', { room: 'Room B', location: 'Rice 200', panel: ian.email })]) })).ok, true);
    const eveMove = (await getPendingInterviewSchedule(club.id)).data;
    const eveMoved = await approveInterviewSchedule({ clubId: club.id, importId: eveMove.id, planKey: eveMove.planKey });
    assert.deepEqual(eveMoved.data, { booked: 0, moved: 1, rooms: 1, panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 }, eveMoved.error);
    assert.equal((await ianEntries()).find(e => e.applicationId === appEve.id && !e.cancelled)?.canOpen, true);

    // 8b. A room the manager's approval left waiting: the owner moves Eve within it and moves Ada into it in one
    // upload. That approves its panel once, and both interviews open.
    const roomD = { date: '2/7/2030', room: 'Room D', location: 'Rice 300', panel: ian.email };
    const approveSheet = async (actions, rows) => {
      assert.equal((await actions.saveInterviewSchedule({ ...input, csv: sheet(rows) })).ok, true);
      const next = (await actions.getPendingInterviewSchedule(club.id)).data;
      const result = await actions.approveInterviewSchedule({ clubId: club.id, importId: next.id, planKey: next.planKey });
      assert.equal(result.ok, true, result.error);
      return result.data;
    };
    assert.deepEqual(await approveSheet(managerActions, [rowFor(appEve, '6:00 PM', '6:30 PM', roomD)]), { booked: 0, moved: 1, rooms: 1, panelsApproved: false, panelsWaiting: 1, ownersNotified: 1 });
    assert.deepEqual(await approveSheet({ saveInterviewSchedule, getPendingInterviewSchedule, approveInterviewSchedule },
      [rowFor(appEve, '7:00 PM', '7:30 PM', roomD), rowFor(appAda, '8:00 PM', '8:30 PM', roomD)]), { booked: 0, moved: 2, rooms: 0, panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 });
    const waiting = await prisma.interviewRoom.findFirstOrThrow({ where: { clubId: club.id, name: 'Room D' } });
    assert.equal(waiting.panelApprovedBy, owner.id);
    assert.equal(await prisma.auditLog.count({ where: { targetId: waiting.id, action: 'interview.room.panel.approve' } }), 1, 'approved once');
    assert.deepEqual((await ianEntries()).filter(e => e.roomName === 'Room D').map(e => [e.applicationId, e.canOpen]).sort(), [[appAda.id, true], [appEve.id, true]].sort());

    // 8c. The owner publishes a different panel (Ivy) for Room D at 7 only. The manager moving Ada there would give
    // Ivy access to her, so she goes to a room that waits for an owner instead.
    const at7 = await prisma.interviewSlot.findFirstOrThrow({ where: { roomId: waiting.id, startTime: new Date('2030-02-08T00:00:00Z') } });
    await prisma.$transaction(async tx => {
      const [proposalId, versionId, approvalToken] = [randomUUID(), randomUUID(), randomUUID()], now = new Date();
      const document = { version: 1, sessions: [{ id: at7.id, roomId: waiting.id, required: 1 }], assignments: [{ slotId: at7.id, memberId: ivyM.id }] }, sourceFingerprint = 'a'.repeat(64);
      await tx.clubMember.update({ where: { id: ivyM.id }, data: { interviewerEligible: true } });
      await tx.interviewRoundParticipation.create({ data: { clubId: club.id, roundId: r2.id, memberId: ivyM.id, confirmedAt: now, availability: { timezone: 'America/New_York', weeklySubmitted: true, weekly: [[], [], [], [], [], [], []], exceptions: {} } } });
      await tx.interviewPanelProposal.create({ data: { id: proposalId, clubId: club.id, roundId: r2.id, status: 'READY_FOR_APPROVAL', document, validation: {}, sourceFingerprint, approvalToken, readyBy: owner.id, readyAt: now, createdBy: owner.id, modifiedBy: owner.id } });
      await tx.$queryRaw`SELECT set_config('outclass.panel_publication_id', ${versionId}, true)`;
      await tx.interviewPanelScheduleVersion.create({ data: { id: versionId, clubId: club.id, roundId: r2.id, version: 1, sourceProposalId: proposalId, sourceProposalRevision: 1, document, changes: [], sourceFingerprint, approvalToken, publishedBy: owner.id } });
      await tx.interviewSlot.update({ where: { id: at7.id }, data: { panelScheduleVersionId: versionId, publishedPanelMemberIds: [ivyM.id], interviewersNeeded: 1 } });
      await tx.pipelineRound.update({ where: { id: r2.id }, data: { panelScheduleRevision: 1 } });
    });
    assert.deepEqual(await approveSheet(managerActions, [rowFor(appAda, '7:00 PM', '7:30 PM', roomD), rowFor(appEve, '7:00 PM', '7:30 PM', roomD)]), { booked: 0, moved: 1, rooms: 1, panelsApproved: false, panelsWaiting: 1, ownersNotified: 1 });
    assert.equal(await prisma.interviewPanelAssignment.count({ where: { applicationId: appAda.id, revokedAt: null } }), 0, 'nobody gains access until an owner approves');

    // 9. Refusals: a panel clash with Cara's room, Cara's own booking moved by upload, a stale review, and discarding.
    // Ivy is on Cara's room's panel at 6 PM on Feb 5.
    const clash = sheet([rowFor(appBen, '6:00 PM', '6:30 PM', { date: '2/5/2030', room: 'Room B', location: 'Rice 130', panel: ivy.email }), [appCara.id, '', 'Interview', '2/5/2030', '7:00 PM', '7:30 PM', '', 'Room C', '', ian.email]]);
    const clashPreview = await managerActions.previewInterviewSchedule({ ...input, csv: clash });
    assert.deepEqual(clashPreview.data.rows.map(r => r.status), ['CONFLICT', 'BOOKED_IN_OUTCLASS']);
    assert.match(clashPreview.data.rows[0].message, /Overlaps another interview on this interviewer’s panel/);
    // Ben listed twice with two free times: both rows need attention and neither can be saved for approval.
    const twiceListed = { ...input, csv: sheet([rowFor(appBen, '6:00 PM', '6:30 PM', { date: '2/7/2030' }), rowFor(appBen, '7:00 PM', '7:30 PM', { date: '2/7/2030' })]) };
    const twicePreview = await managerActions.previewInterviewSchedule(twiceListed);
    assert.deepEqual(twicePreview.data.rows.map(r => [r.status, r.plan]), [['DUPLICATE', null], ['DUPLICATE', null]]);
    assert.match(twicePreview.data.rows[0].message, /also on row 3/);
    const bookedBefore = await prisma.interviewBooking.count({ where: { slot: { clubId: club.id } } });
    const twiceSaved = await managerActions.saveInterviewSchedule(twiceListed);
    assert.deepEqual([twiceSaved.ok, /No rows are ready to book/.test(twiceSaved.error)], [false, true], twiceSaved.error);
    assert.equal(await prisma.interviewBooking.count({ where: { slot: { clubId: club.id } } }), bookedBefore, 'a twice-listed applicant is not booked');
    // Another club's calendar is never described: Ben's interview at club B shows as taken, with no time.
    const clubB = await prisma.club.create({ data: { name: `Other ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other' } });
    const roundB = await prisma.pipelineRound.create({ data: { clubId: clubB.id, name: 'Interviews', order: 0, type: 'INTERVIEW' } });
    const appBenB = await prisma.application.create({ data: { clubId: clubB.id, studentId: ben.id, roundId: roundB.id, status: 'INTERVIEWING', submittedAt: new Date() } });
    const roomOther = await prisma.interviewRoom.create({ data: { clubId: clubB.id, roundId: roundB.id, name: 'B room', location: 'Gilmer 1', kind: 'IN_PERSON', timezone: 'America/New_York', duration: 30 } });
    const slotOther = await prisma.interviewSlot.create({ data: { clubId: clubB.id, roomId: roomOther.id, startTime: new Date('2030-02-06T23:00:00Z'), endTime: new Date('2030-02-06T23:30:00Z'), location: 'Gilmer 1' } });
    await prisma.interviewBooking.create({ data: { slotId: slotOther.id, applicationId: appBenB.id, roundId: roundB.id } });
    const elsewhere = await managerActions.previewInterviewSchedule({ ...input, csv: sheet([rowFor(appBen, '6:00 PM', '6:30 PM', { date: '2/6/2030' })]) });
    assert.deepEqual([elsewhere.data.rows[0].status, elsewhere.data.rows[0].message], ['CONFLICT', 'Overlaps another interview the applicant has at that time.']);

    const fresh = sheet([rowFor(appBen, '9:00 PM', '9:30 PM')]);
    assert.equal((await saveInterviewSchedule({ ...input, csv: fresh })).ok, true);
    const freshPending = (await getPendingInterviewSchedule(club.id)).data;
    assert.deepEqual(freshPending.rows.map(r => r.status), ['MOVE']);
    await prisma.application.update({ where: { id: appBen.id }, data: { status: 'IN_REVIEW' } });
    const stale = await approveInterviewSchedule({ clubId: club.id, importId: freshPending.id, planKey: freshPending.planKey });
    assert.equal(stale.ok, false); assert.match(stale.error, /changed since you reviewed/);
    assert.equal((await prisma.interviewBooking.findFirst({ where: { applicationId: appBen.id, roundId: r2.id }, include: { slot: true } })).slot.startTime.toISOString(), '2030-02-05T00:00:00.000Z', 'nothing moved');
    assert.equal((await getPendingInterviewSchedule(club.id)).data.rows[0].status, 'NOT_INTERVIEWING', 'the review shows the change');
    const discarded = await discardInterviewSchedule({ clubId: club.id, importId: freshPending.id });
    assert.equal(discarded.ok, true, discarded.error);
    assert.equal((await getPendingInterviewSchedule(club.id)).data, null);
    assert.deepEqual((await prisma.interviewScheduleImport.findMany({ where: { clubId: club.id }, orderBy: { uploadedAt: 'asc' } })).map(i => [i.status, i.csv]),
      [...Array(13).fill(['APPROVED', null]), ['DISCARDED', null]], 'one row per upload, files cleared once decided');

    // 10. Two full 20-person times (the most a time can hold) swap one applicant each. There's no spare place to
    // move the first one into, so the seat is freed first; both stay in the approved room and keep their panel.
    const group = [];
    for (let i = 0; i < 40; i++) group.push(await apply((await person(`Group${i}x`)).id, r2.id, 'INTERVIEWING'));
    const hall = { date: '2/10/2030', room: 'Hall', location: 'Newcomb', panel: ian.email };
    const hallRows = order => order.map((app, i) => rowFor(app, i < 20 ? '6:00 PM' : '7:00 PM', i < 20 ? '6:30 PM' : '7:30 PM', hall));
    assert.deepEqual(await approveSheet({ saveInterviewSchedule, getPendingInterviewSchedule, approveInterviewSchedule }, hallRows(group)), { booked: 40, moved: 0, rooms: 1, panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 });
    const swapped = [...group]; [swapped[0], swapped[39]] = [group[39], group[0]];
    assert.deepEqual(await approveSheet(managerActions, hallRows(swapped)), { booked: 0, moved: 2, rooms: 0, panelsApproved: false, panelsWaiting: 0, ownersNotified: 0 });
    const halls = await prisma.interviewRoom.findMany({ where: { clubId: club.id, name: 'Hall' }, include: { slots: { include: { bookings: true }, orderBy: { startTime: 'asc' } } } });
    assert.deepEqual(halls.map(r => [r.panelApprovedBy, r.slots.map(slot => [slot.capacity, slot.bookings.length])]), [[owner.id, [[20, 20], [20, 20]]]]);
    assert.ok(halls[0].slots[0].bookings.some(b => b.applicationId === group[39].id) && halls[0].slots[1].bookings.some(b => b.applicationId === group[0].id));
    for (const app of [group[0], group[39]])
      assert.deepEqual((await prisma.interviewPanelAssignment.findMany({ where: { applicationId: app.id, revokedAt: null } })).map(g => g.memberId), [ianM.id], 'the panel can still open both');
    // An owner books a new applicant into a full time that someone leaves in the same upload.
    const late = await apply((await person('Latecomer')).id, r2.id, 'INTERVIEWING');
    assert.deepEqual(await approveSheet({ saveInterviewSchedule, getPendingInterviewSchedule, approveInterviewSchedule },
      [rowFor(late, '6:00 PM', '6:30 PM', hall), ...hallRows(swapped).slice(1), rowFor(swapped[0], '8:00 PM', '8:30 PM', hall)]), { booked: 1, moved: 1, rooms: 0, panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 });
    assert.deepEqual((await prisma.interviewSlot.findMany({ where: { roomId: halls[0].id }, include: { bookings: true }, orderBy: { startTime: 'asc' } })).map(slot => slot.bookings.length), [20, 20, 1]);


    // 10. Open times nobody has booked don't block an imported booking; they show as a note. Booked ones still clash.
    const [fay, gus, hal] = await Promise.all(['Fay', 'Gus', 'Hal'].map(person));
    const [appFay, appGus, appHal] = [await apply(fay.id, r2.id, 'INTERVIEWING'), await apply(gus.id, r2.id, 'INTERVIEWING'), await apply(hal.id, r2.id, 'INTERVIEWING')];
    // Ivy's open times in this club (Feb 7 to 10 at 6 PM) and, on Feb 7, in another club too.
    const openRoom = await prisma.interviewRoom.create({ data: { clubId: club.id, roundId: r2.id, name: 'Open room', location: 'Monroe 1', kind: 'IN_PERSON', timezone: 'America/New_York', duration: 30,
      panelMemberIds: [ivyM.id], approvedPanelMemberIds: [ivyM.id], panelApprovedBy: owner.id } });
    const openSlot = day => prisma.interviewSlot.create({ data: { clubId: club.id, roomId: openRoom.id, startTime: new Date(`2030-02-${day}T23:00:00Z`), endTime: new Date(`2030-02-${day}T23:30:00Z`), location: 'Monroe 1' } });
    const [open7, open8] = [await openSlot('07'), await openSlot('08'), await openSlot('09'), await openSlot('10')];
    const ownerB = await person('Otto');
    await prisma.clubMember.create({ data: { clubId: clubB.id, userId: ownerB.id, isOwner: true, accessRole: 'OWNER' } });
    const ivyB = await prisma.clubMember.create({ data: { clubId: clubB.id, userId: ivy.id, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
    const openRoomB = await prisma.interviewRoom.create({ data: { clubId: clubB.id, roundId: roundB.id, name: 'Secret room', location: 'Gilmer 2', kind: 'IN_PERSON', timezone: 'America/New_York', duration: 30,
      panelMemberIds: [ivyB.id], approvedPanelMemberIds: [ivyB.id], panelApprovedBy: ownerB.id } });
    await prisma.interviewSlot.create({ data: { clubId: clubB.id, roomId: openRoomB.id, startTime: new Date('2030-02-07T23:00:00Z'), endTime: new Date('2030-02-07T23:30:00Z'), location: 'Gilmer 2' } });
    const openRow = (app, date, room) => rowFor(app, '6:00 PM', '6:30 PM', { date, room, location: 'Monroe 1', panel: ivy.email });
    // The owner uploads Fay over both open times (same interviewer, same location): ready, one note per room, and it books.
    assert.equal((await saveInterviewSchedule({ ...input, csv: sheet([openRow(appFay, '2/7/2030', 'Room F')]) })).ok, true);
    const fayPending = (await getPendingInterviewSchedule(club.id)).data;
    assert.deepEqual([fayPending.rows[0].status, fayPending.rows[0].message, fayPending.rows[0].warnings],
      ['READY', '', ['Overlaps an open OutClass interview time in Open room.', 'Overlaps an open OutClass interview time in another club.']]);
    const fayDone = await approveInterviewSchedule({ clubId: club.id, importId: fayPending.id, planKey: fayPending.planKey });
    assert.equal(fayDone.ok, true, fayDone.error);
    assert.deepEqual([fayDone.data.booked, fayDone.data.panelsApproved], [1, true]);
    assert.deepEqual((await prisma.interviewPanelAssignment.findMany({ where: { applicationId: appFay.id, roundId: r2.id, revokedAt: null } })).map(g => g.memberId), [ivyM.id], 'Ivy reaches Fay’s interview');
    assert.equal(await prisma.interviewBooking.count({ where: { slotId: open7.id } }), 0, 'the open time itself is untouched');
    // Gus is reviewed over the Feb 8 open time, then Hal books that time: it is now a real interview, so approval refuses.
    assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: sheet([openRow(appGus, '2/8/2030', 'Room G')]) })).ok, true);
    const gusPending = (await managerActions.getPendingInterviewSchedule(club.id)).data;
    assert.deepEqual([gusPending.rows[0].status, gusPending.rows[0].warnings], ['READY', ['Overlaps an open OutClass interview time in Open room.']]);
    await prisma.interviewBooking.create({ data: { slotId: open8.id, applicationId: appHal.id, roundId: r2.id } });
    const gusStale = await managerActions.approveInterviewSchedule({ clubId: club.id, importId: gusPending.id, planKey: gusPending.planKey });
    assert.equal(gusStale.ok, false); assert.match(gusStale.error, /changed since you reviewed/);
    const gusNow = (await managerActions.getPendingInterviewSchedule(club.id)).data.rows[0];
    assert.equal(gusNow.status, 'CONFLICT'); assert.deepEqual(gusNow.warnings, []);
    assert.match(gusNow.message, /^Overlaps another interview (on this interviewer’s panel|this interviewer is assigned to|room at Monroe 1) \(Fri, Feb 8, 6:00 PM EST – 6:30 PM\)\.$/);
    assert.equal(await prisma.interviewBooking.count({ where: { applicationId: appGus.id } }), 0, 'Gus was not booked over a real interview');
    // Approved by the manager over the Feb 9 open time: Gus is booked, and the owner can then approve that panel too.
    assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: sheet([openRow(appGus, '2/9/2030', 'Room G')]) })).ok, true);
    const gusAgain = (await managerActions.getPendingInterviewSchedule(club.id)).data;
    assert.deepEqual([gusAgain.rows[0].status, gusAgain.rows[0].warnings], ['READY', ['Overlaps an open OutClass interview time in Open room.']]);
    assert.equal((await managerActions.approveInterviewSchedule({ clubId: club.id, importId: gusAgain.id, planKey: gusAgain.planKey })).data.booked, 1);
    const roomG = await prisma.interviewRoom.findFirstOrThrow({ where: { clubId: club.id, name: 'Room G' } });
    // An ordinary open time added to the imported room keeps the full rule: approval refuses while it overlaps another panel's open time.
    const extra = await prisma.interviewSlot.create({ data: { clubId: club.id, roomId: roomG.id, startTime: new Date('2030-02-10T23:00:00Z'), endTime: new Date('2030-02-10T23:30:00Z'), location: 'Monroe 1' } });
    const extraRefused = await ownerLoad('actions/interview-access-setup.ts').approveInterviewRoomPanel({ confirm: true, clubId: club.id, roomId: roomG.id, revision: roomG.panelApprovalRevision, panelMemberIds: roomG.panelMemberIds }).then(r => r?.ok === false ? r.error : 'approved', e => e.message);
    assert.match(extraRefused, /official interview panel commitment overlaps/);
    await prisma.interviewSlot.delete({ where: { id: extra.id } });
    const approvedG = await ownerLoad('actions/interview-access-setup.ts').approveInterviewRoomPanel({ confirm: true, clubId: club.id, roomId: roomG.id, revision: roomG.panelApprovalRevision, panelMemberIds: roomG.panelMemberIds });
    assert.notEqual(approvedG?.ok, false, approvedG?.error);
    assert.equal(await prisma.interviewPanelAssignment.count({ where: { applicationId: appGus.id, roundId: r2.id, revokedAt: null } }), 1, 'the owner’s panel approval isn’t blocked by the open time');
    // A room made in OutClass (not by an upload) keeps the stricter rule: its panel can't be approved over another panel's open time.
    const plainRoom = await prisma.interviewRoom.create({ data: { clubId: club.id, roundId: r2.id, name: 'Plain room', location: 'Monroe 2', kind: 'IN_PERSON', timezone: 'America/New_York', duration: 30, panelMemberIds: [ivyM.id] } });
    await prisma.interviewSlot.create({ data: { clubId: club.id, roomId: plainRoom.id, startTime: new Date('2030-02-10T23:00:00Z'), endTime: new Date('2030-02-10T23:30:00Z'), location: 'Monroe 2' } });
    const plain = await ownerLoad('actions/interview-access-setup.ts').approveInterviewRoomPanel({ confirm: true, clubId: club.id, roomId: plainRoom.id, revision: plainRoom.panelApprovalRevision, panelMemberIds: [ivyM.id] }).then(r => r?.ok === false ? r.error : 'approved', e => e.message);
    assert.match(plain, /official interview panel commitment overlaps/);

    // 11. An uploaded interview keeps its interviewer busy while its panel waits for an owner, in this club and in others.
    const [jan, kai, lou] = await Promise.all(['Jan', 'Kai', 'Lou'].map(person));
    const [appJan, appKai] = [await apply(jan.id, r2.id, 'INTERVIEWING'), await apply(kai.id, r2.id, 'INTERVIEWING')];
    const upload = async (actions, clubId, csv) => {
      const kept = await actions.saveInterviewSchedule({ ...input, clubId, csv });
      if (!kept.ok) return kept;
      const review = (await actions.getPendingInterviewSchedule(clubId)).data;
      return actions.approveInterviewSchedule({ clubId, importId: review.id, planKey: review.planKey });
    };
    const check = async (actions, clubId, csv) => { const r = (await actions.previewInterviewSchedule({ ...input, clubId, csv })).data.rows; return r.map(x => [x.status, x.message]); };
    const at = (app, start, end, room, location, panel = ian.email) => rowFor(app, start, end, { date: '2/12/2030', room, location, panel });
    const first = await upload(managerActions, club.id, sheet([at(appJan, '3:00 PM', '3:30 PM', 'Hall 1', 'Hall 1')]));
    assert.deepEqual([first.data.booked, first.data.panelsApproved], [1, false]);
    // A second upload: the same interviewer elsewhere at that time is refused; right after it, or with someone else, is fine.
    const taken = ['CONFLICT', 'Overlaps another interview on this interviewer’s panel (Tue, Feb 12, 3:00 PM EST – 3:30 PM).'];
    const second = sheet([at(appKai, '3:15 PM', '3:45 PM', 'Hall 2', 'Hall 2')]);
    assert.deepEqual(await check(managerActions, club.id, second), [taken]);
    const nothing = await upload(managerActions, club.id, second);
    assert.equal(nothing.ok, false); assert.match(nothing.error, /No rows are ready to book/);
    assert.deepEqual(await check(managerActions, club.id, sheet([at(appKai, '3:30 PM', '4:00 PM', 'Hall 2', 'Hall 2')])), [['READY', '']]);
    assert.deepEqual(await check(managerActions, club.id, sheet([at(appKai, '3:15 PM', '3:45 PM', 'Hall 2', 'Hall 2', ivy.email)])), [['READY', '']]);
    // Joining that same interview (a group) and moving it still work.
    assert.deepEqual((await check(managerActions, club.id, sheet([at(appKai, '3:00 PM', '3:30 PM', 'Hall 1', 'Hall 1')]))).map(r => r[0]), ['READY']);
    assert.deepEqual((await check(managerActions, club.id, sheet([at(appJan, '3:15 PM', '3:45 PM', 'Hall 1', 'Hall 1'), at(appKai, '2:45 PM', '3:15 PM', 'Hall 2', 'Hall 2')]))).map(r => r[0]), ['MOVE', 'READY']);
    // Closing the room keeps its booked interview.
    const hall1 = await prisma.interviewRoom.findFirstOrThrow({ where: { clubId: club.id, name: 'Hall 1' } });
    await prisma.interviewRoom.update({ where: { id: hall1.id }, data: { isOpen: false } });
    assert.deepEqual(await check(managerActions, club.id, second), [taken]);
    await prisma.interviewRoom.update({ where: { id: hall1.id }, data: { isOpen: true } });
    // Once an owner approves the panel, Ian is assigned to Jan: Kai can still join that group, but not overlap it.
    const hallNow = await prisma.interviewRoom.findUniqueOrThrow({ where: { id: hall1.id } });
    const approvedHall = await ownerLoad('actions/interview-access-setup.ts').approveInterviewRoomPanel({ confirm: true, clubId: club.id, roomId: hall1.id, revision: hallNow.panelApprovalRevision, panelMemberIds: hallNow.panelMemberIds });
    assert.notEqual(approvedHall?.ok, false, approvedHall?.error);
    assert.equal(await prisma.interviewPanelAssignment.count({ where: { applicationId: appJan.id, revokedAt: null } }), 1);
    assert.deepEqual(await check(managerActions, club.id, sheet([at(appKai, '3:00 PM', '3:30 PM', 'Hall 1', 'Hall 1')])), [['READY', '']]);
    assert.deepEqual(await check(managerActions, club.id, second), [taken]);
    // Another club sharing Ian: refused, without saying when or where.
    await prisma.club.update({ where: { id: clubB.id }, data: { features: { csvExport: true } } });
    const managerB = await person('Mara');
    await prisma.clubMember.create({ data: { clubId: clubB.id, userId: managerB.id, accessRole: 'ADMIN', permissions: ['interviews.import', 'interviews.manage', 'applicants.identify', 'applications.review', 'data.export'] } });
    await prisma.clubMember.create({ data: { clubId: clubB.id, userId: ian.id, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
    const appLouB = await prisma.application.create({ data: { clubId: clubB.id, studentId: lou.id, roundId: roundB.id, status: 'INTERVIEWING', submittedAt: new Date() } });
    const actionsB = loader(prisma, managerB.id)('actions/interview-schedule.ts');
    const rowB = (start, end) => { const r = at(appLouB, start, end, 'B hall', 'B hall'); r[2] = roundB.name; return sheet([r]); };
    assert.deepEqual(await check(actionsB, clubB.id, rowB('3:00 PM', '3:30 PM')), [['CONFLICT', 'Overlaps another interview on this interviewer’s panel at that time.']]);
    // Both clubs approve overlapping uploads at the same moment: only one books Ian.
    const kaiRow = sheet([at(appKai, '5:00 PM', '5:30 PM', 'Hall 2', 'Hall 2')]);
    assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: kaiRow })).ok, true);
    assert.equal((await actionsB.saveInterviewSchedule({ ...input, clubId: clubB.id, csv: rowB('5:00 PM', '5:30 PM') })).ok, true);
    const [here, there] = [(await managerActions.getPendingInterviewSchedule(club.id)).data, (await actionsB.getPendingInterviewSchedule(clubB.id)).data];
    assert.deepEqual([here.rows[0].status, there.rows[0].status], ['READY', 'READY']);
    const both = await Promise.all([managerActions.approveInterviewSchedule({ clubId: club.id, importId: here.id, planKey: here.planKey }), actionsB.approveInterviewSchedule({ clubId: clubB.id, importId: there.id, planKey: there.planKey })]);
    assert.equal(both.filter(r => r.ok).length, 1, JSON.stringify(both));
    assert.match(both.find(r => !r.ok).error, /changed since you reviewed/);
    assert.equal(await prisma.interviewBooking.count({ where: { applicationId: { in: [appKai.id, appLouB.id] } } }), 1);

    {
    // 12. Someone else discarding or replacing a pending schedule tells its uploader in OutClass (no email);
    // doing it to your own tells no one. Until here every discard or replacement was the uploader's own.
    const notices = () => prisma.userNotification.findMany({ where: { clubId: club.id, eventKey: { startsWith: 'interview-schedule-import:' } }, include: { emailOutbox: true }, orderBy: { createdAt: 'asc' } });
    const told = async () => (await notices()).map(n => `${n.userId === manager.id ? 'manager' : n.userId === owner.id ? 'owner' : n.userId}:${n.eventKey.split(':').at(-1)}`);
    assert.deepEqual(await told(), [], 'the owner discarding their own upload told no one');
    await prisma.application.update({ where: { id: appBen.id }, data: { status: 'INTERVIEWING' } });
    const bookings = () => prisma.interviewBooking.count({ where: { slot: { clubId: club.id } } }), bookedBeforeDiscards = await bookings();
    const schedulePage = `/club/${club.id}/workspace?section=recruitment&tool=interviews&interviewTab=schedule`;
    // The manager's upload, discarded by the owner.
    const mine = await managerActions.saveInterviewSchedule({ ...input, filename: 'manager.csv', csv: fresh });
    assert.equal(mine.ok, true, mine.error);
    assert.equal((await discardInterviewSchedule({ clubId: club.id, importId: mine.data.id })).ok, true);
    const [discardNotice] = await notices();
    assert.deepEqual([discardNotice.userId, discardNotice.eventKey, discardNotice.type, discardNotice.title, discardNotice.body, discardNotice.href, discardNotice.readAt],
      [manager.id, `interview-schedule-import:${mine.data.id}:discarded`, 'INTERVIEW', 'Your interview schedule was discarded',
        'Owner Test discarded manager.csv before it was approved. Nothing in it was booked.', schedulePage, null]);
    assert.equal(discardNotice.emailOutbox.status, 'SUPPRESSED', 'in OutClass only: the queued email is never sent');
    const again2 = await discardInterviewSchedule({ clubId: club.id, importId: mine.data.id });
    assert.equal(again2.ok, false); assert.match(again2.error, /already approved or discarded/);
    assert.deepEqual(await told(), ['manager:discarded'], 'a refused second discard tells no one again');
    // The manager's upload, replaced by the owner's.
    const second = await managerActions.saveInterviewSchedule({ ...input, filename: 'manager-2.csv', csv: fresh });
    const later = sheet([rowFor(appBen, '9:30 PM', '10:00 PM')]);
    const ownerUpload = await saveInterviewSchedule({ ...input, filename: 'owner.csv', csv: later });
    assert.equal(ownerUpload.ok, true, ownerUpload.error);
    const replaceNotice = (await notices())[1];
    assert.deepEqual([replaceNotice.userId, replaceNotice.eventKey, replaceNotice.title, replaceNotice.body, replaceNotice.href, replaceNotice.emailOutbox.status],
      [manager.id, `interview-schedule-import:${second.data.id}:replaced`, 'Your interview schedule was replaced',
        'Owner Test uploaded a new schedule in place of manager-2.csv. Nothing in yours was booked.', schedulePage, 'SUPPRESSED']);
    const replacedRow = await prisma.interviewScheduleImport.findUniqueOrThrow({ where: { id: second.data.id } });
    assert.deepEqual([replacedRow.status, replacedRow.csv, replacedRow.decidedById], ['DISCARDED', null, owner.id]);
    assert.equal((await prisma.auditLog.findFirstOrThrow({ where: { clubId: club.id, targetId: ownerUpload.data.id, action: 'interview.schedule-import.upload' } })).details.replacedPending, 1);
    assert.equal((await getPendingInterviewSchedule(club.id)).data.id, ownerUpload.data.id, 'the new upload is the one waiting');
    // Replacing your own tells no one; then the manager replaces the owner's, and the owner is told.
    const ownerAgain = await saveInterviewSchedule({ ...input, filename: 'owner-2.csv', csv: later });
    assert.deepEqual(await told(), ['manager:discarded', 'manager:replaced']);
    const third = await managerActions.saveInterviewSchedule({ ...input, filename: 'manager-3.csv', csv: fresh });
    assert.deepEqual(await told(), ['manager:discarded', 'manager:replaced', 'owner:replaced']);
    assert.deepEqual([(await notices())[2].eventKey, (await notices())[2].body], [`interview-schedule-import:${ownerAgain.data.id}:replaced`, 'Manager Test uploaded a new schedule in place of owner-2.csv. Nothing in yours was booked.']);
    // An uploader whose account is disabled, or who has since left the club, is told nothing about it.
    await prisma.user.update({ where: { id: manager.id }, data: { disabledAt: new Date() } });
    assert.equal((await discardInterviewSchedule({ clubId: club.id, importId: third.data.id })).ok, true);
    assert.deepEqual(await told(), ['manager:discarded', 'manager:replaced', 'owner:replaced']);
    await prisma.user.update({ where: { id: manager.id }, data: { disabledAt: null } });
    const fourth = await managerActions.saveInterviewSchedule({ ...input, filename: 'manager-4.csv', csv: fresh });
    assert.equal(fourth.ok, true, fourth.error);
    await prisma.clubMember.update({ where: { userId_clubId: { userId: manager.id, clubId: club.id } }, data: { status: 'LEFT', permissions: [] } });
    assert.equal((await discardInterviewSchedule({ clubId: club.id, importId: fourth.data.id })).ok, true);
    assert.deepEqual(await told(), ['manager:discarded', 'manager:replaced', 'owner:replaced']);
    assert.equal(await bookings(), bookedBeforeDiscards, 'none of this booked or moved anything');
    assert.equal(await prisma.userNotification.count({ where: { userId: { in: [ada.id, ben.id, cara.id, eve.id] }, eventKey: { startsWith: 'interview-schedule-import:' } } }), 0, 'applicants hear nothing about uploads');
    }

    // 13. "Upload and approve interview schedules" without "Manage interview slots": the rule the screens read
    // (lib/interview-schedule-access.ts) and the server agree, action by action. Uma holds the permission and
    // sees names, nothing else; Lone holds the permission alone.
    const [uma, lone] = await Promise.all(['Uma', 'Lone'].map(person));
    const withClub = { club: { select: { features: true } } };
    const umaM = await prisma.clubMember.create({ data: { clubId: club.id, userId: uma.id, accessRole: 'MEMBER', permissions: ['interviews.import', 'applicants.identify'] }, include: withClub });
    const loneM = await prisma.clubMember.create({ data: { clubId: club.id, userId: lone.id, accessRole: 'MEMBER', permissions: ['interviews.import'] }, include: withClub });
    const { interviewScheduleSheetAccess } = ownerLoad('lib/interview-schedule-access.ts');
    const screen = m => { const { upload, download } = interviewScheduleSheetAccess(m); return { upload, download }; };
    const sheetUrl = `https://out-class.net/api/club-exports?clubId=${club.id}&kind=interview-schedule&roundId=${r2.id}`;
    assert.deepEqual(screen(umaM), { upload: true, download: false });
    const umaLoad = loader(prisma, uma.id), umaActions = umaLoad('actions/interview-schedule.ts');
    const eveRow = start => sheet([rowFor(appEve, start, start.replace(':00', ':30'), { room: 'Room B', location: 'https://zoom.us/j/123', panel: ian.email })]);
    const umaPreview = await umaActions.previewInterviewSchedule({ ...input, csv: eveRow('9:00 PM') });
    assert.deepEqual([umaPreview.ok, umaPreview.data?.rows.map(r => r.status)], [true, ['MOVE']], umaPreview.error);
    assert.equal((await umaActions.saveInterviewSchedule({ ...input, csv: eveRow('9:00 PM') })).ok, true);
    const umaPending = await umaActions.getPendingInterviewSchedule(club.id);
    assert.deepEqual([umaPending.ok, umaPending.data?.uploadedBy, umaPending.data?.approvesPanels, umaPending.data?.leavesPanelsWaiting], [true, 'Uma Test', false, true], umaPending.error);
    const umaDone = await umaActions.approveInterviewSchedule({ clubId: club.id, importId: umaPending.data.id, planKey: umaPending.data.planKey });
    assert.deepEqual([umaDone.ok, umaDone.data], [true, { booked: 0, moved: 1, rooms: 1, panelsApproved: false, panelsWaiting: 1, ownersNotified: 1 }], umaDone.error);
    assert.deepEqual((await waitingNotice(umaPending.data.id)).map(n => n.userId), [owner.id], 'the owner hears that her approval left a panel waiting');
    assert.equal((await prisma.interviewBooking.findFirstOrThrow({ where: { applicationId: appEve.id, roundId: r2.id }, include: { slot: true } })).slot.startTime.toISOString(), '2030-02-05T02:00:00.000Z', 'her approval booked the new time');
    assert.equal((await umaActions.saveInterviewSchedule({ ...input, csv: eveRow('10:00 PM') })).ok, true);
    const umaSecond = (await umaActions.getPendingInterviewSchedule(club.id)).data;
    assert.equal((await umaActions.discardInterviewSchedule({ clubId: club.id, importId: umaSecond.id })).ok, true);
    // No export access: the download is refused, as the screens say. Nothing of interview management opens either.
    assert.equal((await umaLoad('app/api/club-exports/route.ts').GET(new Request(sheetUrl))).status, 403);
    await assert.rejects(umaLoad('actions/interview-rooms.ts').getRoomWorkspace(club.id), /Denied/, 'the scheduler stays closed to her');
    // Granted "Export club data to CSV": the screens offer the download and the server serves it.
    const umaExport = await prisma.clubMember.update({ where: { id: umaM.id }, data: { permissions: ['interviews.import', 'applicants.identify', 'data.export'] }, include: withClub });
    assert.deepEqual(screen(umaExport), { upload: true, download: true });
    const umaSheetRes = await umaLoad('app/api/club-exports/route.ts').GET(new Request(sheetUrl));
    assert.equal(umaSheetRes.status, 200);
    assert.ok(parseScheduleSheet(await umaSheetRes.text()).some(r => r.outclassId === appEve.id));
    // The permission without identified applicants: the screens offer nothing and the server refuses everything.
    assert.deepEqual(screen(loneM), { upload: false, download: false });
    const loneLoad = loader(prisma, lone.id), loneActions = loneLoad('actions/interview-schedule.ts');
    assert.equal((await umaActions.saveInterviewSchedule({ ...input, csv: eveRow('10:00 PM') })).ok, true);
    const live = (await umaActions.getPendingInterviewSchedule(club.id)).data, target = { clubId: club.id, importId: live.id };
    for (const call of [() => loneActions.previewInterviewSchedule(input), () => loneActions.saveInterviewSchedule(input), () => loneActions.getPendingInterviewSchedule(club.id),
      () => loneActions.approveInterviewSchedule({ ...target, planKey: live.planKey }), () => loneActions.discardInterviewSchedule(target)])
      await assert.rejects(call, /Denied/);
    assert.equal((await prisma.interviewScheduleImport.findUniqueOrThrow({ where: { id: live.id } })).status, 'PENDING', 'her upload is untouched');
    assert.equal((await loneLoad('app/api/club-exports/route.ts').GET(new Request(sheetUrl))).status, 403);
  } finally { await prisma.$disconnect(); }
});
