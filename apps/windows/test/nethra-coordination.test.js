'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {NethraStore}=require('../src/nethra-store');
const {runCoordination}=require('../src/nethra-coordination');

test('coordination saves independent advice, retries only the missing advisor and waits for owner approval',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-coordination-'));
 let now=Date.now();
 const store=new NethraStore(dir,{now:()=>now});
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'self-improvement'});
 task=store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 const calls=[];
 let waiting=true;
 const tools={async execute(name){
   calls.push(name);
   if(name==='consult_codex'&&waiting)throw Object.assign(new Error('Weekly limit'),{retryAt:now+3600_000});
   if(name==='propose_code_work')return {workId:'draft-1',status:'DRAFT'};
   return {advice:'Friction: unclear status. Improvement: show the next action. Test: Verify Pause stops the same job before another dispatch.'};
 },workStatus:()=>({status:'DRAFT',nextAction:'Waiting for your Start'})};
 const run=async()=>{
   const claim=store.claim('test');
   assert.ok(claim);
   try{return await runCoordination(claim.task,{store,tools,token:claim.token,now:()=>now});}
   finally{store.release(claim.task.id,claim.token);}
 };
 await run();
 task=store.get(task.id);
 assert.equal(task.status,'SLEEPING');
 assert.equal(task.nextWakeAt,now+3660_000);
 assert.equal(task.coordination.advisors.claude.status,'completed');
 assert.deepEqual(calls,['consult_codex','consult_claude']);
 waiting=false;now=task.nextWakeAt;
 await run();
 task=store.get(task.id);
 assert.equal(task.status,'WAITING_FOR_USER');
 assert.match(task.questions.at(-1).question,/Codex:.*Claude:/s);
 assert.deepEqual(calls,['consult_codex','consult_claude','consult_codex']);
 store.answer(task.id,'approve pilot',task.revision,'approved',task.coordination.questionId);
 await run();
 task=store.get(task.id);
 assert.equal(task.coordination.workId,'draft-1');
 assert.match(task.summary,/Start it in Work Activity/);
 assert.equal(calls.at(-1),'propose_code_work');
});

test('the owner chooses an actual advisor proposal and both advisors receive the saved brief',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-coordination-'));
 const store=new NethraStore(dir);
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'self-improvement'});
 store.note(task.id,'GPT brief: Make voice interruption reliable.');
 task=store.get(task.id);
 store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 const questions=[];let proposed;
 const tools={async execute(name,args){
   if(name==='propose_code_work'){proposed=args;return {workId:'voice-work'};}
   questions.push(args.question);
   return {advice:name==='consult_codex'?'Friction: delayed interruption.\nImprovement: Cancel speech on interruption.\nTest: Verify interruption stops playback within 500 milliseconds.':'Friction: stale status.\nImprovement: Show call state.\nTest: Verify the call state becomes idle after call teardown.'};
 },workStatus:()=>({status:'DRAFT',nextAction:'Waiting for Start'})};
 const run=async()=>{const claim=store.claim('test');assert.ok(claim);try{await runCoordination(claim.task,{store,tools,token:claim.token});}finally{store.release(claim.task.id,claim.token);}};
 await run();task=store.get(task.id);
 assert.equal(questions.length,2);assert.equal(questions[0],questions[1]);
 assert.match(questions[0],/Make voice interruption reliable/);
 assert.match(task.summary,/different proposals/i);
 store.chatTurn(task.id,"Approve the Claude pilot. Generally we'll prefer Claude's work. Thanks Nethra",'choose',{conversationId:task.conversationId,questionId:task.coordination.questionId});
 await run();
 assert.deepEqual(proposed,{task:'Show call state.',acceptance:'Verify the call state becomes idle after call teardown.'});
 assert.equal(store.get(task.id).coordination.workId,'voice-work');
 assert.equal(questions.length,2,'an approval must reuse the saved consultations');
});

test('pilot approval accepts a simple typo and rejects a conditional or negative instruction',()=>{
 const {pilotChoice}=require('../src/nethra-coordination');
 assert.equal(pilotChoice('Aprove codex pilot'),'codex');
 assert.equal(pilotChoice('Approve the Claude pilot, please.'),'claude');
 assert.equal(pilotChoice('Approve codex pilot only if it changes the scope.'),null);
 assert.equal(pilotChoice('Approve codex pilot. Wait for me before drafting.'),null);
 assert.equal(pilotChoice('Do not approve codex pilot.'),null);
 assert.equal(pilotChoice('Approve codex pilot?'),null);
});

