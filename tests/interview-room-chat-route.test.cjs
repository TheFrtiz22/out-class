const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
function load(file,mocks){const m={exports:{}},code=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText.replace(/Promise\.resolve\(\)\.then\(\(\) => (?:__importStar\()?require\(("[^"]+")\)\)?\)/g,'Promise.resolve(require($1))');new Function('require','module','exports',code)(n=>{if(n in mocks)return mocks[n];throw Error('unexpected import '+n)},m,m.exports);return m.exports;}
function route(actions,extra={}){return load('app/api/interview-chat/route.ts',{'@/actions/interview-chat':actions,'@/lib/request-origin':{sameOriginRequest:()=>extra.origin!==false},'@/lib/rate-limit':{RATE_LIMITS:{interviewChat:{}},limitRequest:()=>extra.limited||null}});}
const post=body=>({text:async()=>body}),never=async()=>{throw Error('action must not run')};
test('chat route: answers are private, and bad, foreign, oversized or rate-limited sends never reach the action',async()=>{
 const seen=[],ok=route({getInterviewChat:async s=>{seen.push(s);return {ok:true}},sendInterviewChatMessage:async s=>{seen.push(s);return {ok:true}}});
 const got=await ok.GET({nextUrl:new URL('http://x/?clubId=c&applicationId=a&roundId=r&extra=1')});assert.equal(got.status,200);assert.equal(got.headers.get('cache-control'),'private, no-store');
 assert.equal((await ok.POST(post('{"body":"hi"}'))).status,200);assert.deepEqual(seen,[{clubId:'c',applicationId:'a',roundId:'r'},{body:'hi'}]);
 const actions={getInterviewChat:never,sendInterviewChatMessage:never};
 assert.equal((await route(actions,{origin:false}).POST(post('{}'))).status,403);assert.equal((await route(actions,{limited:new Response(null,{status:429})}).POST(post('{}'))).status,429);
 assert.equal((await route(actions).POST(post('x'.repeat(8001)))).status,413);assert.equal((await route(actions).POST(post('not json'))).status,400);
});
test('chat route: signed-out is 401, other failures 503, and logs carry no message',async()=>{
 const warn=console.warn,logs=[];console.warn=l=>logs.push(l);
 try{
  const out=route({getInterviewChat:async()=>{throw Object.assign(Error('x'),{digest:'NEXT_REDIRECT;replace;/login'})},sendInterviewChatMessage:async()=>{throw Error('secret words')}});
  assert.equal((await out.GET({nextUrl:new URL('http://x/')})).status,401);assert.equal(logs.length,0);
  assert.equal((await out.POST(post('{}'))).status,503);assert.equal(logs.length,1);assert.doesNotMatch(logs[0],/secret/);
 }finally{console.warn=warn}
});
test('live signal: joins the private topic after auth, reports drops, and is silent once closed',async()=>{
 const steps=[];let status,signal,opts;const channel={on:(k,f,h)=>{assert.deepEqual([k,f],['broadcast',{event:'chat'}]);signal=h;},subscribe:h=>{status=h;steps.push('join')}};
 const client=load('lib/interview-chat-client.ts',{'@/utils/supabase/client':{createClient:()=>({realtime:{setAuth:async()=>{steps.push('auth')}},channel:(n,o)=>{opts=[n,o];return channel},removeChannel:()=>steps.push('left')})}});
 const seen=[],c=client.joinInterviewChat('topic',{signal:()=>seen.push('signal'),ready:()=>seen.push('ready'),failed:()=>seen.push('failed')});
 await new Promise(r=>setTimeout(r,10));assert.deepEqual(steps,['auth','join']);assert.deepEqual(opts,['topic',{config:{private:true}}]);
 status('SUBSCRIBED');signal({});status('CHANNEL_ERROR');c.close();signal({});status('CLOSED');assert.deepEqual(seen,['ready','signal','failed']);assert.equal(steps.at(-1),'left');
});
