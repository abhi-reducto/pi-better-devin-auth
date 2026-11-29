import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelCatalog, ModelCatalogEntry } from '../src/cloud-direct/index.js';
import {
  buildLiveModels,
  FALLBACK_MODELS,
  resolveDevinTarget,
  resolveFastDevinTarget,
  type DevinServiceTiers,
} from '../src/models.js';

const catalog = (...entries: ModelCatalogEntry[]): ModelCatalog => ({
  byUid: new Map(entries.map((e) => [e.modelUid, e])),
  fetchedAt: Date.now(),
});
const entry = (modelUid: string, extra: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry => ({
  modelUid,
  label: modelUid,
  disabled: false,
  ...extra,
});

function chatModel(models: ReturnType<typeof buildLiveModels>, id: string) {
  const model = models.find((m) => m.id === id);
  assert.ok(model && model.type === 'chat', `${id} should be a chat model`);
  return model as typeof model & DevinServiceTiers;
}

test('a base model resolves to the variant for the requested thinking level', () => {
  const uid = (id: string, level?: Parameters<typeof resolveDevinTarget>[1]) =>
    resolveDevinTarget(id, level).modelUid;
  assert.equal(uid('claude-opus-5-5', 'high'), 'claude-opus-5-5-high');
  assert.equal(uid('claude-opus-5-5-fast', 'max'), 'claude-opus-5-5-max-fast');
  assert.equal(uid('claude-opus-5-5'), 'claude-opus-5-5-medium');
  assert.equal(uid('claude-opus-5-5', 'off'), 'claude-opus-5-5-medium');
  assert.equal(uid('claude-opus-5-5', 'minimal'), 'claude-opus-5-5-low');
  // Neon has no `max`: clamp to its strongest effort.
  assert.equal(uid('gemini-4-neon', 'max'), 'gemini-4-neon-xhigh');
  assert.equal(uid('gpt-6-2-astra', 'xhigh'), 'gpt-6-2-astra-xhigh');
  assert.equal(uid('gpt-6-2-sol-priority', 'high'), 'gpt-6-2-sol-high-priority');
  assert.equal(uid('swe-2-1-lightning', 'max'), 'swe-2-1-max-lightning');
});

test('explicit variants and unknown ids pass through unchanged', () => {
  assert.deepEqual(resolveDevinTarget('gemini-4-neon-high', 'low'), {
    modelUid: 'gemini-4-neon-high',
    providerThinkingLevel: 'high',
  });
  assert.deepEqual(resolveDevinTarget('swe-1-7', 'low'), {
    modelUid: 'swe-1-7',
    providerThinkingLevel: undefined,
  });
});

test('fallback models cover every family and variant exactly once', () => {
  const ids = FALLBACK_MODELS.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 11 + 4 + 10 * 5);
  assert.ok(ids.includes('claude-fable-5-2-xhigh-fast'));
  assert.ok(ids.includes('gpt-6-2-astra-max-priority'));
  assert.ok(ids.includes('swe-2-1-high-lightning'));
});

test('live models reflect what the account has enabled, with live limits and pricing', () => {
  const models = buildLiveModels(
    catalog(
      entry('claude-opus-5-5-medium', {
        contextWindow: 500_000,
        maxTokens: 64_000,
        pricing: { input: 1, output: 2, cachedInput: 0.5 },
      }),
      entry('claude-opus-5-5-high'),
      entry('claude-opus-5-5-max', { disabled: true }),
      entry('gemini-4-neon-low', { contextWindow: 1_048_576, maxTokens: 1_000_000 }),
      entry('swe-1-7'),
    ),
  );
  assert.deepEqual(
    models.map((m) => m.id),
    [
      'gemini-4-neon',
      'claude-opus-5-5',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'gemini-4-neon-low',
    ],
  );

  const opus = chatModel(models, 'claude-opus-5-5');
  assert.equal(opus.contextWindow, 500_000);
  assert.equal(opus.maxTokens, 64_000);
  assert.deepEqual(opus.cost, { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 5 });
  assert.deepEqual(opus.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: null,
    medium: 'medium',
    high: 'high',
    xhigh: null,
    max: null,
  });

  // An implausible output limit (Cognition reports the context window) is ignored.
  assert.equal(chatModel(models, 'gemini-4-neon').maxTokens, 65_536);
});

test('a catalog with none of our families falls back to the static list', () => {
  assert.equal(buildLiveModels(catalog(entry('swe-1-7'))), FALLBACK_MODELS);
});

test('base Claude models advertise Fast where the account has a matching route', () => {
  const models = buildLiveModels(
    catalog(
      entry('claude-opus-5-5-medium'),
      entry('claude-opus-5-5-high'),
      entry('claude-opus-5-5-medium-fast', { pricing: { input: 9, output: 45, cachedInput: 0.5 } }),
      entry('claude-opus-5-5-high-fast', { disabled: true }),
      entry('claude-fable-5-2-high'),
      entry('gemini-4-neon-high'),
    ),
  );
  const [fast] = chatModel(models, 'claude-opus-5-5').serviceTiers ?? [];
  assert.equal(fast?.id, 'fast');
  assert.equal(fast.models.medium?.cost.input, 9);
  assert.equal(fast.models.high, undefined);
  assert.equal(chatModel(models, 'claude-fable-5-2').serviceTiers, undefined);
  assert.equal(chatModel(models, 'gemini-4-neon').serviceTiers, undefined);
  assert.equal(chatModel(models, 'claude-opus-5-5-fast').serviceTiers, undefined);
});

test('GPT-6.2 and SWE-2.1 base models expose Fast/Ultrafast service tiers', () => {
  const models = buildLiveModels(
    catalog(
      entry('gpt-6-2-astra-high'),
      entry('gpt-6-2-astra-high-priority', { pricing: { input: 16, output: 80, cachedInput: 0.8 } }),
      entry('swe-2-1-medium'),
      entry('swe-2-1-medium-lightning', { pricing: { input: 5, output: 25, cachedInput: 0.5 } }),
    ),
  );
  const astra = chatModel(models, 'gpt-6-2-astra');
  assert.equal(astra.serviceTiers?.[0]?.name, 'Fast');
  assert.equal(resolveFastDevinTarget(astra, 'high', 'fast')?.target.modelUid, 'gpt-6-2-astra-high-priority');

  const swe = chatModel(models, 'swe-2-1');
  assert.equal(swe.serviceTiers?.[0]?.name, 'Ultrafast');
  assert.equal(resolveFastDevinTarget(swe, 'medium', 'fast')?.target.modelUid, 'swe-2-1-medium-lightning');
});
