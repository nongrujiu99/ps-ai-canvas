const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const {
  createVertexProvider,
  isVertexChannel,
  isVertexBaseUrl,
  isVertexApiKey,
  isVertexExpress,
  vertexGenerateUrl,
  vertexRoot,
  planPaddedCanvas,
  PROBE_MODEL,
  IMAGE_MODELS,
  GEMINI_NATIVE_MODELS,
  VERTEX_MODELS
} = require('../src/providers/vertex');
const { createChannelProbe } = require('../src/channel-probe');

const BASE = 'https://aiplatform.googleapis.com/v1';
const KEY = 'AQ.test-key-not-real';

// ── 地址拼接 ────────────────────────────────────────────────────────────────
// 四种写法用户都可能粘进来，必须收敛到同一条调用地址。
test('vertex endpoint is built from every base form the user might paste', () => {
  const want = 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-flash-image:generateContent';
  assert.equal(vertexGenerateUrl(BASE, 'gemini-3.1-flash-image'), want);
  // 少了 /v1
  assert.equal(vertexGenerateUrl('https://aiplatform.googleapis.com', 'gemini-3.1-flash-image'), want);
  // 末尾多一个斜杠
  assert.equal(vertexGenerateUrl('https://aiplatform.googleapis.com/v1/', 'gemini-3.1-flash-image'), want);
  // 带项目与区域的完整路径：不补 /v1，直接往后拼
  assert.equal(
    vertexGenerateUrl('https://aiplatform.googleapis.com/v1/projects/p1/locations/us-central1', 'gemini-3.1-flash-image'),
    'https://aiplatform.googleapis.com/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-3.1-flash-image:generateContent'
  );
  // 用户把整条 endpoint 粘进来时，先剥掉模型段再拼，避免出现两段 publishers
  assert.equal(vertexGenerateUrl(want, 'gemini-3.1-flash-image'), want);
  assert.equal(vertexRoot(want), BASE);
});

test('vertex channel detection does not swallow ordinary relays', () => {
  assert.equal(isVertexBaseUrl(BASE), true);
  assert.equal(isVertexBaseUrl('https://ai.comfly.org/v1'), false);
  assert.equal(isVertexApiKey(KEY), true);
  assert.equal(isVertexApiKey('sk-abc'), false);

  assert.equal(isVertexChannel({ baseUrl: BASE, apiKey: KEY }), true);
  // 没有 /projects/ 的全局基址也算 Express，即便 Key 不是 AQ. 开头
  assert.equal(isVertexExpress({ baseUrl: BASE, apiKey: 'AIza-normal' }), true);
  // 带项目与区域：仍是 Vertex（同一条协议），但不属于 Express 的「全局基址」形态
  assert.equal(isVertexChannel({ baseUrl: BASE + '/projects/p1/locations/us-central1', apiKey: 'AIza-normal' }), true);
  assert.equal(isVertexExpress({ baseUrl: BASE + '/projects/p1/locations/us-central1', apiKey: 'AIza-normal' }), false);
  // 普通中转站不能落到 Vertex 适配器上
  assert.equal(isVertexChannel({ baseUrl: 'https://ai.comfly.org/v1', apiKey: 'sk-abc' }), false);
});

// 地址是 Vertex、Key 是别家的：必须在发请求前拦下。
// 否则用户只会看到 Google 那句英文「API keys are not supported by this API」，
// 看不出到底是 Key 错了还是地址错了。
test('vertex names a foreign key before spending a request', async () => {
  assert.throws(
    () => createVertexProvider({ baseUrl: BASE, apiKey: 'sk-t-mismatch', model: 'gemini-3.1-flash-image' }),
    (error) => error.code === 'VERTEX_KEY_FORMAT'
      && /AQ\./.test(error.message)
      && !error.message.includes('sk-t-mismatch'),   // 报错不能把 Key 带出去
  );
  // 正常形态不能被误拦：Express Key、Gemini Key 都放过，空 Key 由另一条分支报
  assert.doesNotThrow(() => createVertexProvider({ baseUrl: BASE, apiKey: KEY }));
  assert.doesNotThrow(() => createVertexProvider({ baseUrl: BASE, apiKey: 'AIza-normal' }));

  // 连通测试也要提前说清楚，不能把英文 401 转述给用户
  let called = false;
  await assert.rejects(
    createChannelProbe({ fetchImpl: async () => { called = true; return { ok: false, status: 401, text: async () => '' }; } })({ baseUrl: BASE, apiKey: 'sk-t-mismatch', model: '' }),
    (error) => error.code === 'CHANNEL_TEST_FAILED' && /不是 Google 的/.test(error.message),
  );
  assert.equal(called, false, '形态不对就不该发请求');
});

// ── 连通测试：探针，不碰 /models ────────────────────────────────────────────
// Express Mode 的 AQ. Key 调 GET /models 固定 401，用它测连通等于必然误报。
test('connectivity test probes generateContent instead of listing models', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'MAX_TOKENS' }] })
    };
  };
  const probe = createChannelProbe({ fetchImpl });
  const result = await probe({ baseUrl: BASE, apiKey: KEY, model: '', sizeMode: 'tier' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, BASE + '/publishers/google/models/' + PROBE_MODEL + ':generateContent');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['x-goog-api-key'], KEY);
  assert.equal(calls[0].init.headers.Authorization, undefined, '原生接口收到 Bearer 会 401');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.maxOutputTokens, 1, '探针必须限制到 1 个 token');
  assert.equal(body.contents[0].parts[0].text, 'hi');

  assert.equal(result.ok, true);
  assert.equal(result.probe, 'vertex-generate-content');
  assert.equal(result.probeModel, PROBE_MODEL);
  assert.equal(result.modelFound, null, '没有列表就不能假装核过模型名');
  assert.equal(calls.some((call) => /\/models$/.test(call.url)), false, '绝不能回头去敲 /models');
});

test('a rejected vertex key fails with an explanation instead of a fake pass', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, text: async () => '{"error":{"code":401,"message":"API keys are not supported by this API."}}' });
  await assert.rejects(createChannelProbe({ fetchImpl })({ baseUrl: BASE, apiKey: KEY, model: '' }), (error) => {
    assert.equal(error.code, 'CHANNEL_TEST_FAILED');
    assert.match(error.message, /401/);
    assert.match(error.message, /x-goog-api-key/, '要说清 Key 该怎么传');
    return true;
  });
});

test('probing a vertex endpoint without /v1 says where the path should point', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, text: async () => '{"error":{"code":404}}' });
  await assert.rejects(
    createChannelProbe({ fetchImpl })({ baseUrl: 'https://aiplatform.googleapis.com', apiKey: KEY, model: '' }),
    (error) => {
      assert.equal(error.code, 'CHANNEL_TEST_FAILED');
      assert.match(error.message, /404/);
      assert.match(error.message, /aiplatform\.googleapis\.com\/v1/);
      return true;
    }
  );
});

// ── 请求形态与结果解析 ─────────────────────────────────────────────────────
async function canvasWithBottomStrip() {
  const W = 512;
  const H = 704;
  const photoH = 640;
  const pixels = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      pixels[i] = 120;
      pixels[i + 1] = 100;
      pixels[i + 2] = 80;
      pixels[i + 3] = y < photoH ? 255 : 0;
    }
  }
  return { W, H, photoH, png: await sharp(pixels, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer() };
}

function vertexReply(pngBase64) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: pngBase64 } }] } }]
    })
  };
}

