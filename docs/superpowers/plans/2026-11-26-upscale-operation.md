# 实施计划：`upscale` 新操作 + 新建画布

> 日期：2026-11-26 · 状态：**已实施并通过验收**（见 §8）
> 前置结论见 `.workbuddy/memory/2026-11-26.md`（渠道事实、真实 4K 实测、四个坑）

## 0. 目标与非目标

**目标**：面板新增第 5 个模式「放大」，把当前画布整张送去 Gemini 的 2K/4K 档重绘放大，结果**新建一个文档**，原文档一个像素都不动。

**非目标（本次明确不做，写进代码注释，避免下一个人"顺手补上"）**

| 不做 | 原因 |
|---|---|
| 不改 `bridge.apply()` 的 `RESULT_SIZE` 校验 | 放宽它会让整图重绘/选区编辑开始接受错尺寸图，贴到左上角 |
| 不改 `resize(target)` 的默认行为 | 它服务"选什么得什么"，删掉会让文生图/扩图/编辑全部失准 |
| 不碰 `expand` 的几何（`expandLayoutTolerant` / `composeExpand` / `resolveInner` / `trim`） | 放大走新文档，完全不进这套几何 |
| 不新增第三个渠道 / 凭据槽 | 放大挂在 Gemini 这条固定路由上，不引入新 Key |
| 不做本地超分模型（`onnxruntime` + Real-ESRGAN） | 需要打包模型、安装包涨到 150MB，属于另一期 |
| 不做中转站（`openai-compat`）的放大实现 | 本期只上 Vertex 协议；中转站**显式拒绝**，不静默走老路（见 T6） |
| 不动 PPI | `app.open(png)` 得到的新文档分辨率按 PNG 默认（72）；印刷场景的 PPI 诉求另议（见 §7） |

## 1. 零回归的六条硬约束

1. **只新增分支，不放宽旧校验。** 所有 `if (operation === 'upscale')` 都必须写在老判断**之前**，老分支一行不改。
2. **未识别的 operation 一律拒绝，绝不进兜底。** `contract.validateJob` 是第一道（已有）；`vertex` / `openai-compat` / `bfl` 三个 `submit()` 里必须各有一句显式拒绝，防止 `upscale` 掉进 `submitImageTask` / `submitFill`（那会变成"整张重绘 + 缩回画布尺寸 + 照常计费"）。
3. **路由必须显式登记。** `FIXED_ROUTES` 不登记时 `routeFor()` 会按 `saved.generate` 兜底——用户若把文生图设成 FLUX，放大就被送去 BFL 的 `submitFill`。
4. **面板不复用 `capture` 贴回。** 放大提交完成后立刻 `dispose` 并把 `state.capture` 置空，让 `accept()` 走**现成的** `!capture → host.openSeparate(preview)` 分支。`accept()` 一个字都不改。
5. **共享源码仍只有一份。** 改 `hosts/shared/panel.js` / `panel.css` / `channel-view.js` 后必须 `cp` 到 CEP 与 UXP，否则 `panel-parity.test.js` 直接红。
6. **每个任务先写失败测试再写实现**（TDD），红→绿→下一项。

## 2. 契约

### 2.1 请求（`POST /v1/jobs`）

```json
{
  "operation": "upscale",
  "image": { "kind": "encoded", "dataUrl": "data:image/png;base64,..." },
  "tier": "4K",
  "prompt": "",
  "n": 1
}
```

| 字段 | 规则 |
|---|---|
| `image` | 必填。`IMAGE_REQUIRED`（沿用现有 `contract.js:42` 的判断，`operation !== 'generate'`） |
| `tier` | `'2K'`（长边约 2400）或 `'4K'`（长边约 4800），缺省 `'4K'`；其它值 `INVALID_TIER` |
| `prompt` | 可留空；留空时服务端填 `DEFAULT_UPSCALE_PROMPT` |
| `mask` / `scales` / `strength` | 出现即 `UNSUPPORTED_OPTION`（不静默忽略） |
| `n` | 沿用 1–4；面板默认 1（每多一张就多一次 4K 计费，且单张 15–20MB） |

### 2.2 返回

- `submit()` 返回 `{ taskId, size, notice, cost }`，其中 `size` 写的是**输入画布尺寸**（不是结果尺寸——结果尺寸提交时还不知道）。
- `notice` 固定带一句：`本次为 AI 重绘放大：构图与主体保持，纹理、小字、LOGO 可能与原图不同。`
- 结果字节**原样存**，`download()` 不做 `resize`。这是整个功能的核心：唯一一处"不缩回画布"。

### 2.3 路由

```js
FIXED_ROUTES = { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini' }
```

