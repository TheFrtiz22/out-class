const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')

// The interview list reloads whenever the read owner from InterviewReadScope changes.
function setup({ effects } = {}) {
  const slots = []
  let cursor = 0, provided
  const auth = { user: null, isImpersonating: false, readAuthority: {} }, demo = { isDemoEnabled: false }
  const react = {
    createContext: () => ({ Provider: 'Provider' }), useContext: () => null, useCallback: fn => fn, useEffect: fn => effects?.push(fn),
    useMemo(fn, deps) {
      const i = cursor++
      if (!slots[i] || deps.some((dep, j) => dep !== slots[i].deps[j])) slots[i] = { deps, value: fn() }
      return slots[i].value
    },
  }
  const jsx = (type, props) => { if (type === 'Provider') provided = props.value; return { type, props } }
  const mocks = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx }, '@/contexts/auth-context': { useAuth: () => auth }, '@/contexts/demo-context': { useDemoMode: () => demo },
    '@/lib/in-flight-workspace-reads': { inFlightWorkspaceReads: () => ({ invalidated: 0, invalidate() { this.invalidated++ } }) }, '@/lib/workspace-api': {},
  }
  const mod = { exports: {} }
  const code = ts.transpileModule(fs.readFileSync('components/interviews/interview-read-scope.tsx', 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  new Function('require', 'module', 'exports', code)(name => mocks[name], mod, mod.exports)
  return { auth, demo, owner(clubId = 'c') { cursor = 0; mod.exports.InterviewReadScope({ clubId, children: null }); return provided.list }, schedule() { cursor = 0; mod.exports.InterviewReadScope({ clubId: 'c', children: null }); return provided.schedule } }
}
const account = (extra = {}) => ({ id: 'u', timezone: null, memberships: [{ clubId: 'c', permissions: ['interviews.manage'] }], ...extra })

test('an identical account, or one whose time zone was just saved, keeps the interview list', () => {
  const h = setup()
  h.auth.user = account()
  const first = h.owner()
  h.auth.user = account()
  assert.equal(h.owner(), first, 'a re-rendered layout re-sends the same account')
  h.auth.user = account({ timezone: 'America/New_York' })
  assert.equal(h.owner(), first, 'the first visit saves the device time zone')
})

test('Schedule still reloads whenever the signed-in user is refreshed, as after an approval', () => {
  const h = setup()
  h.auth.user = account()
  const first = h.schedule()
  assert.equal(h.schedule(), first, 'a plain re-render does not reload it')
  h.auth.user = account()
  assert.notEqual(h.schedule(), first)
})

test('any change to the account, session, support mode, club or Demo Mode still fences earlier reads', () => {
  const changes = {
    permission: h => { h.auth.user = account({ memberships: [{ clubId: 'c', permissions: [] }] }) },
    suspension: h => { h.auth.user = account({ memberships: [{ clubId: 'c', permissions: ['interviews.manage'], club: { suspendedAt: '2026-12-28' } }] }) },
    person: h => { h.auth.user = account({ id: 'other' }) },
    'signed out': h => { h.auth.user = null },
    session: h => { h.auth.readAuthority = {} },
    support: h => { h.auth.isImpersonating = true },
    demo: h => { h.demo.isDemoEnabled = true },
  }
  for (const [name, change] of Object.entries(changes)) {
    const h = setup()
    h.auth.user = account()
    const first = h.owner()
    change(h)
    assert.notEqual(h.owner(), first, name)
  }
  const h = setup()
  h.auth.user = account()
  assert.notEqual(h.owner('c'), h.owner('d'), 'club')
})

test('a panel, round or Demo change drops reads already in flight for both My interviews and Schedule', () => {
  const effects = [], listeners = [], previous = global.window
  global.window = { addEventListener: (name, fn) => listeners.push([name, fn]), removeEventListener() {} }
  try {
    const h = setup({ effects })
    h.auth.user = account()
    const list = h.owner()
    effects.splice(0).forEach(run => run())
    const schedule = h.schedule()
    for (const name of ['outclass:panels-changed', 'outclass:interview-rounds-changed', 'outclass:demo-change']) {
      const before = [list.invalidated, schedule.invalidated]
      listeners.filter(([event]) => event === name).forEach(([, fn]) => fn())
      assert.deepEqual([list.invalidated, schedule.invalidated], before.map(n => n + 1), name)
    }
  } finally { global.window = previous }
})
