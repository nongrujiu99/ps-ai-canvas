const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { createServer, isAllowedOrigin } = require('../src/server');
const clientToken = 'a'.repeat(43);

async function fixture() {
  const pixels = Buffer.alloc(512 * 512 * 4, 255);
  const png = await sharp(pixels, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer();
  const gray = Buffer.alloc(512 * 512, 0);
  gray.fill(255, 0, 16);
  const mask = await sharp(gray, { raw: { width: 512, height: 512, channels: 1 } }).png().toBuffer();
  return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }, mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + mask.toString('base64') } };
}

// 服务端现在按操作去问「这个操作配好了没有」，所以测试用一个只有 readiness/describe
// 的假仓库，而不是旧的全局 credentialStore。
function fakeChannels(configured = true) {
  const channel = { kind: 'openai', route: 'gemini', baseUrl: 'https://ai.example.com/v1', model: 'gemini-3.1-flash-image', apiKey: 'secret-test-key' };
  return {
    readiness: async (operation) => {
      if (configured) return { ok: true, route: 'gemini', channel };
      const route = operation === 'expand' ? 'bfl' : 'gemini';
      return {
        ok: false,
        route,
        reason: route === 'bfl'
          ? '扩图走 FLUX 渠道，请先在设置页填写 BFL 的 API Key。'
          : '这个操作走 Gemini 渠道，请先在设置页填写服务地址。'
      };
    },
    describe: async () => ({
      version: 2,
      locked: false,
      lockedNote: '',
      routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', generate: 'gemini' },
      routeLabels: { gemini: 'Gemini', bfl: 'FLUX' },
      gemini: { baseUrl: 'https://ai.example.com/v1', protocol: 'openai', model: 'gemini-3.1-flash-image', name: '', sizeMode: 'tier', maxPixels: 0, hasKey: configured },
      bfl: { baseUrl: 'https://api.bfl.ai', model: '', name: '', hasKey: configured }
    }),
    resolve: async () => channel,
    resolveDraft: async () => ({ kind: 'openai', baseUrl: 'https://ai.example.com/v1', model: 'm', apiKey: 'sk', sizeMode: 'tier' }),
    save: async () => ({})
  };
}

async function withServer(run, configured = true, options = {}) {
  const submitted = [];
  const jobManager = { start: async (job) => { submitted.push(job); return { jobId: '11111111-1111-4111-8111-111111111111', status: 'pending' }; }, get: () => ({ jobId: '11111111-1111-4111-8111-111111111111', status: 'succeeded', resultCount: 1, errorCode: null }), getResult: () => Buffer.from('result-png'), cancelWait: () => ({ jobId: '11111111-1111-4111-8111-111111111111', status: 'cancelled' }), ...options.jobManager };
  const server = createServer({ jobManager, channelStore: fakeChannels(configured), allowedOrigins: ['plugin://studio', 'null'], clientToken, ...options.server });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await run({ base: `http://127.0.0.1:${server.address().port}`, submitted }); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

const headers = { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': clientToken, 'Content-Type': 'application/json', Origin: 'plugin://studio' };

test('non-billable inspection classifies a normal selection without submitting a job', async () => {
  await withServer(async ({ base, submitted }) => {
    const body = await fixture();
    const response = await fetch(base + '/v1/inspect', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).selectionKind, 'inside');
    assert.equal(submitted.length, 0);
  });
});

test('a valid edit job is accepted once and can be polled', async () => {
  const body = await fixture();
  await withServer(async ({ base, submitted }) => {
    const response = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ operation: 'editWhole', prompt: '改成黄昏', image: body.image }) });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).jobId, '11111111-1111-4111-8111-111111111111');
    assert.equal(submitted.length, 1);
    const status = await fetch(base + '/v1/jobs/11111111-1111-4111-8111-111111111111', { headers: { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': clientToken, Origin: 'plugin://studio' } });
    assert.equal((await status.json()).resultCount, 1);
  });
});