test('expand sends a ratio-matched canvas and keeps only the new strips', async () => {
  const { W, H, photoH, png } = await canvasWithBottomStrip();
  const calls = [];
  // 模型回什么颜色不重要：合成阶段只取新增条带，照片区必须是透明的。
  const replyPng = await sharp({ create: { width: 528, height: 704, channels: 3, background: '#8a6a4a' } }).png().toBuffer();
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return vertexReply(replyPng.toString('base64'));
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });

  const submitted = await provider.submit({
    operation: 'expand',
    prompt: '自然延伸桌面',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    canvasBounds: { left: 0, top: 0, right: W, bottom: photoH },
    n: 1
  });

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.responseModalities.join(','), 'IMAGE');
  // 512×704 的比例是 0.727，最近的档位是 3:4；补到 528×704 后比例正好，
  // 出图再缩放回来就不会被拉伸。
  assert.equal(body.generationConfig.imageConfig.aspectRatio, '3:4');
  const sent = Buffer.from(body.contents[0].parts[0].inlineData.data, 'base64');
  const sentMeta = await sharp(sent).metadata();
  assert.equal(sentMeta.width, 528);
  assert.equal(sentMeta.height, 704);
  assert.match(body.contents[0].parts[1].text, /扩图|延伸|衔接/);

  const polled = await provider.poll(submitted.taskId);
  assert.equal(polled.status, 'SUCCEEDED');
  const out = await provider.download(polled.resultUrls[0]);
  const raw = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(raw.info.width, W);
  assert.equal(raw.info.height, H);
  const alphaAt = (x, y) => raw.data[(y * W + x) * 4 + 3];
  assert.equal(alphaAt(100, 100), 0, '照片区必须保持透明');
  assert.equal(alphaAt(100, H - 20), 255, '新增条带必须有像素');
});

// 新增区被画成一整块平滑色块时，必须换「上一版糊成一片」的口吻重画一次。
// 这是 2026-11-27 用户报「材质模糊对不上」的直接对策：接缝颜色对得上，
// 但新增长带里没有任何结构，和原图的绒面完全不是一回事。
test('expand retries once when the new strip comes back with no texture at all', async () => {
  const W = 512;
  const H = 704;
  const photoH = 640;
  // 照片区要有真实的细节，否则「比照片虚」这个判据本身就没有基准。
  let seed = 987654321;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pixels = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const n = y < photoH ? Math.round((rnd() - 0.5) * 80) : 0;
      pixels[i] = 120 + n;
      pixels[i + 1] = 100 + n;
      pixels[i + 2] = 80 + n;
      pixels[i + 3] = y < photoH ? 255 : 0;
    }
  }
  const png = await sharp(pixels, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();

  const flat = await sharp({ create: { width: 528, height: 704, channels: 3, background: '#8a6a4a' } }).png().toBuffer();
  const noisyPixels = Buffer.alloc(528 * 704 * 3);
  for (let i = 0; i < noisyPixels.length; i += 3) {
    const n = Math.round((rnd() - 0.5) * 80);
    noisyPixels[i] = 138 + n;
    noisyPixels[i + 1] = 106 + n;
    noisyPixels[i + 2] = 74 + n;
  }
  const textured = await sharp(noisyPixels, { raw: { width: 528, height: 704, channels: 3 } }).png().toBuffer();

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return vertexReply((calls.length === 1 ? flat : textured).toString('base64'));
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });

  await provider.submit({
    operation: 'expand',
    prompt: '自然延伸绒面毯子',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    canvasBounds: { left: 0, top: 0, right: W, bottom: photoH },
    n: 1
  });

  assert.equal(calls.length, 2, '第一版没有结构时必须重画一次');
  const retry = JSON.parse(calls[1].init.body);
  assert.match(retry.contents[0].parts[1].text, /上一版/, '重画要说清上一版错在哪');
});

test('a candidate without inlineData reports what the model said', async () => {
  const { png } = await canvasWithBottomStrip();
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'I cannot edit that.' }] }, finishReason: 'SAFETY' }]
    })
  });
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY });
  await assert.rejects(provider.submit({
    operation: 'editWhole',
    prompt: '换背景',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  }), (error) => {
    assert.equal(error.code, 'VERTEX_NO_IMAGE');
    assert.match(error.message, /SAFETY/);
    assert.match(error.message, /cannot edit/);
    return true;
  });
});

