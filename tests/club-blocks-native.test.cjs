// Blocking a club (actions/club-blocks.ts) on real PostgreSQL as the bounded runtime role: what the person stops
// seeing and receiving, what stays, and that one account's block never reaches another account, school or the club.
// Only the session, request headers and Next's cache are stand-ins. Never inherits DATABASE_URL or touches a hosted project.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), ts = require('typescript'), { randomUUID } = require('node:crypto')
const databaseUrl = process.env.OUTCLASS_SECURITY_TEST_DATABASE_URL
const root = path.join(__dirname, '..')

function as(prisma, userId, host, impersonation = null) {
  const cache = {}
  const mocks = {
    '@/utils/prisma': { prisma }, 'next/cache': { unstable_cache: fn => fn, revalidatePath() {}, revalidateTag() {} },
    '@/utils/auth': { getSessionUser: async () => ({ data: { user: userId ? { id: userId } : null } }), requireAuth: async () => { if (!userId) throw Error('signed out'); return { user: { id: userId }, impersonation } } },
    '@/actions/typesense-search': { searchPublicClubIds: async () => null },
    // The real utils/school-scope.ts resolves the school and the blocks from the session, as in production.
    react: { cache: fn => fn }, 'next/headers': { cookies: async () => ({ has: () => false }), headers: async () => new Map([['host', host]]) },
    '@/utils/platform-view-as': { platformViewSession: async () => null }, '@/utils/mobile-request': { mobileRequest: () => null },
  }
  function load(file) {
    file = path.resolve(root, file)
    if (cache[file]) return cache[file].exports
    const m = { exports: {} }; cache[file] = m
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    new Function('require', 'module', 'exports', code)(n => n in mocks ? mocks[n] : n.startsWith('@/') ? load(n.slice(2) + '.ts') : require(n), m, m.exports)
    return m.exports
  }
  return { ...load('actions/club-blocks.ts'), ...load('actions/club-directory.ts'), ...load('actions/campus-events.ts'), ...load('actions/workspace-search.ts'), publish: load('utils/announcement-publication.ts').publishAnnouncementTransaction }
}

