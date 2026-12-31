// Apply surge: the club page's public reads (profile, SEO, share card, public events) come from shared
// caches (lib/public-club-cache.ts) keyed by school and club, tagged per club, holding only public fields.
// Every writer revalidates after commit and never on a failed or rolled-back write; suspended-club and
// foreign-school behaviour is exactly the uncached one. unstable_cache is emulated as Next's data cache
// does it: one store shared by every request, values JSON round-tripped, keyed by key parts plus arguments,
// invalidated by tag.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8')
function load(file, mocks) {
  const mod = { exports: {} }
  const code = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const local = name => { for (const ext of ['.ts', '.tsx']) if (fs.existsSync(path.join(ROOT, name.slice(2) + ext))) return name.slice(2) + ext }
  new Function('require', 'module', 'exports', code)(name => name in mocks ? mocks[name] : name.startsWith('@/') && local(name) ? load(local(name), mocks) : require(name), mod, mod.exports)
  return mod.exports
}

// ---- A small in-memory Prisma that evaluates the where clauses these reads use. ----
const isPlain = v => v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)
const cmp = v => (v instanceof Date ? +v : v)
function matches(row, where) {
  if (!where) return true
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return cond.some(w => matches(row, w))
    if (key === 'AND') return cond.every(w => matches(row, w))
    const value = row?.[key]
    if (!isPlain(cond)) return value === cond || (cond === null && value == null)
    if ('is' in cond) return cond.is === null ? value == null : value != null && matches(value, cond.is)
    if ('isNot' in cond) return cond.isNot === null ? value != null : !(value && matches(value, cond.isNot))
    if ('some' in cond) return (value || []).some(item => matches(item, cond.some))
    const ops = ['in', 'not', 'gte', 'gt', 'lt', 'lte', 'contains', 'mode', 'equals']
    if (Object.keys(cond).every(op => ops.includes(op))) {
      if ('in' in cond && !cond.in.includes(value)) return false
      if ('not' in cond && (cond.not === null ? value == null : value === cond.not)) return false
      if ('gte' in cond && !(value != null && cmp(value) >= cmp(cond.gte))) return false
      if ('gt' in cond && !(value != null && cmp(value) > cmp(cond.gt))) return false
      if ('lt' in cond && !(value != null && cmp(value) < cmp(cond.lt))) return false
      if ('lte' in cond && !(value != null && cmp(value) <= cmp(cond.lte))) return false
      return true
    }
    return value != null && matches(value, cond)
  })
}
const project = (row, select) => Object.fromEntries(Object.entries(select).filter(([, v]) => v).map(([k, v]) => [k, v === true ? row[k] : row[k]]))

const SCHOOLS = { uva: { id: 'school-uva', key: 'uva' }, tech: { id: 'school-tech', key: 'tech' } }
const future = new Date(Date.now() + 7 * 864e5)
const PRIVATE_KEYS = ['members', 'applications', 'invitations', 'evaluations', 'reviewRubric', 'decisionLetterTemplates', 'interviewerRoles', 'profileFieldVisibility', 'saves', 'rsvps', 'userId', 'email', 'contact']
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function world() {
  const clubs = [
    { id: uuid(1), slug: 'uva-club', schoolId: SCHOOLS.uva.id },
    { id: uuid(2), slug: 'tech-club', schoolId: SCHOOLS.tech.id },
    { id: uuid(3), slug: 'uva-unlisted', schoolId: SCHOOLS.uva.id, isDiscoverable: false, claimedAt: null },
    { id: uuid(4), slug: 'uva-suspended', schoolId: SCHOOLS.uva.id, suspendedAt: new Date('2026-11-01') },
    // Slugs are globally unique in the schema; the emulator still checks that a shared slug cannot cross schools.
    { id: uuid(5), slug: 'shared-name', schoolId: SCHOOLS.uva.id },
    { id: uuid(6), slug: 'shared-name', schoolId: SCHOOLS.tech.id },
  ].map(c => ({
    name: `Club ${c.slug}`, tagline: '', description: 'Public description', category: 'Finance', color: '#142d45', logoUrl: null, bannerUrl: null,
    marketing: null, testRequirement: null, claimedAt: new Date('2026-09-01'), campusKey: 'uva', directorySource: null, acceptanceRate: null, aumValue: null,
    isDiscoverable: true, suspendedAt: null, applicationOpen: true, applicationDeadline: future, school: { name: 'School' },
    pipelineRounds: [{ id: `round-${c.slug}`, name: 'Application', order: 0 }], questions: [{ prompt: 'Why?' }],
    // Private relations a careless select would return.
    members: [{ userId: 'leader', email: 'leader@virginia.edu' }], applications: [{ userId: 'student' }], reviewRubric: { secret: true },
    ...c,
  }))
  const published = { status: 'PUBLISHED', approvedRevision: 1, category: 'Info Session', contact: 'leader@virginia.edu', rsvpEnabled: true, rsvpRequired: false, capacity: null, rsvpDeadline: null, template: null, flyerId: null }
  let n = 0
  const meeting = (club, extra = {}) => ({
    id: `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`, clubId: club.id, club, title: `${club.slug} public session`, description: '', date: future,
    endDate: null, allDay: false, location: 'Hall', isPublic: true, audience: 'RECRUITMENT', revision: 1, _count: { rsvps: 3 }, saves: [{ userId: 'student' }],
    rsvps: [{ userId: 'student' }], publication: { ...published }, ...extra,
  })
  const meetings = clubs.map(club => meeting(club))
  const hidden = [
    meeting(clubs[0], { title: 'members only', audience: 'MEMBERS', isPublic: false }),
    meeting(clubs[0], { title: 'not public', isPublic: false }),
    meeting(clubs[0], { title: 'unpublished draft', publication: { ...published, status: 'DRAFT', approvedRevision: null } }),
    meeting(clubs[0], { title: 'edited after approval', revision: 2 }),
    meeting(clubs[0], { title: 'no publication', publication: null }),
  ]
  meetings.push(...hidden)
  const ops = [], selects = [], meetingWheres = []
  const prisma = {
    club: {
      findFirst: async q => { ops.push('club.findFirst'); selects.push(q.select); const c = clubs.find(c => matches(c, q.where)); return c ? project(c, q.select) : null },
      findMany: async q => { ops.push('club.findMany'); return clubs.filter(c => matches(c, q.where)).map(c => ({ id: c.id, name: c.name })) },
    },
    meeting: {
      findMany: async q => { ops.push('meeting.findMany'); meetingWheres.push(q.where); return meetings.filter(m => matches(m, q.where)).slice(0, q.take ?? Infinity) },
      count: async q => { ops.push('meeting.count'); return meetings.filter(m => matches(m, q.where)).length },
    },
  }
  return { clubs, meetings, hidden, prisma, ops, selects, meetingWheres }
}

