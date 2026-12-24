// Upload schedule sheet › check: rows that need attention never block Save, but the leader is told how many
// applicants are left out (the button) and that they stay unscheduled (the line above it).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText)(
    name => name in mocks ? mocks[name] : name.startsWith('@/lib/') ? load(`${name.slice(2)}.ts`, mocks) : require(name), mod, mod.exports)
  return mod.exports
}
const sheet = load('lib/interview-schedule-sheet.ts')
const action = () => async () => null
// The importer's hooks run on a tiny runtime (state and refs persist by hook order), so a test can upload a
// sheet and press Save without a browser. Elements are real React elements.
const hooks = { slots: [], at: 0 }
const slot = init => { const i = hooks.at++; if (!(i in hooks.slots)) hooks.slots[i] = init(); return i }
const fakeReact = {
  useState(init) { const i = slot(() => typeof init === 'function' ? init() : init); return [hooks.slots[i], v => { hooks.slots[i] = typeof v === 'function' ? v(hooks.slots[i]) : v }] },
  useRef(init) { return hooks.slots[slot(() => ({ current: init }))] },
  useEffect() {}, useCallback: fn => fn,
}
const calls = { preview: [], save: [], summary: null }
const Input = props => React.createElement('input', props)
const { ScheduleSaveBar, InterviewScheduleImporter } = load('components/interview-schedule-importer.tsx', {
  react: fakeReact,
  '@/lib/action-result': { UserFacingError: Error, browserRefusal: e => e, unwrapped: fn => fn },
  '@/lib/user-message': { userMessage: (_e, fallback) => fallback },
  '@/actions/interview-schedule': { approveInterviewSchedule: action(), discardInterviewSchedule: action(), getPendingInterviewSchedule: action(),
    previewInterviewSchedule: async input => { calls.preview.push(input); return { rows: [], timezone: 'America/New_York', summary: calls.summary } },
    saveInterviewSchedule: async input => { calls.save.push(input) } },
  '@/lib/interview-schedule-sheet': { ...sheet, parseScheduleSheet: () => [] },
  '@/lib/onboarding-presentation': { onboardingTable: {} },
  '@/lib/time-format': { formatDateTime: String },
  '@/contexts/time-zone': { useTimeZone: () => 'America/New_York' },
  '@/components/product/action-workflow': { ActionWorkflow: ({ children }) => children },
  '@/components/ui/button': { Button: ({ children, disabled }) => React.createElement('button', { disabled }, children) },
  '@/components/ui/input': { Input },
  '@/components/ui/confirm-dialog': { useConfirm: () => async () => true },
})
const summary = over => ({ ready: 0, moves: 0, unchanged: 0, skipped: 0, problems: 0, ...over })
const bar = (over, busy = false) => renderToStaticMarkup(React.createElement(ScheduleSaveBar, { summary: summary(over), busy, onSave() {} }))
const button = html => { const found = /<button( disabled="")?>([^<]*)<\/button>/.exec(html); assert.ok(found, 'one button with a text label'); return found }
const WARNING = /won’t be scheduled/

test('save copy: with no rows needing attention the button keeps its wording and there is no warning', () => {
  assert.deepEqual(sheet.scheduleSaveCopy(summary({ ready: 3, moves: 1 })), { saves: 4, label: 'Save 4 interviews for approval', leftOut: null })
  assert.equal(sheet.scheduleSaveCopy(summary({ ready: 1 })).label, 'Save 1 interview for approval')
  const html = bar({ ready: 3, moves: 1, unchanged: 2, skipped: 5 })
  assert.equal(button(html)[2], 'Save 4 interviews for approval')
  assert.equal(button(html)[1], undefined, 'enabled')
  assert.doesNotMatch(html, WARNING, 'unchanged and blank rows are not left-out applicants')
})

test('save copy: rows needing attention change the button to "Save N, leave out M" and say those applicants stay unscheduled', () => {
  assert.deepEqual(sheet.scheduleSaveCopy(summary({ ready: 5, moves: 2, problems: 3 })),
    { saves: 7, label: 'Save 7, leave out 3', leftOut: '3 applicants won’t be scheduled until you fix their rows and upload again.' })
  assert.equal(sheet.scheduleSaveCopy(summary({ ready: 1, problems: 1 })).leftOut, '1 applicant won’t be scheduled until you fix their row and upload again.')
  const html = bar({ ready: 5, moves: 2, problems: 3 })
  assert.equal(button(html)[2], 'Save 7, leave out 3')
  assert.equal(button(html)[1], undefined, 'saving stays allowed')
  assert.ok(html.indexOf('3 applicants won’t be scheduled until you fix their rows and upload again.') >= 0, 'warning shown')
  assert.ok(html.indexOf('won’t be scheduled') < html.indexOf('<button'), 'the warning sits above the button')
})

test('save copy: the button is off only while working or when no row can be saved', () => {
  assert.equal(button(bar({ ready: 2, problems: 1 }, true))[1], ' disabled=""', 'busy')
  const none = bar({ problems: 4 })
  assert.equal(button(none)[1], ' disabled=""', 'nothing to save')
  assert.equal(button(none)[2], 'Save 0, leave out 4')
  assert.match(none, WARNING)
})

test('save copy: the counts are the classified sheet’s own summary', () => {
  // One row of every status: Ready and New time are saved; No change and No time given are neither saved nor left out.
  const statuses = Object.keys(sheet.scheduleStatusLabels)
  assert.equal(statuses.length, 12)
  const rows = statuses.map((status, i) => ({ rowNumber: i + 2, status }))
  assert.equal(sheet.scheduleSaveCopy(sheet.scheduleSheetSummary(rows)).label, 'Save 2, leave out 8')
})

// Every element in a tree the importer returned (components below it are not run).
const elements = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(elements) : [node, ...elements(node.props?.children)]
const text = node => node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : Array.isArray(node) ? node.map(text).join('') : text(node.props?.children)
const importer = () => { hooks.at = 0; return InterviewScheduleImporter({ clubId: 'club-1' }) }
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

test('upload check: the importer shows the save bar with the checked sheet’s counts, and its button saves that sheet', async () => {
  hooks.slots = []; calls.summary = summary({ ready: 2, moves: 1, unchanged: 4, problems: 2 })
  assert.equal(elements(importer()).filter(e => e.type === ScheduleSaveBar).length, 0, 'no Save before a sheet is checked')
  const csv = 'the filled-in sheet'
  elements(importer()).find(e => e.type === Input).props.onChange({ target: { files: [new File([csv], 'times.csv')], value: '' } })
  await settle()
  assert.deepEqual(calls.preview, [{ clubId: 'club-1', filename: 'times.csv', csv }])

  const bars = elements(importer()).filter(e => e.type === ScheduleSaveBar)
  assert.equal(bars.length, 1)
  assert.deepEqual(bars[0].props.summary, calls.summary, 'the counts are the server check’s')
  assert.equal(bars[0].props.busy, false)
  const html = renderToStaticMarkup(bars[0])
  assert.equal(button(html)[2], 'Save 3, leave out 2')
  assert.equal(button(html)[1], undefined, 'saving stays allowed')
  assert.match(html, /2 applicants won’t be scheduled until you fix their rows and upload again\./)

  bars[0].props.onSave()
  await settle()
  assert.deepEqual(calls.save, [{ clubId: 'club-1', filename: 'times.csv', csv }], 'the same sheet is saved, once')
  const after = importer()
  assert.equal(elements(after).filter(e => e.type === ScheduleSaveBar).length, 0)
  assert.match(text(after), /Saved for approval/)
})