test('native club blocks: hidden from one account only, announcements stop, records stay, other schools and leaders refused', { skip: !databaseUrl, timeout: 60000 }, async t => {
  const url = new URL(databaseUrl); assert.ok(['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/outclass_security_test')
  const runtime = new URL(databaseUrl); runtime.username = 'outclass_production_app'
  const { PrismaClient } = require('@prisma/client')
  const admin = new PrismaClient({ datasourceUrl: databaseUrl, log: [] }), db = new PrismaClient({ datasourceUrl: runtime.toString(), log: [] })
  t.after(() => Promise.all([admin.$disconnect(), db.$disconnect()]))
  const tag = randomUUID().slice(0, 8)
  const [home, away] = await Promise.all(['a', 'b'].map(k => admin.school.create({ data: { key: `blk-${k}-${tag}`, name: `Block ${k} ${tag}` } })))
  const host = `${home.key}.out-class.net`, domain = `${home.key}.invalid`
  await admin.schoolIdentifierType.create({ data: { schoolId: home.id, key: 'email', label: 'Email', verification: 'UNCONFIGURED', emailDomain: domain } })
  const [student, peer, owner, member] = await Promise.all(Array.from({ length: 4 }, () => admin.user.create({ data: { email: `${randomUUID()}@${domain}` } })))
  const make = (name, school) => admin.club.create({ data: { slug: randomUUID(), name: `${name} ${tag}`, tagline: '', description: 'Disposable', color: '#fff', category: 'Other', schoolId: school.id, campusKey: school.key, isDiscoverable: true } })
  const [club, kept, foreign] = await Promise.all([make('Blocked', home), make('Kept', home), make('Foreign', away)])
  await admin.clubMember.createMany({ data: [{ clubId: club.id, userId: owner.id, isOwner: true, accessRole: 'OWNER' }, { clubId: club.id, userId: member.id }] })
  const round = await admin.pipelineRound.create({ data: { clubId: club.id, name: 'Review', order: 0 } })
  const application = await admin.application.create({ data: { studentId: student.id, clubId: club.id, roundId: round.id, status: 'SUBMITTED', submittedAt: new Date() } })
  for (const c of [club, kept]) {
    const event = await admin.meeting.create({ data: { clubId: c.id, title: `Event ${c.name}`, date: new Date(Date.now() + 864e5), endDate: new Date(Date.now() + 9e7), location: 'Hall', audience: 'RECRUITMENT', isPublic: true } })
    await admin.eventPublication.create({ data: { eventId: event.id, status: 'PUBLISHED', category: 'Social', reviewedAt: new Date(), reviewedBy: owner.id, approvedRevision: event.revision, publishedAt: new Date() } })
  }
  const me = as(db, student.id, host), other = as(db, peer.id, host), lead = as(db, owner.id, host), guest = as(db, null, host)
  await admin.corkboardClub.createMany({ data: [club, kept].map(c => ({ userId: student.id, clubId: c.id })) })
  const announce = title => db.$transaction(tx => lead.publish(tx, { clubId: club.id, senderId: owner.id, title, body: 'Body', requestKey: randomUUID(), audience: 'MEMBERS' }, [student.id, member.id]))
  await announce('Before')
  await admin.userNotification.create({ data: { userId: student.id, clubId: club.id, eventKey: `interview:${tag}`, type: 'INTERVIEW', title: 'Interview', body: 'Body', href: '/applications' } })

  const sees = async who => ({
    directory: (await who.getClubDirectory()).clubs.map(c => c.id).filter(id => [club.id, kept.id, foreign.id].includes(id)).sort(),
    events: (await who.getPublicCorkboard({})).events.map(e => e.clubId).sort(),
    board: (await who.getDefaultPublicCorkboard()).events.map(e => e.clubId).sort(),
    hosts: (await who.getPublicCorkboard({})).clubs.map(c => c.id).sort(),
  })
  const both = [club.id, kept.id].sort(), all = { directory: both, events: both, board: both, hosts: both }, one = { directory: [kept.id], events: [kept.id], board: [kept.id], hosts: [kept.id] }
  const found = async who => (await who.searchWorkspace(tag)).filter(r => r.kind === 'club').map(r => r.id).sort()
  assert.deepEqual(await sees(me), all)
  assert.deepEqual(await found(me), both)

  // Block twice (a double tap): one row, same answer.
  assert.deepEqual(await Promise.all([1, 2].map(() => me.setClubBlock({ clubId: club.id, blocked: true }))), [{ ok: true, blocked: true }, { ok: true, blocked: true }])
  assert.equal(await admin.clubBlock.count({ where: { clubId: club.id } }), 1)
  assert.deepEqual((await me.getBlockedClubs()).map(c => [c.clubId, c.name]), [[club.id, club.name]])
  assert.deepEqual(await sees(me), one)
  assert.deepEqual(await found(me), [kept.id])
  assert.deepEqual((await me.getCorkboard()).items.map(i => i.club.id), [kept.id])
  // Nobody else is affected, and nobody else can read the block.
  assert.deepEqual(await sees(other), all); assert.deepEqual(await sees(lead), all); assert.deepEqual(await sees(guest), all)
  assert.deepEqual(await other.getBlockedClubs(), []); assert.deepEqual(await lead.getBlockedClubs(), [])
  await other.setClubBlock({ clubId: club.id, blocked: false })
  assert.equal(await admin.clubBlock.count({ where: { userId: student.id } }), 1, 'another account cannot lift it')

  // Announcements: the old one is archived, a new one never reaches them; the interview notice and application stay.
  assert.equal((await announce('After')).recipientCount, 2, 'the sender sees the same count, so a block is never revealed')
  const inbox = await admin.userNotification.findMany({ where: { userId: student.id }, select: { title: true, archivedAt: true } })
  assert.deepEqual(inbox.map(n => [n.title, !!n.archivedAt]).sort(), [['After', true], ['Application update', false], ['Before', true], ['Interview', false]])
  assert.equal(await admin.userNotification.count({ where: { userId: member.id, archivedAt: null } }), 2)
  assert.equal((await db.$transaction(tx => lead.publish(tx, { clubId: club.id, senderId: owner.id, title: 'Only you', body: 'Body', requestKey: randomUUID(), audience: 'MEMBERS' }, [student.id]))).recipientCount, 1, 'sending to one blocker looks like any other send')
  assert.equal(await admin.userNotification.count({ where: { userId: student.id, type: 'ANNOUNCEMENT', archivedAt: null } }), 0)
  assert.ok(await admin.application.findUnique({ where: { id: application.id } }))

  // Unblock: everything lists again, the saved club included, and new announcements arrive.
  assert.deepEqual(await me.setClubBlock({ clubId: club.id, blocked: false }), { ok: true, blocked: false })
  assert.deepEqual(await sees(me), all)
  assert.equal((await me.getCorkboard()).items.length, 2)
  assert.equal((await announce('Later')).recipientCount, 2)

  // A block and an announcement at the same moment: neither deadlocks, and nothing lands in the inbox.
  for (let i = 0; i < 12; i++) {
    const race = await Promise.allSettled(i % 2 ? [announce(`Race ${i}`), me.setClubBlock({ clubId: club.id, blocked: true })] : [me.setClubBlock({ clubId: club.id, blocked: true }), announce(`Race ${i}`)])
    assert.deepEqual(race.map(r => r.status), ['fulfilled', 'fulfilled'])
    assert.equal(await admin.userNotification.count({ where: { userId: student.id, title: `Race ${i}`, archivedAt: null } }), 0)
    await me.setClubBlock({ clubId: club.id, blocked: false })
  }

  // Refusals. Another school's club answers exactly like one that does not exist.
  const missing = await me.setClubBlock({ clubId: randomUUID(), blocked: true })
  assert.equal(missing.ok, false)
  assert.deepEqual(await me.setClubBlock({ clubId: foreign.id, blocked: true }), missing)
  assert.deepEqual(await me.setClubBlock({ clubId: club.id, blocked: true, userId: peer.id }), missing, 'no caller-supplied account')
  assert.match((await lead.setClubBlock({ clubId: club.id, blocked: true })).error, /help run this club/)
  assert.match((await as(db, student.id, host, { id: 'support' }).setClubBlock({ clubId: club.id, blocked: true })).error, /support session/)
  assert.match((await as(db, student.id, host, { id: 'support' }).setClubBlock({ clubId: club.id, blocked: false })).error, /support session/)
  await assert.rejects(guest.getBlockedClubs(), /signed out/)
  await assert.rejects(guest.setClubBlock({ clubId: club.id, blocked: true }), /signed out/)
  assert.equal(await admin.clubBlock.count({ where: { clubId: { in: [club.id, foreign.id] } } }), 0)
  // An ordinary member may block: it stops the club's announcements and keeps their membership.
  assert.equal((await as(db, member.id, host).setClubBlock({ clubId: club.id, blocked: true })).ok, true)
  assert.equal(await admin.clubMember.count({ where: { clubId: club.id, userId: member.id, status: 'ACTIVE' } }), 1)
  // Browser roles cannot touch the table.
  for (const role of ['anon', 'authenticated']) await assert.rejects(admin.$transaction(async tx => { await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`); await tx.$queryRaw`SELECT * FROM "ClubBlock"` }), /permission denied/)
})