test('a review requesting revision cannot loop through the same approved draft',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-coordination-'));
 const store=new NethraStore(dir);
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'self-improvement'});
 store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 let reviews=0;
 const tools={async execute(name){
  if(name==='propose_code_work'){reviews++;return {review:'VERDICT: REVISE Specify which receipt proves success.'};}
  return {advice:'Friction: Unclear status.\nImprovement: Show the active engineer.\nTest: Confirm the active engineer matches the current Foreman attempt.'};
 }};
 const run=async()=>{const claim=store.claim('test');try{await runCoordination(claim.task,{store,tools,token:claim.token});}finally{store.release(claim.task.id,claim.token);}};
 await run();task=store.get(task.id);
 store.answer(task.id,'approve pilot',task.revision,'approve',task.coordination.questionId);
 await run();task=store.get(task.id);
 assert.equal(task.coordination.stage,'revision_needed');
 assert.doesNotMatch(task.summary,/approve pilot/i);
 store.answer(task.id,'approve pilot',task.revision,'retry',task.coordination.questionId);
 await run();
 assert.equal(reviews,1);
});

test('an uncertain advisor call asks before retrying',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-coordination-'));
 const store=new NethraStore(dir);
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 const task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'self-improvement'});
 store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 const claim=store.claim('test');
 store.update(task.id,{coordination:{stage:'consulting',advisors:{codex:{status:'requested'}}}},'TEST',claim.token);
 await runCoordination(store.get(task.id),{store,tools:{execute(){assert.fail('duplicate consultation');}},token:claim.token});
 assert.equal(store.get(task.id).coordination.stage,'interrupted');
 assert.match(store.get(task.id).summary,/retry consultation/);
 store.release(task.id,claim.token);
});

test('changed direction fences the old approved scope and invalidates old advice across restart',async t=>{
 const {allowsCoordinationWork,ownerBrief}=require('../src/nethra-coordination');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-coordination-'));
 let store=new NethraStore(dir);t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'c'});
 task=store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 store.note(task.id,'Prioritize voice interruption.');task=store.get(task.id);
 const project={coordinationBrief:ownerBrief(task)};
 assert.equal(allowsCoordinationWork(task,project),true);
 store.update(task.id,{coordination:{...task.coordination,brief:project.coordinationBrief}});
 store.note(task.id,'Please clear the blockers and continue.');
 assert.equal(allowsCoordinationWork(store.get(task.id),project),true);
 store.note(task.id,'GPT brief: Prioritize task deletion instead.');
 assert.equal(allowsCoordinationWork(store.get(task.id),project),false);
 store.close();store=new NethraStore(dir);
 const claim=store.claim('test');let consultations=0;
 await runCoordination(claim.task,{store,token:claim.token,tools:{execute:async(name,args)=>{consultations++;assert.match(args.question,/task deletion instead/);return {advice:'Friction: hidden deletion. Improvement: Show Delete at the top. Test: Verify Delete is visible without scrolling in task detail.'};}}});
 store.release(task.id,claim.token);
 assert.equal(consultations,2);assert.equal(store.get(task.id).status,'WAITING_FOR_USER');
 assert.ok(store.get(task.id).summary.length<=1000);
});

