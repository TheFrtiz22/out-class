// /profile paints the student's own profile from the server seed (no skeleton, no first client read),
// uses that seed once, and falls back to the live client read when there is no matching seed.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")
const React = require("react")
const { renderToStaticMarkup } = require("react-dom/server")

function harness({ user = { id: "student-a" }, loading = false } = {}) {
  const calls = { read: 0 }
  const stub = name => ({ children }) => React.createElement("div", { "data-stub": name }, children)
  const mocks = {
    "@/lib/profile-photo": { profilePhotoSource: () => undefined },
    "@/lib/scholar-status": { scholarSummary: () => "" },
    "@/components/icons": { Check: stub("Check"), Pencil: stub("Pencil") },
    "@/lib/workspace-api": { getStudentProfile: async () => { calls.read++; return { profile: null } } },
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
  }
  const file = "components/views/unified-student-profile-view.tsx"
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function("require", "module", "exports", code)(name => mocks[name] ?? require(name.startsWith("@/") ? path.resolve(name.slice(2)) : name), mod, mod.exports)
  return { calls, View: mod.exports.UnifiedStudentProfileView }
}
const profile = { userId: "student-a", firstName: "Ada", lastName: "Lovelace", experiences: [], major: "Mathematics", gradYear: 2028 }

test("a matching server seed renders the profile itself on the first (server) render", () => {
  const { View, calls } = harness()
  const html = renderToStaticMarkup(React.createElement(View, { initialProfile: { userId: "student-a", profile } }))
  assert.doesNotMatch(html, /data-skeleton|Loading profile/, "no skeleton to swap out (CLS) or wait behind (LCP)")
  assert.match(html, /Ada/)
  assert.match(html, /oc-student-profile/)
  assert.equal(calls.read, 0, "rendering never calls the action")
})

test("without a seed, or with a seed for another account, the view keeps its loading state and client read", () => {
  for (const props of [{}, { initialProfile: { userId: "someone-else", profile } }]) {
    const { View } = harness()
    const html = renderToStaticMarkup(React.createElement(View, props))
    assert.match(html, /Loading profile/)
    assert.doesNotMatch(html, /Ada/)
  }
  // While auth is still resolving the seed is not trusted either.
  const { View } = harness({ loading: true })
  assert.match(renderToStaticMarkup(React.createElement(View, { initialProfile: { userId: "student-a", profile } })), /Loading profile/)
})

test("a seed with no saved profile shows the same completion prompt the client read would", () => {
  const { View } = harness()
  assert.match(renderToStaticMarkup(React.createElement(View, { initialProfile: { userId: "student-a", profile: null } })), /Complete your student profile/)
})
