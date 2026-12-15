// Application receipts, through the real stack: local Supabase Auth, PostgreSQL with every
// migration, the production build's Server Actions and a phone-sized Chromium.
//
// Contract under test (written before the implementation, so these fail until it lands):
// - saveApplicationDraft and submitApplication return `receipt`: { submissionId, serverTime, digest },
//   where digest is "sha256:" + hex SHA-256 of the stored answers' key (lib/student-applications.ts
//   applicationAnswersKey, the same form the mobile app already sends as `sha256:`).
// - The form reports a submission as done only when a receipt's digest matches the answers on the
//   screen. Otherwise it shows "Checking submission" and keeps the local copy.
// - No retry starts after its deadline, however long the device was asleep.
// - A draft as long as the form allows (three 100,000-character answers) saves and submits.
//
// Faults are injected only on the network between the page and the real server (a request that
// never leaves, a response that never arrives). Nothing on the server or in the database is mocked.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { PrismaClient } = require('@prisma/client')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { Actor, readConfig, randomUUID, actionSourceMatches } = require('./helpers/onboarding-e2e.cjs')

const filename = process.env.OUTCLASS_ONBOARDING_E2E_CONFIG
const skip = !filename
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, reducedMotion: 'reduce' }
/** lib/busy-retry.ts BUSY_RETRY_POLICY.budgetMs. */
const BUDGET_MS = 150_000
/** The backoff before retry n with Math.random fixed at 0.5 (lib/busy-retry.ts busyRetryDelay). */
const wait = n => Math.max(250, Math.floor(0.5 * Math.min(20_000, 1500 * 2 ** (n - 1))))
const SUCCESS = /submitted successfully|Application submitted\./i
const CHECKING = /Checking submission/i

/** lib/student-applications.ts applicationAnswersKey, so the test computes the digest independently. */
const answersKey = rows => JSON.stringify(rows.filter(a => a.response !== '').map(a => [a.questionId, a.response]).sort((a, b) => a[0].localeCompare(b[0])))
const digestOf = rows => 'sha256:' + createHash('sha256').update(answersKey(rows), 'utf8').digest('hex')

let config, db, browser, student, suffix, actionIds
before(async () => {
  if (skip) return
  config = readConfig(filename)
  db = new PrismaClient({ datasourceUrl: config.status.DB_URL })
  browser = await chromium.launch({ headless: true })
  suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  student = new Actor(config)
  await student.signUp('Receipt Student', 'rstudent' + suffix, 2028)
  await student.profile('Receipt Student', 2028)
  await student.action('actions/tutorials.ts', 'saveTutorial', [{ experience: 'student', action: 'skip', step: 0 }])
  const manifest = JSON.parse(fs.readFileSync(path.join(config.buildDir, 'server/server-reference-manifest.json')))
  const id = name => Object.entries(manifest.node).find(([, v]) => actionSourceMatches(v.filename, 'actions/applications.ts') && v.exportedName === name)?.[0]
  actionIds = { save: id('saveApplicationDraft'), submit: id('submitApplication') }
  assert.ok(actionIds.save && actionIds.submit, 'both application actions are in the production manifest')
})
after(async () => { await browser?.close(); await db?.$disconnect() })

let clubs = 0
/** A fresh open club (one application per student per club), with `essays` essay questions and no word limit. */
async function openClub(essays = 1) {
  const n = ++clubs
  const club = await db.club.create({ data: { slug: `receipt-${suffix}-${n}`, name: `Receipt Club ${n}`, category: 'Academic', color: '#142D45', tagline: 'Disposable local test', description: 'Local fixture for application receipts.', applicationOpen: true, claimedAt: new Date() } })
  await db.pipelineRound.create({ data: { clubId: club.id, name: 'Application Review', type: 'APPLICATION_REVIEW', order: 0 } })
  const questions = []
  for (let i = 0; i < essays; i++)
    questions.push(await db.applicationQuestion.create({ data: { clubId: club.id, prompt: `Receipt question ${i + 1}`, type: 'ESSAY', required: i === 0, wordLimit: null, order: i } }))
  const draft = await student.action('actions/applications.ts', 'saveApplicationDraft', [{ clubId: club.id, answers: [{ questionId: questions[0].id, response: 'First saved draft.' }] }])
  return { club, questions, applicationId: draft.applicationId }
}
const stored = applicationId => db.applicationAnswer.findMany({ where: { applicationId }, select: { questionId: true, response: true } })

/**
 * A phone-sized page on the application, with every Server Action call to the two application
 * actions passed through `plan(kind, n)` ("save" | "submit", n counted from 1 per kind):
 * "pass" sends it, "drop" never sends it (a network failure), "lose" sends it and drops the response.
 * `offline()` then fails every later request to the app, page reads included.
 */
