const { unwrapActions } = require('./helpers/action-result.cjs');
// When an applicant's phone number reaches a club, on the disposable native PostgreSQL of the
// security runner (scripts/run-disposable-postgres.cjs security). Drives the real server actions and
// Prisma transactions as the non-superuser runtime role; only request authentication is synthetic.
// The rule is lib/offer-phone.ts: an acceptance that was sent and not withdrawn, for current decision
// managers only. Never inherits DATABASE_URL or connects to a hosted project; skips without the gate.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');

const databaseUrl = process.env.OUTCLASS_SECURITY_TEST_DATABASE_URL;
const PHONE = '+14345550123', DIGITS = /434\D{0,3}555\D?0123/;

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

test('an applicant phone number reaches current decision managers with a sent acceptance only', { skip: !databaseUrl, timeout: 180000 }, async t => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, '/outclass_security_test', 'Requires the disposable security fixture database');
  const { PrismaClient } = require('@prisma/client');
  const operator = new PrismaClient({ datasourceUrl: databaseUrl, log: [] });
  const runtime = new URL(databaseUrl); runtime.username = 'outclass_production_app';
  const db = new PrismaClient({ datasourceUrl: runtime.toString(), log: [] });
  t.after(async () => { await db.$disconnect(); await operator.$disconnect(); });
  const [identity] = await db.$queryRaw`SELECT current_user AS role, current_database() AS name, inet_server_addr()='127.0.0.1'::inet AS loopback`;
  assert.deepEqual(identity, { role: 'outclass_production_app', name: 'outclass_security_test', loopback: true });

  class Client { constructor() { return db; } }
  const request = new AsyncLocalStorage();
  let hasPermission;
  const mocks = {
    '@prisma/client': { ...require('@prisma/client'), PrismaClient: Client },
    'next/headers': { cookies: async () => ({ has: () => false, get: () => undefined }), headers: async () => new Headers() },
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
        if (!user || user.disabledAt || !membership || membership.status !== 'ACTIVE' || !permissions.every(p => hasPermission(membership, p))) throw Error('Denied');
        return { user, membership };
      },
    },
  };
  const previousBase = global.outclassPrismaBase; delete global.outclassPrismaBase;
  t.after(() => { if (previousBase === undefined) delete global.outclassPrismaBase; else global.outclassPrismaBase = previousBase; });
  const load = loader(mocks);
  ({ hasPermission } = load('lib/permissions.ts'));
  const crm = unwrapActions(load('actions/crm.ts')), decisions = unwrapActions(load('actions/review-decisions.ts'));
  const offers = unwrapActions(load('actions/recruitment-offers.ts')), recusals = unwrapActions(load('actions/recusals.ts'));
  const { publishRecruitmentDecision } = load('utils/recruitment-offers.ts'), { clubWriteTransaction } = load('utils/club-write-transaction.ts');
  const { publishDecisionCommunication } = load('utils/decision-communications.ts');
  const { decisionsExport, DECISIONS_HEADER } = load('lib/club-exports.ts');
  const as = (user, fn) => request.run(user, fn);

  const tag = randomUUID().slice(0, 8);
  const person = async label => operator.user.create({ data: { email: `phone-${label}-${tag}@virginia.edu` } });
  const club = await operator.club.create({ data: { name: 'Offer Call Club', slug: `offer-call-${randomUUID()}`, tagline: '', description: '', color: '#142d45', category: 'Other', applicationOpen: true } });
  const cycle = await operator.recruitmentCycle.create({ data: { clubId: club.id, name: 'Offer call cycle' } });
  const open = await operator.pipelineRound.create({ data: { clubId: club.id, name: 'Open review', type: 'APPLICATION_REVIEW', order: 0 } });
  const blind = await operator.pipelineRound.create({ data: { clubId: club.id, name: 'Blind review', type: 'APPLICATION_REVIEW', order: 1, anonymousReview: true } });
  const staff = async (label, data) => { const user = await person(label); return { user, member: await operator.clubMember.create({ data: { clubId: club.id, userId: user.id, ...data } }) }; };
  const president = await staff('president', { isOwner: true, accessRole: 'OWNER', permissions: [] });
  const manager = await staff('manager', { permissions: ['decisions.manage', 'applicants.identify', 'applications.review', 'data.export'] });
  const reviewer = await staff('reviewer', { permissions: ['applications.review', 'applicants.identify'] });
  let n = 0;
  const applicant = async (round = open) => {
    const label = `applicant-${++n}`, user = await person(label);
    await operator.studentProfile.create({ data: { userId: user.id, firstName: 'Testfirst', lastName: `Fakeperson${n}`, computingId: `ph${tag}${n}`, major: 'Undeclared', gradYear: 2029, phone: PHONE } });
    return operator.application.create({ data: { clubId: club.id, studentId: user.id, roundId: round.id, recruitmentCycleId: cycle.id, status: 'IN_REVIEW', submittedAt: new Date() } });
  };

  // Every read a club member has that could carry the number: the full pipeline read (the drawer) for one applicant,
  // the paged read, the saved decisions list and the Decisions export.
  const phoneCell = DECISIONS_HEADER.indexOf('Phone');
  const seen = async (who, app) => as(who.user, async () => {
    const [row] = (await crm.getClubPipeline(club.id, { applicationId: app.id })).applications;
    // Rejected applicants are paged on their own tab.
    const mode = row?.status === 'REJECTED' ? 'rejected' : 'applicants';
    const paged = (await crm.getClubPipelinePage(club.id, { decisionGroup: 'all', mode })).applications.find(item => item.id === app.id);
    // Each read must return the applicant, so a missing row can never pass as a withheld number.
    assert.ok(row && paged, 'both reads return the applicant');
    const member = await db.clubMember.findUniqueOrThrow({ where: { id: who.member.id } });
    // The builder is called for every member, even those the export route refuses. Only decided applicants have a row.
    const cells = (await db.$transaction(tx => decisionsExport(tx, club.id, member))).rows.find(item => item[0] === app.id);
    assert.equal(!!cells, (await db.application.findUniqueOrThrow({ where: { id: app.id } })).decisionVersion > 0);
    if (!row.offerPhone) for (const read of [row, paged, cells ?? null]) assert.doesNotMatch(JSON.stringify(read), DIGITS, 'no other field carries the number');
    return { drawer: row.offerPhone, page: paged.offerPhone, exported: cells?.[phoneCell] ?? '' };
  });
  const none = { drawer: null, page: null, exported: '' }, shown = { drawer: PHONE, page: PHONE, exported: '(434) 555-0123' };
  const stage = (who, app, outcome = 'ACCEPT') => as(who.user, () => decisions.stageDecision({ clubId: club.id, applicationId: app.id, outcome, expectedStatus: 'IN_REVIEW', expectedRoundId: app.roundId }));
  const send = (who, ...apps) => as(who.user, () => decisions.sendStagedDecisions({ clubId: club.id, applicationIds: apps.map(app => app.id), confirmed: true }));
  const accepted = async (round = open) => { const app = await applicant(round); await stage(president, app); assert.equal((await send(president, app)).sent, 1); return app; };

  await t.test('a saved acceptance carries no number, before Send or on undo', async () => {
    const app = await applicant();
    const saved = await stage(president, app);
    assert.equal(saved.targetStatus, 'ACCEPTED');
    assert.doesNotMatch(JSON.stringify(saved), DIGITS, 'the save reply');
    const listed = await as(manager.user, () => decisions.listStagedDecisions(club.id));
    assert.ok(listed.some(row => row.applicationId === app.id));
    assert.doesNotMatch(JSON.stringify(listed), DIGITS, 'the saved decisions list');
    for (const who of [president, manager, reviewer]) assert.deepEqual(await seen(who, app), none);
    const undone = await as(president.user, () => decisions.clearStagedDecision({ clubId: club.id, applicationId: app.id }));
    assert.equal(undone.cleared, 1); assert.doesNotMatch(JSON.stringify(undone), DIGITS);
    for (const who of [president, manager, reviewer]) assert.deepEqual(await seen(who, app), none);
  });

  await t.test('a sent acceptance shows the number to current decision managers only', async () => {
    const app = await accepted();
    assert.deepEqual(await seen(president, app), shown);
    assert.deepEqual(await seen(manager, app), shown);
    assert.deepEqual(await seen(reviewer, app), none, 'a reviewer who can name applicants still never sees it');
    // Access is read live: losing decision management or applicant names ends it.
    const permissions = manager.member.permissions;
    await operator.clubMember.update({ where: { id: manager.member.id }, data: { permissions: permissions.filter(p => p !== 'decisions.manage') } });
    assert.deepEqual(await seen(manager, app), none);
    await operator.clubMember.update({ where: { id: manager.member.id }, data: { permissions } });
    assert.deepEqual(await seen(manager, app), shown);
  });

  await t.test('another club the same student applied to sees nothing', async () => {
    const app = await accepted();
    const other = await operator.club.create({ data: { name: 'Second Offer Call Club', slug: `offer-call-${randomUUID()}`, tagline: '', description: '', color: '#142d45', category: 'Other', applicationOpen: true } });
    const round = await operator.pipelineRound.create({ data: { clubId: other.id, name: 'Open review', type: 'APPLICATION_REVIEW', order: 0 } });
    const leader = await person('other-leader');
    await operator.clubMember.create({ data: { clubId: other.id, userId: leader.id, isOwner: true, accessRole: 'OWNER', permissions: [] } });
    const theirs = await operator.application.create({ data: { clubId: other.id, studentId: app.studentId, roundId: round.id, status: 'IN_REVIEW', submittedAt: new Date() } });
    const { applications } = await as(leader, () => crm.getClubPipeline(other.id));
    assert.deepEqual(applications.map(row => row.id), [theirs.id]);
    assert.doesNotMatch(JSON.stringify(applications), DIGITS);
    assert.equal((await as(leader, () => crm.getClubPipeline(other.id, { applicationId: app.id }))).applications.length, 0);
  });

  await t.test('an acceptance that was recorded but not sent shows no number until it is sent', async () => {
    const app = await applicant();
    await clubWriteTransaction(tx => publishRecruitmentDecision(tx, { clubId: club.id, applicationId: app.id, status: 'ACCEPTED', expectedStatus: 'IN_REVIEW', roundId: open.id }, president.user.id, undefined, undefined, 'DEFERRED'));
    assert.equal((await operator.application.findUniqueOrThrow({ where: { id: app.id } })).status, 'ACCEPTED');
    for (const who of [president, manager, reviewer]) assert.deepEqual(await seen(who, app), none);
    await clubWriteTransaction(tx => publishDecisionCommunication(tx, app.id, president.user.id));
    assert.deepEqual(await seen(manager, app), shown);
  });

  await t.test('stepping out of an applicant ends it for that member alone', async () => {
    const app = await accepted();
    assert.deepEqual(await seen(manager, app), shown);
    await as(manager.user, () => recusals.setApplicantRecusal({ clubId: club.id, applicationId: app.id, recused: true }));
    assert.deepEqual(await seen(manager, app), none);
    assert.deepEqual(await seen(president, app), shown);
  });

  await t.test('an anonymous-review round never shows it, saved or sent', async () => {
    const app = await applicant(blind);
    assert.doesNotMatch(JSON.stringify(await stage(president, app)), DIGITS);
    const listed = (await as(president.user, () => decisions.listStagedDecisions(club.id))).filter(row => row.applicationId === app.id);
    assert.equal(listed.length, 1); assert.doesNotMatch(JSON.stringify(listed), DIGITS);
    assert.equal((await send(president, app)).sent, 1);
    for (const who of [president, manager]) assert.deepEqual(await seen(who, app), none);
  });

  await t.test('a reversed acceptance ends it', async () => {
    const app = await accepted();
    assert.deepEqual(await seen(manager, app), shown);
    await as(president.user, () => crm.setApplicationStatus({ clubId: club.id, applicationId: app.id, status: 'REJECTED', expectedStatus: 'ACCEPTED' }));
    for (const who of [president, manager, reviewer]) assert.deepEqual(await seen(who, app), none);
  });

  await t.test('a rescinded offer ends it', async () => {
    const app = await accepted();
    assert.deepEqual(await seen(manager, app), shown);
    await as(president.user, () => offers.revokeRecruitmentOffer(club.id, app.id));
    for (const who of [president, manager, reviewer]) assert.deepEqual(await seen(who, app), none);
  });
});
