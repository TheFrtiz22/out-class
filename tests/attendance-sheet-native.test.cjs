// Sign-in sheet upload against real PostgreSQL and Prisma: preview, confirm, and every refusal.
// Runs in the disposable `transactions` CI job (scripts/test-decision-transactions-local.cjs).
// This never inherits DATABASE_URL or connects to staging/production.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { randomUUID } = require('node:crypto');
const databaseUrl = process.env.OUTCLASS_RECRUITMENT_TEST_DATABASE_URL;

// sessionCheck: false lets anyone past the first permission check, to reach the one inside the transaction.
function loader(prisma, userId, { sessionCheck = true } = {}) {
  const cache = {};
  const mocks = {
    '@/utils/prisma': { prisma },
    // Synthetic session; capability checks read the real membership rows.
    '@/utils/auth': {
      requireAuth: async () => ({ user: { id: userId } }),
      requireClubPermission: async (clubId, permissions) => {
        const membership = await prisma.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } });
        if (sessionCheck && (!membership || membership.status !== 'ACTIVE' || !permissions.every(p => membership.isOwner || membership.permissions.includes(p)))) throw Error('Denied');
        return { user: { id: userId }, membership };
      },
    },
    // A student's school: UVA for virginia.edu accounts, otherwise another school (the real rule reads verified school identities).
    '@/utils/school-scope': { resolveAccountSchool: async (id, db) => {
      const u = await db.user.findUnique({ where: { id }, select: { email: true } });
      return u.email.endsWith('@virginia.edu') ? { id: 'school-uva', key: 'uva', name: 'UVA' } : { id: 'inactive:no-school', key: 'uva', name: 'UVA' };
    } },
    '@/utils/support-audit': { auditSupportAction: async () => {}, supportContext: async () => null },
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

