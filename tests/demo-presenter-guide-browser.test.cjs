// Real browser: the Demo presenter guide opens with G, runs pre-flight, Go switches view and navigates,
// [ and ] move, and a presenter window drives the main window over a BroadcastChannel.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { chromium } = require('playwright')
const AxeBuilder = require('@axe-core/playwright').default
const { bundle } = require('./helpers/browser-bundle.cjs')
const { harness } = require('./helpers/demo-harness.cjs')

test('browser: presenter guide pre-flight, Go, keyboard and presenter window', { timeout: 180000 }, async () => {
  const h = harness(), { createDemoSeed } = h.load('lib/demo/seed.ts'), { demoToday } = h.load('lib/demo/store.ts')
  const today = demoToday(), season = createDemoSeed(today)
  fs.mkdirSync('tests/virtual', { recursive: true })
  const mocks = {
    '@/contexts/demo-context': `const React=require('react');exports.useDemoMode=()=>({isDemoEnabled:true,state:window.__season,viewAs:(role,club)=>window.__calls.push(['viewAs',role,club]),resetDemo:()=>window.__calls.push(['reset'])})`,
    'next/navigation': `exports.useRouter=()=>({push:href=>window.__calls.push(['push',href])})`,
    '@/lib/demo/loader': `exports.loadDemoStore=async()=>({demoToday:()=>window.__today})`,
  }
  const entry = `import React from'react';import{createRoot}from'react-dom/client';import{PresenterGuide}from'@/components/demo/presenter-guide';
createRoot(document.getElementById('root')).render(<main><h1>Workspace</h1><button>Continue draft</button><PresenterGuide/></main>)`
  const js = bundle(entry, mocks)
  const css = fs.readFileSync('styles/tokens.css', 'utf8') + fs.readFileSync('styles/navigation-glass.css', 'utf8') + fs.readFileSync('styles/interface-primitives.css', 'utf8') + fs.readFileSync('components/demo/presenter-guide.css', 'utf8') + 'body{margin:0;font-family:sans-serif;background:#f6f5f1}'
  const seasonJson = JSON.stringify(season)
  const server = http.createServer((req, res) => {
    if (req.url === '/fixture.js') { res.setHeader('content-type', 'text/javascript'); res.end(js); return }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Guide</title><style>${css}</style><body><div id="root"></div><script>window.__calls=[];window.__today=new URLSearchParams(location.search).get('today')||${JSON.stringify(today)};window.__season=JSON.parse(${JSON.stringify(seasonJson)});</script><script src="/fixture.js"></script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  let browser
  try {
    browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })
    const page = await context.newPage(), errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(`${origin}/preview`)
    await page.getByRole('button', { name: 'Presenter guide (G)' }).waitFor()
    await page.keyboard.press('g')
    const guide = page.getByRole('complementary', { name: 'Presenter guide' })
    await guide.waitFor()
    await guide.getByText('Ready to present').waitFor()
    assert.equal(await guide.locator('.oc-presenter-preflight li[data-ok="true"]').count(), 5)
    assert.equal(await guide.getByRole('button', { name: 'Reset demo for today' }).count(), 0)
    await guide.getByRole('button', { name: '15-minute walkthrough' }).click()
    assert.match(await guide.locator('h2').textContent(), /Recruiting runs on five tools/)
    await page.screenshot({ path: require('node:path').join(require('node:os').tmpdir(), 'presenter-guide.png') })

    // ] goes to the next step: Home, as the student.
    await page.locator('h1').click()
    await page.keyboard.press(']')
    await page.waitForFunction(() => window.__calls.some(c => c[0] === 'push'))
    let calls = await page.evaluate(() => window.__calls)
    assert.deepEqual(calls.at(-2), ['viewAs', 'student', season.clubs[0].id])
    assert.equal(calls.at(-1)[1], '/preview?workspace=student&view=student-dashboard')
    assert.match(await guide.locator('h2').textContent(), /One home for everything/)

    // Typing in a field never triggers the guide's keys.
    await page.evaluate(() => { const input = document.createElement('input'); input.id = 'field'; document.body.append(input) })
    await page.locator('#field').fill('g]')
    assert.ok(await guide.isVisible())
    assert.match(await guide.locator('h2').textContent(), /One home for everything/)

    // A presenter window drives this one: its Next navigates the main window, not itself.
    const remote = await context.newPage()
    await remote.goto(`${origin}/preview?presenter=1`)
    const remoteGuide = remote.getByRole('complementary', { name: 'Presenter guide' })
    await remoteGuide.waitFor()
    await page.evaluate(() => { window.__calls = [] })
    await remote.evaluate(() => { window.__calls = [] })
    await remoteGuide.getByRole('button', { name: 'Next' }).click()
    await page.waitForFunction(() => window.__calls.some(c => c[0] === 'push'))
    assert.equal((await page.evaluate(() => window.__calls)).at(-1)[1], '/preview?workspace=student&view=student-profile')
    assert.deepEqual(await remote.evaluate(() => window.__calls), [], 'the presenter window does not navigate itself')
    await guide.getByText('One profile, every application').waitFor()

    // Hidden on the projector, the main guide stays hidden while the presenter window moves on.
    await page.locator('h1').click(); await page.keyboard.press('g')
    await page.getByRole('complementary', { name: 'Presenter guide' }).waitFor({ state: 'detached' })
    await remote.bringToFront()
    await remoteGuide.locator('.oc-presenter-dot').nth(4).click()
    await remoteGuide.getByRole('button', { name: 'Next' }).click()
    await page.waitForFunction(() => window.__calls.filter(c => c[0] === 'push').length >= 2)
    assert.equal(await page.locator('.oc-presenter').count(), 0, 'the projector shows only the product')
    assert.equal(await page.locator('.oc-presenter-launch').evaluate(el => ['static', 'relative'].includes(getComputedStyle(el).position) ? 'inline' : getComputedStyle(el).position), 'inline', 'the closed guide is an inline link that never covers page controls')
    await page.bringToFront(); await page.locator('h1').click(); await page.keyboard.press('g')
    await page.getByRole('complementary', { name: 'Presenter guide' }).waitFor()
    assert.match(await page.locator('.oc-presenter h2').textContent(), new RegExp(await remoteGuide.locator('h2').textContent()))
    assert.ok(await guide.locator('.oc-presenter-dot').count() >= 10)

    // Out-of-date season: pre-flight says so and offers the reset.
    await page.goto(`${origin}/preview?today=2099-01-01`)
    await page.getByRole('complementary', { name: 'Presenter guide' }).waitFor()
    await page.locator('h1').click()
    for (let i = 0; i < 14; i++) await page.keyboard.press('[')
    await page.getByRole('button', { name: 'Reset demo for today' }).click()
    assert.equal(await remote.getByRole('button', { name: 'Reset demo for today' }).count(), 0, 'only the main window resets')
    assert.deepEqual((await page.evaluate(() => window.__calls)).at(-1), ['reset'])

    const axe = await new AxeBuilder({ page }).include('.oc-presenter').analyze()
    assert.deepEqual(axe.violations.map(v => v.id), [])
    // Hide with G; the launcher returns.
    await page.locator('h1').click(); await page.keyboard.press('g')
    await page.getByRole('button', { name: 'Presenter guide (G)' }).waitFor()
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    server.close()
  }
})