async function phone(applicationId, { clock = false, plan = () => 'pass' } = {}) {
  const context = await browser.newContext(PHONE)
  await context.addCookies([...student.cookies].map(([name, value]) => ({ name, value, url: config.appUrl })))
  const counts = { save: 0, submit: 0 }, state = { offline: false }
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== new URL(config.appUrl).origin) return route.continue()
    const action = request.method() === 'POST' ? request.headers()['next-action'] : undefined
    const kind = action === actionIds.save ? 'save' : action === actionIds.submit ? 'submit' : null
    if (!kind) return state.offline && !url.pathname.startsWith('/_next/static/') ? route.abort('failed') : route.continue()
    const step = state.offline ? 'drop' : plan(kind, ++counts[kind])
    if (state.offline) counts[kind]++
    if (step === 'drop') return route.abort('failed')
    if (step === 'lose') { await route.fetch(); return route.abort('failed') }
    return route.continue()
  })
  const page = await context.newPage()
  if (clock) { await page.addInitScript(() => { Math.random = () => 0.5 }); await page.clock.install() }
  await page.goto(`${config.appUrl}/?workspace=student&view=tracker&section=applications&applicationId=${applicationId}`)
  await page.getByRole('textbox', { name: 'Receipt question 1', exact: true }).waitFor()
  // Fake time stands still from here: each backoff wait runs only when the test advances it.
  if (clock) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
  return { context, page, counts, offline: () => { state.offline = true } }
}
const answerBox = (page, n = 1) => page.getByRole('textbox', { name: `Receipt question ${n}`, exact: true })
async function submit(page) {
  await page.getByRole('button', { name: 'Review & submit', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Submit application', exact: true }).click()
}
/** The text is still kept on this device or in this tab (lib/autosave-store.ts), so nothing typed is lost. */
const keptLocally = (page, text) => page.evaluate(t => [localStorage, sessionStorage].some(s => Object.keys(s).some(k => (s.getItem(k) || '').includes(t))), text)

test('save and submit return a receipt: submission ID, server time and the stored answers digest', { skip, timeout: 120_000 }, async () => {
  const { club, questions, applicationId } = await openClub()
  const answers = [{ questionId: questions[0].id, response: 'Receipt contract answer.' }]
  for (const name of ['saveApplicationDraft', 'submitApplication']) {
    const result = await student.action('actions/applications.ts', name, [{ clubId: club.id, answers }])
    const [{ now }] = await db.$queryRaw`SELECT now() AS now`
    assert.equal(result.applicationId, applicationId)
    assert.ok(result.receipt, `${name} returns a receipt`)
    assert.equal(typeof result.receipt.submissionId, 'string')
    assert.ok(result.receipt.submissionId.length > 0)
    const serverTime = Date.parse(result.receipt.serverTime)
    assert.ok(Number.isFinite(serverTime) && Math.abs(serverTime - now.getTime()) < 60_000, `${name} receipt carries the server's time`)
    assert.equal(result.receipt.digest, digestOf(await stored(applicationId)), `${name} receipt digest matches what PostgreSQL stored`)
  }
})

test('a submit confirmed by another window with different answers is not shown as this submission', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  // The first submit from this window never reaches OutClass, so it waits to retry.
  const a = await phone(applicationId, { clock: true, plan: (kind, n) => kind === 'submit' && n === 1 ? 'drop' : 'pass' })
  const b = await phone(applicationId)
  try {
    await answerBox(a.page).fill('Answer typed in window A.')
    await submit(a.page)
    await expect.poll(() => a.counts.submit).toBe(1)
    // Meanwhile a second window of the same account submits different answers.
    await expect(answerBox(b.page)).toHaveValue('Answer typed in window A.')
    await answerBox(b.page).fill('Answer typed in window B.')
    await submit(b.page)
    await b.page.getByRole('region', { name: 'Submitted responses' }).waitFor()
    assert.equal((await stored(applicationId))[0].response, 'Answer typed in window B.')
    // Window A's retry now meets the other window's submission.
    await a.page.waitForTimeout(200)
    await a.page.clock.runFor(wait(1))
    await expect.poll(() => a.counts.submit).toBe(2)
    await expect(a.page.getByText(CHECKING)).toBeVisible({ timeout: 15_000 })
    await expect(a.page.getByText(SUCCESS)).toHaveCount(0)
    assert.ok(await keptLocally(a.page, 'Answer typed in window A.'), 'window A keeps its own answers locally')
  } finally { await a.context.close(); await b.context.close() }
})

test('a submit whose response is lost shows success only after a receipt matching these answers', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  const a = await phone(applicationId, { clock: true, plan: (kind, n) => kind === 'submit' && n === 1 ? 'lose' : 'pass' })
  const receipts = []
  a.page.on('response', async response => {
    const url = new URL(response.url())
    if (url.origin !== new URL(config.appUrl).origin || url.pathname.startsWith('/_next/static/')) return
    try { receipts.push(await response.text()) } catch { /* aborted or no body */ }
  })
  try {
    await answerBox(a.page).fill('Answer whose response is lost.')
    await submit(a.page)
    await expect.poll(() => a.counts.submit).toBe(1)
    // The commit happened; only its answer was lost on the way back.
    await expect.poll(async () => (await db.application.findUnique({ where: { id: applicationId } })).status).toBe('SUBMITTED')
    await a.page.waitForTimeout(200)
    await a.page.clock.runFor(wait(1))
    await expect(a.page.getByText(SUCCESS)).toBeVisible({ timeout: 15_000 })
    const digest = digestOf(await stored(applicationId))
    assert.ok(receipts.some(body => body.includes(digest)), 'the page received a receipt carrying the stored answers digest before showing success')
  } finally { await a.context.close() }
})

