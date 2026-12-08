'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {NethraStore}=require('../src/nethra-store');const {NethraScheduler,clampWake,monitorWakeAt,inputFingerprint,MAX_RUNTIME}=require('../src/nethra-scheduler');
test('a model switch changes the wake input even with unchanged evidence',()=>{
  const task={id:'one',goal:'Revise draft',successCriteria:'Better opening',plan:[],completedSteps:[],pendingSteps:[],evidence:[],ownerInputs:[],model:'qwen3:30b'};
  const store={approvals:()=>[],attention:()=>[]};
  const before=inputFingerprint(task,store);
  task.model='nethra-qwen3-next:80b-q3km';
  assert.notEqual(inputFingerprint(task,store),before);
});
test('a normal Nethra wake can work for twenty minutes',()=>{assert.equal(MAX_RUNTIME,20*60_000);});
test('retry incidents group equivalent failures and close after a successful wake',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Check local data'});
  const {queueRetryIncidentNotification,notificationDeliveryPolicy}=require('../src/nethra-conversation-report');
  f.store.setSettings({notificationDeviceId:'phone',quietHours:{enabled:false,start:'22:00',end:'07:00'}});
  const queued=new Map();
  const queue={enqueueNotification:command=>queued.set(command.requestId,command)};
  let failure='Model unavailable';
  const scheduler=new NethraScheduler({...f,execute:async()=>{
    if(failure)throw Error(failure);
    return {status:'SLEEPING'};
  }});
  async function wake(){
    await scheduler.tick();
    const current=f.store.get(task.id);
    queueRetryIncidentNotification(current,f.store,queue,{date:new Date(f.now())});
    f.advance(current.nextWakeAt-f.now());
  }
  await wake();
  const first=[...queued.values()][0];
  assert.ok(first);
  assert.equal(notificationDeliveryPolicy(first,f.store,{date:new Date(f.now())}),'deliver');
  failure=' model   UNAVAILABLE ';
  await wake();
  assert.equal(queued.size,1);
  f.advance(86_400_000);
  queueRetryIncidentNotification(f.store.get(task.id),f.store,queue,{date:new Date(f.now())});
  assert.equal(queued.size,2);
  failure='Source unavailable';
  await wake();
  assert.equal(queued.size,3);
  assert.equal(notificationDeliveryPolicy(first,f.store,{date:new Date(f.now())}),'cancel');
  failure=null;
  await wake();
  assert.equal(f.store.get(task.id).retryIncident,null);
  assert.equal(notificationDeliveryPolicy([...queued.values()].at(-1),f.store,{date:new Date(f.now())}),'cancel');
});
test('a new saved checkpoint permits the next wake and an unchanged checkpoint skips inference',async t=>{
  const f=fixture(t);
  const task=f.store.create({goal:'Continue a saved local inspection'});
  let runs=0;
  const scheduler=new NethraScheduler({...f,execute:async(_task,{checkpoint})=>{
    runs++;
    if(runs===1)checkpoint({contextCheckpoint:{activeHypothesis:'Read the second section next'}});
    return {status:'SLEEPING'};
  }});
  await scheduler.tick();
  f.advance(300_000);
  await scheduler.tick();
  assert.equal(runs,2);
  f.advance(300_000);
  await scheduler.tick();
  assert.equal(runs,2);
  assert.equal(f.store.events(task.id).at(-1).kind,'NO_NEW_EVIDENCE');
});
for(const productive of [false,true])test(`A22: ${productive?'productive work continues':'evidence alone stops after six passes'}`,async t=>{
  const f=fixture(t),task=f.store.create({goal:'Research local evidence',continuous:true});
  let pass=0;
  const scheduler=new NethraScheduler({...f,execute:async(live,{checkpoint})=>{
    pass++;
    if(pass===4)assert.equal(live.evidenceOnlyCycles,productive?0:3);
    checkpoint({evidence:[...live.evidence,{tool:'read_file',result:{path:`source-${pass}`}}],
      ...(productive?{completedSteps:[...live.completedSteps,`step-${pass}`]}:{})});
    return {status:'SLEEPING'};
  }});
  for(let i=0;i<6;i++){await scheduler.tick();f.advance(300_000);}
  const saved=f.store.get(task.id);
  assert.equal(pass,6);
  assert.equal(saved.status,productive?'SLEEPING':'WAITING_FOR_USER');
  assert.equal(saved.evidenceOnlyCycles,productive?0:6);
  assert.equal(f.store.events(task.id).filter(event=>event.kind==='EVIDENCE_ONLY_STOPPED').length,productive?0:1);
  if(!productive){
    const question=saved.questions.find(item=>item.status==='OPEN');
    assert.ok(question?.blocking);
    const answer=f.store.chatTurn(task.id,'Use the most recent local finding','answer-stall',{questionId:question.id}).task;
    assert.equal(answer.status,'ACTIVE');
    assert.equal(answer.evidenceOnlyCycles,0);
    assert.deepEqual(answer.evidence,saved.evidence);
  }
});
function fixture(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-scheduler-'));let time=1000000;const store=new NethraStore(directory,{now:()=>time});t.after(()=>{store.close();fs.rmSync(directory,{recursive:true,force:true});});return {store,now:()=>time,advance:n=>time+=n};}
test('successful runs persist checkpoints and sleeping tasks use no further executions before wake',async t=>{const f=fixture(t),a=f.store.create({goal:'Check later'});let runs=0;const scheduler=new NethraScheduler({...f,execute:async(task,{checkpoint,inference})=>{runs++;checkpoint({evidence:['source']});await inference(async()=>f.advance(5000));return {status:'SLEEPING',nextWakeAt:f.now()+1};}});await scheduler.tick();const task=f.store.get(a.id);assert.equal(task.nextWakeAt,1305000);assert.deepEqual(task.evidence,['source']);assert.equal(task.budget.totalMs,5000);await scheduler.tick();assert.equal(runs,1);});
test('concurrent schedulers cannot execute two objectives',async t=>{const f=fixture(t);f.store.create({goal:'One'});f.store.create({goal:'Two'});let finish,started;const ready=new Promise(r=>started=r);let runs=0;const execute=()=>{runs++;started();return new Promise(r=>finish=r);};const a=new NethraScheduler({...f,execute}),b=new NethraScheduler({...f,execute});const run=a.tick();await ready;await b.tick();assert.equal(runs,1);finish({status:'COMPLETED'});await run;});
test('pause aborts a running execution and preserves owner status',async t=>{const f=fixture(t),task=f.store.create({goal:'One'});let started;const ready=new Promise(r=>started=r);const scheduler=new NethraScheduler({...f,pollMs:10,execute:async(task,{signal})=>{started();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return {status:'COMPLETED'};}});const run=scheduler.tick();await ready;const live=f.store.get(task.id);f.store.control(task.id,'pause',live.revision,'pause');await run;assert.equal(f.store.get(task.id).status,'PAUSED');});
test('errors back off durably and daily budgets prevent further execution',async t=>{const f=fixture(t),a=f.store.create({goal:'One'});f.store.setSettings({objectiveDailyBudgetMs:100});const scheduler=new NethraScheduler({...f,execute:async(_task,{inference})=>inference(async()=>{f.advance(100);throw new Error('offline');})});await scheduler.tick();assert.equal(f.store.get(a.id).status,'SLEEPING');assert.equal(f.store.get(a.id).errors.length,1);f.advance(300001);await scheduler.tick();assert.equal(f.store.get(a.id).nextWakeAt,86400000);});
test('a successful wake resets consecutive retry backoff but retains error history',async t=>{
  const f=fixture(t),task=f.store.create({goal:'One'});let attempt=0;
  const scheduler=new NethraScheduler({...f,execute:async()=>{
    attempt++;
    if(attempt===1||attempt===3)throw Error(`failure ${attempt}`);
    return {status:'SLEEPING',nextWakeAt:f.now()+300000};
  }});
  await scheduler.tick();assert.equal(f.store.get(task.id).retryCount,1);
  f.advance(300001);await scheduler.tick();assert.equal(f.store.get(task.id).retryCount,0);
  f.advance(300001);await scheduler.tick();
  const recovered=f.store.get(task.id);
  assert.equal(recovered.retryCount,1);assert.equal(recovered.errors.length,2);
  assert.equal(recovered.nextWakeAt,f.now()+300000);
});
test('wake bounds prevent a tight loop or a silently lost objective',()=>{assert.equal(clampWake(1,1000),301000);assert.equal(clampWake(9999999999,1000),604801000);});
test('monitor cadence follows autonomy and an edited profile updates the next check',t=>{
  const f=fixture(t),task=f.store.create({goal:'Track housing changes',mode:'ONGOING'});
  assert.equal(monitorWakeAt({autonomy:'ACTIVE'},f.now()),f.now()+6*3600000);
  assert.equal(monitorWakeAt({autonomy:'QUIET'},f.now()),f.now()+7*86400000);
  f.store.update(task.id,{status:'SLEEPING',lastMilestoneAt:f.now(),nextWakeAt:monitorWakeAt(task,f.now())},'MILESTONE_VERIFIED');
  const changed=f.store.configure(task.id,{autonomy:'ACTIVE'},f.store.get(task.id).revision,'change-autonomy');
  assert.equal(changed.nextWakeAt,f.now()+6*3600000);
  assert.equal(changed.lastMilestoneAt,f.now());
});
test('nonpersistent objectives pause after yielding instead of automatically waking',async t=>{const f=fixture(t),task=f.store.create({goal:'One',persistent:false});const scheduler=new NethraScheduler({...f,execute:async()=>({status:'SLEEPING',nextWakeAt:f.now()+300000})});await scheduler.tick();assert.equal(f.store.get(task.id).status,'PAUSED');});
test('runner terminal checkpoints survive scheduler result handling and usage accounting',async t=>{const f=fixture(t),task=f.store.create({goal:'One'});const scheduler=new NethraScheduler({...f,execute:async(_task,{checkpoint,inference})=>{await inference(async()=>f.advance(50));const result={status:'COMPLETED',summary:'Verified outcome'};checkpoint(result);return result;}});await scheduler.tick();assert.equal(f.store.get(task.id).status,'COMPLETED');assert.equal(f.store.get(task.id).summary,'Verified outcome');assert.equal(f.store.get(task.id).budget.totalMs,50);assert.equal(scheduler.lastError,undefined);});

test('waiting in the real inference queue does not consume a daily allowance',async t=>{
  const {LocalAgentRuntime}=require('../src/local-agent-runtime');const {NethraRunner}=require('../src/nethra-runner');
  const f=fixture(t),task=f.store.create({goal:'Research housing'});f.store.setSettings({objectiveDailyBudgetMs:50});
  const runtime=new LocalAgentRuntime();let release,entered;const ready=new Promise(resolve=>entered=resolve);
  const held=runtime.withInference(async()=>{entered();await new Promise(resolve=>release=resolve);});await ready;
  let chats=0;runtime.chat=async()=>{chats++;f.advance(20);return {message:{content:'',tool_calls:[{function:{name:'request_input',arguments:{reason:'OWNER_PREFERENCE',blocking:true,question:'Choose an area'}}}]}};};
  const runner=new NethraRunner({store:f.store,runtime,now:f.now});const scheduler=new NethraScheduler({...f,pollMs:10,execute:(task,options)=>runner.execute(task,options)});
  const run=scheduler.tick();await new Promise(resolve=>setTimeout(resolve,80));f.advance(5000);
  assert.equal(f.store.usage(task.id).taskMs,0);assert.equal(chats,0);
  release();await held;await run;
  assert.equal(chats,1);assert.equal(f.store.usage(task.id).taskMs,20);assert.equal(f.store.get(task.id).status,'WAITING_FOR_USER');
});

test('research waiting between model calls is excluded from inference usage',async t=>{
  const {NethraRunner}=require('../src/nethra-runner');const f=fixture(t),task=f.store.create({goal:'Research housing'});let calls=0;
  const runtime={withInference:fn=>fn(),chat:async()=>{calls++;f.advance(10);return {message:{content:'',tool_calls:[{function:calls===1?{name:'web_search',arguments:{query:'housing research'}}:{name:'request_input',arguments:{reason:'OWNER_PREFERENCE',blocking:true,question:'Choose source'}}}]}};}};
  const researchCoordinator={run:async()=>{f.advance(5000);return {sources:[{url:'https://example.com/housing',title:'Housing',snippet:'Housing facts'}]};}};
  const runner=new NethraRunner({store:f.store,runtime,researchCoordinator,now:f.now});await new NethraScheduler({...f,execute:(task,options)=>runner.execute(task,options)}).tick();
  assert.equal(f.store.usage(task.id).taskMs,20);assert.equal(calls,2);
});

test('repeated short wakes without progress stop and request direction',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Investigate',autonomy:'ACTIVE'});
  let runs=0;
  const scheduler=new NethraScheduler({...f,execute:async()=>{runs++;return {status:'SLEEPING',pendingSteps:['Find a source'],nextWakeAt:f.now()+300000};}});
  for(let i=0;i<6;i++){await scheduler.tick();if(i<5)f.advance(300001);}
  const live=f.store.get(task.id);
  assert.equal(runs,6);
  assert.equal(live.status,'WAITING_FOR_USER');
  assert.match(live.summary,/no meaningful progress/i);
  f.advance(3600000);await scheduler.tick();assert.equal(runs,6);
});
test('ongoing monitoring cannot request unlimited short wakes after clearing its plan',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Track updates',mode:'ONGOING'});
  let runs=0;
  const scheduler=new NethraScheduler({...f,execute:async()=>{runs++;return {status:'SLEEPING',pendingSteps:[],nextWakeAt:f.now()+300000};}});
  for(let i=0;i<6;i++){await scheduler.tick();if(i<5)f.advance(300001);}
  assert.equal(runs,6);
  assert.equal(f.store.get(task.id).status,'WAITING_FOR_USER');
});
test('healthy unchanged source monitoring reschedules without inference',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Track mail',mode:'ONGOING',sources:['gmail']});
  f.store.update(task.id,{status:'SLEEPING',lastMilestoneAt:f.now(),nextWakeAt:f.now()},'SETUP');
  let runs=0;
  const scheduler=new NethraScheduler({...f,sourceStatus:()=>({status:'CONNECTED'}),execute:async()=>{runs++;return {status:'SLEEPING'};}});
  await scheduler.tick();
  assert.equal(runs,0);
  assert.equal(f.store.get(task.id).status,'SLEEPING');
  assert.equal(f.store.get(task.id).nextWakeAt,f.now()+86_400_000);
  assert.equal(f.store.events(task.id).at(-1).kind,'MONITOR_IDLE');
  f.store.observeAttention({taskId:task.id,source:'gmail',sourceId:'mail-1',revision:'v2',kind:'SOURCE_ADDED',dueAt:f.now()});
  await scheduler.tick();
  assert.equal(runs,1);
});
test('an unavailable watched source records an honest idle wake without loading 30B',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Track coursework deadlines',mode:'ONGOING',sources:['calendar']});
  f.store.update(task.id,{status:'SLEEPING',lastMilestoneAt:f.now(),nextWakeAt:f.now()},'SETUP');
  let calls=0;const scheduler=new NethraScheduler({...f,sourceStatus:()=>({status:'STALE',lastSyncAt:f.now()-86_400_000}),execute:async()=>{calls++;throw Error('model should not run');}});
  await scheduler.tick();const sleeping=f.store.get(task.id);
  assert.equal(calls,0);assert.equal(sleeping.status,'SLEEPING');assert.equal(sleeping.nextWakeAt,f.now()+86_400_000);
  assert.match(sleeping.summary,/calendar.*stale/i);assert.equal(f.store.events(task.id).at(-1).kind,'MONITOR_SOURCE_UNAVAILABLE');
});
test('a real model failure enters durable scheduler backoff instead of a fabricated successful yield',async t=>{
  const {NethraRunner}=require('../src/nethra-runner');const f=fixture(t),task=f.store.create({goal:'Research coursework'});
  const runtime={withInference:fn=>fn(),chat:async()=>{throw Error('local model unavailable');}};
  const runner=new NethraRunner({store:f.store,runtime,now:f.now});
  await new NethraScheduler({...f,execute:(item,options)=>runner.execute(item,options)}).tick();
  const retry=f.store.get(task.id);
  assert.equal(retry.status,'SLEEPING');assert.equal(retry.retryCount,1);assert.equal(retry.errors.length,1);
  assert.equal(retry.nextWakeAt,f.now()+300000);assert.equal(f.store.events(task.id).at(-1).kind,'RETRY_SCHEDULED');
});
test('repeated runtime failures stop after five attempts and ask the owner to retry',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Monitor a source'});let calls=0;
  const scheduler=new NethraScheduler({...f,execute:async()=>{calls++;throw Error('local model unavailable');}});
  for(let i=0;i<5;i++){await scheduler.tick();const live=f.store.get(task.id);if(i<4)f.advance(live.nextWakeAt-f.now()+1);}
  const held=f.store.get(task.id);
  assert.equal(calls,5);assert.equal(held.status,'WAITING_FOR_USER');assert.equal(held.nextWakeAt,null);
  assert.equal(held.errors.length,5);assert.match(held.summary,/five|repeated|retry/i);
  f.advance(30*86_400_000);await scheduler.tick();assert.equal(calls,5);
});
test('runtime errors do not save credentials in the objective journal',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Check source health'});
  const scheduler=new NethraScheduler({...f,execute:async()=>{throw Error('Authorization: private-value');}});
  await scheduler.tick();
  const live=f.store.get(task.id);
  assert.equal(live.errors.length,1);
  assert.doesNotMatch(JSON.stringify({errors:live.errors,summary:live.summary}),/private-value/);
});
test('with no daily limit neither the claim, the inference allowance nor the lease heartbeat stops a task that has run for hours',async t=>{
  const f=fixture(t),task=f.store.create({goal:'Self Improvement'});f.store.setSettings({objectiveDailyMs:null,globalDailyMs:null});
  f.store.db.prepare('INSERT INTO usage VALUES(?,?,?)').run(Math.floor(f.now()/86_400_000),task.id,5*3_600_000);
  let ran=false;
  const scheduler=new NethraScheduler({...f,execute:async(_task,{inference})=>{await inference(()=>new Promise(resolve=>setTimeout(resolve,1300)));ran=true;return {status:'COMPLETED',summary:'Done with evidence.'};}});
  await scheduler.tick();
  assert.equal(ran,true);
  assert.notEqual(f.store.get(task.id).errors?.at(-1)?.message,'Inference time budget reached');
});

