// Application document uploads, through the real stack: local Supabase Auth and Storage, PostgreSQL
// with every migration, the production build's Server Actions and a phone-sized Chromium.
//
// The upload contract:
// - The form states one size limit ("up to N MB"), and every file it accepts fits in one hosted
//   request: the hosting platform documents a 4.5 MB request body limit and answers a larger
//   request with 413 before the app sees it. The test applies that limit between the page and the
//   real server (the only simulated part); the measured limit replaces it once it is measured on a
//   production-like preview.
// - A file within the stated limit is stored byte for byte and opens as a PDF.
// - A file over the stated limit is refused by the form before anything is sent, and says why.
// - A failed or refused upload keeps every answer on the screen and in the saved draft.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { PrismaClient } = require('@prisma/client')
const { createClient } = require('@supabase/supabase-js')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { Actor, readConfig, randomUUID, actionSourceMatches } = require('./helpers/onboarding-e2e.cjs')

const filename = process.env.OUTCLASS_ONBOARDING_E2E_CONFIG
const skip = !filename
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, reducedMotion: 'reduce' }
/** The hosting platform's documented request body limit (4.5 MB). */
const PLATFORM_BODY_LIMIT = 4_500_000
const MB = 1_000_000, MIB = 1024 * 1024
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

/** A valid one-page PDF of exactly `size` bytes: an unreferenced padding stream makes up the size. */
function pdfOfSize(size) {
  const build = pad => {
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
      null,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      null,
    ]
    const text = 'BT /F1 18 Tf 72 720 Td (Upload test resume) Tj ET'
    objects[3] = `<< /Length ${text.length} >>\nstream\n${text}\nendstream`
    objects[5] = `<< /Length ${pad} >>\nstream\n${'%'.repeat(pad)}\nendstream`
    let out = '%PDF-1.4\n'
    const offsets = []
    objects.forEach((body, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${body}\nendobj\n` })
    const xref = Buffer.byteLength(out)
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return Buffer.from(out, 'latin1')
  }
  // The padding length's digit count shifts offsets, so settle the size in two passes.
  let pad = Math.max(0, size - build(0).length)
  pad = Math.max(0, pad + size - build(pad).length)
  const bytes = build(pad)
  assert.equal(bytes.length, size, 'test PDF has the exact size asked for')
  return bytes
}

let config, db, admin, browser, student, suffix, uploadActionId
before(async () => {
  if (skip) return
  config = readConfig(filename)
  db = new PrismaClient({ datasourceUrl: config.status.DB_URL })
  admin = createClient(config.status.API_URL, config.status.SECRET_KEY || config.status.SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  browser = await chromium.launch({ headless: true })
  suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  student = new Actor(config)
  await student.signUp('Upload Student', 'ustudent' + suffix, 2028)
  await student.profile('Upload Student', 2028)
  await student.action('actions/tutorials.ts', 'saveTutorial', [{ experience: 'student', action: 'skip', step: 0 }])
  const manifest = JSON.parse(fs.readFileSync(path.join(config.buildDir, 'server/server-reference-manifest.json')))
  uploadActionId = Object.entries(manifest.node).find(([, v]) => actionSourceMatches(v.filename, 'actions/storage.ts') && v.exportedName === 'uploadProfileFile')?.[0]
  assert.ok(uploadActionId, 'the upload action is in the production manifest')
})
after(async () => { await browser?.close(); await db?.$disconnect() })

let clubs = 0
/** A fresh open club with an essay and a document question, and a saved draft answering both. */
async function openClub() {
  const n = ++clubs
  const club = await db.club.create({ data: { slug: `upload-${suffix}-${n}`, name: `Upload Club ${n}`, category: 'Academic', color: '#142D45', tagline: 'Disposable local test', description: 'Local fixture for application uploads.', applicationOpen: true, claimedAt: new Date() } })
  await db.pipelineRound.create({ data: { clubId: club.id, name: 'Application Review', type: 'APPLICATION_REVIEW', order: 0 } })
  const essay = await db.applicationQuestion.create({ data: { clubId: club.id, prompt: 'Upload essay question', type: 'ESSAY', required: true, wordLimit: null, order: 0 } })
  const document = await db.applicationQuestion.create({ data: { clubId: club.id, prompt: 'Upload document question', type: 'FILE_UPLOAD', required: false, order: 1 } })
  const draft = await student.action('actions/applications.ts', 'saveApplicationDraft', [{ clubId: club.id, answers: [{ questionId: essay.id, response: 'Essay kept through every upload.' }, { questionId: document.id, response: 'https://example.com/earlier-resume' }] }])
  return { club, essay, document, applicationId: draft.applicationId }
}
const storedAnswers = async applicationId => Object.fromEntries((await db.applicationAnswer.findMany({ where: { applicationId }, select: { questionId: true, response: true } })).map(a => [a.questionId, a.response]))

/**
 * A phone-sized page on the application. Every upload request passes the hosting limit check first:
 * a body over PLATFORM_BODY_LIMIT (or every upload, with `refuseAll`) gets the platform's 413.
 */
async function phone(applicationId, { refuseAll = false } = {}) {
  const context = await browser.newContext(PHONE)
  await context.addCookies([...student.cookies].map(([name, value]) => ({ name, value, url: config.appUrl })))
  const uploads = []
  await context.route('**/*', async route => {
    const request = route.request()
    if (request.method() !== 'POST' || request.headers()['next-action'] !== uploadActionId) return route.continue()
    const bytes = request.postDataBuffer()?.length ?? 0
    const refused = refuseAll || bytes > PLATFORM_BODY_LIMIT
    uploads.push({ bytes, refused })
    if (refused) return route.fulfill({ status: 413, contentType: 'text/plain', body: 'Request Entity Too Large\n\nFUNCTION_PAYLOAD_TOO_LARGE\n' })
    return route.continue()
  })
  const page = await context.newPage()
  await page.goto(`${config.appUrl}/?workspace=student&view=tracker&section=applications&applicationId=${applicationId}`)
  await essayBox(page).waitFor()
  return { context, page, uploads }
}
const essayBox = page => page.getByRole('textbox', { name: 'Upload essay question', exact: true })
const documentBox = page => page.getByRole('textbox', { name: 'Upload document question', exact: true })
const fileInput = page => page.getByLabel(/upload a PDF/i)
/** The limit the form states, in MB, read from its own label. */
async function statedLimit(page) {
  const label = await page.getByText(/upload a PDF/i).first().textContent()
  const match = /up to ([\d.]+)\s*MB/i.exec(label || '')
  assert.ok(match, `the form states a size limit: "${label}"`)
  return Number(match[1])
}
async function choose(page, bytes, name = 'resume.pdf') {
  await fileInput(page).setInputFiles({ name, mimeType: 'application/pdf', buffer: bytes })
}
/** Wait until the document answer is a stored reference, saved to the draft; returns it. */
async function storedReference(page, applicationId, documentId) {
  await expect(documentBox(page)).toHaveValue(/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/, { timeout: 30_000 })
  const reference = await documentBox(page).inputValue()
  await expect.poll(async () => (await storedAnswers(applicationId))[documentId], { timeout: 30_000 }).toBe(reference)
  return reference
}
/** The stored object is the same bytes and opens as a one-page PDF. */
async function assertOpens(reference, bytes) {
  const { data, error } = await admin.storage.from('resumes').download(reference)
  assert.ifError(error)
  const stored = Buffer.from(await data.arrayBuffer())
  assert.equal(stored.length, bytes.length, 'stored size matches the chosen file')
  assert.equal(sha(stored), sha(bytes), 'stored bytes match the chosen file')
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({ data: new Uint8Array(stored) })
  try { assert.equal((await task.promise).numPages, 1, 'the saved file opens as a PDF') } finally { await task.destroy() }
}
async function assertDraftKept(page, applicationId, essayId, documentId, documentValue = 'https://example.com/earlier-resume') {
  await expect(essayBox(page)).toHaveValue('Essay kept through every upload.')
  await expect(documentBox(page)).toHaveValue(documentValue)
  const stored = await storedAnswers(applicationId)
  assert.equal(stored[essayId], 'Essay kept through every upload.')
  assert.equal(stored[documentId], documentValue)
}

test('a PDF at the size the form states fits the hosting request limit, is stored, and opens', { skip, timeout: 180_000 }, async () => {
  const { essay, document, applicationId } = await openClub()
  const p = await phone(applicationId)
  try {
    const limit = await statedLimit(p.page)
    // The largest file the stated limit could mean.
    const bytes = pdfOfSize(Math.floor(limit * MIB))
    await choose(p.page, bytes)
    await expect.poll(() => p.uploads.length, { timeout: 30_000 }).toBe(1)
    assert.equal(p.uploads[0].refused, false, `a ${limit} MB PDF (${bytes.length} bytes) fits one hosted request (sent ${p.uploads[0].bytes} bytes)`)
    await assertOpens(await storedReference(p.page, applicationId, document.id), bytes)
    await expect(essayBox(p.page)).toHaveValue('Essay kept through every upload.')
    assert.equal((await storedAnswers(applicationId))[essay.id], 'Essay kept through every upload.')
  } finally { await p.context.close() }
})

for (const size of [4 * MB, 4.5 * MB, 10 * MB]) test(`a ${size / MB} MB PDF does what the form says`, { skip, timeout: 180_000 }, async () => {
  const { essay, document, applicationId } = await openClub()
  const p = await phone(applicationId)
  try {
    const limit = await statedLimit(p.page)
    const bytes = pdfOfSize(size)
    await choose(p.page, bytes, `resume-${size}.pdf`)
    if (size <= limit * MB) {
      // Within the stated limit under any reading of "MB": it must arrive and open.
      await expect.poll(() => p.uploads.length, { timeout: 30_000 }).toBe(1)
      assert.equal(p.uploads[0].refused, false, `the form accepted ${size} bytes, so the request must fit (sent ${p.uploads[0].bytes} bytes)`)
      await assertOpens(await storedReference(p.page, applicationId, document.id), bytes)
      assert.equal((await storedAnswers(applicationId))[essay.id], 'Essay kept through every upload.')
    } else {
      assert.ok(size > limit * MIB, 'test sizes sit clearly on one side of the stated limit')
      // Over the stated limit: refused on the device, nothing sent, the reason given, the draft kept.
      await expect(p.page.getByText(new RegExp(`up to ${limit} MB`)).filter({ hasNotText: /upload a PDF/i }).first()).toBeVisible({ timeout: 10_000 })
      assert.equal(p.uploads.length, 0, 'nothing is sent for a file over the stated limit')
      await assertDraftKept(p.page, applicationId, essay.id, document.id)
    }
  } finally { await p.context.close() }
})

test('an upload the platform refuses keeps the draft and the earlier document answer', { skip, timeout: 180_000 }, async () => {
  const { document, applicationId } = await openClub()
  const p = await phone(applicationId, { refuseAll: true })
  try {
    // An edit typed just before the upload must still be on screen after the upload fails.
    await essayBox(p.page).fill('Edit typed just before the refused upload.')
    await choose(p.page, pdfOfSize(200_000))
    await expect.poll(() => p.uploads.length, { timeout: 30_000 }).toBe(1)
    await expect(p.page.getByText(/didn.t upload|upload failed/i).first()).toBeVisible({ timeout: 15_000 })
    await expect(essayBox(p.page)).toHaveValue('Edit typed just before the refused upload.')
    await expect(documentBox(p.page)).toHaveValue('https://example.com/earlier-resume')
    assert.equal((await storedAnswers(applicationId))[document.id], 'https://example.com/earlier-resume')
    // The page still works: a reload shows the earlier document answer.
    await p.page.reload()
    await essayBox(p.page).waitFor()
    await expect(documentBox(p.page)).toHaveValue('https://example.com/earlier-resume')
  } finally { await p.context.close() }
})