function dataCache() {
  const store = new Map(), revalidated = []
  const unstable_cache = (fn, keyParts = [], options = {}) => async (...args) => {
    const key = JSON.stringify([keyParts, args])
    if (!store.has(key)) store.set(key, { tags: options.tags || [], revalidate: options.revalidate, value: JSON.stringify(await fn(...args)) ?? 'null' })
    return JSON.parse(store.get(key).value)
  }
  const revalidateTag = tag => { revalidated.push(tag); for (const [key, entry] of store) if (entry.tags.includes(tag)) store.delete(key) }
  const entries = prefix => [...store].map(([key, entry]) => ({ key: JSON.parse(key), ...entry })).filter(e => !prefix || e.key[0][0] === prefix)
  return { store, revalidated, unstable_cache, revalidateTag, entries }
}

function modules(w, cache, school, extra = {}) {
  let viewer = school
  const scope = { viewerBlockedClubIds: async () => [], resolveViewerSchool: async () => viewer, resolveHostSchool: async () => viewer, resolveAccountSchool: async () => viewer }
  const mocks = {
    react: { cache: fn => fn },
    'server-only': {},
    'next/cache': { unstable_cache: cache.unstable_cache, revalidateTag: cache.revalidateTag, revalidatePath() {} },
    '@/utils/prisma': { prisma: w.prisma },
    '@/utils/school-scope': scope,
    '@/utils/auth': { requireAuth: async () => ({ user: { id: 'student' } }), requireClubPermission: async () => assert.fail('no leader access') },
    '@/utils/platform-admin': { requirePlatformAdmin: async () => assert.fail('no admin access') },
    '@/utils/club-write-transaction': { clubWriteTransaction: async () => assert.fail('no writes'), isWriteContention: () => false },
    '@/utils/graduation': { alumniRefusal: async () => null, assertNotAlumni: async () => {} },
    '@/lib/club-transaction-authorization': {},
    ...extra,
  }
  // One module instance, as in the app, so the hit/miss counters are shared.
  mocks['@/lib/public-club-cache'] ??= load('lib/public-club-cache.ts', mocks)
  mocks['@/actions/campus-events'] = load('actions/campus-events.ts', mocks)
  return {
    mocks, directory: load('actions/club-directory.ts', mocks), events: mocks['@/actions/campus-events'],
    seo: load('lib/public-club-seo.ts', mocks), share: load('lib/club-share-profile.ts', mocks), cache: mocks['@/lib/public-club-cache'],
    as: next => { viewer = next },
  }
}

async function clubPageView(m, id) {
  // generateMetadata, then the page body, as app/(workspace)/club/[clubId]/page.tsx reads them.
  const [seo, share] = await Promise.all([m.seo.getPublicClubSeo(id), m.share.getClubShareProfile(id)])
  const [result] = await Promise.all([m.directory.getPublicClub(id), m.seo.getPublicClubSeo(id)])
  return { seo, share, club: result.club, error: result.error }
}

