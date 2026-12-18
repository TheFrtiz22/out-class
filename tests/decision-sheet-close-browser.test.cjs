const {test}=require('node:test'),assert=require('node:assert/strict'),http=require('node:http')
const {chromium}=require('playwright'),{bundle}=require('./helpers/browser-bundle.cjs')
// The upload panel holds no unsaved work (the sheet stays on the leader's computer; staging saves when it
// succeeds), so closing it never asks "Close this workflow? Unsaved changes will be lost." — including
// after Stage is refused because applicants changed. Closing still waits while staging is running.
test('decision sheet panel: closing after a preview or a refused Stage asks nothing; closing mid-stage waits',{timeout:90000},async()=>{
 const js=bundle(`import React from'react';import{createRoot}from'react-dom/client';import{ActionWorkflow}from'@/components/product/action-workflow';import{DecisionSheetImporter}from'@/components/decision-sheet-importer';
  function App(){const[open,setOpen]=React.useState(true);window.isOpen=open;return <><button onClick={()=>setOpen(true)}>Reopen</button><ActionWorkflow title="Upload decision sheet" description="Stage decisions." open={open} onOpenChange={setOpen} presentation="sheet"><DecisionSheetImporter clubId="club" decideHref="/decide"/></ActionWorkflow></>}
  createRoot(document.getElementById('root')).render(<App/>);`,{
  'next/link':`module.exports=require('react').forwardRef((p,ref)=>require('react').createElement('a',{...p,ref}))`,
  '@/lib/autosave-navigation':`exports.flushEditors=async()=>{}`,
  '@/actions/decision-sheet':`const ok=data=>({$action:'outclass.action/v1',ok:true,data});
   const row={rowNumber:2,status:'READY',message:'',warnings:[],applicationId:'a',applicant:'Ada Lee',outcome:'ACCEPT',decision:'Accept',target:null,expectedStatus:'IN_REVIEW',expectedRoundId:'r',note:null};
   exports.previewDecisionSheet=async()=>ok({rows:[row],summary:{ready:1,skipped:0,problems:0,notes:0},planKey:'k',alreadyImportedAt:null});
   exports.confirmDecisionSheet=async()=>{if(window.hold)await new Promise(r=>window.release=r);return {$action:'outclass.action/v1',ok:false,error:'Some applicants changed since the preview. Check the updated rows and stage again.',code:'CONFLICT'}}`,
 })
 const server=http.createServer((_q,res)=>{res.setHeader('Content-Type','text/html');res.end('<meta charset="utf-8"><div id="root"></div><script>'+js+'</script>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser
 try{
  browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage();const base='http://127.0.0.1:'+server.address().port
  await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
  const upload=async()=>{await page.getByLabel('Choose the filled-in sheet (CSV)').setInputFiles({name:'sheet.csv',mimeType:'text/csv',buffer:Buffer.from('OutClass ID,Outcome\r\n00000000-0000-4000-8000-000000000001,Accept\r\n')});await page.getByRole('button',{name:'Stage 1 decision'}).waitFor()}
  const closesQuietly=async label=>{await page.getByRole('button',{name:'Done'}).click();await page.waitForFunction(()=>window.isOpen===false);assert.equal(await page.getByText('Close this workflow?').count(),0,label)}
  await page.goto(base);await upload();await closesQuietly('after a preview')
  await page.getByRole('button',{name:'Reopen'}).click();await upload()
  await page.getByRole('button',{name:'Stage 1 decision'}).click();await page.getByRole('alert').filter({hasText:'changed since the preview'}).waitFor();await page.getByRole('button',{name:'Stage 1 decision'}).waitFor()
  await closesQuietly('after Stage was refused')
  // While staging runs, Done does nothing until it finishes.
  await page.getByRole('button',{name:'Reopen'}).click();await upload();await page.evaluate(()=>window.hold=true)
  await page.getByRole('button',{name:'Stage 1 decision'}).click();await page.getByText('Staging decisions…').waitFor()
  await page.getByRole('button',{name:'Done'}).click();await page.waitForTimeout(300);assert.equal(await page.evaluate(()=>window.isOpen),true,'closing waits while staging runs')
  await page.evaluate(()=>{window.hold=false;window.release()})
 }finally{await browser?.close();await new Promise(r=>server.close(r))}
})