test('Pause outranks a due advisor retry; Resume retries only the missing advisor and restart never repeats saved steps',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-coordination-'));
 let now=Date.now();
 let store=new NethraStore(dir,{now:()=>now});
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'self-improvement'});
 task=store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 const calls=[];let codexReady=false;const reset=now+2*3600_000;
 let work={status:'WAITING_CAPACITY',retryAt:now+5*3600_000,nextAction:'Waiting for confirmed provider capacity'};
 const tools={async execute(name){
   calls.push(name);
   if(name==='consult_codex'&&!codexReady)throw Object.assign(new Error('Codex is resting'),{retryAt:reset});
   if(name==='propose_code_work')return {workId:'draft-1',status:'DRAFT'};
   return {advice:'Friction: unclear status. Improvement: show the next action. Test: Verify Pause stops the same job before another dispatch.'};
 },workStatus:()=>work};
 const run=async()=>{
   const claim=store.claim('test');if(!claim)return false;
   try{await runCoordination(claim.task,{store,tools,token:claim.token,now:()=>now});}finally{store.release(claim.task.id,claim.token);}
   return true;
 };
 assert.equal(await run(),true);task=store.get(task.id);
 assert.equal(task.nextWakeAt,reset+60_000);assert.equal(task.coordination.advisors.codex.status,'waiting');
 task=store.control(task.id,'pause',task.revision,'pause');
 codexReady=true;now=reset+10*60_000;
 assert.equal(await run(),false,'a paused task is not woken by its saved retry');
 assert.deepEqual(calls,['consult_codex','consult_claude']);
 // The wait and the completed advice survive a restart while paused.
 store.close();store=new NethraStore(dir,{now:()=>now});task=store.get(task.id);
 assert.equal(task.status,'PAUSED');assert.equal(task.coordination.advisors.claude.status,'completed');
 task=store.control(task.id,'resume',task.revision,'resume');
 assert.equal(await run(),true);
 assert.deepEqual(calls,['consult_codex','consult_claude','consult_codex']);
 task=store.get(task.id);assert.equal(task.status,'WAITING_FOR_USER');
 store.answer(task.id,'approve pilot',task.revision,'approved',task.coordination.questionId);
 assert.equal(await run(),true);task=store.get(task.id);
 assert.equal(task.coordination.stage,'tracking');assert.equal(task.coordination.workId,'draft-1');
 // Tracking reports the engineering record's own next check instead of inventing one.
 assert.equal(task.status,'SLEEPING');assert.equal(task.nextWakeAt,work.retryAt);assert.equal(task.summary,'Waiting for confirmed provider capacity');
 store.close();store=new NethraStore(dir,{now:()=>now});
 now=work.retryAt;work={status:'COMPLETED',retryAt:null,nextAction:'Review verified changes in the canonical main checkout; engineering owns the commit'};
 assert.equal(await run(),true);task=store.get(task.id);
 assert.equal(calls.filter(name=>name==='propose_code_work').length,1);assert.equal(calls.filter(name=>name.startsWith('consult_')).length,3);
 assert.match(task.summary,/engineering owns the commit/);assert.equal(task.coordination.stage,'consulting');
 assert.equal(task.coordination.completedWork[0].id,'draft-1');assert.equal(task.nextWakeAt,now+1000);
 store.close();store=new NethraStore(dir,{now:()=>now});
 assert.equal(store.get(task.id).coordination.completedWork.length,1);
 now+=1000;assert.equal(await run(),true);
 assert.equal(store.get(task.id).status,'WAITING_FOR_USER');
 assert.equal(calls.filter(name=>name==='propose_code_work').length,1);
});

test('blocked engineering reports its actual failure once and leaves no polling wake',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-blocked-'));
 const store=new NethraStore(dir);
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'blocked-chat'});
 task=store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 store.update(task.id,{coordination:{stage:'tracking',brief:'',workId:'blocked-work',advisors:{}}});
 const claim=store.claim('test');
 await runCoordination(claim.task,{store,token:claim.token,tools:{workStatus:()=>({status:'BLOCKED',blocker:'Patch changes protected verification',nextAction:'Review failure'})}});
 store.release(task.id,claim.token);
 task=store.get(task.id);
 assert.equal(task.status,'WAITING_FOR_USER');assert.equal(task.nextWakeAt,null);
 assert.match(task.questions.at(-1).question,/Patch changes protected verification/);
 assert.equal(store.claim('test'),null);
});

