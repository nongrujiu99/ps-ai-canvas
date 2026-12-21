'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { QUOTA_PER_USD, isRelayBillingCandidate, fetchTokenUsed, deltaUsd, comflyUnitUsd } = require('../src/relay-usage');
const cost = require('../src/cost');
const { withRelayUsage } = require('../src/main');

test('isRelayBillingCandidate 跳过 BFL、无 Key 与 Google 官方域名，允许第三方中转', () => {
  assert.equal(isRelayBillingCandidate({ kind: 'bfl', baseUrl: 'https://api.bfl.ai', apiKey: 'bfl_x' }), false);
  assert.equal(isRelayBillingCandidate({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIza' }), false);
  assert.equal(isRelayBillingCandidate({ baseUrl: 'https://aiplatform.googleapis.com/v1', apiKey: 'AQ.x' }), false);
  assert.equal(isRelayBillingCandidate({ baseUrl: 'https://ai.comfly.org', apiKey: '' }), false);
  assert.equal(isRelayBillingCandidate({ baseUrl: 'https://ai.comfly.org/v1', apiKey: 'sk-test' }), true);
});

test('fetchTokenUsed 读取 data.total_used 并对失败/异常静默返回 null', async () => {
  const ch = { baseUrl: 'https://ai.comfly.org/v1', apiKey: 'sk-test' };
  let seenUrl = '';
  const ok = await fetchTokenUsed(ch, {
    fetchImpl: async (url, init) => {
      seenUrl = url;
      assert.equal(init.method, 'GET');
      assert.equal(init.headers.Authorization, 'Bearer sk-test');
      return {
        ok: true,
        json: async () => ({
          code: true,
          data: { total_used: 19394824, total_available: -19394824, unlimited_quota: true }
        })
      };
    }
  });
  assert.equal(seenUrl, 'https://ai.comfly.org/api/usage/token/');
  assert.equal(ok, 19394824);

  const notFound = await fetchTokenUsed(ch, {
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) })
  });
  assert.equal(notFound, null);

  const failed = await fetchTokenUsed(ch, {
    fetchImpl: async () => { throw new Error('network error'); }
  });
  assert.equal(failed, null);
});

test('deltaUsd 与 cost.describe 只展示当次实扣，不展示剩余额度', () => {
  const usd = deltaUsd(10000000, 10025000);
  assert.equal(usd, 25000 / QUOTA_PER_USD);
  assert.equal(deltaUsd(10000000, 10000000), null);
  assert.equal(deltaUsd(10000000, 9999999), null);
  assert.equal(deltaUsd(null, 10000000), null);

  const line = cost.describe({ channel: 'openai', model: 'gpt-image-2.5-flare', actualUsd: usd });
  assert.equal(line, '本次实扣 0.05 算力（¥0.06）');
  assert.equal(/剩余|余额|available/i.test(line), false);

  const tiny = cost.describe({ actualUsd: 0.0025 });
  assert.equal(tiny, '本次实扣 0.0025 算力（¥0.003）');
});

test('comflyUnitUsd 按 137 条真实账单返回精准单价，且 relayUsd 零延迟兜底', () => {
  const url = 'https://ai.comfly.org';
  assert.equal(comflyUnitUsd(url, 'gemini-nano-banana-3', '2K'), 0.10);
  assert.equal(comflyUnitUsd(url, 'gemini-nano-banana-3', '4K'), 0.15);
  assert.equal(comflyUnitUsd(url, 'gemini-3.1-flash-image', '2K'), 0.10);
  assert.equal(comflyUnitUsd(url, 'gemini-3.1-flash-image', '4K'), 0.137);
  assert.equal(comflyUnitUsd(url, 'gemini-3-pro-image', '2K'), 0.20);
  assert.equal(comflyUnitUsd(url, 'gemini-3-pro-image', '4K'), 0.275);
  assert.equal(comflyUnitUsd(url, 'gpt-image-2.6-sunburst', '2K'), 0.10);
  assert.equal(comflyUnitUsd(url, 'gpt-image-2.5-sunburst', '2K'), 0.15);
  assert.equal(comflyUnitUsd(url, 'gpt-image-2', '2K'), 0.06);
  assert.equal(comflyUnitUsd('https://aiplatform.googleapis.com/v1', 'gemini-3.1-flash-image', '2K'), null);

  assert.equal(cost.describe({ relayUsd: 0.15 }), '本次消耗 0.15 算力（¥0.18）');
  assert.equal(cost.describe({ actualUsd: 0.10, relayUsd: 0.15 }), '本次实扣 0.10 算力（¥0.12）');
});

test('withRelayUsage 对混合 cost.models 逐项累加 comflyUnitUsd 兜底算力', async () => {
  const wrapped = withRelayUsage(
    {
      submit: async () => ({
        taskId: 't1',
        cost: {
          channel: 'openai',
          label: 'gemini',
          model: 'gemini-3.1-flash-image',
          models: ['gemini-3.1-flash-image', 'gemini-3-pro-image'],
          imageCount: 2,
          tier: '2K'
        }
      })
    },
    { kind: 'openai', baseUrl: 'https://ai.comfly.org/v1', apiKey: 'sk-test', model: 'gemini-3-pro-image' },
    { fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) }
  );
  const out = await wrapped.submit({ tier: '2K' });
  // 0.10 (NB2 2K) + 0.20 (NB Pro 2K) = 0.30
  assert.equal(Math.round(out.cost.relayUsd * 1000) / 1000, 0.3);
});
