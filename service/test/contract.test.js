const test = require('node:test');
const assert = require('node:assert/strict');
const { validateJob } = require('../src/contract');

const image = { kind: 'encoded', dataUrl: 'data:image/png;base64,aGVsbG8=' };
const mask = { kind: 'gray8', width: 2, height: 2, dataBase64: '/////w==' };

test('masked edit uses one candidate and a natural-fill prompt when the user leaves it blank', () => {
  const job = validateJob({ operation: 'editMasked', image, mask, prompt: '' });
  assert.equal(job.n, 1);
  assert.match(job.prompt, /自然|延伸|背景/);
  assert.equal(job.operation, 'editMasked');
});

test('溶图与选区产品/人像精修留空时保持空串，不被 DEFAULT_FILL_PROMPT 污染', () => {
  const { buildBlendPrompt, BLEND_FIDELITY_PREFIX, BLEND_AUTO_SUFFIX } = require('../src/blend-prompt');
  const blendJob = validateJob({ operation: 'editMasked', image, mask, prompt: '', softMask: true });
  assert.equal(blendJob.prompt, '', '溶图留空不得塞入「延续周围背景」默认句');
  assert.equal(buildBlendPrompt(blendJob.prompt), BLEND_FIDELITY_PREFIX + BLEND_AUTO_SUFFIX, '溶图留空应真正命中自动溶图后缀');

  const retouchJob = validateJob({ operation: 'editMasked', image, mask, prompt: '', retouchStrength: 'texture' });
  assert.equal(retouchJob.prompt, '', '选区产品精修留空不得塞入 DEFAULT_FILL_PROMPT');

  const portraitJob = validateJob({ operation: 'editMasked', image, mask, prompt: '', portraitStrength: 'natural' });
  assert.equal(portraitJob.prompt, '', '选区人像精修留空不得塞入 DEFAULT_FILL_PROMPT');
});

test('whole repaint needs a user description and accepts strength only there', () => {
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '' }), { code: 'PROMPT_REQUIRED' });
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '把天空改成黄昏', strength: 0.7 }).strength, 0.7);
  assert.throws(() => validateJob({ operation: 'editMasked', image, mask, strength: 0.7 }), { code: 'UNSUPPORTED_OPTION' });
});

test('expansion requires a changed direction within the model limit', () => {
  const job = validateJob({ operation: 'expand', image, scales: { top: 1, right: 1.4, bottom: 1, left: 1 } });
  assert.equal(job.scales.right, 1.4);
  assert.match(job.prompt, /延伸|自然/);
  assert.throws(() => validateJob({ operation: 'expand', image, scales: { top: 1, right: 1, bottom: 1, left: 1 } }), { code: 'NO_EXPANSION' });
  assert.throws(() => validateJob({ operation: 'expand', image, scales: { top: 1, right: 2.1, bottom: 1, left: 1 } }), { code: 'INVALID_SCALE' });
});

test('manual transparent-border expansion may supply a mask instead of slider scales', () => {
  const job = validateJob({ operation: 'expand', image, mask, prompt: '' });
  assert.equal(job.mask, mask);
  assert.equal(job.scales, undefined);
  assert.throws(() => validateJob({ operation: 'expand', image, mask, scales: { top: 1, right: 1.4, bottom: 1, left: 1 } }), { code: 'UNSUPPORTED_OPTION' });
});

// 文生图 2026-12-11 下线：面板只留 编辑/溶图/扩图/放大。
// 旧面板还会发 generate，必须明确拒绝——静默改成别的操作会让用户以为点了生成、
// 实际做了别的事；也不能先计费再报错。错误码必须是 INVALID_OPERATION，
// 而不是被「需要当前图像」抢先拦成 IMAGE_REQUIRED（那会误导人去查底图）。
test('generate is no longer an operation and must be rejected explicitly', () => {
  assert.throws(() => validateJob({ operation: 'generate', prompt: '白色陶瓷花瓶' }), { code: 'INVALID_OPERATION' });
  assert.throws(() => validateJob({ operation: 'generate', prompt: '花瓶', size: '1024*1024' }), { code: 'INVALID_OPERATION' });
  assert.throws(() => validateJob({ operation: 'generate', prompt: '花瓶', strength: 0.5, n: 4 }), { code: 'INVALID_OPERATION' });
  assert.throws(() => validateJob({ operation: 'generate' }), { code: 'INVALID_OPERATION' });
});

test('invalid operation and missing source fail before a provider can be called', () => {
  assert.throws(() => validateJob({ operation: 'erase', image }), { code: 'INVALID_OPERATION' });
  assert.throws(() => validateJob({ operation: 'editWhole', prompt: '修改颜色' }), { code: 'IMAGE_REQUIRED' });
  assert.throws(() => validateJob({ operation: 'editMasked', image, prompt: '换成花' }), { code: 'MASK_REQUIRED' });
});