// 实测过：同一条通道、同一份配置，探针 200，紧接着出图 ECONNRESET，手动再点一次又 200。
// 这类抖动与 Key、地址、模型名都无关，重试就该过；直接报「连不上、要代理」会把人带偏。
test('a dropped connection is retried instead of being blamed on the config', async () => {
  const replyPng = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer();
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new TypeError('fetch failed');
      error.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      throw error;
    }
    return vertexReply(replyPng.toString('base64'));
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
  const started = Date.now();

  const { png } = await canvasWithBottomStrip();
  const job = await provider.submit({ operation: 'editWhole', prompt: '换背景', image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') } });
  assert.equal(attempts, 2, '第一次 reset 之后必须自己再发一次');
  assert.ok(Date.now() - started >= 600, '重试要有退避，不能立刻打回去');
  const state = await provider.poll(job.taskId);
  assert.equal(state.status, 'SUCCEEDED');
  const bytes = await provider.download(state.resultUrls[0]);
  assert.ok(bytes.length > 0, '重试成功后结果要能取到');
});

test('a connection that keeps dropping still ends with an actionable message', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    const error = new TypeError('fetch failed');
    error.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    throw error;
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
  const { png } = await canvasWithBottomStrip();
  await assert.rejects(provider.submit({ operation: 'editWhole', prompt: 'x', image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') } }), (error) => {
    assert.equal(error.code, 'VERTEX_UNREACHABLE');
    assert.match(error.message, /ECONNRESET/);
    return true;
  });
  assert.equal(attempts, 3, '一共试三次就该停，不能无限重试');
});

test('a missing model names the model and the likely address problem', async () => {
  const { png } = await canvasWithBottomStrip();
  const fetchImpl = async () => ({
    ok: false,
    status: 404,
    text: async () => JSON.stringify({ error: { code: 404, message: 'Publisher model `gemini-nano-banana-2.1` was not found' } })
  });
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-nano-banana-2.1' });
  await assert.rejects(provider.submit({
    operation: 'editWhole',
    prompt: 'x',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  }), (error) => {
    assert.equal(error.code, 'VERTEX_MODEL_MISSING');
    assert.match(error.message, /gemini-nano-banana-2\.1/);
    return true;
  });
});

// 选区编辑不能整张送：模型会顺手重画整幅，选区边缘就对不上了。
// 这里验的是「只送选区那块」，以及「选区外的像素原样回来」。
test('selection edit only sends the selected area and leaves the rest untouched', async () => {
  const W = 512;
  const H = 704;
  const pixels = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      pixels[i] = 30; pixels[i + 1] = 40; pixels[i + 2] = 50; pixels[i + 3] = 255;
    }
  }
  const png = await sharp(pixels, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
  // 选区 = 白块 (100,100)-(300,300)
  const mask = await sharp({ create: { width: W, height: H, channels: 3, background: '#000000' } })
    .composite([{ input: await sharp({ create: { width: 200, height: 200, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 100, top: 100 }])
    .png().toBuffer();

  const calls = [];
  const replyPng = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(replyPng.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY });

  const submitted = await provider.submit({
    operation: 'editMasked',
    prompt: '把这块换成红色',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + mask.toString('base64') },
    n: 1
  });

  const body = JSON.parse(calls[0].init.body);
  const sentMeta = await sharp(Buffer.from(body.contents[0].parts[0].inlineData.data, 'base64')).metadata();
  // 200×200 的选区 + 30% 上下文 = 320×320，远小于整张画布。
  assert.equal(sentMeta.width, 320);
  assert.equal(sentMeta.height, 320);

  const out = await provider.download((await provider.poll(submitted.taskId)).resultUrls[0]);
  const raw = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(raw.info.width, W);
  assert.equal(raw.info.height, H);
  // 选区外（比如左上角）必须还是原像素：模型碰不到那里。
  assert.deepEqual([...raw.data.subarray(0, 3)], [30, 40, 50]);
  // 选区内应当是模型画的那块。
  const inside = ((150 * W) + 150) * 4;
  assert.equal(raw.data[inside], 255);
});

test('the provider refuses a non-vertex address instead of silently mis-calling', () => {
  assert.throws(() => createVertexProvider({ baseUrl: 'https://ai.comfly.org/v1', apiKey: KEY }), (error) => {
    assert.equal(error.code, 'INVALID_ENDPOINT');
    return true;
  });
});

// 内置清单是 Express Mode 唯一的模型来源：它必须只含实测存在的模型 ID。
// Nano Banana 是昵称不是 ID——gemini-nano-banana-2.1 在 Vertex 上一律 404 NOT_FOUND，
// 把它列进来等于给人一个必然失败的选项。
test('built-in image models only list ids that exist, and differ per endpoint', () => {
  // 2026-12-11 实测：gemini-nano-banana-3 就是正式模型 ID（generativelanguage 上返回 200）。
  // 旧认知「nano banana 只是产品昵称」对 2.x 成立，对 3 不成立——那条断言已随实测更新。
  assert.ok(GEMINI_NATIVE_MODELS.includes('gemini-nano-banana-3'));
  assert.equal(GEMINI_NATIVE_MODELS[0], 'gemini-nano-banana-3', 'native 端点默认用 NB3');
  // Vertex 清单不列 NB3：那条路要 OAuth + locations/global，AI Studio Key 用不了，
  // 列在面板里只会让用户选了之后吃 404。
  assert.ok(!VERTEX_MODELS.some((id) => /nano-banana/.test(id)));
  assert.equal(VERTEX_MODELS[0], 'gemini-3.1-flash-image', 'Vertex 默认模型保持原样');
  assert.ok(IMAGE_MODELS.includes('gemini-3.1-flash-image'), '新一代主力要在清单里');
  assert.ok(IMAGE_MODELS.includes('gemini-3-pro-image'), 'pro 档要在清单里');
  const padded = planPaddedCanvas({ width: 2048, height: 2844 });
  assert.equal(padded.ratio, '3:4');
  assert.equal(padded.width, 2133);
  assert.equal(padded.top, 0);
});

// ── 连不上 ≠ 等太久 ─────────────────────────────────────────────────────────
// 真实事故：用户点扩图，14 秒就失败，面板却写「Vertex 在 180 秒内没有返回，
// 4K 出图本来就慢」。实际是 DNS 解析不了 / 代理 CONNECT 被掐——请求根本没到 Google。
// 文案错了，用户就会去重试 4K、去调档位，永远不会去看代理。
test('a DNS failure is reported as unreachable, not as a slow model', async () => {
  const fetchImpl = async () => {
    const error = new TypeError('fetch failed');
    error.cause = Object.assign(new Error('getaddrinfo ENOTFOUND aiplatform.googleapis.com'), { code: 'ENOTFOUND' });
    throw error;
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
  const { png } = await canvasWithBottomStrip();
  await assert.rejects(provider.submit({ operation: 'editWhole', prompt: 'x', image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') } }), (error) => {
    assert.equal(error.code, 'VERTEX_UNREACHABLE');
    assert.doesNotMatch(error.message, /秒内没有返回/, '连不上的请求不能报成超时');
    assert.match(error.message, /ENOTFOUND/);
    assert.match(error.message, /代理|TUN/, '要告诉用户下一步去看什么');
    return true;
  });
});

// ENOTFOUND / ECONNREFUSED 是确定的，重试只是把同样的失败再等一遍（每次 10 秒）。
test('a deterministic connect failure is not retried', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    const error = new TypeError('fetch failed');
    error.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6893'), { code: 'ECONNREFUSED' });
    throw error;
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
  const { png } = await canvasWithBottomStrip();
  await assert.rejects(provider.submit({ operation: 'editWhole', prompt: 'x', image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') } }));
  assert.equal(attempts, 1, '代理端口没开就不是抖动，重试没有意义');
});

// 代理握手超时在 undici 里是 AbortError/UND_ERR_ABORTED，和「我们自己掐的等待超时」
// 长得一模一样。必须靠 timedOut 标记区分，否则又会被报成「N 秒内没有返回」。
test('a proxy handshake abort is classified as connect, not as a wait timeout', async () => {
  let attempts = 0;
  const fetchImpl = async (url, init) => {
    attempts += 1;
    if (attempts === 1) {
      const error = new TypeError('fetch failed');
      error.cause = Object.assign(new Error('aborted'), { code: 'UND_ERR_ABORTED' });
      throw error;
    }
    return vertexReply((await sharp({ create: { width: 32, height: 32, channels: 3, background: '#fff' } }).png().toBuffer()).toString('base64'));
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
  const { png } = await canvasWithBottomStrip();
  await provider.submit({ operation: 'editWhole', prompt: 'x', image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') } });
  assert.equal(attempts, 2, '握手超时属于抖动，要再试一次');
});

// 真正的等待超时：请求已经发出去了，等了很久没有回话。这时重试也没用（可能还在计费），
// 直接报超时，并说明「每次卡在同一秒数 = 线路问题」。
test('a real wait timeout reports the seconds it actually waited', async () => {
  let attempts = 0;
  const fetchImpl = async (url, init) => {
    attempts += 1;
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image', requestTimeoutMs: 120 });
  const { png } = await canvasWithBottomStrip();
  await assert.rejects(provider.submit({ operation: 'editWhole', prompt: 'x', image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') } }), (error) => {
    assert.equal(error.code, 'VERTEX_TIMEOUT');
    assert.match(error.message, /0 秒内没有回话|秒内没有回话/);
    return true;
  });
  assert.equal(attempts, 1, '等待超时不重试：可能还在计费');
});

// ── 放大：唯一一处「不缩回画布」─────────────────────────────────────────────
// 其余分支结尾都要 resize 回画布尺寸（为了贴得回去），而放大要的正是那个更大的
// 尺寸。这里守住三条：档位真的发到请求里、比例先补到标准档、结果原样保留。
test('upscale keeps the model resolution instead of shrinking back to the canvas', async () => {
  const src = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#888888' } }).png().toBuffer();
  const reply = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#999999' } }).png().toBuffer();
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(reply.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });

  const submitted = await provider.submit({
    operation: 'upscale',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') },
    tier: '4K', prompt: '', n: 1
  });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.imageConfig.imageSize, '4K');
  assert.equal(body.generationConfig.imageConfig.aspectRatio, '3:2');
  // 空提示词必须换成默认那段（provider 自己兜一层，防止绕过契约调用时发空串）。
  assert.match(body.contents[0].parts[1].text, /分辨率|纹理/);

  const out = await provider.download((await provider.poll(submitted.taskId)).resultUrls[0]);
  const meta = await sharp(out).metadata();
  // 关键断言：结果保持模型给的 1200×800，没有被 resize 回 300×200。
  assert.equal(meta.width, 1200);
  assert.equal(meta.height, 800);
  assert.equal(submitted.size, '300*200');
  assert.match(submitted.notice, /重绘|放大/);
});

// 不规则的画布比例先补边再裁回：模型只认 1:1 / 5:4 这类标准档，
// 直接送 900×800 会被它拉成标准比例，回来再缩放就是二次变形。
test('upscale pads an off-ratio canvas and crops the padding back without scaling', async () => {
  const src = await sharp({ create: { width: 900, height: 800, channels: 3, background: '#333333' } }).png().toBuffer();
  // 900×800（1.125）最近档是 5:4 → 补成 1000×800，左右各 50px。
  // 模型回 2K 的 2000×1600，scale = 2。
  const reply = await sharp({ create: { width: 2000, height: 1600, channels: 3, background: '#444444' } }).png().toBuffer();
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(reply.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: BASE, apiKey: KEY, model: 'gemini-3.1-flash-image' });

  const submitted = await provider.submit({
    operation: 'upscale',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') },
    tier: '2K', prompt: '补得精细些', n: 1
  });
  const body = JSON.parse(calls[0].init.body);
  const sent = await sharp(Buffer.from(body.contents[0].parts[0].inlineData.data, 'base64')).metadata();
  assert.equal(sent.width, 1000, '先补到标准比例再送');
  assert.equal(sent.height, 800);
  // v1.24.3 起口径反过来：**模板是主体，用户描述是追加句**。
  // 让用户描述替换模板，等于随手写一句「放大」就把强度档作废，三档立刻变成假的。
  const text = body.contents[0].parts[1].text;
  assert.match(text, /在更高分辨率上重建这张图/, '强度模板永远是主体');
  assert.ok(text.endsWith('补得精细些'), '用户描述追加在末尾，不替换模板');

  const out = await provider.download((await provider.poll(submitted.taskId)).resultUrls[0]);
  const meta = await sharp(out).metadata();
  // 反解 scale = 2000 / 1000 = 2 → 原画布 900×800 对应 1800×1600，
  // 从 x = 50×2 = 100 处裁回来，比例与原画布一致。
  assert.equal(meta.width, 1800);
  assert.equal(meta.height, 1600);
});

// ── Gemini API（native）与 Vertex 是两套路径 ────────────────────────────────
// generativelanguage 的模型段就是 /models/{id}；只有 Vertex 才需要
// /publishers/google/models/。2026-12-11 真机实测：NB3 在这条 /models 路径上
// 工作正常，而用它拼 publishers 路径会 404。
test('Gemini API 地址拼 /models/{id}，Vertex 地址保持 publishers 路径', () => {
  const genai = 'https://generativelanguage.googleapis.com/v1beta';
  assert.equal(
    vertexGenerateUrl(genai, 'gemini-nano-banana-3'),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent'
  );
  // 少写版本号也要能收敛成 /v1beta（不是 /v1）
  assert.equal(
    vertexGenerateUrl('https://generativelanguage.googleapis.com', 'gemini-nano-banana-3'),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent'
  );
  // Vertex 侧一个字都不变
  assert.equal(
    vertexGenerateUrl(BASE, 'gemini-3.1-flash-image'),
    'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-flash-image:generateContent'
  );
});

test('NB3 在内置清单里，Gemini API 渠道默认用它，Vertex 渠道保持原默认', () => {
  assert.ok(IMAGE_MODELS.includes('gemini-nano-banana-3'));
  const native = createVertexProvider({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: KEY });
  assert.equal(native.model, 'gemini-nano-banana-3');
  // Vertex 侧老用户没有 NB3 权限，不能因为清单更新就把默认模型换掉
  const vertex = createVertexProvider({ baseUrl: BASE, apiKey: KEY });
  assert.equal(vertex.model, 'gemini-3.1-flash-image');
});

// 连通测试走同一条 URL 规则：探针打错路径，会把「地址填错」误报成「Key 不对」。
test('Gemini API 渠道的连通测试打 /models 路径，不发 publishers', async () => {
  let seen = '';
  const probe = createChannelProbe({
    fetchImpl: async (url) => { seen = String(url); return { ok: true, status: 200, text: async () => '{}' }; }
  });
  const result = await probe({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: KEY, model: 'gemini-nano-banana-3' });
  assert.equal(result.ok, true);
  assert.match(seen, /\/v1beta\/models\/[^/]+:generateContent$/);
  assert.equal(seen.includes('publishers'), false);
});

// ── T5：NB3 的选区编辑走二进制遮罩 ──────────────────────────────────────────
// 旧做法是「选区 + 30% 上下文整块重画再贴回」：选区外那圈上下文会被轻微重画，
// 用户在照片上能看到一圈方框印子。NB3 支持 BASE_IMAGE / MASK 二进制遮罩后，
// 改成「只让模型改白区」，并用遮罩做羽化混合，遮罩外逐字节不变。
// 2026-12-11 真机实测：imageMetadata 被接受，遮罩外逐像素差 0.3/255。

const NATIVE = 'https://generativelanguage.googleapis.com/v1beta';

async function maskEditScene({ transparentCanvas = false } = {}) {
  const W = 512;
  const H = 704;
  const pixels = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      pixels[i] = 30; pixels[i + 1] = 40; pixels[i + 2] = 50;
      // 画布带透明区时（扩图后常见），遮罩编辑仍然要能发出去：
      // 官方要求「底图必须完全不透明」，透明像素会被 400 拒掉。
      pixels[i + 3] = transparentCanvas && x < 40 ? 0 : 255;
    }
  }
  const png = await sharp(pixels, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
  const mask = await sharp({ create: { width: W, height: H, channels: 3, background: '#000000' } })
    .composite([{ input: await sharp({ create: { width: 200, height: 200, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 100, top: 100 }])
    .png().toBuffer();
  return { W, H, png, mask };
}

test('NB3 的选区编辑发 BASE_IMAGE / MASK 元数据，且不再传 imageConfig 与种子', async () => {
  const { png, mask } = await maskEditScene();
  const calls = [];
  const red = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(red.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY });

  await provider.submit({
    operation: 'editMasked',
    prompt: '把这块换成一盏黄铜落地灯',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + mask.toString('base64') }
  });

  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  const parts = body.contents[0].parts;
  assert.equal(parts[0].imageMetadata.referenceType, 'BASE_IMAGE');
  assert.equal(parts[1].imageMetadata.referenceType, 'MASK');
  assert.equal(parts[2].text, '把这块换成一盏黄铜落地灯');
  // 遮罩编辑的输出尺寸由底图决定，传档位/比例/种子都可能被 400 拒掉（种子对 NB3 必炸）
  assert.equal(body.generationConfig.imageConfig, undefined);
  assert.equal(body.generationConfig.seed, undefined);
  // 遮罩必须是纯黑白：灰度灰边会被模型当成半透明选区
  const sentMask = await sharp(Buffer.from(parts[1].inlineData.data, 'base64')).greyscale().raw().toBuffer();
  const values = new Set(sentMask);
  assert.deepEqual([...values].sort((a, b) => a - b), [0, 255]);
  // 官方要求底图完全不透明
  const { data: baseRaw, info } = await sharp(Buffer.from(parts[0].inlineData.data, 'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let transparency = 0;
  for (let i = 3; i < baseRaw.length; i += info.channels) if (baseRaw[i] < 255) transparency++;
  assert.equal(transparency, 0, '带透明像素的底图会被官方 400 拒掉，必须先压平');
});

// 真机 2026-12-11：用户在 800×800 上框满整张画布点「溶图」，遮罩全白、描述框又空着，
// 模型把整幅重画了一遍——产品被换成另一台长得像的，五个道具和窗影全没了。
// 全白遮罩在语义上已经不是「改选区」而是「重画整张」，那不是这个操作能做的事；
// 而且必须拦在发请求之前，别让用户为一次「整图重绘」付钱。
test('全白遮罩在发请求之前就被拒绝，并指名该用哪个模式', async () => {
  const { W, H, png } = await maskEditScene();
  const white = await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply('AAAA'); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY });

  await assert.rejects(provider.submit({
    operation: 'editMasked',
    prompt: '午后左侧窗光，产品下方一层柔和接触阴影',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + white.toString('base64') }
  }), { code: 'WHOLE_CANVAS_SELECTION' });
  assert.equal(calls.length, 0, '拦在 call() 之前：这次一个请求都不该发出去');
});

// 门槛不能把「框得很满但还留了一圈桌面」误伤掉，也不能对老模型的矩形路径网开一面：
// 没有遮罩能力的模型按选区矩形算面积，同样会发生整幅重画。
test('选框占比超过九成才算整图重绘，九成以下照常放行', async () => {
  const { W, H, png } = await maskEditScene();
  const red = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();

  async function run(whiteHeight) {
    const mask = await sharp({ create: { width: W, height: H, channels: 3, background: '#000000' } })
      .composite([{ input: await sharp({ create: { width: W, height: whiteHeight, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 0, top: 0 }])
      .png().toBuffer();
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(red.toString('base64')); };
    // 老模型：没有 MASK 能力，只能走「选区矩形 + 30% 上下文」
    const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
    return provider.submit({
      operation: 'editMasked',
      prompt: '午后左侧窗光',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
      mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + mask.toString('base64') }
    }).then(() => ({ ok: true, sent: calls.length }), (error) => ({ ok: false, code: error.code, sent: calls.length }));
  }

  const wide = await run(Math.round(H * 0.95));
  assert.equal(wide.ok, false);
  assert.equal(wide.code, 'WHOLE_CANVAS_SELECTION');
  assert.equal(wide.sent, 0);

  const local = await run(Math.round(H * 0.8));
  assert.equal(local.ok, true, '八成画面仍当正常选区编辑，不打扰');
  assert.equal(local.sent, 1);
});

// 质量档（v1.23，面板参数行里的「快速 / 标准 / 精细」）。
// 字段位置只有一种写法成立，探针实测过：
//   generationConfig.thinkingConfig.thinkingLevel = MINIMAL / MEDIUM / HIGH  → 200
//   generationConfig.thinkingLevel（平铺）                                   → 400 Unknown name
//   thinkingLevel = LOW                                                      → 400 Thinking level LOW is not supported
// 所以这里断言的是「恰好包在 thinkingConfig 里」且「映射成大写」，
// 不是「body 里出现了 high 这个词」——后者换个位置也能过，等于没验。
test('质量档落成 generationConfig.thinkingConfig.thinkingLevel，大小写按枚举映射', async () => {
  const { png, mask } = await maskEditScene();
  const red = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();

  async function bodyFor(quality, operation) {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(red.toString('base64')); };
    const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY });
    await provider.submit({
      operation: operation || 'editMasked',
      prompt: '把这块换成一盏黄铜落地灯',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
      mask: operation === 'editWhole' ? undefined : { kind: 'encoded', dataUrl: 'data:image/png;base64,' + mask.toString('base64') },
      ...(quality === undefined ? {} : { quality })
    });
    return JSON.parse(calls[0].init.body);
  }

  const high = await bodyFor('high');
  assert.deepEqual(high.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });
  assert.equal(high.generationConfig.thinkingLevel, undefined, '平铺写法会被 400 拒掉（Unknown name）');

  assert.deepEqual((await bodyFor('minimal')).generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.deepEqual((await bodyFor('MEDIUM', 'editWhole')).generationConfig.thinkingConfig, { thinkingLevel: 'MEDIUM' });

  // 不传质量档 = 不发这个字段。硬塞一个 MEDIUM 会让「用户没选」和「用户选了标准」变成同一件事。
  assert.equal((await bodyFor(undefined)).generationConfig.thinkingConfig, undefined);
});

// 旧模型（NB2 / NB Pro）不支持 thinkingLevel：传了不是被忽略，是 400。
// 面板并不知道当前模型是哪个，所以把旋钮关掉的责任在 provider——它同时还要在
// notice 里说清楚，否则用户看着「精细」档位却拿到标准质量，会以为旋钮坏了。
test('旧模型不发送质量档，并在 notice 里说明本次按默认质量出图', async () => {
  const { png } = await maskEditScene();
  const red = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(red.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY, model: 'gemini-3.1-flash-image' });

  const result = await provider.submit({
    operation: 'editWhole',
    prompt: '改成黄昏的光',
    quality: 'high',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  });

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.thinkingConfig, undefined);
  assert.match(String(result.notice || ''), /质量/);
});

test('遮罩编辑的结果：画布尺寸不变，遮罩外逐字节一致，遮罩内换成模型结果', async () => {
  const { W, H, png, mask } = await maskEditScene();
  const red = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const provider = createVertexProvider({
    fetchImpl: async () => vertexReply(red.toString('base64')),
    baseUrl: NATIVE,
    apiKey: KEY
  });

  const submitted = await provider.submit({
    operation: 'editMasked',
    prompt: '换成红色',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + mask.toString('base64') }
  });
  const out = await provider.download((await provider.poll(submitted.taskId)).resultUrls[0]);
  const before = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const after = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(after.info.width, W);
  assert.equal(after.info.height, H);

  const px = (buf, x, y) => {
    const i = (y * W + x) * buf.info.channels;
    return [buf.data[i], buf.data[i + 1], buf.data[i + 2], buf.data[i + 3]];
  };
  // 遮罩外的取样点：四角与选区边上 10px 处
  for (const [x, y] of [[5, 5], [500, 20], [20, 700], [490, 690], [90, 200], [310, 200], [200, 90], [200, 310]]) {
    assert.deepEqual(px(after, x, y), px(before, x, y), `(${x},${y}) 在选区外，必须逐字节不变`);
  }
  assert.deepEqual(px(after, 200, 200).slice(0, 3), [255, 0, 0], '选区内应当换成模型画的内容');
});

test('全黑遮罩在发请求前就被拒，不会白花一次钱', async () => {
  const { W, H, png } = await maskEditScene();
  const black = await sharp({ create: { width: W, height: H, channels: 3, background: '#000000' } }).png().toBuffer();
  let called = 0;
  const provider = createVertexProvider({
    fetchImpl: async () => { called++; return vertexReply(''); },
    baseUrl: NATIVE,
    apiKey: KEY
  });
  await assert.rejects(provider.submit({
    operation: 'editMasked',
    prompt: 'x',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + black.toString('base64') }
  }), (error) => {
    assert.equal(error.code, 'MASK_EMPTY');
    return true;
  });
  assert.equal(called, 0);
});