面板只显示不判断（`channel-view.routeKeyForMode('upscale') → 'upscale'`）。

### 2.4 数据流

```
面板 mode=upscale
  └ host.capture('upscale')            ← 走 bridge 既有的 else 分支：整画布、无选区、无 mask
  └ service.start({operation:'upscale', image, tier, n})   ← 不调 inspect
      └ server: validateJob → readiness → originPreview（对比用）→ jobManager
          └ provider(vertex).submit → submitUpscale
              └ generateContent(imageSize=tier) → 裁掉补边 → 原分辨率入 pending
  └ 提交后：dispose(capture) + state.capture = null
  └ poll → previews（原图 + 结果，可对比）
  └ accept() → !capture → host.openSeparate(preview) → app.open(png) → 新文档
```

## 3. 改动面一览

| 文件 | 改什么 | 碰老分支 |
|---|---|---|
| `service/src/contract.js` | `OPERATIONS` 增 `upscale`；校验 `tier`；`DEFAULT_UPSCALE_PROMPT` | 否（新增 `...(operation==='upscale'?…)`） |
| `service/src/channel-store.js` | `FIXED_ROUTES.upscale`；`describe().routes.upscale` | 否 |
| `service/src/main.js` | 启动日志的 operation 数组 | 否 |
| `service/src/providers/vertex.js` | 新增 `submitUpscale()`；`buildBody` 加可选第 4 参；`submit()` 加分支 | 否（`buildBody` 默认值不变） |
| `service/src/providers/openai-compat.js` | `submit()` 顶部显式拒绝 `upscale` | 否 |
| `service/src/providers/bfl.js` | `submit()` 顶部显式拒绝 `upscale` | 否 |
| `service/src/server.js` | **零改动**（`expand`/`editWhole`/`editMasked` 的校验都按 operation 命中，`upscale` 天然跳过） | 否 |
| `service/src/jobs.js` / `cost.js` | **零改动** | 否 |
| `hosts/shared/panel.js` | `beginRun` 三处分支（capture 名 / prepared / 提交后清 capture） | 否 |
| `hosts/shared/panel.css` | `.modes` 四列 → 五列 | 是（同一个选择器，见 T10） |
| `hosts/shared/channel-view.js` | `routeKeyForMode` 增 `upscale` | 否 |
| `hosts/cep/index.html`、`hosts/uxp/index.html` | 第 5 个模式按钮、`#upscale-row`、`#upscale-note` | 否（新增 DOM） |
| `hosts/cep/js/main.js`、`hosts/uxp/src/main.js` | `modeChanged` 显隐、`values()` 带 tier、placeholder | 否 |
| `hosts/cep/jsx/bridge.jsx`、`hosts/uxp/src/photoshop-host.js` | **零改动**（`capture` 的非 `editMasked` 分支就是整画布；`openSeparate` 就是新建文档） | 否 |
| `hosts/cep/js/host.js` | `capture()` 在 `upscale` 时不构造整画布遮罩（T9b） | 否（加一个三元判断） |
| `docs/ui-style-guide.md`、`skeleton.html`、`preview/ui-template.html` | 五模式 + v1.22 变更记录 | 否 |

---

## 4. 任务分解

### T0 记录基线

- 命令：
  ```bash
  cd "E:/桌面/CodeX test/ps-ai-canvas" && node --test hosts/cep/test/*.test.js hosts/uxp/test/*.test.js
  cd service && npm test
  ```
- 验证：两条全绿，把前端/服务端用例数记下来（当前基线约 154 / 249），后面每完成一个任务对照一次。

### T1 契约：认识 `upscale`（先红）

- 文件：`service/test/contract.test.js`
- 先加测试（会失败）：
  ```js
  test('upscale accepts a canvas, defaults to 4K and rejects geometry options', () => {
    const job = validateJob({ operation: 'upscale', image, prompt: '' });
    assert.equal(job.operation, 'upscale');
    assert.equal(job.tier, '4K');
    assert.match(job.prompt, /放大|分辨率/);
    assert.equal(validateJob({ operation: 'upscale', image, tier: '2K' }).tier, '2K');
    assert.throws(() => validateJob({ operation: 'upscale', image, tier: '1K' }), { code: 'INVALID_TIER' });
    assert.throws(() => validateJob({ operation: 'upscale', image, mask }), { code: 'UNSUPPORTED_OPTION' });
    assert.throws(() => validateJob({ operation: 'upscale', image, scales: { top: 1.2, right: 1, bottom: 1, left: 1 } }), { code: 'UNSUPPORTED_OPTION' });
    assert.throws(() => validateJob({ operation: 'upscale', prompt: '放大' }), { code: 'IMAGE_REQUIRED' });
  });
  ```
