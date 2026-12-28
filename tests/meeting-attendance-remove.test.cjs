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
  assert.match(page, /\{canRemove && row\.email && <Button[^>]*onClick=\{\(\) => void remove\(row\)\}/)
  assert.match(page, /if \(removingId \|\| !\(await confirm\(/)
  assert.doesNotMatch(fs.readFileSync('actions/attendance-sheet.ts', 'utf8'), /deleteMany|\.delete\(|meeting-attendance/)
})

// The attendance list with React's hooks replaced, as tests/meeting-attendance-poll.test.cjs does.
const nodes = n => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...nodes(n.props?.children)]
const text = n => typeof n === 'number' ? String(n) : typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props ? text(n.props.children) : ''
const flush = () => new Promise(resolve => setImmediate(resolve))
async function list({ answer = async () => true, remove = async () => ({ removed: true }), allowed = true } = {}) {
  const slots = [], effects = [], asked = [], removed = []
  let index = 0, focused = 0, rows = [{ id: 'a', name: 'Jack Lee', email: 'jack@virginia.edu', checkedInAt: '2026-12-28T01:00:00Z' }, { id: 'b', name: 'Mia Chen', email: 'mia@virginia.edu', checkedInAt: '2026-12-28T01:00:00Z' }, { id: 'c', name: 'Unnamed', email: null, checkedInAt: '2026-12-28T01:00:00Z' }]
  const same = (a, b) => a && a.every((v, j) => v === b[j])
  const react = {
    useState(v) { const i = index++; if (!(i in slots)) slots[i] = v; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }] },
    useRef(v) { const i = index++; return slots[i] ??= { current: v } },
    useMemo: fn => fn(), useCallback: fn => fn,
    useEffect(fn, deps) { const i = index++; if (!same(slots[i], deps)) { slots[i] = deps; effects.push(fn) } },
  }
  const mocks = {
    react, 'react/jsx-runtime': require('react/jsx-runtime'), 'next/dynamic': { default: () => () => null },
    '@/components/ui/confirm-dialog': { useConfirmOnce: () => options => { asked.push(options); return answer() } },
    '@/lib/workspace-api': { meetingAttendance: async () => rows, removeMeetingAttendance: async input => { removed.push(input); return remove() } },
    '@/lib/permissions': { ATTENDANCE_SHEET_IMPORT_PERMISSIONS: ['x'], hasPermission: () => false, canRemoveAttendance: () => allowed },
    '@/contexts/demo-context': { useDemoMode: () => ({ isDemoEnabled: false }) }, '@/contexts/auth-context': { useAuth: () => ({ user: null }) },
    '@/contexts/time-zone': { useTimeZone: () => 'America/New_York' }, '@/lib/club-features': { clubFeatureOn: () => false },
    '@/lib/time-format': { formatDateTime: value => value, formatDate: value => value, formatTime: value => value },
    '@/lib/user-message': { userMessage: (e, fallback) => e.message || fallback },
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync('components/meeting-workspace.tsx', 'utf8') + '\nexports.MeetingAttendance = MeetingAttendance;', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText)(
    name => mocks[name] || new Proxy({}, { get: (_, key) => String(key) }), mod, mod.exports)
  const meeting = { id: 'meeting', clubId: 'club', title: 'Kickoff', date: '2026-12-28T00:00:00Z' }
  const render = () => { index = 0; const tree = mod.exports.MeetingAttendance({ meeting, member: {} }); const ul = nodes(tree).find(n => n.type === 'ul'); if (ul?.props.ref) ul.props.ref.current = { focus: () => { focused++ } }; while (effects.length) effects.shift()(); return tree }
  const h = {
    asked, removed, render, focused: () => focused,
    names: () => nodes(render()).filter(n => n.type === 'li').map(n => text(nodes(n).find(m => m.type === 'p'))),
    buttons: () => nodes(render()).filter(n => n.type === 'Button' && /^Remov/.test(text(n))),
    refresh: () => nodes(render()).find(n => n.type === 'Button' && text(n) === 'Refresh'),
    said: role => nodes(render()).filter(n => n.props?.role === role).map(text),
  }
  render(); await flush()
  return h
}

test('Remove asks with the person’s name and email; declining changes nothing', async () => {
  const h = await list({ answer: async () => false })
  assert.deepEqual(h.buttons().map(text), ['Remove Jack Lee', 'Remove Mia Chen'], 'no button on a row that doesn’t say who it is')
  h.buttons()[0].props.onClick(); await flush()
  assert.equal(h.asked[0].title, 'Remove Jack Lee from attendance?')
  assert.match(h.asked[0].description, /^jack@virginia\.edu will no longer count as present at Kickoff\./)
  assert.deepEqual([h.removed.length, h.names().length, h.focused()], [0, 3, 0])
  assert.equal((await list({ allowed: false })).buttons().length, 0)
})

test('a confirmed removal takes that row off, says so, and clears the note on Refresh', async () => {
  let finish; const h = await list({ remove: () => new Promise(resolve => { finish = resolve }) })
  h.buttons()[0].props.onClick(); await flush()
  assert.ok(h.buttons().every(b => b.props.disabled) && h.refresh().props.disabled, 'nothing else can be pressed meanwhile')
  h.buttons()[1].props.onClick(); await flush()
  assert.deepEqual(h.removed, [{ clubId: 'club', meetingId: 'meeting', attendanceId: 'a' }], 'one removal at a time')
  finish({ removed: true }); await flush()
  assert.deepEqual(h.names(), ['Mia Chen', 'Unnamed'])
  assert.deepEqual(h.said('status'), ['Jack Lee was removed from attendance.']); assert.equal(h.focused(), 1)
  h.refresh().props.onClick(); h.render(); await flush()
  assert.deepEqual(h.said('status'), [])
})

test('a refused removal keeps the row and says why on that row', async () => {
  const h = await list({ remove: async () => { throw Error('This person is no longer on the list. Refresh to see the latest attendance.') } })
  h.buttons()[1].props.onClick(); await flush()
  assert.equal(h.names().length, 3)
  const row = nodes(h.render()).filter(n => n.type === 'li').find(n => /no longer on the list/.test(text(n)))
  assert.match(text(row), /^Mia Chen/); assert.deepEqual(h.said('status'), [])
  assert.ok(h.buttons().every(b => !b.props.disabled))
})
