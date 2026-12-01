// Apply surge: the club page's public reads (profile, SEO, share card, public events) come from shared
// caches keyed by school and club, hold only public fields, are invalidated by every write that changes
// them, and keep suspended-club and foreign-school behaviour exactly as the uncached reads. The signed-in
// club page no longer loads the private dashboard. unstable_cache is emulated as Next's data cache does it:
// one store shared by every request, values JSON round-tripped, keyed by key parts plus arguments.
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
  new Function('require', 'module', 'exports', code)(name => name in mocks ? mocks[name] : name.startsWith('@/lib/') ? load(name.slice(2) + '.ts', mocks) : require(name), mod, mod.exports)
  return mod.exports
}

const SCHOOLS = { uva: { id: 'school-uva', key: 'uva' }, tech: { id: 'school-tech', key: 'tech' } }
const future = new Date(Date.now() + 7 * 864e5)
const PRIVATE_KEYS = ['members', 'applications', 'invitations', 'evaluations', 'reviewRubric', 'decisionLetterTemplates', 'interviewerRoles', 'profileFieldVisibility', 'saves', 'rsvps', 'userId', 'email']

function world() {
  const clubs = [
    { id: '00000000-0000-4000-8000-000000000001', slug: 'uva-club', schoolId: SCHOOLS.uva.id },
    { id: '00000000-0000-4000-8000-000000000002', slug: 'tech-club', schoolId: SCHOOLS.tech.id },
    { id: '00000000-0000-4000-8000-000000000003', slug: 'uva-unlisted', schoolId: SCHOOLS.uva.id, isDiscoverable: false },
    { id: '00000000-0000-4000-8000-000000000004', slug: 'uva-suspended', schoolId: SCHOOLS.uva.id, suspendedAt: new Date('2026-11-01') },
  ].map(c => ({
    name: `Club ${c.slug}`, tagline: '', description: 'Public description', category: 'Finance', color: '#142d45', logoUrl: null, bannerUrl: null,
    marketing: null, testRequirement: null, claimedAt: new Date('2026-09-01'), campusKey: 'uva', directorySource: null, acceptanceRate: null, aumValue: null,
    isDiscoverable: true, suspendedAt: null, applicationOpen: true, applicationDeadline: future, school: { name: 'School' },
    pipelineRounds: [{ id: `round-${c.slug}`, name: 'Application', order: 0 }], questions: [{ prompt: 'Why?' }],
    // Private relations a careless select would return.
    members: [{ userId: 'leader', email: 'leader@virginia.edu' }], applications: [{ userId: 'student' }], reviewRubric: { secret: true },
    ...c,
  }))
  const meetings = clubs.map((club, i) => ({
    id: `00000000-0000-4000-9000-00000000000${i + 1}`, clubId: club.id, club, title: `${club.slug} info session`, description: '', date: future,
    endDate: null, allDay: false, location: 'Hall', isPublic: true, audience: 'RECRUITMENT', revision: 1, _count: { rsvps: 3 }, saves: [{ userId: 'student' }],
    publication: { status: 'PUBLISHED', approvedRevision: 1, category: 'Info Session', contact: null, rsvpEnabled: false, rsvpRequired: false, capacity: null, rsvpDeadline: null, template: null, flyerId: null },
  }))
  const ops = [], selects = []
  const findClub = where => clubs.find(c => (where.OR ? where.OR.some(o => (o.id && o.id === c.id) || (o.slug && o.slug === c.slug)) : where.id === c.id)
    && (where.schoolId === undefined || c.schoolId === where.schoolId) && (!('suspendedAt' in where) || (where.suspendedAt === null ? !c.suspendedAt : true))) ?? null
  const project = (row, select) => Object.fromEntries(Object.entries(select).filter(([, v]) => v).map(([k, v]) => [k, v === true ? row[k] : Array.isArray(row[k]) ? row[k] : row[k]]))
  const prisma = {
    club: {
      findFirst: async q => { ops.push('club.findFirst'); selects.push(q.select); const c = findClub(q.where); return c && project(c, q.select) },
      findMany: async q => { ops.push('club.findMany'); return clubs.filter(c => c.schoolId === q.where.schoolId && !c.suspendedAt).map(c => ({ id: c.id, name: c.name })) },
    },
    meeting: {
      findMany: async q => { ops.push('meeting.findMany'); return meetings.filter(m => m.clubId === q.where.clubId && m.club.schoolId === q.where.club.is.schoolId && !m.club.suspendedAt) },
      count: async () => { ops.push('meeting.count'); return 1 },
    },
  }
  return { clubs, meetings, prisma, ops, selects }
}

