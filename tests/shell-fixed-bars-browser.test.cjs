const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs')
const { chromium } = require('playwright')

// The workspace section slides in on every page. When that animation filled forwards, the section kept a transform and
// became the containing block of `position: fixed` children: with a long applicant list, the "3 selected · Start voting"
// bar sat below the last row, off screen. The real rule from globals.css is used here around a long page.
test('a fixed bar inside the workspace section stays on screen once the section has slid in', { timeout: 60000 }, async t => {
  const css = fs.readFileSync('app/globals.css', 'utf8')
  const rule = css.match(/\.shell-content-enter \{[^}]*\}/)?.[0], frames = css.match(/@keyframes oc-shell-enter \{[\s\S]*?\n\}/)?.[0]
  assert.ok(rule && frames, 'the section animation is in globals.css')
  const browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) }); t.after(() => browser.close())
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport })
    await page.setContent(`<style>:root{--oc-duration-ui:120ms;--oc-ease-out:ease-out}body{margin:0}${frames}${rule}</style>
      <section class="shell-content-enter"><div style="height:3000px">Applicants</div><div id="bar" style="position:fixed;bottom:24px;height:50px;z-index:40">3 selected</div></section>`)
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)))
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    const box = await page.locator('#bar').boundingBox()
    assert.equal(Math.round(box.y + box.height), viewport.height - 24, `${viewport.width}px: the bar is at the bottom of the screen`)
    // The section still orders its own layers, as it did before: nothing inside it can cover the shell's navigation.
    assert.equal(await page.locator('section').evaluate(node => getComputedStyle(node).isolation), 'isolate')
    await page.close()
  }
})
