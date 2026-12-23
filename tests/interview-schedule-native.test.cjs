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

test('native interview schedule: download, fill in, save for approval, approve, interview, move; permission-gated; owner panels', { skip: !databaseUrl, timeout: 180000 }, async () => {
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
    assert.deepEqual([pending.data.id, pending.data.filename, pending.data.uploadedBy, pending.data.approvesPanels, pending.data.summary.ready], [saved.data.id, 'schedule.csv', 'Manager Test', true, 2]);
    const confirmed = await approveInterviewSchedule({ clubId: club.id, importId: pending.data.id, planKey: pending.data.planKey });
    assert.equal(confirmed.ok, true, confirmed.error);
    assert.deepEqual(confirmed.data, { booked: 2, moved: 0, rooms: 1, panelsApproved: true, panelsWaiting: 0, ownersNotified: 0 });
    assert.equal(await prisma.userNotification.count({ where: { clubId: club.id, eventKey: { startsWith: 'interview-panels-waiting:' } } }), 0, 'an owner’s approval leaves nothing waiting');
    const room = await prisma.interviewRoom.findFirstOrThrow({ where: { clubId: club.id, name: 'Room A' }, include: { slots: { include: { bookings: true } } } });
    assert.deepEqual([room.roundId, room.location, room.kind, room.panelApprovedBy, [...room.approvedPanelMemberIds].sort(), [...room.panelMemberIds].sort()],
      [r2.id, 'Rice 120', 'IN_PERSON', owner.id, [ivyM.id, ianM.id].sort(), [ivyM.id, ianM.id].sort()]);
    assert.equal(room.slots.length, 1);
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

    // 7. The schedule changed: Ada moves to 7 PM; Ben stays. The manager (not an owner) saves and approves it.
    // A non-owner never adds applicants to a panel an owner approved: Ada goes to a room of her own whose
    // panel waits for an owner, so the interviewers lose access to her until an owner approves it.
    const moved = sheet([rowFor(appAda, '7:00 PM', '7:30 PM'), rowFor(appBen, '6:00 PM', '6:30 PM')]);
    assert.equal((await managerActions.saveInterviewSchedule({ ...input, csv: moved })).ok, true);
    const movePending = await managerActions.getPendingInterviewSchedule(club.id);
    assert.deepEqual([movePending.data.rows.map(r => r.status), movePending.data.approvesPanels], [['MOVE', 'UNCHANGED'], false]);
    const moveDone = await managerActions.approveInterviewSchedule({ clubId: club.id, importId: movePending.data.id, planKey: movePending.data.planKey });
    assert.equal(moveDone.ok, true, moveDone.error);
    assert.deepEqual(moveDone.data, { booked: 0, moved: 1, rooms: 1, panelsApproved: false, panelsWaiting: 1, ownersNotified: 1 });
    // The owner is told once, with a link straight to the section; the approver is not, and no applicant is named.
    const waitingNotice = key => prisma.userNotification.findMany({ where: { clubId: club.id, eventKey: `interview-panels-waiting:${key}` } });
    const moveNotices = await waitingNotice(movePending.data.id);
    assert.deepEqual(moveNotices.map(n => [n.userId, n.type, n.title]), [[owner.id, 'INTERVIEW', 'Interviewers waiting for your approval']]);
    assert.match(moveNotices[0].body, /^Manager Test approved an interview schedule\. Interviewers for 1 room can’t open their interviews until an owner approves them under Schedule › Edit schedule › “Interviewer access and question editors”\.$/);
    assert.doesNotMatch(moveNotices[0].body, /Ada/);
    const moveHref = new URL(moveNotices[0].href, 'https://out-class.net');
    assert.deepEqual([moveHref.pathname, ...['section', 'tool', 'interviewTab', 'roundId', 'schedule', 'access'].map(k => moveHref.searchParams.get(k))],
      [`/club/${club.id}/workspace`, 'recruitment', 'interviews', 'schedule', r2.id, 'review', 'open']);
    // Ivy and Ian are on the waiting room's panel: opening Ada's interview says what it is waiting for.
    const entryFor = (userId, applicationId) => loader(prisma, userId)('actions/interview-entry.ts').resolveInterviewRoomEntry({ clubId: club.id, applicationId, roundId: r2.id });
    const waitingEntry = { unavailable: 'Waiting for an owner to approve this room’s interviewers.', waitingForApproval: true };
    assert.deepEqual(await entryFor(ivy.id, appAda.id), waitingEntry);
    assert.deepEqual(await entryFor(ian.id, appAda.id), waitingEntry);
    // Ben's room is still approved, so nothing about him changed.
    assert.deepEqual(await entryFor(ivy.id, appBen.id), { applicationId: appBen.id, roundId: r2.id });
    const roomsA = await prisma.interviewRoom.findMany({ where: { clubId: club.id, name: 'Room A' }, include: { slots: { include: { bookings: true } } }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(roomsA.map(r => [r.panelApprovedBy, r.slots.map(s => [s.startTime.toISOString(), s.bookings.map(b => b.applicationId)])]), [
      [owner.id, [['2030-02-04T23:00:00.000Z', [appBen.id]]]],
      [null, [['2030-02-05T00:00:00.000Z', [appAda.id]]]],
    ], 'the owner-approved room keeps Ben; Ada waits in a new room');
    assert.equal(await prisma.interviewPanelAssignment.count({ where: { applicationId: appAda.id, roundId: r2.id, revokedAt: null } }), 0);
    // An owner approving the same sheet's next version approves that panel too, and access follows Ada's booking.
    const approvedA = await ownerLoad('actions/interview-access-setup.ts').approveInterviewRoomPanel({ confirm: true, clubId: club.id, roomId: roomsA[1].id, revision: roomsA[1].panelApprovalRevision, panelMemberIds: roomsA[1].panelMemberIds });
    assert.notEqual(approvedA?.ok, false, approvedA?.error);
    const adaBooking = roomsA[1].slots[0].bookings[0];
    assert.deepEqual((await prisma.interviewPanelAssignment.findMany({ where: { applicationId: appAda.id, roundId: r2.id, revokedAt: null } })).map(g => g.bookingId), [adaBooking.id, adaBooking.id], 'panel access follows the new booking once an owner approves');
    assert.deepEqual(await entryFor(ivy.id, appAda.id), { applicationId: appAda.id, roundId: r2.id }, 'the owner’s approval ends the wait');
    const again = parseScheduleSheet(await (await GET(new Request(`https://out-class.net/api/club-exports?clubId=${club.id}&kind=interview-schedule&roundId=${r2.id}`))).text());
    assert.deepEqual([again.find(r => r.outclassId === appAda.id).start, again.find(r => r.outclassId === appAda.id).interviewers.split('; ').sort()], ['19:00', [ivy.email, ian.email].sort()]);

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
    assert.deepEqual(await entryFor(ian.id, appEve.id), { applicationId: appEve.id, roundId: r2.id });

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
    assert.equal((await prisma.interviewBooking.findFirst({ where: { applicationId: appBen.id, roundId: r2.id }, include: { slot: true } })).slot.startTime.toISOString(), '2030-02-04T23:00:00.000Z', 'nothing moved');
    assert.equal((await getPendingInterviewSchedule(club.id)).data.rows[0].status, 'NOT_INTERVIEWING', 'the review shows the change');
    const discarded = await discardInterviewSchedule({ clubId: club.id, importId: freshPending.id });
    assert.equal(discarded.ok, true, discarded.error);
    assert.equal((await getPendingInterviewSchedule(club.id)).data, null);
    assert.deepEqual((await prisma.interviewScheduleImport.findMany({ where: { clubId: club.id }, orderBy: { uploadedAt: 'asc' } })).map(i => [i.status, i.csv]),
      [['APPROVED', null], ['APPROVED', null], ['APPROVED', null], ['DISCARDED', null]], 'one row per upload, files cleared once decided');

    // 10. Someone else discarding or replacing a pending schedule tells its uploader in OutClass (no email);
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
  } finally { await prisma.$disconnect(); }
});