test('a continuous task with the owner brief proceeds on one provider, starts only a reviewed draft and works with one engineer at a time',async t=>{
 const {ownerBrief,runsContinuously}=require('../src/nethra-coordination');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-coordination-'));
 let now=Date.now();
 const store=new NethraStore(dir,{now:()=>now});
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'chat-a',continuous:true});
 store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 const started=[],calls=[];let codex='rest',work={status:'DRAFT'};
 const claudeAdvice='Friction: stale status. Improvement: Show the active engineer. Test: Confirm the active engineer matches the current Foreman attempt.';
 const tools={async execute(name){
  calls.push(name);
  if(name==='propose_code_work')return {workId:'w1'};
  if(name==='consult_codex'){if(codex==='rest')throw Object.assign(new Error('limit'),{retryAt:now+3600_000});return {advice:codex==='differ'?'Friction: a. Improvement: Cancel speech on interruption. Test: Verify playback stops within 500 milliseconds of interruption.':claudeAdvice};}
  return {advice:claudeAdvice};
 },workStatus:()=>work};
 const startWork=async(id,action,kind='start')=>{started.push([id,action,kind]);return {status:'RUNNING'};};
 const run=async()=>{const due=store.get(task.id).nextWakeAt;if(due&&due>now)now=due;const claim=store.claim('test');assert.ok(claim);try{await runCoordination(claim.task,{store,tools,token:claim.token,startWork,now:()=>now});}finally{store.release(claim.task.id,claim.token);}now+=1000;};
 // Continuous without the owner's own direction never self-directs: the resting provider holds it.
 assert.equal(runsContinuously(store.get(task.id)),false);
 await run();task=store.get(task.id);
 assert.equal(task.status,'SLEEPING');assert.equal(task.coordination.stage,'consulting');
 // An engineer's note is not direction either.
 store.chatTurn(task.id,'Claude (Claude Code) note: the pilot is verified on main.','note',{conversationId:'chat-a'});
 assert.equal(ownerBrief(store.get(task.id)),'');
 // The owner's brief plus their continuous switch is the authorisation.
 store.chatTurn(task.id,'GPT brief: Make work status clear.','brief',{conversationId:'chat-a'});
 await run();task=store.get(task.id);
 assert.equal(task.coordination.stage,'tracking','proceeds on Claude alone while Codex rests');
 assert.equal(task.coordination.approvedBy,'continuous');
 assert.deepEqual(started,[],'a draft without a READY review, matching chat and brief is never started');
 work={status:'DRAFT',sharedCheckout:true,codeReviewVerdict:'READY',sourceObjectiveId:task.id,conversationId:'chat-a',coordinationBrief:task.coordination.brief};
 await run();await run();
 assert.equal(started.length,2);assert.equal(started[0][1],started[1][1],'the start is one idempotent action');
 // Completed work loops to the next pilot with no cap.
 work={status:'COMPLETED',nextAction:'verified'};
 await run();work={status:'DRAFT'};await run();task=store.get(task.id);
 assert.equal(task.coordination.stage,'tracking');assert.equal(task.coordination.completedWork.length,1);
 // Switching continuous off returns every choice to the owner.
 work={status:'COMPLETED',nextAction:'verified'};
 task=store.configure(task.id,{continuous:false},task.revision,'off');
 await run();await run();task=store.get(task.id);
 assert.equal(task.status,'SLEEPING');assert.equal(task.coordination.stage,'consulting','waits for Codex instead of proceeding');
 // Back on: the proposal already paid for is used rather than spending another consultation.
 task=store.configure(task.id,{continuous:true},task.revision,'on');
 codex='differ';now+=2*3600_000;work={status:'DRAFT'};calls.length=0;
 await run();task=store.get(task.id);
 assert.equal(task.coordination.selected.task,'Show the active engineer.');assert.deepEqual(calls,['propose_code_work']);
 // With both available, one engineer works at a time: Codex is preferred by default and Claude is not consulted.
 work={status:'COMPLETED',nextAction:'verified'};
 await run();work={status:'DRAFT'};calls.length=0;await run();task=store.get(task.id);
 assert.equal(task.coordination.stage,'tracking');assert.equal(task.coordination.selected.task,'Cancel speech on interruption.');
 assert.deepEqual(calls,['consult_codex','propose_code_work'],'Claude allowance is not spent on the same step');
 // An engineer's note cannot change the preference; the owner's own words can, without becoming the brief.
 const {handleTaskTurn}=require('../src/nethra-task-turn');
 handleTaskTurn({store,conversationId:'chat-a',content:"Claude note: generally we'll prefer claude's work",requestId:'note-1'});
 assert.equal(require('../src/nethra-coordination').ownerPreference(store.get(task.id)),null);
 handleTaskTurn({store,conversationId:'chat-a',content:"Generally we'll prefer Claude's work",requestId:'prefer-1'});
 assert.equal(ownerBrief(store.get(task.id)),'Make work status clear.');
 work={status:'COMPLETED',nextAction:'verified'};const asked=store.get(task.id).questions?.length||0;
 await run();work={status:'DRAFT'};calls.length=0;await run();task=store.get(task.id);
 assert.equal(task.coordination.selected.task,'Show the active engineer.');
 assert.deepEqual(calls,['consult_claude','propose_code_work']);
 assert.equal(task.questions?.length||0,asked,'either engineer is accepted without asking the owner');
 // A patch that strayed outside scope is sent back once; a second block goes to the owner.
 work={status:'BLOCKED',blocker:'x: Owner review required: patch exceeds approved source scope or changes protected verification (test/a.test.js)'};
 started.length=0;
 await run();task=store.get(task.id);
 assert.equal(task.status,'SLEEPING');assert.equal(started.length,1);assert.equal(started[0][2],'resume');
 work={status:'BLOCKED',blocker:'error: src/foreman-executor.js: patch does not apply'};
 await run();task=store.get(task.id);
 assert.equal(task.status,'SLEEPING');assert.equal(started.length,2);
 assert.notEqual(started[0][1],started[1][1]);
 await run();task=store.get(task.id);
 assert.equal(task.status,'WAITING_FOR_USER');assert.equal(started.length,2,'only one automatic repair per failure type');
 assert.match(task.questions.at(-1).question,/patch does not apply/);
});

