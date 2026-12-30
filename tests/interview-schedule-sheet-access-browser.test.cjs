// The Interview schedule page for a member granted "Upload and approve interview schedules" without
// "Manage interview slots": the sheet's items and the pending review, and none of the scheduler.
// Real components in Chromium; the server actions are recorded stubs (their rules are covered against
// real PostgreSQL in interview-schedule-native.test.cjs).
const { test } = require('node:test'), assert = require('node:assert/strict'), http = require('node:http')
const { chromium } = require('playwright'), { bundle } = require('./helpers/browser-bundle.cjs')

const clubId = '00000000-0000-4000-8000-000000000001'
const row = { rowNumber: 2, status: 'READY', message: '', warnings: [], applicationId: 'a1', applicant: 'Ada Test', when: 'Mon, Feb 4, 6:00 PM EST – 6:30 PM', room: 'Room A', interviewers: ['Ivy Test'],
  plan: {}, expectedBookingId: null, expectedRoundId: null, expectedStatus: null }
const pending = { id: 'import-1', filename: 'schedule.csv', uploadedBy: 'Manager Test', uploadedAt: '2030-02-01T15:00:00.000Z', rows: [row],
  summary: { ready: 1, moves: 0, unchanged: 0, skipped: 0, problems: 0 }, planKey: 'plan-1', timezone: 'America/New_York', approvesPanels: false, leavesPanelsWaiting: true }

function fixture() {
  const code = bundle(`import React from'react';import{createRoot}from'react-dom/client';import{InterviewManagementTabs}from'@/components/interview-management-tabs';import{InterviewSchedulerView}from'@/components/views/interview-scheduler-view';
   createRoot(document.getElementById('root')).render(location.search.includes('legacy')?<InterviewSchedulerView onNavigate={()=>{}}/>:<InterviewManagementTabs clubId="${clubId}" initialTab={new URLSearchParams(location.search).get('interviewTab')||undefined}/>)`, {
    'next/link': "const React=require('react');module.exports=p=>React.createElement('a',{href:p.href,className:p.className},p.children)",
    'next/dynamic': "const React=require('react');module.exports=load=>{const C=React.lazy(()=>load().then(c=>({default:c})));return p=>React.createElement(React.Suspense,{fallback:null},React.createElement(C,p))}",
    '@/contexts/auth-context': `exports.useAuth=()=>({loading:false,activeClubId:'${clubId}',user:{id:'u1',memberships:[{id:'m1',clubId:'${clubId}',isOwner:false,status:'ACTIVE',interviewOffices:[],...window.__member}]}})`,
    '@/contexts/demo-context': "exports.useDemoMode=()=>({ready:true,isDemoEnabled:location.search.includes('demo')})",
    '@/lib/workspace-api': "exports.getAssignedInterviewRooms=async()=>[]",
    '@/components/interview-kit-editor': "exports.ClubInterviewKitSettings=()=>require('react').createElement('p',null,'Question kits')",
    '@/components/interview-access-setup': "exports.InterviewAccessSetup=()=>require('react').createElement('p',null,'Interview access')",
    '@/components/interviews/interview-rooms-list': "exports.InterviewRoomsList=()=>require('react').createElement('p',null,'Assigned rooms')",
    // The full scheduler: mounting it would call "interviews.manage" actions, so the sheet-only page must never render it.
    '@/components/interviews/room-manager': "exports.RoomManager=()=>{window.__scheduler=true;return require('react').createElement('p',null,'Full scheduler')}",
    '@/actions/interview-schedule': `const call=(name,data)=>async(...args)=>{(window.__calls=window.__calls||[]).push([name,...args]);return typeof data==='function'?data():data};
      exports.getPendingInterviewSchedule=call('pending',()=>window.__pending??null);
      exports.approveInterviewSchedule=call('approve',()=>{window.__pending=null;return{booked:1,moved:0,rooms:1,panelsApproved:false}});
      exports.discardInterviewSchedule=call('discard',()=>{window.__pending=null;return{discarded:true}});
      exports.previewInterviewSchedule=call('preview',{rows:[],summary:{ready:0,moves:0,unchanged:0,skipped:0,problems:0},planKey:'',timezone:'America/New_York'});
      exports.saveInterviewSchedule=call('save',{id:'import-2'})`,
  })
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/club-exports')) { server.downloads.push(req.url); res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', 'attachment; filename="schedule.csv"'); return res.end('OutClass ID\n') }
    res.setHeader('Content-Type', `${req.url === '/fixture.js' ? 'application/javascript' : 'text/html'}; charset=utf-8`)
    res.end(req.url === '/fixture.js' ? code : '<div id="root"></div><script src="/fixture.js"></script>')
  })
  server.downloads = []
  return server
}
async function open(browser, server, member, { pendingSchedule = null, query = '' } = {}) {
  const page = await browser.newPage({ acceptDownloads: true }); page.setDefaultTimeout(10000)
  page.errors = []; page.on('pageerror', e => page.errors.push(e.message))
  await page.addInitScript(([m, p]) => { window.__member = m; window.__pending = p }, [member, pendingSchedule])
  await page.goto(`http://127.0.0.1:${server.address().port}/${query}`)
  return page
}
const club = { features: { csvExport: true } }
const menuItems = async page => { await page.getByRole('button', { name: 'More scheduling actions' }).click(); const items = await page.getByRole('menuitem').allTextContents(); await page.keyboard.press('Escape'); return items }

