const {test}=require('node:test'),assert=require('node:assert/strict'),http=require('node:http')
const {chromium}=require('playwright'),{bundle}=require('./helpers/browser-bundle.cjs')
// Applicants ⋯: Export and Import open in place under their row, inside the menu's own scroll box, so nothing is
// clipped the way a flyout submenu was (it only grew the scrollbar). Built from the real dropdown parts, with the
// same row/group pattern as live-leader-workspace.tsx (pinned there by live-applicant-views.test.cjs), in a window
// short enough that the menu scrolls.
test('Applicants ⋯ menu: Export and Import expand in place, stay open, and their items work',{timeout:90000},async()=>{
 const js=bundle(`import React from'react';import{createRoot}from'react-dom/client';
  import{DropdownMenu,DropdownMenuContent,DropdownMenuGroup,DropdownMenuItem,DropdownMenuSeparator,DropdownMenuTrigger}from'@/components/ui/dropdown-menu';
  function App(){const[section,setSection]=React.useState(null);const[picked,setPicked]=React.useState('');window.picked=picked
   const row=(key,label)=><DropdownMenuItem aria-expanded={section===key} onSelect={e=>{e.preventDefault();setSection(s=>s===key?null:key)}}>{label}</DropdownMenuItem>
   const item=label=><DropdownMenuItem className="pl-8" onSelect={()=>setPicked(label)}>{label}</DropdownMenuItem>
   return <div style={{display:'flex',justifyContent:'flex-end',padding:8}}><DropdownMenu onOpenChange={open=>{if(!open)setSection(null)}}>
    <DropdownMenuTrigger asChild><button aria-label="More applicant tools">⋯</button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="min-w-52">
     {row('export','Export')}
     {section==='export'&&<DropdownMenuGroup aria-label="Export"><DropdownMenuItem asChild className="pl-8"><a href="#applicants" onClick={e=>{e.preventDefault();setPicked('Applicants')}}>Applicants</a></DropdownMenuItem>{item('Answers')}{item('Interview results')}{item('Reviewer scores')}{item('Decisions')}<DropdownMenuSeparator className="ml-8"/>{item('Several at once…')}{item('Decision sheet…')}</DropdownMenuGroup>}
     {row('import','Import')}
     {section==='import'&&<DropdownMenuGroup aria-label="Import">{item('Upload: Decision sheet…')}{item('Applicants from another form…')}{item('Imported applicants')}</DropdownMenuGroup>}
     <DropdownMenuSeparator/>{item('Grading categories')}{item('Recruiting settings')}
    </DropdownMenuContent></DropdownMenu></div>}
  createRoot(document.getElementById('root')).render(<App/>);`,{})
 const server=http.createServer((_q,res)=>{res.setHeader('Content-Type','text/html');res.end('<meta charset="utf-8"><div id="root"></div><script>'+js+'</script>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser
 try{
  browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage({viewport:{width:420,height:260}});const base='http://127.0.0.1:'+server.address().port
  await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort())
  await page.goto(base)
  const open=async()=>{await page.getByRole('button',{name:'More applicant tools'}).click();await page.getByRole('menu').waitFor()}
  const menu=page.getByRole('menu')
  await open()
  const exp=menu.getByRole('menuitem',{name:'Export',exact:true})
  assert.equal(await exp.getAttribute('aria-expanded'),'false')
  assert.equal(await menu.getByRole('menuitem',{name:'Answers'}).count(),0,'collapsed until chosen')
  // Clicking Export opens its items in the same menu, which stays open.
  await exp.click()
  assert.equal(await exp.getAttribute('aria-expanded'),'true')
  assert.equal(await menu.count(),1,'the menu stays open')
  const decisions=menu.getByRole('menuitem',{name:'Decisions',exact:true})
  await decisions.scrollIntoViewIfNeeded()
  const box=await decisions.boundingBox(),menuBox=await menu.boundingBox()
  assert.ok(box&&box.height>0&&box.y>=menuBox.y&&box.y+box.height<=menuBox.y+menuBox.height+1,'a scrolled-to item is inside the visible menu, not clipped')
  assert.equal(await menu.getByRole('menuitem').count(),11,'Export, its 7 items, Import, and the two settings')
  await decisions.click();await page.waitForFunction(()=>window.picked==='Decisions')
  assert.equal(await page.getByRole('menu').count(),0,'choosing an item closes the menu')
  // Reopening starts collapsed; Import works the same way and replaces Export; the keyboard reaches its items.
  await open()
  assert.equal(await menu.getByRole('menuitem',{name:'Answers'}).count(),0,'closing collapsed the section')
  await menu.getByRole('menuitem',{name:'Export',exact:true}).click()
  await menu.getByRole('menuitem',{name:'Import',exact:true}).click()
  assert.equal(await menu.getByRole('menuitem',{name:'Answers'}).count(),0,'one section open at a time')
  assert.ok(await menu.getByRole('menuitem',{name:'Imported applicants'}).isVisible())
  await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'})
  // Keyboard only: open ⋯, arrow to Import, Enter expands it in place, the next arrow lands on its first item.
  const focusOn=async(name,label)=>{await page.waitForFunction(n=>document.activeElement?.textContent===n,name,{timeout:3000}).catch(()=>{});assert.equal(await page.evaluate(()=>document.activeElement?.textContent),name,label)}
  await page.getByRole('button',{name:'More applicant tools'}).focus();await page.keyboard.press('Enter');await menu.waitFor()
  await focusOn('Export','Enter opens ⋯ on its first row')
  await page.keyboard.press('ArrowDown');await focusOn('Import')
  await page.keyboard.press('Enter');assert.equal(await menu.getByRole('menuitem',{name:'Import',exact:true}).getAttribute('aria-expanded'),'true')
  await page.keyboard.press('ArrowDown');await focusOn('Upload: Decision sheet…','arrow keys move into the opened section')
  await page.keyboard.press('Enter');await page.waitForFunction(()=>window.picked==='Upload: Decision sheet…')
  // Choosing the open row again collapses it.
  await open();const imp=menu.getByRole('menuitem',{name:'Import',exact:true});await imp.click();await imp.click()
  assert.equal(await imp.getAttribute('aria-expanded'),'false')
  assert.equal(await menu.getByRole('menuitem',{name:'Imported applicants'}).count(),0)
 }finally{await browser?.close();server.close()}
})