test('foreign browser origin and missing plugin header cannot create a billable job', async () => {
  await withServer(async ({ base, submitted }) => {
    const body = JSON.stringify({ operation: 'editWhole', prompt: '花瓶' });
    const foreign = await fetch(base + '/v1/jobs', { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' }, body });
    const missing = await fetch(base + '/v1/jobs', { method: 'POST', headers: { Origin: 'plugin://studio', 'Content-Type': 'application/json' }, body });
    assert.equal(foreign.status, 403);
    assert.equal(missing.status, 403);
    assert.equal(submitted.length, 0);
  });
});

test('an opaque browser origin cannot use the fixed client label without the private connection code', async () => {
  await withServer(async ({ base, submitted }) => {
    const body = JSON.stringify({ operation: 'editWhole', prompt: '花瓶' });
    const preflight = await fetch(base + '/v1/jobs', { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Headers': 'X-STUDIO-Client, X-STUDIO-Token, Content-Type' } });
    assert.equal(preflight.status, 204);
    const billable = await fetch(base + '/v1/jobs', { method: 'POST', headers: { ...headers, Origin: 'null', 'X-STUDIO-Token': '' }, body });
    const overwrite = await fetch(base + '/v1/settings/key', { method: 'PUT', headers: { ...headers, Origin: 'null', 'X-STUDIO-Token': '' }, body: JSON.stringify({ apiKey: 'attacker', workspaceId: 'attacker' }) });
    assert.equal(billable.status, 403);
    assert.equal(overwrite.status, 403);
    // 凭据写入通道已经关掉：即使带着合法连接码，这个路径也不存在了。
    const gone = await fetch(base + '/v1/settings/key', { method: 'PUT', headers, body: JSON.stringify({ apiKey: 'attacker' }) });
    assert.equal(gone.status, 404);
    assert.equal(submitted.length, 0);
  });
});

test('malformed JSON, wrong content type, and missing key fail before submission', async () => {
  await withServer(async ({ base, submitted }) => {
    const malformed = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: '{' });
    const wrongType = await fetch(base + '/v1/jobs', { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(malformed.status, 400);
    assert.equal(wrongType.status, 415);
    assert.equal(submitted.length, 0);
  });
  await withServer(async ({ base, submitted }) => {
    const body = await fixture();
    const missingKey = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ operation: 'editWhole', prompt: '花瓶', image: body.image }) });
    assert.equal(missingKey.status, 409);
    assert.equal(submitted.length, 0);
  }, false);
});

test('whole repaint with an irregular transparent hole is rejected before billing', async () => {
  await withServer(async ({ base, submitted }) => {
    const pixels = Buffer.alloc(512 * 512 * 4, 255);
    pixels[(256 * 512 + 256) * 4 + 3] = 0;
    const png = await sharp(pixels, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer();
    const image = { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') };
    const response = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ operation: 'editWhole', prompt: '黄昏', image }) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'IRREGULAR_TRANSPARENCY');
    assert.equal(submitted.length, 0);
  });
});

test('errors and the channel view never expose a stored API key', async () => {
  await withServer(async ({ base }) => {
    const view = await fetch(base + '/v1/channel', { headers: { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': clientToken, Origin: 'plugin://studio' } });
    const body = await view.json();
    assert.equal(body.version, 2);
    assert.equal(body.gemini.hasKey, true);
    assert.equal(typeof body.routes.expand, 'string');
    assert.equal(JSON.stringify(body).includes('secret-test-key'), false, '渠道视图不该回显 Key');
    const failed = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ operation: 'editWhole', prompt: '' }) });
    assert.equal((await failed.text()).includes('secret-test-key'), false);
  });
});

test('oversized JSON is rejected before a paid submission', async () => {
  await withServer(async ({ base, submitted }) => {
    const response = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ operation: 'editWhole', prompt: 'a'.repeat(1024) }) });
    assert.equal(response.status, 413);
    assert.equal(submitted.length, 0);
  }, true, { server: { maxBodyBytes: 256 } });
});