test('scheduled Codex work resumes once from verified evidence after a usage limit and restart', async t => {
  const {NethraRunner} = require('../src/nethra-runner');
  const {LocalAgentRuntime} = require('../src/local-agent-runtime');
  const {SubscriptionRuntime} = require('../src/subscription-runtime');
  const {DeviceCommandStore} = require('../src/device-commands');
  const {queueRetryIncidentNotification} = require('../src/nethra-conversation-report');
  const {createHash} = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nethra-limit-restart-'));
  let clock = 1800000000000;
  const now = () => clock;
  const model = 'codex:default';
  const notes = 'The owner recorded seven samples.';
  const digest = createHash('sha256').update(notes).digest('hex');
  const call = (name, args) => ({function: {name, arguments: args}});
  const calls = [], unexpected = [];
  const deny = () => { unexpected.push(clock); throw Error('Unexpected provider route'); };
  function open() {
    const store = new NethraStore(dir, {now});
    const queue = new DeviceCommandStore(dir, {now});
    const runtime = new LocalAgentRuntime({fetchImpl: deny});
    runtime.subscriptionRuntime = new SubscriptionRuntime({
      codexStatus: async () => ({ready:true, subscription:true}), billingConfirmed: id => id === 'codex',
      claudeStatus: deny, claude: deny,
      codex: async request => {
        assert.equal(request.subscriptionOnly, true);
        calls.push(clock);
        const {messages} = JSON.parse(request.prompt);
        let tools;
        if (calls.length === 1) tools = [call('read_file', {path:'notes.txt'})];
        else if (calls.length === 2) {
          assert.equal(JSON.parse(messages.at(-1).content).sha256, digest);
          throw Error('Codex subscription usage limit reached');
        } else {
          assert.equal(JSON.parse(messages[1].content).workingCheckpoint.fileReads[0].sha256, digest);
          tools = [call('write_draft', {path:'report.md', content:notes}),
            call('update_plan', {steps:['Write the report'], completedSteps:['Write the report']}),
            call('finish_objective', {summary:'Report saved'})];
        }
        return {content:JSON.stringify({content:'', tool_calls:tools})};
      }
    });
    const runner = new NethraRunner({store, runtime, now});
    const report = task => queueRetryIncidentNotification(task, store, queue, {date:new Date(clock)});
    const scheduler = new NethraScheduler({store, now, execute:(task, options) => runner.execute(task, options), onSettled:report});
    return {store, queue, scheduler, report, close() { queue.close(); store.close(); }};
  }
  let host = open();
  t.after(() => { host.close(); fs.rmSync(dir, {recursive:true, force:true}); });
  host.store.setSettings({notificationDeviceId:'phone', quietHours:{enabled:false, start:'22:00', end:'07:00'}});
  const task = host.store.create({goal:'Write a report', model});
  fs.writeFileSync(path.join(task.workspace,'notes.txt'), notes);
  await host.scheduler.tick();
  const held = host.store.get(task.id);
  assert.equal(held.wakeReason.kind, 'RETRY');
  assert.match(held.summary, /usage limit/i);
  assert.ok(held.nextWakeAt > clock);
  assert.equal(held.contextCheckpoint.fileReads[0].sha256, digest);
  assert.equal(host.queue.list().length, 1);
  const notice = host.queue.list()[0].id;
  host.close();
  host = open();
  const restored = host.store.get(task.id);
  assert.deepEqual(restored.contextCheckpoint, held.contextCheckpoint);
  assert.equal(restored.nextWakeAt, held.nextWakeAt);
  assert.equal(host.report(restored).id, notice);
  clock = held.nextWakeAt - 1;
  await host.scheduler.tick();
  assert.equal(calls.length, 2);
  clock += 2;
  await host.scheduler.tick();
  await host.scheduler.tick();
  assert.equal(fs.readFileSync(path.join(task.workspace, 'report.md'), 'utf8'), notes);
  assert.equal(host.store.get(task.id).status, 'COMPLETED');
  assert.equal(host.store.get(task.id).model, model);
  assert.deepEqual(calls, [1800000000000, 1800000000000, held.nextWakeAt + 1]);
  assert.deepEqual(host.queue.list().map(c => c.id), [notice]);
  assert.deepEqual(unexpected, []);
});

