// Application form changes, through the real stack: local Supabase Auth, PostgreSQL with every
// migration, the production build's Server Actions and a phone-sized Chromium.
//
// The contract:
// - When the club rewords a question this draft already answered, the form shows the earlier
//   question, the student's answer and the new question, and does not submit until the student
//   says they have reviewed the change.
// - A save made from a page opened before the form changed is refused with nothing written; the
//   page says so, keeps the typed text on the device and offers a reload to compare.
//
// The reword is made the way the application builder makes it (actions/club-settings.ts): the
// answered question is archived and a replacement that names it takes its place.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { PrismaClient } = require('@prisma/client')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { Actor, readConfig, randomUUID } = require('./helpers/onboarding-e2e.cjs')

const filename = process.env.OUTCLASS_ONBOARDING_E2E_CONFIG
const skip = !filename
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, reducedMotion: 'reduce' }
const EARLIER = 'Why do you want to join?'
const REWORDED = 'What would you change about our club?'
const ANSWER = 'I like the people and the projects.'

let config, db, browser, student, suffix
before(async () => {
  if (skip) return
  config = readConfig(filename)
  db = new PrismaClient({ datasourceUrl: config.status.DB_URL })
  browser = await chromium.launch({ headless: true })
  suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  student = new Actor(config)
  await student.signUp('Form Change Student', 'fstudent' + suffix, 2028)
  await student.profile('Form Change Student', 2028)
  await student.action('actions/tutorials.ts', 'saveTutorial', [{ experience: 'student', action: 'skip', step: 0 }])
})
after(async () => { await browser?.close(); await db?.$disconnect() })

let clubs = 0
/** A fresh open club with one essay question and a saved draft that answers it. */
async function clubWithDraft() {
  const n = ++clubs
  const club = await db.club.create({ data: { slug: `form-change-${suffix}-${n}`, name: `Form Change Club ${n}`, category: 'Academic', color: '#142D45', tagline: 'Disposable local test', description: 'Local fixture for form changes.', applicationOpen: true, claimedAt: new Date() } })
  await db.pipelineRound.create({ data: { clubId: club.id, name: 'Application Review', type: 'APPLICATION_REVIEW', order: 0 } })
  const question = await db.applicationQuestion.create({ data: { clubId: club.id, prompt: EARLIER, type: 'ESSAY', required: true, wordLimit: null, order: 0 } })
  const draft = await student.action('actions/applications.ts', 'saveApplicationDraft', [{ clubId: club.id, answers: [{ questionId: question.id, response: ANSWER }] }])
  return { club, question, applicationId: draft.applicationId }
}
/** Rewords the answered question as the application builder does: archive it, add a replacement. */
async function reword(question) {
  return db.$transaction(async tx => {
    await tx.applicationQuestion.update({ where: { id: question.id }, data: { archivedAt: new Date() } })
    return tx.applicationQuestion.create({ data: { clubId: question.clubId, prompt: REWORDED, type: 'ESSAY', required: true, wordLimit: null, order: 0, replacesId: question.id } })
  })
}
const stored = applicationId => db.applicationAnswer.findMany({ where: { applicationId }, select: { questionId: true, response: true }, orderBy: { questionId: 'asc' } })

async function phone(applicationId, prompt) {
  const context = await browser.newContext(PHONE)
  await context.addCookies([...student.cookies].map(([name, value]) => ({ name, value, url: config.appUrl })))
  const page = await context.newPage()
  await page.goto(`${config.appUrl}/?workspace=student&view=tracker&section=applications&applicationId=${applicationId}`)
  await page.getByRole('textbox', { name: prompt, exact: true }).waitFor()
  return { context, page }
}