function dataCache() {
  const store = new Map(), registered = []
  const unstable_cache = (fn, keyParts = [], options = {}) => {
    registered.push({ keyParts, options })
    return async (...args) => {
      const key = JSON.stringify([keyParts, args])
      if (!store.has(key)) store.set(key, { tags: options.tags || [], value: JSON.stringify(await fn(...args)) ?? 'null' })
      return JSON.parse(store.get(key).value)
    }
  }
  const revalidateTag = tag => { for (const [key, entry] of store) if (entry.tags.includes(tag)) store.delete(key) }
  return { store, registered, unstable_cache, revalidateTag }
}

function modules(w, cache, school) {
  let viewer = school
  const scope = { resolveViewerSchool: async () => viewer, resolveHostSchool: async () => viewer, resolveAccountSchool: async () => viewer }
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
  }
  mocks['@/actions/campus-events'] = load('actions/campus-events.ts', mocks)
  return {
    directory: load('actions/club-directory.ts', mocks), events: mocks['@/actions/campus-events'],
    seo: load('lib/public-club-seo.ts', mocks), share: load('lib/club-share-profile.ts', mocks),
    as: next => { viewer = next },
  }
}

async function clubPageView(m, id) {
  // generateMetadata, then the page body, as app/(workspace)/club/[clubId]/page.tsx reads them.
  const [seo, share] = await Promise.all([m.seo.getPublicClubSeo(id), m.share.getClubShareProfile(id)])
  const [result] = await Promise.all([m.directory.getPublicClub(id), m.seo.getPublicClubSeo(id)])
  return { seo, share, club: result.club, error: result.error }
}

test('club page public reads are cached with school and club in the key, the club-directory tag and a short revalidate', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  const byKey = Object.fromEntries(cache.registered.map(r => [r.keyParts[0], r.options]))
  for (const key of ['public-club-profile-v1', 'public-club-seo-v1', 'club-share-profile-v1']) {
    assert.ok(byKey[key], `${key} is a shared cache`)
    assert.deepEqual(byKey[key].tags, ['club-directory'], key)
    assert.ok(byKey[key].revalidate > 0 && byKey[key].revalidate <= 30, `${key} revalidates within 30 s`)
  }
  const view = await clubPageView(m, 'uva-club')
  assert.equal(view.club.id, w.clubs[0].id)
  assert.equal(view.club.publicEvents.length, 1)
  const keys = [...cache.store.keys()].map(key => JSON.parse(key))
  for (const prefix of ['public-club-profile-v1', 'public-club-seo-v1', 'club-share-profile-v1'])
    assert.deepEqual(keys.find(([parts]) => parts[0] === prefix)[1], [SCHOOLS.uva.id, 'uva-club'], `${prefix} key holds the school id and the id-or-slug`)
  const eventsKey = keys.find(([parts]) => parts[0] === 'public-club-events-v1')
  assert.deepEqual(eventsKey[1], [SCHOOLS.uva.id, w.clubs[0].id], 'event key holds the school id and the club id')
  assert.deepEqual(cache.registered.find(r => r.keyParts[0] === 'public-club-events-v1').options.tags, ['club-directory'])
  // The source keeps the school as the first cache argument (pinned with the directory and sitemap caches).
  assert.match(read('actions/club-directory.ts'), /unstable_cache\(\s*async \(schoolId: string, idOrSlug: string\)/)
  assert.match(read('lib/public-club-seo.ts'), /unstable_cache\(async \(schoolId: string, id: string\)/)
  assert.match(read('lib/club-share-profile.ts'), /unstable_cache\(async \(schoolId: string, idOrSlug: string\)/)
})

test('a warm club page view issues no public-data query; per-club entries never serve another club or school', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  await clubPageView(m, 'uva-club')
  const cold = w.ops.length
  assert.ok(cold > 0)
  w.ops.length = 0
  const warm = await clubPageView(m, 'uva-club')
  assert.deepEqual(w.ops, [], 'warm view: every public read is served from the shared cache')
  assert.equal(warm.club.id, w.clubs[0].id)
  assert.ok(warm.seo.claimedAt instanceof Date, 'claim date restored after the JSON round trip')
  assert.equal(typeof warm.club.applicationAvailable, 'boolean')
  // Another club at the same school is its own entry.
  assert.equal((await clubPageView(m, 'uva-unlisted')).club.id, w.clubs[2].id, 'direct links still open a non-discoverable club')
  // A viewer at another school, with the first school's warm entries present, gets nothing for that club.
  m.as(SCHOOLS.tech)
  const foreign = await clubPageView(m, 'uva-club')
  assert.equal(foreign.club, null); assert.equal(foreign.seo, null); assert.equal(foreign.share, null)
  assert.equal((await m.directory.getPublicClub(w.clubs[0].id)).club, null, 'by id as well as by slug')
  assert.equal((await clubPageView(m, 'tech-club')).club.id, w.clubs[1].id)
  assert.deepEqual(await m.events.getPublicClubEvents(w.clubs[0].id), [], "another school's club has no public events for this viewer")
})

test('suspended clubs stay not found, and a suspension takes effect as soon as the write revalidates the tag', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  const suspended = await clubPageView(m, 'uva-suspended')
  assert.equal(suspended.club, null); assert.equal(suspended.seo, null); assert.equal(suspended.share, null)
  assert.equal((await clubPageView(m, 'uva-club')).club.id, w.clubs[0].id)
  w.clubs[0].suspendedAt = new Date()
  // Until revalidation the cached profile is display-only (the apply path re-checks suspension in the database).
  cache.revalidateTag('club-directory')
  const after = await clubPageView(m, 'uva-club')
  assert.equal(after.club, null); assert.equal(after.seo, null); assert.equal(after.share, null)
})

