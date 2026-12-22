// Nav reorganization in a real browser: the real shell and ClubWorkspace on Demo Mode data (leader-screens fixture).
// Old links land on their new homes; Decide's round picker, steps and counts; the Recruiting settings drawer from
// both entry points; the Calendar sections; Review applicants with ←/→.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { chromium } = require('playwright')
const { expect } = require('playwright/test')
const { startLeaderScreens } = require('./helpers/leader-screens-fixture.cjs')

test('browser: old links, Decide stepper, Recruiting settings drawer, Calendar sections and Review applicants', { timeout: 300000 }, async t => {
  const fixture = await startLeaderScreens(); t.after(() => fixture.close(), { timeout: 30000 })
  const browser = await chromium.launch({ headless: true, ...(!fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}) }); t.after(() => browser.close(), { timeout: 30000 })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } }); t.after(() => context.close())
  const page = await context.newPage(), errors = []
  page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message))
  const rail = page.locator('aside.oc-expanding-dock')
  const params = () => Object.fromEntries(new URL(page.url()).searchParams)
  const open = async query => { await page.goto(fixture.url(query)); await page.locator('main h1').first().waitFor() }

  // Old links normalize on the client to their new homes (the server page applies the same mapping).
  const moves = [
    ['section=meetings', { section: 'calendar', type: 'meetings' }, 'Calendar'],
    ['section=events', { section: 'calendar', type: 'events' }, 'Calendar'],
    ['section=announcements', { section: 'overview', focus: 'announcements' }, 'Home'],
    ['section=recruitment&tool=scheduled-decisions', { section: 'recruitment', tool: 'decisions', decisionTab: 'letters' }, 'Decide'],
    ['section=recruitment&tool=decisions&decisionTab=voting', { section: 'recruitment', tool: 'decisions', decisionTab: 'voting' }, 'Decide'],
    ['section=recruitment&tool=rules', { section: 'recruitment', tool: 'applicants', recruitingSettings: 'rules' }, 'Applicants'],
    ['section=recruitment&tool=rounds', { section: 'recruitment', tool: 'applicants', recruitingSettings: 'anonymous' }, 'Applicants'],
    // Recruiting › Application has no rail entry; the rail lights Recruiting overview, which links to it.
    ['section=settings&setting=application', { section: 'recruitment', tool: 'application' }, 'Recruiting overview'],
  ]
  for (const [from, to, current] of moves) {
    await open(from)
    await expect.poll(params, { message: from }).toEqual(expect.objectContaining(to))
    await expect(rail.locator('[aria-current="page"]')).toHaveAttribute('aria-label', current)
  }
  // The rules link opened the drawer on its section.
  await open('section=recruitment&tool=rules')
  const drawer = page.getByRole('dialog', { name: 'Recruiting settings', exact: true })
  await drawer.waitFor()
  await expect(drawer.getByRole('tab', { name: 'Auto-reject rules', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Escape'); await drawer.waitFor({ state: 'hidden' })
  await expect.poll(params).not.toHaveProperty('recruitingSettings')

  // Recruiting settings from the Applicants ⋯ menu: focus is trapped inside, Escape closes and returns to the ⋯ button.
  await open('section=recruitment&tool=applicants')
  const gear = page.getByRole('button', { name: 'More applicant tools', exact: true })
  await gear.click(); await page.getByRole('menuitem', { name: 'Recruiting settings', exact: true }).click(); await drawer.waitFor()
  await expect(drawer.getByRole('tab', { name: 'Anonymous review', exact: true })).toHaveAttribute('aria-selected', 'true')
  for (let i = 0; i < 12; i++) await page.keyboard.press('Tab')
  assert.equal(await drawer.evaluate(el => el.contains(document.activeElement)), true, 'focus stays in the drawer')
  await drawer.getByRole('tab', { name: 'Auto-reject rules', exact: true }).click()
  await expect.poll(params).toEqual(expect.objectContaining({ recruitingSettings: 'rules' }))
  await page.keyboard.press('Escape'); await drawer.waitFor({ state: 'hidden' }); await expect(gear).toBeFocused()
  // …and from Recruiting › Application (formerly club Settings), in place.
  await open('section=recruitment&tool=application')
  const recruiting = page.getByRole('region', { name: 'Recruiting', exact: true })
  await recruiting.getByRole('button', { name: 'Auto-reject rules', exact: true }).click(); await drawer.waitFor()
  assert.equal(params().section, 'recruitment')
  await page.keyboard.press('Escape'); await drawer.waitFor({ state: 'hidden' })
  await expect(recruiting.getByRole('button', { name: 'Auto-reject rules', exact: true })).toBeFocused()

  // Decide: Overview (the default), then Review → Voting room → Send, as one stepper with counts as badges; the round
  // dropdown shares the header row; round and step both live in the URL and in history.
  await open('section=recruitment&tool=decisions')
  await expect(page.locator('main h1').first()).toHaveText('Decide')
  const steps = page.getByRole('navigation', { name: 'Decide steps', exact: true })
  await expect(steps.getByRole('button')).toHaveCount(4)
  const overview = steps.getByRole('button', { name: /^Overview/ })
  const reviewStep = steps.getByRole('button', { name: /^Review/ }), vote = steps.getByRole('button', { name: /^Voting room/ }), send = steps.getByRole('button', { name: /^Send/ })
  await expect(overview).toHaveAttribute('aria-current', 'step')
  // A zero count shows no badge (the spoken label still says 0); a non-zero count shows the same number as a badge.
  await expect(vote).toHaveText(/Voting room, (0 sessions to run|([1-9]\d*) sessions? to run\2)$/); await expect(send).toHaveText(/Send, (0 applicants ready to send|([1-9]\d*) applicants? ready to send\2)$/)
  await expect(steps.locator('.oc-stepper-badge').filter({ hasText: /^0$/ })).toHaveCount(0)
  // Review (#281): a summary that opens the shared applicant review in Applicants (pending a decision, review open),
  // instead of repeating the Applicants table; then back to Decide and Overview before the round and history checks.
  await page.getByRole('button', { name: 'Next: Review', exact: true }).click()
  await expect(reviewStep).toHaveAttribute('aria-current', 'step')
  const reviewLink = page.getByRole('link', { name: 'Review in Applicants', exact: true })
  await expect(reviewLink).toBeVisible()
  await expect(reviewLink).toHaveAttribute('href', /[?&]section=recruitment&tool=applicants&decision=pending(&roundId=[^&]+)?&review=1$/)
  await reviewLink.click()
  await expect.poll(params).toEqual(expect.objectContaining({ section: 'recruitment', tool: 'applicants', decision: 'pending' }))
  const reviewDialog = page.getByRole('dialog'); await reviewDialog.waitFor({ timeout: 30000 })
  await page.keyboard.press('Escape'); await reviewDialog.waitFor({ state: 'hidden' })
  await page.goBack(); await expect.poll(params).toEqual(expect.objectContaining({ tool: 'decisions', decisionTab: 'review' }))
  await expect(reviewStep).toHaveAttribute('aria-current', 'step')
  await overview.click(); await expect(overview).toHaveAttribute('aria-current', 'step')
  await page.getByRole('heading', { name: 'Voting sessions', exact: true }).waitFor()
  // With no round in the URL, Overview opens on the current round and writes it into the URL (no extra Back step).
  const picker = page.getByRole('combobox', { name: 'Round', exact: true })
  await expect.poll(() => params().roundId ?? '').not.toBe('')
  const defaultRound = params().roundId
  await expect(picker).not.toHaveText(/Round:?\s*All/)
  const header = await page.locator('.oc-decide-header').boundingBox(), pickerBox = await picker.boundingBox()
  assert.ok(pickerBox.y >= header.y && pickerBox.y + pickerBox.height <= header.y + header.height + 1, 'the round dropdown sits in the header row')
  await expect(page.locator('dl[aria-label="Applicants by outcome"] > div')).toHaveText([/^Passed\d+$/, /^Held\d+$/, /^Not passed\d+$/, /^Undecidedin voting sessions\d+$/])
  // Letters: each applicant once, ready to send and sent.
  await expect(page.locator('dl[aria-label="Applicants by letter status"] > div')).toHaveText([/^Ready to send\d+$/, /^Sent\d+$/])
  // "All" is an explicit choice: kept in the URL and never replaced by the default.
  await picker.click(); await page.getByRole('option', { name: 'All', exact: true }).click()
  await expect.poll(() => params().roundId).toBe('')
  await expect(picker).toHaveText(/Round:?\s*All/)
  await expect(page.getByText('Choose a round to see its decisions and target.', { exact: true })).toBeVisible()
  await page.waitForTimeout(500); expect(params().roundId).toBe('')
  await picker.click(); const round = page.getByRole('option').nth(1), roundName = (await round.textContent()).trim()
  await round.click(); await expect.poll(params).toEqual(expect.objectContaining({ roundId: expect.stringMatching(/./) }))
  await expect(picker).toContainText(roundName)
  // Overview's figures for the round: one count per outcome, and the reused round target summary.
  await expect(page.locator('dl[aria-label="Applicants by outcome"] > div')).toHaveText([/^Passed\d+$/, /^Held\d+$/, /^Not passed\d+$/, /^Undecidedin voting sessions\d+$/])
  await page.getByRole('region', { name: 'Round target', exact: true }).waitFor()
  await vote.click(); await expect.poll(params).toEqual(expect.objectContaining({ decisionTab: 'voting', roundId: expect.stringMatching(/./) }))
  await expect(vote).toHaveAttribute('aria-current', 'step')
  // Round and step changes are history entries: Back returns to Overview with the round, Back again to the explicit
  // All (still not replaced by the default), Back again to the default round; Forward returns to Voting room.
  const selectedRound = params().roundId
  await page.goBack(); await expect(overview).toHaveAttribute('aria-current', 'step')
  await expect.poll(params).toEqual(expect.objectContaining({ roundId: selectedRound }))
  await expect(picker).toContainText(roundName)
  await page.goBack(); await expect(overview).toHaveAttribute('aria-current', 'step')
  await expect.poll(() => params().roundId).toBe('')
  await expect(picker).toHaveText(/Round:?\s*All/)
  await page.goBack(); await expect.poll(() => params().roundId).toBe(defaultRound)
  await page.goForward(); await expect.poll(() => params().roundId).toBe('')
  await page.goForward(); await expect.poll(params).toEqual(expect.objectContaining({ roundId: selectedRound }))
  await page.goForward(); await expect(vote).toHaveAttribute('aria-current', 'step')
  await expect.poll(params).toEqual(expect.objectContaining({ decisionTab: 'voting', roundId: selectedRound }))
  // Overview's step links are real links.
  await page.goBack(); await expect(page.getByRole('link', { name: 'Open Voting room', exact: true })).toHaveAttribute('href', /decisionTab=voting/)
  await page.getByRole('link', { name: 'Open Voting room', exact: true }).click(); await expect(vote).toHaveAttribute('aria-current', 'step')
  await send.click(); await expect.poll(params).toEqual(expect.objectContaining({ decisionTab: 'letters', roundId: expect.any(String) }))
  await expect(send).toHaveAttribute('aria-current', 'step')
  await page.getByRole('heading', { name: 'Decision letters', exact: true }).waitFor()
  await expect(page.getByRole('group', { name: 'Letter outcome' }).getByRole('button')).toHaveText(['Accepted', 'Not accepted', "Didn't advance", 'Waitlisted'])
  await expect(page.getByRole('button', { name: /^Next:/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Back to Voting room', exact: true }).click()
  await expect.poll(params).toEqual(expect.objectContaining({ decisionTab: 'voting' }))
  await page.goBack(); await expect.poll(params).toEqual(expect.objectContaining({ decisionTab: 'letters' }))

  // Calendar: no All / Meetings / Events switcher; both sections show with "Jump to" links; old type= links still work.
  await open('section=calendar')
  await expect(page.getByRole('group', { name: 'Show', exact: true })).toHaveCount(0)
  const jump = page.getByRole('navigation', { name: 'Calendar sections', exact: true })
  await expect(jump.getByRole('link')).toHaveText(['Meetings', 'Events'])
  await expect(page.getByRole('heading', { name: 'Meetings', exact: true })).toBeVisible()
  // Demo lists the club's events too (lib/demo/campus-events.ts).
  await expect(page.locator('#calendar-events')).toBeVisible()
  await expect(page.getByText(/Events aren’t available in Demo/)).toHaveCount(0)
  await jump.getByRole('link', { name: 'Events', exact: true }).click()
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#calendar-events')
  await expect(page.getByRole('switch', { name: 'Show past', exact: true })).toHaveAttribute('aria-checked', 'false')
  await expect(page.getByRole('combobox', { name: 'Audience', exact: true })).toHaveText(/Audience:?\s*All/)
  await open('section=calendar&type=events')
  await expect(page.getByRole('heading', { name: 'Meetings', exact: true })).toBeAttached()
  await expect(page.locator('#calendar-events')).toBeInViewport()

  // Review applicants opens the full-screen review on Pending; ←/→ move between applicants ("X of N").
  await open('section=recruitment&tool=applicants')
  await page.getByRole('button', { name: 'Review applicants', exact: true }).click()
  const review = page.getByRole('dialog').filter({ has: page.getByRole('navigation', { name: 'Applicant navigation' }) })
  await review.waitFor()
  const position = review.locator('#review-flow-progress')
  const first = await position.textContent()
  await page.keyboard.press('ArrowRight'); await expect(position).not.toHaveText(first)
  await page.keyboard.press('ArrowLeft'); await expect(position).toHaveText(first)

  // The Overview review card lands on Applicants with the review open (removing review=1 from the URL).
  await page.keyboard.press('Escape')
  await open('section=recruitment&tool=applicants&review=1')
  await review.waitFor(); await expect.poll(params).not.toHaveProperty('review')

  assert.deepEqual(errors, [])
})