test('unchanged continuation skips warming and chat; a new source revision runs the selected model', async t => {
  const {NethraRunner} = require('../src/nethra-runner');
  const {LocalAgentRuntime} = require('../src/local-agent-runtime');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nethra-idle-source-'));
  let clock = 1800000000000;
  const now = () => clock;
  let store = new NethraStore(directory, {now});
  t.after(() => { store.close(); fs.rmSync(directory, {recursive:true, force:true}); });
  const model = 'junction-qwen3-next:80b-q3km';
  const task = store.create({goal:'Track the calendar', model, sources:['calendar']});
  const revision = {taskId:task.id, source:'calendar', sourceId:'fixture', revision:'v1', kind:'SOURCE_CHANGED'};
  store.observeAttention(revision);
  const claim = store.claim('fixture', 60000);
  const checkpoint = {activeHypothesis:'Check the next calendar revision'};
  store.update(task.id, {contextCheckpoint:checkpoint}, 'CHECKPOINT', claim.token);
  const wake = clock + 60000;
  store.update(task.id, {status:'SLEEPING', nextWakeAt:wake}, 'EXECUTED', claim.token);
  store.release(task.id, claim.token);
  // The previous claim included v1; also record a settled cycle with no new input.
  const settled = store.get(task.id);
  store.update(task.id, {wakeReason:{kind:'CONTINUE', at:wake}, lastCycleProgressed:false,
    lastInferenceFingerprint:inputFingerprint(settled, store)}, 'EXECUTED');
  store.close();
  store = new NethraStore(directory, {now});
  const requests = [], warm = [];
  let warming;
  const runtime = new LocalAgentRuntime({fetchImpl:async (url, options) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/api/ps' || endpoint === '/api/tags') {
      requests.push([endpoint]);
      return Response.json({models:endpoint === '/api/tags' ? [{name:model, size:1}] : []});
    }
    const body = JSON.parse(options.body);
    requests.push([endpoint, body.model]);
    assert.equal(body.model, model);
    if (endpoint === '/api/generate') return Response.json({done:true});
    if (endpoint === '/api/show') return Response.json({capabilities:['completion']});
    assert.equal(endpoint, '/api/chat');
    return Response.json({model, done:true, message:{role:'assistant', content:'', tool_calls:[
      {function:{name:'schedule_wake', arguments:{at:clock+600000, reason:'Next calendar check'}}}
    ]}});
  }});
  const runner = new NethraRunner({store, runtime, now});
  const scheduler = new NethraScheduler({store, now, sourceStatus:() => ({status:'CONNECTED'}),
    warmBefore:item => { warm.push(item.model); warming = runtime.prewarm(item.model); return warming; }, execute:(item, options) => runner.execute(item, options)});
  assert.equal(store.observeAttention(revision).created, false);
  await scheduler.tick(); // In the prewarm window.
  clock = wake;
  await scheduler.tick();
  assert.deepEqual(warm, []);
  assert.deepEqual(requests, []);
  assert.equal(store.events(task.id).at(-1).kind, 'NO_NEW_EVIDENCE');
  assert.equal(store.get(task.id).contextCheckpoint.activeHypothesis, checkpoint.activeHypothesis);

  assert.equal(store.observeAttention({...revision, revision:'v2', dueAt:clock+60000}).created, true);
  clock += 30000;
  await scheduler.tick();
  await warming;
  clock += 30000;
  await scheduler.tick();
  assert.ok(requests.some(([endpoint]) => endpoint === '/api/generate'));
  assert.deepEqual(warm, [model]);
  assert.ok(requests.some(([endpoint]) => endpoint === '/api/chat'));
  assert.equal(store.events(task.id).at(-1).kind, 'EXECUTED');
});