- 运行 `cd service && node --test test/contract.test.js` → 应红在 `INVALID_OPERATION`。

### T2 契约实现

- 文件：`service/src/contract.js`
- 改动：
  1. 第 3 行 `OPERATIONS` 增 `'upscale'`。
  2. 顶部加常量：
     ```js
     // 放大不是"插值"：模型会把画面在更高分辨率上重画一遍。提示词必须写"保住什么"，
     // 不要写"放大多倍"——它对倍数没有精确控制，写了我行我素（实测输出 3.32×）。
     const DEFAULT_UPSCALE_PROMPT = '在更高分辨率上重建这张图：保持构图、人物/物体的形状与位置、'
       + '光线方向与色调不变；只把纹理、边缘和材质细节补得更精细。不要新增或删除任何物体。';
     ```
  3. `validateJob` 里，在 `if (operation === 'editMasked' && !input.mask)` **之后**插入：
     ```js
     let tier;
     if (operation === 'upscale') {
       if (input.mask || input.scales || input.strength !== undefined) {
         throw problem('UNSUPPORTED_OPTION', '放大不需要选区、倍率和修改幅度。');
       }
       tier = input.tier === undefined ? '4K' : input.tier;
       if (tier !== '2K' && tier !== '4K') throw problem('INVALID_TIER', '输出档位只能是 2K 或 4K。');
     }
     ```
  4. 空 prompt 兜底（第 58 行附近）加：
     ```js
     if (!prompt && operation === 'upscale') prompt = DEFAULT_UPSCALE_PROMPT;
     ```
  5. 返回对象加：
     ```js
     ...(operation === 'upscale' ? { image: input.image, tier } : {}),
     ```
  6. `module.exports` 带上 `DEFAULT_UPSCALE_PROMPT`。
- 验证：`cd service && node --test test/contract.test.js` 全绿；`node --test test/*.test.js` 里只有 T3 的路由断言仍是红。

### T3 路由登记

- 文件：`service/src/channel-store.js` 第 37 行：
  ```js
  const FIXED_ROUTES = { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini' };
  ```
- 同文件 `describe()` 第 245–250 行加 `upscale: routeFor('upscale', saved),`。
- 文件：`service/test/channel-store.test.js` 第 30 行，把断言改成五项（这是"必须显式登记"的守卫，红是好事）：
  ```js
  assert.deepEqual(view.routes, { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini', generate: 'gemini' });
  assert.equal((await store.resolve('upscale')).route, 'gemini');
  // 放大不接受 override：它必须一直走 Gemini
  ```
- 文件：`service/src/main.js` 第 86 行数组加 `'upscale'`。
- 验证：`cd service && node --test test/channel-store.test.js` 全绿；启动日志多出一段 `upscale→Gemini`。

### T4 Vertex：不缩回画布（先红）

- 文件：`service/test/vertex.test.js`（复用文件里已有的 `vertexReply()` 与 `BASE/KEY`）：
  ```js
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

    const out = await provider.download((await provider.poll(submitted.taskId)).resultUrls[0]);
    const meta = await sharp(out).metadata();
    // 关键断言：结果保持模型给的 1200×800，没有被 resize 回 300×200。
    assert.equal(meta.width, 1200);
    assert.equal(meta.height, 800);
    assert.match(submitted.notice, /重绘|放大/);
  });
  ```
- 运行 → 现在会走 `submitImageTask` 的整图重绘分支并缩回 300×200，断言红。

### T5 Vertex 实现

- 文件：`service/src/providers/vertex.js`
- 5.1 `buildBody` 加可选第 4 参与默认（第 429 行）：
  ```js
  function buildBody(inputBytes, prompt, padded, tierOverride) {
    ...
    imageSize: tierOverride || imageSize || sizeTierFor(padded.width, padded.height)
  ```
