// Application receipts, through the real stack: local Supabase Auth, PostgreSQL with every
// migration, the production build's Server Actions and a phone-sized Chromium.
//
// The receipt contract:
// - saveApplicationDraft and submitApplication return `receipt`: { submissionId, serverTime, digest },
//   where digest is "sha256:" + hex SHA-256 of the stored answers' key (lib/student-applications.ts
//   applicationAnswersKey, the same form the mobile app already sends as `sha256:`).
// - The form reports a submission as done only with a receipt whose digest matches the answers on
//   the screen; otherwise it shows "Checking submission" and keeps the local copy.
// - Retries keep to their deadline.
// - Drafts up to the form's full length save and submit.
//
// Network conditions are simulated between the page and the real server only. Nothing on the
// server or in the database is mocked.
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
  // The receipt read is part of the contract under test, so its absence fails the tests that use it, not this setup.
  actionIds = { save: id('saveApplicationDraft'), submit: id('submitApplication'), receipt: id('getApplicationReceipt') }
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
 * "pass" sends it, "drop" never sends it (a network failure), "lose" sends it and drops the response,
 * "tamper" sends it and changes every receipt digest in the response (the stored answers are untouched).
 * The receipt read ("receipt") goes through the same plan. `bodies.receipt` holds each receipt-read
 * response as the page received it. `offline()` then fails every later request to the app, page reads included.
 */
async function phone(applicationId, { clock = false, plan = () => 'pass' } = {}) {
  const context = await browser.newContext(PHONE)
  await context.addCookies([...student.cookies].map(([name, value]) => ({ name, value, url: config.appUrl })))
  const counts = { save: 0, submit: 0, receipt: 0 }, bodies = { receipt: [] }, state = { offline: false }
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== new URL(config.appUrl).origin) return route.continue()
    const action = request.method() === 'POST' ? request.headers()['next-action'] : undefined
    const kind = action === actionIds.save ? 'save' : action === actionIds.submit ? 'submit' : action && action === actionIds.receipt ? 'receipt' : null
    if (!kind) return state.offline && !url.pathname.startsWith('/_next/static/') ? route.abort('failed') : route.continue()
    const step = state.offline ? 'drop' : plan(kind, ++counts[kind])
    if (state.offline) counts[kind]++
    if (step === 'drop') return route.abort('failed')
    if (step === 'lose') { await route.fetch(); return route.abort('failed') }
    if (step !== 'tamper' && kind !== 'receipt') return route.continue()
    const response = await route.fetch()
    let body = await response.text()
    if (step === 'tamper') body = body.replace(/sha256:[0-9a-f]{64}/g, 'sha256:' + '0'.repeat(64))
    if (kind === 'receipt') bodies.receipt.push(body)
    const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => !['content-length', 'content-encoding'].includes(name)))
    return route.fulfill({ status: response.status(), headers, body })
  })
  const page = await context.newPage()
  if (clock) { await page.addInitScript(() => { Math.random = () => 0.5 }); await page.clock.install() }
  await page.goto(`${config.appUrl}/?workspace=student&view=tracker&section=applications&applicationId=${applicationId}`)
  await page.getByRole('textbox', { name: 'Receipt question 1', exact: true }).waitFor()
  // Fake time stands still from here: each backoff wait runs only when the test advances it.
  if (clock) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
  return { context, page, counts, bodies, offline: () => { state.offline = true } }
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
    assert.equal(result.receipt.submissionId, applicationId, `${name} receipt names this application`)
    const serverTime = Date.parse(result.receipt.serverTime)
    assert.ok(Number.isFinite(serverTime) && Math.abs(serverTime - now.getTime()) < 60_000, `${name} receipt carries the server's time`)
    assert.equal(result.receipt.digest, digestOf(await stored(applicationId)), `${name} receipt digest matches what PostgreSQL stored`)
  }
  // The receipt read returns the stored application's receipt, and only the caller's own.
  const read = await student.action('actions/applications.ts', 'getApplicationReceipt', [{ clubId: club.id }])
  assert.equal(read.status, 'SUBMITTED')
  assert.deepEqual([read.receipt.submissionId, read.receipt.digest], [applicationId, digestOf(await stored(applicationId))])
  const other = await openClub()
  await db.applicationAnswer.deleteMany({ where: { applicationId: other.applicationId } })
  await db.application.delete({ where: { id: other.applicationId } })
  assert.deepEqual(await student.action('actions/applications.ts', 'getApplicationReceipt', [{ clubId: other.club.id }]), { status: null, receipt: null }, 'no application, no receipt')
  const stranger = new Actor(config)
  await stranger.signUp('Receipt Stranger', 'rstranger' + suffix, 2028)
  await stranger.profile('Receipt Stranger', 2028)
  assert.deepEqual(await stranger.action('actions/applications.ts', 'getApplicationReceipt', [{ clubId: club.id }]), { status: null, receipt: null }, 'another student reads nothing of this application')
})

test('submit success needs a receipt matching this window\'s answers, with two windows open', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  const a = await phone(applicationId, { clock: true, plan: (kind, n) => kind === 'submit' && n === 1 ? 'drop' : 'pass' })
  const b = await phone(applicationId)
  try {
    await answerBox(a.page).fill('Answer typed in window A.')
    await submit(a.page)
    await expect.poll(() => a.counts.submit).toBe(1)
    // Window A's draft reached the server before its submit; window B opens it fresh.
    assert.equal((await stored(applicationId))[0].response, 'Answer typed in window A.')
    await b.page.reload()
    await expect(answerBox(b.page)).toHaveValue('Answer typed in window A.')
    await answerBox(b.page).fill('Answer typed in window B.')
    await submit(b.page)
    await b.page.getByRole('region', { name: 'Submitted responses' }).waitFor()
    assert.equal((await stored(applicationId))[0].response, 'Answer typed in window B.')
    await a.page.waitForTimeout(200)
    await a.page.clock.runFor(wait(1))
    await expect.poll(() => a.counts.submit).toBe(2)
    await expect(a.page.getByText(CHECKING)).toBeVisible({ timeout: 15_000 })
    await expect(a.page.getByText(SUCCESS)).toHaveCount(0)
    assert.ok(await keptLocally(a.page, 'Answer typed in window A.'), 'window A keeps its own answers locally')
  } finally { await a.context.close(); await b.context.close() }
})