test('club page caches: keys hold school and club, tags are the club plus club-pages, revalidate is 30 s', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  const view = await clubPageView(m, 'uva-club')
  assert.equal(view.club.id, w.clubs[0].id)
  const club = w.clubs[0].id
  assert.deepEqual(cache.entries('public-club-ref-v1').map(e => [e.key[1], e.tags, e.revalidate]), [[[SCHOOLS.uva.id, 'uva-club'], ['club-slugs'], 60]])
  for (const name of ['public-club-profile-v2', 'public-club-seo-v2', 'club-share-profile-v2', 'public-club-events-v2']) {
    const entries = cache.entries(name)
    assert.equal(entries.length, 1, `${name}: one entry`)
    assert.deepEqual(entries[0].key[1], [SCHOOLS.uva.id, club], `${name}: key is (school id, club id)`)
    assert.deepEqual(entries[0].tags, [`club:${club}`, 'club-pages'], `${name}: tagged with the club, never club-directory`)
    assert.equal(entries[0].revalidate, 30, name)
  }
  // An id URL and a slug URL share the club's entries.
  w.ops.length = 0
  await clubPageView(m, club)
  assert.ok(w.ops.length >= 1 && w.ops.every(op => op === 'club.findFirst'), 'only the id lookup for the new id-or-slug key')
  assert.ok(w.selects.slice(-w.ops.length).every(select => JSON.stringify(select) === '{"id":true}'), 'every page cache is shared between the id and slug URLs')
})

test('a warm club page view issues no query; cold stays bounded; hit/miss counters move', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  const before = m.cache.publicClubCacheStats()['public-club-profile-v2'] ?? { hits: 0, misses: 0 }
  const cold = await clubPageView(m, 'uva-club')
  // Cold: the id lookup (metadata's SEO and share lookups can race), profile, SEO, share, and 3 for events.
  assert.ok(w.ops.length <= 8, `cold view: ${w.ops.length} operations`)
  w.ops.length = 0
  const warm = await clubPageView(m, 'uva-club')
  assert.deepEqual(w.ops, [], 'warm view: every public read is served from the shared cache')
  assert.deepEqual(warm, cold, 'warm equals cold')
  const after = m.cache.publicClubCacheStats()['public-club-profile-v2']
  assert.equal(after.misses - before.misses, 1); assert.ok(after.hits - before.hits >= 1)
})

test('cross-school isolation in both directions for profile, SEO, share and events; a shared slug stays in its school', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  const [uvaClub, techClub] = [w.clubs[0], w.clubs[1]]
  for (const [viewer, own, foreign] of [[SCHOOLS.uva, uvaClub, techClub], [SCHOOLS.tech, techClub, uvaClub]]) {
    m.as(viewer)
    // Warm the viewer's own club first, so a key that ignored the school would leak it below.
    assert.equal((await clubPageView(m, own.slug)).club.id, own.id)
    for (const ref of [foreign.id, foreign.slug]) {
      const view = await clubPageView(m, ref)
      assert.equal(view.club, null, `${viewer.key} cannot open ${ref}`); assert.equal(view.seo, null); assert.equal(view.share, null)
    }
    assert.deepEqual(await m.events.getPublicClubEvents(foreign.id), [], `${viewer.key}: no events of another school's club`)
    assert.equal((await clubPageView(m, 'shared-name')).club.schoolId ?? (await m.seo.getPublicClubSeo('shared-name')).schoolId, viewer.id)
    assert.equal((await m.seo.getPublicClubSeo('shared-name')).id, w.clubs.find(c => c.slug === 'shared-name' && c.schoolId === viewer.id).id)
  }
})

