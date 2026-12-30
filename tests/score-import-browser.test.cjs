const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), http = require('node:http'), path = require('node:path'), os = require('node:os'), cp = require('node:child_process')
const { chromium } = require('playwright'), { bundle } = require('./helpers/browser-bundle.cjs')
// The upload window for reviewer scores, with the server's answers replaced: a corrected score replaces the earlier one
// only when the leader chooses it, Excel's plain CSV is read, and columns nothing was read from are named.
const actions = `
const calls=window.calls=[],row=(rowNumber,status,over)=>({rowNumber,status,message:'',applicant:'Mia Chen',reviewer:'Dana Alum',reviewerMatched:false,original:9,score:9,earlierScore:null,hasNotes:false,checkName:false,checkReviewer:false,...over});
exports.previewScoreSheet=async input=>{calls.push(['preview',input.roundId,!!input.replaceChanged,input.csv]);const rows=[row(2,input.replaceChanged?'REPLACE':'CHANGED',{earlierScore:7}),row(3,'READY')];
 return {round:'Written review',kind:'REVIEW',scale:input.scale,blind:false,rows,summary:{ready:1,unmatched:1,already:0,skipped:0,problems:0,checkNames:0,checkReviewers:0,highest:9},planKey:'k'+calls.length,fromThisSheet:0,aboveScale:[],askReviewers:[],email:input.csv.includes('Email Address')?{heading:'Email Address',use:'reviewer'}:null}};
exports.confirmScoreSheet=async input=>{calls.push(['confirm',!!input.replaceChanged,input.planKey]);return input.replaceChanged?{added:1,replaced:1}:{added:1}};
exports.undoScoreSheet=async()=>({removed:2});`

test('uploading scores: a corrected score is offered, never assumed; Excel’s plain CSV and unused columns', async () => {
  const js = bundle(`import React from'react';import{createRoot}from'react-dom/client';import{ScoreSheetImporter}from'@/components/score-sheet-importer';import{ConfirmProvider}from'@/components/ui/confirm-dialog';
 const rounds=[{id:'r1',name:'Written review',type:'APPLICATION_REVIEW',anonymousReview:false},{id:'r2',name:'First interview',type:'INTERVIEW',anonymousReview:false}];
 createRoot(document.getElementById('root')).render(<ConfirmProvider><main className="p-4"><ScoreSheetImporter clubId="c" rounds={rounds}/></main></ConfirmProvider>);`, { '@/actions/score-import': actions })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outclass-score-import-'))
  cp.execFileSync(process.execPath, ['tests/helpers/interview-browser-css.cjs', path.join(tmp, 'style.css')], { windowsHide: true })
  const css = fs.readFileSync(path.join(tmp, 'style.css'), 'utf8')
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', req.url === '/app.js' ? 'text/javascript' : 'text/html;charset=utf-8'); res.end(req.url === '/app.js' ? js : `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`) })
  await new Promise(r => server.listen(0, '127.0.0.1', r)); let browser
  try {
    browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) })
    for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
      const page = await browser.newPage({ viewport, reducedMotion: 'reduce' }), errors = []; page.on('pageerror', e => errors.push(e.message)); page.setDefaultTimeout(10_000)
      await page.goto(`http://127.0.0.1:${server.address().port}/`)
      const calls = () => page.evaluate(() => window.calls.map(c => c.slice(0, 3))), button = name => page.getByRole('button', { name, exact: true })
      const pick = buffer => page.locator('input[type=file]').setInputFiles({ name: 'scores.csv', mimeType: 'text/csv', buffer })
      // No round is picked for the leader, and the sheet waits for one.
      await page.getByText('Choose the round these scores are from first, then the sheet.').waitFor()
      assert.equal(await page.getByLabel('Round').inputValue(), ''); assert.ok(await page.locator('input[type=file]').isDisabled())
      await page.getByLabel('Round').selectOption('r1')
      // Saved by Excel as plain CSV: é and ’ in Windows' encoding.
      await pick(Buffer.from('Email Address,Applicant computing ID,Score,Favorite color,José\x92s\nlead@virginia.edu,ab1c,9,Blue,x\n', 'latin1'))
      await page.getByText('This file isn’t saved as UTF-8, so check that names with accents look right.').waitFor()
      await page.getByText('Not used: “Favorite color”, “José’s”.').waitFor()
      await page.getByText('“Email Address” is read as the reviewer’s email').waitFor()
      assert.ok((await page.evaluate(() => window.calls[0][3])).includes('José’s'), 'the server gets readable text')
      // Kept by default: approving now adds only the new score.
      await page.getByText('1 score on this sheet is different from the one already imported for the same reviewer and applicant (row 2). The earlier ones stay unless you replace them.').waitFor()
      await page.getByText('Earlier: 7 / 10').waitFor()
      await button('Approve and add 1 score').waitFor()
      await button('Use this sheet’s score instead').click()
      await button('Approve and add 1 score, replace 1').waitFor()
      // Another round is another question.
      await page.getByLabel('Round').selectOption('r2'); await button('Use this sheet’s score instead').waitFor()
      await button('Use this sheet’s score instead').click(); await button('Keep the earlier scores').click(); await button('Use this sheet’s score instead').click()
      await button('Approve and add 1 score, replace 1').click()
      await page.getByText('1 score added and 1 replaced in Written review').waitFor()
      assert.deepEqual(await calls(), [['preview', 'r1', false], ['preview', 'r1', true], ['preview', 'r2', false], ['preview', 'r2', true], ['preview', 'r2', false], ['preview', 'r2', true], ['confirm', true, 'k6']], label)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + ': no horizontal overflow')
      await button('Undo this upload').click()
      await page.getByRole('alertdialog').getByText('If it replaced earlier scores, those don’t come back; upload the earlier sheet again for them.', { exact: false }).waitFor()
      assert.deepEqual(errors, []); await page.close()
    }

    // An interview sheet in a written-review round waits until the leader changes the round or says it belongs there.
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' }); page.setDefaultTimeout(10_000)
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    const pick = csv => page.locator('input[type=file]').setInputFiles({ name: 'scores.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) })
    const approve = page.getByRole('button', { name: 'Approve and add 1 score', exact: true }), belongs = page.getByRole('button', { name: 'They belong in Written review', exact: true })
    await page.getByLabel('Round').selectOption('r1'); await pick('Computing ID,Interviewer,Score,Final thoughts\nab1c,Dana Alum,9,Calm\n')
    await page.getByText('This looks like interview results (“Interviewer”, “Final thoughts”), but Written review is a written-review round', { exact: false }).waitFor()
    assert.ok(await approve.isDisabled()); await belongs.click()
    await page.getByText('Only the scores go into Written review; the sheet’s notes are left out.').waitFor(); assert.ok(await approve.isEnabled())
    // Asked again for another file, and not at all in the interview round or for an ordinary score sheet.
    await pick('Computing ID,Interviewer,Score\nab1c,Dana Alum,9\n'); await belongs.waitFor(); assert.ok(await approve.isDisabled())
    await page.getByLabel('Round').selectOption('r2'); await approve.waitFor(); assert.ok(await approve.isEnabled())
    await page.getByLabel('Round').selectOption('r1'); await belongs.waitFor()
    await pick('Computing ID,Reviewer,Score,Notes\nab1c,Dana Alum,9,Calm\n'); await approve.waitFor(); assert.ok(await approve.isEnabled()); assert.equal(await belongs.count(), 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await page.close()
  } finally { await browser?.close(); await new Promise(r => server.close(r)); fs.rmSync(tmp, { recursive: true, force: true }) }
})