test('旧模型没有遮罩能力，仍然走裁剪重绘那条路', async () => {
  const { png, mask } = await maskEditScene();
  const calls = [];
  const red = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(red.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
  await provider.submit({
    operation: 'editMasked',
    prompt: 'x',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    mask: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + mask.toString('base64') }
  });
  const body = JSON.parse(calls[0].init.body);
  // 旧路只有一个底图 + 提示词，没有 MASK 段
  assert.equal(body.contents[0].parts.length, 2);
  assert.equal(body.contents[0].parts[0].imageMetadata, undefined);
  assert.ok(body.generationConfig.imageConfig.aspectRatio, '旧路仍然按档位出图');
});

test('能力表按模型区分：NB3 有遮罩与直通放大，旧模型没有', () => {
  const { capsFor, MODEL_CAPS } = require('../src/providers/vertex');
  assert.equal(capsFor('gemini-nano-banana-3').mask, true);
  assert.equal(capsFor('gemini-nano-banana-3').upscale, true);
  assert.equal(capsFor('gemini-nano-banana-3').seed, false);
  assert.equal(capsFor('gemini-3.1-flash-image').mask, false);
  assert.equal(capsFor('gemini-3.1-flash-image').upscale, false);
  assert.equal(capsFor('gemini-3.1-flash-image').seed, true);
  // 不认识的模型按保守处理：不开新能力，避免把未知模型打出 400
  assert.equal(capsFor('some-unknown-image-model').mask, false);
  assert.equal(capsFor('some-unknown-image-model').upscale, false);
  assert.ok(MODEL_CAPS['gemini-nano-banana-3']);
});

