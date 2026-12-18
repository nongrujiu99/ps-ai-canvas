'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');

const { buildRetouchPrompt, RETOUCH_PREFIXES } = require('../src/retouch-prompt');
const { validateJob } = require('../src/contract');
const { applyProtectMask } = require('../src/image-inspection');
const { createVertexProvider } = require('../src/providers/vertex');
const { createOpenAiCompatProvider } = require('../src/providers/openai-compat');

async function sampleAssets() {
  const size = 512;
  const basePng = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 20, g: 40, b: 220, alpha: 1 } }
  }).png().toBuffer();
  const editedPng = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 220, g: 180, b: 30, alpha: 1 } }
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

test('buildRetouchPrompt 支持三档强度、留空自动精修、追加要求与幂等性', () => {
  for (const key of ['clean', 'texture', 'studio']) {
    const empty = buildRetouchPrompt('  ', key);
    assert.equal(empty, RETOUCH_PREFIXES[key]);
    assert.match(empty, /Logo\/丝印文字|Logo\/文字/);
    assert.match(empty, /干净通透/);
    assert.doesNotMatch(empty, /暗面压暗/);
    // 坑 #10 守护：禁止强否定/强锁定压制词导致开启 thinking 的 香蕉 3 保守不动像素
    assert.doesNotMatch(empty, /严格锁定|严格保持|严禁|100% 保留|绝不|仅清除/);

    const extra = buildRetouchPrompt('保留磨砂颗粒感', key);
    assert.ok(extra.startsWith(RETOUCH_PREFIXES[key]));
    assert.match(extra, /补充精修要求：保留磨砂颗粒感$/);
    assert.equal(buildRetouchPrompt(extra, key), extra);

    const white = buildRetouchPrompt('增强钻石火彩', key, { whiteBg: true });
    assert.match(white, /纯白色背景（#FFFFFF）/);
    assert.match(white, /补充精修要求：增强钻石火彩$/);
    assert.equal(buildRetouchPrompt(white, key, { whiteBg: true }), white);
  }
});

test('contract.validateJob 支持产品精修留空与保护选区，并拒绝非法参数', () => {
  const wholeRetouch = validateJob({
    operation: 'editWhole',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
    prompt: '',
    retouchStrength: 'studio',
    protectMask: { kind: 'encoded', dataUrl: 'data:image/png;base64,BB==' }
  });
  assert.equal(wholeRetouch.retouchStrength, 'studio');
  assert.ok(wholeRetouch.protectMask);

  assert.throws(
    () => validateJob({
      operation: 'editWhole',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
      prompt: '',
      retouchStrength: 'invalid'
    }),
    (err) => err.code === 'INVALID_RETOUCH_STRENGTH'
  );

  assert.throws(
    () => validateJob({
      operation: 'cutout',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' },
      retouchStrength: 'clean'
    }),
    (err) => err.code === 'UNSUPPORTED_OPTION'
  );
});

test('applyProtectMask 锁死保护区核心原图像素，外部保留精修结果', async () => {
  const { size, basePng, editedPng, maskPng } = await sampleAssets();
  const outPng = await applyProtectMask(basePng, editedPng, maskPng, { width: size, height: size });
  const { data } = await sharp(outPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  // 保护区中心 (256, 256) 必须与原图 (20, 40, 220) 一致
  const center = (256 * size + 256) * 4;
  assert.equal(data[center], 20);
  assert.equal(data[center + 1], 40);
  assert.equal(data[center + 2], 220);

  // 保护区外角落 (8, 8) 必须保留精修结果 (220, 180, 30)
  const corner = (8 * size + 8) * 4;
  assert.equal(data[corner], 220);
  assert.equal(data[corner + 1], 180);
  assert.equal(data[corner + 2], 30);
});

test('Vertex 与 OpenAI 通用渠道：产品精修自动拼装保真提示词并在整图保护选区时锁死原图像素', async () => {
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
    prompt: '金属瓶盖高光更干净',
    retouchStrength: 'texture',
    protectMask: { kind: 'encoded', dataUrl: maskUrl }
  });
  assert.ok(vertexPrompts[0].startsWith(RETOUCH_PREFIXES.texture));
  assert.match(vertexPrompts[0], /补充精修要求：金属瓶盖高光更干净$/);
  const vPolled = await vertexProvider.poll(vTask.taskId);
  const vBuf = await vertexProvider.download(vPolled.resultUrls[0]);
  const vRaw = await sharp(vBuf).ensureAlpha().raw().toBuffer();
  const center = (256 * size + 256) * 4;
  assert.equal(vRaw[center], 20, 'Vertex 保护选区中心必须锁死为原图像素');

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

  const oTask = await openaiProvider.submit({
    operation: 'editWhole',
    image: { kind: 'encoded', dataUrl: baseUrl },
    prompt: '',
    retouchStrength: 'clean',
    protectMask: { kind: 'encoded', dataUrl: maskUrl }
  });
  assert.equal(openaiPrompts[0], RETOUCH_PREFIXES.clean);
  const oPolled = await openaiProvider.poll(oTask.taskId);
  const oBuf = await openaiProvider.download(oPolled.resultUrls[0]);
  const oRaw = await sharp(oBuf).ensureAlpha().raw().toBuffer();
  assert.equal(oRaw[center], 20, 'OpenAI 保护选区中心必须锁死为原图像素');
});

test('产品精修下全选整张画布（≥90% 选区）不报 WHOLE_CANVAS_SELECTION，自动转为整图精修出图', async () => {
  const { size, editedPng, baseUrl } = await sampleAssets();
  const fullMaskPng = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
  }).png().toBuffer();
  const fullMaskUrl = 'data:image/png;base64,' + fullMaskPng.toString('base64');

  const sentPrompts = [];
  const provider = createVertexProvider({
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      const textPart = body.contents[0].parts.find((p) => typeof p.text === 'string');
      sentPrompts.push(textPart ? textPart.text : '');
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

  const task = await provider.submit({
    operation: 'editMasked',
    image: { kind: 'encoded', dataUrl: baseUrl },
    mask: { kind: 'encoded', dataUrl: fullMaskUrl },
    prompt: '',
    retouchStrength: 'studio'
  });
  assert.ok(task && task.taskId);
  assert.equal(sentPrompts[0], RETOUCH_PREFIXES.studio);
});