test('key mutation check: dropping the school from a cache key leaks another school\'s club, so the tests above exercise the keys', async () => {
  // Mutation: the named caches ignore their first (school) argument in the key. The id lookup is school-scoped,
  // so profile, SEO and share leak only when it is mutated too; with the lookup intact the page key alone holds.
  const schoolless = (cache, names) => ({ ...cache, unstable_cache: (fn, keyParts, options) => names.includes(keyParts[0])
    ? async (schoolId, ...rest) => cache.unstable_cache((...r) => fn(schoolId, ...r), keyParts, options)(...rest)
    : cache.unstable_cache(fn, keyParts, options) })
  const probe = {
    'public-club-profile-v2': async (m, club) => !!(await m.directory.getPublicClub(club.slug)).club,
    'public-club-seo-v2': async (m, club) => !!(await m.seo.getPublicClubSeo(club.slug)),
    'club-share-profile-v2': async (m, club) => !!(await m.share.getClubShareProfile(club.slug)),
    'public-club-events-v2': async (m, club) => (await m.events.getPublicClubEvents(club.id)).length > 0,
  }
  const leaks = async names => {
    const out = {}
    for (const [name, check] of Object.entries(probe)) {
      const w = world(), m = modules(w, schoolless(dataCache(), names), SCHOOLS.uva)
      await clubPageView(m, w.clubs[0].slug)
      m.as(SCHOOLS.tech)
      out[name] = await check(m, w.clubs[0])
    }
    return out
  }
  assert.deepEqual(await leaks([]), { 'public-club-profile-v2': false, 'public-club-seo-v2': false, 'club-share-profile-v2': false, 'public-club-events-v2': false }, 'intact keys: no leak')
  for (const name of Object.keys(probe)) assert.equal((await leaks(['public-club-ref-v1', name]))[name], true, `${name}: a school-less key is caught`)
  assert.equal((await leaks(['public-club-ref-v1']))['public-club-profile-v2'], false, 'the page key alone still isolates when only the id lookup is broken')
  assert.equal((await leaks(['public-club-events-v2']))['public-club-events-v2'], true, 'events have no id lookup in front: their own key is the guard')
})

test('junk ids and slugs are refused before any cache key or query', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  for (const ref of ['x'.repeat(5000), 'x'.repeat(101), '../etc', 'a b', 'club<script>', '', 'ü-club', '-leading']) {
    const view = await clubPageView(m, ref)
    assert.equal(view.club, null); assert.equal(view.seo, null); assert.equal(view.share, null)
  }
  assert.equal(cache.store.size, 0, 'no cache entry'); assert.deepEqual(w.ops, [], 'no query')
  assert.equal((await clubPageView(m, 'x'.repeat(100))).club, null, 'a well-formed unknown slug is a plain not-found')
})

test('suspended clubs stay not found; a suspension or a club edit takes effect once that club\'s tag is revalidated', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  const suspended = await clubPageView(m, 'uva-suspended')
  assert.equal(suspended.club, null); assert.equal(suspended.seo, null); assert.equal(suspended.share, null)
  await clubPageView(m, 'uva-club'); await clubPageView(m, 'uva-unlisted')
  const otherEntries = () => cache.entries().filter(e => e.key[1][1] === w.clubs[2].id).length
  const kept = otherEntries()
  w.clubs[0].suspendedAt = new Date()
  m.cache.revalidatePublicClub(w.clubs[0].id, { directory: true })
  const after = await clubPageView(m, 'uva-club')
  assert.equal(after.club, null); assert.equal(after.seo, null); assert.equal(after.share, null)
  assert.equal(otherEntries(), kept, "another club's page entries survive one club's write, even with the directory tag")
  assert.equal((await clubPageView(m, 'uva-unlisted')).club.id, w.clubs[2].id, 'direct links still open a non-discoverable club')
})

test('claimedAt null reads as unclaimed cold and warm; dates survive the JSON round trip', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  w.clubs[0].suspendedAt = null
  for (let pass = 0; pass < 2; pass++) {
    const unclaimed = await clubPageView(m, 'uva-unlisted')
    assert.equal(unclaimed.club.claimed, false, `pass ${pass}`); assert.equal(unclaimed.seo.claimedAt, null, `pass ${pass}`)
    const claimed = await clubPageView(m, 'uva-club')
    assert.equal(claimed.club.claimed, true); assert.ok(claimed.seo.claimedAt instanceof Date)
    assert.equal(claimed.share.suspendedAt, null); assert.equal(typeof claimed.club.applicationDeadline, 'string')
  }
  // The share profile rehydrates a stored suspension date as a Date (never served: the where excludes it).
  const share = load('lib/club-share-profile.ts', { ...modules(w, cache, SCHOOLS.uva).mocks, '@/lib/public-club-cache': { publicClubRef: x => x, resolvePublicClubId: async () => 'id', clubPageCache: () => async () => JSON.parse(JSON.stringify({ id: 'id', tagline: '', description: 'd', suspendedAt: new Date('2026-01-01') })) } })
  assert.ok((await share.loadClubShareProfile('id')).suspendedAt instanceof Date)
})

test('club page events: only published, approved, public recruitment events; no RSVP or save state cached', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  const cold = await m.events.getPublicClubEvents(w.clubs[0].id)
  const warm = await m.events.getPublicClubEvents(w.clubs[0].id)
  assert.deepEqual(warm, cold)
  assert.deepEqual(cold.map(e => e.title), ['uva-club public session'])
  for (const hidden of w.hidden) assert.ok(!cold.some(e => e.id === hidden.id), hidden.title)
  const where = w.meetingWheres[0]
  assert.equal(where.isPublic, true); assert.equal(where.audience, 'RECRUITMENT'); assert.equal(where.publication.is.status, 'PUBLISHED')
  assert.equal(where.saves, undefined, 'no per-user filter'); assert.deepEqual(where.club.is, { suspendedAt: null, schoolId: SCHOOLS.uva.id })
  const stored = cache.entries('public-club-events-v2')[0].value
  assert.doesNotMatch(stored, /"saves"|"rsvps"|"userId"|members only|unpublished draft|edited after approval/)
  // The page itself sends only the display fields.
  const page = (await m.directory.getPublicClub('uva-club')).club.publicEvents
  assert.deepEqual(Object.keys(page[0]).sort(), ['allDay', 'date', 'description', 'endDate', 'id', 'location', 'title'])
})