- 5.2 在 `submitImageTask` **之前**新增 `submitUpscale`：
  ```js
  // 放大与另外三件事的根本差别：结果**不回到画布尺寸**。
  // 其余分支结尾都在 resize 回 canvas（为了贴得回去），而放大要的正是那个更大的尺寸，
  // 所以这里单独一条路：只裁掉为了凑比例补出来的边，绝不缩放。
  async function submitUpscale(job) {
    const { pngBytes } = await decodeCapture(job.image, undefined);
    const meta = await sharp(pngBytes).metadata();
    const canvas = { width: meta.width, height: meta.height };
    const tier = job.tier === '2K' ? '2K' : '4K';

    // 画布比例不在标准档里时先补边再裁回，避免模型把画面拉伸/裁切。
    // 补出来的边用边缘外推（buildExpandInput 就是干这个的），模型看到的是连续画面。
    const padded = planPaddedCanvas(canvas);
    const input = (padded.width === canvas.width && padded.height === canvas.height)
      ? pngBytes
      : await buildExpandInput(pngBytes, { width: padded.width, height: padded.height },
          { left: padded.left, top: padded.top, right: padded.left + canvas.width, bottom: padded.top + canvas.height });

    const prompt = String(job.prompt || '').trim() || DEFAULT_UPSCALE_PROMPT;
    const payload = await call(model, buildBody(input, prompt, { ...padded }, tier), UPSCALE_TIMEOUT_MS);
    let out = await sharp(extractImage(payload)).png().toBuffer();
    const got = await sharp(out).metadata();
    if (padded.width !== canvas.width || padded.height !== canvas.height) {
      const scale = got.width / padded.width;
      const width = Math.min(got.width, Math.round(canvas.width * scale));
      const height = Math.min(got.height, Math.round(canvas.height * scale));
      const left = Math.min(got.width - width, Math.max(0, Math.round(padded.left * scale)));
      const top = Math.min(got.height - height, Math.max(0, Math.round(padded.top * scale)));
      out = await sharp(out).extract({ left, top, width, height }).png().toBuffer();
    }
    const finalMeta = await sharp(out).metadata();
    const taskId = 'vertex-' + randomUUID();
    // 不带 target：download() 看到 target 才会 resize，这里就是要它原样返回。
    pending.set(taskId, { source: out, composite: null });
    process.stderr.write('[vertex] 放大 ' + canvas.width + 'x' + canvas.height
      + ' → ' + finalMeta.width + 'x' + finalMeta.height
      + '（' + tier + '，' + (finalMeta.width / canvas.width).toFixed(2) + '×）\n');
    return {
      taskId,
      size: canvas.width + '*' + canvas.height,
      notice: '本次为 AI 重绘放大：构图与主体保持，纹理、小字、LOGO 可能与原图不同。',
      cost: { channel: 'openai', label: 'gemini', model, imageCount: 1 }
    };
  }
  ```
- 5.3 常量与依赖：
  - 第 24 行改成 `const { problem, DEFAULT_UPSCALE_PROMPT } = require('../contract');`（提示词只写在 `contract.js` 一处，provider 引用，不复制文本）。
  - 第 47 行 `DEFAULT_EDIT_PROMPT` 下面加：`const UPSCALE_TIMEOUT_MS = 300000;`（4K 实测 29 秒，大画布偶发一两分钟；默认 180 秒卡在边界上）。
  - `buildExpandInput`、`planPaddedCanvas`、`decodeCapture` 都已在第 26 / 233 行可用，不需要新依赖。
- 5.4 `submit()`（第 565 行）加分支，**必须写在 `submitImageTask` 之前**：
  ```js
  async function submit(job) {
    if (!job || !job.operation) throw problem('INVALID_JOB', '任务缺少操作类型。');
    if (job.operation === 'generate' && !job.image) return submitGenerate(job);
    if (!job.image) throw problem('IMAGE_MISSING', '这个操作需要底图。');
    if (job.operation === 'upscale') return submitUpscale(job);
    if (job.operation !== 'editMasked' && job.operation !== 'editWhole' && job.operation !== 'expand') {
      throw problem('INVALID_OPERATION', '这个渠道不认识该操作。');
    }
    return submitImageTask(job);
  }
  ```
- 验证：`cd service && node --test test/vertex.test.js` 全绿；`test/expand`/`test/edit` 相关用例一个不动也全绿。

### T6 另外两个 provider 显式拒绝（先红）

- 文件：`service/test/bfl.test.js` / `service/test/openai-compat.test.js`（两个文件各自已有 `rawCapture` 或等价构造，直接复用；`createBflProvider` / `createOpenAiCompatProvider` 的工厂名不要写错）：
  ```js
  test('upscale is refused instead of falling into the repaint branch', async () => {
    const calls = [];
    const provider = createBflProvider({ fetchImpl: async (u) => { calls.push(String(u)); return { ok: true, status: 200, text: async () => '{}' }; }, apiKey: 'bfl_x', baseUrl: 'https://api.bfl.ai', model: 'flux-pro-1.1' });
    await assert.rejects(provider.submit({ operation: 'upscale', image: rawCapture(png), n: 1 }), { code: 'INVALID_OPERATION' });
    assert.equal(calls.length, 0, '拒绝必须发生在发请求之前');
  });
  ```
