'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createChannelStore } = require('../src/channel-store');
const { createVertexProvider, capsFor, isVertexChannel, vertexGenerateUrl } = require('../src/providers/vertex');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mc-'));
}

function fakeCredMap() {
  const map = new Map();
  const make = (target) => ({
    async read() { return map.has(target) ? { apiKey: map.get(target) } : null; },
    async save({ apiKey }) { map.set(target, apiKey); },
    async clear() { map.delete(target); }
  });
  return { map, make };
}

test('多渠道共存：独立凭据槽位互不覆盖，切换与删除立即生效', async () => {
  const dir = tempDir();
  const creds = fakeCredMap();
  const store = createChannelStore({
    dir,
    gemini: creds.make('Studio.AiImg.ThirdParty'),
    bfl: creds.make('Studio.AiImg.BFL'),
    credentialFactory: creds.make
  });

  // 新增 Comfly NB3 专线（第三方原生 v1beta）
  let view = await store.save({
    channel: {
      name: 'Comfly',
      baseUrl: 'https://ai.comfly.org',
      protocol: 'native',
      apiKey: 'sk-comfly-secret',
      models: ['gemini-nano-banana-3'],
      activate: true
    }
  });
  assert.equal(view.channels.length, 1);
  const comflyId = view.channels[0].id;
  assert.equal(view.activeChannelId, comflyId);
  assert.equal(view.activeModel, 'gemini-nano-banana-3');
  assert.equal(view.gemini.protocol, 'native');

  // 新增官方渠道（多模型），验证凭据完全隔离
  view = await store.save({
    channel: {
      name: '官方',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      protocol: 'auto',
      apiKey: 'AIzaOfficialSecret',
      models: ['gemini-3.1-flash-image', 'gemini-3-pro-image'],
      activate: false
    }
  });
  assert.equal(view.channels.length, 2);
  const officialId = view.channels[1].id;

  // 当前仍然命中 Comfly
  let resolved = await store.resolve('editMasked');
  assert.equal(resolved.channelId, comflyId);
  assert.equal(resolved.apiKey, 'sk-comfly-secret');
  assert.equal(resolved.model, 'gemini-nano-banana-3');
  assert.equal(resolved.protocol, 'native');

  // 主面板快速切到官方的 3-pro-image
  view = await store.save({ activeChannelId: officialId, activeModel: 'gemini-3-pro-image' });
  assert.equal(view.activeChannelId, officialId);
  assert.equal(view.activeModel, 'gemini-3-pro-image');
  resolved = await store.resolve('editMasked');
  assert.equal(resolved.apiKey, 'AIzaOfficialSecret');
  assert.equal(resolved.model, 'gemini-3-pro-image');

  // 删除官方渠道：凭据清理、主面板立即切回 Comfly
  view = await store.removeChannel(officialId);
  assert.equal(view.channels.length, 1);
  assert.equal(view.activeChannelId, comflyId);
  assert.equal(view.activeModel, 'gemini-nano-banana-3');
  assert.equal(creds.map.has('Studio.AiImg.Ch.' + officialId), false);

  // 删除最后一个渠道：channels 为空，readiness 明确提示未配置
  view = await store.removeChannel(comflyId);
  assert.equal(view.channels.length, 0);
  assert.equal(view.activeChannelId, '');
  const gate = await store.readiness('editMasked');
  assert.equal(gate.ok, false);
});

test('NB3 模糊别名匹配与第三方原生 v1beta 协议路由', () => {
  assert.equal(capsFor('google/gemini-nano-banana-3').upscale, true);
  assert.equal(capsFor('gemini-nano-banana-3-vip').transparent, true);
  assert.equal(capsFor('custom-nb3').thinking, true);
  assert.equal(capsFor('gemini-3.1-flash-image').upscale, false);

  assert.equal(isVertexChannel({ baseUrl: 'https://ai.comfly.org', protocol: 'native' }), true);
  assert.equal(isVertexChannel({ baseUrl: 'https://ai.comfly.org', protocol: 'openai' }), false);
  assert.equal(
    vertexGenerateUrl('https://ai.comfly.org/v1', 'gemini-nano-banana-3', { protocol: 'native' }),
    'https://ai.comfly.org/v1beta/models/gemini-nano-banana-3:generateContent'
  );
});

test('第三方原生 v1beta 允许 sk- Key、双鉴权头，并支持 cutout 质量档与 blend 软框选', async () => {
  const png = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 80, g: 120, b: 160, alpha: 1 } } }).png().toBuffer();
  const dataUrl = 'data:image/png;base64,' + png.toString('base64');
  // 中心 128x128 白色选区遮罩
  const maskBuf = Buffer.alloc(512 * 512 * 4, 0);
  for (let y = 192; y < 320; y++) {
    for (let x = 192; x < 320; x++) {
      const i = (y * 512 + x) * 4;
      maskBuf[i] = maskBuf[i + 1] = maskBuf[i + 2] = maskBuf[i + 3] = 255;
    }
  }
  const maskPng = await sharp(maskBuf, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer();
  const maskUrl = 'data:image/png;base64,' + maskPng.toString('base64');

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] } }]
      })
    };
  };

  const provider = createVertexProvider({
    fetchImpl: fakeFetch,
    baseUrl: 'https://ai.comfly.org',
    apiKey: 'sk-relay-nb3',
    model: 'google/gemini-nano-banana-3',
    protocol: 'native'
  });

  // 1. 抠图传 quality='high' 应透传 thinkingConfig.thinkingLevel='HIGH'
  await provider.submit({ operation: 'cutout', image: { kind: 'encoded', dataUrl }, prompt: '抠出主体', quality: 'high' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /https:\/\/ai\.comfly\.org\/v1beta\/models\/google%2Fgemini-nano-banana-3:generateContent/);
  assert.equal(calls[0].headers['x-goog-api-key'], 'sk-relay-nb3');
  assert.equal(calls[0].headers.Authorization, 'Bearer sk-relay-nb3');
  assert.equal(calls[0].body.generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
  assert.equal(calls[0].body.generationConfig.imageConfig.background, 'TRANSPARENT');

  // 2. 溶图 softMask=true 应跳过二值 mask 直通（不发两张图 mask），走上下文软框选
  await provider.submit({ operation: 'editMasked', image: { kind: 'encoded', dataUrl }, mask: { kind: 'encoded', dataUrl: maskUrl }, prompt: '加自然接触阴影', quality: 'medium', softMask: true });
  assert.equal(calls.length, 2);
  const inlineParts = calls[1].body.contents[0].parts.filter((p) => p.inlineData);
  assert.equal(inlineParts.length, 1, 'softMask=true 不应发二值硬遮罩锁死选区外像素');
  assert.equal(calls[1].body.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
});
