const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createChannelStore } = require('../src/channel-store');

// channel-store 默认读 %APPDATA%\Studio AI Image\channel.json，也就是用户真实配置。
// 测试若落在这个目录上，本机换过渠道后整组用例会突然变红。
// 这里显式给一个空目录 + 假凭据，把测试和用户环境隔开。
function fake(initial = null) {
  let value = initial;
  return {
    read: async () => value,
    save: async (next) => { value = next; },
    clear: async () => { value = null; },
    peek: () => value
  };
}

function isolatedChannels(gemini = fake(), bfl = fake()) {
  return createChannelStore({
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'studio-runtime-')),
    gemini,
    bfl,
    env: {}
  });
}

const TOKEN = 'a'.repeat(43);

function postJob(server, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: '/v1/jobs',
      method: 'POST',
      headers: { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': TOKEN, 'Content-Type': 'application/json' }
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const providerStub = (calls, taskId) => (config) => {
  calls.push(config);
  return { submit: async () => ({ taskId }), poll: async () => ({ status: 'FAILED', resultUrls: [] }) };
};

// 渠道解析里多了几次 await（读凭据、看两个块），一个 setImmediate 不够稳。
async function waitFor(predicate, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('等待超时：任务没有启动');
}

test('runtime builds the Gemini provider with the saved address, model and key', async () => {
  const { createRuntime } = require('../src/main');
  const calls = [];
  const channels = isolatedChannels();
  await channels.save({
    gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3.1-flash-image', apiKey: 'test-only-key', sizeMode: 'tier' }
  });

  const server = createRuntime({ channelStore: channels, clientToken: TOKEN, providerFactory: providerStub(calls, 'remote-id') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const status = await postJob(server, { operation: 'generate', prompt: '花瓶' });
    assert.equal(status, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, 'openai');
    assert.equal(calls[0].baseUrl, 'https://aiplatform.googleapis.com/v1');
    assert.equal(calls[0].model, 'gemini-3.1-flash-image');
    assert.equal(calls[0].apiKey, 'test-only-key');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// 扩图固定走 BFL。BFL 没有「业务空间」这个概念，配置检查只认 API Key——
// 如果按 Gemini 那套（地址 + 模型）去校验，选了 FLUX 会被判成「没配置」。
test('runtime routes 文生图 to BFL when the user picks it, without asking for a workspace', async () => {
  const { createRuntime } = require('../src/main');
  const calls = [];
  const channels = isolatedChannels();
  await channels.save({ bfl: { apiKey: 'bfl-test-only', model: 'flux-2-pro-preview' }, generate: 'bfl' });

  const server = createRuntime({ channelStore: channels, clientToken: TOKEN, providerFactory: providerStub(calls, 'bfl-remote') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const status = await postJob(server, { operation: 'generate', prompt: 'a vase' });
    assert.equal(status, 202, 'BFL 没有 workspaceId，也不该被配置检查拦下');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, 'bfl');
    assert.equal(calls[0].model, 'flux-2-pro-preview');
    assert.equal(calls[0].apiKey, 'bfl-test-only');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// 大照片扩图改走 Gemini 整图一次扩（2026-11-27）。
// 背景：FLUX 的 expand 端点单次只能吃约 6.7MP，超过就只能分块；而分块的每一窗只
// 看得到自己那一条，7 段就是 7 次独立构思，底部整条带子会变成另一个场景（实测：
// 木桌接出一排蓝色账本）。所以超过阈值时借用 Gemini —— 它看得见整张照片。
//
// 任务体必须是**真 PNG**：/v1/jobs 在校验之后还会解一次图（留原图缩略图、反推透明区），
// 随便塞一段 base64 会先被解码器拦成 INTERNAL_ERROR，根本走不到渠道选择。
async function canvasPng(width, height, photoBottom) {
  const sharp = require('sharp');
  const photo = await sharp({ create: { width, height: photoBottom, channels: 3, background: '#6d7f92' } })
    .png().toBuffer();
  const canvas = await sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  }).composite([{ input: photo, left: 0, top: 0 }]).png().toBuffer();
  return { kind: 'encoded', dataUrl: 'data:image/png;base64,' + canvas.toString('base64') };
}

test('扩图遇到 FLUX 吃不下的大照片时，这一次改走 Gemini 并在提示里说明', async () => {
  const { createRuntime } = require('../src/main');
  const calls = [];
  const channels = isolatedChannels();
  await channels.save({
    gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3.1-flash-image', apiKey: 'sk-gemini' },
    bfl: { apiKey: 'bfl-key' }
  });

  const server = createRuntime({ channelStore: channels, clientToken: TOKEN, providerFactory: providerStub(calls, 'gemini-remote') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    // 照片 3000×2500 = 7.5MP，raw RGB 22.5MB，超过 FLUX 的 20MB（20.97MB）顶线
    const status = await postJob(server, {
      operation: 'expand',
      scales: { top: 1, right: 1, bottom: 1.08, left: 1 },
      canvasBounds: { left: 0, top: 0, right: 3000, bottom: 2500 },
      image: await canvasPng(3000, 2700, 2500)
    });
    assert.equal(status, 202);
    await waitFor(() => calls.length === 1);
    assert.equal(calls[0].kind, 'openai', '这一单要落到 Gemini，不是 FLUX');
    assert.equal(calls[0].apiKey, 'sk-gemini');
    assert.equal(calls[0].model, 'gemini-3.1-flash-image');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// 2026-11-27：阈值从「FLUX 吃不下（6.7MP）」改按「质量」定在 3MP。
// 3.6MP 这类照片 FLUX 单次完全跑得动，但新增条带自带暗角、对比度偏低，
// 接缝残差稳定在 9~20 灰阶——重试也不会变。这一档要落到 Gemini。
test('扩图照片超过质量阈值（3MP）时改走 Gemini，即使 FLUX 能一次喂进去', async () => {
  const { createRuntime } = require('../src/main');
  const calls = [];
  const channels = isolatedChannels();
  await channels.save({
    gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3.1-flash-image', apiKey: 'sk-gemini' },
    bfl: { apiKey: 'bfl-key' }
  });

  const server = createRuntime({ channelStore: channels, clientToken: TOKEN, providerFactory: providerStub(calls, 'gemini-remote') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    // 照片 1860×2048 = 3.63MP：raw RGB 11.4MB，远低于 FLUX 的 20MB 上限
    const status = await postJob(server, {
      operation: 'expand',
      scales: { top: 1, right: 1.174, bottom: 1, left: 1 },
      canvasBounds: { left: 0, top: 0, right: 1860, bottom: 2048 },
      image: await canvasPng(2184, 2048, 1860)
    });
    assert.equal(status, 202);
    await waitFor(() => calls.length === 1);
    assert.equal(calls[0].kind, 'openai', '3.6MP 也要落到 Gemini');
    assert.equal(calls[0].model, 'gemini-3.1-flash-image');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// 阈值以内仍然走 FLUX：它的 expand 端点按四边像素长、原图像素零改动，
// 这条路由不该被上面那个兜底顺手改掉。
test('扩图在 FLUX 能吃下的尺寸里仍然走 FLUX', async () => {
  const { createRuntime } = require('../src/main');
  const calls = [];
  const channels = isolatedChannels();
  await channels.save({
    gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-3.1-flash-image', apiKey: 'sk-gemini' },
    bfl: { apiKey: 'bfl-key' }
  });

  const server = createRuntime({ channelStore: channels, clientToken: TOKEN, providerFactory: providerStub(calls, 'bfl-remote') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const status = await postJob(server, {
      operation: 'expand',
      scales: { top: 1, right: 1, bottom: 1.167, left: 1 },
      canvasBounds: { left: 0, top: 0, right: 1600, bottom: 1200 },
      image: await canvasPng(1600, 1400, 1200)
    });
    assert.equal(status, 202);
    await waitFor(() => calls.length === 1);
    assert.equal(calls[0].kind, 'bfl');
    assert.equal(calls[0].apiKey, 'bfl-key');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// 没配 Gemini 的机器不能因为这条兜底彻底不能扩图：仍然交给 FLUX，由它分块。
test('没配 Gemini 时大照片扩图仍交给 FLUX 分块', async () => {
  const { createRuntime } = require('../src/main');
  const calls = [];
  const channels = isolatedChannels();
  await channels.save({ bfl: { apiKey: 'bfl-key' } });

  const server = createRuntime({ channelStore: channels, clientToken: TOKEN, providerFactory: providerStub(calls, 'bfl-remote') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const status = await postJob(server, {
      operation: 'expand',
      scales: { top: 1, right: 1, bottom: 1.08, left: 1 },
      canvasBounds: { left: 0, top: 0, right: 3000, bottom: 2500 },
      image: await canvasPng(3000, 2700, 2500)
    });
    assert.equal(status, 202);
    await waitFor(() => calls.length === 1);
    assert.equal(calls[0].kind, 'bfl');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// 没配齐的时候要给一句能照着做的提示，而不是「生成任务未完成」。
test('runtime refuses a job whose channel is missing and says which channel to configure', async () => {
  const { createRuntime } = require('../src/main');
  const channels = isolatedChannels();
  const server = createRuntime({ channelStore: channels, clientToken: TOKEN, providerFactory: providerStub([], 'never') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/v1/jobs',
        method: 'POST',
        headers: { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': TOKEN, 'Content-Type': 'application/json' }
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ code: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ operation: 'generate', prompt: 'x' }));
    });
    assert.equal(status.code, 409);
    assert.match(status.body.message, /Gemini/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
