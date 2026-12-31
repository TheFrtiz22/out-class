const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), ts = require('typescript')
const { loadComponent } = require('./helpers/component-module.cjs')
const { applicationStage } = loadComponent('lib/application-stages.ts')

// "Start application" on a club page used to land on the Applications list: leaving the club page is a full page load,
// so the in-memory request to open the new application was lost. The application's id now travels in the URL.

/** The real club page view, with its hooks and children stubbed, so its own apply() decides where to go. */
function clubProfile({ applications = [], started = { applicationId: 'new-app' } } = {}) {
  const moves = [], focused = []
  const stub = new Proxy({}, { get: (_, key) => key === '__esModule' ? true : key })
  const dependencies = {
    react: { ...require('react'), useState: initial => [initial, () => {}], useRef: current => ({ current }), useEffect() {} },
    '@/hooks/use-server-now': { useServerAnchoredNow: () => +new Date('2026-10-07T12:00:00Z') },
    '@/contexts/time-zone': { useTimeZone: () => 'America/New_York' },
    '@/contexts/demo-context': { useDemoMode: () => ({ isDemoEnabled: false }) },
    '@/contexts/auth-context': { useAuth: () => ({ user: { applications, profile: null, memberships: [] }, refreshUser: async () => {} }) },
    '@/lib/club-customization': { useClubCustomization: () => ({ state: { profile: {} }, configured: false, ready: true }) },
    '@/lib/application-state': { useApplicationState: () => ({ trackedApps: [], events: [], applyToClub() {}, respondToEvent() {}, focusEvent() {}, focusApplication: id => focused.push(id) }) },
    '@/lib/recruitment-presentation': { clubRecruitment: () => ({ available: true, deadline: null, showDeadline: false, label: 'Open' }) },
    '@/lib/graduation': { isAlumniProfile: () => false },
    '@/lib/club-marketing': loadComponent('lib/club-marketing.ts'),
    '@/lib/workspace-api': { startClubApplication: async () => started },
    '@/lib/application-stages': { applicationStage },
    '@/lib/data': { clubs: [] },
  }
  const code = ts.transpileModule(fs.readFileSync('components/views/club-profile-view.tsx', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(name => dependencies[name] ?? (name.startsWith('react') ? require(name) : stub), mod, mod.exports)
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : !node || typeof node !== 'object' ? [] : [node, ...Object.values(node.props ?? {}).flatMap(nodes)]
  const tree = nodes(mod.exports.ClubProfileView({ club: { id: 'club', name: 'Club', source: 'database', color: '#123456', tags: [], pitch: '' }, onBack() {}, onNavigate: (...move) => moves.push(move) }))
  const button = label => tree.find(node => node.type === 'Button' && [node.props.children].flat(Infinity).includes(label))
  return { moves, focused, press: async label => { const found = button(label); assert.ok(found, `${label} is on the page`); await found.props.onClick() } }
}

test('Start application opens the new application, not the list', async () => {
  const page = clubProfile()
  await page.press('Start application')
  assert.deepEqual(page.moves, [['tracker', undefined, { applicationId: 'new-app' }]])
  assert.deepEqual(page.focused, ['club'])
})

test('Continue draft and Apply again open the right application', async () => {
  const draft = clubProfile({ applications: [{ id: 'draft-app', clubId: 'club', status: 'DRAFTING' }] })
  await draft.press('Continue draft')
  assert.deepEqual(draft.moves, [['tracker', undefined, { applicationId: 'draft-app' }]])
  const again = clubProfile({ applications: [{ id: 'old-app', clubId: 'club', status: 'REJECTED' }] })
  await again.press('Apply again')
  assert.deepEqual(again.moves, [['tracker', undefined, { applicationId: 'new-app' }]], 'the new application, not the rejected one')
})

test('View status opens that application in the stage that holds it', async () => {
  const page = clubProfile({ applications: [{ id: 'sent-app', clubId: 'club', status: 'INTERVIEWING' }] })
  await page.press('View status')
  assert.deepEqual(page.moves, [['status', undefined, { applicationId: 'sent-app', tab: 'interviews' }]])
})

test('a club that stopped taking applications keeps the student on its page', async () => {
  const page = clubProfile({ started: { applicationId: null, unavailable: 'Applications are closed for this club.' } })
  await page.press('Start application')
  assert.deepEqual(page.moves, [])
})
