// Real Chromium, the actual Interview schedule page (RoomManager inside InterviewManagementTabs) and the
// actual "Interviewer access and question editors" section, over the synthetic Demo store on loopback.
// Demo mode is switched off for the page so the notice shows (Demo hides it; see the last test).
const { test } = require('node:test'), assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { fixture } = require('./helpers/scheduling-ui-fixture.cjs');

const live = { '@/contexts/demo-context': "exports.useDemoMode=()=>({ready:true,isDemoEnabled:false})",
  '@/lib/availability-workspace-read': "exports.getRoundStaffingCoverage=async()=>({slots:[],myEligible:false})" };
/** One booked room ("Sample research panel") with a panel nobody approved; every other room approved. */
async function waitingFixture(mocks = live) {
  const f = await fixture({ pipeline: true, followUrl: true, extraMocks: mocks, extraCalls: ['approveInterviewRoomPanel', 'changeInterviewRoomPanel', 'setMemberInterviewOffices', 'setInterviewPanelAssignment'] });
  let waiting, other;
  f.mutate(s => {
    const rooms = s.interviewRooms.filter(r => r.clubId === f.scope.clubId && s.roomBookings.some(b => b.roomId === r.id && b.roundId === r.roundId));
    assert.ok(rooms.length >= 2, 'the seed has booked rooms in two rounds');
    [waiting, other] = rooms; assert.notEqual(waiting.roundId, other.roundId);
    const owner = s.memberships.find(m => m.clubId === f.scope.clubId && m.isOwner);
    for (const room of rooms) Object.assign(room, room === waiting ? { approvedPanelMemberIds: [], panelApprovedBy: null } : { approvedPanelMemberIds: room.panelMemberIds, panelApprovedBy: owner.userId });
  });
  return { f, waiting: { id: waiting.id, roundId: waiting.roundId, name: waiting.name }, otherRound: other.roundId };
}
const section = page => page.locator('#interviewer-access');
const state = page => page.evaluate(() => { const q = new URLSearchParams(location.search), d = document.querySelector('#interviewer-access');
  return { round: q.get('roundId'), schedule: q.get('schedule'), access: q.get('access'), open: !!d?.open, focus: document.activeElement?.tagName, inView: d ? d.getBoundingClientRect().top < innerHeight && d.getBoundingClientRect().bottom > 0 : false }; });

test('owner: the schedule page says panels are waiting, links straight to the section, and the notice clears on approval', async () => {
  const browser = await chromium.launch({ headless: true }), { f, waiting, otherRound } = await waitingFixture();
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    // Arrive on another round's schedule: the notice covers every round.
    await page.goto(`${f.url}?interviewTab=schedule&roundId=${otherRound}&schedule=rooms`);
    const notice = page.getByRole('status').filter({ hasText: 'Panels waiting for approval' });
    await notice.waitFor();
    assert.match(await notice.innerText(), /1 room’s interviewers can’t open their booked interviews until you approve them\./);
    const link = notice.getByRole('link', { name: 'Review interviewers' });
    const href = new URL(await link.getAttribute('href'), f.url);
    assert.deepEqual(['interviewTab', 'roundId', 'schedule', 'access'].map(k => href.searchParams.get(k)), ['schedule', waiting.roundId, 'review', 'open']);
    assert.equal((await state(page)).open, false);
    // Keyboard: the link is reachable and Enter follows it in place.
    await link.focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#interviewer-access')?.open && document.activeElement?.tagName === 'SUMMARY');
    assert.deepEqual(await state(page), { round: waiting.roundId, schedule: 'review', access: 'open', open: true, focus: 'SUMMARY', inView: true });
    assert.equal((await section(page).locator('> summary').innerText()).trim(), 'Interviewer access and question editors');
    const card = section(page).locator('div.rounded-lg', { has: page.getByRole('heading', { name: waiting.name, exact: true }) });
    await card.getByText(/Needs owner approval/).waitFor();
    // Approving there clears the notice without a reload.
    await card.getByRole('button', { name: 'Approve access' }).click();
    await section(page).getByText('Access approved. These interviewers can now enter their booked interviews.').waitFor();
    await notice.waitFor({ state: 'detached' });
    assert.deepEqual(f.writes.map(w => w.name), ['approveInterviewRoomPanel']);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await f.close(); }
});

test('a link with access=open (the owner’s notification) lands on the open section; closing it stays closed; Back reopens it', async () => {
  const browser = await chromium.launch({ headless: true }), { f, waiting } = await waitingFixture();
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(15000);
    const { interviewerAccessHref } = require('./helpers/demo-harness.cjs').harness().load('lib/interview-panel-approval.ts');
    const target = new URL(interviewerAccessHref(f.scope.clubId, waiting.roundId), 'https://out-class.net');
    await page.goto(f.url + target.search);
    await page.waitForFunction(() => document.querySelector('#interviewer-access')?.open && document.activeElement?.tagName === 'SUMMARY');
    assert.deepEqual(await state(page), { round: waiting.roundId, schedule: 'review', access: 'open', open: true, focus: 'SUMMARY', inView: true });
    await section(page).locator('> summary').click();
    assert.equal((await state(page)).open, false);
    // Moving to another step drops the arrival flag, so coming back by the stepper doesn't reopen it.
    await page.getByRole('button', { name: /Back: Set interview times/ }).click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get('schedule') === 'rooms');
    assert.equal((await state(page)).access, null);
    assert.equal(await section(page).isVisible(), false);
    // Browser Back returns to the link's own URL, which opens the section again.
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get('access') === 'open' && document.querySelector('#interviewer-access')?.open);
    assert.equal(await section(page).isVisible(), true);
  } finally { await browser.close(); await f.close(); }
});

test('someone who schedules but isn’t an owner is told an owner must approve, with no link to a section they don’t have', async () => {
  const browser = await chromium.launch({ headless: true }), { f, waiting } = await waitingFixture();
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(15000);
    await page.addInitScript(() => { let value; Object.defineProperty(window, 'initial', { configurable: true, get: () => value, set(next) { for (const m of next.user.memberships) m.isOwner = false; value = next; } }); });
    await page.goto(`${f.url}?interviewTab=schedule&roundId=${waiting.roundId}&schedule=review&access=open`);
    const notice = page.getByRole('status').filter({ hasText: 'Panels waiting for approval' });
    await notice.waitFor();
    assert.match(await notice.innerText(), /1 room’s interviewers can’t open their booked interviews until an owner approves them\./);
    assert.equal(await notice.getByRole('link').count(), 0);
    assert.equal(await section(page).count(), 0);
  } finally { await browser.close(); await f.close(); }
});

test('Demo shows no waiting notice: its sample interviews open by assignment, not approval', async () => {
  const browser = await chromium.launch({ headless: true }), { f } = await waitingFixture({});
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(15000);
    await page.goto(`${f.url}?interviewTab=schedule`);
    await page.locator('.ir-manager').waitFor();
    await page.getByRole('heading', { name: 'Interview schedule' }).waitFor();
    assert.equal(await page.getByText('Panels waiting for approval').count(), 0);
  } finally { await browser.close(); await f.close(); }
});