test('an interrupted submit is confirmed by a matching receipt before success shows', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  const a = await phone(applicationId, { clock: true, plan: (kind, n) => kind === 'submit' && n === 1 ? 'lose' : 'pass' })
  try {
    await answerBox(a.page).fill('Answer for the interrupted submit.')
    await submit(a.page)
    await expect.poll(() => a.counts.submit).toBe(1)
    await expect.poll(async () => (await db.application.findUnique({ where: { id: applicationId } })).status).toBe('SUBMITTED')
    await a.page.waitForTimeout(200)
    await a.page.clock.runFor(wait(1))
    await expect(a.page.getByText(SUCCESS)).toBeVisible({ timeout: 15_000 })
    const digest = digestOf(await stored(applicationId))
    assert.ok(a.bodies.receipt.some(body => body.includes(digest)), 'the page read the stored receipt, carrying the stored answers digest, before showing success')
  } finally { await a.context.close() }
})

test('an unconfirmed submit shows "Checking submission" and keeps the local copy', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  let a
  a = await phone(applicationId, {
    clock: true,
    plan: (kind, n) => {
      if (kind !== 'submit') return 'pass'
      if (n === 1) return 'lose'
      setImmediate(() => a.offline())
      return 'pass'
    },
  })
  try {
    await answerBox(a.page).fill('Answer awaiting confirmation.')
    await submit(a.page)
    await expect.poll(() => a.counts.submit).toBe(1)
    await a.page.waitForTimeout(200)
    await a.page.clock.runFor(wait(1))
    await expect.poll(() => a.counts.submit).toBeGreaterThanOrEqual(2)
    for (let n = 2; n <= 6; n++) { await a.page.waitForTimeout(200); await a.page.clock.runFor(wait(n)) }
    await expect(a.page.getByText(CHECKING)).toBeVisible({ timeout: 15_000 })
    await expect(a.page.getByText(SUCCESS)).toHaveCount(0)
    assert.ok(await keptLocally(a.page, 'Answer awaiting confirmation.'), 'the local copy is kept until a receipt confirms it')
  } finally { await a.context.close() }
})

test('save retries keep to their deadline across device sleep', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  const a = await phone(applicationId, { clock: true, plan: (kind, n) => kind === 'save' && n === 1 ? 'drop' : 'pass' })
  try {
    await answerBox(a.page).fill('Answer for the deadline check.')
    await a.page.getByRole('button', { name: 'Save draft', exact: true }).click()
    await expect.poll(() => a.counts.save).toBe(1)
    await a.page.waitForTimeout(200)
    // setSystemTime keeps each timer's remaining delay, as a suspended page does.
    const asleepAt = await a.page.evaluate(() => Date.now())
    await a.page.clock.setSystemTime(asleepAt + BUDGET_MS + 10_000)
    await a.page.clock.runFor(wait(1) + 100)
    await a.page.waitForTimeout(500)
    await a.page.clock.runFor(wait(2) + 100)
    await a.page.waitForTimeout(500)
    assert.equal(a.counts.save, 1, 'retries keep to the deadline')
    assert.equal((await stored(applicationId))[0].response, 'First saved draft.')
    assert.ok(await keptLocally(a.page, 'Answer for the deadline check.'), 'the unsent answer is kept locally')
  } finally { await a.context.close() }
})

test('a receipt that does not match the answers on screen never shows success', { skip, timeout: 180_000 }, async () => {
  const { applicationId } = await openClub()
  const a = await phone(applicationId, { plan: kind => kind === 'save' ? 'pass' : 'tamper' })
  try {
    await answerBox(a.page).fill('Answer with a mismatched receipt.')
    await a.page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor({ timeout: 30_000 })
    await submit(a.page)
    await expect.poll(async () => (await db.application.findUnique({ where: { id: applicationId } })).status).toBe('SUBMITTED')
    await expect(a.page.getByText(CHECKING)).toBeVisible({ timeout: 15_000 })
    await expect(a.page.getByText(SUCCESS)).toHaveCount(0)
    assert.ok(await keptLocally(a.page, 'Answer with a mismatched receipt.'), 'the local copy is kept')
  } finally { await a.context.close() }
})

test('a full-length draft (300,000 characters) saves and submits', { skip, timeout: 300_000 }, async () => {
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
    // Either the submitted view or a refusal; a refusal's text is the failure message.
    const done = a.page.getByRole('region', { name: 'Submitted responses' })
    const refused = a.page.getByRole('alert').filter({ has: a.page.locator('p') })
    await done.or(refused).first().waitFor({ timeout: 60_000 })
    assert.ok(await done.isVisible(), `submitted, not refused: ${[...await refused.allTextContents(), ...await a.page.getByRole('status').allTextContents()].join(' | ')}`)
    assert.equal((await db.application.findUnique({ where: { id: applicationId } })).status, 'SUBMITTED')
    assert.equal(digestOf(await stored(applicationId)), digestOf(questions.map((q, i) => ({ questionId: q.id, response: texts[i] }))))
  } finally { await a.context.close() }
})
