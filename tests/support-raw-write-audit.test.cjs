// Raw SQL writes pass the ORM's support (view-as) audit by (utils/prisma.ts audits model writes only),
// so each raw write an impersonated leader can reach is preceded by a support audit. Behavioural:
// the audit is mocked and its order against the raw statement is recorded.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), ts = require('typescript')

test('voting candidate reorder: audited in the same transaction before the raw UPDATE; an audit failure stops the write', async () => {
  const { harness, load, apps, uuid } = require('./helpers/voting-room-harness.cjs')
  const { clubId, cycleId, roundId, sessionId, leaderId, voterId } = require('./helpers/voting-room-harness.cjs')
  const meeting = { version: 1, name: 'Synthetic scheduled vote', timing: 'LATER', localTime: '', timeZone: 'America/New_York', occurrence: 'EARLIER', plannedAt: null, duration: 30, location: 'QA meeting', instructions: 'Synthetic only', status: 'SCHEDULED', announcedUserIds: [] }
  const localTime = new Intl.DateTimeFormat('sv-SE', { timeZone: meeting.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(Date.now() + 2 * 86400000)).replace(' ', 'T')
  const body = { clubId, cycleId, roundId, sessionId, leaderMemberIds: [leaderId], participantIds: [voterId], applicationIds: apps.slice(0, 2), targetSize: null, presentationOptions: { fields: ['name', 'gpa'], highlights: {}, meeting: { ...meeting, localTime } } }
  for (const failAudit of [false, true]) {
    const h = harness(); await h.api.createLiveVotingRoom(body)
    const order = [], raw = h.tx.$executeRaw
    h.tx.$executeRaw = async (...args) => { if (args[0]?.sql?.includes('UPDATE "VotingCandidate"')) order.push('raw-update'); return raw(...args) }
    const api = load('actions/voting-session-setup.ts', { ...h.mocks, '@/utils/support-audit': { auditSupportAction: async (action, target, db) => {
      order.push(`audit:${action}:${target}:${db === h.tx ? 'tx' : 'other'}`)
      if (failAudit) throw new Error('Impersonation expired or unavailable. Exit impersonation to continue.')
    } } })
    const result = await api.updateVotingSessionSetup({ ...body, applicationIds: [apps[1], apps[0]], requestId: uuid(1300), revision: 0 }).catch(error => ({ ok: false, error }))
    const audit = `audit:platform.impersonation.voting-candidate-reorder:${sessionId}:tx`
    if (failAudit) { assert.equal(result.ok, false); assert.deepEqual(order, [audit], 'fails closed: no raw UPDATE after a failed audit') }
    else { assert.notEqual(result.ok, false, JSON.stringify(result)); assert.deepEqual(order, [audit, 'raw-update']) }
  }
})

function load(file, mocks) {
  const m = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(n => n in mocks ? mocks[n] : n.startsWith('@/lib/') ? load(n.slice(2) + '.ts', mocks) : require(n), m, m.exports)
  return m.exports
}
test('event flyer cleanup record: audited first; an audit failure is logged and the cleanup record is still written', async t => {
  const clubId = '00000000-0000-4000-8000-000000000001', eventId = '00000000-0000-4000-8000-000000000002'
  for (const failAudit of [false, true]) {
    const order = [], logged = []
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')))
    const tx = {
      $queryRaw: async () => [],
      meeting: { findFirst: async () => ({ id: eventId, clubId, revision: 0, publication: { status: 'DRAFT' } }) },
      auditLog: { count: async () => 0, create: async () => ({}) },
      eventFlyer: { aggregate: async () => ({ _sum: { size: 0 } }), create: async () => { throw new Error('database write failed') } },
    }
    const storage = { upload: async () => ({ error: null }), remove: async () => ({ error: new Error('storage down') }) }
    const api = load('actions/event-flyers.ts', {
      '@/utils/auth': { requireClubPermission: async () => ({ user: { id: 'leader' } }) },
      '@/lib/club-transaction-authorization': { authorizeClubTransaction: async () => {} },
      '@/utils/prisma': { prisma: { $transaction: fn => fn(tx), $executeRaw: async strings => { order.push(strings.join('?').trim().split('(')[0]); return 1 } } },
      '@/utils/event-flyer-storage': { privateFlyerStorage: async () => storage },
      '@/lib/student-profile': { validateProfileFile: () => 'image/png' },
      '@/utils/support-audit': { auditSupportAction: async action => { order.push(`audit:${action}`); if (failAudit && action.endsWith('cleanup')) throw new Error('Impersonation expired or unavailable. Exit impersonation to continue.') } },
      'next/cache': { revalidatePath() {} },
      '@/lib/public-club-cache': { revalidatePublicClub() {} },
    })
    const form = new FormData()
    form.set('eventId', eventId); form.set('clubId', clubId); form.set('revision', '0'); form.set('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'f.png')
    // The original failure still reaches the caller.
    await assert.rejects(api.uploadEventFlyer(form), /database write failed/)
    assert.deepEqual(order, ['audit:platform.impersonation.event-flyer-upload', 'audit:platform.impersonation.event-flyer-cleanup', 'INSERT INTO "EventFlyerDeletion"'])
    assert.deepEqual(logged.filter(line => line.includes('support audit')), failAudit ? ['event-flyers: support audit before the cleanup record failed'] : [])
    t.mock.restoreAll()
  }
})
