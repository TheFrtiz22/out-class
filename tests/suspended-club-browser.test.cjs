const { test } = require('node:test'), fs = require('node:fs')
const { chromium } = require('playwright'), { expect } = require('playwright/test')
const { startDockFixture } = require('./helpers/expanding-dock-browser.cjs')

test('on a suspended club the pill still opens the open club and Personal', async () => {
  const fixture = await startDockFixture(); let browser
  try {
    browser = await chromium.launch({ headless: true, ...(!fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}) })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }); page.setDefaultTimeout(10000)
    const start = `${fixture.base}/club/fixture-mii/workspace?role=owner&suspended=1`
    const pill = page.locator('header').getByRole('navigation', { name: 'Workspaces', exact: true })
    await page.goto(start, { waitUntil: 'networkidle' })
    await expect(pill.locator('[data-workspace-kind="leader"]')).toHaveAttribute('data-workspace-label', 'Virginia Volunteers')
    await pill.locator('[data-workspace-kind="leader"] a').click()
    await page.waitForURL('**/club/fixture-volunteers/workspace*')
    await page.goto(start, { waitUntil: 'networkidle' })
    await pill.getByRole('link', { name: 'Personal workspace', exact: true }).click()
    await page.waitForURL('**/home*')
    // Phones and the account menu offer the same way out.
    await page.goto(start, { waitUntil: 'networkidle' }); await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('header').getByRole('button', { name: /^Account menu for/ }).click()
    await expect(page.getByRole('menuitem', { name: 'McIntire Investment Institute club workspace' })).toHaveCount(0)
    await page.getByRole('menuitem', { name: 'Personal workspace' }).click()
    await page.waitForURL('**/home*')
  } finally { await browser?.close(); await fixture.close() }
})
