// RSVP list upload against real PostgreSQL and Prisma: preview, approve, capacity, removal, the student's own
// RSVP taking over, and every refusal. Runs in the disposable `transactions` CI job
// (scripts/test-decision-transactions-local.cjs). This never inherits DATABASE_URL or connects to staging/production.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const databaseUrl = process.env.OUTCLASS_RECRUITMENT_TEST_DATABASE_URL;

function loader(prisma, userId) {
  const cache = {};
  const school = async (id, db = prisma) => {
    const u = await db.user.findUnique({ where: { id }, select: { email: true } });
    return u.email.endsWith('@virginia.edu') ? { id: 'school-uva', key: 'uva', name: 'UVA' } : { id: 'inactive:no-school', key: 'uva', name: 'UVA' };
  };
  const mocks = {
    '@/utils/prisma': { prisma },
    '@/utils/auth': {
      requireAuth: async () => ({ user: { id: userId } }),
      requireClubPermission: async (clubId, permissions) => {
        const membership = await prisma.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } });
        if (!membership || membership.status !== 'ACTIVE' || !permissions.every(p => membership.isOwner || membership.permissions.includes(p))) throw Error('Denied');
        return { user: { id: userId }, membership };
      },
    },
    '@/utils/school-scope': { viewerBlockedClubIds: async () => [], resolveAccountSchool: school, resolveViewerSchool: async () => school(userId) },
    '@/utils/support-audit': { auditSupportAction: async () => {}, supportContext: async () => null, supportRequested: async () => false, supportTransactionScope: new AsyncLocalStorage() },
    '@/utils/platform-admin': { requirePlatformAdmin: async () => { throw Error('not used') } },
    'next/cache': { revalidatePath() {}, revalidateTag() {}, unstable_cache: fn => fn },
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

