const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { harness } = require('./helpers/interview-harness.cjs')
// Who sees the interview schedule sheet (lib/interview-schedule-access.ts), and that the screens and the
// server read one permission list (PR #775 added the server side; the screens asked for "interviews.manage" too).
const h = harness()
const { interviewScheduleSheetAccess } = h.load('lib/interview-schedule-access.ts')
const { INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS, hasPermission } = h.load('lib/permissions.ts')
const { clubExportPermissions } = h.load('lib/club-exports-access.ts')
const { managerNavigation } = h.load('lib/product-navigation.ts')
const { recruitmentTools, clubWorkspaceSections } = h.load('lib/club-workspace.ts')

const member = (permissions, over = {}) => ({ status: 'ACTIVE', isOwner: false, permissions, interviewOffices: [], club: { features: { csvExport: true } }, ...over })
const access = m => { const { upload, download, open } = interviewScheduleSheetAccess(m); return { upload, download, open } }
const none = { upload: false, download: false, open: false }

test('the sheet needs "Upload and approve interview schedules" with identified applicants; "Manage interview slots" plays no part', () => {
  assert.deepEqual([...INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS], ['interviews.import', 'applicants.identify'])
  // Upload, review, approve and discard: the permission and names. No interview management, no export.
  assert.deepEqual(access(member(['interviews.import', 'applicants.identify'])), { upload: true, download: false, open: true })
  // The download is an export: it also needs "Export club data to CSV".
  assert.deepEqual(access(member(['interviews.import', 'applicants.identify', 'data.export'])), { upload: true, download: true, open: true })
  // Adding interview management changes nothing here.
  assert.deepEqual(access(member(['interviews.import', 'applicants.identify', 'interviews.manage'])), { upload: true, download: false, open: true })
  // The server refuses each of these, so the screens offer nothing.
  assert.deepEqual(access(member(['interviews.import'])), none, 'the permission without identified applicants')
  assert.deepEqual(access(member(['interviews.import', 'data.export'])), none)
  assert.deepEqual(access(member(['interviews.manage', 'applicants.identify', 'data.export'])), none, 'interview management without the permission')
  assert.deepEqual(access(member(['applicants.identify', 'data.export'])), none)
  assert.deepEqual(access(member([], { isOwner: true })), { upload: true, download: true, open: true }, 'owners hold every permission')
})

test('the sheet stays closed when the club switch is off, in demo data, and for people who are no longer current members', () => {
  const caps = ['interviews.import', 'applicants.identify', 'data.export']
  assert.deepEqual(access(member(caps, { club: { features: { csvExport: false } } })), none)
  assert.deepEqual(access(member(caps, { club: { features: null } })), none)
  assert.deepEqual(access(member(caps, { club: undefined })), none, 'demo memberships carry no switches')
  assert.deepEqual(access(member(caps, { status: 'REMOVED' })), none)
  assert.deepEqual(access(member(caps, { alumniSince: '2026-05-20T00:00:00.000Z' })), none)
  assert.deepEqual(access(member([], { isOwner: true, handOverOnly: true })), none, 'a graduate kept as owner')
  assert.deepEqual(access(null), none)
  assert.deepEqual(access(undefined), none)
})

test('screens and server share one rule: the action and the export read the same list the screens do', () => {
  // The upload, review, approve and discard actions authorize with the shared list, never their own copy.
  const action = fs.readFileSync('actions/interview-schedule.ts', 'utf8')
  assert.match(action, /const caps = INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS;/)
  assert.equal((action.match(/"interviews\.(import|manage)"/g) ?? []).length, 1, 'only the doc comment names the permission')
  assert.equal(action.match(/requireClubPermission\(data\.clubId, \[\.\.\.caps\]\)|requireClubPermission\(clubId, \[\.\.\.caps\]\)/g).length, 5, 'all five commands')
  // The download's permissions are that list plus export.
  assert.deepEqual(clubExportPermissions['interview-schedule'], ['data.export', ...INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS])
  // For every combination of the permissions involved, the screens agree with the lists the server enforces.
  const all = ['interviews.import', 'applicants.identify', 'data.export', 'interviews.manage']
  for (let mask = 0; mask < 1 << all.length; mask++) {
    const m = member(all.filter((_, i) => mask & 1 << i))
    const got = interviewScheduleSheetAccess(m)
    assert.equal(got.upload, INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS.every(p => hasPermission(m, p)), m.permissions.join())
    assert.equal(got.download, clubExportPermissions['interview-schedule'].every(p => hasPermission(m, p)), m.permissions.join())
  }
  // No screen keeps a second copy of the rule.
  for (const file of ['components/interviews/room-manager.tsx', 'components/interviews/schedule-sheet-tools.tsx', 'components/interview-management-tabs.tsx'])
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /interviews\.import/, file)
})

test('a member with only this permission reaches Interviews; without identified applicants there is nothing to reach', () => {
  const clubId = '00000000-0000-4000-8000-000000000001'
  const sheetOnly = member(['interviews.import', 'applicants.identify'])
  const items = managerNavigation(sheetOnly, clubId, 'recruiting')
  assert.ok(items.some(i => i.id === 'interviews' && !i.hidden), 'Interviews is in the rail')
  assert.ok(recruitmentTools(sheetOnly).some(t => t.id === 'kits'), 'and the workspace opens it')
  assert.ok(clubWorkspaceSections(sheetOnly).includes('recruitment'))
  // Nothing of interview management comes with it.
  for (const id of ['resumes', 'reviews', 'decisions']) assert.equal(items.some(i => i.id === id), false, id)
  assert.equal(recruitmentTools(sheetOnly).some(t => t.id === 'rounds'), false)
  const importOnly = member(['interviews.import'])
  assert.equal(managerNavigation(importOnly, clubId, 'recruiting').some(i => i.id === 'interviews'), false)
  assert.equal(recruitmentTools(importOnly).some(t => t.id === 'kits'), false)
  // With the club switch off the server refuses the sheet, so the permission alone opens nothing.
  const off = member(['interviews.import', 'applicants.identify'], { club: { features: {} } })
  assert.equal(managerNavigation(off, clubId, 'recruiting').some(i => i.id === 'interviews'), false)
})
