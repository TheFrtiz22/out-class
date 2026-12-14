// Profile → After graduation follows a newer profile read (e.g. /profile's quiet read after a stale seed), so the
// panel never shows, or saves back, details older than the profile it was given.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")
const React = require("react")
const { renderToStaticMarkup } = require("react-dom/server")

// A tiny hooks runtime: state persists across renders by hook order, and a set during render re-runs the render,
// as React does. The returned element tree is then rendered with real React (its children are plain stubs).
function harness({ saveResult } = {}) {
  const saves = []
  const stub = name => {
    const Stub = ({ children }) => React.createElement("div", { "data-stub": name }, children)
    Stub.displayName = `Stub(${name})`
    return Stub
  }
  let slots = [], hook = 0, dirty = false
  const fakeReact = {
    useState(init) {
      const i = hook++
      if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init
      const set = value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; dirty = true }
      return [slots[i], set]
    },
  }
  const mocks = {
    react: fakeReact,
    "@/components/ui/button": { Button: ({ children, onClick }) => React.createElement("button", { "data-click": !!onClick }, children) },
    "@/components/ui/panel": { Panel: ({ as: As = "div", children, ...rest }) => React.createElement(As, { "aria-label": rest["aria-label"] }, children) },
    "@/actions/graduation": { saveAlumniDetails: async input => { saves.push(input); return saveResult ?? { ok: true } } },
    "@/contexts/auth-context": { useAuth: () => ({ user: { id: "student-a" }, refreshUser: async () => {} }) },
    "@/lib/action-result": { unwrapAction: value => value },
    "@/lib/graduation": { isAlumniProfile: () => true, POST_GRAD_TEXT_MAX: 120 },
    "@/components/ui/checkbox": { Checkbox: stub("Checkbox") },
    "@/components/ui/input": { Input: stub("Input") },
    "@/components/ui/label": { Label: stub("Label") },
    "@/lib/user-message": { userMessage: (_e, fallback) => fallback },
  }
  const load = file => {
    const code = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText
    const mod = { exports: {} }
    new Function("require", "module", "exports", code)(name => mocks[name] ?? require(name), mod, mod.exports)
    return mod.exports
  }
  const fields = load("components/alumni-details-fields.tsx")
  mocks["@/components/alumni-details-fields"] = { ...fields, AlumniDetailsFields: stub("AlumniDetailsFields") }
  const { AlumniDetailsPanel } = load("components/alumni-details-panel.tsx")
  let tree = null
  const render = props => {
    for (let pass = 0; pass < 10; pass++) {
      hook = 0; dirty = false
      tree = AlumniDetailsPanel(props)
      if (!dirty) return renderToStaticMarkup(tree)
    }
    throw new Error("render kept setting state")
  }
  // Find the onClick / onSubmit handlers in the last returned tree.
  const find = (node, pred) => {
    if (!node || typeof node !== "object") return null
    if (Array.isArray(node)) { for (const n of node) { const hit = find(n, pred); if (hit) return hit } return null }
    if (node.props && pred(node)) return node
    return find(node.props?.children, pred)
  }
  const handlers = () => ({
    edit: find(tree, n => n.props.children === "Edit")?.props.onClick,
    fields: find(tree, n => n.props.onChange && "value" in n.props)?.props,
    submit: find(tree, n => n.type === "form")?.props.onSubmit,
  })
  return { render, handlers, saves }
}

const base = { userId: "student-a", graduationConfirmedAt: "2026-05-01", alumniDirectoryVisible: true, alumniPlacementShare: true }
const stale = { ...base, postGradEmployer: "Old Co", postGradRole: "Intern" }
const newer = { ...base, postGradEmployer: "New Co", postGradRole: "Engineer", alumniPlacementShare: false }

test("a newer profile read replaces what the panel shows", () => {
  const { render } = harness()
  assert.match(render({ profile: stale }), /Intern at Old Co/)
  const html = render({ profile: newer })
  assert.match(html, /Engineer at New Co/, "the refreshed employer and role are shown")
  assert.doesNotMatch(html, /Old Co/)
  assert.match(html, /“Where members go”<\/dt><dd>Not added/, "the refreshed sharing choice is shown")
})

test("a draft opened before the newer read keeps the student's edit and takes the newer value for every other field", async () => {
  const { render, handlers, saves } = harness()
  render({ profile: stale })
  handlers().edit()
  render({ profile: stale })
  const { fields } = handlers()
  fields.onChange({ ...fields.value, role: "Analyst" })
  render({ profile: stale })
  render({ profile: newer })
  assert.deepEqual(handlers().fields.value, { employer: "New Co", role: "Analyst", showInAlumniList: true, shareEmployer: false })
  handlers().submit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(saves, [{ employer: "New Co", role: "Analyst", showInAlumniList: true, shareEmployer: false }], "saving never writes the older employer or sharing choice back")
})

test("the panel's own save is kept when the profile prop has not changed", async () => {
  const { render, handlers } = harness()
  render({ profile: stale })
  handlers().edit()
  render({ profile: stale })
  const { fields } = handlers()
  fields.onChange({ ...fields.value, employer: "Saved Co" })
  render({ profile: stale })
  handlers().submit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.match(render({ profile: stale }), /Intern at Saved Co/)
})
