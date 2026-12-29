// Decide's own way to the decision files, and the reason interview exports are missing from the Applicants menu.
// Each new entry point must show for exactly the people its action already allowed, and nobody else.
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")
const React = require("react")
const { renderToStaticMarkup } = require("react-dom/server")

// Renders the real DecidePage (and ClubExportLink, permissions, switches) with only its reads and child screens stubbed.
function decide({ tab, member, features = null, demo = false, roundId = "r1" }) {
  const dialogs = [], loaded = []
  const mocks = {
    "next/dynamic": { __esModule: true, default: () => props => { loaded.push(props); return null } },
    "next/link": { __esModule: true, default: ({ href, children, scroll: _scroll, ...rest }) => React.createElement("a", { href, ...rest }, children) },
    "next/navigation": { useRouter: () => ({ push() {}, replace() {} }), useSearchParams: () => new URLSearchParams({ decisionTab: tab, roundId }) },
    "@/contexts/demo-context": { useDemoMode: () => ({ isDemoEnabled: demo, ready: true }) },
    "@/contexts/auth-context": { useAuth: () => ({ user: { memberships: [{ clubId: "c", club: { id: "c", features } }] } }) },
    "@/hooks/use-staged-decisions": { useStagedDecisions: () => ({ items: new Map(), loaded: true, reload: async () => {} }) },
    "@/lib/voting-room-api": { listLiveVotingRooms: async () => [] },
    "@/lib/workspace-api": { getWorkspaceRounds: async () => [] },
    "@/lib/workspace-navigation": { navigateWithinClub: () => true },
    "@/components/decision-schedules": { DecisionSchedules: () => null },
    "@/components/workspace-loading": { WorkspaceLoading: () => null },
    "@/components/product/action-workflow": { ActionWorkflow: ({ title, children }) => { dialogs.push(title); return children } },
    "@/components/live-voting/decide-overview": { DecideOverview: () => null },
    "./decide-overview": { DecideOverview: () => null },
    "@/components/ui/stepper": { Stepper: () => null, StepperNav: () => null },
    "@/components/ui/round-select": { RoundSelect: () => null },
    "@/components/icons": require("./helpers/icons.cjs"),
  }
  const load = file => {
    const resolved = [file, `${file}.ts`, `${file}.tsx`].find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
    const mod = { exports: {} }
    const code = ts.transpileModule(fs.readFileSync(resolved, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText
    new Function("require", "module", "exports", code)(name => name in mocks ? mocks[name] : name.endsWith(".css") ? {} : name.startsWith("@/") ? load(path.join(name.slice(2))) : require(name), mod, mod.exports)
    return mod.exports
  }
  const { DecidePage } = load("components/live-voting/decide-page.tsx")
  const html = renderToStaticMarkup(React.createElement(DecidePage, { clubId: "c", member: { ...member, club: { id: "c", features } } }))
  return { html, dialogs, sendHref: loaded.find(props => props.decideHref)?.decideHref, sheet: html.includes("Download decision sheet"), upload: html.includes("Upload decision sheet"), decisions: html.includes("Export decisions") }
}
const deciding = ["decisions.manage", "applicants.identify"]

test("Decide › Review offers the decision sheet download and upload, each to exactly the people allowed today", () => {
  const shown = (permissions, options = {}) => { const page = decide({ tab: "review", member: { status: "ACTIVE", permissions }, ...options }); return [page.sheet, page.upload] }
  assert.deepEqual(shown([...deciding, "data.export", "decisions.import"]), [true, true])
  assert.deepEqual(shown([...deciding, "data.export"]), [true, false], "export alone doesn't upload")
  assert.deepEqual(shown([...deciding, "decisions.import"]), [false, true], "upload alone doesn't download")
  // People who decide without either grant, and people with a grant who can't decide.
  assert.deepEqual(shown(deciding), [false, false])
  assert.deepEqual(shown(["data.export", "decisions.import", "applicants.identify", "recruitment.manage"]), [false, false])
  assert.deepEqual(shown(["data.export", "decisions.import", "decisions.manage"]), [false, false], "blind reviewers see no names, so no sheet")
  // The club's switch off, Demo Mode, and a past member.
  assert.deepEqual(shown([...deciding, "data.export", "decisions.import"], { features: { csvExport: false } }), [false, false])
  assert.deepEqual(shown([...deciding, "data.export", "decisions.import"], { demo: true }), [false, false])
  assert.deepEqual(shown([], { member: { isOwner: true, status: "REMOVED" } }), [false, false])
  assert.deepEqual(shown([], { member: { isOwner: true, status: "ACTIVE" } }), [true, true], "owners hold both")
})

test("the upload sheet is mounted only with the upload button, and the download follows Decide's round", () => {
  const member = { status: "ACTIVE", permissions: [...deciding, "data.export", "decisions.import"] }
  assert.deepEqual(decide({ tab: "review", member }).dialogs, ["Upload decision sheet"])
  assert.deepEqual(decide({ tab: "review", member: { ...member, permissions: [...deciding, "data.export"] } }).dialogs, [])
  assert.match(decide({ tab: "review", member }).html, /href="\/api\/club-exports\?clubId=c&amp;kind=decision-sheet&amp;roundId=r1"/)
  // After an upload, "Go to Send" keeps the round: without it, "Send all" would take in other rounds' saved decisions.
  assert.equal(new URL(decide({ tab: "review", member }).sendHref, "https://x.test").searchParams.get("roundId"), "r1")
  assert.equal(new URL(decide({ tab: "review", member }).sendHref, "https://x.test").searchParams.get("decisionTab"), "letters")
  const every = decide({ tab: "review", member, roundId: "" }).html
  assert.match(every, /href="\/api\/club-exports\?clubId=c&amp;kind=decision-sheet"/)
  assert.match(every, /waiting for a decision in every round/)
})

test("Decide › Send offers Export decisions to exactly the people who may export them", () => {
  const shown = (permissions, options = {}) => decide({ tab: "letters", member: { status: "ACTIVE", permissions }, ...options }).decisions
  assert.equal(shown([...deciding, "data.export"]), true)
  assert.match(decide({ tab: "letters", member: { status: "ACTIVE", permissions: [...deciding, "data.export"] } }).html, /href="\/api\/club-exports\?clubId=c&amp;kind=decisions&amp;roundId=r1"/)
  assert.equal(shown(deciding), false)
  assert.equal(shown([...deciding, "decisions.import"]), false)
  // Opens Send, but can't record decisions.
  for (const permissions of [["data.export", "recruitment.manage", "applicants.identify"], ["data.export", "decisions.publish", "applicants.identify"], ["data.export", "decisions.manage"]]) assert.equal(shown(permissions), false, permissions.join())
  assert.equal(shown([...deciding, "data.export"], { features: { csvExport: false } }), false)
  assert.equal(shown([...deciding, "data.export"], { demo: true }), false)
})

test("the Applicants menu keeps its decision items", () => {
  const src = fs.readFileSync("components/views/leader-dashboard/live-leader-workspace.tsx", "utf8")
  assert.match(src, /\{decisionsExportable && <DropdownMenuItem/)
  assert.match(src, /\{sheetDownload && <DropdownMenuItem/)
  assert.match(src, /\{sheetUpload && <DropdownMenuItem/)
})

test("the interview office note shows only to someone who lacks nothing else, and grants nothing", () => {
  const load = file => {
    const mod = { exports: {} }
    new Function("require", "module", "exports", ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(name => name.startsWith("@/lib/") ? load(`${name.slice(2)}.ts`) : require(name), mod, mod.exports)
    return mod.exports
  }
  const { missesOnlyInterviewOffice: misses, interviewOfficeExportNote: note, canExport } = load("lib/club-exports-access.ts")
  const holds = { status: "ACTIVE", permissions: ["data.export", "applicants.identify"], interviewOffices: [] }
  assert.equal(misses(holds), true)
  assert.equal(misses({ isOwner: true, status: "ACTIVE", interviewOffices: [] }), true, "owning the club doesn't stand in for the office")
  for (const office of ["PRESIDENT", "VICE_PRESIDENT", "BOARD"]) assert.equal(misses({ ...holds, interviewOffices: [office] }), false, office)
  // Someone missing a permission is not told to ask for an office that would not be enough.
  for (const permissions of [[], ["data.export"], ["applicants.identify"], ["recruitment.manage", "applicants.identify"]]) assert.equal(misses({ ...holds, permissions }), false, permissions.join() || "(none)")
  for (const member of [null, undefined, { ...holds, status: "REMOVED" }, { isOwner: true, handOverOnly: true }]) assert.equal(misses(member), false)
  // Being told why changes nothing about access.
  for (const member of [holds, { isOwner: true, interviewOffices: [] }]) for (const kind of ["interview-results", "reviewer-scores"]) assert.equal(canExport(member, kind), false, kind)
  assert.match(note(holds), /President, Vice-president or Board member\. An owner can give you one under Interviews › Schedule › Edit schedule › “Interviewer access and question editors”\.$/)
  assert.match(note({ isOwner: true }), /Set yours under Interviews/)
  const src = fs.readFileSync("components/views/leader-dashboard/live-leader-workspace.tsx", "utf8")
  assert.match(src, /const interviewOfficeNote = csvOn && missesOnlyInterviewOffice\(membership\)/, "hidden in Demo and while the club's switch is off")
  // With no ⋯ menu at all, the note is shown beside the applicant count.
  assert.match(src, /const interviewOfficeNoteInline = interviewOfficeNote && [^\n]*!\(anyExport \|\| anyImport \|\| settingsAllowed\)/)
  assert.match(src, /\{interviewOfficeNoteInline && <p /)
  assert.match(src, /\{interviewOfficeNote && <><DropdownMenuSeparator \/><DropdownMenuItem aria-disabled="true"/)
})
