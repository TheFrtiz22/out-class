// Explore asks the Typesense Server Action only when this server has Typesense configured; PostgreSQL stays the source of truth.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const ts = require("typescript")

function load(file, mocks = {}) {
  const mod = { exports: {} }
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function("require", "module", "exports", code)(name => mocks[name] ?? require(name), mod, mod.exports)
  return mod.exports
}

test("search acceleration is configured only with both the URL and the search-only key", () => {
  const { typesenseSearchConfigured, typesenseSearchConfig } = load("lib/typesense-config.ts")
  assert.deepEqual(typesenseSearchConfig({ TYPESENSE_URL: "https://search.example", TYPESENSE_SEARCH_KEY: "k" }), { url: "https://search.example", key: "k" })
  assert.equal(typesenseSearchConfig({ TYPESENSE_URL: "https://search.example" }), null)
  // One source of truth: the action takes its URL and key from the helper and reads neither variable itself.
  const action = fs.readFileSync("actions/typesense-search.ts", "utf8")
  assert.match(action, /const config = typesenseSearchConfig\(\)\n  if \(!config\) return null\n  const \{ url: host, key \} = config/)
  assert.doesNotMatch(action, /process\.env\.TYPESENSE_(URL|SEARCH_KEY)|typesenseSearchConfigured/)
  assert.equal(typesenseSearchConfigured({}), false)
  assert.equal(typesenseSearchConfigured({ TYPESENSE_URL: "https://search.example" }), false)
  assert.equal(typesenseSearchConfigured({ TYPESENSE_SEARCH_KEY: "k" }), false)
  assert.equal(typesenseSearchConfigured({ TYPESENSE_URL: "https://search.example", TYPESENSE_SEARCH_KEY: "k" }), true)
})

test("unconfigured, the action still answers null before any limiter, identity or network work", async () => {
  const saved = { url: process.env.TYPESENSE_URL, key: process.env.TYPESENSE_SEARCH_KEY }
  delete process.env.TYPESENSE_URL; delete process.env.TYPESENSE_SEARCH_KEY
  const touched = []
  const trap = name => new Proxy({}, { get: (_, prop) => { touched.push(`${name}.${String(prop)}`); return () => { throw Error(`${name} used`) } } })
  try {
    const { searchPublicClubIds } = load("actions/typesense-search.ts", {
      "next/headers": trap("headers"), "@/lib/rate-limit": { RATE_LIMITS: {} }, "@/lib/rate-limit-action": trap("limit"),
      "@/utils/supabase/server": trap("supabase"), "@/utils/school-scope": trap("school"), "@/utils/mobile-request": trap("mobile"),
      "@/lib/typesense-config": load("lib/typesense-config.ts"),
    })
    assert.equal(await searchPublicClubIds("consulting"), null)
    assert.deepEqual(touched.filter(name => !name.endsWith(".__esModule")), [])
  } finally {
    if (saved.url !== undefined) process.env.TYPESENSE_URL = saved.url
    if (saved.key !== undefined) process.env.TYPESENSE_SEARCH_KEY = saved.key
  }
})

test("Explore skips the per-keystroke action when the server says acceleration is off, and keeps asking when unset", () => {
  const view = fs.readFileSync("components/views/explore-view.tsx", "utf8")
  assert.match(view, /searchAccelerated = true \}: \{/, "unset (homepage, preview) keeps today's behavior")
  assert.match(view, /if \(query\.length < 2 \|\| isDemoEnabled \|\| !searchAccelerated\) \{ setSearchMatches\(null\); return \}/)
  assert.match(view, /\}, \[filters\.query, isDemoEnabled, searchAccelerated\]\)/)
  // Without matches the list is the directory filter over the school-scoped public directory (the Postgres read).
  assert.match(view, /if \(!match\) return filterDirectory\(clubs, filters, now\)/)
  const shell = fs.readFileSync("components/app-shell.tsx", "utf8")
  assert.match(shell, /<View\.ExploreView [^>]*searchAccelerated=\{searchAccelerated\}/)
  const page = fs.readFileSync("components/student-workspace-page.tsx", "utf8")
  assert.match(page, /searchAccelerated=\{typesenseSearchConfigured\(\)\}/, "a server boolean, never the URL or key")
  assert.doesNotMatch(page, /TYPESENSE_(URL|SEARCH_KEY)/)
})
