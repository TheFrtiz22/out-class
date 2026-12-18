// Real browser: Decide › Send with one current and one out-of-date saved decision (the applicant was moved to
// another round after a Hold was saved). The out-of-date row is labelled, unticked and cannot be ticked;
// "Send all" counts and sends only the current one.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { chromium } = require('playwright')
const { bundle } = require('./helpers/browser-bundle.cjs')

const row = (id, applicant, stale) => ({ id: `staged-${id}`, applicationId: id, outcome: 'HOLD', targetStatus: 'IN_REVIEW', targetRoundId: null, expectedStatus: 'IN_REVIEW', expectedRoundId: 'round-1', stale,
  stagedBy: 'You', stagedByMe: true, createdAt: '2026-12-18T15:00:00.000Z', applicant, roundName: stale ? 'Interview' : 'Application review', targetRoundName: null })

test('browser: an out-of-date saved decision is labelled, unticked and left out of Send all', { timeout: 120000 }, async t => {
  const mocks = {
    '@/contexts/auth-context': `const auth={readAuthority:{},isReadAuthorityCurrent:()=>true,user:{id:'owner'}};exports.useAuth=()=>auth;`,
    '@/contexts/demo-context': `const demo={isDemoEnabled:false,ready:true};exports.useDemoMode=()=>demo;`,
    '@/lib/workspace-api': `exports.listStagedDecisions=async()=>window.__staged;exports.sendStagedDecisions=async input=>{window.__sent.push(input.applicationIds);window.__staged=window.__staged.filter(row=>!input.applicationIds.includes(row.applicationId));return{sent:input.applicationIds.length,stale:[]}};exports.stageDecision=async()=>{throw Error('not used')};exports.clearStagedDecision=async()=>({cleared:1});`,
  }
  const entry = `import React from'react';import{createRoot}from'react-dom/client';import{StagedDecisionsPanel}from'@/components/applicant-review/staged-decisions-panel';createRoot(document.getElementById('root')).render(<StagedDecisionsPanel clubId="club" roundId={window.__round}/>)`
  const js = bundle(entry, mocks), css = fs.readFileSync('components/applicant-review/applicant-review.css', 'utf8')
  const browser = await chromium.launch(); t.after(() => browser.close())
  const open = async (staged, round) => {
    const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(String(error)))
    await page.setContent(`<meta charset="utf-8"><style>${css}</style><div id="root"></div><script>window.__staged=${JSON.stringify(staged)};window.__sent=[];window.__round=${JSON.stringify(round ?? null)}||undefined</script>`)
    await page.addScriptTag({ content: js })
    await page.getByRole('heading', { name: 'Decisions to send' }).waitFor()
    return { page, errors }
  }

  // Both rows were saved in round-1; Blake was then moved, so only Avery's decision will go.
  const { page, errors } = await open([row('avery', 'Avery Example', false), row('blake', 'Blake Example', true)], 'round-1')
  const fresh = page.getByRole('checkbox', { name: 'Send decision for Avery Example' }), old = page.getByRole('checkbox', { name: 'Send decision for Blake Example' })
  await fresh.waitFor()
  assert.equal(await fresh.isChecked(), true)
  assert.equal(await old.isChecked(), false, 'the out-of-date decision is not ticked')
  assert.equal(await old.isDisabled(), true, 'and cannot be ticked')
  assert.equal(await page.getByTestId('staged-out-of-date').innerText(), 'Out of date: Hold')
  assert.equal(await page.getByTestId('staged-out-of-date').count(), 1)
  assert.equal(await page.getByRole('region', { name: 'Hold, 1' }).count(), 1, 'the Hold group counts only what will be sent')
  assert.equal(await page.getByRole('region', { name: 'Out of date, 1' }).count(), 1)
  const send = page.getByRole('button', { name: 'Send all 1' })
  assert.equal(await send.isEnabled(), true)
  // Unticking and re-ticking the current row never brings the out-of-date one along.
  await fresh.uncheck()
  assert.equal(await page.getByRole('button', { name: 'Send 0 selected' }).isDisabled(), true)
  await fresh.check()
  await send.click()
  await page.getByRole('heading', { name: 'Send 1 decision?' }).waitFor()
  await page.getByRole('button', { name: 'Send now' }).click()
  await page.waitForFunction(() => window.__sent.length === 1)
  assert.deepEqual(await page.evaluate(() => window.__sent), [['avery']], 'only the current decision is sent')
  // The out-of-date one stays, can still be removed, and there is nothing left to send.
  await fresh.waitFor({ state: 'detached' })
  assert.equal(await page.getByRole('button', { name: /^Send/ }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Remove' }).isEnabled(), true)
  assert.deepEqual(errors, [])

  // Nine current decisions and one out of date: "Send all 9".
  const many = await open([...Array.from({ length: 9 }, (_, i) => row(`a${i}`, `Applicant ${i}`, false)), row('blake', 'Blake Example', true)])
  await many.page.getByRole('button', { name: 'Send all 9' }).waitFor()
  assert.deepEqual(many.errors, [])
})
