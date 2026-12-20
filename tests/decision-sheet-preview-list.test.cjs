const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
function load(file, mocks = {}) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText)(n => n in mocks ? mocks[n] : n.startsWith('@/lib/') ? load(n.replace('@/', '') + '.ts', mocks) : require(n), mod, mod.exports)
  return mod.exports
}
const sheet = load('lib/decision-sheet.ts')
const { parseDecisionSheet, classifyDecisionSheet, decisionSheetSummary, decisionSheetPlanKey, DECISION_SHEET_HEADER } = sheet
const { toCsv } = load('lib/csv.ts')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const rounds = [
  { id: id(901), name: 'Application', order: 1, type: 'APPLICATION_REVIEW' },
  { id: id(902), name: 'Interview', order: 2, type: 'INTERVIEW' },
  { id: id(903), name: 'Final vote', order: 3, type: 'VOTE' },
]
const candidate = (n, over = {}) => ({ id: id(n), status: 'IN_REVIEW', roundId: id(903), roundName: 'Final vote', anonymous: false,
  label: `Student ${n}`, computingId: `ab${n}c`, studentId: `student-${n}`, hasCycle: true, ...over })
const ctx = (candidates, over = {}) => ({ candidates, rounds, importerUserId: 'importer', recused: new Set(), staged: new Set(), canSaveNotes: true, hasBlindRound: false, ...over })
const csv = rows => toCsv([...DECISION_SHEET_HEADER], rows)
const row = (n, outcome, note = '', over = {}) => [id(n), `ab${n}c`, 'First', 'Last', over.round ?? 'Final vote', over.status ?? 'In review', outcome, note]

// Preview layout: rows that need a fix first, then ready rows, and one line for rows left blank.
const mixedSheet = () => {
  // Sheet rows 2-9: ready, blank, unknown outcome word, blank, ready, unknown computing ID, blank, ready.
  const text = csv([row(1, 'Accept'), row(2, ''), row(3, 'Acept'), row(4, ''), row(5, 'Reject'),
    ['', 'zz9zz', 'First', 'Last', 'Final vote', 'In review', 'Accept', ''], row(7, ''), row(8, 'Hold')])
  return classifyDecisionSheet(parseDecisionSheet(text), ctx([1, 2, 3, 4, 5, 7, 8].map(n => candidate(n))))
}

test('preview list: rows that need a fix come first, then ready rows, each in sheet order; blank rows are one count', () => {
  const out = mixedSheet()
  assert.deepEqual(out.map(r => r.status), ['READY', 'SKIPPED', 'INVALID', 'SKIPPED', 'READY', 'NOT_FOUND', 'SKIPPED', 'READY'], 'classification itself keeps sheet order')
  const list = sheet.decisionSheetPreviewList(out)
  assert.deepEqual(list.rows.map(r => [r.rowNumber, r.status]), [[4, 'INVALID'], [7, 'NOT_FOUND'], [2, 'READY'], [6, 'READY'], [9, 'READY']])
  assert.equal(list.blank, 3)
  const summary = decisionSheetSummary(out)
  assert.deepEqual(summary, { ready: 3, skipped: 3, problems: 2, notes: 0 })
  assert.equal(list.rows.filter(r => r.status === 'READY').length, summary.ready, 'the count at the top matches the ready rows listed')
  assert.equal(list.rows.length - summary.ready, summary.problems, 'and the rows that need a fix')
  assert.equal(list.blank, summary.skipped, 'and the one blank line')
  assert.equal(list.rows.length + list.blank, out.length, 'every sheet row is listed or counted exactly once')
})

test('preview list: every kind of row that is not staged counts as needing a fix; reordering never changes what is staged', () => {
  const text = csv([row(1, 'Accept'), row(1, 'Reject'), row(2, 'Accept'), row(3, 'Accept', '', { round: 'Interview' }), row(4, 'Accept'), row(5, 'Accept'), row(6, '')])
  const out = classifyDecisionSheet(parseDecisionSheet(text), ctx([candidate(1), candidate(2, { status: 'ACCEPTED' }), candidate(3), candidate(4, { studentId: 'importer' }), candidate(5), candidate(6)]))
  const list = sheet.decisionSheetPreviewList(out)
  assert.deepEqual(list.rows.map(r => [r.rowNumber, r.status]), [[2, 'DUPLICATE'], [3, 'DUPLICATE'], [4, 'FINAL'], [5, 'CHANGED'], [6, 'NOT_ALLOWED'], [7, 'READY']])
  assert.equal(list.blank, 1)
  assert.deepEqual(decisionSheetSummary(out), { ready: 1, skipped: 1, problems: 5, notes: 0 })
  assert.equal(decisionSheetPlanKey(list.rows), decisionSheetPlanKey(out), 'the plan confirm checks is the same set of ready rows')
})

test('preview list: a sheet of only blank rows lists nothing, and a blank outcome on an unknown ID still needs a fix', () => {
  const blank = classifyDecisionSheet(parseDecisionSheet(csv([row(1, ''), row(2, '')])), ctx([candidate(1), candidate(2)]))
  assert.deepEqual(sheet.decisionSheetPreviewList(blank), { rows: [], blank: 2 })
  const unknown = classifyDecisionSheet(parseDecisionSheet(csv([row(9, '')])), ctx([candidate(1)]))
  assert.deepEqual(sheet.decisionSheetPreviewList(unknown).rows.map(r => r.status), ['NOT_FOUND'])
  assert.equal(sheet.decisionSheetPreviewList(unknown).blank, 0)
})