test('result PNG and raw RGBA endpoints return local bytes and dimensions', async () => {
  const png = await sharp({ create: { width: 2, height: 3, channels: 4, background: '#123456' } }).png().toBuffer();
  await withServer(async ({ base }) => {
    const url = base + '/v1/results/11111111-1111-4111-8111-111111111111/0';
    const pngResponse = await fetch(url, { headers: { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': clientToken, Origin: 'plugin://studio' } });
    assert.equal(pngResponse.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await pngResponse.arrayBuffer()), png);
    const rawResponse = await fetch(url + '/raw', { headers: { 'X-STUDIO-Client': 'studio-plugin', 'X-STUDIO-Token': clientToken, Origin: 'plugin://studio' } });
    assert.equal(rawResponse.headers.get('x-image-width'), '2');
    assert.equal(rawResponse.headers.get('x-image-height'), '3');
    assert.match(rawResponse.headers.get('access-control-expose-headers') || '', /X-Image-Width/);
    assert.equal((await rawResponse.arrayBuffer()).byteLength, 24);
  }, true, { jobManager: { getResult: () => png } });
});

test('POST /v1/jobs/:id/recover 只重下结果，不新建任务', async () => {
  let recovered = 0;
  const jobManager = {
    recover: (id) => { recovered += 1; return { jobId: id, status: 'succeeded', resultCount: 1 }; },
  };
  await withServer(async ({ base, submitted }) => {
    const response = await fetch(base + '/v1/jobs/11111111-1111-4111-8111-111111111111/recover', { method: 'POST', headers });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'succeeded');
    assert.equal(recovered, 1);
    assert.equal(submitted.length, 0, '重下不该提交新的生成任务');
  }, true, { jobManager });
});

test('the channel test endpoint probes without saving anything', async () => {
  const saved = [];
  const seen = [];
  const channelStore = {
    resolveDraft: async (input) => ({ baseUrl: input.baseUrl, model: input.model, apiKey: 'sk', sizeMode: 'tier' }),
    save: async (input) => { saved.push(input); return {}; }
  };
  const channelTester = async (draft) => { seen.push(draft); return { ok: true, model: draft.model, modelFound: true, modelCount: 2, similar: [], latencyMs: 12 }; };
  await withServer(async ({ base }) => {
    const response = await fetch(base + '/v1/channel/test', {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'openai', baseUrl: 'https://ai.example.com/v1', apiKey: 'sk', model: 'gemini-3.1-flash-image', sizeMode: 'tier' })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.modelFound, true);
    assert.equal(seen.length, 1, '应该真的去敲了一次渠道');
    assert.equal(saved.length, 0, '测试不应该保存渠道设置');
  }, true, { server: { channelStore, channelTester } });
});

test('a rejected key surfaces as a panel-readable error with its code', async () => {
  const channelStore = { resolveDraft: async () => ({ baseUrl: 'https://ai.example.com/v1', model: 'm', apiKey: 'sk', sizeMode: 'tier' }) };
  const channelTester = async () => { const error = new Error('Key 被拒绝（HTTP 401）：这个 Key 不对。'); error.code = 'CHANNEL_TEST_FAILED'; throw error; };
  await withServer(async ({ base }) => {
    const response = await fetch(base + '/v1/channel/test', { method: 'POST', headers, body: JSON.stringify({ kind: 'openai' }) });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.code, 'CHANNEL_TEST_FAILED');
    assert.match(body.message, /401/);
  }, true, { server: { channelStore, channelTester } });
});