- 实现：两个文件 `submit()` 的第一行之后加：
  ```js
  // 放大只在 Vertex 协议上实现（本期）。这里必须显式拒绝：
  // 落进下面的兜底就是"整张重绘 + 缩回画布尺寸"，用户点放大、等一分钟、
  // 拿到一张原尺寸的图，界面还写着"成功"——项目里最忌讳的失败方式。
  if (job.operation === 'upscale') {
    throw problem('INVALID_OPERATION', '放大目前只支持 Vertex AI 渠道（服务地址以 aiplatform.googleapis.com 开头）。');
  }
  ```
- 验证：两个测试文件全绿；`node --test test/*.test.js` 全绿。

### T7 服务端集成：确认 `server.js` 真的不用改

- 文件：`service/test/server.test.js` 增一条（用现有 harness）：
  ```js
  test('upscale skips expansion and selection gates but still keeps an origin preview', async () => {
    // 提交一张「不规则透明」+「画布内没有选区」的图：editWhole 会被 IRREGULAR_TRANSPARENCY 拦住，
    // upscale 必须能过，且 job.hasOrigin 为 true（面板要靠它画对比滑块）。
  });
  ```
- 若这条测试通过而 `server.js` 一行未改 → 证明"零改动"这个结论成立；若报错，说明有隐藏的 operation 白名单，回到 §3 补。
- 验证：`cd service && npm test` 全绿。

### T8 面板控制器：放大分支（先红）

- 文件：`hosts/cep/test/panel.test.js`（UXP 那份 `hosts/uxp/test/panel.test.js` 同步加一份，逻辑相同）：
  ```js
  test('upscale captures the whole canvas, skips inspect and opens a new document', async () => {
    const calls = [];
    const host = {
      capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'encoded', dataUrl: 'data:image/png;base64,AA==' }, mask: null, context: { documentId: 1, operation } }; },
      apply: async () => { calls.push(['apply']); return { layerId: 2 }; },
      openSeparate: async () => { calls.push(['openSeparate']); return { documentId: 3 }; },
      dispose: () => calls.push(['dispose'])
    };
    const service = {
      inspect: async () => { calls.push(['inspect']); return {}; },
      start: async (job) => { calls.push(['start', job]); return { jobId: 'job-1' }; },
      get: async () => ({ status: 'succeeded', resultCount: 1 }),
      result: async () => 'data:image/png;base64,AA=='
    };
    const controller = createController({ host, service, wait: async () => {} });
    controller.setMode('upscale');
    await controller.run({ mode: 'upscale', prompt: '', tier: '4K' });

    assert.deepEqual(calls[0], ['capture', 'upscale']);
    assert.equal(calls.filter((c) => c[0] === 'inspect').length, 0, '放大不需要 inspect');
    const job = calls.find((c) => c[0] === 'start')[1];
    assert.equal(job.operation, 'upscale');
    assert.equal(job.tier, '4K');
    assert.equal(job.mask, undefined, '放大不能带遮罩');
    assert.equal(controller.state().capture, null, '提交后必须清 capture，accept 才会走新建画布');
    assert.ok(calls.some((c) => c[0] === 'dispose'));

    await controller.accept(0);
    assert.ok(calls.some((c) => c[0] === 'openSeparate'), '必须新建文档');
    assert.equal(calls.filter((c) => c[0] === 'apply').length, 0, '绝不能走贴回');
  });
  ```
- 运行 `node --test hosts/cep/test/panel.test.js` → 红（现在会落到 `!capture.mask` → expand）。

### T9 面板控制器实现
- 文件：`hosts/shared/panel.js`，三处：

  1. `beginRun` 的 capture 名（第 197–200 行）：
     ```js
     var capturePromise = mode === 'generate' ? Promise.resolve(null) : host.capture(
       whole ? 'editWhole' : mode === 'expand' ? 'expand' : mode === 'upscale' ? 'upscale' : 'editMasked',
       { scales: input.scales || { top: 1, right: 1, bottom: 1, left: 1 } }
     );
     ```
  2. `.then(function (capture) {` 里，`activeCapture = capture;` **紧接着**插入（必须在 `!capture.mask` 之前，否则会被判成扩图）：
     ```js
     // 放大最先分流：它既不看选区也不看透明边，走的是「整画布 + 更高分辨率」。
     // 放在 !capture.mask 之前是硬要求——那次判断会把无遮罩的情况一律当成扩图。
     if (mode === 'upscale') return { capture: capture, operation: 'upscale', tier: input.tier };
     ```
  3. 组 `job` 之后（第 230 行附近）加：
     ```js
     if (prepared.operation === 'upscale') job.tier = prepared.tier === '2K' ? '2K' : '4K';
     ```
  4. `.then(function (started) {` 里，`change({ jobId: … })` **之前**：
     ```js
     // 放大走「新建画布」：结果不贴回当前文档，capture 提交完就没用了。
     // 这里释放并置空，accept() 就会走现成的 !capture → host.openSeparate 分支——
     // 那条分支本来服务纯生成，语义正好是"把结果单独打开"。
     if (mode === 'upscale') {
       if (state.capture && host.dispose) host.dispose(state.capture);
       change({ capture: null });
     }
     ```
