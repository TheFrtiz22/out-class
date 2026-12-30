// Applicants › ⋯ › Export › Decision sheet… asks for the round in a dialog instead of relying on the Filters popover.
// The real DecisionSheetDownload inside the real ActionWorkflow, in a browser: the round filter is preselected
// (the first round when no filter is set), and Download requests that round's sheet and closes the dialog.
// "All rounds" downloads one sheet for every round.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cp = require('node:child_process')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { bundle } = require('./helpers/browser-bundle.cjs')

const rounds = [{ id: 'r1', name: 'Written application' }, { id: 'r2', name: 'First interview' }, { id: 'r3', name: 'Final interview' }]
const entry = `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{ActionWorkflow}from'@/components/product/action-workflow';import{DecisionSheetDownload}from'@/components/decision-sheet-download';
const q=new URLSearchParams(location.search),all=${JSON.stringify(rounds)},rounds=q.has('none')?[]:q.has('one')?all.slice(0,1):all;
function App(){const[open,setOpen]=useState(false);return <main><button type="button" onClick={()=>setOpen(true)}>Open</button>
<ActionWorkflow title="Download decision sheet" description="Choose the round to download." open={open} onOpenChange={setOpen} showCloseAction={false}>{done=><DecisionSheetDownload clubId="club 1" rounds={rounds} filterRoundId={q.get('roundId')??''} onDone={done}/>}</ActionWorkflow></main>}
createRoot(document.getElementById('root')).render(<App/>)`

test('browser: the decision sheet dialog preselects the round filter (or the first round) and downloads the chosen round', { timeout: 120000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outclass-sheet-download-')); t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  cp.execFileSync(process.execPath, ['tests/helpers/interview-browser-css.cjs', path.join(tmp, 'style.css')], { windowsHide: true })
  const html = `<!doctype html><html><head><style>${fs.readFileSync(path.join(tmp, 'style.css'), 'utf8')}</style></head><body><div id="root"></div><script>${bundle(entry).replaceAll('</script', '<\\/script')}</script></body></html>`
  const browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) }); t.after(() => browser.close())
  const page = await browser.newPage(), errors = [], exports = []
  page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(10000)
  // Every download the page starts, by what it asked the export route for.
  page.on('download', download => exports.push(Object.fromEntries(new URL(download.url()).searchParams)))
  await page.route('http://fixture.test/**', route => {
    const url = new URL(route.request().url())
    if (url.pathname !== '/api/club-exports') return route.fulfill({ contentType: 'text/html', body: html })
    return route.fulfill({ contentType: 'text/csv', headers: { 'content-disposition': 'attachment; filename="decision-sheet.csv"' }, body: 'OutClass ID\n' })
  })
  const dialog = page.getByRole('dialog', { name: 'Download decision sheet', exact: true })
  const select = dialog.getByRole('combobox', { name: 'Round', exact: true })
  const link = dialog.getByRole('link', { name: 'Download', exact: true })
  const open = async query => { await page.goto(`http://fixture.test/${query}`); await page.getByRole('button', { name: 'Open', exact: true }).click(); await dialog.waitFor() }
  const sheetQuery = roundId => ({ clubId: 'club 1', kind: 'decision-sheet', roundId })

  // No round filter: the first round is selected, and Download asks for exactly that round.
  await open('')
  await expect(select).toHaveText(/Written application/)
  assert.deepEqual(Object.fromEntries(new URL(await link.getAttribute('href'), 'http://fixture.test').searchParams), sheetQuery('r1'))
  // "All rounds" is offered first, then every round; it is a choice, never the starting one.
  await select.click()
  assert.deepEqual(await page.getByRole('option').allTextContents(), ['All rounds', ...rounds.map(round => round.name)])
  await page.getByRole('option', { name: 'Final interview', exact: true }).click()
  await Promise.all([page.waitForEvent('download'), link.click()])
  assert.deepEqual(exports, [sheetQuery('r3')], 'one request, for the round chosen in the dialog')
  await dialog.waitFor({ state: 'hidden' })

  // The Applicants round filter is preselected; menu → Download is all it takes.
  exports.length = 0
  await open('?roundId=r2')
  await expect(select).toHaveText(/First interview/)
  await Promise.all([page.waitForEvent('download'), link.click()])
  assert.deepEqual(exports, [sheetQuery('r2')])

  // All rounds: one sheet for every round, so the request names no round at all.
  exports.length = 0
  await open('?roundId=r2')
  await select.click(); await page.getByRole('option', { name: 'All rounds', exact: true }).click()
  await expect(select).toHaveText(/All rounds/)
  await Promise.all([page.waitForEvent('download'), link.click()])
  assert.deepEqual(exports, [{ clubId: 'club 1', kind: 'decision-sheet' }])
  await dialog.waitFor({ state: 'hidden' })

  // A club with one round has nothing to combine: no "All rounds" choice.
  await open('?one')
  await expect(select).toHaveText(/Written application/)
  await select.click()
  assert.deepEqual(await page.getByRole('option').allTextContents(), ['Written application'])
  await page.keyboard.press('Escape')

  // A filter naming a round that is not in the list falls back to the first round.
  await open('?roundId=gone')
  await expect(select).toHaveText(/Written application/)
  // Cancel closes without downloading.
  exports.length = 0
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click(); await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(exports, [])

  // A club with no rounds has nothing to download: no link is offered.
  await open('?none')
  await expect(dialog.getByText('This club has no rounds yet.')).toBeVisible()
  await expect(link).toHaveCount(0)
  assert.deepEqual(errors, [])
})
