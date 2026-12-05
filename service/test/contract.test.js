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

test('generation requires a description and candidate count stays between one and four', () => {
  assert.throws(() => validateJob({ operation: 'generate', prompt: '' }), { code: 'PROMPT_REQUIRED' });
  assert.equal(validateJob({ operation: 'generate', prompt: '白色陶瓷花瓶', size: '1024*1024', n: 4 }).n, 4);
  assert.throws(() => validateJob({ operation: 'generate', prompt: '花瓶', n: 0 }), { code: 'INVALID_COUNT' });
  assert.throws(() => validateJob({ operation: 'generate', prompt: '花瓶', n: 5 }), { code: 'INVALID_COUNT' });
});

test('generation rejects unsupported dimensions before a paid request', () => {
  // 4K 是上限：Gemini 的 imageSize 有这一档，面板也在给，所以契约必须放行。
  assert.equal(validateJob({ operation: 'generate', prompt: '花瓶', size: '4096*4096' }).size, '4096*4096');
  assert.equal(validateJob({ operation: 'generate', prompt: '花瓶', size: '4096*2304' }).size, '4096*2304');
  // 越过 4K 仍然要在付费请求前拦下，别把尺寸问题留给上游报错。
  assert.throws(() => validateJob({ operation: 'generate', prompt: '花瓶', size: '6144*6144' }), { code: 'INVALID_SIZE' });
  assert.throws(() => validateJob({ operation: 'generate', prompt: '花瓶', size: '1024*64' }), { code: 'INVALID_SIZE' });
  assert.throws(() => validateJob({ operation: 'generate', prompt: '花瓶', size: 'abc' }), { code: 'INVALID_SIZE' });
  assert.equal(validateJob({ operation: 'generate', prompt: '花瓶', size: '1280*720' }).size, '1280*720');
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
  assert.match(job.prompt, /放大|分辨率/);
  assert.equal(job.image, image);
  assert.equal(validateJob({ operation: 'upscale', image, tier: '2K' }).tier, '2K');
  assert.throws(() => validateJob({ operation: 'upscale', image, tier: '1K' }), { code: 'INVALID_TIER' });
  assert.throws(() => validateJob({ operation: 'upscale', image, mask }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'upscale', image, scales: { top: 1.2, right: 1, bottom: 1, left: 1 } }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'upscale', image, strength: 0.6 }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'upscale', prompt: '放大' }), { code: 'IMAGE_REQUIRED' });
});
