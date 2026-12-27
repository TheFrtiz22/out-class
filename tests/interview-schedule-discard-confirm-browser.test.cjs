// Real browser, real ConfirmProvider and ActionWorkflow: Discard on a pending interview schedule asks first.
// Cancel (or Esc) changes nothing and keeps the review open; only "Discard schedule" calls the server, once.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), http = require('node:http')
const { chromium } = require('playwright'), { bundle } = require('./helpers/browser-bundle.cjs')

test('pending interview schedule: Discard asks "Discard this schedule?" first; Cancel keeps it, confirming discards once', { timeout: 120000 }, async () => {
  const js = bundle(`import React from'react';import{createRoot}from'react-dom/client';import{PendingInterviewSchedule}from'@/components/interview-schedule-importer';
  window.calls=[];window.changed=0;
  createRoot(document.getElementById('root')).render(<PendingInterviewSchedule clubId="club" onChanged={()=>{window.changed++}}/>);`, {
    '@/actions/interview-schedule': `const ok=data=>({$action:'outclass.action/v1',ok:true,data});
   const row={rowNumber:2,status:'READY',message:'',warnings:[],applicationId:'a',applicant:'Ada Lee',when:'Mon, Feb 4, 6:00 PM EST – 6:30 PM',room:'Room A',interviewers:['Ivy Test'],plan:{}};
   let pending={id:'import-1',filename:'schedule.csv',uploadedBy:'Manager Test',uploadedAt:'2030-02-01T15:00:00.000Z',approvesPanels:true,leavesPanelsWaiting:false,rows:[row],summary:{ready:1,moves:0,unchanged:0,problems:0},planKey:'k',timezone:'America/New_York'};
   exports.getPendingInterviewSchedule=async()=>ok(pending);
   exports.discardInterviewSchedule=async input=>{window.calls.push(input);if(window.hold)await new Promise(r=>window.release=r);pending=null;return ok({discarded:true})};
   for(const name of ['previewInterviewSchedule','saveInterviewSchedule','approveInterviewSchedule'])exports[name]=async()=>{throw Error('Not in this fixture')}`,
  })
  const server = http.createServer((_q, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html lang="en"><meta charset="utf-8"><title>Schedule</title><div id="root"></div><script>' + js + '</script>') })
  await new Promise(r => server.listen(0, '127.0.0.1', r)); let browser
  try {
    browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) })
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })).newPage(), errors = []
    page.on('pageerror', e => errors.push(e.message))
    const base = 'http://127.0.0.1:' + server.address().port
    await page.route('**/*', r => new URL(r.request().url()).origin === base ? r.continue() : r.abort())
    await page.goto(base)
    const calls = () => page.evaluate(() => window.calls)
    const notice = page.getByText('Interview schedule waiting for approval')
    const review = page.getByRole('dialog', { name: 'Approve new times' })
    const ask = page.getByRole('alertdialog', { name: 'Discard this schedule?' })
    const discard = review.getByRole('button', { name: 'Discard', exact: true })
    await notice.waitFor()
    await page.getByRole('button', { name: 'Review' }).click()
    await discard.waitFor()

    // Discard asks first, in the owner's words, and starts on the safe button. Nothing is sent yet.
    await discard.click(); await ask.waitFor()
    assert.equal(await page.evaluate(() => document.getElementById(document.querySelector('[role=alertdialog]').getAttribute('aria-describedby')).textContent), 'Nothing in it will be booked.')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel')
    assert.equal(await ask.getByRole('button', { name: 'Discard schedule' }).getAttribute('data-variant'), 'destructive')
    assert.deepEqual(await calls(), [])

    // Cancel, then Esc: the schedule is still waiting, the review is still open, nothing was sent.
    await ask.getByRole('button', { name: 'Cancel' }).click(); await ask.waitFor({ state: 'detached' })
    assert.equal(await review.isVisible(), true, 'Cancel keeps the review open')
    await discard.click(); await ask.waitFor()
    await page.keyboard.press('Escape'); await ask.waitFor({ state: 'detached' })
    assert.equal(await review.isVisible(), true, 'Esc closes only the question')
    assert.equal(await review.getByText('Ada Lee').isVisible(), true)
    assert.deepEqual([await calls(), await page.evaluate(() => window.changed)], [[], 0])
    assert.equal(await review.getByRole('button', { name: 'Approve 1 new time' }).isEnabled(), true, 'cancelling leaves the review usable')

    // Confirming discards once (a second press while it runs does nothing), closes the review and clears the notice.
    await page.evaluate(() => { window.hold = true })
    await discard.click(); await ask.waitFor()
    await ask.getByRole('button', { name: 'Discard schedule' }).click(); await ask.waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.calls.length === 1)
    assert.equal(await discard.isDisabled(), true, 'Discard is disabled while it runs')
    await page.evaluate(() => { window.hold = false; window.release() })
    await notice.waitFor({ state: 'detached' })
    await review.waitFor({ state: 'detached' })
    assert.deepEqual([await calls(), await page.evaluate(() => window.changed)], [[{ clubId: 'club', importId: 'import-1' }], 1])
    assert.deepEqual(errors, [])
  } finally { await browser?.close(); await new Promise(r => server.close(r)) }
})