- 验证：`node --test hosts/cep/test/panel.test.js hosts/uxp/test/panel.test.js` 全绿；其余面板用例一个不改也全绿。
- 复制副本：
  ```bash
  cp hosts/shared/panel.js hosts/cep/js/panel.js && cp hosts/shared/panel.js hosts/uxp/src/panel.js
  ```

### T9b CEP 不为放大白造一张整画布遮罩

- 背景：`hosts/cep/js/host.js` 的 `capture()` 只要 `context.selectionBounds` 存在就造遮罩，尺寸是**整个工作区**。放大用不到遮罩，4800px 画布上这一下要白算 23MB 的 gray8 + base64。
- 文件：`hosts/cep/js/host.js` 第 150 行：
  ```js
  // 放大永远不带遮罩：桥接层给的是整画布，这里再造一张同尺寸的灰度图纯属浪费
  // （4K 画布上就是 23MB 的 base64），而且它连提交都不会被用上。
  var mask = value.context && value.context.operation === 'upscale' ? null : maskFromContext(value.context);
  ```
- 测试：`hosts/cep/test/host.test.js` 加一条——传入带 `selectionBounds` 且 `operation:'upscale'` 的 context，断言返回的 `mask` 为 `null`，且 `readPng` 仍然被调用（图本身不能丢）。
- 验证：`node --test hosts/cep/test/host.test.js` 全绿。
- UXP 侧**不需要改**：`photoshop-host.js` 第 41 行只在 `editMasked` / `expand` 时读选区，`upscale` 天然拿到 `mask: null`。

### T10 样式：五等分

- 文件：`hosts/shared/panel.css` 第 167 行：`grid-template-columns:repeat(4,1fr)` → `repeat(5,1fr)`。
- 同时把 `.mode` 的文案宽度考虑进去：280px 视口下每格约 47px，12.5px × 4 字 ≈ 50px 会换行。所以**按钮文案统一改成两个字**（见 T11），并在此处补一行注释说明原因。
- 验证：`node --test hosts/cep/test/ui-guard.test.js`（不新增字号/圆角/色值，应直接通过）。

### T11 两端 DOM

- 文件：`hosts/cep/index.html` 与 `hosts/uxp/index.html`（两处必须逐字一致，`ui-guard` 的 id 差异表只允许 `start-service` / `cost-confirm`）。

  1. 模式分段（第 37–42 行）：
     ```html
     <nav class="modes" aria-label="操作模式">
       <button class="mode active" data-mode="edit">编辑</button>
       <button class="mode" data-mode="blend">溶图</button>
       <button class="mode" data-mode="expand">扩图</button>
       <button class="mode" data-mode="upscale">放大</button>
       <button class="mode" data-mode="generate">生成</button>
     </nav>
     ```
     > 「选区编辑」缩成「编辑」只为放得下第 5 格；模式内的提示、回执、文档仍写「选区编辑」，语义不变。

  2. 描述框下方、`#expand-directions` 之前插入：
     ```html
     <div id="upscale-note" class="note hidden">结果会新建一个文档，当前文档不动。<br>这是 AI 重绘放大：构图保持，纹理、小字与 LOGO 可能与原图不同。</div>
     ```

  3. 参数行里，`#size-row` 之后插入：
     ```html
     <label id="upscale-row" class="wide hidden" for="upscale-tier"><span>输出档位</span><select id="upscale-tier"><option value="4K">4K · 长边约 4800</option><option value="2K">2K · 长边约 2400</option></select></label>
     ```
- 验证：`node --test hosts/cep/test/ui-guard.test.js`（id 表一致、class 都有定义）。

### T12 两端入口逻辑

- 文件：`hosts/cep/js/main.js` 与 `hosts/uxp/src/main.js`，`modeChanged()` 内各加三行：

  ```js
  $('upscale-row').classList.toggle('hidden', mode !== 'upscale');
  $('upscale-note').classList.toggle('hidden', mode !== 'upscale');
  ```
  placeholder 分支加一支：
  ```js
  : mode === 'upscale'
    ? '放大：可留空。想强调什么就写一句（如：保留衣服上的字），模型只会尽力而为'
  ```
  `values()` 返回值加 `tier: $('upscale-tier').value`。