test('a lost response whose confirming re-read also fails shows "Checking submission" and keeps the local copy', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  let a
  a = await phone(applicationId, {
    clock: true,
    plan: (kind, n) => {
      if (kind !== 'submit') return 'pass'
      if (n === 1) return 'lose'
      // The retry gets its answer; every request after it (the confirming re-read) fails.
      setImmediate(() => a.offline())
      return 'pass'
    },
  })
  try {
    await answerBox(a.page).fill('Answer that cannot be confirmed yet.')
    await submit(a.page)
    await expect.poll(() => a.counts.submit).toBe(1)
    await a.page.waitForTimeout(200)
    await a.page.clock.runFor(wait(1))
    await expect.poll(() => a.counts.submit).toBeGreaterThanOrEqual(2)
    for (let n = 2; n <= 6; n++) { await a.page.waitForTimeout(200); await a.page.clock.runFor(wait(n)) }
    await expect(a.page.getByText(CHECKING)).toBeVisible({ timeout: 15_000 })
    await expect(a.page.getByText(SUCCESS)).toHaveCount(0)
    assert.ok(await keptLocally(a.page, 'Answer that cannot be confirmed yet.'), 'the local copy is kept until a receipt confirms it')
  } finally { await a.context.close() }
})

test('a save waiting to retry does not retry after its deadline when the device sleeps through the wait', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  const a = await phone(applicationId, { clock: true, plan: (kind, n) => kind === 'save' && n === 1 ? 'drop' : 'pass' })
  try {
    await answerBox(a.page).fill('Answer saved before the device sleeps.')
    await a.page.getByRole('button', { name: 'Save draft', exact: true }).click()
    await expect.poll(() => a.counts.save).toBe(1)
    await a.page.waitForTimeout(200)
    // The device sleeps: the wall clock moves past the deadline while the pending wait does not run.
    // setSystemTime keeps each timer's remaining delay, as a suspended page does.
    const asleepAt = await a.page.evaluate(() => Date.now())
    await a.page.clock.setSystemTime(asleepAt + BUDGET_MS + 10_000)
    // It wakes and the wait finishes.
    await a.page.clock.runFor(wait(1) + 100)
    await a.page.waitForTimeout(500)
    await a.page.clock.runFor(wait(2) + 100)
    await a.page.waitForTimeout(500)
    assert.equal(a.counts.save, 1, 'no save attempt starts after the deadline')
    assert.equal((await stored(applicationId))[0].response, 'First saved draft.')
    assert.ok(await keptLocally(a.page, 'Answer saved before the device sleeps.'), 'the unsent answer is kept locally')
  } finally { await a.context.close() }
})

test('a 300,000-character draft saves and then submits', { skip, timeout: 300_000 }, async () => {
  const { applicationId, questions } = await openClub(3)
  const a = await phone(applicationId)
  try {
    const texts = [1, 2, 3].map(n => (`Long answer ${n}. ` + 'lorem ipsum dolor sit amet '.repeat(4000)).slice(0, 100_000))
    for (let n = 1; n <= 3; n++) {
      await answerBox(a.page, n).fill(texts[n - 1])
      await a.page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor({ timeout: 60_000 })
    }
    const saved = await stored(applicationId)
    assert.equal(saved.reduce((sum, row) => sum + row.response.length, 0), 300_000, 'the whole draft is stored')
    await submit(a.page)
    await a.page.getByRole('region', { name: 'Submitted responses' }).waitFor({ timeout: 60_000 })
    assert.equal((await db.application.findUnique({ where: { id: applicationId } })).status, 'SUBMITTED')
    assert.equal(digestOf(await stored(applicationId)), digestOf(questions.map((q, i) => ({ questionId: q.id, response: texts[i] }))))
  } finally { await a.context.close() }
})