test('cached values hold only public fields: no applicants, members, contacts, RSVPs or saves', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  await clubPageView(m, 'uva-club')
  for (const select of w.selects) for (const key of PRIVATE_KEYS) assert.equal(select[key], undefined, `select never asks for ${key}`)
  for (const entry of cache.entries()) {
    if (entry.key[0][0] === 'public-club-events-v2') continue // event contact is public board data; checked above for RSVPs/saves
    for (const banned of PRIVATE_KEYS) assert.doesNotMatch(entry.value, new RegExp(`"${banned}"`), `${entry.key[0][0]} holds no ${banned}`)
  }
})

test('a warm "open" profile never admits an application: startClubApplication re-checks closed and suspended clubs', async () => {
  const w = world(), cache = dataCache()
  const state = { open: true, suspended: false }
  const tx = {
    $queryRaw: async (strings) => { const sql = strings.join('?'); return /"suspendedAt" IS NOT NULL/.test(sql) && state.suspended ? [{ id: w.clubs[0].id }] : [] },
    application: { findFirst: async () => null, create: async () => ({ id: 'app' }) },
    club: { findUnique: async () => ({ applicationOpen: state.open, applicationDeadline: null, schoolId: SCHOOLS.uva.id }) },
    pipelineRound: { findFirst: async () => ({ id: 'round' }) },
    recruitmentCycle: { findFirst: async () => null },
  }
  const prisma = { ...w.prisma, $transaction: async fn => fn(tx) }
  const m = modules({ ...w, prisma }, cache, SCHOOLS.uva)
  assert.equal((await m.directory.getPublicClub('uva-club')).club.applicationAvailable, true, 'cached profile says open')
  state.open = false
  assert.equal((await m.directory.getPublicClub('uva-club')).club.applicationAvailable, true, 'still cached as open (display only)')
  assert.deepEqual(await m.directory.startClubApplication(w.clubs[0].id), { applicationId: null, unavailable: 'Applications are closed for this club.' })
  state.open = true; state.suspended = true
  await assert.rejects(m.directory.startClubApplication(w.clubs[0].id), /suspend/i)
  state.suspended = false
  assert.deepEqual(await m.directory.startClubApplication(w.clubs[0].id), { applicationId: 'app' })
})

// ---- Writers: revalidate the right tags after commit, and nothing on a failed write. ----
function recorder() {
  const log = []
  return { log, tags: () => log.filter(e => e[0] === 'tag').map(e => e[1]), nextCache: { revalidateTag: tag => log.push(['tag', tag]), revalidatePath() {}, unstable_cache: fn => fn } }
}
const committing = (log, tx, fail) => async fn => { log.push(['begin']); const result = await fn(tx); if (fail) { log.push(['rollback']); throw Object.assign(Error('rolled back'), { code: 'P2034' }) } log.push(['commit']); return result }
const afterCommit = (log, label) => { const commit = log.findIndex(e => e[0] === 'commit'); const first = log.findIndex(e => e[0] === 'tag'); assert.ok(commit >= 0 && first > commit, `${label}: tags only after commit (${JSON.stringify(log)})`) }
function anyTx(overrides = {}) {
  const row = { id: uuid(1), clubId: uuid(1), userId: uuid(7), status: 'PENDING', disabledAt: null, claimedAt: null, profileFieldVisibility: null, email: 's@virginia.edu', revision: 1, isOwner: false, permissions: [], name: 'R' }
  return new Proxy({}, { get(_, model) {
    if (model === '$queryRaw' || model === '$executeRaw') return async () => []
    if (model in overrides) return overrides[model]
    if (typeof model !== 'string' || model === 'then') return undefined
    return new Proxy({}, { get: (_, method) => async () => method === 'count' ? 0 : method === 'findMany' ? [] : /^find(First|Unique)$/.test(method) ? null : row })
  } })
}

