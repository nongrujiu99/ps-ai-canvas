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
