const { test } = require('node:test'), assert = require('node:assert/strict'), { harness } = require('./helpers/demo-harness.cjs')
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

test('approving interviewers tells the leaders who asked, once, and never the approving owner', async () => {
  const created = [], h = harness()
  const { notifyPanelApprovalAskers } = h.load('utils/panel-approval-notice.ts')
  const { panelApprovedPrefix } = h.load('lib/notification-actions.ts')
  let auditWhere, memberWhere
  const members = [
    { userId: id(20), isOwner: false, permissions: ['interviews.manage'], status: 'ACTIVE', alumniSince: null },
    // Lost interview access since asking: not told.
    { userId: id(21), isOwner: false, permissions: ['applications.review'], status: 'ACTIVE', alumniSince: null },
  ]
  const round = { name: 'Interviews', bookingPublishedAt: null }
  const tx = {
    auditLog: { findMany: async ({ where }) => { auditWhere = where; return [{ actorId: id(20) }, { actorId: id(20) }, { actorId: id(21) }, { actorId: id(10) }] } },
    clubMember: { findMany: async ({ where }) => { memberWhere = where; return members.filter(m => where.userId.in.includes(m.userId)) } },
    pipelineRound: { findFirst: async () => round },
    user: { findUnique: async () => ({ studentProfile: { firstName: 'Paige', lastName: 'President' } }) },
    userNotification: { createMany: async args => { created.push(args); return { count: args.data.length } } },
  }
  const since = new Date('2026-12-20T10:00:00Z')
  assert.equal(await notifyPanelApprovalAskers(tx, { clubId: id(1), roundId: id(3), proposalCreatedAt: since, approverId: id(10), publicationId: id(9) }), 1)
  // Only this draft's asks for this round, in this club.
  assert.deepEqual(auditWhere, { clubId: id(1), targetId: id(3), action: 'interview.panels.approval_requested', createdAt: { gte: since } })
  // The approver is never among the people told; each asker is looked up once.
  assert.deepEqual(memberWhere.userId, { in: [id(20), id(21)] })
  assert.deepEqual([memberWhere.status, memberWhere.alumniSince, memberWhere.user], ['ACTIVE', null, { disabledAt: null }])
  assert.equal(created[0].skipDuplicates, true)
  assert.deepEqual(created[0].data, [{ userId: id(20), clubId: id(1), type: 'INTERVIEW', eventKey: `${panelApprovedPrefix}${id(9)}:${id(20)}`, title: 'Interviewers approved',
    body: 'Paige President approved the interviewers for Interviews. You can publish the schedule now.',
    href: `/club/${id(1)}/workspace?section=recruitment&tool=interviews&interviewTab=schedule&roundId=${id(3)}&schedule=publish` }])
  // A schedule that is already published doesn't ask them to publish again.
  round.bookingPublishedAt = new Date()
  await notifyPanelApprovalAskers(tx, { clubId: id(1), roundId: id(3), proposalCreatedAt: since, approverId: id(10), publicationId: id(11) })
  assert.equal(created[1].data[0].body, 'Paige President approved the interviewers for Interviews.')
  // The owner approving their own draft, with nobody else asking: nobody to tell.
  tx.auditLog.findMany = async () => [{ actorId: id(10) }]
  assert.equal(await notifyPanelApprovalAskers(tx, { clubId: id(1), roundId: id(3), proposalCreatedAt: since, approverId: id(10), publicationId: id(12) }), 0)
  assert.equal(created.length, 2)
})

test('publishing a panel schedule tells the askers inside the same transaction, before the draft is removed', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../actions/panel-publication.ts'), 'utf8')
  assert.match(src, /await notifyPanelApprovalAskers\(tx,\{clubId:input\.clubId,roundId:input\.roundId,proposalCreatedAt:row\.createdAt,approverId:actorId,publicationId:version\.id\}\)\n  await tx\.interviewPanelProposal\.delete/)
})

test('interview setup notices name what their button does', () => {
  const { notificationAction, panelApprovalRequestPrefix, panelApprovedPrefix, availabilityRequestNoticePrefix } = harness().load('lib/notification-actions.ts')
  const n = (eventKey, href = '/club/x/workspace', type = 'INTERVIEW') => notificationAction({ type, href, eventKey })
  assert.equal(n(`${panelApprovalRequestPrefix}r:p:1`), 'Approve interviewers')
  assert.equal(n(`${availabilityRequestNoticePrefix}p:1`, '/settings/availability?clubId=x&roundId=y'), 'Share availability')
  assert.equal(n(`${panelApprovedPrefix}v:u`), 'Publish schedule')
  // Everything else keeps its label.
  assert.equal(n('interview-assignment:x'), 'Open interview room')
  assert.equal(n('panel-schedule:v:m', '/settings/interviews?clubId=x'), 'View my schedule')
  assert.equal(n('booking:x', '/interviews/book?clubId=x'), 'Book interview')
  assert.equal(n('booking:x:confirmed:y', '/interviews/book?clubId=x'), 'View interview')
  assert.equal(n('other', '/applications', 'APPLICATION'), 'View application')
  assert.equal(n(null, '/applications/a/decision', 'DECISION'), 'View Decision')
  assert.equal(n(null, '/tasks', 'TASK'), 'View task')
  assert.equal(n(null, '/x', 'ANNOUNCEMENT'), undefined)
  // The prefixes match the keys the actions write.
  assert.equal(panelApprovalRequestPrefix, 'interview-panel-approval:')
  assert.equal(availabilityRequestNoticePrefix, harness().load('utils/availability-request-notifications.ts').availabilityRequestPrefix)
})

test('a fresh Assign clears the recheck notice unless availability changed while it ran', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../components/interviews/panel-preview-workspace.tsx'), 'utf8')
  assert.match(src, /const generation = availabilityGeneration\.current\n\s+const generated = await generatePanelProposal/)
  assert.match(src, /if \(generated\.proposal && !generated\.proposal\.stale && generation === availabilityGeneration\.current\) \{ setRecheckRequired\(false\); setRecheckError\(""\) \}/)
})

test('setup points to the question editor when a round has no interview questions, and the workspace counts them', () => {
  const fs = require('node:fs'), path = require('node:path')
  const manager = fs.readFileSync(path.join(__dirname, '../components/interviews/room-manager.tsx'), 'utf8')
  assert.match(manager, /tab === "publish" && data\.rounds\.find\(r => r\.id === round\)\?\.questions === 0 && <p[^>]*>Optional: this round has no interview questions yet[^{]*\{data\.canEditQuestions \? <Link href=\{interviewSetupHref\(clubId, round\)\}[^>]*>Add questions<\/Link> : "A President, Vice-president or Board member can add them under Questions\."\}/)
  const live = fs.readFileSync(path.join(__dirname, '../actions/interview-rooms.ts'), 'utf8')
  assert.match(live, /interviewKit: true, bookingPublishedAt: true/)
  assert.match(live, /questions:Array\.isArray\(interviewKit\)\?interviewKit\.length:0/)
  assert.match(live, /canEditQuestions: interviewCapabilities\(membership\)\.editKit/)
  assert.match(fs.readFileSync(path.join(__dirname, '../lib/demo/interview-rooms.ts'), 'utf8'), /questions: r\.interviewKit\?\.length \?\? 0/)
  assert.equal(harness().load('lib/interview-setup.ts').interviewSetupHref('c', 'r'), '/club/c/workspace?section=recruitment&tool=interviews&interviewTab=kits&roundId=r')
})
