// Dec 26: a leader of a suspended club and an open one was sent to the suspended club and could not reach the other.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), ts = require('typescript')
const React = require('react'), { renderToStaticMarkup } = require('react-dom/server')

const member = (clubId, name, suspendedAt = null, extra = {}) => ({ id: `m-${clubId}`, clubId, status: 'ACTIVE', isOwner: true, permissions: [], club: { id: clubId, name, suspendedAt }, ...extra })
const closed = member('aif', 'Alternative Investment Fund (test)', '2026-12-12T22:42:19.373Z'), open = member('mii', 'McIntire Investment Institute')
const stub = new Proxy({}, { get: (_target, key) => key === '__esModule' ? true : () => null })

function loader(mocks = {}) {
  const cache = {}
  return function load(file) {
    if (cache[file]) return cache[file].exports
    const mod = cache[file] = { exports: {} }
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText
    new Function('require', 'module', 'exports', code)(name => {
      if (name in mocks) return mocks[name]
      if (name.startsWith('./') || name.startsWith('@/components/') || name.startsWith('@/contexts/')) return stub
      if (name.startsWith('@/')) return load(name.slice(2) + '.ts')
      return require(name)
    }, mod, mod.exports)
    return mod.exports
  }
}

test('a suspended first club is never the default club', () => {
  const load = loader({ '@/contexts/demo-context': { useDemoMode: () => ({ isDemoEnabled: false }) }, '@/lib/autosave-store': stub, '@/lib/workspace-read-diagnostics': stub })
  const { AuthProvider, useAuth } = load('contexts/auth-context.tsx')
  const active = memberships => { let value; function Probe() { value = useAuth().activeClubId; return null } renderToStaticMarkup(React.createElement(AuthProvider, { initialUser: { id: 'u', memberships } }, React.createElement(Probe))); return value }
  assert.equal(active([closed, open]), 'mii')
  assert.equal(active([open, closed]), 'mii')
  assert.equal(active([closed]), '', 'no open club: nothing is selected')
})

test('the suspended page names the club and links to every other open club, ordinary memberships included, and Home', () => {
  const memberships = [closed, open, member('vol', 'Virginia Volunteers', null, { isOwner: false }), member('qa', 'Also suspended', 'now'), member('old', 'Former club', null, { alumniSince: 'x' })]
  const load = loader({ '@/contexts/auth-context': { useAuth: () => ({ user: { memberships } }) }, '@/components/ui/page-header': { PageHeader: ({ title }) => React.createElement('h1', null, title) }, 'next/link': { __esModule: true, default: props => React.createElement('a', props) } })
  const html = renderToStaticMarkup(React.createElement(load('components/club-suspended-notice.tsx').ClubSuspendedNotice, { clubId: 'aif', clubName: closed.club.name }))
  assert.match(html, /This club is suspended/)
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]), ['/club/mii/workspace', '/club/vol/workspace', '/home'])
})

test('search offers no pages of a suspended club and keeps the open club', () => {
  const scopes = new Set(loader()('lib/search-destinations.ts').searchDestinations({ memberships: [closed, open] }).map(page => page.workspace))
  assert.deepEqual([...scopes].sort(), ['club:mii', 'personal'])
})

test('a suspended club never takes the club shell, on its workspace or its access page', () => {
  const { workspaceRoute } = loader({ '@/lib/application-state': stub })('components/shell/workspace-shell.tsx')
  for (const path of ['/club/aif/workspace', '/club-access/aif']) assert.equal(workspaceRoute(path, new URLSearchParams(), [closed, open], false).kind, 'personal', path)
  for (const path of ['/club/mii/workspace', '/club-access/mii']) assert.equal(workspaceRoute(path, new URLSearchParams(), [closed, open], false).clubId, 'mii', path)
})
