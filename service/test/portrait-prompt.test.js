'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const { buildPortraitPrompt, PORTRAIT_PREFIXES } = require('../src/portrait-prompt');
const { validateJob } = require('../src/contract');
const { createVertexProvider } = require('../src/providers/vertex');
const { createOpenAiCompatProvider } = require('../src/providers/openai-compat');

async function sampleAssets() {
  const size = 512;
  const basePng = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 210, g: 170, b: 145, alpha: 1 } }
  }).png().toBuffer();
  const editedPng = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 225, g: 185, b: 160, alpha: 1 } }
  }).png().toBuffer();
  const maskBuf = Buffer.alloc(size * size * 4, 0);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const inside = x >= 128 && x < 384 && y >= 128 && y < 384;
      maskBuf[idx] = inside ? 255 : 0;
      maskBuf[idx + 1] = inside ? 255 : 0;
      maskBuf[idx + 2] = inside ? 255 : 0;
      maskBuf[idx + 3] = 255;
    }
  }
  const maskPng = await sharp(maskBuf, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
  return {
    size,
    basePng,
    editedPng,
    maskPng,
    baseUrl: 'data:image/png;base64,' + basePng.toString('base64'),
    maskUrl: 'data:image/png;base64,' + maskPng.toString('base64')
  };
}

test('buildPortraitPrompt 支持三档强度、留空自动精修、追加要求与幂等性', () => {
  for (const key of ['natural', 'texture', 'studio']) {
    const empty = buildPortraitPrompt('  ', key);
    assert.equal(empty, PORTRAIT_PREFIXES[key]);
    assert.match(empty, /五官轮廓与神态/);
    assert.match(empty, /细腻真实/);
    assert.doesNotMatch(empty, /100% 保留|严禁|严格锁死|绝不/);

    const extra = buildPortraitPrompt('提亮眼神光，淡化法令纹', key);
    assert.ok(extra.startsWith(PORTRAIT_PREFIXES[key]));
    assert.match(extra, /补充精修要求：提亮眼神光，淡化法令纹$/);
    assert.equal(buildPortraitPrompt(extra, key), extra);
  }
});

test('contract.validateJob 支持人像精修留空与保护选区，拒绝非法强度与产品精修混用', () => {
  const wholePortrait = validateJob({
    operation: 'editWhole',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
    prompt: '',
    portraitStrength: 'studio',
    protectMask: { kind: 'encoded', dataUrl: 'data:image/png;base64,BB==' }
  });
  assert.equal(wholePortrait.portraitStrength, 'studio');
  assert.ok(wholePortrait.protectMask);

  assert.throws(
    () => validateJob({
      operation: 'editWhole',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
      prompt: '',
      portraitStrength: 'invalid'
    }),
    (err) => err.code === 'INVALID_PORTRAIT_STRENGTH'
  );

  assert.throws(
    () => validateJob({
      operation: 'editWhole',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
      prompt: '',
      retouchStrength: 'clean',
      portraitStrength: 'natural'
    }),
    (err) => err.code === 'UNSUPPORTED_OPTION'
  );
});

test('Vertex 与 OpenAI 通用渠道：人像精修自动拼装保真底线，全选画布自动转整图且支持锁五官保护选区', async () => {
  const { size, editedPng, baseUrl, maskUrl } = await sampleAssets();
  const vertexPrompts = [];
  const vertexProvider = createVertexProvider({
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      const textPart = body.contents[0].parts.find((p) => typeof p.text === 'string');
      vertexPrompts.push(textPart ? textPart.text : '');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: editedPng.toString('base64') } }] } }]
        })
      };
    },
    baseUrl: 'https://aiplatform.googleapis.com/v1',
    apiKey: 'AQ.fake-vertex-key',
    model: 'gemini-3.1-flash-image'
  });

  const vTask = await vertexProvider.submit({
    operation: 'editWhole',
    image: { kind: 'encoded', dataUrl: baseUrl },
    prompt: '淡化黑眼圈',
    portraitStrength: 'texture',
    protectMask: { kind: 'encoded', dataUrl: maskUrl }
  });
  assert.ok(vertexPrompts[0].startsWith(PORTRAIT_PREFIXES.texture));
  assert.match(vertexPrompts[0], /补充精修要求：淡化黑眼圈$/);
  const vPolled = await vertexProvider.poll(vTask.taskId);
  const vBuf = await vertexProvider.download(vPolled.resultUrls[0]);
  const vRaw = await sharp(vBuf).ensureAlpha().raw().toBuffer();
  const center = (256 * size + 256) * 4;
  assert.equal(vRaw[center], 210, '人像保护选区中心必须锁死为原图像素');

  const fullMaskPng = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
  }).png().toBuffer();
  const fullTask = await vertexProvider.submit({
    operation: 'editMasked',
    image: { kind: 'encoded', dataUrl: baseUrl },
    mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + fullMaskPng.toString('base64') },
    prompt: '',
    portraitStrength: 'natural'
  });
  assert.ok(fullTask && fullTask.taskId);
  assert.equal(vertexPrompts[1], PORTRAIT_PREFIXES.natural);

  const openaiPrompts = [];
  const openaiProvider = createOpenAiCompatProvider({
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      const textPart = body.messages[0].content.find((p) => p.type === 'text');
      openaiPrompts.push(textPart ? textPart.text : '');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: `![img](data:image/png;base64,${editedPng.toString('base64')})` } }]
        })
      };
    },
    baseUrl: 'https://relay.example/v1',
    apiKey: 'sk-test-relay',
    model: 'gpt-image-2.6-sunburst',
    protocol: 'chat'
  });

  await openaiProvider.submit({
    operation: 'editWhole',
    image: { kind: 'encoded', dataUrl: baseUrl },
    prompt: '',
    portraitStrength: 'studio'
  });
  assert.equal(openaiPrompts[0], PORTRAIT_PREFIXES.studio);
});