// 11 月 13 日用户报的「识别不对」：2048×2844 的画布，活动层停在底部那条
// 285 高的透明带上。这个范围能过 saneBounds，于是被当成原照片——而它其实只是
// 画面的一角。真实画布上只有下方 284px 是新增区，正确倍率是 1.111。
test('a layer bounds sitting on the transparency still yields scales from the real photo area', async () => {
  await withServer(async ({ base, submitted }) => {
    // 512×512 画布：上方 384 行是照片，下方 128 行透明（1.333 = 384+128/384）。
    const png = await sharp({ create: { width: 512, height: 384, channels: 4, background: { r: 128, g: 128, b: 128, alpha: 1 } } })
      .extend({ bottom: 128, background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toBuffer();
    // 活动层是画面下半部的一块：高 262，只盖住照片的下 134 行（35%）。
    // 拿它算会得到「上 1.95 / 下 1.0」——一个边界完全合法、但方向完全相反的结果，
    // 比算不出来更危险：它不用经过上限过滤，会直接被采用。
    const body = {
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
      context: { layerBounds: { left: 0, top: 250, right: 512, bottom: 512 } }
    };
    const response = await fetch(base + '/v1/inspect', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    const inspection = await response.json();
    assert.equal(inspection.selectionKind, 'none');
    assert.ok(inspection.expandScales, '拿错范围时应该退回透明区反推，而不是放弃推导');
    assert.equal(Number(inspection.expandScales.bottom.toFixed(3)), 1.333);
    assert.equal(inspection.expandScales.top, 1, '方向必须是「往下扩」，不能算成往上');
    assert.equal(inspection.expandScales.left, 1);
    assert.equal(inspection.expandScales.right, 1);
    assert.deepEqual(inspection.expandBounds, { left: 0, top: 0, right: 512, bottom: 384 }, '用于生成的照片范围也必须一起返回');
    assert.equal(submitted.length, 0, '推导是只读的，不该产生任务');
  });
});

// 反向保证：范围确实盖住了照片时，仍然优先用 Photoshop 报的那个（它不受
// 半透明描边影响，比逐像素反推准）。别把「筛掉错范围」做成「永远不用它」。
test('a layer bounds that covers the photo is still preferred over the alpha bounds', async () => {
  await withServer(async ({ base }) => {
    // 照片边缘留 8px 半透明的「柔和投影」：alpha 反推会把不透明区算小，
    // 于是下方扩张被算成 1.4 左右；而图层范围知道真实照片到 384 为止。
    const png = await sharp({ create: { width: 512, height: 376, channels: 4, background: { r: 128, g: 128, b: 128, alpha: 1 } } })
      .extend({ bottom: 136, background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toBuffer();
    const body = {
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
      context: { layerBounds: { left: 0, top: 0, right: 512, bottom: 384 } }
    };
    const response = await fetch(base + '/v1/inspect', { method: 'POST', headers, body: JSON.stringify(body) });
    const inspection = await response.json();
    assert.ok(inspection.expandScales);
    // 384 高的原图 + 128 的透明区 → 1.333；若用了 alpha 反推的 376 会得到 1.34+
    assert.equal(Number(inspection.expandScales.bottom.toFixed(3)), 1.333);
    assert.deepEqual(inspection.expandBounds, { left: 0, top: 0, right: 512, bottom: 384 }, '返回的范围要与倍率来自同一个候选');
  });
});

// 旧面板只修好了倍率显示，提交时仍把活动图层的透明带当 canvasBounds。
// 服务端是计费前的最后一道边界：即使客户端没更新，也不能拿错误范围去做遮罩和提示词。
test('a job with a transparent-strip canvasBounds is corrected before it reaches the provider', async () => {
  await withServer(async ({ base, submitted }) => {
    const png = await sharp({ create: { width: 512, height: 384, channels: 4, background: { r: 128, g: 128, b: 128, alpha: 1 } } })
      .extend({ bottom: 128, background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toBuffer();
    const image = { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') };
    const response = await fetch(base + '/v1/jobs', {
      method: 'POST', headers,
      body: JSON.stringify({
        operation: 'expand', prompt: '', n: 1, image,
        scales: { top: 1, right: 1, bottom: 1.3333333333, left: 1 },
        canvasBounds: { left: 0, top: 383, right: 512, bottom: 512 }
      })
    });
    assert.equal(response.status, 202);
    assert.deepEqual(submitted[0].canvasBounds, { left: 0, top: 0, right: 512, bottom: 384 });
  });
});

// ── 原图对照 ──────────────────────────────────────────────────────
// 面板要能点开结果做「原图 ↔ 生成后」滑块对比。这一步在服务端成立的前提是
// 提交时把抓到的底稿压一张小的留下来——面板那头 CEP 是 data URL、UXP 是裸 RGBA，
// 等结果回来再各自想办法，必然两端分叉。
test('提交任务时留下原图缩小版，GET /origin 直接回 PNG', async () => {
  const received = [];
  await withServer(async ({ base }) => {
    const body = await fixture();
    const response = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ operation: 'editWhole', prompt: '黄昏', image: body.image }) });
    assert.equal(response.status, 202);
    assert.equal(received.length, 1);
    assert.ok(Buffer.isBuffer(received[0].origin), '提交时必须把原图预览一并交给任务');
    const meta = await sharp(received[0].origin).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, 512);
    assert.equal(meta.height, 512);
    assert.equal(meta.hasAlpha, true, '压掉 alpha，扩图的新增区会变成一块黑');

    const origin = await fetch(base + '/v1/jobs/11111111-1111-4111-8111-111111111111/origin', { headers });
    assert.equal(origin.status, 200);
    assert.equal(origin.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await origin.arrayBuffer()), received[0].origin);
  }, true, {
    jobManager: {
      start: async (job, extra) => { received.push(extra); return { jobId: '11111111-1111-4111-8111-111111111111', status: 'pending' }; },
      getOrigin: (id) => { assert.equal(id, '11111111-1111-4111-8111-111111111111'); return received[0].origin; },
    },
  });
});

// 纯生成（无底图）随文生图一起下线，面板不会再出现「单图预览」。
// 原图预览的能力仍在（每个任务都有 origin），这里只确认「没有底图的任务根本进不来」。
test('无底图任务在契约层被拒，不会产生计费请求', async () => {
  const received = [];
  await withServer(async ({ base }) => {
    const response = await fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ operation: 'generate', prompt: '白色花瓶' }) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'INVALID_OPERATION');
    assert.equal(received.length, 0);
  }, true, {
    jobManager: {
      start: async (job, extra) => { received.push(extra); return { jobId: '11111111-1111-4111-8111-111111111111', status: 'pending' }; },
    },
  });
});

