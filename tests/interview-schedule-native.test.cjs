// Interview schedule upload against real PostgreSQL and Prisma: download the sheet, fill in times
// booked outside OutClass, preview, confirm, and open the interview as an interviewer.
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
    '@/utils/club-write-transaction': { clubWriteTransaction: (work, limits) => prisma.$transaction(work, limits) },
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

test('native interview schedule: download, fill in, preview, book, interview, move; owners only; applicants not notified', { skip: !databaseUrl, timeout: 180000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async first => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@virginia.edu`, timezone: 'America/New_York',
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [owner, manager, ivy, ian, rex, ada, ben, cara, dan] = await Promise.all(['Owner', 'Manager', 'Ivy', 'Ian', 'Rex', 'Ada', 'Ben', 'Cara', 'Dan'].map(person));
    const club = await prisma.club.create({ data: { name: `Schedule ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    const interviewerCaps = ['applications.review', 'applicants.identify'];
    await prisma.clubMember.create({ data: { clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER', interviewOffices: ['PRESIDENT'] } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: manager.id, accessRole: 'ADMIN', permissions: ['interviews.manage', 'applicants.identify', 'applications.review', 'data.export', 'members.manage'] } });
    const ivyM = await prisma.clubMember.create({ data: { clubId: club.id, userId: ivy.id, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
    const ianM = await prisma.clubMember.create({ data: { clubId: club.id, userId: ian.id, accessRole: 'INTERVIEWER', permissions: interviewerCaps } });
    // Rex is a member without interview access: can't be on a panel.
    await prisma.clubMember.create({ data: { clubId: club.id, userId: rex.id, accessRole: 'MEMBER', permissions: [] } });
    const r1 = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Application', order: 0, type: 'APPLICATION_REVIEW' } });
    const r2 = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Interview', order: 1, type: 'INTERVIEW' } });
    const apply = (studentId, roundId, status) => prisma.application.create({ data: { clubId: club.id, studentId, roundId, status, submittedAt: new Date() } });
    const [appAda, appBen, appCara, appDan] = [await apply(ada.id, r2.id, 'INTERVIEWING'), await apply(ben.id, r2.id, 'INTERVIEWING'), await apply(cara.id, r2.id, 'INTERVIEWING'), await apply(dan.id, r1.id, 'IN_REVIEW')];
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
    assert.deepEqual(downloaded.map(r => r.outclassId).sort(), [appAda.id, appBen.id, appCara.id].sort(), 'interviewing applicants in the round only');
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

    // 3. A leader who isn't an owner can't upload: the upload approves panels.
    const managerActions = loader(prisma, manager.id)('actions/interview-schedule.ts');
    const refused = await managerActions.previewInterviewSchedule(input);
    assert.equal(refused.ok, false); assert.match(refused.error, /Only club owners/);

    const { previewInterviewSchedule, confirmInterviewSchedule } = ownerLoad('actions/interview-schedule.ts');
    const preview = await previewInterviewSchedule(input);
    assert.equal(preview.ok, true, preview.error);
    assert.deepEqual(preview.data.rows.map(r => r.status), ['READY', 'READY', 'UNCHANGED', 'CHANGED']);
    assert.equal(preview.data.rows[0].when, 'Mon, Feb 4, 6:00 PM EST – 6:30 PM');
    assert.deepEqual(preview.data.rows[0].interviewers, ['Ivy Test', 'Ian Test']);
    assert.equal(await prisma.interviewBooking.count({ where: { slot: { clubId: club.id } } }), 1, 'preview writes nothing');

    // 4. Confirm: one room with the owner's approved panel, one group slot, two bookings, panel access.
    const confirmed = await confirmInterviewSchedule({ ...input, planKey: preview.data.planKey });
    assert.equal(confirmed.ok, true, confirmed.error);
    assert.deepEqual(confirmed.data, { booked: 2, moved: 0, rooms: 1 });
    const room = await prisma.interviewRoom.findFirstOrThrow({ where: { clubId: club.id, name: 'Room A' }, include: { slots: { include: { bookings: true } } } });
    assert.deepEqual([room.roundId, room.location, room.kind, room.panelApprovedBy, [...room.approvedPanelMemberIds].sort(), [...room.panelMemberIds].sort()],
      [r2.id, 'Rice 120', 'IN_PERSON', owner.id, [ivyM.id, ianM.id].sort(), [ivyM.id, ianM.id].sort()]);
    assert.equal(room.slots.length, 1);
    assert.deepEqual([room.slots[0].startTime.toISOString(), room.slots[0].capacity, room.slots[0].bookings.map(b => b.applicationId).sort()],
      ['2030-02-04T23:00:00.000Z', 2, [appAda.id, appBen.id].sort()]);
    const grants = await prisma.interviewPanelAssignment.findMany({ where: { roundId: r2.id, revokedAt: null, applicationId: { in: [appAda.id, appBen.id] } } });
    assert.deepEqual(grants.map(g => `${g.applicationId}:${g.memberId}:${g.bookingManaged}:${g.grantedBy}`).sort(),
      [appAda.id, appBen.id].flatMap(a => [ivyM.id, ianM.id].map(m => `${a}:${m}:true:${owner.id}`)).sort());
    assert.equal(await prisma.userNotification.count({ where: { userId: { in: [ada.id, ben.id] } } }), 0, 'applicants are not notified');
    assert.ok(await prisma.userNotification.count({ where: { userId: ivy.id, type: 'INTERVIEW' } }) >= 2, 'interviewers get the usual assignment notice');
    assert.equal((await prisma.interviewBooking.findUnique({ where: { id: caraBooking.id } })).slotId, selfSlot.id, 'Cara’s own booking is untouched');
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'interview.schedule-import.booking' } }), 2);

    // 5. Ivy opens the interview room and sees both applicants, ready to open.
    const entries = await loader(prisma, ivy.id)('actions/interview-entry.ts').getAssignedInterviewRooms(club.id);
    const imported = entries.filter(e => e.roomName === 'Room A');
    assert.deepEqual(imported.map(e => [e.applicationId, e.canOpen, e.cancelled]).sort(), [[appAda.id, true, false], [appBen.id, true, false]].sort());
    const entry = await loader(prisma, ian.id)('actions/interview-entry.ts').resolveInterviewRoomEntry({ clubId: club.id, applicationId: appAda.id, roundId: r2.id });
    assert.deepEqual(entry, { applicationId: appAda.id, roundId: r2.id });

    // 6. The schedule changed: Ada moves to 7 PM; Ben stays. Re-downloading shows the new time.
    const moved = sheet([rowFor(appAda, '7:00 PM', '7:30 PM'), rowFor(appBen, '6:00 PM', '6:30 PM')]);
    const movePreview = await previewInterviewSchedule({ ...input, csv: moved });
    assert.deepEqual(movePreview.data.rows.map(r => r.status), ['MOVE', 'UNCHANGED']);
    const moveDone = await confirmInterviewSchedule({ ...input, csv: moved, planKey: movePreview.data.planKey });
    assert.equal(moveDone.ok, true, moveDone.error);
    assert.deepEqual(moveDone.data, { booked: 0, moved: 1, rooms: 0 });
    const after = await prisma.interviewRoom.findMany({ where: { clubId: club.id, name: 'Room A' }, include: { slots: { include: { bookings: true }, orderBy: { startTime: 'asc' } } } });
    assert.equal(after.length, 1, 'the same room is reused');
    assert.deepEqual(after[0].slots.map(s => [s.startTime.toISOString(), s.bookings.map(b => b.applicationId)]),
      [['2030-02-04T23:00:00.000Z', [appBen.id]], ['2030-02-05T00:00:00.000Z', [appAda.id]]]);
    const adaGrants = await prisma.interviewPanelAssignment.findMany({ where: { applicationId: appAda.id, roundId: r2.id, revokedAt: null } });
    const adaBooking = after[0].slots[1].bookings[0];
    assert.deepEqual(adaGrants.map(g => g.bookingId), [adaBooking.id, adaBooking.id], 'panel access follows the new booking');
    const again = parseScheduleSheet(await (await GET(new Request(`https://out-class.net/api/club-exports?clubId=${club.id}&kind=interview-schedule&roundId=${r2.id}`))).text());
    assert.deepEqual([again.find(r => r.outclassId === appAda.id).start, again.find(r => r.outclassId === appAda.id).interviewers.split('; ').sort()], ['19:00', [ivy.email, ian.email].sort()]);

    // 7. Refusals: a panel clash with Cara's room, Cara's own booking moved by upload, and a stale preview.
    // Ivy is on Cara's room's panel at 6 PM on Feb 5.
    const clash = sheet([rowFor(appBen, '6:00 PM', '6:30 PM', { date: '2/5/2030', room: 'Room B', location: 'Rice 130', panel: ivy.email }), [appCara.id, '', 'Interview', '2/5/2030', '7:00 PM', '7:30 PM', '', 'Room C', '', ian.email]]);
    const clashPreview = await previewInterviewSchedule({ ...input, csv: clash });
    assert.deepEqual(clashPreview.data.rows.map(r => r.status), ['CONFLICT', 'BOOKED_IN_OUTCLASS']);
    assert.match(clashPreview.data.rows[0].message, /Overlaps another interview on this interviewer’s panel/);
    const fresh = sheet([rowFor(appBen, '8:00 PM', '8:30 PM')]);
    const freshPreview = await previewInterviewSchedule({ ...input, csv: fresh });
    assert.deepEqual(freshPreview.data.rows.map(r => r.status), ['MOVE']);
    await prisma.application.update({ where: { id: appBen.id }, data: { status: 'IN_REVIEW' } });
    const stale = await confirmInterviewSchedule({ ...input, csv: fresh, planKey: freshPreview.data.planKey });
    assert.equal(stale.ok, false); assert.match(stale.error, /changed since the preview/);
    assert.equal((await prisma.interviewBooking.findFirst({ where: { applicationId: appBen.id, roundId: r2.id }, include: { slot: true } })).slot.startTime.toISOString(), '2030-02-04T23:00:00.000Z', 'nothing moved');
  } finally { await prisma.$disconnect(); }
});
