"use strict";
const assert = require("node:assert/strict");
const { providers } = require("../src/model-catalog");
const { selectionFor, groupedProviderOptions, modelValueFor, credentialDraftAfterReload, credentialDraftForSave } = require("../renderer/model-selection");

assert.deepEqual(groupedProviderOptions(providers).map(group => group.label), ["Local", "First Party", "OpenRouter", "Advanced"]);
assert.deepEqual(groupedProviderOptions(providers).find(group => group.label === "First Party").options.map(option => option.id), ["anthropic", "openai", "nvidia"]);

const switched = selectionFor(providers, "openrouter", "gpt-5.6-sol");
assert.equal(switched.provider.id, "openrouter");
assert.equal(switched.model.id, "nvidia/nemotron-3-ultra-550b-a55b:free");
assert.equal(switched.provider.source, "NVIDIA via OpenRouter");

const savedTag = "junction-qwen3-next-thinking:80b-q3km";
const restored = selectionFor(providers, "local", savedTag);
assert.equal(restored.model.id, savedTag);
assert.equal(restored.model.thinking, true);
assert.deepEqual(restored.provider.models.map(item => item.id), ["qwen3:30b", "nethra-qwen3-next-thinking:80b-q4km", savedTag]);
assert.deepEqual(selectionFor(providers, "local", "").provider.models.map(item => item.id), ["qwen3:30b", "nethra-qwen3-next-thinking:80b-q4km"]);

const selected = selectionFor(providers, "openai", "gpt-5.6-sol");
assert.equal(selected.model.id, "gpt-5.6-sol");
assert.equal(selectionFor(providers, "", "").provider, null);
assert.equal(selectionFor(providers, "anthropic", "gpt-5.6-sol").model.id, "claude-sonnet-5");
assert.equal(modelValueFor("custom", "", "owner/model-v2"), "owner/model-v2");
assert.equal(modelValueFor("openai", "gpt-5.6-sol", "owner/model-v2"), "gpt-5.6-sol");
assert.equal(credentialDraftAfterReload("openai", "openrouter", "openrouter-secret"), "");
assert.equal(credentialDraftForSave("openai", "openrouter", "openrouter-secret"), "");
assert.equal(credentialDraftForSave("openrouter", "openrouter", "openrouter-secret"), "openrouter-secret");
console.log("Provider-first model selection passed");
