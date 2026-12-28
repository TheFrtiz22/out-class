const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const { unwrapActions, refused } = require('./helpers/action-result.cjs')
// Removing one mistaken attendance record (actions/meeting-attendance.ts). The real-database version,
// with roles, races and other clubs, is in tests/meeting-check-in-race-native.test.cjs.
function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(
    name => name in mocks ? mocks[name] : name.startsWith('@/') ? load(`${name.slice(2)}.ts`, mocks) : require(name), mod, mod.exports)
  return mod.exports
}
const { canRemoveAttendance, clubPermissions } = load('lib/permissions.ts')
const ids = { clubId: '00000000-0000-4000-8000-000000000001', meetingId: '00000000-0000-4000-8000-000000000002', attendanceId: '00000000-0000-4000-8000-000000000003' }

test('who may remove: attendance access plus running meetings or uploading sign-in sheets', () => {
  assert.equal(canRemoveAttendance({ isOwner: true, permissions: [] }), true)
  assert.equal(canRemoveAttendance({ permissions: ['meetings.attendance', 'meetings.manage'] }), true)
  assert.equal(canRemoveAttendance({ permissions: ['meetings.attendance', 'attendance.import'] }), true)
  for (const permission of clubPermissions) assert.equal(canRemoveAttendance({ permissions: [permission] }), false, permission)
  assert.equal(canRemoveAttendance({ isOwner: true, status: 'LEFT' }), false)
  assert.equal(canRemoveAttendance({ isOwner: true, alumniSince: new Date() }), false)
  assert.equal(canRemoveAttendance({ isOwner: true, handOverOnly: true }), false)
  assert.equal(canRemoveAttendance(null), false)
})

function setup(permissions, record = { studentId: 'jack', checkedInAt: new Date('2026-12-28T01:00:00Z') }) {
  const audits = [], deletes = []
  const tx = { $queryRaw: async () => [], auditLog: { create: async ({ data }) => audits.push(data) },
    eventAttendance: { findFirst: async () => record, deleteMany: async ({ where }) => { deletes.push(where); const count = record ? 1 : 0; record = null; return { count } } } }
  const api = unwrapActions(load('actions/meeting-attendance.ts', {
    '@/utils/prisma': { prisma: { $transaction: fn => fn(tx) } }, 'next/cache': { revalidatePath() {} },
    '@/utils/auth': { requireClubPermission: async (clubId, needed) => { assert.deepEqual(needed, ['meetings.attendance']); return { user: { id: 'leader' } } } },
    '@/utils/support-audit': { auditSupportAction: async () => {} },
    '@/lib/club-transaction-authorization': { authorizeClubTransaction: async () => ({ permissions }) },
  }))
  return { api, audits, deletes }
}

test('removes exactly the chosen record at this club’s meeting, and logs who, whom and the original time', async () => {
  const h = setup(['meetings.attendance', 'attendance.import'])
  assert.deepEqual(await h.api.removeMeetingAttendance(ids), { removed: true })
  assert.deepEqual(h.deletes, [{ id: ids.attendanceId, eventId: ids.meetingId, event: { clubId: ids.clubId } }])
  assert.deepEqual(h.audits, [{ actorId: 'leader', clubId: ids.clubId, targetId: ids.meetingId, action: 'meeting.attendance.remove',
    details: { attendanceId: ids.attendanceId, studentId: 'jack', checkedInAt: '2026-12-28T01:00:00.000Z' } }])
  // A second press finds nothing to remove and logs nothing.
  assert.equal((await refused(h.api.removeMeetingAttendance(ids), /no longer on the list/)).code, 'NOT_FOUND')
  assert.equal(h.audits.length, 1)
})

test('seeing attendance is not enough, and a malformed or widened request is refused', async () => {
  const h = setup(['meetings.attendance'])
  assert.equal((await refused(h.api.removeMeetingAttendance(ids), /can see attendance but not change it/)).code, 'FORBIDDEN')
  const ok = setup(['meetings.attendance', 'meetings.manage'])
  for (const bad of [{ ...ids, attendanceId: undefined }, { ...ids, attendanceId: { not: '' } }, { ...ids, extra: 1 }, null])
    await assert.rejects(ok.api.removeMeetingAttendance(bad))
  assert.deepEqual([h.deletes.length, ok.deletes.length], [0, 0])
})

test('the page asks first and offers Remove only to those who may; a sheet still only adds', () => {
  const page = fs.readFileSync('components/meeting-workspace.tsx', 'utf8')
  assert.match(page, /canRemove = canRemoveAttendance\(member\)/)
  assert.match(page, /\{canRemove && <Button[^>]*onClick=\{\(\) => void remove\(row\)\}/)
  assert.match(page, /if \(removingId \|\| !\(await confirm\(/)
  assert.doesNotMatch(fs.readFileSync('actions/attendance-sheet.ts', 'utf8'), /deleteMany|\.delete\(|meeting-attendance/)
})