// ── T6：NB3 的放大走 task=UPSCALE ─────────────────────────────────────────
// 旧做法是「提示词 + AI 重绘」：构图大致保住，但小字和 LOGO 会被重画一遍，
// 面板文案自己都写着「可能与原图不同」。NB3 有直通升采样，参数是
// imageConfig.task = "UPSCALE" + imageSize，**不接受任何文本**（非空 text part 直接 400）。

async function upscaleScene(width = 1024, height = 768) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="${width}" height="${height}" fill="#2b2b2b"/>
    <rect x="${width * 0.1}" y="${height * 0.2}" width="${width * 0.5}" height="${height * 0.1}" fill="#e9a33f"/>
    <text x="${width * 0.1}" y="${height * 0.75}" font-size="${Math.round(height * 0.16)}" fill="#ffffff">LOGO 2026</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test('NB3 的放大只发 task=UPSCALE，不拼提示词、不补画布', async () => {
  const png = await upscaleScene();
  const calls = [];
  const up = await sharp({ create: { width: 2048, height: 1536, channels: 3, background: '#2b2b2b' } }).png().toBuffer();
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(up.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY });

  const job = await provider.submit({
    operation: 'upscale',
    tier: '2K',
    prompt: '请把这张图放大',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  });

  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.generationConfig.imageConfig, { task: 'UPSCALE', imageSize: '2K' });
  // 任何非空文本都会被 400 拒掉——放大不靠提示词
  assert.equal(body.contents[0].parts.length, 1);
  assert.equal(body.contents[0].parts[0].text, undefined);
  // 送进去的就是原图本身（不补边），尺寸必须和画布一致
  const sent = await sharp(Buffer.from(body.contents[0].parts[0].inlineData.data, 'base64')).metadata();
  assert.equal(sent.width, 1024);
  assert.equal(sent.height, 768);

  const out = await provider.download((await provider.poll(job.taskId)).resultUrls[0]);
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 2048, '放大结果不能被缩回画布尺寸');
  assert.equal(meta.height, 1536);
  assert.match(job.notice, /直通放大|保持不变/);
});