test('continuous follow-up uses verified delivery across restart and filters a repeated proposal',async t=>{
 const {createWorkStatus}=require('../src/nethra-work-status');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-feedback-'));
 let now=Date.now(),store=new NethraStore(dir,{now:()=>now});
 t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',allowCodeWork:true,conversationId:'chat',continuous:true});
 task=store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 store.chatTurn(task.id,'GPT brief: Improve engineering continuity.','brief',{conversationId:'chat'});
 const title='Recover interrupted verification.',sha='a'.repeat(40);
 const project={id:'first',sharedCheckout:true,sourceObjectiveId:task.id,conversationId:'chat',coordinationBrief:'Improve engineering continuity.',status:'COMPLETED',codeReviewVerdict:'READY',verifiedSha:sha,
  nextAction:'Review next steps',tasks:[{title,acceptance:'Resume at the last verified check.',status:'COMPLETED',attempts:[{status:'COMPLETED',headSha:sha,tests:[{command:['node','restart.js'],exitCode:0}]}]}]};
 const foreman={get:id=>id==='first'?project:{...project,id,status:'DRAFT'},continuityEvidence:()=>({lastPushedSha:'AAAAAAA'})};
 const workStatus=createWorkStatus(foreman),drafts=[],questions=[];
 const tools={workStatus,async execute(name,args){
  if(name==='propose_code_work'){drafts.push(args.task);return {workId:'second'};}
  questions.push(args.question);
  return {advice:'Friction: missing recovery evidence. Improvement: '+(name==='consult_codex'?title:'Measure recovery duration.')+' Test: Measure elapsed time on three interrupted verification runs.'};
 }};
 task=store.get(task.id);
 store.update(task.id,{coordination:{stage:'tracking',workId:'first',brief:project.coordinationBrief,advisors:{}}});
 const wake=()=>runCoordination(store.get(task.id),{store,tools,now:()=>now});
 await wake();
 assert.equal(store.get(task.id).coordination.stage,'tracking','verification alone cannot close the cycle');
 project.appliedAt=++now;
 project.verifiedSha='b'.repeat(40);
 assert.equal(workStatus('first').delivery,null,'a push receipt for a different commit cannot advance work');
 project.verifiedSha=sha;
 const check=project.tasks[0].attempts[0].tests[0];
 check.exitCode=1;
 assert.equal(workStatus('first').delivery,null,'a failed check cannot advance work');
 check.exitCode=0;
 assert.equal(workStatus('first').delivery?.sha,sha,'an uppercase push receipt identifies the same verified commit');
 await wake();
 store.close();store=new NethraStore(dir,{now:()=>now});
 await wake();
 assert.deepEqual(drafts,['Measure recovery duration.']);
 for(const question of questions){assert.ok(question.includes(title));assert.ok(question.includes(sha));assert.match(question,/node restart\.js/);}
 assert.equal(questions.length,2);
 assert.equal(store.get(task.id).coordination.completedWork.length,1);
 assert.equal(store.get(task.id).coordination.workId,'second');
});