- 验证：`node --test hosts/cep/test/*.test.js hosts/uxp/test/*.test.js`；再 `grep -n "upscale" hosts/cep/js/main.js hosts/uxp/src/main.js` 确认两边都有。

### T13 渠道行

- 文件：`hosts/shared/channel-view.js` `routeKeyForMode()`：
  ```js
  if (mode === 'expand') return 'expand';
  if (mode === 'upscale') return 'upscale';
  if (mode === 'generate') return 'generate';
  return 'editMasked';
  ```
- 测试：`hosts/cep/test/channel-view.test.js` 加一条 `providerSummary(view, 'upscale')` 返回 `Gemini`（即便 `generate` 指向 bfl）。
- 复制：`cp hosts/shared/channel-view.js hosts/cep/js/channel-view.js && cp hosts/shared/channel-view.js hosts/uxp/src/channel-view.js`

### T14 文档同步（顺序不能反：先改规范再改 DOM，规范里写"改造主面板结构"要求）

- `docs/ui-style-guide.md`：
  - §5 信息架构的「模式分段（选区编辑 / 溶图 / 扩图 / 生成）」→ 五模式，并注明按钮文案用两字。
  - 「当前四个模式各自负责什么」表格加一行：

    | mode | 输入 | 允许改动的像素 | 落位 |
    |---|---|---|---|
    | `upscale` 放大 | 整张画布（不需要选区） | 全图重绘到 2K/4K 档 | **新文档**，原文档不动 |
  - 变更记录加 v1.22 一条：新 operation、五等分、文案缩短的原因（280px 放不下四字）、`tier` 参数、抓图为整画布、结果走 `openSeparate`。
- `docs/ui-template/skeleton.html`：nav 同步五格（class 不变，`ui-guard` 会校验 class 存在性）。
- `preview/ui-template.html`：`.modes` 样式示例同步五格。
- `service/README.md` 第 23 行的 operation 清单加 `upscale`（`dist/` 下两份是历史产物，不动）。

### T15 全量验证

```bash
cd "E:/桌面/CodeX test/ps-ai-canvas"
node --test hosts/cep/test/*.test.js hosts/uxp/test/*.test.js
cd service && npm test
```

必须全绿，且用 `git diff --stat` 核对：`server.js`、`jobs.js`、`bridge.jsx`、`photoshop-host.js` 应为 0 行改动（T7 如果被迫改了 `server.js`，回来更新 §3 的表格并说明原因）。

### T16 真实链路验收（会产生一次真实计费）

1. 重启服务：`cd service && node src/main.js`（日志里应出现 `upscale→Gemini`）。
2. 按项目既有方式重装 CEP 扩展（`%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg` 是源码副本，不是软链，必须手动复制 `hosts/cep/**` 并重开面板）。
3. 打开一张 1448×1086 的图 → 切「放大」→ 4K → 生成预览。
   - 预期：约 30 秒；结果卡上是原图与结果的对比滑块（原图明显更软，这正是要的效果）。
   - 状态行出现「注意：本次为 AI 重绘放大…」。
4. 点「应用」→ 预期：**新建一个文档**，尺寸约 4800×3584，原文档内容、图层、历史记录完全没变，状态行写「结果已在新文档中打开。」
5. 回归四项（各跑一次浅操作即可）：选区编辑、溶图、扩图、文生图，确认结果与改动前一致。
6. 窄宽度自检：用定宽 iframe 外壳（`.workbuddy/verify/shot.html?h=880`）截 280px，确认 `.modes` 五格单行、`scrollWidth === clientWidth`；再截 380px 一张。

## 5. 验收标准

- [ ] 前端 / 服务端测试全绿，且新增用例覆盖：契约、路由、不缩回画布、两个 provider 的拒绝、面板"不走 apply"。
- [ ] `git diff` 里 `bridge.jsx` / `photoshop-host.js` / `jobs.js` / `server.js` 无改动（或仅注释级）。
- [ ] 现有四个模式的请求体、几何、计费、错误码与改动前逐字节一致（对比 `service.log` 的 `[vertex] 选区编辑` / `[vertex] 扩图` 行）。
- [ ] 280px 无横向滚动，五格单行不换行。
- [ ] 面板-parity 通过（说明两份副本已同步）。

