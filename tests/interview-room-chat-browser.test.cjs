const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),{spawn}=require('node:child_process'),{chromium}=require('playwright');
test('interviewer chat: closed shows only a count, sends with Enter, keeps notes private and the draft untouched, recovers a failed send, clears when done',async()=>{
 const port='4391',server=spawn(process.execPath,[path.join(__dirname,'helpers/interview-browser-fixture.cjs')],{cwd:path.join(__dirname,'..'),env:{...process.env,OUTCLASS_INTERACTION_PORT:port,OUTCLASS_INTERACTION_BASELINE:process.env.OUTCLASS_INTERACTION_BASELINE||'HEAD'},windowsHide:true,stdio:['ignore','pipe','pipe']});
 let output='';server.stdout.on('data',b=>output+=b);server.stderr.on('data',b=>output+=b);
 const ready=new Promise((resolve,reject)=>{server.stdout.on('data',()=>{if(output.includes('fixture ready:'))resolve()});server.on('exit',code=>reject(Error('Fixture exited '+code+': '+output)))});
 const browser=await chromium.launch({headless:true});const shots=process.env.OUTCLASS_CHAT_SHOTS;
 try{
  await ready;const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));await page.route('**/*',r=>/^(http:\/\/127\.0\.0\.1:4391\/|blob:)/.test(r.request().url())?r.continue():r.abort());
  await page.goto(`http://127.0.0.1:${port}/?mode=after&latency=50&room`);
  const trigger=page.getByRole('button',{name:/^Interviewer chat/});await trigger.waitFor();
  await page.evaluate(()=>{window.interviewFixture.chat=[{id:'a',name:'Sam Lee',mine:false,body:'Strong answer so far'},{id:'b',name:'Sam Lee',mine:false,body:'Can you take the next question?'}]});
  await page.getByRole('button',{name:'Interviewer chat, 2 unread',exact:true}).waitFor({timeout:6000});
  assert.equal((await page.locator('body').innerText()).includes('Strong answer'),false,'no message text while closed');
  await trigger.click();const panel=page.getByRole('region',{name:'Interviewer chat',exact:true}),field=panel.getByRole('textbox',{name:'Message interviewers',exact:true});
  await panel.getByText('Strong answer so far').waitFor();assert.equal(await field.evaluate(e=>e===document.activeElement),true);
  const saves=await page.evaluate(()=>window.interviewFixture.saves.length);
  await field.fill('Yes, I’ll ask about the disagreement');await field.press('Enter');await panel.getByText('Yes, I’ll ask about the disagreement').waitFor();assert.equal(await field.inputValue(),'');
  await page.waitForFunction(()=>window.interviewFixture.chat.length===3);
  await page.evaluate(()=>{window.interviewFixture.fail=true});await field.fill('Second try');await field.press('Enter');
  await panel.getByRole('alert').waitFor();await page.evaluate(()=>{window.interviewFixture.fail=false});await panel.getByRole('button',{name:'Retry',exact:true}).click();
  await page.waitForFunction(()=>window.interviewFixture.chat.length===4);await panel.getByRole('alert').waitFor({state:'detached'});
  assert.equal(await page.evaluate(()=>window.interviewFixture.saves.length),saves,'chatting never writes the private interview draft');
  if(shots)await page.screenshot({path:path.join(shots,'chat-desktop.png')});
  await page.setViewportSize({width:390,height:844});const box=await panel.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=390&&box.y>=0&&box.y+box.height<=844,'fits a phone');
  if(shots)await page.screenshot({path:path.join(shots,'chat-phone.png')});
  await field.press('Escape');await panel.waitFor({state:'detached'});assert.equal(await trigger.evaluate(e=>e===document.activeElement),true);
  await trigger.click();await page.evaluate(()=>{window.interviewFixture.chatOpen=false;window.interviewFixture.chat=[]});
  await panel.getByText('Everyone has submitted, so this chat was cleared.').waitFor({timeout:6000});assert.equal(await field.count(),0);assert.deepEqual(errors,[]);
 }finally{await browser.close();server.kill()}
});