test('放大默认 4K 档，且不会传 1K', async () => {
  const png = await upscaleScene();
  const calls = [];
  const up = await sharp({ create: { width: 4096, height: 3072, channels: 3, background: '#2b2b2b' } }).png().toBuffer();
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(up.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY });
  await provider.submit({
    operation: 'upscale',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.imageConfig.imageSize, '4K');
});

test('放大回图的宽高比跑偏时按原比例校正', async () => {
  const png = await upscaleScene();
  // 4:3 的输入，模型回了一张 2048x1600（约 1.28）——直接当结果会让用户的画布变形
  const off = await sharp({ create: { width: 2048, height: 1600, channels: 3, background: '#2b2b2b' } }).png().toBuffer();
  const provider = createVertexProvider({
    fetchImpl: async () => vertexReply(off.toString('base64')),
    baseUrl: NATIVE,
    apiKey: KEY
  });
  const job = await provider.submit({
    operation: 'upscale',
    tier: '2K',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  });
  const meta = await sharp(await provider.download((await provider.poll(job.taskId)).resultUrls[0])).metadata();
  assert.equal(meta.width, 2048);
  assert.equal(meta.height, 1536, '必须回到 4:3');
});

test('原图已经达到所选档位时明确说明这一档不会放大', async () => {
  const png = await upscaleScene(4096, 2160);
  const same = await sharp({ create: { width: 4096, height: 2160, channels: 3, background: '#2b2b2b' } }).png().toBuffer();
  const provider = createVertexProvider({
    fetchImpl: async () => vertexReply(same.toString('base64')),
    baseUrl: NATIVE,
    apiKey: KEY
  });
  const job = await provider.submit({
    operation: 'upscale',
    tier: '2K',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  });
  assert.match(job.notice, /已经|不会放大/);
});

test('旧模型没有 UPSCALE 任务，仍然按提示词重绘，且结果回到画布尺寸', async () => {
  const png = await upscaleScene();
  const calls = [];
  const up = await sharp({ create: { width: 2048, height: 1536, channels: 3, background: '#2b2b2b' } }).png().toBuffer();
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(up.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY, model: 'gemini-3.1-flash-image' });
  const job = await provider.submit({
    operation: 'upscale',
    tier: '2K',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.imageConfig.task, undefined, '旧模型传 task 会被 400');
  assert.ok(body.contents[0].parts.some((part) => typeof part.text === 'string'), '旧路靠提示词重绘');
  void job;
});

// ── 成本要带上真实档位（v1.23 / T7）─────────────────────────────────────
// 只报 model 不报 tier，cost.js 只能按 1K 算：4K 放大于是报成 ¥0.23。
// 档位是 provider 唯一知道的事实（它才是拼 imageConfig.imageSize 的那一方），
// 所以这一项必须由这里上报，不能让 cost.js 去反推。
test('直通放大把用户选的档位一起报进 cost', async () => {
  const png = await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#335577' } }).png().toBuffer();
  const red = await sharp({ create: { width: 2048, height: 1536, channels: 3, background: '#ff0000' } }).png().toBuffer();
  async function costFor(tier) {
    const fetchImpl = async () => vertexReply(red.toString('base64'));
    const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY });
    const result = await provider.submit({
      operation: 'upscale',
      tier,
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
    });
    return result.cost;
  }

  assert.equal((await costFor('4K')).tier, '4K');
  assert.equal((await costFor('2K')).tier, '2K');
  // 模型名必须是 NB3 才能在计价表里命中档位价；报一个空 model 会退回兜底价。
  assert.equal((await costFor('4K')).model, 'gemini-nano-banana-3');
});