test('native sign-in sheet: preview, mark present once, refuse who check-in would refuse; permission and switch gated', { skip: !databaseUrl, timeout: 180000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async (first, domain = 'virginia.edu') => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@${domain}`, timezone: 'America/New_York',
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [owner, lead, plain, mia, max, sam, ann, out, old] = await Promise.all([['Owner'], ['Lead'], ['Plain'], ['Mia'], ['Max'], ['Sam'], ['Ann'], ['Out', 'example.com'], ['Old']].map(a => person(...a)));
    await prisma.studentProfile.update({ where: { userId: old.id }, data: { graduatedAt: new Date(Date.now() - 30 * 24 * 3600000) } });
    const club = await prisma.club.create({ data: { name: `Sheet ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER' } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: lead.id, accessRole: 'MEMBER', permissions: ['attendance.import', 'meetings.attendance'] } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: plain.id, accessRole: 'MEMBER', permissions: ['meetings.manage'] } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: mia.id, accessRole: 'MEMBER' } });
    // Ann applied in an anonymous review round: the preview must not name her.
    const round = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Blind review', order: 0, type: 'APPLICATION_REVIEW', anonymousReview: true } });
    await prisma.application.create({ data: { clubId: club.id, studentId: ann.id, roundId: round.id, status: 'IN_REVIEW', submittedAt: new Date() } });
    const hour = 3600000;
    const info = await prisma.meeting.create({ data: { clubId: club.id, title: 'Info session', date: new Date(Date.now() - 2 * hour), endDate: new Date(Date.now() - hour), location: 'Newcomb', isPublic: true, audience: 'RECRUITMENT' } });
    const gbm = await prisma.meeting.create({ data: { clubId: club.id, title: 'GBM', date: new Date(Date.now() - 2 * hour), location: 'Rotunda', isPublic: false, audience: 'MEMBERS' } });
    const later = await prisma.meeting.create({ data: { clubId: club.id, title: 'Next week', date: new Date(Date.now() + 7 * 24 * hour), location: 'Rotunda', isPublic: true, audience: 'RECRUITMENT' } });
    // Max already scanned the QR code.
    await prisma.eventAttendance.create({ data: { eventId: info.id, studentId: max.id, checkedInAt: new Date(Date.now() - hour) } });

    const leadActions = loader(prisma, lead.id)('actions/attendance-sheet.ts');
    const call = async (fn, args) => { const r = await fn(args); return r.ok ? r.data : Promise.reject(Object.assign(Error(r.error), r)); };
    const csv = ['Name,Computing ID,Email',
      `Mia,${mia.studentProfile?.computingId ?? `mia${tag}`},`,
      `Max,MAX${tag},`,
      `Sam,,SAM-${tag}@VIRGINIA.EDU`,
      `Ann,ann${tag},`,
      `Out,out${tag},`,
      `Mia again,,mia-${tag}@virginia.edu`,
      'Nobody,zz9zz,',
      `Old,old${tag},`,
      'Just a name,,'].join('\n');
    const args = (meetingId, extra = {}) => ({ clubId: club.id, meetingId, filename: 'sign-in.csv', csv, ...extra });

    // 1. Preview reads only and explains every row.
    const preview = await call(leadActions.previewAttendanceSheet, args(info.id));
    assert.deepEqual(preview.rows.map(r => r.status), ['READY', 'ALREADY', 'READY', 'READY', 'NOT_FOUND', 'DUPLICATE', 'NOT_FOUND', 'NOT_ALLOWED', 'SKIPPED']);
    assert.match(preview.rows[7].message, /graduated/, 'alumni cannot check in');
    // Another school's student reads exactly like no account.
    assert.equal(preview.rows[4].message, preview.rows[6].message);
    // Nothing but what the sheet said reaches the browser: Ann (anonymous review) looks like any student, and no account IDs or profile names.
    const sent = JSON.stringify(preview);
    for (const u of [mia, max, sam, ann, out, old]) assert.ok(!sent.includes(u.id), 'no account IDs');
    assert.ok(!/Anonymous|Test/.test(sent), 'no profile names or review status');
    assert.deepEqual(preview.rows[3], { rowNumber: 5, status: 'READY', message: '', written: 'Ann', typedId: `ann${tag}`, checkName: false });
    assert.match(preview.planKey, /^[0-9a-f]{64}$/);
    assert.equal(await prisma.eventAttendance.count({ where: { eventId: info.id } }), 1, 'preview writes nothing');

    // A name that isn't the account's is pointed out, without saying whose account it is, and can still be marked.
    const typo = await call(leadActions.previewAttendanceSheet, args(info.id, { csv: `Winter sign-in,\nName,UVA Computing ID\nNobody Else,ann${tag}` }));
    assert.deepEqual([typo.rows[0].rowNumber, typo.rows[0].status, typo.rows[0].checkName, typo.summary.checkNames], [3, 'READY', true, 1]);
    assert.ok(!/"Ann|Test/.test(JSON.stringify(typo)), 'not whose account it is');

    // 2. A stale plan is refused without writing.
    await assert.rejects(call(leadActions.confirmAttendanceSheet, args(info.id, { planKey: '0'.repeat(64) })), /changed since the preview/);
    assert.equal(await prisma.eventAttendance.count({ where: { eventId: info.id } }), 1);

    // 3. Confirm marks the three ready people present at the meeting's start, audited, and nobody else.
    assert.deepEqual(await call(leadActions.confirmAttendanceSheet, args(info.id, { planKey: preview.planKey })), { marked: 3 });
    const rows = await prisma.eventAttendance.findMany({ where: { eventId: info.id }, orderBy: { studentId: 'asc' } });
    assert.deepEqual(rows.map(r => r.studentId).sort(), [mia.id, max.id, sam.id, ann.id].sort());
    assert.ok(rows.filter(r => r.studentId !== max.id).every(r => +r.checkedInAt === +info.date));
    const audit = await prisma.auditLog.findFirst({ where: { clubId: club.id, action: 'meeting.attendance.sheet-import' } });
    assert.equal(audit.actorId, lead.id); assert.equal(audit.details.marked, 3); assert.equal(audit.details.fileHash.length, 64);

    // 4. Uploading the same sheet again marks no one twice.
    const again = await call(leadActions.previewAttendanceSheet, args(info.id));
    assert.equal(again.summary.ready, 0);
    await assert.rejects(call(leadActions.confirmAttendanceSheet, args(info.id, { planKey: again.planKey })), /No one on the sheet/);

    // 5. A members-only meeting refuses non-members, as check-in does.
    const members = await call(leadActions.previewAttendanceSheet, args(gbm.id));
    assert.deepEqual(members.rows.slice(0, 4).map(r => r.status), ['READY', 'NOT_ALLOWED', 'NOT_ALLOWED', 'NOT_ALLOWED']);

    // 6. A meeting that hasn't started, another club's meeting, and a missing permission or switch are refused.
    await assert.rejects(call(leadActions.previewAttendanceSheet, args(later.id)), /hasn't started/);
    const stale = await prisma.meeting.create({ data: { clubId: club.id, title: 'Last month', date: new Date(Date.now() - 30 * 24 * hour), location: 'Rotunda', isPublic: true, audience: 'RECRUITMENT' } });
    await assert.rejects(call(leadActions.previewAttendanceSheet, args(stale.id)), /up to 14 days/);
    // Every preview and confirm is audited, which is also the hourly limit.
    assert.ok(await prisma.auditLog.count({ where: { actorId: lead.id, action: 'meeting.attendance.sheet-preview' } }) >= 3);
    const other = await prisma.club.create({ data: { name: `Other ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    const otherMeeting = await prisma.meeting.create({ data: { clubId: other.id, title: 'Theirs', date: new Date(Date.now() - hour), location: 'Clark', isPublic: true, audience: 'RECRUITMENT' } });
    await assert.rejects(call(leadActions.previewAttendanceSheet, args(otherMeeting.id)), /Meeting unavailable/);
    await assert.rejects(loader(prisma, plain.id)('actions/attendance-sheet.ts').previewAttendanceSheet(args(info.id)).then(r => r.ok ? r : Promise.reject(r)));
    await prisma.club.update({ where: { id: club.id }, data: { features: { csvExport: false } } });
    await assert.rejects(call(leadActions.previewAttendanceSheet, args(info.id)), /aren't turned on/);
    assert.equal(await prisma.eventAttendance.count({ where: { eventId: { in: [gbm.id, later.id, stale.id, otherMeeting.id] } } }), 0);
    // The hourly limit: audit rows fill the window, then uploads are refused.
    await prisma.club.update({ where: { id: club.id }, data: { features: { csvExport: true } } });
    // Two leaders upload at once, each sheet listing the other: both finish, no deadlock, each marked once.
    const both = await prisma.meeting.create({ data: { clubId: club.id, title: 'Retreat', date: new Date(Date.now() - hour), location: 'Lawn', isPublic: false, audience: 'MEMBERS' } });
    const ownerActions = loader(prisma, owner.id)('actions/attendance-sheet.ts');
    const sheetOf = (...people) => ({ clubId: club.id, meetingId: both.id, filename: 'sign-in.csv', csv: ['Email', ...people.map(p => p.email)].join('\n') });
    const [pa, pb] = [sheetOf(lead, owner, mia), sheetOf(owner, lead, mia)];
    const [planA, planB] = [await call(ownerActions.previewAttendanceSheet, pa), await call(leadActions.previewAttendanceSheet, pb)];
    const results = await Promise.allSettled([call(ownerActions.confirmAttendanceSheet, { ...pa, planKey: planA.planKey }), call(leadActions.confirmAttendanceSheet, { ...pb, planKey: planB.planKey })]);
    assert.ok(results.every(r => r.status === 'fulfilled' || /changed since the preview/.test(r.reason.message)), `no deadlock: ${results.map(r => r.reason?.message).join(' | ')}`);
    assert.equal(await prisma.eventAttendance.count({ where: { eventId: both.id } }), 3);
    await prisma.auditLog.createMany({ data: Array.from({ length: 30 }, () => ({ actorId: lead.id, clubId: club.id, targetId: info.id, action: 'meeting.attendance.sheet-preview', details: {} })) });
    await assert.rejects(call(leadActions.previewAttendanceSheet, args(info.id)), /Too many/);
  } finally {
    await prisma.$disconnect();
  }
});

test('native sign-in sheet: meetings.attendance without attendance.import is refused and writes nothing', { skip: !databaseUrl, timeout: 60000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async first => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@virginia.edu`,
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [owner, taker, mia] = [await person('Owner'), await person('Taker'), await person('Mia')];
    const club = await prisma.club.create({ data: { name: `Sheet ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER' } });
    const membership = await prisma.clubMember.create({ data: { clubId: club.id, userId: taker.id, accessRole: 'MEMBER', permissions: ['meetings.attendance'] } });
    const meeting = await prisma.meeting.create({ data: { clubId: club.id, title: 'Info session', date: new Date(Date.now() - 3600000), location: 'Newcomb', isPublic: true, audience: 'RECRUITMENT' } });
    const sheet = { clubId: club.id, meetingId: meeting.id, filename: 'sign-in.csv', csv: `Email\n${mia.email}` };
    // A current plan from the owner, so only the missing permission can refuse the confirm.
    const plan = await loader(prisma, owner.id)('actions/attendance-sheet.ts').previewAttendanceSheet(sheet);
    assert.equal(plan.ok, true, plan.error);
    assert.equal(plan.data.summary.ready, 1);
    const confirm = { ...sheet, planKey: plan.data.planKey };
    const written = async () => ({ present: await prisma.eventAttendance.count({ where: { eventId: meeting.id } }), audits: await prisma.auditLog.count({ where: { clubId: club.id } }) });
    const before = await written();
    assert.equal(before.present, 0);

    const actions = loader(prisma, taker.id)('actions/attendance-sheet.ts');
    await assert.rejects(actions.previewAttendanceSheet(sheet), /Denied/);
    await assert.rejects(actions.confirmAttendanceSheet(confirm), /Denied/);
    // The transaction checks the membership row itself and refuses too.
    const inside = loader(prisma, taker.id, { sessionCheck: false })('actions/attendance-sheet.ts');
    for (const refused of [await inside.previewAttendanceSheet(sheet), await inside.confirmAttendanceSheet(confirm)])
      assert.deepEqual([refused.ok, refused.code], [false, 'FORBIDDEN']);
    assert.deepEqual(await written(), before, 'nothing marked or audited');

    // The same upload goes through once attendance.import is added: that permission alone was missing.
    await prisma.clubMember.update({ where: { id: membership.id }, data: { permissions: ['meetings.attendance', 'attendance.import'] } });
    const allowed = await actions.confirmAttendanceSheet(confirm);
    assert.equal(allowed.ok, true, allowed.error);
    assert.deepEqual(allowed.data, { marked: 1 });
  } finally { await prisma.$disconnect(); }
});
