"use strict"

// Decides which disposable integration suites a pull request runs
// (.github/workflows/disposable-integrations.yml, job `changes`).
//
// Outside pull requests, and with the full-ci label, everything runs. On a pull request the
// ALWAYS suites run (they are required checks on main), plus the suites covering what it touches.
// If this script fails, the workflow falls back to running everything.

const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")

const ALWAYS = { native: ["security", "transactions"], applicant: ["application-writing"] }
const FULL = {
  native: ["security", "events", "audiences", "transactions", "scheduler"],
  applicant: ["dashboards", "application-writing", "shell"],
}

const APP_CODE = /^(actions|app|components|contexts|hooks|lib|utils)\//

// Suites: `browser` is the signed-in browser job ("Local Auth, settings and navigation").
const AREAS = {
  voting: {
    paths: /voting|\/vote\/|ballot|ranked-review/,
    suites: ["browser", "audiences", "scheduler"],
  },
  decisions: {
    paths: /decision|\/decide[-.]|offer|\/evaluations\.|reviewer-evaluation/,
    suites: ["browser", "audiences", "scheduler"],
  },
  "recruiting rounds": {
    paths: /recruit|pipeline|interview-round|round-select|application-stages|\/crm[-.]/,
    suites: ["browser", "audiences", "scheduler", "dashboards"],
  },
  attendance: {
    paths: /attendance|check-in|\/(club-|dashboard-)?meetings?[-./]/,
    suites: ["browser"],
  },
  "club access": {
    paths: /club-access|\/permissions\.|admin-permissions|authorization|organization-member|\/member-|club-members|club-suspen|club-features|^utils\/(auth|current-user|club-write-transaction)\.ts$/,
    suites: ["browser", "dashboards", "shell"],
  },
  "imports and exports": {
    paths: /club-export|[-/]imports?[-./]|-importer\.|imported-appli|roster|csv|xlsx|(attendance|decision|import|schedule)-sheet/,
    suites: ["browser"],
  },
}

// Files that every area depends on, or that define these jobs.
const DATABASE = /^prisma\//
const WORKFLOW = /^\.github\/(workflows\/disposable-integrations\.yml|scripts\/integration-scope\.cjs)$/

const RUNNERS = {
  "scripts/run-onboarding-e2e.cjs": ["browser", "dashboards", "shell"],
  "scripts/test-decision-publication-local.cjs": ["audiences"],
  "scripts/test-scheduler-polling-local.cjs": ["scheduler"],
  "scripts/run-disposable-postgres.cjs": ["events"],
}

// { file: Set(suites) } for each runner, the tests it names and the helpers those tests load.
function runnerFiles(root = path.resolve(__dirname, "../..")) {
  const read = (file) => (fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), "utf8") : "")
  const files = new Map()
  const add = (file, suites) => files.set(file, new Set([...(files.get(file) || []), ...suites]))
  for (const [runner, suites] of Object.entries(RUNNERS)) {
    add(runner, suites)
    // run-disposable-postgres.cjs also lists the always-on security suite's tests.
    const tests = suites[0] === "events" ? ["tests/campus-event-discovery.test.cjs", "tests/campus-event-discovery-browser.test.cjs"]
      : read(runner).match(/tests\/[\w/-]+\.test\.cjs/g) || []
    for (const test of tests) {
      if (test.startsWith("tests/application-")) continue // The always-on application-writing suite.
      add(test, suites)
      for (const [, helper] of read(test).matchAll(/require\(["']\.\/helpers\/([\w-]+)(?:\.cjs)?["']\)/g)) add(`tests/helpers/${helper}.cjs`, suites)
    }
  }
  return files
}

function scope({ files = [], full = false, runners = runnerFiles() } = {}) {
  if (full) return { ...FULL, browser: true, storage: true, reasons: ["full run"] }
  const suites = new Set()
  const reasons = new Set()
  const want = (names, reason) => {
    for (const name of names) suites.add(name)
    reasons.add(reason)
  }
  for (const file of files) {
    if (WORKFLOW.test(file)) return { ...FULL, browser: true, storage: true, reasons: [`changes ${file}`] }
    if (DATABASE.test(file)) for (const area of Object.values(AREAS)) want(area.suites, "database schema")
    if (APP_CODE.test(file)) {
      for (const [name, area] of Object.entries(AREAS)) if (area.paths.test(file)) want(area.suites, name)
    }
    if (runners.has(file)) want(runners.get(file), "the suites' own tests")
  }
  const pick = (kind) => FULL[kind].filter((name) => ALWAYS[kind].includes(name) || suites.has(name))
  return { native: pick("native"), applicant: pick("applicant"), browser: suites.has("browser"), storage: false, reasons: [...reasons] }
}

// The checkout of a pull request is its merge commit, so the first parent is the base branch.
// --no-renames lists both the old and the new path of a moved file.
function changedFiles() {
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean)
}

function main() {
  const full = process.env.FULL_RUN === "true"
  const result = scope({ full, files: full ? [] : changedFiles() })
  const output = ["native", "applicant", "browser", "storage"].map((key) => `${key}=${JSON.stringify(result[key])}`).join("\n") + "\n"
  const summary = `Areas touched: ${result.reasons.join(", ") || "none of the covered areas (required suites only)"}\n\n${output}`
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.replace(/\n/g, "\n\n"))
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, output)
}

if (require.main === module) main()

module.exports = { scope, runnerFiles, AREAS, ALWAYS, FULL }