test('重绘类操作报的档位与请求里 imageConfig.imageSize 一致', async () => {
  const { png } = await maskEditScene();
  const red = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(red.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY });

  const result = await provider.submit({
    operation: 'editWhole',
    prompt: '改成黄昏的光',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }
  });

  const body = JSON.parse(calls[0].init.body);
  assert.equal(result.cost.tier, body.generationConfig.imageConfig.imageSize,
    '报的档位必须就是这次真正请求的档位，否则算出来的钱是另一档的');
});

// ── Wave 2：抠图与拆层（T12）──────────────────────────────────────────────
// 抠图靠 `imageConfig.background = "TRANSPARENT"`（2026-12-11 真机验过：
// 透明像素 95.8%，是真 alpha PNG，不是「白底抠图」）。它和遮罩编辑是两条路：
// 遮罩是「只改这块」，抠图是「整张图重新出一版透明底的」。
test('抠图请求带 background=TRANSPARENT，并把 alpha 原样交回', async () => {
  // 底图：不透明；返回图：中间一块有像素、四周全透明——就是抠图该有的样子。
  const src = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#334455' } }).png().toBuffer();
  const rgba = Buffer.alloc(512 * 512 * 4, 0);
  for (let y = 128; y < 384; y++) {
    for (let x = 128; x < 384; x++) {
      const i = (y * 512 + x) * 4;
      rgba[i] = 200; rgba[i + 1] = 120; rgba[i + 2] = 60; rgba[i + 3] = 255;
    }
  }
  const cut = await sharp(rgba, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer();

  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return vertexReply(cut.toString('base64')); };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY, model: 'gemini-nano-banana-3' });

  const job = await provider.submit({
    operation: 'cutout',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') }
  });

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.imageConfig.background, 'TRANSPARENT');
  assert.match(body.contents[0].parts[1].text, /透明/, '提示词要写「背景完全透明」这个目标状态');
  assert.equal(job.cost.imageCount, 1);

  const urls = (await provider.poll(job.taskId)).resultUrls;
  assert.equal(urls.length, 1);
  const out = await provider.download(urls[0]);
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 1024, '结果必须回到画布尺寸');
  assert.equal(meta.height, 1024);
  assert.equal(meta.hasAlpha, true, '抠图结果必须带 alpha 通道');
  const px = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  const alphaAt = (x, y) => px.data[(y * px.info.width + x) * px.info.channels + 3];
  assert.equal(alphaAt(0, 0), 0, '角落应当是透明的');
  assert.equal(alphaAt(512, 512), 255, '主体区域应当是不透明的');
});

test('旧模型不支持透明底时明确拒绝，而不是交一张白底图', async () => {
  const src = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#334455' } }).png().toBuffer();
  const calls = [];
  const provider = createVertexProvider({
    fetchImpl: async (url, init) => { calls.push(String(url)); return vertexReply(''); },
    baseUrl: NATIVE, apiKey: KEY, model: 'gemini-3.1-flash-image'
  });
  await assert.rejects(
    () => provider.submit({ operation: 'cutout', image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') } }),
    (error) => {
      assert.equal(error.code, 'UNSUPPORTED_OPERATION');
      assert.match(error.message, /Nano Banana 3/);
      return true;
    }
  );
  assert.equal(calls.length, 0, '拒绝必须发生在付费请求之前');
});

test('拆层按层数发 N 次请求，一次交回 N 张透明底图并计 N 张的钱', async () => {
  const src = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#445566' } }).png().toBuffer();
  // 每层给一块不同位置的透明底图，好验证「第 i 张确实是第 i 次请求的结果」
  const layerShot = async (i) => {
    const rgba = Buffer.alloc(256 * 256 * 4, 0);
    for (let y = 40 * i + 10; y < 40 * i + 50; y++) {
      for (let x = 10; x < 100; x++) {
        const at = (y * 256 + x) * 4;
        rgba[at] = 60 + i * 40; rgba[at + 1] = 90; rgba[at + 2] = 120; rgba[at + 3] = 255;
      }
    }
    return sharp(rgba, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
  };
  const prompts = [];
  let next = 0;
  const fetchImpl = async (url, init) => {
    prompts.push(JSON.parse(init.body).contents[0].parts[1].text);
    return vertexReply((await layerShot(next++)).toString('base64'));
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY, model: 'gemini-nano-banana-3' });

  const job = await provider.submit({
    operation: 'decompose',
    layers: 3,
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') }
  });

  assert.equal(prompts.length, 3, '三层就是三次请求');
  assert.match(prompts[0], /背景/);
  assert.match(prompts[1], /中景/);
  assert.match(prompts[2], /前景主体/);
  assert.equal(job.cost.imageCount, 3, '按张数计费：三层 = 三张');

  const urls = (await provider.poll(job.taskId)).resultUrls;
  assert.equal(urls.length, 3);
  const alphas = [];
  for (const url of urls) {
    const out = await provider.download(url);
    const px = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    alphas.push(px.data[3]);
  }
  assert.deepEqual(alphas, [0, 0, 0], '每层的四角都应当是透明的（背景层也不例外：它是「只画背景」）');
});

test('拆层中途失败时保留已完成的层，并按实际张数计费', async () => {
  const src = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#445566' } }).png().toBuffer();
  const blank = await sharp({ create: { width: 256, height: 256, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .png().toBuffer();
  let next = 0;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const index = next++;
    calls.push(index);
    // 第三层被上游拒（400）：前两层已经出图、已经付钱，不能因为第三层把它们一起丢掉。
    if (index === 2) {
      return {
        ok: false, status: 400,
        text: async () => JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'bad request' } })
      };
    }
    return vertexReply(blank.toString('base64'));
  };
  const provider = createVertexProvider({ fetchImpl, baseUrl: NATIVE, apiKey: KEY, model: 'gemini-nano-banana-3' });

  const job = await provider.submit({
    operation: 'decompose',
    layers: 3,
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') }
  });

  assert.equal(calls.length, 3, '第三层失败后不应继续请求后面的层（那里已经没有层了）');
  assert.equal(job.cost.imageCount, 2, '按实际出的张数计费，不是按用户填的层数');
  assert.match(job.notice, /2\/3/, '提示里必须写清只拆出几层');
  assert.match(job.notice, /VERTEX_REQUEST_FAILED/, '失败原因要能被用户看见');
  const urls = (await provider.poll(job.taskId)).resultUrls;
  assert.equal(urls.length, 2);
});

test('第一层就失败时照旧整体报错，不交一张空结果', async () => {
  const src = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#445566' } }).png().toBuffer();
  const provider = createVertexProvider({
    fetchImpl: async () => ({ ok: false, status: 400, text: async () => '{"error":{"message":"nope"}}' }),
    baseUrl: NATIVE, apiKey: KEY, model: 'gemini-nano-banana-3'
  });
  await assert.rejects(
    () => provider.submit({ operation: 'decompose', layers: 4, image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') } }),
    { code: 'VERTEX_REQUEST_FAILED' }
  );
});

test('拆层的单请求超时比默认宽（180 秒会在正常耗时内冤杀）', () => {
  const { DECOMPOSE_TIMEOUT_MS } = require('../src/providers/vertex');
  const { DEFAULT_REQUEST_TIMEOUT_MS } = require('../src/providers/vertex');
  assert.ok(DECOMPOSE_TIMEOUT_MS > DEFAULT_REQUEST_TIMEOUT_MS, '整画布重绘的每一层都比「改一处」慢');
  assert.ok(DECOMPOSE_TIMEOUT_MS >= 300000, '真机 4 层用过 187 秒，300 秒是下限而不是目标');
});

// 两条路（v1.24.3）：用户选了哪条就走哪条。显式选超分但模型没这能力 → 当场拒绝，
// **连请求都不发**；静默降级到重绘等于让用户拿「文字不变」的预期去验收一张会被重画的图。
test('没有超分能力却显式选「超分」：拒绝在发请求之前', async () => {
  const src = await sharp({ create: { width: 800, height: 800, channels: 3, background: '#223344' } }).png().toBuffer();
  const calls = [];
  const provider = createVertexProvider({
    fetchImpl: async (url, init) => { calls.push(init); return vertexReply(''); },
    baseUrl: NATIVE, apiKey: KEY, model: 'gemini-3.1-flash-image'
  });
  await assert.rejects(
    () => provider.submit({
      operation: 'upscale', tier: '2K', upscaleMode: 'direct',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') }
    }),
    { code: 'UNSUPPORTED_OPTION' }
  );
  assert.equal(calls.length, 0, '拒绝必须发生在花钱之前');
});

// NB3 也能选重绘（这才是这次改动的目的）：请求体不能带 task=UPSCALE，
// 强度要同时改「提示词主体」和 thinkingLevel。
test('NB3 选重绘：走提示词重建，强度改模板与 thinkingLevel', async () => {
  const src = await sharp({ create: { width: 640, height: 640, channels: 3, background: '#334455' } }).png().toBuffer();
  const reply = await sharp({ create: { width: 1280, height: 1280, channels: 3, background: '#445566' } }).png().toBuffer();
  const calls = [];
  const provider = createVertexProvider({
    fetchImpl: async (url, init) => { calls.push(init); return vertexReply(reply.toString('base64')); },
    baseUrl: NATIVE, apiKey: KEY, model: 'gemini-nano-banana-3'
  });

  const submitted = await provider.submit({
    operation: 'upscale', tier: '2K', upscaleMode: 'redraw', upscaleStrength: 'strong', prompt: '',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') }
  });
  const body = JSON.parse(calls[0].body);
  assert.equal(body.generationConfig.imageConfig.task, undefined, '重绘不是 UPSCALE 任务');
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'HIGH', '强档要更久的思考');
  assert.match(body.contents[0].parts[1].text, /清掉模糊/, '强档的模板要允许清理与补全');
  assert.match(submitted.notice, /强/, '提示行必须写清走的是强档');

  // 轻档：模板换成「不动文字」，thinking 降到 MINIMAL。
  calls.length = 0;
  await provider.submit({
    operation: 'upscale', tier: '2K', upscaleMode: 'redraw', upscaleStrength: 'light', prompt: '',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + src.toString('base64') }
  });
  const lightBody = JSON.parse(calls[0].body);
  assert.equal(lightBody.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
  assert.match(lightBody.contents[0].parts[1].text, /不要改动文字/);
});

// 重绘比直通慢一档：4K 档叠 HIGH thinking 会在 300 秒线上。这条断言是给未来的人看的——
// 把超时改回 300 秒，就会重现「钱花了、图没拿到」的那种失败。
test('重绘放大的超时比直通宽，别把正常慢请求冤杀', () => {
  const { REDRAW_UPSCALE_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS } = require('../src/providers/vertex');
  assert.ok(REDRAW_UPSCALE_TIMEOUT_MS > 300000, '直通是 300 秒，重绘必须比它宽');
  assert.ok(REDRAW_UPSCALE_TIMEOUT_MS > DEFAULT_REQUEST_TIMEOUT_MS);
});

test('referenceImage 附加第 2 张 inlineData 并拼入 role 指引，超 1536px 自动缩放', async () => {
  const base = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#112233' } }).png().toBuffer();
  const bigRef = await sharp({ create: { width: 2048, height: 1024, channels: 3, background: '#775533' } }).png().toBuffer();
  const reply = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#445566' } }).png().toBuffer();
  const calls = [];
  const provider = createVertexProvider({
    fetchImpl: async (url, init) => { calls.push(init); return vertexReply(reply.toString('base64')); },
    baseUrl: NATIVE, apiKey: KEY, model: 'gemini-nano-banana-3'
  });

  await provider.submit({
    operation: 'editWhole',
    prompt: '保留产品主体',
    presetTool: 'scene',
    referenceRole: 'scene',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + base.toString('base64') },
    referenceImage: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + bigRef.toString('base64') }
  });

  const body = JSON.parse(calls[0].body);
  const parts = body.contents[0].parts;
  assert.equal(parts.length, 3, '底图 + 参考图 + 文本');
  assert.ok(parts[1].inlineData && parts[1].inlineData.data);
  const refMeta = await sharp(Buffer.from(parts[1].inlineData.data, 'base64')).metadata();
  assert.equal(refMeta.width, 1536, '参考图长边应缩放到 1536');
  assert.match(parts[2].text, /目标场景\/背景参考/);
});

