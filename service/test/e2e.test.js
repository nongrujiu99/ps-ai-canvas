const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createRuntime } = require('../src/main');
const { createChannelStore } = require('../src/channel-store');

// 隔离渠道配置：channel-store 默认读用户真实的 channel.json，
// 本机换过渠道后，这里会意外走到另一条 provider 分支。
// 新结构里「地址和模型」在 json 里、「Key」在凭据槽里，两边都要给。
function isolatedChannels() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-'));
  fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({
    version: 2,
    generate: 'gemini',
    gemini: { baseUrl: 'https://ai.example.com/v1', model: 'gemini-3.1-flash-image', sizeMode: 'tier' }
  }), 'utf8');
  return createChannelStore({
    dir,
    gemini: { read: async () => ({ apiKey: 'test-only' }), save: async () => {}, clear: async () => {} },
    bfl: { read: async () => null, save: async () => {}, clear: async () => {} },
    env: {}
  });
}

test('one mocked paid job moves through loopback service to PNG and raw result without a cloud request', async () => {
  const png = await sharp({ create: { width: 3, height: 2, channels: 4, background: '#abcdef' } }).png().toBuffer();
  // 底图必须过 inspectImage 的 512 下限；结果图仍是上面那张 3×2，用来验 raw 尺寸。
  const jobPng = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#778899' } }).png().toBuffer();
  let submits = 0;
  const server = createRuntime({
    clientToken: 'a'.repeat(43),
    channelStore: isolatedChannels(),
    providerFactory: () => ({ submit: async () => { submits++; return { taskId: 'mock-task' }; }, poll: async () => ({ status: 'SUCCEEDED', resultUrls: ['https://mock.oss-cn-beijing.aliyuncs.com/test.png'] }), download: async () => png }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': 'a'.repeat(43), 'Content-Type': 'application/json' };
    const start = await fetch(base + '/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operation: 'editWhole',
        prompt: '改成黄昏',
        image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + jobPng.toString('base64') }
      })
    });
    assert.equal(start.status, 202);
    const { jobId } = await start.json();
    let job;
    for (let i = 0; i < 20; i++) {
      job = await (await fetch(base + '/v1/jobs/' + jobId, { headers })).json();
      if (job.status === 'succeeded') break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(job.status, 'succeeded');
    assert.equal(submits, 1);
    const image = await fetch(base + '/v1/results/' + jobId + '/0', { headers });
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    const raw = await fetch(base + '/v1/results/' + jobId + '/0/raw', { headers });
    assert.equal(raw.headers.get('x-image-width'), '3');
    assert.equal((await raw.arrayBuffer()).byteLength, 3 * 2 * 4);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

// ── Wave 2：拆层一次交回多张（T12）────────────────────────────────────────
// provider 的 poll 会回 N 个地址，但「N 张图能不能一路走到面板」取决于任务层：
// collectResults 必须全部下载、/v1/results/:id/:index 必须按序号取到对应那张。
// 这条链路以前只跑过单图（n 恒为 1），多结果等于全新路径。
test('拆层任务的 N 张结果都能按序号取到，且各自是不同的一层', async () => {
  const jobPng = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#778899' } }).png().toBuffer();
  // 三张尺寸相同、颜色不同的图：第 i 张的红色通道 = 40 + i*40，用来确认序号没串。
  const shots = [];
  for (let i = 0; i < 3; i++) {
    shots.push(await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 40 + i * 40, g: 90, b: 120, alpha: 1 } } }).png().toBuffer());
  }
  const server = createRuntime({
    clientToken: 'b'.repeat(43),
    channelStore: isolatedChannels(),
    providerFactory: () => ({
      submit: async () => ({ taskId: 'mock-layers' }),
      poll: async () => ({ status: 'SUCCEEDED', resultUrls: ['m1', 'm2', 'm3'] }),
      download: async (url) => shots[Number(String(url).slice(1)) - 1]
    })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': 'b'.repeat(43), 'Content-Type': 'application/json' };
    const start = await fetch(base + '/v1/jobs', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operation: 'decompose',
        layers: 3,
        image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + jobPng.toString('base64') }
      })
    });
    assert.equal(start.status, 202);
    const { jobId } = await start.json();
    let job;
    for (let i = 0; i < 40; i++) {
      job = await (await fetch(base + '/v1/jobs/' + jobId, { headers })).json();
      if (job.status === 'succeeded') break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(job.status, 'succeeded');
    assert.equal(job.resultCount, 3, '三层就该有三个结果');

    const reds = [];
    for (let index = 0; index < 3; index++) {
      const response = await fetch(base + '/v1/results/' + jobId + '/' + index, { headers });
      assert.equal(response.status, 200, '第 ' + index + ' 张必须能取到');
      const px = await sharp(Buffer.from(await response.arrayBuffer())).raw().toBuffer();
      reds.push(px[0]);
    }
    assert.deepEqual(reds, [40, 80, 120], '序号必须和提交顺序一致，不能串层');
  } finally {
    server.close();
  }
});
