'use strict';

const DEFAULT_MODEL='qwen3:30b';
const NEXT_80B_MODEL='nethra-qwen3-next:80b-q3km';
const NEXT_80B_THINKING_MODEL='nethra-qwen3-next-thinking:80b-q3km';
const NEXT_80B_THINKING_Q4_MODEL='nethra-qwen3-next-thinking:80b-q4km';
const OFFICIAL_THINKING_Q4_SOURCE='hf.co/Qwen/Qwen3-Next-80B-A3B-Thinking-GGUF:Q4_K_M';
const Q4_CONTEXT_TOKENS=8192;
const Q4_OUTPUT_TOKENS=2048;
const Q4_SAMPLING=Object.freeze({temperature:0.6,top_p:0.95,top_k:20,min_p:0});
// On constrained Windows hosts automatic offload can stage the CPU weights in RAM.
const Q4_LOAD_OPTIONS=Object.freeze({use_mmap:true});
// Profile aliases share inference settings. The original tag always goes to Ollama.
const modelProfiles=new Map([
  ['hf.co/unsloth/Qwen3-Next-80B-A3B-Instruct-GGUF:Q3_K_M',NEXT_80B_MODEL],
  ['hf.co/unsloth/Qwen3-Next-80B-A3B-Thinking-GGUF:Q3_K_M',NEXT_80B_THINKING_MODEL],
  [OFFICIAL_THINKING_Q4_SOURCE,NEXT_80B_THINKING_Q4_MODEL],
  ...[NEXT_80B_MODEL,NEXT_80B_THINKING_MODEL,NEXT_80B_THINKING_Q4_MODEL].map(tag=>[tag.replace('nethra-', 'junction-'),tag])
]);
const profileTag=model=>modelProfiles.get(model)||model;
const isNextThinkingModel=model=>[NEXT_80B_THINKING_MODEL,NEXT_80B_THINKING_Q4_MODEL].includes(profileTag(model));
const PROFILES=Object.freeze({
  [DEFAULT_MODEL]:Object.freeze({thinking:true,thinkingBudget:1100}),
  [NEXT_80B_MODEL]:Object.freeze({thinking:false,thinkingBudget:0}),
  // Thinking-only weights. No forced early reasoning cutoff; reserve enough output
  // for a complete thought AND a tool call, without changing the 30B budget.
  [NEXT_80B_THINKING_MODEL]:Object.freeze({thinking:true,thinkingBudget:0,outputTokens:6144}),
  [NEXT_80B_THINKING_Q4_MODEL]:Object.freeze({thinking:true,thinkingBudget:0,contextTokens:Q4_CONTEXT_TOKENS,outputTokens:Q4_OUTPUT_TOKENS})
});

function assertResponseModel(requested,response){
  if(response?.model!==undefined&&response.model!==requested){
    throw new Error(`Model identity mismatch in response for ${requested}`);
  }
}

function profileFor(model=DEFAULT_MODEL){
  if(require('./subscription-models').isSubscriptionModel(model))return require('./subscription-models').subscriptionProfile;
  model=profileTag(model);
  if(!Object.hasOwn(PROFILES,model))throw new Error('Unsupported Nethra model');
  return PROFILES[model];
}

module.exports={assertResponseModel,profileTag,modelProfiles,DEFAULT_MODEL,NEXT_80B_MODEL,NEXT_80B_THINKING_MODEL,NEXT_80B_THINKING_Q4_MODEL,OFFICIAL_THINKING_Q4_SOURCE,Q4_CONTEXT_TOKENS,Q4_OUTPUT_TOKENS,Q4_SAMPLING,Q4_LOAD_OPTIONS,isNextThinkingModel,profileFor};
