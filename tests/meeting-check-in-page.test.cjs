// The page a phone opens after scanning (components/qr/meeting-check-in.tsx) while the server is busy.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const compile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText
function load(file, mocks = {}, globals = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ...Object.keys(globals), compile(file))(name => name in mocks ? mocks[name]
    : name === 'react/jsx-runtime' ? require(name)
    : ['@/lib/action-result', '@/lib/autosave-store', '@/lib/user-message'].includes(name) ? load(name.slice(2) + '.ts') : new Proxy({}, { get: (_, key) => String(key) }), mod, mod.exports, ...Object.values(globals))
  return mod.exports
}
const nodes = n => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...nodes(n.props?.children)]
const text = n => typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(text).join('') : n?.props ? text(n.props.children) : ''
const settle = () => new Promise(resolve => setTimeout(resolve, 15))

function page({ getMeeting, checkInMeeting, session = () => undefined }) {
  const slots = [], effects = []
  let index = 0
  const react = {
    useState(v) { const i = index++; if (!(i in slots)) slots[i] = v; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }] },
    useRef(v) { const i = index++; return slots[i] ??= { current: v } },
    useEffect(fn, deps) { const i = index++; if (!slots[i] || deps.some((v, j) => v !== slots[i][j])) { slots[i] = deps; effects.push(fn) } },
  }
  const result = load('lib/action-result.ts')
  const busy = load('lib/busy-retry.ts', { '@/lib/action-result': result })
  const user = { id: 'student' }
  const { MeetingCheckIn } = load('components/qr/meeting-check-in.tsx', {
    react, '@/lib/action-result': result, '@/actions/meetings': { getMeeting, checkInMeeting },
    // The real retry with no waiting.
    '@/lib/busy-retry': { ...busy, retryWhileBusy: (run, options) => busy.retryWhileBusy(run, { ...options, sleep: async () => {} }) },
    '@/contexts/auth-context': { useAuth: () => ({ user, loading: false, currentSessionUserId: session }) }, '@/contexts/demo-mode': { useDemoMode: () => ({ isDemoEnabled: false }) },
    '@/contexts/time-zone': { useTimeZone: () => 'America/New_York' }, '@/lib/time-format': { formatDateTime: () => 'now' },
    '@/lib/graduation': { isAlumniProfile: () => false, ALUMNI_REFUSALS: {} }, '@/components/ui/button': { Button: 'button' },
  }, { window: { location: { href: `https://x.test/check-in?meetingId=m#token=t` }, history: { replaceState() {} } }, navigator: { onLine: true } })
  const render = () => { index = 0; const tree = MeetingCheckIn(); while (effects.length) effects.shift()(); return tree }
  const show = async () => { render(); render(); await settle(); return render() }
  const button = tree => nodes(tree).find(n => n.type === 'button')
  return { show, button, result }
}
const { actionFailure, actionSuccess } = load('lib/action-result.ts')
const masked = () => Object.assign(new Error('An error occurred in the Server Components render'), { digest: '1' })
const checkedIn = actionSuccess({ status: 'checked-in', checkedInAt: new Date().toISOString() })

test('a busy server is retried until the check-in is saved', async () => {
  let reads = 0, saves = 0
  const p = page({ getMeeting: async () => { if (++reads === 1) throw masked(); return actionSuccess({ title: 'Info session' }) },
    checkInMeeting: async () => ++saves < 4 ? actionFailure('This is taking longer than usual.', 'WRITE_TIMEOUT') : checkedIn })
  const tree = await p.show()
  assert.equal(p.button(tree).props.disabled, false)
  await p.button(tree).props.onClick()
  assert.equal(saves, 4)
  assert.match(text(await p.show()), /You’re checked in/)
})

test('a meeting title that never loads does not strand the person without a button', async () => {
  const p = page({ getMeeting: async () => { throw masked() }, checkInMeeting: async () => checkedIn })
  const tree = await p.show()
  assert.equal(p.button(tree).props.disabled, false)
  assert.ok(!nodes(tree).some(n => n.props?.role === 'alert'))
})

test('a refused meeting keeps the button off, and a refused check-in is sent once', async () => {
  const refused = page({ getMeeting: async () => actionFailure('Meeting unavailable.', 'NOT_FOUND'), checkInMeeting: async () => checkedIn })
  const tree = await refused.show()
  assert.equal(refused.button(tree).props.disabled, true); assert.match(text(tree), /Meeting unavailable/)
  let saves = 0
  const expired = page({ getMeeting: async () => actionSuccess({ title: 'Info session' }), checkInMeeting: async () => { saves++; return actionFailure('This code has expired.', 'CLOSED') } })
  await expired.button(await expired.show()).props.onClick()
  assert.equal(saves, 1); assert.match(text(await expired.show()), /This code has expired/)
})

test('a retry is never sent as another account that signed in meanwhile', async () => {
  for (const next of ['someone-else', null]) {
    let saves = 0, current = 'student'
    const p = page({ session: () => current, getMeeting: async () => actionSuccess({ title: 'Info session' }),
      checkInMeeting: async () => { saves++; current = next; return actionFailure('This is taking longer than usual.', 'WRITE_TIMEOUT') } })
    await p.button(await p.show()).props.onClick()
    assert.equal(saves, 1); assert.match(text(await p.show()), /sign-in changed/)
  }
})