test('a reworded question shows the earlier question and answer, and submit waits for review', { skip, timeout: 120_000 }, async () => {
  const { question, applicationId } = await clubWithDraft()
  const replacement = await reword(question)
  const { context, page } = await phone(applicationId, REWORDED)
  try {
    const changes = page.locator('[data-form-changes]')
    await expect(changes).toBeVisible()
    await expect(changes.locator('[data-form-change]')).toHaveCount(1)
    await expect(changes).toContainText(`Earlier question: ${EARLIER}`)
    await expect(changes).toContainText(`Your answer: ${ANSWER}`)
    await expect(changes).toContainText(`New question: ${REWORDED}`)

    // Submitting before the review is refused on the page, and nothing changes in the database.
    await page.getByRole('button', { name: 'Review & submit', exact: true }).click()
    await expect(page.getByText('Review the questions that changed before you submit.')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    assert.equal((await db.application.findUniqueOrThrow({ where: { id: applicationId } })).status, 'DRAFTING')

    // The student starts from the earlier answer, marks the change reviewed and submits.
    await changes.getByRole('button', { name: 'Start from my earlier answer', exact: true }).click()
    await expect(page.getByRole('textbox', { name: REWORDED, exact: true })).toHaveValue(ANSWER)
    await changes.getByRole('checkbox', { name: /reviewed the changed question/ }).check()
    await page.getByRole('button', { name: 'Review & submit', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true }).click()
    await expect(page.getByText(/submitted successfully|Application submitted\./i).first()).toBeVisible({ timeout: 30_000 })

    const application = await db.application.findUniqueOrThrow({ where: { id: applicationId } })
    assert.equal(application.status, 'SUBMITTED')
    assert.match(application.formVersion ?? '', /^fv1:[0-9a-f]{64}$/, 'the submission records the form version it was made against')
    assert.deepEqual((await stored(applicationId)).find(a => a.questionId === replacement.id), { questionId: replacement.id, response: ANSWER })
    // The earlier question keeps its wording for anyone reading the earlier answer.
    assert.equal((await db.applicationQuestion.findUniqueOrThrow({ where: { id: question.id } })).prompt, EARLIER)
  } finally { await context.close() }
})

test('a save from a page opened before the form changed is refused, kept on the device and offers a reload', { skip, timeout: 120_000 }, async () => {
  const { question, applicationId } = await clubWithDraft()
  const { context, page } = await phone(applicationId, EARLIER)
  try {
    const before = await stored(applicationId)
    await reword(question)
    const typed = `${ANSWER} Edited after the change.`
    await page.getByRole('textbox', { name: EARLIER, exact: true }).fill(typed)
    await page.getByRole('button', { name: /^Save draft$/ }).click()
    await expect(page.getByText(/form changed while you were working/i).first()).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Reload to compare', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Review & submit', exact: true })).toBeDisabled()
    assert.deepEqual(await stored(applicationId), before, 'nothing was written under the old wording')
    assert.ok(await page.evaluate(t => [localStorage, sessionStorage].some(s => Object.keys(s).some(k => (s.getItem(k) || '').includes(t))), typed), 'the typed text is kept on this device')

    await page.getByRole('button', { name: 'Reload to compare', exact: true }).click()
    await page.getByRole('textbox', { name: REWORDED, exact: true }).waitFor()
    await expect(page.locator('[data-form-changes]')).toContainText(`Earlier question: ${EARLIER}`)
    // What the student typed after the refusal is kept on the device and is what the comparison shows.
    await expect(page.locator('[data-form-changes]')).toContainText(`Your answer: ${typed}`)

    // Starting from that answer moves it into the reworded question, it stays there, and it is saved.
    await page.getByRole('button', { name: 'Start from my earlier answer', exact: true }).click()
    const field = page.getByRole('textbox', { name: REWORDED, exact: true })
    await expect(field).toHaveValue(typed)
    await page.waitForTimeout(2_000)
    await expect(field).toHaveValue(typed)
    await expect.poll(async () => (await stored(applicationId)).find(a => a.questionId !== question.id)?.response, { timeout: 30_000 }).toBe(typed)
  } finally { await context.close() }
})