test('native RSVP list: preview, approve once, capacity, removal, own RSVP takes over; permission and switch gated', { skip: !databaseUrl, timeout: 180000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    const tag = randomUUID().slice(0, 8);
    const person = async (first, domain = 'virginia.edu') => prisma.user.create({ data: { email: `${first.toLowerCase()}-${tag}@${domain}`, timezone: 'America/New_York',
      studentProfile: { create: { firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028 } } } });
    const [owner, lead, plain, mia, max, sam, out, old, zoe] = await Promise.all([['Owner'], ['Lead'], ['Plain'], ['Mia'], ['Max'], ['Sam'], ['Out', 'example.com'], ['Old'], ['Zoe']].map(a => person(...a)));
    await prisma.studentProfile.update({ where: { userId: old.id }, data: { graduatedAt: new Date(Date.now() - 30 * 24 * 3600000) } });
    const club = await prisma.club.create({ data: { name: `RSVP ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', features: { csvExport: true } } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER' } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: lead.id, accessRole: 'MEMBER', permissions: ['rsvps.import', 'meetings.attendance'] } });
    // Attendance access alone: sees the RSVP list but can't upload or remove.
    await prisma.clubMember.create({ data: { clubId: club.id, userId: plain.id, accessRole: 'MEMBER', permissions: ['meetings.attendance'] } });
    const day = 24 * 3600000;
    const publish = async (title, at, capacity = null) => {
      const e = await prisma.meeting.create({ data: { clubId: club.id, title, date: new Date(Date.now() + at), endDate: new Date(Date.now() + at + 2 * 3600000), location: 'Newcomb', isPublic: true, audience: 'RECRUITMENT' } });
      // A published event is approved: the database requires a reviewer, review time and publish time.
      await prisma.eventPublication.create({ data: { eventId: e.id, status: 'PUBLISHED', approvedRevision: e.revision, reviewedAt: new Date(), reviewedBy: owner.id, publishedAt: new Date(), capacity } });
      return e;
    };
    const fair = await publish('Club fair', 7 * day, 3), ended = await publish('Last week', -7 * day);
    const draft = await prisma.meeting.create({ data: { clubId: club.id, title: 'Draft', date: new Date(Date.now() + day), location: 'Rotunda', isPublic: true, audience: 'RECRUITMENT' } });
    await prisma.eventPublication.create({ data: { eventId: draft.id, status: 'DRAFT' } });
    // Max already RSVP'd in OutClass: one seat of three taken.
    await prisma.eventRsvp.create({ data: { eventId: fair.id, userId: max.id } });
    // Clubs default to UVA (school-uva), as in the sign-in sheet test; the mock puts virginia.edu accounts there.
    assert.equal((await prisma.club.findUnique({ where: { id: club.id }, select: { schoolId: true } })).schoolId, 'school-uva');

    const leadActions = loader(prisma, lead.id)('actions/rsvp-sheet.ts');
    const call = async (fn, args) => { const r = await fn(args); return r.ok ? r.data : Promise.reject(Object.assign(Error(r.error), r)); };
    const csv = ['Name,Computing ID,Email', `Mia,mia${tag},`, `Max,MAX${tag},`, `Sam,,SAM-${tag}@VIRGINIA.EDU`, `Out,out${tag},`, `Mia again,,mia-${tag}@virginia.edu`, 'Nobody,zz9zz,', `Old,old${tag},`, `Zoe,zoe${tag},`, 'Just a name,,'].join('\n');
    const args = (eventId, extra = {}) => ({ clubId: club.id, eventId, filename: 'rsvps.csv', csv, ...extra });

    // 1. Preview reads only, explains every row, and applies capacity in sheet order (2 seats left: Mia, Sam; Zoe is over).
    const preview = await call(leadActions.previewRsvpSheet, args(fair.id));
    assert.deepEqual(preview.rows.map(r => r.status), ['READY', 'ALREADY', 'READY', 'NOT_FOUND', 'DUPLICATE', 'NOT_FOUND', 'NOT_ALLOWED', 'FULL', 'SKIPPED']);
    assert.equal(preview.rows[3].message, preview.rows[5].message, 'another school\'s student reads exactly like no account');
    assert.match(preview.rows[6].message, /graduated/);
    assert.equal(preview.summary.full, 1);
    const sent = JSON.stringify(preview);
    for (const u of [mia, max, sam, out, old, zoe]) assert.ok(!sent.includes(u.id), 'no account IDs reach the browser');
    assert.equal(await prisma.importedEventRsvp.count({ where: { eventId: fair.id } }), 0, 'preview writes nothing');

    // 2. Without the president-granted permission, or with the switch off, nothing is read or written.
    await assert.rejects(call(loader(prisma, plain.id)('actions/rsvp-sheet.ts').previewRsvpSheet, args(fair.id)));
    await prisma.club.update({ where: { id: club.id }, data: { features: { csvExport: false } } });
    await assert.rejects(call(leadActions.previewRsvpSheet, args(fair.id)), /aren't turned on/);
    await prisma.club.update({ where: { id: club.id }, data: { features: { csvExport: true } } });

    // 3. Ended and unpublished events refuse.
    await assert.rejects(call(leadActions.previewRsvpSheet, args(ended.id)), /has ended/);
    await assert.rejects(call(leadActions.previewRsvpSheet, args(draft.id)), /isn't on the Corkboard/);

    // 4. Approve adds exactly the ready people, once, and refuses a stale plan.
    await assert.rejects(call(leadActions.confirmRsvpSheet, args(fair.id, { planKey: 'f'.repeat(64) })), /changed since the preview/);
    assert.deepEqual(await call(leadActions.confirmRsvpSheet, args(fair.id, { planKey: preview.planKey })), { added: 2 });
    const imported = await prisma.importedEventRsvp.findMany({ where: { eventId: fair.id }, orderBy: { userId: 'asc' } });
    assert.deepEqual(imported.map(r => r.userId).sort(), [mia.id, sam.id].sort());
    assert.ok(imported.every(r => r.importedById === lead.id && /^[0-9a-f]{64}$/.test(r.fileHash)));
    assert.equal(await prisma.eventRsvp.count({ where: { eventId: fair.id } }), 1, 'no real RSVPs written: imported ones stay out of calendars and emails');
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'event.rsvp.sheet-import' } }), 1);
    // The same plan again: everyone is already on the list now, so nothing is added.
    await assert.rejects(call(leadActions.confirmRsvpSheet, args(fair.id, { planKey: preview.planKey })), /changed since the preview|No one/);

    // 5. Capacity now counts imported RSVPs: the event is full, so a new student can't RSVP and capacity can't drop below 3.
    const zoeEvents = loader(prisma, zoe.id)('actions/campus-events.ts');
    const zoeTry = await zoeEvents.setCampusEventRsvp({ eventId: fair.id, going: true });
    assert.deepEqual([zoeTry.ok, zoeTry.error], [false, 'This event is full.']);

    // 6. The leader's RSVP list shows imported RSVPs, marked, with a removal key and no account IDs.
    const dashboard = await loader(prisma, lead.id)('actions/campus-events.ts').getCampusEventRsvpDashboard(club.id, fair.id);
    assert.equal(dashboard.count, 3); assert.equal(dashboard.imported, 2); assert.equal(dashboard.canRemoveImported, true);
    assert.deepEqual(dashboard.attendees.filter(a => a.imported).map(a => a.email).sort(), [mia.email, sam.email].sort());
    assert.ok(!JSON.stringify(dashboard).includes(mia.id));
    const plainDashboard = await loader(prisma, plain.id)('actions/campus-events.ts').getCampusEventRsvpDashboard(club.id, fair.id);
    assert.equal(plainDashboard.canRemoveImported, false, 'attendance access alone can see but not remove');

    // 7. Mia RSVPs herself: her RSVP replaces the imported one and keeps her seat, though the event is full.
    const miaTry = await loader(prisma, mia.id)('actions/campus-events.ts').setCampusEventRsvp({ eventId: fair.id, going: true });
    assert.deepEqual([miaTry.ok, miaTry.count], [true, 3]);
    assert.equal(await prisma.importedEventRsvp.count({ where: { eventId: fair.id, userId: mia.id } }), 0, 'never both');
    assert.equal(await prisma.eventRsvp.count({ where: { eventId: fair.id, userId: mia.id } }), 1);

    // 8. Removal: only by key, only imported rows, only with the upload permission; it frees the seat.
    const samKey = dashboard.attendees.find(a => a.email === sam.email).importKey;
    await assert.rejects(call(loader(prisma, plain.id)('actions/rsvp-sheet.ts').removeImportedRsvp, { clubId: club.id, eventId: fair.id, rsvpKey: samKey }));
    assert.deepEqual(await call(leadActions.removeImportedRsvp, { clubId: club.id, eventId: ended.id, rsvpKey: samKey }), { removed: false }, 'a key is bound to its event');
    assert.deepEqual(await call(leadActions.removeImportedRsvp, { clubId: club.id, eventId: fair.id, rsvpKey: samKey }), { removed: true });
    assert.equal(await prisma.importedEventRsvp.count({ where: { eventId: fair.id } }), 0);
    assert.equal(await prisma.auditLog.count({ where: { clubId: club.id, action: 'event.rsvp.import-remove' } }), 1);
    assert.equal((await zoeEvents.setCampusEventRsvp({ eventId: fair.id, going: true })).ok, true, 'the freed seat can be taken');

    // 9. The table's own rules: one row per person per event, and a deleted event takes its imported RSVPs with it.
    await prisma.importedEventRsvp.create({ data: { eventId: fair.id, userId: sam.id, importedById: lead.id, fileHash: 'a'.repeat(64) } });
    await assert.rejects(prisma.importedEventRsvp.create({ data: { eventId: fair.id, userId: sam.id, importedById: lead.id, fileHash: 'b'.repeat(64) } }), 'one per person per event');
    await assert.rejects(prisma.$executeRaw`INSERT INTO "ImportedEventRsvp" ("eventId","userId","fileHash") VALUES (${fair.id}, ${old.id}, 'not-a-hash')`, 'file hash must be a SHA-256');
    await prisma.meeting.delete({ where: { id: fair.id } });
    assert.equal(await prisma.importedEventRsvp.count({ where: { eventId: fair.id } }), 0);
  } finally {
    await prisma.$disconnect();
  }
});
