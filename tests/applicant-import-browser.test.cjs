const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), http = require('node:http'), path = require('node:path'), os = require('node:os'), cp = require('node:child_process')
const { chromium } = require('playwright'), { bundle } = require('./helpers/browser-bundle.cjs')
// The leader's screens for applicants from another form, with the server's answers replaced: choosing what
// a column is used for, and the warnings while applications are closed.
const actions = `
const calls=window.calls=[],closed={applicationOpen:true,applicationDeadline:'2026-01-03T04:59:00.000Z'};
const questions=[{id:'q1',prompt:'Why do you want to join this club?'},{id:'q2',prompt:'Year'}];
const headers=[['Contact','ada1@virginia.edu'],['Motivation','To build things.'],['Heard about us','A friend']];
const ok=data=>data;
exports.previewApplicantImport=async input=>{calls.push(['preview',input.columns??null]);if(window.failNext){window.failNext=false;throw Error('offline')}const uses=input.columns??['extra','extra','extra'],needsEmail=!uses.includes('email');
 return ok({needsEmail,emailHint:needsEmail?'Contact':null,round:'Application',planKey:'k'+calls.length,applications:closed,questions,
  summary:{ready:needsEmail?0:1,skipped:0,problems:0},matched:questions.filter(q=>uses.includes('question:'+q.id)).map(q=>({prompt:q.prompt,header:'x'})),unanswered:questions.filter(q=>!uses.includes('question:'+q.id)).map(q=>q.prompt),extraHeaders:[],
  columns:headers.map(([header,sample],i)=>({header,sample,use:uses[i]})),rows:needsEmail?[]:[{rowNumber:2,status:'READY',message:'',email:'ada1@virginia.edu',name:'Ada',answered:1}]})};
exports.confirmApplicantImport=async input=>{calls.push(['confirm',input.columns??null,input.planKey]);return ok({imported:1})};
exports.listImportedApplications=async()=>ok({canReview:true,canImport:true,applications:closed,rows:[{id:'i1',revision:1,status:'PENDING',email:'ada1@virginia.edu',name:'Ada',round:'Application',submittedAt:null,importedAt:'2026-01-01T00:00:00Z',appliedSince:false,own:false,answers:[{prompt:'Teams',response:'Events, Design'}],extraAnswers:[],score:null,note:null,scoredBy:null,scoredAt:null,emailStatus:'NONE',emailSendCount:0,lastEmailSentAt:null,applicationId:null}]});
exports.sendClaimEmails=async input=>{calls.push(['send',input.importIds,input.sendWhileClosed??false]);return ok({queued:1,skipped:0,limited:0})};
exports.scoreImportedApplication=exports.withdrawImportedApplication=async()=>ok({});`

test('importing applicants: choose the columns, and see that applications are closed before importing and sending', async () => {
  const js = bundle(`import React from'react';import{createRoot}from'react-dom/client';import{ApplicantImporter}from'@/components/applicant-import/applicant-importer';import{ImportedApplicants}from'@/components/applicant-import/imported-applicants';
 createRoot(document.getElementById('root')).render(<main className="p-4">{location.hash==='#list'?<ImportedApplicants clubId="c"/>:<ApplicantImporter clubId="c"/>}</main>);`, { '@/actions/applicant-import': actions })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outclass-applicant-import-'))
  cp.execFileSync(process.execPath, ['tests/helpers/interview-browser-css.cjs', path.join(tmp, 'style.css')], { windowsHide: true })
  const css = fs.readFileSync(path.join(tmp, 'style.css'), 'utf8')
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', req.url === '/app.js' ? 'text/javascript' : 'text/html;charset=utf-8'); res.end(req.url === '/app.js' ? js : `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`) })
  await new Promise(r => server.listen(0, '127.0.0.1', r)); let browser
  try {
    browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) })
    const base = `http://127.0.0.1:${server.address().port}/`
    for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
      const page = await browser.newPage({ viewport, reducedMotion: 'reduce' }), errors = []; page.on('pageerror', e => errors.push(e.message)); page.setDefaultTimeout(10_000)
      await page.goto(base)
      const pick = csv => page.locator('input[type=file]').setInputFiles({ name: 'form.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) })
      // A sheet the browser can already refuse names the row and never reaches the server.
      await pick(`Contact,Motivation\nada1@virginia.edu,${'x'.repeat(30001)}\n`)
      await page.getByRole('alert').filter({ hasText: 'Row 2 has an answer longer than 30,000 characters' }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.calls), [])
      await pick('Contact,Motivation,Heard about us\nada1@virginia.edu,To build things.,A friend\n')
      await page.getByRole('alert').filter({ hasText: 'No column headed Email has a school email.' }).waitFor()
      assert.equal(await page.getByRole('button', { name: /^Import \d/ }).isDisabled(), true)
      await page.getByText(/Your application deadline was Jan 2, 2026, 11:59 PM EST/).waitFor()
      await page.getByText('“Contact” has the most school emails.').waitFor()
      const use = name => page.getByRole('combobox', { name: `Use “${name}” for` })
      await use('Contact').selectOption({ label: 'School email' })
      await use('Motivation').selectOption({ label: 'Why do you want to join this club?' })
      await page.getByRole('button', { name: 'Update preview' }).click()
      await page.getByText('1 to import into Application').waitFor()
      // A change that fails to load is not what Import sends once it is undone.
      await use('Heard about us').selectOption({ label: 'Leave out' })
      await page.evaluate(() => { window.failNext = true; window.calls.length = 0 })
      await page.getByRole('button', { name: 'Update preview' }).click()
      await page.getByRole('alert').waitFor()
      assert.equal(await use('Heard about us').inputValue(), 'ignored')
      await use('Heard about us').selectOption({ label: 'Keep as written' })
      // One column per question: moving it frees the first column, and Import waits for the new preview.
      await use('Heard about us').selectOption({ label: 'Why do you want to join this club?' })
      assert.equal(await use('Motivation').inputValue(), 'extra')
      assert.equal(await page.getByRole('button', { name: 'Import 1 applicant' }).isDisabled(), true)
      await use('Motivation').selectOption({ label: 'Why do you want to join this club?' })
      await page.getByRole('button', { name: 'Import 1 applicant' }).click()
      await page.getByText('1 applicant imported').waitFor()
      const columns = ['email', 'question:q1', 'extra']
      assert.deepEqual(await page.evaluate(() => window.calls), [['preview', ['email', 'question:q1', 'ignored']], ['confirm', columns, 'k2']], label)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + ': no horizontal overflow')

      await page.goto(`${base}#list`); await page.reload()
      await page.getByText(/Imported applicants can check their answers, but can’t submit unless you extend it/).waitFor()
      await page.getByRole('checkbox', { name: 'Select Ada' }).click()
      await page.getByRole('button', { name: 'Send claim emails (1)' }).click()
      const ask = page.getByRole('alertdialog', { name: 'Send 1 claim email while applications are closed?' })
      await ask.getByRole('button', { name: 'Cancel' }).click(); await ask.waitFor({ state: 'hidden' })
      assert.deepEqual(await page.evaluate(() => window.calls), [], 'Cancel sends nothing')
      await page.getByRole('button', { name: 'Send claim emails (1)' }).click()
      await ask.getByRole('button', { name: 'Send anyway' }).click()
      await page.getByText('1 claim email on the way.').waitFor()
      assert.deepEqual(await page.evaluate(() => window.calls), [['send', ['i1'], true]])
      assert.deepEqual(errors, []); await page.close()
    }
  } finally { await browser?.close(); await new Promise(r => server.close(r)); fs.rmSync(tmp, { recursive: true, force: true }) }
})