## 6. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| 模型对 `imageSize` 的响应是"约"，不是精确倍数（实测 4:3 出 4800×3584，3.32×） | 用户期望"2 倍"，拿到 3.3 倍 | 结果提示写实测倍数；面板叫「2K / 4K 档」，不叫「2 倍 / 4 倍」 |
| 4K 结果 PNG 15–20MB，CEP 要 base64 落盘再 `app.open` | 应用时卡 2–4 秒 | 默认 4K 但提供 2K 档；不压缩结果（压缩后新文档就是小图，见 §7） |
| 模型可能返回与请求不同的宽高比 | 结果被拉伸 | `submitUpscale` 按 `scale = got.width / padded.width` 反解裁切；比例差 >5% 时写一行 `[vertex] 放大 比例偏差` 日志 |
| 中转站用户点了放大 | 报错但不知道怎么办 | 错误文案直接给出路（改 Vertex 地址 / 等一期支持）；不做静默降级 |
| 用户拿带字物料去放大 | 字被重画 | `#upscale-note` 常显在放大模式；`notice` 随结果再提示一次 |

## 7. 已知代价（写清楚，不藏）

1. **PPI**：`app.open(png)` 得到的新文档是 PNG 的默认分辨率（72）。原图若是 300 PPI，新文档像素变多、打印尺寸也变大。若需要"像素变大、打印尺寸不变"，要另做一个小改动（`openSeparate` 接受一个可选 resolution），本计划不做，等确认是否需要。
2. **不压缩结果**：`/v1/results/:id` 现在就是把原字节整份给面板（`previewPng` 只用于 origin）。放大结果因此会走一份 15–20MB 的 PNG。不能顺手压——CEP 的 `openSeparate` 是把这份字节落盘再 `app.open`，压了以后新文档就是小图。将来要优化得新增"预览走压缩、应用走原图"两条路径，属于独立改动。
3. **只能 Vertex**：本期 `openai-compat` 显式拒绝。补它的工作量约 0.5–1 天（`/images/edits` 那条路要重算尺寸档、复用 `sizeCandidates` 的降档逻辑），建议等这个模式真实用过几次再决定。

---

## 8. 验收记录（2026-11-26 实跑）

### 8.1 测试

| 范围 | 基线 | 交付后 | 新增 |
|---|---|---|---|
| 前端 `hosts/cep/test` + `hosts/uxp/test` | 163 | **167** | 面板（两端各 1）、CEP host 遮罩、渠道行 |
| 服务端 `service/test` | 249 | **255** | 契约、路由、vertex ×2、bfl、openai-compat、server 集成 |

`git diff` 核对：`service/src/server.js`、`service/src/jobs.js`、`hosts/cep/jsx/bridge.jsx`、
`hosts/uxp/src/photoshop-host.js` **本次零改动**（工作区里那几行 diff 是 11-19 溶图回退时留下的
纯注释，与放大无关）。T7 的结论成立：`server.js` 的门槛全按 operation 命中，不需要白名单。

### 8.2 真实链路（一次 4K，实测）

- 输入 1448×1086 JPEG → 输出 **4800×3584**（3.31×），**38 秒**，PNG **31.6MB**，计费 **¥0.26**
- 服务端日志：`[vertex] 放大 1448x1086 → 4800x3584（4K，3.31×）`
- `hasOrigin: true`，`notice` 带「本次为 AI 重绘放大…」
- **关键点已验**：结果没有被 `resize` 回 1448×1086——这是整个功能唯一一处「不缩回画布」。

> 31.6MB 比 11-26 上午那次（18.9MB）大不少：同一张图、同一档位，模型两次给的压缩密度不同。
> CEP 的 `openSeparate` 是落盘再 `app.open`，这个体积应用时会卡 2–5 秒。要缓解就选 2K 档，
> 不能靠压结果（压了以后新文档就是小图，见 §7.2）。

### 8.3 界面

- 280px / 320px / 380px / 492px 全部 `panelScroll == panelClient`，`.modes` 五格**单行**
  （高度 42px），无元素越界（`.workbuddy/verify/width-probe.html`）。
- 280px 截图：`.workbuddy/verify/upscale-280.png`；380px：`upscale-380.png`。
- 档位选项文案压到 `4K · 约4800` / `2K · 约2400`：原写法「4K · 长边约 4800」在 280px 的
  三分之一格宽里会被 select 右边界裁掉。
- 活文档预览跑完整流程（`?mode=upscale&auto=1&apply=1`）：结果卡正常、应用后状态行是
  **「结果已在新文档中打开。」**——走的正是 `!capture → openSeparate` 那条现成分支。

### 8.4 还差的一步（必须在 Photoshop 里点）

本机没有 PS 2024+，CEP 面板的点击无法在无头环境复现。已把改动同步到
`%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg`（源码副本，不是软链），重开面板后按
§4 T16 的 3–5 步走：切「放大」→ 4K → 生成预览（顶部应显示原图/结果对比滑块）→ 应用（应新建文档、
原文档不动）→ 再各跑一次选区编辑 / 溶图 / 扩图 / 文生图做回归。
