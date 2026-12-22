// Application deadlines follow the server's clock, through the real stack: local Supabase Auth,
// PostgreSQL with every migration, the production build and a phone-sized Chromium whose clock is
// set 6 minutes fast or slow. Only the page's clock is changed; the server and database run as is.
//
// The contract:
// - The form, the draft card and the deadline line judge open or closed by the server's clock, so a
//   phone 6 minutes fast can still submit before the real deadline, and a phone 6 minutes slow sees
//   applications closed after it.
// - The server decides at the boundary: a submit that reaches it after closing is refused, the draft
//   is kept and the form says applications are closed.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { PrismaClient } = require('@prisma/client')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { Actor, readConfig, randomUUID } = require('./helpers/onboarding-e2e.cjs')

const filename = process.env.OUTCLASS_ONBOARDING_E2E_CONFIG
const skip = !filename
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, reducedMotion: 'reduce' }
const MINUTE = 60_000
const CLOSED = /Applications are closed/i
const SUCCESS = /submitted successfully|Application submitted\./i

let config, db, browser, student, suffix
before(async () => {
  if (skip) return
  config = readConfig(filename)
  db = new PrismaClient({ datasourceUrl: config.status.DB_URL })
  browser = await chromium.launch({ headless: true })
  suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  student = new Actor(config)
  await student.signUp('Deadline Student', 'dstudent' + suffix, 2028)
  await student.profile('Deadline Student', 2028)
  await student.action('actions/tutorials.ts', 'saveTutorial', [{ experience: 'student', action: 'skip', step: 0 }])
})
after(async () => { await browser?.close(); await db?.$disconnect() })

let clubs = 0
/** A club open until `deadline` (server clock) with one required essay, and this student's saved draft for it. */
async function clubClosingAt(deadline) {
  const n = ++clubs
  const name = `Deadline Club ${suffix} ${n}`
  const club = await db.club.create({ data: { slug: `deadline-${suffix}-${n}`, name, category: 'Academic', color: '#142D45', tagline: 'Disposable local test', description: 'Local fixture for deadline clocks.', applicationOpen: true, applicationDeadline: new Date(deadline), claimedAt: new Date() } })
  await db.pipelineRound.create({ data: { clubId: club.id, name: 'Application Review', type: 'APPLICATION_REVIEW', order: 0 } })
  const question = await db.applicationQuestion.create({ data: { clubId: club.id, prompt: 'Deadline question', type: 'ESSAY', required: true, wordLimit: null, order: 0 } })
  // Saved while the server still has the club open (a draft saves after closing too).
  const draft = await student.action('actions/applications.ts', 'saveApplicationDraft', [{ clubId: club.id, answers: [{ questionId: question.id, response: 'My saved answer.' }] }])
  return { club, name, question, applicationId: draft.applicationId }
}

/** A phone whose clock reads `skewMinutes` ahead of (positive) or behind (negative) the server. */
async function phone(skewMinutes) {
  const context = await browser.newContext(PHONE)
  await context.addCookies([...student.cookies].map(([name, value]) => ({ name, value, url: config.appUrl })))
  const page = await context.newPage()
  await page.clock.setSystemTime(new Date(Date.now() + skewMinutes * MINUTE))
  return { context, page }
}
const openApplication = async (page, applicationId) => {
  await page.goto(`${config.appUrl}/?workspace=student&view=tracker&section=applications&applicationId=${applicationId}`)
  await page.getByRole('textbox', { name: 'Deadline question', exact: true }).waitFor()
}
const submitButton = page => page.getByRole('button', { name: 'Review & submit', exact: true })
const status = async applicationId => (await db.application.findUnique({ where: { id: applicationId } })).status

test('a phone 6 minutes fast can still submit before the server\'s deadline', { skip, timeout: 180000 }, async () => {
  // The server has 3 minutes left; this phone believes the deadline passed 3 minutes ago.
  const f = await clubClosingAt(Date.now() + 3 * MINUTE)
  const { context, page } = await phone(6)
  try {
    await page.goto(`${config.appUrl}/?workspace=student&view=tracker&section=applications`)
    const card = page.locator('li', { hasText: f.name })
    await card.waitFor()
    // The drafts list renders in the browser (read after hydration), so this is the client's judgment.
    await expect(card).not.toContainText('Applications closed')

    await openApplication(page, f.applicationId)
    // Judged by the server's clock (with no server time seen the form would stay open on any device).
    await expect(page.locator('form[data-deadline-clock]')).toHaveAttribute('data-deadline-clock', 'server')
    await expect(page.getByText(CLOSED)).toHaveCount(0)
    await expect(submitButton(page)).toBeEnabled()
    await submitButton(page).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true }).click()
    await expect(page.getByText(SUCCESS).first()).toBeVisible({ timeout: 30000 })
    assert.equal(await status(f.applicationId), 'SUBMITTED')
  } finally { await context.close() }
})

test('a phone 6 minutes slow sees applications closed once the server\'s deadline has passed', { skip, timeout: 180000 }, async () => {
  // The server closed 3 minutes ago; this phone believes 3 minutes are left.
  const f = await clubClosingAt(Date.now() + 20_000)
  await db.club.update({ where: { id: f.club.id }, data: { applicationDeadline: new Date(Date.now() - 3 * MINUTE) } })
  const { context, page } = await phone(-6)
  try {
    await page.goto(`${config.appUrl}/?workspace=student&view=tracker&section=applications`)
    const card = page.locator('li', { hasText: f.name })
    await card.waitFor()
    await expect(card).toContainText('Applications closed')

    await openApplication(page, f.applicationId)
    await expect(page.locator('form[data-deadline-clock]')).toHaveAttribute('data-deadline-clock', 'server')
    await expect(page.getByText(CLOSED).first()).toBeVisible()
    await expect(submitButton(page)).toBeDisabled()
    assert.equal(await status(f.applicationId), 'DRAFTING')
  } finally { await context.close() }
})

test('the server decides at the deadline: a submit that reaches it after closing is refused and the draft kept', { skip, timeout: 180000 }, async () => {
  // Opened with a few seconds left on a phone whose clock agrees with the server, then submitted after closing.
  const f = await clubClosingAt(Date.now() + 60 * MINUTE)
  const { context, page } = await phone(0)
  try {
    await openApplication(page, f.applicationId)
    await expect(submitButton(page)).toBeEnabled()
    await db.club.update({ where: { id: f.club.id }, data: { applicationDeadline: new Date(Date.now() + 2000) } })
    await new Promise(resolve => setTimeout(resolve, 3000))
    await submitButton(page).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true }).click()
    await expect(page.getByText(CLOSED).first()).toBeVisible({ timeout: 30000 })
    await expect(page.getByText(SUCCESS)).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: 'Deadline question', exact: true })).toHaveValue('My saved answer.')
    assert.equal(await status(f.applicationId), 'DRAFTING')
  } finally { await context.close() }
})