test('interview schedule sheet without "Manage interview slots": the page, its sheet items and the pending review, and no scheduler', async () => {
  const server = fixture(); await new Promise(r => server.listen(0, '127.0.0.1', r))
  let browser
  try {
    browser = await chromium.launch({ headless: true })
    // 1. The permission with identified applicants, nothing else: the Interview schedule page with Upload and the review.
    let page = await open(browser, server, { permissions: ['interviews.import', 'applicants.identify'], club }, { pendingSchedule: pending })
    await page.getByRole('heading', { name: 'Interview schedule', exact: true }).waitFor()
    assert.deepEqual(await menuItems(page), ['Upload schedule sheet…'], 'no download without export access, and no scheduler items')
    for (const absent of ['Full scheduler', 'Interview access', 'Assigned rooms', 'Question kits', 'Set my availability']) assert.equal(await page.getByText(absent).count(), 0, absent)
    assert.equal(await page.getByRole('tab').count(), 0, 'one page, so no tab row')
    assert.equal(await page.evaluate(() => !!window.__scheduler), false, 'the scheduler never mounted')
    // The pending upload is announced on the page; Review opens it; Approve books it through the server action.
    await page.getByText('Interview schedule waiting for approval').waitFor()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    const review = page.getByRole('dialog', { name: 'Approve new times' })
    await review.getByRole('cell', { name: 'Ada Test' }).waitFor()
    assert.match(await review.textContent(), /New rooms’ panels then need an owner’s approval/)
    await review.getByRole('button', { name: 'Approve 1 new time' }).click()
    await review.getByText('1 booked · 1 new room').waitFor()
    const calls = await page.evaluate(() => window.__calls)
    assert.deepEqual(calls.find(c => c[0] === 'approve'), ['approve', { clubId, importId: 'import-1', planKey: 'plan-1' }])
    assert.ok(calls.every(c => ['pending', 'approve'].includes(c[0])), 'only schedule-sheet actions ran')
    await page.keyboard.press('Escape')
    assert.equal(await page.getByText('Interview schedule waiting for approval').count(), 0, 'the notice clears once approved')
    // Upload schedule sheet… opens the upload sheet.
    await page.getByRole('button', { name: 'More scheduling actions' }).click()
    await page.getByRole('menuitem', { name: 'Upload schedule sheet…' }).click()
    await page.getByRole('dialog', { name: 'Upload schedule sheet' }).waitFor()
    assert.deepEqual(page.errors, []); await page.close()

    // 2. Discard from the review.
    page = await open(browser, server, { permissions: ['interviews.import', 'applicants.identify'], club }, { pendingSchedule: pending, query: '?interviewTab=schedule' })
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    await page.getByRole('dialog', { name: 'Approve new times' }).getByRole('button', { name: 'Discard' }).click()
    // Discard asks first (#792); confirming sends it.
    await page.getByRole('alertdialog', { name: 'Discard this schedule?' }).getByRole('button', { name: 'Discard schedule' }).click()
    await page.waitForFunction(() => window.__calls.some(c => c[0] === 'discard'))
    assert.deepEqual((await page.evaluate(() => window.__calls)).find(c => c[0] === 'discard'), ['discard', { clubId, importId: 'import-1' }])
    await page.getByText('Interview schedule waiting for approval').waitFor({ state: 'detached' })
    assert.deepEqual(page.errors, []); await page.close()

    // 3. With "Export club data to CSV" too: Download schedule sheet, for every interview round (this page has no round filter).
    page = await open(browser, server, { permissions: ['interviews.import', 'applicants.identify', 'data.export'], club })
    await page.getByRole('heading', { name: 'Interview schedule', exact: true }).waitFor()
    assert.deepEqual(await menuItems(page), ['Download schedule sheet', 'Upload schedule sheet…'])
    await page.getByRole('button', { name: 'More scheduling actions' }).click()
    const download = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'Download schedule sheet' }).click(); await download
    assert.deepEqual(server.downloads, [`/api/club-exports?clubId=${clubId}&kind=interview-schedule`])
    assert.equal(await page.evaluate(() => !!window.__scheduler), false)
    assert.deepEqual(page.errors, []); await page.close()

    // 4. An interviewer who also holds the permission: My interviews, Schedule (the sheet) and Questions as tabs.
    page = await open(browser, server, { permissions: ['interviews.import', 'applicants.identify', 'applications.review'], club })
    await page.getByText('Assigned rooms').waitFor()
    assert.deepEqual(await page.getByRole('tab').allTextContents(), ['My interviews', 'Schedule', 'Questions'])
    assert.equal(await page.getByRole('link', { name: 'Set my availability' }).count(), 1, 'interviewers keep their availability link')
    await page.getByRole('tab', { name: 'Schedule', exact: true }).click()
    await page.getByRole('heading', { name: 'Interview schedule', exact: true }).waitFor()
    assert.deepEqual(await menuItems(page), ['Upload schedule sheet…'])
    assert.equal(await page.evaluate(() => !!window.__scheduler), false)
    assert.deepEqual(page.errors, []); await page.close()

    // 5. What the server refuses stays hidden: the permission without identified applicants, and a club with the switch off.
    for (const member of [{ permissions: ['interviews.import'], club }, { permissions: ['interviews.import', 'applicants.identify', 'data.export'], club: { features: { csvExport: false } } }]) {
      page = await open(browser, server, member, { pendingSchedule: pending, query: '?interviewTab=schedule' })
      await page.getByText('Question kits').waitFor()
      assert.equal(await page.getByRole('heading', { name: 'Interview schedule' }).count(), 0)
      assert.equal(await page.getByRole('button', { name: 'More scheduling actions' }).count(), 0)
      assert.equal(await page.evaluate(() => (window.__calls || []).length), 0, 'no schedule action is even asked')
      assert.deepEqual(page.errors, []); await page.close()
    }

    // The older Interview Scheduler entry follows the same rule, and Demo Mode never offers the sheet.
    const sheetOnly = { permissions: ['interviews.import', 'applicants.identify'], club }
    page = await open(browser, server, sheetOnly, { query: '?legacy' })
    await page.getByRole('heading', { name: 'Interview schedule', exact: true }).waitFor(); await page.close()
    page = await open(browser, server, { permissions: ['interviews.import'], club }, { query: '?legacy' })
    await page.getByText('Choose a club where you manage interview scheduling.').waitFor(); await page.close()
    page = await open(browser, server, sheetOnly, { query: '?demo' })
    await page.getByText('Question kits').waitFor()
    assert.equal(await page.getByRole('button', { name: 'More scheduling actions' }).count(), 0); await page.close()

    // 6. "Manage interview slots" still gets the full scheduler, which carries the sheet itself.
    page = await open(browser, server, { permissions: ['interviews.manage', 'interviews.import', 'applicants.identify'], club }, { query: '?interviewTab=schedule' })
    await page.getByText('Full scheduler').waitFor()
    assert.equal(await page.getByRole('heading', { name: 'Interview schedule' }).count(), 0, 'not the sheet-only page as well')
    assert.deepEqual(page.errors, []); await page.close()
  } finally { await browser?.close(); server.closeAllConnections(); await new Promise(r => server.close(r)) }
})