// 溶图在 2026-11-19 回退成「选区编辑 + 提示词模板」，服务端不再认识 blend。
// 旧面板发过来时必须明确拒绝——静默改操作会让用户以为点了溶图、其实做了别的事。
test('blend is no longer an operation and must be rejected explicitly', () => {
  assert.throws(() => validateJob({ operation: 'blend', image, mask, prompt: 'x' }), { code: 'INVALID_OPERATION' });
});

// 放大走的是「整画布 + 更高分辨率」，既没有选区也没有倍率。
// 因此它在契约层就必须拒绝几何参数：收下它们只会让人以为那些参数起了作用。
test('upscale accepts a canvas, defaults to 4K and rejects geometry options', () => {
  const job = validateJob({ operation: 'upscale', image, prompt: '' });
  assert.equal(job.operation, 'upscale');
  assert.equal(job.tier, '4K');
  // 契约**故意不填**放大默认句（v1.24.3）：提示词主体由 upscaleStrength 选模板，
  // 用户描述只是追加句。若这里先填一句，provider 就分不清「没写」和「写得正好一样」。
  assert.equal(job.prompt, '');
  assert.equal(job.upscaleMode, undefined, '没传就留空，由 provider 按 caps 兜底');
  assert.equal(job.upscaleStrength, undefined);
  assert.equal(job.image, image);
  assert.equal(validateJob({ operation: 'upscale', image, tier: '2K' }).tier, '2K');
  assert.throws(() => validateJob({ operation: 'upscale', image, tier: '1K' }), { code: 'INVALID_TIER' });
  assert.throws(() => validateJob({ operation: 'upscale', image, mask }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'upscale', image, scales: { top: 1.2, right: 1, bottom: 1, left: 1 } }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'upscale', image, strength: 0.6 }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'upscale', prompt: '放大' }), { code: 'IMAGE_REQUIRED' });
});

// 质量档（v1.23）：面板参数行里的「快速 / 标准 / 精细」。
// 它落到 provider 的 generationConfig.thinkingConfig.thinkingLevel 上，
// 是真接通的旋钮（实测 MINIMAL 8.7s / MEDIUM 9.9s / HIGH 14.4s）。
// 但只有「让模型改现有画面」的两个操作有意义：放大走 UPSCALE 会忽略思考等级，
// 扩图走 FLUX 完全没有这个概念——收了却不生效比拒掉更糟。
test('quality belongs to masked edit and whole repaint only', () => {
  assert.equal(validateJob({ operation: 'editMasked', image, mask, prompt: '换成花瓶', quality: 'high' }).quality, 'high');
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '改成黄昏', quality: 'minimal' }).quality, 'minimal');
  // 大小写与前后空格不该让请求失败：面板只会发小写，但旧副本/手发请求别 502。
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '改成黄昏', quality: ' HIGH ' }).quality, 'high');
  // 不传就是没这个字段，而不是硬塞一个默认值——默认值属于面板，不属于契约。
  assert.equal('quality' in validateJob({ operation: 'editWhole', image, prompt: '改成黄昏' }), false);
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '改成黄昏', quality: 'low' }), { code: 'INVALID_QUALITY' });
  assert.throws(() => validateJob({ operation: 'upscale', image, quality: 'high' }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'expand', image, scales: { top: 1, right: 1.4, bottom: 1, left: 1 }, quality: 'high' }), { code: 'UNSUPPORTED_OPTION' });
});

// ── Wave 2：抠图与拆层（T12）──────────────────────────────────────────────
// 抠图是「把主体从背景里分离」，不需要选区，也不需要任何可调参数；
// 拆层是「把画面拆成 3~6 个可单独调整的图层」，唯一参数是层数。
test('抠图只吃底图：选区、倍率、档位、修改幅度一律拒绝', () => {
  const job = validateJob({ operation: 'cutout', image, prompt: '' });
  assert.equal(job.operation, 'cutout');
  assert.match(job.prompt, /透明/, '留空时必须给一句「背景透明」的默认描述');
  assert.equal(job.mask, undefined);
  assert.equal(job.n, 1);

  assert.throws(() => validateJob({ operation: 'cutout', image, mask }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'cutout', image, scales: { top: 1, right: 1.4, bottom: 1, left: 1 } }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'cutout', image, tier: '4K' }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'cutout', image, strength: 0.5 }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'cutout' }), { code: 'IMAGE_REQUIRED' });
});