test('editWhole variation 遇 NB3 HTTP 451 时自动借用香蕉 2 完成洗图并准确计费与写明说明', async () => {
  const base = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#112233' } }).png().toBuffer();
  const reply = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#224466' } }).png().toBuffer();
  const calls = [];
  const provider = createVertexProvider({
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (/gemini-nano-banana-3/.test(url)) {
        return {
          ok: false,
          status: 451,
          text: async () => JSON.stringify({ error: { message: 'The request was rejected by the content safety policy.' } })
        };
      }
      return vertexReply(reply.toString('base64'));
    },
    baseUrl: NATIVE,
    apiKey: KEY,
    model: 'gemini-nano-banana-3'
  });

  const out = await provider.submit({
    operation: 'editWhole',
    presetTool: 'variation',
    variationStrength: 'creative',
    variationKeep: 'portrait',
    variationText: 'strip',
    quality: 'high',
    prompt: '浅蓝色的渐变光影，有层次',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + base.toString('base64') }
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /gemini-nano-banana-3:generateContent/);
  assert.match(calls[1].url, /gemini-3\.1-flash-image:generateContent/);
  assert.equal(calls[1].body.generationConfig.thinkingConfig, undefined, '借用香蕉 2 时不能传 thinkingConfig');
  assert.match(calls[1].body.contents[0].parts[1].text, /浅蓝色的渐变光影，有层次/);
  assert.equal(out.cost.model, 'gemini-3.1-flash-image');
  assert.match(out.notice, /自动借用「香蕉 2」/);
});

test('variation 挂载参考图且点亮色调锁时，不把 referenceRole=style 的第 2 张影调覆写原图色调', async () => {
  const base = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#223344' } }).png().toBuffer();
  const ref = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#aa7744' } }).png().toBuffer();
  const reply = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#223344' } }).png().toBuffer();
  const calls = [];
  const provider = createVertexProvider({
    fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return vertexReply(reply.toString('base64')); },
    baseUrl: NATIVE, apiKey: KEY, model: 'gemini-nano-banana-3'
  });

  await provider.submit({
    operation: 'editWhole',
    presetTool: 'variation',
    variationStrength: 'balanced',
    variationKeep: ['layout', 'style'],
    variationText: 'strip',
    referenceRole: 'style',
    prompt: '',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + base.toString('base64') },
    referenceImage: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + ref.toString('base64') }
  });

  const sentText = calls[0].contents[0].parts[2].text;
  assert.match(sentText, /目标场景\/背景参考/, '锁色调时 referenceRole=style 应降级为仅参考第 2 张场景背景');
  assert.match(sentText, /冷暖色温仍锚定第 1 张底图/);
});