test('two engineering deliveries feed the next reviewed draft through the normal coordination tools',async t=>{
 const {execFileSync}=require('node:child_process');
 const {Foreman}=require('../src/foreman');
 const {ForemanExecutor}=require('../src/foreman-executor');
 const {NethraTools}=require('../src/nethra-tools');
 const {createWorkStatus}=require('../src/nethra-work-status');
 const {createCodeWorkProposer}=require('../src/nethra-code-work');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nethra-two-cycles-'));
 const repo=path.join(dir,'repo'),scope=path.join(repo,'apps','windows'),remote=path.join(dir,'remote');
 fs.mkdirSync(scope,{recursive:true});
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git('init','-b','main');git('init','--bare',remote);git('remote','add','origin',remote);
 git('config','user.email','fixture@localhost');git('config','user.name','Fixture Engineer');
 git('config','commit.gpgsign','false');
 const source=path.join(scope,'count.cjs');
 fs.writeFileSync(source,'module.exports = input => input.length;');
 git('add','.');git('commit','-m','Initial count');
 let now=Date.now(),store=new NethraStore(path.join(dir,'tasks'),{now:()=>now});
 const executor=new ForemanExecutor(path.join(dir,'executor'));
 const foreman=new Foreman(path.join(dir,'work'),{executor:{inspect:async()=>({})}});
 t.after(()=>{store.close();foreman.close();fs.rmSync(dir,{recursive:true,force:true});});
 let task=store.create({goal:'Self Improvement',readRoots:[repo],allowCodeWork:true,continuous:true,conversationId:'chat'});
 task=store.configure(task.id,{coordinateSelfImprovement:true},task.revision,'enable');
 store.chatTurn(task.id,'GPT brief: Improve the character count.','brief',{conversationId:'chat'});
 const changes=['Handle absent input.','Count Unicode code points.'];
 const evidence=[],reviews=[];
 const proposeCodeWork=createCodeWorkProposer({foreman,nethraRepository:repo});
 function tools(){
  return new NethraTools({store,workStatus:createWorkStatus(foreman),proposeCodeWork,
   codexStatus:async()=>({ready:true}),advisorLimits:{check:async()=>({available:true}),invalidate(){}},
   codexConsult:async({messages})=>{
    const prompt=messages.at(-1).content;
    if(prompt.includes('Review this exact Nethra code proposal')){reviews.push(prompt);return {content:'VERDICT: READY. Scoped fixture change.'};}
    const second=prompt.includes('Recorded outcome: Absent input passed; emoji length measured as 2.');
    if(second)assert.ok(prompt.includes(evidence[0]));
    return {content:'Friction: inaccurate character counts. Improvement: '+changes[Number(second)]+' Test: Verify the count for absent input'+(second?' and a single emoji.':' and an ASCII word.')};
   }});
 }
 const wake=()=>runCoordination(store.get(task.id),{store,tools:tools(),now:()=>now});
 for(const [index,title] of changes.entries()){
  await wake();
  const p=foreman.get(store.get(task.id).coordination.workId);
  assert.equal(p.tasks[0].title,title);assert.equal(p.codeReviewVerdict,'READY');assert.equal(p.status,'DRAFT');
  const release=await executor.acquireWriter(p);
  try{
   // A fixture engineer implements the selected change. Both checks and pushes run against real Git.
   fs.writeFileSync(source,index?'module.exports = input => [...(input ?? "")].length;':'module.exports = input => (input ?? "").length;');
   const check="const assert=require('node:assert/strict'),count=require('./count.cjs');assert.equal(count(null),0);assert.equal(count('abc'),3);console.log(count(String.fromCodePoint(0x1f642)));";
   const measured=Number(execFileSync(process.execPath,['-e',check],{cwd:scope,encoding:'utf8'}));
   assert.equal(measured,index?1:2);
   git('add','apps/windows/count.cjs');git('commit','-m',title);git('push','origin','main');
   const sha=git('rev-parse','HEAD');assert.equal(git('ls-remote','origin','refs/heads/main').split(/\s+/)[0],sha);evidence.push(sha);
   const summary=index?'One emoji now counts as one code point.':'Absent input passed; emoji length measured as 2.';
   Object.assign(p,{status:'COMPLETED',verifiedSha:sha,appliedAt:++now});
   Object.assign(p.tasks[0],{status:'COMPLETED',attempts:[{status:'COMPLETED',headSha:sha,summary,tests:[{command:['node','count fixture'],exitCode:0}]}]});
   foreman.save(p,'ENGINEERING_VERIFIED','Codex / OpenAI pushed '+sha+' to main.');
  }finally{release();}
  await wake();store.close();store=new NethraStore(path.join(dir,'tasks'),{now:()=>now});
 }
 assert.deepEqual(store.get(task.id).coordination.completedWork.map(item=>item.delivery.sha),evidence);
 assert.equal(reviews.length,2);
 assert.equal(foreman.list().length,2);
});