test('saveMeeting: the club tag is revalidated after commit, so a racing read cannot keep a members-only switch public', async () => {
  const w = world(), cache = dataCache()
  const target = w.meetings[0]
  let open = false
  const tags = []
  const viewer = modules(w, cache, SCHOOLS.uva)
  const nextCache = { unstable_cache: cache.unstable_cache, revalidatePath() {}, revalidateTag: async tag => {
    tags.push([tag, open ? 'in transaction' : 'after commit'])
    cache.revalidateTag(tag)
    // A student loads the club page right after the invalidation.
    await viewer.events.getPublicClubEvents(target.clubId)
  } }
  const pending = {}
  const tx = {
    $queryRaw: async () => [],
    meeting: { updateMany: async ({ data }) => { Object.assign(pending, { audience: data.audience, isPublic: data.isPublic }); return { count: 1 } }, findUnique: async () => ({ ...target }), findFirst: async () => ({ ...target }) },
    meetingCheckInToken: { deleteMany: async () => ({}) },
    eventPublication: { updateMany: async () => ({ count: 0 }) },
    auditLog: { create: async () => ({}) },
  }
  const run = async ({ fail = false, stale = false } = {}) => {
    const prisma = { $transaction: async fn => { open = true; try { if (stale) tx.meeting.updateMany = async () => ({ count: 0 }); const r = await fn(tx); if (fail) throw Error('rolled back'); Object.assign(target, pending); return r } finally { open = false } } }
    const meetings = load('actions/meetings.ts', { 'next/cache': nextCache, '@/utils/prisma': { prisma }, '@/lib/public-club-cache': load('lib/public-club-cache.ts', { 'next/cache': nextCache, '@/utils/prisma': { prisma: w.prisma } }), '@/utils/auth': { requireClubPermission: async () => ({ user: { id: 'leader' } }), requireAuth: async () => ({ user: { id: 'leader' } }) }, '@/utils/school-scope': {}, '@/lib/short-link-store': {}, '@/utils/graduation': {} })
    return meetings.saveMeeting({ id: target.id, clubId: target.clubId, title: 'Info', date: future.toISOString(), location: 'Hall', audience: 'MEMBERS', revision: 1 })
  }
  assert.equal((await viewer.events.getPublicClubEvents(target.clubId)).length, 1, 'public before the switch (cached)')
  assert.equal((await run({ stale: true })).ok, false); assert.deepEqual(tags, [], 'a STALE refusal revalidates nothing')
  tx.meeting.updateMany = async ({ data }) => { Object.assign(pending, { audience: data.audience, isPublic: data.isPublic }); return { count: 1 } }
  await assert.rejects(Promise.resolve().then(() => run({ fail: true })).then(r => { if (!r.ok) throw Error('refused') }))
  assert.deepEqual(tags, [], 'a rolled-back save revalidates nothing')
  const saved = await run()
  assert.equal(saved.ok, true)
  assert.deepEqual(tags, [[`club:${target.clubId}`, 'after commit'], ['club-directory', 'after commit']])
  assert.deepEqual(await viewer.events.getPublicClubEvents(target.clubId), [], 'the members-only meeting is off the cached club page')
})

test('setClubTestRequirement, cycle start and club profile save revalidate exactly [club, club-directory] after commit', async () => {
  const clubId = uuid(1)
  for (const fail of [false, true]) {
    const r = recorder()
    const crm = load('actions/crm.ts', { 'next/cache': r.nextCache, '@/utils/prisma': { prisma: { $transaction: committing(r.log, anyTx(), fail) } }, '@/utils/auth': { requireClubPermission: async () => ({ user: { id: 'leader' } }) }, '@/lib/club-transaction-authorization': { authorizeClubTransaction: async () => {} } })
    if (fail) { await assert.rejects(crm.setClubTestRequirement(clubId, 'OPTIONAL')); assert.deepEqual(r.tags(), [], 'failed write: no tag') }
    else { await crm.setClubTestRequirement(clubId, 'OPTIONAL'); assert.deepEqual(r.tags(), [`club:${clubId}`, 'club-directory']); afterCommit(r.log, 'setClubTestRequirement') }
  }
  // Club profile save: the tag is revalidated before the best-effort image cleanup, which cannot skip it.
  const r = recorder()
  const workspace = load('actions/club-workspace.ts', {
    'next/cache': r.nextCache, '@/utils/prisma': { prisma: {} }, '@/utils/auth': { requireClubPermission: async () => ({ user: { id: 'leader' } }) },
    '@/lib/club-transaction-authorization': { authorizeClubTransaction: async () => {} },
    '@/utils/club-write-transaction': { clubWriteTransaction: committing(r.log, anyTx({ club: { findUniqueOrThrow: async () => ({ id: clubId, name: 'Club', tagline: '', description: '', marketing: null }), update: async () => ({}) } })) },
    '@/utils/club-asset-storage': { assertClubImageAssignment: async () => {}, releaseReplacedClubImages: async () => { r.log.push(['cleanup']); throw Error('storage down') } },
  })
  // The real cleanup logs and swallows storage failures; even a throwing one cannot skip the tag.
  await assert.rejects(workspace.updateClubSettings({ clubId, name: 'Club', tagline: '', description: '' }), /storage down/)
  assert.deepEqual(r.tags(), [`club:${clubId}`, 'club-directory'])
  afterCommit(r.log, 'updateClubSettings')
  assert.ok(r.log.findIndex(e => e[0] === 'tag') < r.log.findIndex(e => e[0] === 'cleanup'), 'tag before image cleanup')
})

