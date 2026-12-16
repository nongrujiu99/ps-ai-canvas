'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const { buildBlendPrompt, BLEND_FIDELITY_PREFIX, BLEND_AUTO_SUFFIX } = require('../src/blend-prompt');
const { createVertexProvider } = require('../src/providers/vertex');
const { createOpenAiCompatProvider } = require('../src/providers/openai-compat');

async function samplePair() {
  const png = await sharp({
    create: { width: 512, height: 512, channels: 4, background: { r: 120, g: 160, b: 200, alpha: 1 } }
  }).png().toBuffer();
  const maskBuf = Buffer.alloc(512 * 512 * 4, 0);
  for (let y = 0; y < 512; y++) {
    for (let x = 0; x < 512; x++) {
      const idx = (y * 512 + x) * 4;
      const inside = x >= 120 && x < 340 && y >= 120 && y < 340;
      maskBuf[idx] = inside ? 255 : 0;
      maskBuf[idx + 1] = inside ? 255 : 0;
      maskBuf[idx + 2] = inside ? 255 : 0;
      maskBuf[idx + 3] = 255;
    }
  }
  const maskPng = await sharp(maskBuf, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer();
  return {
    png,
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
    maskUrl: 'data:image/png;base64,' + maskPng.toString('base64')
  };
}

test('buildBlendPrompt 自动附加通用主体保真底线，保留用户光影描述且不重复拼接', () => {
  const wrapped = buildBlendPrompt('让手中蓝色的产品融入环境，光影柔和');
  assert.ok(wrapped.startsWith(BLEND_FIDELITY_PREFIX));
  assert.match(wrapped, /保持选区内主体/);
  assert.match(wrapped, /不透明物体不变透明/);
  assert.match(wrapped, /干净通透/);
  assert.match(wrapped, /消除合成贴图感/);
  assert.match(wrapped, /具体光影要求：让手中蓝色的产品融入环境，光影柔和$/);
  // 不写死具体光位或材质，且不用“暗面压暗/严禁重绘/仅做细微”导致浅色发脏或模型不动
  assert.doesNotMatch(wrapped, /棚拍光|左侧窗光|哑光材质|暗面压暗|严禁重绘|仅做细微/);
  // 幂等：已包裹的文本不再重复拼接
  assert.equal(buildBlendPrompt(wrapped), wrapped);
  // 空输入自动溶图兜底
  assert.equal(buildBlendPrompt('   '), BLEND_FIDELITY_PREFIX + BLEND_AUTO_SUFFIX);
});

test('Vertex/Gemini 渠道：仅溶图（softMask=true）包裹保真底线，普通选区编辑原样透传', async () => {
  const { png, dataUrl, maskUrl } = await samplePair();
  const sentPrompts = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const textPart = body.contents[0].parts.find((p) => typeof p.text === 'string');
    sentPrompts.push(textPart ? textPart.text : '');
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
    baseUrl: 'https://aiplatform.googleapis.com/v1',
    apiKey: 'AQ.fake-vertex-key',
    model: 'gemini-3.1-flash-image'
  });

  // 溶图（softMask=true）
  await provider.submit({
    operation: 'editMasked',
    image: { kind: 'encoded', dataUrl },
    mask: { kind: 'encoded', dataUrl: maskUrl },
    prompt: '光影柔和，加接触阴影',
    softMask: true
  });
  // 普通选区编辑（softMask=false）
  await provider.submit({
    operation: 'editMasked',
    image: { kind: 'encoded', dataUrl },
    mask: { kind: 'encoded', dataUrl: maskUrl },
    prompt: '把杯子换成透明玻璃杯'
  });

  assert.equal(sentPrompts.length, 2);
  assert.ok(sentPrompts[0].startsWith(BLEND_FIDELITY_PREFIX), '溶图必须带保真底线');
  assert.match(sentPrompts[0], /具体光影要求：光影柔和，加接触阴影$/);
  assert.equal(sentPrompts[1], '把杯子换成透明玻璃杯', '普通编辑不应被溶图保真底线拦截');
});

test('OpenAI 通用渠道：溶图（softMask=true）同样包裹保真底线，普通编辑不包裹', async () => {
  const { png, dataUrl, maskUrl } = await samplePair();
  const sentPrompts = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const textPart = body.messages[0].content.find((p) => p.type === 'text');
    sentPrompts.push(textPart ? textPart.text : '');
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: `![img](data:image/png;base64,${png.toString('base64')})` } }]
      })
    };
  };

  const provider = createOpenAiCompatProvider({
    fetchImpl: fakeFetch,
    baseUrl: 'https://relay.example/v1',
    apiKey: 'sk-test-relay',
    model: 'gpt-image-2',
    protocol: 'chat'
  });

  await provider.submit({
    operation: 'editMasked',
    image: { kind: 'encoded', dataUrl },
    mask: { kind: 'encoded', dataUrl: maskUrl },
    prompt: '右侧暖光，台面补柔和影子',
    softMask: true
  });
  await provider.submit({
    operation: 'editMasked',
    image: { kind: 'encoded', dataUrl },
    mask: { kind: 'encoded', dataUrl: maskUrl },
    prompt: '换成红色丝绸材质'
  });

  assert.equal(sentPrompts.length, 2);
  assert.ok(sentPrompts[0].startsWith(BLEND_FIDELITY_PREFIX), 'OpenAI 渠道溶图必须带保真底线');
  assert.match(sentPrompts[0], /具体光影要求：右侧暖光，台面补柔和影子$/);
  assert.equal(sentPrompts[1], '换成红色丝绸材质', 'OpenAI 渠道普通编辑不应带溶图保真底线');
});
