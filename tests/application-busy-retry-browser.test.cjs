// The real Apply form against a server that is busy (lib/busy-retry.ts), with Playwright's fake clock
// and a fixed Math.random so every backoff wait is advanced explicitly:
// - busy submits retry quietly with a calm pending state and an announced status; a normal submit
//   does no extra read
// - a lost response then "already submitted" ends submitted with exactly one server re-read
// - non-busy refusals, "already submitted" on the first attempt, and on a draft are shown at once
// - a sign-in change or sign-out seal in another tab stops retries with nothing more sent
// - Save draft's busy wording; the autosave flush and the submit share one label and one budget
// - budget exhaustion restores the form; unmount mid-wait keeps the local copy and sends nothing more
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { startFixture } = require('./helpers/application-writing-fixture.cjs')
let browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { await browser?.close() })

const BUSY = 'This is taking longer than usual. Try again in a moment.'
const count = (fixture, path) => fixture.writes.filter(w => w.path === path).length

async function open(fixture) {
  const context = await browser.newContext({ reducedMotion: 'reduce' }), page = await context.newPage(), errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => { Math.random = () => 0.5 })
  await page.clock.install()
  await page.goto(fixture.url)
  await page.locator('#answer-team').waitFor()
  // Fake time stands still from here: each backoff wait runs only when the test advances it.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
  return { context, page, errors }
}
async function openSubmit(fixture) {
  const opened = await open(fixture)
  await opened.page.locator('#answer-team').selectOption('Community')
  await opened.page.getByRole('button', { name: 'Review & submit', exact: true }).click()
  await opened.page.getByRole('dialog').waitFor()
  return opened
}
/** The backoff before retry n with Math.random fixed at 0.5 (lib/busy-retry.ts busyRetryDelay). */
const wait = n => Math.max(250, Math.floor(0.5 * Math.min(20_000, 1500 * 2 ** (n - 1))))
/** Wait until `path` has been written `n` times, then run exactly the backoff before retry n. */
async function after_(fixture, page, path, n) {
  await expect.poll(() => count(fixture, path)).toBe(n)
  // Let the page receive the answer and schedule its wait (real time; fake time stays paused).
  await page.waitForTimeout(200)
  await page.clock.runFor(wait(n))
}
const submitButton = page => page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true })