// ── Origin 白名单 ────────────────────────────────────────────────
// 本地服务只认三种来源：opaque 的 'null'、file:// 面板、plugin:// 扩展。
// 关键是不能让「看起来像白名单」的畸形 Origin 混进来。
test('Origin 白名单：null 精确匹配，畸形 null.* 被拒绝', () => {
  const allowed = ['null', 'plugin://studio', 'file://', 'plugin://'];
  assert.equal(isAllowedOrigin('null', allowed), true);
  assert.equal(isAllowedOrigin('null.evil.example', allowed), false);
  assert.equal(isAllowedOrigin('nullify', allowed), false);
});

test('Origin 白名单：scheme 前缀放行（含裸前缀），精确条目不做前缀放宽', () => {
  const allowed = ['plugin://studio', 'file://', 'plugin://'];
  // README 契约：扩展 ID 会变，plugin:// 前缀必须放行。
  assert.equal(isAllowedOrigin('plugin://some.other.extension', allowed), true);
  assert.equal(isAllowedOrigin('file:///C:/panel/index.html', allowed), true);
  // 裸 scheme 是面板真实 Origin：CEP 发 `file://`、UXP 发 `plugin://`，必须放行。
  // 2026-11-17 曾误判为非法，导致面板全部 403「不允许的请求来源」，是真实回归。
  assert.equal(isAllowedOrigin('file://', allowed), true);
  assert.equal(isAllowedOrigin('plugin://', allowed), true);
  assert.equal(isAllowedOrigin('plugin://studio.attacker.com', allowed), true, 'plugin:// 前缀条目仍放行');
  assert.equal(isAllowedOrigin('https://evil.example', allowed), false);
});

test('真实面板 Origin（裸 file:// / plugin://）在 HTTP 层能连通服务', async () => {
  // 用生产默认白名单，而非 withServer 测试专用的 ['plugin://studio','null']。
  await withServer(async ({ base }) => {
    for (const origin of ['file://', 'plugin://']) {
      const response = await fetch(base + '/v1/channel', {
        headers: { ...headers, Origin: origin },
      });
      assert.equal(response.status, 200, '面板 Origin ' + origin + ' 不应被 403 拒绝');
    }
  }, true, { server: { allowedOrigins: ['null', 'file://', 'plugin://'] } });
});

test('Origin 白名单：非浏览器客户端没有 Origin 时按 token 校验放行匹配', () => {
  assert.equal(isAllowedOrigin(undefined, ['null']), true);
  assert.equal(isAllowedOrigin('', ['null']), true);
});

test('畸形 null.* Origin 在 HTTP 层被拒绝，无法提交计费任务', async () => {
  await withServer(async ({ base, submitted }) => {
    const body = JSON.stringify({ operation: 'editWhole', prompt: '花瓶' });
    const response = await fetch(base + '/v1/jobs', {
      method: 'POST',
      headers: { ...headers, Origin: 'null.evil.example' },
      body,
    });
    assert.equal(response.status, 403);
    assert.equal(submitted.length, 0);
  });
});

