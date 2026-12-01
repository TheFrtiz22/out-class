// The real Apply form against a server that is busy (lib/busy-retry.ts): the submit retries quietly
// with a calm pending state and an announced status, a lost response followed by "already submitted"
// ends in the normal submitted state re-read from the server, and a non-busy refusal is shown at once.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { startFixture } = require('./helpers/application-writing-fixture.cjs')
let browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { await browser?.close() })

async function openSubmit(fixture) {
  const context = await browser.newContext({ reducedMotion: 'reduce' }), page = await context.newPage(), errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(fixture.url)
  await page.locator('#answer-team').waitFor()
  await page.locator('#answer-team').selectOption('Community')
  await page.getByRole('button', { name: 'Review & submit', exact: true }).click()
  await page.getByRole('dialog').waitFor()
  return { context, page, errors }
}

test('busy twice, then accepted: the submit retries quietly and ends submitted', async () => {
  const fixture = await startFixture({ submitPlan: ['busy', 'busy'] })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    const submit = page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true })
    await submit.click()
    // The pending state says it is still working; the dialog's own live region announces it.
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Busy. Still submitting…' })).toBeDisabled()
    await expect(page.getByRole('dialog').getByRole('status')).toHaveText(/OutClass is busy\. Your application is still being submitted/)
    await page.getByRole('region', { name: 'Submitted responses' }).waitFor({ timeout: 20_000 })
    assert.equal(fixture.writes.filter(w => w.path === '/submit').length, 3)
    assert.equal(await page.getByRole('alert').count(), 0, 'no error was shown')
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('a lost response then "already submitted": the earlier attempt counts and the server state is shown', async () => {
  const fixture = await startFixture({ submitPlan: ['lost'] })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    await page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true }).click()
    await page.getByRole('region', { name: 'Submitted responses' }).waitFor({ timeout: 20_000 })
    assert.equal(fixture.writes.filter(w => w.path === '/submit').length, 2, 'one commit whose response was lost, one retry refused as already submitted')
    assert.equal(await page.getByRole('alert').count(), 0)
    await expect(page.getByText('Your application was submitted successfully.')).toBeVisible()
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('a non-busy refusal is shown at once and never retried', async () => {
  const fixture = await startFixture({ submitPlan: ['refused'] })
  const { context, page } = await openSubmit(fixture)
  try {
    await page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true }).click()
    await expect(page.getByRole('alert')).toHaveText(/Applications are closed for this club/)
    assert.equal(fixture.writes.filter(w => w.path === '/submit').length, 1)
    assert.equal(await page.locator('textarea').count() > 0, true, 'the form and responses stay')
  } finally { await context.close(); await fixture.close() }
})