test('changePlatformResource: public kinds revalidate that club after commit; other kinds and failures do not', async () => {
  const clubId = uuid(1), reason = 'Verified official leadership.'
  const inputs = {
    club: [{ kind: 'club', name: 'Club', slug: 'club', tagline: '', description: '', category: 'Arts', color: '#142d45' }, ['club:00000000-0000-4000-8000-000000000001', 'club-directory', 'club-slugs']],
    claim: [{ kind: 'claim', id: uuid(9), approved: true }, [`club:${clubId}`, 'club-directory']],
    membership: [{ kind: 'membership', clubId, userId: uuid(7), isOwner: false, permissions: [] }, [`club:${clubId}`, 'club-directory']],
    question: [{ kind: 'question', clubId, prompt: 'Why?', type: 'ESSAY', required: true, wordLimit: null }, [`club:${clubId}`, 'club-directory']],
    round: [{ kind: 'round', clubId, name: 'R', order: 0 }, [`club:${clubId}`, 'club-directory']],
    meeting: [{ kind: 'meeting', clubId, title: 'Info', date: future.toISOString(), location: 'Hall', isPublic: false }, [`club:${clubId}`, 'club-directory']],
    task: [{ kind: 'task', clubId, title: 'T', description: '', status: 'OPEN' }, []],
    content: [{ kind: 'content', key: 'notice', value: {} }, []],
  }
  const tx = anyTx({ clubClaim: { findUnique: async () => ({ id: uuid(9), clubId, userId: uuid(7), status: 'PENDING' }), updateMany: async () => ({ count: 1 }) }, user: { findUnique: async () => ({ id: uuid(7), disabledAt: null, email: 's@virginia.edu' }) }, club: { findUnique: async () => ({ id: clubId, claimedAt: null, profileFieldVisibility: null }), update: async () => ({ id: clubId }), create: async () => ({ id: clubId }) } })
  for (const [kind, [input, expected]] of Object.entries(inputs)) for (const fail of [false, true]) {
    const r = recorder()
    const api = load('actions/platform-admin.ts', { 'next/cache': r.nextCache, '@/utils/prisma': { prisma: { $transaction: committing(r.log, tx, fail) } }, '@/utils/platform-admin': { requirePlatformAdmin: async () => ({ id: 'admin' }) }, '@/lib/demo/validate': { readDemoTemplate() {} }, '@/lib/permissions': load('lib/permissions.ts', {}) })
    // An unexpected database error is rethrown by the admin envelope; either way nothing is revalidated.
    const result = await api.changePlatformResource(input, reason).catch(error => ({ ok: false, error }))
    if (fail) { assert.equal(result.ok, false, `${kind}: failed`); assert.deepEqual(r.tags(), [], `${kind}: a rolled-back change revalidates nothing`); continue }
    assert.equal(result.data?.success, true, `${kind}: ${JSON.stringify(result)}`)
    assert.deepEqual(r.tags(), expected, kind)
    if (expected.length) afterCommit(r.log, kind)
  }
})

test('createAdminClub and organization onboarding revalidate the new club, the directory and slugs after commit', async () => {
  const clubId = uuid(1)
  const input = { organization: { requestId: uuid(8), identifierTypeId: 'type', organizationName: 'New Club', presidentName: 'P', presidentIdentifier: 'abc1de', presidentYear: '2027', reason: 'New organization approved by the platform.' }, leaderEmail: 'abc1de@virginia.edu', description: '', category: 'Arts' }
  for (const fail of [false, true]) {
    const r = recorder()
    const prisma = { $transaction: committing(r.log, anyTx(), fail), schoolIdentifierType: { findUniqueOrThrow: async () => ({ verification: 'EMAIL_LOCAL_PART', emailDomain: 'virginia.edu' }) }, clubInvitation: { findMany: async () => [] } }
    const api = load('actions/admin-workspace.ts', {
      'next/cache': r.nextCache, '@/utils/prisma': { prisma }, '@/utils/platform-admin': { requirePlatformAdmin: async () => ({ id: 'admin' }) },
      '@/actions/platform-admin': {}, '@/utils/auth': {}, '@supabase/supabase-js': { createClient() {} },
      '@/actions/platform-organization-onboarding': { createOrganizationAndInvitePresident: async () => ({ ok: true, organization: { id: clubId, name: 'New Club' } }) },
      '@/actions/club-onboarding': { createClubIdentityInvitation: async () => {} }, '@/utils/email': { invitationEmailConfig: () => ({}), sendStudentClaimEmail: async () => {} },
      '@/utils/invitation-delivery': {}, '@/utils/invitation-background': {}, '@/utils/club-onboarding': {}, '@/lib/admin-reports-signal': { signalAdminReportsChanged() {} },
    })
    if (fail) { await assert.rejects(api.createAdminClub(input)); assert.deepEqual(r.tags(), []); continue }
    await api.createAdminClub(input)
    assert.deepEqual(r.tags(), [`club:${clubId}`, 'club-directory', 'club-slugs']); afterCommit(r.log, 'createAdminClub')
  }
  // Called directly, the onboarding action revalidates its new club too; a replay creates nothing and revalidates nothing.
  const source = read('actions/platform-organization-onboarding.ts')
  assert.match(source, /\}, \{ timeout: 10000 \}\);\s*\/\/ After commit[\s\S]{0,200}if \(result\.ok && !result\.reused\) \{\s*try \{ revalidatePublicClub\(result\.organization\.id, \{ directory: true, slugs: true \}\); \}/)
})