test('busy twice, then accepted: quiet retries, busy label and live status, no extra read', async () => {
  const fixture = await startFixture({ submitPlan: ['busy', 'busy'] })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    const reads = fixture.reads()
    await submitButton(page).click()
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Busy. Still submitting…' })).toBeDisabled()
    await expect(page.getByRole('dialog').getByRole('status')).toHaveText('OutClass is busy. Still submitting; keep this page open.')
    await after_(fixture, page, '/submit', 1)
    await after_(fixture, page, '/submit', 2)
    await page.getByRole('region', { name: 'Submitted responses' }).waitFor()
    assert.equal(count(fixture, '/submit'), 3)
    assert.equal(await page.getByRole('alert').count(), 0, 'no error was shown')
    await page.clock.runFor(5_000)
    assert.equal(fixture.reads(), reads, 'a normal submit re-reads nothing')
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('a lost response then "already submitted": submitted, with exactly one server re-read', async () => {
  const fixture = await startFixture({ submitPlan: ['lost'] })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    const reads = fixture.reads()
    await submitButton(page).click()
    await after_(fixture, page, '/submit', 1)
    await page.getByRole('region', { name: 'Submitted responses' }).waitFor()
    assert.equal(count(fixture, '/submit'), 2, 'one commit whose response was lost, one retry refused as already submitted')
    await expect(page.getByText('Your application was submitted successfully.')).toBeVisible()
    await expect.poll(() => fixture.reads()).toBe(reads + 1)
    assert.equal(fixture.receiptReads(), 1, 'success came from reading the stored receipt, once')
    // Later re-renders (layout changes, time passing) do not read again.
    for (const width of [900, 1200, 1000]) { await page.setViewportSize({ width, height: 800 }); await page.clock.runFor(3_000) }
    assert.equal(fixture.reads(), reads + 1)
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('a save whose receipt does not match is not called saved until a check finds a matching one', async () => {
  const fixture = await startFixture({ tamperReceipts: true })
  const { context, page, errors } = await open(fixture)
  try {
    await page.getByRole('button', { name: 'Save draft', exact: true }).click()
    await expect(page.getByText(/Checking save/)).toBeVisible()
    assert.equal(await page.getByText('Draft saved to your account.').count(), 0)
    // Still no match: the check says so and saves nothing.
    const writes = fixture.writes.length
    await page.getByRole('button', { name: 'Check again', exact: true }).click()
    await expect(page.getByText(/Still checking/)).toBeVisible()
    fixture.honest()
    await page.getByRole('button', { name: 'Check again', exact: true }).click()
    await expect(page.getByText('Draft saved to your account.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Check again', exact: true })).toHaveCount(0)
    assert.equal(fixture.writes.length, writes, 'checking again only reads')
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('refusals that are not busy are shown after one attempt: closed, already submitted on the first try', async () => {
  for (const [step, text] of [['refused', /Applications are closed for this club/], ['already', /already been submitted/]]) {
    const fixture = await startFixture({ submitPlan: [step] })
    const { context, page } = await openSubmit(fixture)
    try {
      const reads = fixture.reads()
      await submitButton(page).click()
      await expect(page.getByRole('alert')).toHaveText(text)
      await page.clock.runFor(30_000)
      assert.equal(count(fixture, '/submit'), 1, step)
      assert.equal(fixture.reads(), reads, 'no re-read without a confirmed earlier commit')
      assert.ok(await page.locator('textarea').count() > 0, 'the form and responses stay')
    } finally { await context.close(); await fixture.close() }
  }
})

test('a server error then a plain refusal shows "Checking submission" and the refusal, once the stored receipt does not match', async () => {
  const fixture = await startFixture({ submitPlan: ['error', 'refused'] })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    await submitButton(page).click()
    await after_(fixture, page, '/submit', 1)
    await expect(page.getByRole('alert')).toHaveText(/Applications are closed for this club/)
    assert.equal(count(fixture, '/submit'), 2)
    assert.equal(fixture.receiptReads(), 1, 'the stored receipt was read once before showing the refusal')
    await expect(page.getByText(/Checking submission/)).toBeVisible()
    assert.equal(await page.getByText('Application submitted.').count(), 0)
    assert.ok(await page.locator('textarea').count() > 0, 'the form and responses stay')
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('an autosave whose receipt does not match shows "Checking save", and Submit sends nothing until a check confirms it', async () => {
  const fixture = await startFixture({ tamperReceipts: true })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    // Leaving the field for the dialog flushed the autosave, and its receipt did not match.
    await expect(page.getByText(/Checking save/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Check again', exact: true })).toBeVisible()
    await submitButton(page).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText(/Checking save/)).toBeVisible()
    assert.equal(count(fixture, '/submit'), 0, 'no submit on top of an unconfirmed save')
    assert.equal(await page.getByText(/We couldn.t save your application/).count(), 0)
    fixture.honest()
    await page.getByRole('button', { name: 'Check again', exact: true }).click()
    await expect(page.getByText('Draft saved to your account.')).toBeVisible()
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('a token refresh for the same account mid-retry does not stop it: the submit continues and succeeds', async () => {
  const fixture = await startFixture({ submitPlan: ['busy', 'busy'] })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    await submitButton(page).click()
    await expect.poll(() => count(fixture, '/submit')).toBe(1)
    // TOKEN_REFRESHED: a new auth epoch, same user.
    await page.evaluate(() => { window.__authority = {} })
    await after_(fixture, page, '/submit', 1)
    await after_(fixture, page, '/submit', 2)
    await page.getByRole('region', { name: 'Submitted responses' }).waitFor()
    assert.equal(count(fixture, '/submit'), 3)
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('another account signing in, a sign-out, or a sealed page stops the retries: exactly one submit is sent', async () => {
  const changes = [['different user', () => { window.__sessionUser = 'someone-else' }], ['signed out', () => { window.__sessionUser = null }], ['sealed', () => window.__seal()]]
  for (const [label, change] of changes) {
    const fixture = await startFixture({ submitPlan: ['busy', 'busy', 'busy'] })
    const { context, page, errors } = await openSubmit(fixture)
    try {
      await submitButton(page).click()
      await expect.poll(() => count(fixture, '/submit')).toBe(1)
      await page.evaluate(change)
      await page.waitForTimeout(200)
      await page.clock.runFor(60_000)
      await expect(page.getByRole('alert')).toHaveText(/Your sign-in changed, so this wasn’t sent/)
      assert.equal(count(fixture, '/submit'), 1, label)
      assert.ok(await page.locator('textarea').count() > 0)
      assert.deepEqual(errors, [])
    } finally { await context.close(); await fixture.close() }
  }
})

test('Save draft while busy says so, then confirms the save', async () => {
  const fixture = await startFixture({ savePlan: ['busy'] })
  const { context, page } = await open(fixture)
  try {
    await page.getByRole('button', { name: 'Save draft', exact: true }).click()
    await expect(page.getByText('Busy. Still saving…')).toBeVisible()
    await after_(fixture, page, '/save', 1)
    await expect(page.getByText('Draft saved to your account.')).toBeVisible()
    assert.equal(count(fixture, '/save'), 2)
  } finally { await context.close(); await fixture.close() }
})

test('a draft retry refused as "already submitted" (another tab submitted) is shown, not treated as saved', async () => {
  const fixture = await startFixture({ savePlan: ['busy-elsewhere'] })
  const { context, page } = await open(fixture)
  try {
    await page.getByRole('button', { name: 'Save draft', exact: true }).click()
    await after_(fixture, page, '/save', 1)
    await expect(page.getByRole('alert')).toHaveText(/already been submitted/)
    assert.equal(await page.getByText('Draft saved to your account.').count(), 0)
  } finally { await context.close(); await fixture.close() }
})

test('the autosave flush before a submit shows the busy label and shares the submit\'s 150 s budget', async () => {
  const fixture = await startFixture({ savePlan: Array(40).fill('busy') })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    // Leaving the field for the dialog already flushed the autosave once (busy): it is waiting to retry.
    await expect.poll(() => count(fixture, '/save')).toBe(1)
    const started = await page.evaluate(() => Date.now())
    await submitButton(page).click()
    await after_(fixture, page, '/save', 1)
    // The flush's retries now carry the submit's busy label.
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Busy. Still submitting…' })).toBeVisible()
    for (let n = 2; n < 40 && !(await page.getByRole('alert').count()); n++) await after_(fixture, page, '/save', n)
    await expect(page.getByRole('alert')).toHaveText(new RegExp(BUSY.replace(/\./g, '\\.')))
    // One budget for flush and submit together: the last save went out within 150 s of fake time,
    // and one more wait would have passed it. The loop advances one extra wait after giving up only
    // when the alert was not yet shown at its check, so either elapsed value is correct.
    const sent = count(fixture, '/save')
    const spent = Array.from({ length: sent - 1 }, (_, i) => wait(i + 1)).reduce((a, b) => a + b, 0)
    assert.ok(spent <= 150_000 && spent + wait(sent) > 150_000, `${sent} saves over ${spent} ms`)
    const elapsed = await page.evaluate(start => Date.now() - start, started)
    assert.ok(elapsed === spent || elapsed === spent + wait(sent), `elapsed ${elapsed} ms after ${sent} saves`)
    assert.equal(count(fixture, '/submit'), 0, 'the submit never started on top of a spent budget')
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('budget exhaustion on submit: busy wording, controls back, answers kept, busy label gone', async () => {
  const fixture = await startFixture({ submitPlan: Array(40).fill('busy') })
  const { context, page, errors } = await openSubmit(fixture)
  try {
    await submitButton(page).click()
    for (let n = 1; n < 40 && !(await page.getByRole('alert').count()); n++) await after_(fixture, page, '/submit', n)
    await expect(page.getByRole('alert')).toHaveText(BUSY)
    // Waits 750, 1500, 3000, 6000 ms then 10 s each: 18 attempts fit in 150 s, a 19th would not.
    assert.equal(count(fixture, '/submit'), 18)
    await expect(page.getByRole('button', { name: 'Review & submit', exact: true })).toBeEnabled()
    await expect(page.locator('#answer-team')).toHaveValue('Community')
    await expect(page.locator('#answer-essay')).toHaveValue('I enjoy bringing curious people together.')
    assert.equal(await page.getByText(/Busy\. Still/).count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})

test('unmount while an autosave waits to retry: nothing more is sent, the local copy stays, no error', async () => {
  const fixture = await startFixture({ savePlan: ['busy', 'busy', 'busy'] })
  const { context, page, errors } = await open(fixture)
  try {
    await page.locator('#answer-essay').fill('Changed while the server was busy.')
    await page.clock.runFor(1_000) // the autosave delay
    await expect.poll(() => count(fixture, '/save')).toBe(1)
    await page.evaluate(() => window.__unmount())
    await page.clock.runFor(60_000)
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(count(fixture, '/save'), 1, 'no retry after the form went away')
    const copies = await page.evaluate(() => [localStorage, sessionStorage].flatMap(s => Object.keys(s).filter(k => k.startsWith('outclass:autosave:v2:')).map(k => s.getItem(k))))
    assert.ok(copies.some(copy => copy.includes('Changed while the server was busy.')), 'the unsaved copy is kept for recovery')
    assert.deepEqual(errors, [])
  } finally { await context.close(); await fixture.close() }
})
