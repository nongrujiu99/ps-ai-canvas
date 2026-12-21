'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, bflCredits, perImageUsd } = require('../src/cost');

test('BFL 按官方端点单价给出精确 credits，不再依赖余额做差', () => {
  assert.equal(bflCredits('/v1/flux-pro-1.1'), 4);
  assert.equal(bflCredits('/v1/flux-pro-1.0-fill'), 5);
  assert.equal(bflCredits('/v1/flux-pro-1.0-expand'), 5);
});

test('BFL flux-2-pro 按每兆像素 3 credits 向上取整', () => {
  assert.equal(bflCredits('/v1/flux-2-pro', 1000 * 1000), 3);         // 正好 1MP
  assert.equal(bflCredits('/v1/flux-2-pro-preview', 1024 * 1024), 6); // 1.05MP → 2MP
  assert.equal(bflCredits('/v1/flux-2-pro', 2048 * 2048), 15);        // 4.19MP → 5MP
});

test('flux-2-pro 单价与 credits 口径一致（$0.03/MP = 3 credits/MP）', () => {
  // 两张表必须同源：perImageUsd 的每张基准价 = bflCredits 1MP 的 credits × $0.01。
  assert.equal(perImageUsd('bfl', 'flux-2-pro'), 0.03);
  assert.equal(bflCredits('/v1/flux-2-pro', 1e6) * 0.01, 0.03);
});

test('BFL 真实值文案带 credits 和 ¥，不带「约消耗」字样', () => {
  const text = describe({ channel: 'bfl', endpoint: '/v1/flux-pro-1.0-fill', pixels: 2048 * 2560, imageCount: 1 });
  assert.match(text, /消耗 5 credits/);
  assert.match(text, /约 ¥/);
  assert.equal(text.indexOf('约消耗'), -1, '真实 credits 不该说成「约消耗」');
});

test('多张图时 credits 按张数累加', () => {
  const text = describe({ channel: 'bfl', endpoint: '/v1/flux-pro-1.1', pixels: 1024 * 1024, imageCount: 4 });
  assert.match(text, /消耗 16 credits/);
});

test('Gemini / 中转站都是估算，明确带「约」和「以账单为准」', () => {
  for (const cost of [
    { channel: 'openai', label: 'gemini', model: 'gemini-3.1-flash-image', imageCount: 1 },
    { channel: 'openai', label: '中转站', model: 'gpt-image-1', imageCount: 1 }
  ]) {
    const text = describe(cost);
    assert.match(text, /约消耗/);
    assert.match(text, /以账单为准/);
  }
});

// 百炼渠道已经整体移除。留着它的兜底价，会让一条根本不会发生的成本路径继续被算出来。
test('百炼已经移除：没有它的兜底价，也不会给出成本文案', () => {
  assert.equal(perImageUsd('aliyun', 'wan2.7-image'), 0);
  assert.equal(describe({ channel: 'aliyun', model: 'wan2.7-image', imageCount: 1 }), '');
});

test('显式 label 优先：中转站不会被误标成 Gemini', () => {
  const text = describe({ channel: 'openai', label: '中转站', model: 'gpt-image-1', imageCount: 1 });
  assert.match(text, /中转站估算/);
  assert.equal(text.indexOf('Gemini'), -1);
});

test('未知模型按渠道兜底价，仍有估算文案', () => {
  assert.ok(perImageUsd('openai', 'some-unknown-model') > 0);
  assert.match(describe({ channel: 'openai', label: 'Gemini', model: 'unknown', imageCount: 1 }), /约消耗 ¥/);
});

test('空 cost 不产生任何文案，不污染原有提示', () => {
  assert.equal(describe(null), '');
  assert.equal(describe({}), '');
});

// ── 按输出档位计价（v1.23 / T7）───────────────────────────────────────────
// 面板 v1.23 之前没有档位这个维度：NB3 不在价目表里，落到 openai 渠道兜底价
// $0.039（= 1K 价），于是 4K 放大也报「约 ¥0.26」——实际约 ¥0.76，差近 3 倍。
// 用户是拿这一行判断「这一下花多少钱」的，少报比不报更坏：他会以为很便宜。
test('NB3 按档位分价：1K / 2K / 4K 单调递增，且落在计划给的三档价位', () => {
  assert.equal(perImageUsd('openai', 'gemini-nano-banana-3', '1K'), 0.0343);
  assert.equal(perImageUsd('openai', 'gemini-nano-banana-3', '2K'), 0.0507);
  assert.equal(perImageUsd('openai', 'gemini-nano-banana-3', '4K'), 0.1133);
  // 面板与 provider 一个发大写、一个发小写，不该因此算错价
  assert.equal(perImageUsd('openai', 'gemini-nano-banana-3', '4k'), 0.1133);
});

test('档位价落成文案：4K 报 ¥0.76 而不是 1K 的 ¥0.23', () => {
  const cost = (tier) => ({ channel: 'openai', label: 'gemini', model: 'gemini-nano-banana-3', imageCount: 1, tier });
  assert.match(describe(cost('1K')), /¥0\.23/);
  assert.match(describe(cost('2K')), /¥0\.34/);
  assert.match(describe(cost('4K')), /¥0\.76/);
});

// 没报档位的旧调用（旧面板、旧 job）只能按最保守的 1K 算，但必须在注释与测试里
// 明确这是「兜底」而不是「推断」。反过来按 4K 猜会把「这一下很贵」变成默认恐惧。
test('没报档位时按 1K 兜底，不会沿用 4K 的价', () => {
  assert.equal(perImageUsd('openai', 'gemini-nano-banana-3'), 0.0343);
  assert.equal(perImageUsd('openai', 'gemini-nano-banana-3', '8K'), 0.0343, '不认识的档位也要落到 1K，不猜更高的价');
});

// 单一价模型不能被档位带跑：NB2 / NB Pro 只有一档公开价，传 4K 也还是那个价。
test('单一价模型忽略档位', () => {
  assert.equal(perImageUsd('openai', 'gemini-3.1-flash-image', '4K'), 0.039);
  assert.equal(perImageUsd('openai', 'gemini-3-pro-image', '4K'), 0.134);
});

test('extractText 混合模型（如擦字降级 NB2 + 主体抠图 NB Pro）按 models 逐项累加公开价估算', () => {
  const mixed = describe({
    channel: 'openai',
    label: 'gemini',
    model: 'gemini-3.1-flash-image',
    models: ['gemini-3.1-flash-image', 'gemini-3-pro-image'],
    imageCount: 2,
    tier: '2K'
  });
  // 0.039 + 0.134 = 0.173 USD -> ¥1.16（0.039*2 会少报成 ¥0.52）
  assert.match(mixed, /¥1\.16/);
});
