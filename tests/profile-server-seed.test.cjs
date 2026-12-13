// /profile paints the student's own profile from the server seed (no skeleton, no first client read),
// uses that seed once, and falls back to the live client read when there is no matching seed.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")
const React = require("react")
const { renderToStaticMarkup } = require("react-dom/server")

function harness({ user = { id: "student-a" }, loading = false, react, read } = {}) {
  const calls = { read: 0 }
  const stub = name => {
    const Stub = ({ children }) => React.createElement("div", { "data-stub": name }, children)
    Stub.displayName = `Stub(${name})`
    return Stub
  }
  const mocks = {
    "@/lib/profile-photo": { profilePhotoSource: () => undefined },
    "@/lib/scholar-status": { scholarSummary: () => "" },
    "@/components/icons": { Check: stub("Check"), Pencil: stub("Pencil") },
    "@/lib/workspace-api": { getStudentProfile: async () => { calls.read++; return read ? read() : { profile: null } } },
    "@/contexts/auth-context": { useAuth: () => ({ user, loading }) },
    "@/lib/student-profile": {
      formatGpa: value => String(value), gpaSchema: { safeParse: () => ({ success: false }) },
      profileChecklist: () => [{ label: "Name", complete: true }], resolveResumeUrl: () => null, safeProfileUrl: () => null,
    },
    "@/components/ui/avatar": { Avatar: stub("Avatar"), AvatarFallback: stub("AvatarFallback"), AvatarImage: () => null },
    "@/components/ui/button": { Button: stub("Button") },
    "@/components/ui/skeleton": { Skeleton: () => React.createElement("div", { "data-skeleton": true }) },
    "@/components/student-profile-preview": { StudentProfilePreview: stub("StudentProfilePreview") },
    "@/lib/recruitment-profile": { gpaLabel: () => "GPA" },
    "@/components/resume-import-dialog": { ResumeImportDialog: stub("ResumeImportDialog") },
    "@/lib/phone": { formatPhone: value => value },
    "@/components/edit-student-profile-dialog": { EditStudentProfileDialog: () => null },
    "@/components/ui/panel": { Panel: ({ as: As = "div", children, ...rest }) => React.createElement(As, rest, children) },
    "@/components/alumni-details-panel": { AlumniDetailsPanel: () => null },
    ...(react ? { react } : {}),
  }
  const file = "components/views/unified-student-profile-view.tsx"
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function("require", "module", "exports", code)(name => mocks[name] ?? require(name.startsWith("@/") ? path.resolve(name.slice(2)) : name), mod, mod.exports)
  return { calls, View: mod.exports.UnifiedStudentProfileView, stale: mod.exports.profileSeedStale }
}
const profile = { userId: "student-a", firstName: "Ada", lastName: "Lovelace", experiences: [], major: "Mathematics", gradYear: 2028 }
const fresh = () => ({ userId: "student-a", profile, readAt: Date.now() })

test("a matching server seed renders the profile itself on the first (server) render", () => {
  const { View, calls } = harness()
  const html = renderToStaticMarkup(React.createElement(View, { initialProfile: fresh() }))
  assert.doesNotMatch(html, /data-skeleton|Loading profile/, "no skeleton to swap out (CLS) or wait behind (LCP)")
  assert.match(html, /Ada/)
  assert.match(html, /oc-student-profile/)
  assert.equal(calls.read, 0, "rendering never calls the action")
})

test("without a seed, or with a seed for another account, the view keeps its loading state and client read", () => {
  for (const props of [{}, { initialProfile: { ...fresh(), userId: "someone-else" } }]) {
    const { View } = harness()
    const html = renderToStaticMarkup(React.createElement(View, props))
    assert.match(html, /Loading profile/)
    assert.doesNotMatch(html, /Ada/)
  }
  // While auth is still resolving the seed is not trusted either.
  const { View } = harness({ loading: true })
  assert.match(renderToStaticMarkup(React.createElement(View, { initialProfile: fresh() })), /Loading profile/)
})

test("a seed with no saved profile shows the same completion prompt the client read would", () => {
  const { View } = harness()
  assert.match(renderToStaticMarkup(React.createElement(View, { initialProfile: { ...fresh(), profile: null } })), /Complete your student profile/)
})

// Mount once with real effect order but no DOM: hooks are stand-ins, effects run after the render, and the test counts
// live reads. Enough to see whether the view skips, quietly revalidates, or performs its first read.
function mount(props, { loading = false, read } = {}) {
  const effects = [], used = [], sets = []
  // Setters record [hook order, value]; the view declares profile (0), pending (1), error (2) first.
  let hook = 0
  const useState = init => { const index = hook++; return [typeof init === "function" ? init() : init, value => sets.push([index, value])] }
  const react = { ...React, useState, useRef: value => ({ current: value }), useEffect: fn => { effects.push(fn) }, useLayoutEffect: () => {} }
  const h = harness({ react, loading, read })
  h.View({ ...props, onInitialProfileUsed: () => used.push(true) })
  for (const effect of effects) effect()
  return { reads: h.calls.read, used: used.length, sets }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
const shape = ({ reads, used }) => ({ reads, used })

test("a fresh seed skips the first live read; a stale (replayed) seed still paints, then is revalidated by one live read", () => {
  assert.deepEqual(shape(mount({ initialProfile: fresh() })), { reads: 0, used: 1 })
  // Back/forward can replay the page's server payload from the router cache: an old seed triggers the live read.
  assert.deepEqual(shape(mount({ initialProfile: { ...fresh(), readAt: Date.now() - 31_000 } })), { reads: 1, used: 1 })
  assert.deepEqual(shape(mount({ initialProfile: { ...fresh(), readAt: undefined } })), { reads: 1, used: 1 }, "no time: stale")
  assert.deepEqual(shape(mount({})), { reads: 1, used: 0 }, "no seed: the usual first read")
  // The stale seed is what the first render paints (no skeleton while it revalidates).
  const { View } = harness()
  const html = renderToStaticMarkup(React.createElement(View, { initialProfile: { ...fresh(), readAt: Date.now() - 120_000 } }))
  assert.match(html, /Ada/); assert.doesNotMatch(html, /Loading profile/)
})

test("staleness is judged by age alone, with a 30 s window", () => {
  const { stale } = harness()
  const now = 1_000_000
  assert.equal(stale({ readAt: now - 30_000 }, now), false)
  assert.equal(stale({ readAt: now - 30_001 }, now), true)
  assert.equal(stale({ readAt: Number.NaN }, now), true)
})

test("a stale seed's live read replaces it; if that read fails the view shows the retry screen instead of old data", async () => {
  const stale = () => ({ ...fresh(), readAt: Date.now() - 31_000 })
  const updated = { ...profile, firstName: "Ada K." }
  const ok = mount({ initialProfile: stale() }, { read: async () => ({ profile: updated }) })
  await settle()
  assert.deepEqual(ok.sets, [[0, updated]], "the live profile replaces the seed; no error")
  const failed = mount({ initialProfile: stale() }, { read: async () => { throw new Error("network") } })
  await settle()
  assert.deepEqual(failed.sets, [[2, true]], "a failed refresh shows the existing retry screen, so no edit starts from old data")
})

test("a seed offered while auth is still loading is still marked used, so a later mount never paints it", () => {
  assert.deepEqual(shape(mount({ initialProfile: fresh() }, { loading: true })), { reads: 0, used: 1 })
})
