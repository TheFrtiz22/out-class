// Applicants imported from another form, against real PostgreSQL and Prisma: preview, import, score,
// send, claim through the club's normal form, carry the score over, and every refusal.
// Runs in the disposable `transactions` CI job (scripts/test-decision-transactions-local.cjs).
// This never inherits DATABASE_URL or connects to staging/production. No email is sent: delivery
// after Send is replaced, and the queued state is checked instead.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const databaseUrl = process.env.OUTCLASS_RECRUITMENT_TEST_DATABASE_URL;

function loader(prisma, request, replaced = {}) {
  const cache = {};
  const mocks = {
    '@/utils/prisma': { prisma },
    // Synthetic session; capability checks read the real membership rows.
    '@/utils/auth': {
      requireAuth: async () => request.getStore(),
      requireClubPermission: async (clubId, permissions) => {
        const userId = request.getStore().user.id;
        const membership = await prisma.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } });
        if (!membership || membership.status !== 'ACTIVE' || !permissions.every(p => membership.isOwner || membership.permissions.includes(p))) throw Error('Denied');
        return { user: { id: userId }, membership };
      },
    },
    '@/utils/school-scope': require('./helpers/school-scope.cjs').schoolScope(),
    '@/utils/support-audit': { auditSupportAction: async () => {}, supportContext: async () => null, supportRequested: async () => false, supportTransactionScope: new AsyncLocalStorage() },
    // The verified-email policy reads the Auth project's settings; the account-level proof is checked for real.
    '@/utils/school-identity': { prepareVerifiedSchoolAccount: async () => {} },
    'next/cache': { revalidatePath() {}, revalidateTag() {}, unstable_cache: fn => fn },
    'next/headers': { cookies: async () => ({ has: () => false, get: () => undefined }), headers: async () => new Headers() },
    'next/server': { after() {} },
    'server-only': {}, ...replaced,
  };
  function load(file) {
    file = path.resolve(file); if (cache[file]) return cache[file].exports;
    const mod = { exports: {} }; cache[file] = mod;
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
    new Function('require', 'module', 'exports', code)(n => n in mocks ? mocks[n] : n.startsWith('@/') ? load(n.slice(2) + (fs.existsSync(n.slice(2) + '.ts') ? '.ts' : '.tsx')) : n.startsWith('.') ? load(path.resolve(path.dirname(file), n) + '.ts') : require(n), mod, mod.exports);
    return mod.exports;
  }
  return load;
}