// 放大是「整画布 + 更高档位」，与扩图/编辑的几何门槛无关：没有选区也能过，
// 不规则透明区也不该拦（它只是要这张图，不打算贴回去）。
// 这条同时证明 server.js 一行都不用改——门槛全是按 operation 命中的。
test('upscale skips the selection and expansion gates but still keeps an origin preview', async () => {
  const pixels = Buffer.alloc(512 * 512 * 4, 255);
  // 规则画面里戳一个透明洞：editWhole 会 IRREGULAR_TRANSPARENCY，upscale 必须放行。
  pixels[(256 * 512 + 256) * 4 + 3] = 0;
  const image = { kind: 'encoded', dataUrl: 'data:image/png;base64,' + (await sharp(pixels, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer()).toString('base64') };
  let seen = null;
  const jobManager = {
    start: async (job, extra) => { seen = { job, extra }; return { jobId: '11111111-1111-4111-8111-111111111111', status: 'pending' }; },
    get: () => ({ jobId: '11111111-1111-4111-8111-111111111111', status: 'succeeded', resultCount: 1, errorCode: null }),
    getResult: () => Buffer.from('result-png'),
    cancelWait: () => ({})
  };
  await withServer(async ({ base }) => {
    const response = await fetch(base + '/v1/jobs', {
      method: 'POST', headers,
      body: JSON.stringify({ operation: 'upscale', image, tier: '4K', prompt: '' })
    });
    assert.equal(response.status, 202);
    assert.equal(seen.job.operation, 'upscale');
    assert.equal(seen.job.tier, '4K');
    assert.equal(seen.job.mask, undefined);
    // 契约层不带默认句（v1.24.3）：模板由 provider 按增强强度拼，这里为空才是对的。
    assert.equal(seen.job.prompt, '');
    assert.equal(seen.job.upscaleMode, undefined, '旧面板不传，行为按 caps 兜底');
    // 面板要靠这张缩小版画对比滑块；没有它，结果卡就只剩一张图。
    assert.ok(Buffer.isBuffer(seen.extra.origin) && seen.extra.origin.length > 0, '必须留下原图预览');
  }, true, { jobManager });
});

test('源码更新检测：磁盘 .js 文件新于服务启动时，/health 与 /v1/channel 标记 stale=true', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-stale-'));
  const file = path.join(dir, 'sample.js');
  fs.writeFileSync(file, 'module.exports = 1;\n');
  const earlier = new Date(Date.now() - 10_000);
  fs.utimesSync(file, earlier, earlier);

  try {
    await withServer(async ({ base }) => {
      const h1 = await (await fetch(base + '/health')).json();
      const c1 = await (await fetch(base + '/v1/channel', { headers })).json();
      assert.equal(h1.stale, false);
      assert.equal(c1.serviceStale, false);

      // 模拟修改后端源码文件
      const newer = new Date(Date.now() + 5_000);
      fs.utimesSync(file, newer, newer);

      const h2 = await (await fetch(base + '/health')).json();
      const c2 = await (await fetch(base + '/v1/channel', { headers })).json();
      assert.equal(h2.stale, true);
      assert.equal(c2.serviceStale, true);
    }, true, { server: { sourceDir: dir } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('透明底抠图主体在「换景（scene）」和精修模式下允许直接提交，普通 editWhole 仍拦截', async () => {
  await withServer(async ({ base }) => {
    // 中间挖一个不规则透明洞，保证 regularTransparency === false
    const buf = Buffer.alloc(512 * 512 * 4, 0);
    for (let y = 100; y < 400; y++) {
      for (let x = 100; x < 400; x++) {
        const dx = x - 250, dy = y - 250;
        if (dx * dx + dy * dy < 60 * 60) continue;
        const i = (y * 512 + x) * 4;
        buf[i] = 240; buf[i + 1] = 200; buf[i + 2] = 120; buf[i + 3] = 255;
      }
    }
    const cutout = await sharp(buf, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer();
    const image = { kind: 'encoded', dataUrl: 'data:image/png;base64,' + cutout.toString('base64') };

    const plain = await fetch(base + '/v1/jobs', {
      method: 'POST', headers,
      body: JSON.stringify({ operation: 'editWhole', prompt: '调整氛围', n: 1, image })
    });
    assert.equal(plain.status, 400);
    const plainBody = await plain.json();
    assert.equal(plainBody.code || plainBody.error, 'IRREGULAR_TRANSPARENCY');

    const scene = await fetch(base + '/v1/jobs', {
      method: 'POST', headers,
      body: JSON.stringify({ operation: 'editWhole', presetTool: 'scene', prompt: '简约浅色桌面', n: 1, image })
    });
    assert.equal(scene.status, 202);

    const variation = await fetch(base + '/v1/jobs', {
      method: 'POST', headers,
      body: JSON.stringify({ operation: 'editWhole', presetTool: 'variation', variationStrength: 'balanced', variationKeep: 'subject', prompt: '', n: 1, image })
    });
    assert.equal(variation.status, 202);
  });
});
