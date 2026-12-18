const {test}=require('node:test'),assert=require('node:assert/strict'),http=require('node:http')
const {chromium}=require('playwright'),{bundle}=require('./helpers/browser-bundle.cjs')
// First sign-in step "When are you usually free?": a new account with an empty week must be told, before
// and after pressing Continue, that ticking "I don't have regular free time right now" lets it through.
test('free-time step: an empty week is pointed to the no-free-time choice, and ticking it continues',{timeout:90000},async()=>{
 const js=bundle(`import React from'react';import{createRoot}from'react-dom/client';import{AvailabilityRequirementScreen}from'@/components/availability/availability-requirement-screen';
  const initial={schedule:{weekly:[[],[],[],[],[],[],[]],weeklySubmitted:false,exceptions:{}}};
  createRoot(document.getElementById('root')).render(<AvailabilityRequirementScreen initial={initial}/>);`,{
  'next/navigation':`exports.useRouter=()=>({refresh:()=>{window.refreshed=true}})`,
  // The week editor is a tall grid; a fixed-height stand-in keeps the checkbox below the fold, as in the app.
  'next/dynamic':`module.exports=load=>{const React=require('react');return props=>{const[C,setC]=React.useState(null);React.useEffect(()=>{load().then(c=>setC(()=>c))},[]);return C?React.createElement(C,props):null}}`,
  '@/components/availability/my-availability':`exports.AvailabilityEditor=()=>require('react').createElement('div',{style:{height:'1600px'}},'Your usual week')`,
  '@/components/auth/account-unavailable-sign-out':`exports.AccountUnavailableSignOut=()=>null`,
  '@/lib/autosave-navigation':`exports.flushEditors=async()=>{}`,
  // Same rule as actions/availability.ts: an empty week needs the explicit choice.
  '@/actions/availability':`const {AVAILABILITY_REQUIRED_MESSAGE}=require('@/lib/availability-requirement');exports.completeAvailabilityRequirement=async input=>{(window.calls=window.calls||[]).push(input);return input.noRegularTime?{$action:'outclass.action/v1',ok:true,data:{ok:true}}:{$action:'outclass.action/v1',ok:false,error:AVAILABILITY_REQUIRED_MESSAGE,code:'ACTION_ERROR'}}`,
 })
 const server=http.createServer((_q,res)=>{res.setHeader('Content-Type','text/html');res.end('<meta charset="utf-8"><div id="root"></div><script>'+js+'</script>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser
 try{
  browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage({viewport:{width:390,height:800}});const base='http://127.0.0.1:'+server.address().port
  await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
  await page.goto(base);await page.getByRole('heading',{name:'When are you usually free?'}).waitFor()
  // Said up front, next to the heading, not only after a refused Continue.
  assert.match(await page.locator('#availability-requirement').innerText(),/or tick “I don’t have regular free time right now” below/)
  await page.getByRole('button',{name:'Continue'}).click()
  await page.getByRole('alert').waitFor();assert.match(await page.getByRole('alert').innerText(),/confirm that you have no regular free time/)
  const box=page.getByRole('checkbox',{name:'I don’t have regular free time right now'})
  await page.waitForFunction(()=>document.activeElement?.type==='checkbox')
  assert.equal(await box.evaluate(el=>el===document.activeElement),true,'the checkbox that lets them continue gets focus')
  assert.ok(await box.isVisible()&&(await box.boundingBox()).y<800,'and is scrolled into view')
  await page.keyboard.press('Space');await page.getByRole('button',{name:'Continue'}).click()
  await page.waitForFunction(()=>window.refreshed===true)
  assert.deepEqual(await page.evaluate(()=>window.calls),[{noRegularTime:false},{noRegularTime:true}])
 }finally{await browser?.close();await new Promise(r=>server.close(r))}
})