test('native applicant import: preview, import, score, send, claim via the normal form, score carried over; permission gated', { skip: !databaseUrl, timeout: 240000 }, async () => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/outclass_recruitment_test', 'Requires disposable local outclass_recruitment_test');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const pausedBefore = process.env.COMMUNICATIONS_EMAIL_ENABLED;
  try {
    assert.equal((await prisma.$queryRaw`SELECT current_database() AS name`)[0].name, 'outclass_recruitment_test');
    // CI pauses outgoing email; Send refuses while it is paused (checked below), so turn it on here.
    // No email leaves: delivery after Send ('next/server' after) is replaced.
    process.env.COMMUNICATIONS_EMAIL_ENABLED = 'true';
    const request = new AsyncLocalStorage();
    const load = loader(prisma, request);
    const actions = load('actions/applicant-import.ts'), applications = load('actions/applications.ts');
    // A synthetic session whose Auth record proves the email by mailbox confirmation, unless skipped.
    const session = (user, skipped = false) => ({ user: { id: user.id, email: user.email }, supabaseUser: { id: user.id, email: user.email,
      confirmation_sent_at: '2026-09-01T00:00:00Z', email_confirmed_at: '2026-09-01T00:05:00Z', app_metadata: skipped ? { email_verification_skipped: true } : {} } });
    const as = (user, fn, skipped) => request.run(session(user, skipped), fn);
    const ok = async promise => { const r = await promise; if (!r.ok) throw Object.assign(Error(r.error), r); return r.data; };
    const tag = randomUUID().slice(0, 8);
    const person = async first => {
      const user = await prisma.user.create({ data: { email: `${first.toLowerCase()}${tag}@virginia.edu`, timezone: 'America/New_York' } });
      await prisma.studentProfile.create({ data: { userId: user.id, firstName: first, lastName: 'Test', computingId: `${first.toLowerCase()}${tag}`, major: 'Economics', gradYear: 2028, phone: '+14345550123' } });
      return user;
    };
    const [owner, importer, reviewer, viewer, ada, bo, cy, eve, fay] = await Promise.all(['Owner', 'Importer', 'Reviewer', 'Viewer', 'Ada', 'Bo', 'Cy', 'Eve', 'Fay'].map(person));
    const club = await prisma.club.create({ data: { name: `Import ${tag}`, slug: randomUUID(), tagline: '', description: '', color: '#fff', category: 'Other', applicationOpen: true, features: { csvExport: true } } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER' } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: importer.id, accessRole: 'ADMIN', permissions: ['applicants.import', 'applicants.identify'] } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: reviewer.id, accessRole: 'MEMBER', permissions: ['applications.review', 'applicants.identify'] } });
    await prisma.clubMember.create({ data: { clubId: club.id, userId: viewer.id, accessRole: 'MEMBER', permissions: ['applicants.identify'] } });
    const round = await prisma.pipelineRound.create({ data: { clubId: club.id, name: 'Application', order: 0 } });
    // Reviewer notes belong to a recruitment cycle; the score carries over only while one is active.
    const cycle = await prisma.recruitmentCycle.create({ data: { clubId: club.id, name: 'Spring 2027' } });
    const why = await prisma.applicationQuestion.create({ data: { clubId: club.id, prompt: 'Why do you want to join?', type: 'ESSAY', required: true, order: 0 } });
    const year = await prisma.applicationQuestion.create({ data: { clubId: club.id, prompt: 'Year', type: 'MULTIPLE_CHOICE', options: ['First', 'Second'], required: false, order: 1 } });
    // Bo already applied in OutClass.
    const boApp = await prisma.application.create({ data: { clubId: club.id, studentId: bo.id, roundId: round.id, status: 'SUBMITTED', submittedAt: new Date() } });

    const csv = ['Timestamp,Email Address,Name,Why do you want to join?,Year,How did you hear?',
      `12/1/2026 14:03:22,${ada.email.toUpperCase()},Ada Test,To build.,second,A friend`,
      `12/1/2026 15:00:00,${bo.email},Bo Test,Because.,First,`,
      `12/1/2026 16:00:00,${cy.email},Cy Test,Why not.,Third,`,
      '12/1/2026 17:00:00,gus@gmail.com,Gus,Hi.,First,'].join('\n');
    const sheet = extra => ({ clubId: club.id, filename: 'responses.csv', csv, ...extra });

    // 1. Permission and the switch.
    await assert.rejects(as(viewer, () => actions.previewApplicantImport(sheet())), /Denied/);
    await assert.rejects(as(reviewer, () => actions.previewApplicantImport(sheet())), /Denied/);

    // 2. Preview: who is imported and why the rest aren't.
    const preview = await ok(as(importer, () => actions.previewApplicantImport(sheet())));
    assert.deepEqual(preview.rows.map(r => r.status), ['READY', 'ALREADY_APPLIED', 'READY', 'INVALID_EMAIL']);
    assert.deepEqual(preview.matched.map(m => m.prompt), ['Why do you want to join?', 'Year']);
    assert.deepEqual(preview.extraHeaders, ['How did you hear?']);
    assert.equal(await prisma.importedApplication.count({ where: { clubId: club.id } }), 0, 'preview writes nothing');

    // 3. Confirm, then a stale or repeated upload imports nothing more.
    await assert.rejects(ok(as(importer, () => actions.confirmApplicantImport(sheet({ planKey: '0'.repeat(64) })))), /changed since the preview/);
    assert.deepEqual(await ok(as(importer, () => actions.confirmApplicantImport(sheet({ planKey: preview.planKey })))), { imported: 2 });
    const again = await ok(as(importer, () => actions.previewApplicantImport(sheet())));
    assert.equal(again.summary.ready, 0);
    const adaImport = await prisma.importedApplication.findFirstOrThrow({ where: { clubId: club.id, email: ada.email } });
    assert.deepEqual(adaImport.answers, [{ questionId: why.id, response: 'To build.' }, { questionId: year.id, response: 'Second' }]);
    assert.deepEqual(adaImport.extraAnswers, [{ label: 'How did you hear?', response: 'A friend' }]);
    const cyImport = await prisma.importedApplication.findFirstOrThrow({ where: { clubId: club.id, email: cy.email } });
    assert.deepEqual(cyImport.extraAnswers, [{ label: 'Year', response: 'Third' }], 'an unknown choice is kept as written, not stored');
    assert.equal(await prisma.application.count({ where: { clubId: club.id } }), 1, 'no application exists before a claim');

    // 4. The waiting list and scoring: reviewers score, others can't; stale revisions are refused.
    const list = await ok(as(reviewer, () => actions.listImportedApplications({ clubId: club.id })));
    assert.equal(list.canReview, true); assert.equal(list.canImport, false);
    assert.ok(list.rows.every(r => r.emailStatus === null && r.lastEmailSentAt === null), 'email status is for importers');
    await assert.rejects(ok(as(viewer, () => actions.listImportedApplications({ clubId: club.id }))), /don't have access/);
    await assert.rejects(as(importer, () => actions.scoreImportedApplication({ clubId: club.id, importId: adaImport.id, revision: adaImport.revision, score: 5, note: '' })), /Denied/);
    await ok(as(reviewer, () => actions.scoreImportedApplication({ clubId: club.id, importId: adaImport.id, revision: adaImport.revision, score: 8, note: 'Clear goals.' })));
    await assert.rejects(ok(as(reviewer, () => actions.scoreImportedApplication({ clubId: club.id, importId: adaImport.id, revision: adaImport.revision, score: 9, note: '' }))), /Someone else changed/);
    await assert.rejects(ok(as(reviewer, () => actions.scoreImportedApplication({ clubId: club.id, importId: adaImport.id, revision: adaImport.revision + 1, score: 9, note: 'word '.repeat(47).trim() }))), /within 46 words/, 'the carried prefix leaves 46 words');
    const own = await prisma.importedApplication.create({ data: { clubId: club.id, roundId: round.id, email: reviewer.email, fileHash: 'b'.repeat(64), importedById: importer.id } });
    await assert.rejects(ok(as(reviewer, () => actions.scoreImportedApplication({ clubId: club.id, importId: own.id, revision: 1, score: 10, note: '' }))), /your own application/);
    await ok(as(owner, () => actions.scoreImportedApplication({ clubId: club.id, importId: own.id, revision: 1, score: 3, note: 'Owner view.' })));
    const ownRow = (await ok(as(reviewer, () => actions.listImportedApplications({ clubId: club.id })))).rows.find(r => r.id === own.id);
    assert.deepEqual([ownRow.own, ownRow.score, ownRow.note, ownRow.scoredBy], [true, null, null, null], 'no one sees the club’s score on their own application');

    // 5. Send: only on press, only by importers, no repeat within the cooldown.
    await assert.rejects(as(reviewer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [adaImport.id] })), /Denied/);
    assert.deepEqual(await ok(as(importer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [adaImport.id, cyImport.id] }))), { queued: 2, skipped: 0, limited: 0 });
    assert.deepEqual(await ok(as(importer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [adaImport.id, randomUUID()] }))), { queued: 0, skipped: 2, limited: 0 }, 'recently sent and unknown ids are skipped');
    process.env.COMMUNICATIONS_EMAIL_ENABLED = 'false';
    await assert.rejects(ok(as(importer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [adaImport.id] }))), /email is paused/);
    process.env.COMMUNICATIONS_EMAIL_ENABLED = 'true';
    assert.equal((await prisma.importedApplication.findUniqueOrThrow({ where: { id: adaImport.id } })).emailStatus, 'QUEUED');

    // 6. Claiming is bound to the account's email, proven by mailbox confirmation.
    await assert.rejects(ok(as(ada, () => actions.getImportedApplication(adaImport.id), true)), /Verify your UVA email/);
    await assert.rejects(ok(as(fay, () => actions.getImportedApplication(adaImport.id))), /isn't available to your account/);
    await assert.rejects(ok(as(fay, () => actions.startImportedApplication(adaImport.id))), /isn't available to your account/);
    const view = await ok(as(ada, () => actions.getImportedApplication(adaImport.id)));
    assert.deepEqual(view.answers.map(a => a.prompt), ['Why do you want to join?', 'Year']);
    assert.deepEqual(view.alsoOnForm, [{ label: 'How did you hear?', response: 'A friend' }]);

    // 7. Start opens a draft in the club's normal form; nothing is claimed until they submit.
    const started = await ok(as(ada, () => actions.startImportedApplication(adaImport.id)));
    const draft = await prisma.application.findFirstOrThrow({ where: { clubId: club.id, studentId: ada.id }, include: { answers: true } });
    assert.equal(draft.status, 'DRAFTING');
    assert.equal(started.href, `/applications?applicationId=${draft.id}`);
    assert.deepEqual(draft.answers.map(a => a.response).sort(), ['Second', 'To build.']);
    assert.equal((await prisma.importedApplication.findUniqueOrThrow({ where: { id: adaImport.id } })).status, 'PENDING');
    await ok(as(ada, () => applications.submitApplication({ clubId: club.id, answers: [{ questionId: why.id, response: 'To build things.' }, { questionId: year.id, response: 'Second' }] })));
    const claimed = await prisma.importedApplication.findUniqueOrThrow({ where: { id: adaImport.id } });
    assert.deepEqual([claimed.status, claimed.claimedUserId, claimed.applicationId, claimed.emailStatus], ['CLAIMED', ada.id, draft.id, 'NONE'], 'claimed; the queued email is cancelled');
    const observation = await prisma.applicantObservation.findFirstOrThrow({ where: { applicationId: draft.id } });
    assert.deepEqual([observation.authorId, observation.kind, observation.body, observation.cycleId], [reviewer.id, 'ADDITIONAL', 'Score before claim: 8/10. Clear goals.', cycle.id]);
    // Pressing "Review and submit" again after submitting just opens their application.
    assert.deepEqual(await ok(as(ada, () => actions.startImportedApplication(adaImport.id))), { href: `/applications?applicationId=${draft.id}` });

    // 7b. With no active cycle the claim still succeeds; the score stays on the import (seen under Claimed).
    await prisma.recruitmentCycle.update({ where: { id: cycle.id }, data: { archivedAt: new Date() } });
    const eveImport = await prisma.importedApplication.create({ data: { clubId: club.id, roundId: round.id, email: eve.email, fileHash: 'd'.repeat(64), importedById: importer.id, answers: [{ questionId: why.id, response: 'Imported.' }] } });
    await ok(as(reviewer, () => actions.scoreImportedApplication({ clubId: club.id, importId: eveImport.id, revision: 1, score: 6, note: '' })));
    await ok(as(eve, () => actions.startImportedApplication(eveImport.id)));
    const eveApp = await ok(as(eve, () => applications.submitApplication({ clubId: club.id, answers: [{ questionId: why.id, response: 'Imported.' }] })));
    const eveAfter = await prisma.importedApplication.findUniqueOrThrow({ where: { id: eveImport.id } });
    assert.deepEqual([eveAfter.status, eveAfter.applicationId, eveAfter.score], ['CLAIMED', eveApp.applicationId, 6]);
    assert.equal(await prisma.applicantObservation.count({ where: { applicationId: eveApp.applicationId } }), 0);
    assert.equal((await prisma.auditLog.findFirstOrThrow({ where: { targetId: eveImport.id, action: 'applicant-import.score-kept-on-import' } })).details.reason, 'no-cycle');

    // 8. Someone who already applied keeps that application.
    const boImport = await prisma.importedApplication.create({ data: { clubId: club.id, roundId: round.id, email: bo.email, fileHash: 'c'.repeat(64), importedById: importer.id, answers: [{ questionId: why.id, response: 'Old form' }] } });
    assert.deepEqual(await ok(as(bo, () => actions.startImportedApplication(boImport.id))), { href: `/applications?applicationId=${boApp.id}`, alreadyApplied: true });
    assert.equal((await prisma.importedApplication.findUniqueOrThrow({ where: { id: boImport.id } })).status, 'ALREADY_APPLIED');
    assert.equal((await prisma.applicationAnswer.count({ where: { applicationId: boApp.id } })), 0, 'their application is untouched');

    // 9. Withdraw: importers only; a withdrawn import can't be claimed or emailed.
    await assert.rejects(as(reviewer, () => actions.withdrawImportedApplication({ clubId: club.id, importId: cyImport.id, revision: 1 })), /Denied/);
    const cyNow = await prisma.importedApplication.findUniqueOrThrow({ where: { id: cyImport.id } });
    await ok(as(importer, () => actions.withdrawImportedApplication({ clubId: club.id, importId: cyImport.id, revision: cyNow.revision })));
    const cyAfter = await prisma.importedApplication.findUniqueOrThrow({ where: { id: cyImport.id } });
    assert.deepEqual([cyAfter.status, cyAfter.emailStatus, cyAfter.closedById], ['WITHDRAWN', 'NONE', importer.id]);
    await assert.rejects(ok(as(cy, () => actions.startImportedApplication(cyImport.id))), /isn't available/);

    // 9b. The leader chooses the columns; long and "choose any" answers read as people wrote them.
    const teams = await prisma.applicationQuestion.create({ data: { clubId: club.id, prompt: 'Teams', type: 'MULTI_SELECT', options: ['Events', 'Design'], required: false, order: 2 } });
    const essay = 'word '.repeat(1200).trim();
    const own2 = ['Contact,Motivation,Interests,Note', `${fay.email},${essay},"Events, Design",x`].join('\n');
    const chosen = extra => ({ clubId: club.id, filename: 'other.csv', csv: own2, ...extra });
    const unnamed = await ok(as(importer, () => actions.previewApplicantImport(chosen())));
    assert.deepEqual([unnamed.needsEmail, unnamed.rows, unnamed.columns.map(c => c.use)], [true, [], ['extra', 'extra', 'extra', 'extra']]);
    await assert.rejects(ok(as(importer, () => actions.confirmApplicantImport(chosen({ planKey: unnamed.planKey })))), /needs an Email column/);
    const columns = ['email', `question:${why.id}`, `question:${teams.id}`, 'ignored'];
    const mapped = await ok(as(importer, () => actions.previewApplicantImport(chosen({ columns }))));
    assert.deepEqual([mapped.needsEmail, mapped.rows.map(r => r.status), mapped.columns[0].sample], [false, ['READY'], fay.email]);
    // The preview's key covers how columns are used: the same people with other columns is a new preview.
    await assert.rejects(ok(as(importer, () => actions.confirmApplicantImport(chosen({ columns: ['email', 'extra', 'extra', 'ignored'], planKey: mapped.planKey })))), /changed since the preview/);
    await assert.rejects(ok(as(importer, () => actions.previewApplicantImport(chosen({ columns: ['email', `question:${randomUUID()}`, 'extra', 'extra'] })))), /questions changed/);
    assert.deepEqual(await ok(as(importer, () => actions.confirmApplicantImport(chosen({ columns, planKey: mapped.planKey })))), { imported: 1 });
    const fayImport = await prisma.importedApplication.findFirstOrThrow({ where: { clubId: club.id, email: fay.email } });
    assert.deepEqual(fayImport.answers, [{ questionId: why.id, response: essay }, { questionId: teams.id, response: '["Events","Design"]' }]);
    const shown = [{ prompt: 'Why do you want to join?', response: essay }, { prompt: 'Teams', response: 'Events, Design' }];
    assert.deepEqual((await ok(as(reviewer, () => actions.listImportedApplications({ clubId: club.id })))).rows.find(r => r.id === fayImport.id).answers, shown);
    assert.deepEqual((await ok(as(fay, () => actions.getImportedApplication(fayImport.id)))).answers, shown);

    // 9c. While applications are closed, Send needs the leader to have said so; nothing is queued otherwise.
    const passed = new Date(Date.now() - 60_000);
    await prisma.club.update({ where: { id: club.id }, data: { applicationDeadline: passed } });
    assert.deepEqual((await ok(as(importer, () => actions.listImportedApplications({ clubId: club.id })))).applications, { applicationOpen: true, applicationDeadline: passed.toISOString() });
    assert.equal((await ok(as(importer, () => actions.previewApplicantImport(sheet())))).applications.applicationDeadline, passed.toISOString());
    await assert.rejects(ok(as(importer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [fayImport.id] }))), /applications are closed.*Nothing was sent/);
    assert.equal((await prisma.importedApplication.findUniqueOrThrow({ where: { id: fayImport.id } })).emailStatus, 'NONE');
    assert.deepEqual(await ok(as(importer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [fayImport.id], sendWhileClosed: true }))), { queued: 1, skipped: 0, limited: 0 });
    // Delivery passes the club's window and the student's saved zone, or the deadline's own zone before they have an account.
    const sent = [], deliver = loader(prisma, request, { '@/utils/email': { invitationEmailConfig: () => ({}), sendApplicationClaimEmail: async message => { sent.push(message); } } })('utils/application-claim-delivery.ts');
    await prisma.user.update({ where: { id: fay.id }, data: { timezone: 'America/Denver' } });
    await prisma.club.update({ where: { id: club.id }, data: { applicationDeadlineTimezone: 'America/Chicago' } });
    const newcomer = await prisma.importedApplication.create({ data: { clubId: club.id, roundId: round.id, email: `new${tag}@virginia.edu`, fileHash: 'e'.repeat(64), importedById: importer.id } });
    await ok(as(importer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [newcomer.id], sendWhileClosed: true })));
    await deliver.processApplicationClaimEmails(10, club.id);
    const mail = importId => { const m = sent.find(x => x.importId === importId); return [m.recipient, m.applicationOpen, m.applicationDeadline.toISOString(), m.timeZone]; };
    assert.deepEqual(mail(fayImport.id), [fay.email, true, passed.toISOString(), 'America/Denver']);
    assert.deepEqual(mail(newcomer.id), [newcomer.email, true, passed.toISOString(), 'America/Chicago']);
    assert.equal((await prisma.importedApplication.findUniqueOrThrow({ where: { id: newcomer.id } })).emailStatus, 'SENT');
    // Imported applicants follow the club's deadline like everyone else.
    await ok(as(fay, () => actions.startImportedApplication(fayImport.id)));
    await assert.rejects(ok(as(fay, () => applications.submitApplication({ clubId: club.id, answers: [{ questionId: why.id, response: 'On time?' }] }))), /closed|no longer|not accepting/i);

    // 9d. Someone the club rejected this cycle can't apply again until the next one, so they are neither imported nor
    // emailed, even if they were imported before the decision. A rejection from an earlier cycle doesn't matter.
    const [gil, hal, ivy] = await Promise.all(['Gil', 'Hal', 'Ivy'].map(person));
    const rejected = (student, recruitmentCycleId) => prisma.application.create({ data: { clubId: club.id, studentId: student.id, roundId: round.id, recruitmentCycleId, status: 'REJECTED', submittedAt: new Date(Date.now() - 86_400_000) } });
    await rejected(hal, cycle.id);
    const between = { clubId: club.id, filename: 'again.csv', csv: ['Timestamp,Email,Why do you want to join?', `12/1/2026 9:00:00,${ivy.email},Newest`, `11/1/2026 9:00:00,${ivy.email},Older`, `12/1/2026 9:00:00,${gil.email},Again`, `12/1/2026 9:00:00,${hal.email.toUpperCase()},Again`].join('\n') };
    const statusesNow = async () => (await ok(as(importer, () => actions.previewApplicantImport(between)))).rows.map(r => r.status);
    assert.deepEqual(await statusesNow(), ['READY', 'DUPLICATE', 'READY', 'ALREADY_REJECTED'], 'no open cycle: nobody rejected can apply');
    const next = await prisma.recruitmentCycle.create({ data: { clubId: club.id, name: 'Fall 2027' } });
    assert.deepEqual(await statusesNow(), ['READY', 'DUPLICATE', 'READY', 'READY']);
    const before = await ok(as(importer, () => actions.previewApplicantImport(between)));
    await rejected(gil, next.id);
    await assert.rejects(ok(as(importer, () => actions.confirmApplicantImport({ ...between, planKey: before.planKey }))), /changed since the preview/, 'a rejection after the preview');
    const now = await ok(as(importer, () => actions.previewApplicantImport(between)));
    assert.deepEqual(now.rows.map(r => r.status), ['READY', 'DUPLICATE', 'ALREADY_REJECTED', 'READY']);
    assert.deepEqual(await ok(as(importer, () => actions.confirmApplicantImport({ ...between, planKey: now.planKey }))), { imported: 2 });
    const ivyImport = await prisma.importedApplication.findFirstOrThrow({ where: { clubId: club.id, email: ivy.email } });
    assert.deepEqual([ivyImport.answers, ivyImport.submittedAt.toISOString()], [[{ questionId: why.id, response: 'Newest' }], '2026-12-01T09:00:00.000Z']);
    const early = await prisma.importedApplication.create({ data: { clubId: club.id, roundId: round.id, email: gil.email, fileHash: 'f'.repeat(64), importedById: importer.id } });
    const waiting = (await ok(as(importer, () => actions.listImportedApplications({ clubId: club.id })))).rows;
    assert.deepEqual([early.id, ivyImport.id].map(id => waiting.find(r => r.id === id).rejected), [true, false]);
    assert.deepEqual(await ok(as(importer, () => actions.sendClaimEmails({ clubId: club.id, importIds: [early.id, ivyImport.id], sendWhileClosed: true }))), { queued: 1, skipped: 1, limited: 0 });
    assert.equal((await prisma.importedApplication.findUniqueOrThrow({ where: { id: early.id } })).emailStatus, 'NONE');
    assert.equal((await ok(as(reviewer, () => actions.listImportedApplications({ clubId: club.id })))).rows.find(r => r.id === early.id).rejected, false, 'only people who send the emails are told');
    // Rejected between Send and delivery: not emailed.
    await rejected(ivy, next.id);
    assert.deepEqual(await deliver.processApplicationClaimEmails(10, club.id), { sent: 0, failed: 0, cancelled: 1 });
    assert.ok(!sent.some(m => m.recipient === ivy.email));
    assert.equal((await prisma.importedApplication.findUniqueOrThrow({ where: { id: ivyImport.id } })).emailStatus, 'NONE');
    // The bulk check and the one a student meets agree.
    const { reapplicationUnavailable, emailsBarredFromReapplying } = load('lib/recruitment-cycle.ts');
    const barred = await emailsBarredFromReapplying(prisma, club.id, [gil, hal, ivy].map(s => s.email));
    for (const s of [gil, hal, ivy]) assert.equal(!!(await reapplicationUnavailable(prisma, s.id, club.id)), barred.has(s.email), s.email);
    assert.deepEqual([...barred].sort(), [gil.email, ivy.email].sort());

    // 10. The switch off stops imports and sends, not reading the list.
    await prisma.club.update({ where: { id: club.id }, data: { features: { csvExport: false } } });
    await assert.rejects(ok(as(importer, () => actions.previewApplicantImport(sheet()))), /aren't turned on/);
    assert.ok((await ok(as(reviewer, () => actions.listImportedApplications({ clubId: club.id })))).rows.length >= 1);
    assert.ok(await prisma.auditLog.count({ where: { clubId: club.id, action: 'club.applicant-import.confirm' } }) === 3);
  } finally {
    if (pausedBefore === undefined) delete process.env.COMMUNICATIONS_EMAIL_ENABLED; else process.env.COMMUNICATIONS_EMAIL_ENABLED = pausedBefore;
    await prisma.$disconnect();
  }
});
