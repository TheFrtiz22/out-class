const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
const flush=()=>new Promise(r=>setImmediate(r)),view=body=>({open:true,channel:'topic',messages:[{id:body,body}]});
function harness({accompanied=true}={}){
 const slots=[],effects=[],cleanups=[],timers=new Map(),reads=[],joins=[],changed=(a,b)=>!a||b.some((v,i)=>v!==a[i]);let index=0,id=0,now=0,dirty=false,revoked=0,value;
 const react={useState(v){const i=index++;if(!(i in slots))slots[i]=v;return[slots[i],x=>{if(slots[i]!==x){slots[i]=x;dirty=true}}]},useRef(v){const i=index++;return slots[i]??={current:v}},useCallback(fn,deps){const i=index++;if(!slots[i]||changed(slots[i].deps,deps))slots[i]={fn,deps};return slots[i].fn},useEffect(fn,deps){const i=index++;if(changed(slots[i],deps)){slots[i]=deps;effects.push(()=>{cleanups[i]?.();cleanups[i]=fn()})}}};
 const mocks={react,'@/lib/workspace-api':{getInterviewChat:()=>new Promise((resolve,reject)=>reads.push({resolve,reject}))},'@/lib/interview-chat':{CHAT_FALLBACK_POLL_MS:600},'@/lib/interview-chat-client':{joinInterviewChat:(topic,h)=>{joins.push({topic,...h});return{close(){joins.closed=(joins.closed||0)+1}}}},'@/lib/action-result':{isAccessRevoked:e=>e.code==='ACCESS_REVOKED'}};
 const m={exports:{}},code=ts.transpileModule(fs.readFileSync('hooks/use-interview-chat.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 new Function('require','module','exports','setTimeout','clearTimeout','document','Date',code)(n=>mocks[n],m,m.exports,(fn,ms)=>{timers.set(++id,{fn,ms});return id},t=>timers.delete(t),{visibilityState:'visible'},{now:()=>now});
 const render=()=>{do{dirty=false;index=0;value=m.exports.useInterviewChat({clubId:'c',applicationId:'a',roundId:'r'},accompanied,()=>revoked++);while(effects.length)effects.shift()()}while(dirty);return value};
 return{reads,joins,timers,render,revoked:()=>revoked,delays:()=>[...timers.values()].map(t=>t.ms),wait(ms){now+=ms},fire(){const p=[...timers.values()];timers.clear();p.forEach(t=>t.fn())},shown:()=>render().chat?.messages[0]?.body,unmount(){cleanups.forEach(f=>f?.())},
  open(){const v=render();v.apply(v.begin(),view('first'));render()}};
}
test('a signal reads at once; one arriving mid-read asks for one more; an older answer never replaces a newer one',async()=>{
 const h=harness();h.open();h.joins[0].ready();h.render();assert.equal(h.reads.length,1);assert.deepEqual(h.delays(),[],'connected: no repeated reads');
 h.joins[0].signal();assert.equal(h.reads.length,1);h.reads[0].resolve(view('second'));await flush();assert.equal(h.reads.length,2);
 h.reads[1].resolve(view('third'));await flush();assert.equal(h.shown(),'third');
 const v=h.render(),first=v.begin(),later=v.begin();v.apply(later,view('new'));v.apply(first,view('stale'));assert.equal(h.shown(),'new');
});
test('a signal does not wait behind a read that hangs',async()=>{
 const h=harness();h.open();h.joins[0].ready();h.render();h.wait(800);h.joins[0].signal();assert.equal(h.reads.length,2);
 h.reads[1].resolve(view('fresh'));await flush();assert.equal(h.shown(),'fresh');h.reads[0].resolve(view('late'));await flush();assert.equal(h.shown(),'fresh');
});
test('without live signals an accompanied viewer re-reads every 600 ms, backs off on failures, and rejoins',async()=>{
 const h=harness();h.open();h.joins[0].failed();h.render();assert.deepEqual(h.delays().sort(),[10000,600]);
 for(const next of [1200,2400]){const [key,t]=[...h.timers].find(([,t])=>t.ms!==10000);h.timers.delete(key);t.fn();await flush();h.reads.at(-1).reject(Error('503'));await flush();await flush();assert.ok(h.delays().includes(next),'backs off to '+next);}
 h.fire();assert.equal(h.joins.length,2,'rejoined');h.joins[1].ready();h.render();h.reads.at(-1).resolve(view('back'));await flush();assert.equal(h.shown(),'back');
 const alone=harness({accompanied:false});alone.open();assert.deepEqual(alone.delays(),[]);
});
test('losing access is reported, and nothing runs after unmount',async()=>{
 const h=harness();h.open();h.joins[0].ready();h.reads[0].reject(Object.assign(Error('x'),{code:'ACCESS_REVOKED'}));await flush();assert.equal(h.revoked(),1);
 h.unmount();assert.equal(h.joins.closed,1);assert.equal(h.timers.size,0);h.joins[0].signal();assert.equal(h.reads.length,1);
});