test('every club-page writer goes through revalidatePublicClub with the club id; no raw club-directory tags remain', () => {
  const sites = {
    'actions/club-settings.ts': /revalidatePublicClub\(clubId, \{ directory: true \}\)/,
    'actions/club-workspace.ts': /revalidatePublicClub\(clubId, \{ directory: true \}\)/,
    'actions/admin-clubs.ts': /revalidatePublicClub\(result\.id, \{ directory: true, slugs: true \}\)/,
    'actions/admin-workspace.ts': /revalidatePublicClub\(clubId, \{ directory: true \}\)/,
    'actions/event-flyers.ts': /revalidatePublicClub\(clubId, \{ directory: true \}\)/,
    'actions/meetings.ts': /revalidatePublicClub\(data\.clubId, \{ directory: true \}\)/,
    'actions/graduation.ts': /revalidatePublicClub\(clubId, \{ directory: true \}\)/,
    'actions/recruitment-management.ts': /revalidatePublicClub\(d\.clubId,\{directory:true\}\)/,
    'actions/campus-events.ts': /refresh\(d\.clubId\)[\s\S]*refresh\(d\.clubId\)[\s\S]*refresh\(reviewedClubId\)/,
  }
  for (const [file, pattern] of Object.entries(sites)) assert.match(read(file), pattern, file)
  // RSVP counts are not on the club page, so an RSVP refreshes only the school-wide board.
  assert.match(read('actions/campus-events.ts'), /return \{ going: d\.going, count \};[\s\S]{0,600}refresh\(\);/)
  for (const dir of ['actions', 'lib', 'utils', 'app']) for (const file of fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter(f => /\.tsx?$/.test(f)))
    assert.doesNotMatch(read(path.join(dir, file)), /revalidateTag\(\s*["']club-directory["']\s*\)/, `${dir}/${file}`)
})

test('the signed-in club page does not load the private dashboard; a non-embedded use still does', () => {
  const run = ({ authenticated, embedded }) => {
    let calls = 0
    const react = { ...require('react'), useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}], useRef: value => ({ current: value }), useEffect: effect => { effect() } }
    const deps = {
      react, '@/lib/application-state': { ApplicationStateProvider: 'Provider' }, '@/contexts/auth-context': { useAuth: () => ({ user: { id: 'student' } }) },
      '@/components/views/club-profile-view': { ClubProfileView: 'ClubProfile' }, '@/components/views/application-tracker-view': { ApplicationTrackerView: 'Tracker' },
      '@/components/views/calendar-view': { CalendarView: 'Calendar' }, '@/components/ui/button': { Button: 'Button' },
      '@/lib/workspace-api': { getStudentDashboardData: () => { calls++; return new Promise(() => {}) } },
      '@/lib/navigation': { studentPath: view => `/${view}` }, '@/components/ui/breadcrumbs': { Breadcrumbs: 'Breadcrumbs' },
      '@/components/shell/workspace-shell-context': { useShellBindings() {} }, '@/lib/seo': { clubBreadcrumbs: () => [] },
    }
    const mod = { exports: {} }
    const code = ts.transpileModule(read('components/qr/public-club-page.tsx'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText
    new Function('require', 'module', 'exports', code)(name => deps[name] || require(name), mod, mod.exports)
    mod.exports.PublicClubPage({ club: { id: 'club', name: 'Club', source: 'database' }, authenticated, embedded })
    return calls
  }
  assert.equal(run({ authenticated: true, embedded: true }), 0, 'signed in: no /api/workspace studentDashboard request')
  assert.equal(run({ authenticated: false, embedded: false }), 0, 'signed out: nothing private to load')
  assert.equal(run({ authenticated: true, embedded: false }), 1, 'a non-embedded signed-in use still loads it for its in-page tracker and calendar')
})