test('cached values hold only public fields: no applicants, members, contacts, RSVPs or saves', async () => {
  const w = world(), cache = dataCache(), m = modules(w, cache, SCHOOLS.uva)
  await clubPageView(m, 'uva-club')
  for (const select of w.selects) for (const key of PRIVATE_KEYS) assert.equal(select[key], undefined, `select never asks for ${key}`)
  for (const [key, entry] of cache.store) {
    const value = JSON.parse(entry.value)
    for (const banned of PRIVATE_KEYS) assert.doesNotMatch(JSON.stringify(value), new RegExp(`"${banned}"`), `${JSON.parse(key)[0][0]} holds no ${banned}`)
  }
})

test('every write that changes public club page data revalidates the club-directory tag', () => {
  const fn = (file, name) => { const s = read(file), i = s.indexOf(name); assert.ok(i >= 0, `${file}: ${name}`); const next = s.slice(i + name.length).search(/\n(export )?async function /); return next < 0 ? s.slice(i) : s.slice(i, i + name.length + next) }
  const tag = /revalidateTag\(\s*["']club-directory["']\s*\)/
  // Club profile, questions, open/close, deadline, rounds, discoverability (club-settings invalidate()).
  assert.match(fn('actions/club-settings.ts', 'function invalidate('), tag)
  for (const name of ['async function saveApplicationSettingsCommand', 'async function savePipelineSettingsCommand', 'async function saveClubPreferencesCommand'])
    assert.match(fn('actions/club-settings.ts', name), /invalidate\(data\.clubId\)/, name)
  assert.match(fn('actions/crm.ts', 'export async function setClubTestRequirement'), tag)
  assert.match(fn('actions/recruitment-management.ts', 'async function startRecruitmentCycleFromPreviousCommand'), tag)
  assert.match(fn('actions/platform-admin.ts', 'async function changePlatformResourceCommand'), tag)
  assert.match(read('actions/platform-admin.ts'), /PUBLIC_CLUB_KINDS = new Set<string>\(\["club", "claim", "membership", "question", "round", "meeting"\]\)/)
  assert.match(fn('actions/admin-workspace.ts', 'export async function createAdminClub'), tag)
  // Pre-existing writers the club page now also depends on.
  for (const file of ['actions/club-workspace.ts', 'actions/admin-clubs.ts', 'actions/admin-workspace.ts', 'actions/campus-events.ts', 'actions/meetings.ts', 'actions/event-flyers.ts', 'actions/graduation.ts'])
    assert.match(read(file), tag, file)
  // Suspension in particular.
  assert.match(read('actions/admin-workspace.ts'), /suspendedAt: suspended \? new Date\(\) : null[\s\S]{0,200}revalidateTag\("club-directory"\)/)
})

test('the signed-in club page does not load the private dashboard; a signed-out sample flow is unchanged', () => {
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