test('拆层的层数在 2~6 之间，且一定有默认值；2 层专拆背景与前景主体', () => {
  const { decomposePrompt } = require('../src/contract');
  assert.equal(validateJob({ operation: 'decompose', image }).layers, 4, '不传就按 4 层');
  assert.equal(validateJob({ operation: 'decompose', image, layers: 2 }).layers, 2);
  assert.equal(validateJob({ operation: 'decompose', image, layers: 3 }).layers, 3);
  assert.equal(validateJob({ operation: 'decompose', image, layers: '6' }).layers, 6, '表单里的字符串也是数字');
  assert.match(decomposePrompt(0, 2, ''), /背景/);
  assert.match(decomposePrompt(1, 2, ''), /前景主体/);
  assert.throws(() => validateJob({ operation: 'decompose', image, layers: 1 }), { code: 'INVALID_LAYERS' });
  assert.throws(() => validateJob({ operation: 'decompose', image, layers: 7 }), { code: 'INVALID_LAYERS' });
  assert.throws(() => validateJob({ operation: 'decompose', image, layers: '很多' }), { code: 'INVALID_LAYERS' });
});

test('拆层与抠图不接受选区与输出档位，但支持质量档；溶图支持 softMask', () => {
  assert.throws(() => validateJob({ operation: 'decompose', image, mask }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'decompose', image, tier: '2K' }), { code: 'UNSUPPORTED_OPTION' });
  assert.equal(validateJob({ operation: 'decompose', image, quality: 'high' }).quality, 'high');
  assert.equal(validateJob({ operation: 'cutout', image, quality: 'minimal' }).quality, 'minimal');
  assert.equal(validateJob({ operation: 'editMasked', image, mask, prompt: 'blend', softMask: true }).softMask, true);
});

// 放大两条路（v1.24.3）：方式决定走超分还是重绘，强度只属于重绘。
// 这一组是「收了却不生效」的守门人——每个被拒的组合都对应一种会让用户误判的写法。
test('upscale 的方式与强度：只属放大、强度只属重绘、非法值明确拒', () => {
  const direct = validateJob({ operation: 'upscale', image, upscaleMode: 'direct' });
  assert.equal(direct.upscaleMode, 'direct');
  assert.equal(direct.upscaleStrength, undefined);

  const redraw = validateJob({ operation: 'upscale', image, upscaleMode: 'redraw', upscaleStrength: 'strong' });
  assert.equal(redraw.upscaleMode, 'redraw');
  assert.equal(redraw.upscaleStrength, 'strong');

  // 只给强度不给方式：不知道走哪条路，猜一个就是替用户做决定。
  assert.throws(() => validateJob({ operation: 'upscale', image, upscaleStrength: 'light' }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'upscale', image, upscaleMode: 'upsample' }), { code: 'INVALID_UPSCALE_MODE' });
  assert.throws(() => validateJob({ operation: 'upscale', image, upscaleMode: 'redraw', upscaleStrength: 'max' }), { code: 'INVALID_UPSCALE_STRENGTH' });
  // 别的操作带上这两个字段：收下不生效比报错更糟。
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', upscaleMode: 'redraw' }), { code: 'UNSUPPORTED_OPTION' });
});

test('referenceImage 与 referenceRole 契约校验', () => {
  const ok = validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'scene', referenceImage: image, referenceRole: 'scene' });
  assert.deepEqual(ok.referenceImage, image);
  assert.equal(ok.referenceRole, 'scene');
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: 'x', referenceImage: image }).referenceRole, 'general');
  assert.throws(() => validateJob({ operation: 'expand', image, scales: { top: 1.2, right: 1, bottom: 1, left: 1 }, referenceImage: image }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', referenceRole: 'style' }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', referenceImage: image, referenceRole: 'bogus' }), { code: 'INVALID_REFERENCE_ROLE' });
});

test('extractText 提字分层契约校验：支持可选选区、quality 与 layerDepth', () => {
  const def = validateJob({ operation: 'extractText', image });
  assert.equal(def.operation, 'extractText');
  assert.equal(def.layerDepth, 'bg_text');
  assert.equal(def.mask, undefined);

  const full = validateJob({ operation: 'extractText', image, mask, layerDepth: 'bg_subject_text', quality: 'high', prompt: '只提主标题' });
  assert.equal(full.layerDepth, 'bg_subject_text');
  assert.equal(full.quality, 'high');
  assert.equal(full.mask, mask);
  assert.equal(full.prompt, '只提主标题');

  assert.throws(() => validateJob({ operation: 'extractText', image, layerDepth: 'invalid' }), { code: 'INVALID_LAYER_DEPTH' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', layerDepth: 'bg_text' }), { code: 'UNSUPPORTED_OPTION' });
});