test('preview on screen: fix rows above ready rows, no row per blank, one "left blank" line', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const passthrough = tag => function Passthrough({ asChild, variant, ...props }) { return React.createElement(tag, props) }
  const { DecisionSheetPreviewList } = load('components/decision-sheet-importer.tsx', {
    '@/actions/decision-sheet': { previewDecisionSheet: async () => ({}), confirmDecisionSheet: async () => ({}) },
    'next/link': passthrough('a'), '@/components/ui/button': { Button: passthrough('button') }, '@/components/ui/input': { Input: passthrough('input') },
  })
  const render = rows => renderToStaticMarkup(React.createElement(DecisionSheetPreviewList, { rows, page: 0, onPage() {} }))
  const html = render(mixedSheet())
  const statuses = [...html.matchAll(/<span class="font-medium">([^<]+)<\/span>/g)].map(m => m[1])
  assert.deepEqual(statuses, ['Needs a fix', 'Not found', 'Ready', 'Ready', 'Ready'])
  assert.equal((html.match(/<tr class/g) ?? []).length, 5, 'five listed rows: none for the three blank ones')
  assert.doesNotMatch(html, /No outcome/)
  assert.equal((html.match(/left blank/g) ?? []).length, 1)
  assert.match(html, /<p data-blank-rows[^>]*>3 left blank<\/p>/)
  assert.ok(html.indexOf('Outcome must be') < html.indexOf('Student 1'), 'the reason for the fix is shown, above the first ready row')

  const allReady = render(classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Accept')])), ctx([candidate(1)])))
  assert.doesNotMatch(allReady, /left blank/, 'no blank line when nothing was left blank')
  const allBlank = render(classifyDecisionSheet(parseDecisionSheet(csv([row(1, ''), row(2, '')])), ctx([candidate(1), candidate(2)])))
  assert.doesNotMatch(allBlank, /<table/); assert.match(allBlank, />2 left blank</)

  // 60 fix rows + 5 ready: the second page starts with the last fix rows, then the ready ones.
  const many = [...Array(60)].map((_, i) => row(i + 1, 'Nope')).concat([...Array(5)].map((_, i) => row(i + 101, 'Accept')), [row(200, '')])
  const cands = [...Array(60)].map((_, i) => candidate(i + 1)).concat([...Array(5)].map((_, i) => candidate(i + 101)), [candidate(200)])
  const page2 = renderToStaticMarkup(React.createElement(DecisionSheetPreviewList, { rows: classifyDecisionSheet(parseDecisionSheet(csv(many)), ctx(cands)), page: 1, onPage() {} }))
  assert.deepEqual([...page2.matchAll(/<span class="font-medium">([^<]+)<\/span>/g)].map(m => m[1]), [...Array(10).fill('Needs a fix'), ...Array(5).fill('Ready')])
  assert.match(page2, /Page 2 of 2/); assert.match(page2, />1 left blank</)
})

test('preview on screen: the importer shows the list and the same counts at the top; first page and notes', () => {
  const src = fs.readFileSync('components/decision-sheet-importer.tsx', 'utf8')
  assert.match(src, /<DecisionSheetPreviewList rows=\{preview\.rows\} page=\{page\} onPage=\{setPage\} \/>/)
  assert.match(src, /\{preview\.summary\.ready\} ready to stage · \{preview\.summary\.skipped\} left blank · \{preview\.summary\.problems\} need attention/)
  assert.equal((src.match(/<table/g) ?? []).length, 1, 'one preview table, the ordered one')

  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const passthrough = tag => function Passthrough({ asChild, variant, ...props }) { return React.createElement(tag, props) }
  const { DecisionSheetPreviewList } = load('components/decision-sheet-importer.tsx', {
    '@/actions/decision-sheet': { previewDecisionSheet: async () => ({}), confirmDecisionSheet: async () => ({}) },
    'next/link': passthrough('a'), '@/components/ui/button': { Button: passthrough('button') }, '@/components/ui/input': { Input: passthrough('input') },
  })
  const statuses = html => [...html.matchAll(/<span class="font-medium">([^<]+)<\/span>/g)].map(m => m[1])
  const many = [...Array(60)].map((_, i) => row(i + 1, 'Nope')).concat([...Array(5)].map((_, i) => row(i + 101, 'Accept')))
  const out = classifyDecisionSheet(parseDecisionSheet(csv(many)), ctx([...Array(60)].map((_, i) => candidate(i + 1)).concat([...Array(5)].map((_, i) => candidate(i + 101)))))
  const page = n => renderToStaticMarkup(React.createElement(DecisionSheetPreviewList, { rows: out, page: n, onPage() {} }))
  assert.deepEqual(statuses(page(0)), Array(50).fill('Needs a fix'))
  assert.match(page(0), /<button disabled="">Previous<\/button>/); assert.match(page(0), /<button>Next<\/button>/)
  assert.match(page(1), /<button>Previous<\/button>/); assert.match(page(1), /<button disabled="">Next<\/button>/)

  const noted = classifyDecisionSheet(parseDecisionSheet(csv([row(1, 'Accept', 'Strong final round'), row(2, 'Acept', 'typo row'), row(3, '')])), ctx([candidate(1), candidate(2), candidate(3)]))
  assert.deepEqual(decisionSheetSummary(noted), { ready: 1, skipped: 1, problems: 1, notes: 1 })
  const html = renderToStaticMarkup(React.createElement(DecisionSheetPreviewList, { rows: noted, page: 0, onPage() {} }))
  assert.deepEqual(statuses(html), ['Needs a fix', 'Ready'])
  assert.equal((html.match(/Note: /g) ?? []).length, 1); assert.match(html, /Note: Strong final round/)
})
