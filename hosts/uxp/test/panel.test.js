const test = require('node:test');
const assert = require('node:assert/strict');
const { createController } = require('../src/panel');

test('UXP controller previews a result and applies its raw pixels only after acceptance', async () => {
  const raw = { width: 2, height: 2, data: new Uint8Array(16) };
  const result = { preview: 'data:image/png;base64,AA==', loadRaw: async () => raw };
  let applied = null;
  const host = { capture: async () => ({ image: { kind: 'rgba' }, mask: { kind: 'gray8' }, context: {} }), apply: async (preview) => { applied = preview; return { layerId: 3 }; } };
  const service = { inspect: async () => ({ selectionKind: 'inside' }), start: async () => ({ jobId: 'id' }), get: async () => ({ status: 'succeeded', resultCount: 1 }), result: async () => result };
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'edit' });
  assert.equal(applied, null);
  assert.equal(controller.state().previews[0].preview, result.preview);
  await controller.accept(0);
  // 控制器不解释预览结构，原样交给 host；host 在应用时再按需取 RGBA。
  assert.equal(applied, result);
  assert.deepEqual(await applied.loadRaw(), raw);
});

test('stopping a running job keeps late poll results out of the preview', async () => {
  let finishPoll;
  const host = { capture: async () => ({ image: { kind: 'rgba' }, mask: { kind: 'gray8' }, context: {} }), openSeparate: async () => ({}) };
  const service = {
    inspect: async () => ({ selectionKind: 'inside' }),
    start: async () => ({ jobId: 'id' }),
    get: () => new Promise((resolve) => { finishPoll = resolve; }),
    cancel: async () => ({ status: 'cancelled' }),
  };
  const controller = createController({ host, service, wait: async () => {} });
  const running = controller.run({ mode: 'edit' });
  while (!finishPoll) await new Promise((resolve) => setImmediate(resolve));
  await controller.cancel();
  finishPoll({ status: 'succeeded', resultCount: 1 });
  await running;
  assert.equal(controller.state().status, 'cancelled');
  assert.deepEqual(controller.state().previews, []);
});

function expandScene(inspection, withMask = false) {
  const calls = [];
  let disposed = 0;
  const host = {
    capture: async (operation) => {
      calls.push(['capture', operation]);
      return {
        image: { kind: 'rgba', width: 2000, height: 2560, dataBase64: '' },
        mask: withMask ? { kind: 'gray8', width: 2000, height: 2560, dataBase64: '' } : null,
        // UXP 现在也会把活动图层范围带进 context——扩图靠它算「原图在画布里的位置」。
        context: { documentId: 1, operation, layerBounds: { left: 0, top: 0, right: 2000, bottom: 2560 } }
      };
    },
    dispose: () => { disposed++; },
    apply: async () => ({ layerId: 2 }),
    openSeparate: async () => ({ documentId: 3 }),
  };
  const service = {
    inspect: async () => inspection,
    start: async (job) => { calls.push(['start', job]); return { jobId: 'job-1' }; },
    get: async () => ({ status: 'succeeded', resultCount: 0 }),
    result: async () => ({ preview: 'data:image/png;base64,AA==' }),
    cancel: async () => ({ status: 'cancelled' }),
  };
  return { calls, host, service, disposed: () => disposed };
}

test('UXP expansion reuses the scales derived from the canvas and sends the layer bounds', async () => {
  // 这一条是 UXP 以前缺的行为：没有选区时直接拿滑块默认值提交，
  // 服务端照做，生成一张方向错的扩图，全程不报错。
  const { calls, host, service } = expandScene({ selectionKind: 'none', expandScales: { top: 1, right: 1.432, bottom: 1, left: 1 } });
  const controller = createController({ host, service, wait: async () => {} });
  await controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1.5, bottom: 1, left: 1 } });
  const job = calls.find((x) => x[0] === 'start')[1];
  assert.equal(job.scales.right, 1.432);
  assert.deepEqual(job.canvasBounds, { left: 0, top: 0, right: 2000, bottom: 2560 });
  assert.equal(controller.state().appliedScales.right, 1.432);
});

test('UXP expansion points at the transparent area instead of saying "invalid selection"', async () => {
  const { calls, host, service } = expandScene({
    selectionKind: 'inside',
    transparentBounds: { left: 100, top: 0, right: 500, bottom: 2560 },
    selectionBounds: { left: 600, top: 100, right: 700, bottom: 300 }
  }, true);
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1.5, bottom: 1, left: 1 } }),
    (error) => error.code === 'INVALID_SELECTION' && /透明区在 x 100 ~ 500/.test(error.message) && /你的选区在 x 600 ~ 700/.test(error.message));
  assert.equal(calls.filter((x) => x[0] === 'start').length, 0);
});

test('UXP rejects a pixel count typed into a scale field instead of sending it', async () => {
  const { calls, host, service } = expandScene({ selectionKind: 'none' });
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1398, bottom: 1, left: 1 } }),
    (error) => error.code === 'INVALID_SCALE' && /倍率/.test(error.message));
  assert.equal(calls.filter((x) => x[0] === 'start').length, 0);
});

test('UXP releases the temporary capture when a run fails before submitting', async () => {
  const { host, service, disposed } = expandScene({ selectionKind: 'ambiguous' }, true);
  const controller = createController({ host, service, wait: async () => {} });
  await assert.rejects(controller.run({ mode: 'expand', prompt: '', scales: { top: 1, right: 1.5, bottom: 1, left: 1 } }));
  assert.equal(disposed(), 1);
});

// 放大在 UXP 侧同样是「整画布 → 新文档」。UXP 的 host 没有 dispose（像素由 GC 处理），
// 所以这里只钉两条：不带 mask、accept 走 openSeparate。
test('upscale on UXP opens the result as a new document', async () => {
  const calls = [];
  const result = { preview: 'data:image/png;base64,AA==', loadRaw: async () => ({ width: 2, height: 2, data: new Uint8Array(16) }) };
  const host = {
    capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'rgba' }, mask: null, context: { documentId: 1 } }; },
    apply: async () => { calls.push(['apply']); return { layerId: 3 }; },
    openSeparate: async () => { calls.push(['openSeparate']); return { documentId: 4 }; }
  };
  const service = {
    inspect: async () => { calls.push(['inspect']); return {}; },
    start: async (job) => { calls.push(['start', job]); return { jobId: 'id' }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => result
  };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('upscale');
  await controller.run({ mode: 'upscale', tier: '2K' });
  assert.deepEqual(calls[0], ['capture', 'upscale']);
  assert.equal(calls.find((c) => c[0] === 'start')[1].tier, '2K');
  assert.equal(calls.filter((c) => c[0] === 'inspect').length, 0);
  assert.equal(controller.state().capture, null);
  await controller.accept(0);
  assert.ok(calls.some((c) => c[0] === 'openSeparate'));
  assert.equal(calls.filter((c) => c[0] === 'apply').length, 0);
});

// ── 抠图 / 分层（v1.24，Wave 2）──────────────────────────────
// 与 CEP 侧同一套契约：整画布作业、不需要选区、没有遮罩也不能落成扩图。
test('UXP 抠图抓整画布、不做 inspect，空 mask 也不许落成扩图', async () => {
  const calls = [];
  const result = { preview: 'data:image/png;base64,AA==', loadRaw: async () => ({ width: 2, height: 2, data: new Uint8Array(16) }) };
  const host = {
    capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'rgba' }, mask: null, context: { documentId: 1 } }; },
    apply: async () => { calls.push(['apply']); return { layerId: 5 }; }
  };
  const service = {
    inspect: async () => { calls.push(['inspect']); return {}; },
    start: async (job) => { calls.push(['start', job]); return { jobId: 'id' }; },
    get: async () => ({ status: 'succeeded', resultCount: 1 }),
    result: async () => result
  };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('cutout');
  await controller.run({ mode: 'cutout', prompt: '', quality: 'high' });

  assert.deepEqual(calls[0], ['capture', 'cutout']);
  assert.equal(calls.filter((c) => c[0] === 'inspect').length, 0);
  const job = calls.find((c) => c[0] === 'start')[1];
  assert.equal(job.operation, 'cutout');
  assert.equal(job.mask, undefined);
  assert.equal(job.scales, undefined);
  assert.equal(job.tier, undefined);
  assert.ok(controller.state().capture, '抠图结果贴回原文档，capture 要留着');
});

test('UXP 分层按 N 张取结果，应用时一次铺成 N 层', async () => {
  const calls = [];
  const results = [1, 2, 3].map((i) => ({ preview: 'data:image/png;base64,L' + i, loadRaw: async () => ({ width: 2, height: 2, data: new Uint8Array(16) }) }));
  let n = 0;
  const host = {
    capture: async (operation) => { calls.push(['capture', operation]); return { image: { kind: 'rgba' }, mask: null, context: { documentId: 1 } }; },
    apply: async () => { calls.push(['apply']); return {}; },
    applyLayers: async (list, capture) => { calls.push(['applyLayers', list.length, !!capture]); return { layers: [{}, {}, {}] }; }
  };
  const service = { inspect: async () => ({}), start: async (job) => { calls.push(['start', job]); return { jobId: 'id' }; }, get: async () => ({ status: 'succeeded', resultCount: 3 }), result: async () => results[n++ % 3] };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('decompose');
  await controller.run({ mode: 'decompose', prompt: '', layers: 3 });

  assert.deepEqual(calls[0], ['capture', 'decompose']);
  assert.equal(controller.state().previews.length, 3, 'N 张结果都要取回来');
  await controller.accept(0);
  assert.deepEqual(calls.find((c) => c[0] === 'applyLayers'), ['applyLayers', 3, true]);
  assert.equal(calls.filter((c) => c[0] === 'apply').length, 0, '不能只贴第一层');
  assert.match(controller.state().message, /3 个图层/);
});

test('UXP groupRename 模式纯本地重命名图层组，不调用 service', async () => {
  const calls = [];
  const host = {
    capture: async () => { calls.push('capture'); return {}; },
    renameLayerGroups: async (opts) => {
      calls.push(['rename', opts]);
      return { total: 1, renamed: 1, skippedLocked: 0, unchanged: 0, dryRun: opts.dryRun, items: [{ id: 1, oldName: '首屏', newName: '01_首屏', depth: 0, changed: true, skipped: false }] };
    }
  };
  const service = { start: async () => { calls.push('start'); return {}; } };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('groupRename');
  await controller.run({ mode: 'groupRename', groupScope: 'top', dryRun: false });
  assert.equal(controller.state().status, 'applied');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'rename');

  await controller.run({
    mode: 'groupRename',
    groupAction: 'wrap',
    groupWrapScope: 'selected',
    groupWrapGroup: 'skip',
    groupWrapStripCopy: false,
    groupWrapCollapse: true,
    dryRun: false
  });
  assert.equal(controller.state().status, 'applied');
  assert.equal(calls[1][1].action, 'wrap');
  assert.match(controller.state().message, /分别打组/);

  await controller.run({
    mode: 'groupRename',
    groupAction: 'smart',
    groupSmartScope: 'selected',
    groupSmartExisting: 'skip',
    groupSmartStripCopy: false,
    dryRun: false
  });
  assert.equal(controller.state().status, 'applied');
  assert.equal(calls[2][1].action, 'smart');
  assert.match(controller.state().message, /转为智能对象/);
});

test('UXP artboard 模式纯本地批处理画板，不调用 service', async () => {
  const calls = [];
  const host = {
    capture: async () => { calls.push('capture'); return {}; },
    batchArtboards: async (opts) => {
      calls.push(['artboard', opts]);
      return { total: 1, applied: 1, skippedLocked: 0, skippedEmpty: 0, dryRun: opts.dryRun, items: [{ id: 1, oldName: '主图', newName: '主图', width: 800, height: 800, scale: 1, targetRect: { left: 0, top: 0, right: 800, bottom: 800 }, changed: true, skipped: false, op: 'convert' }] };
    }
  };
  const service = { start: async () => { calls.push('start'); return {}; } };
  const controller = createController({ host, service, wait: async () => {} });
  controller.setMode('artboard');
  await controller.run({ mode: 'artboard', artboardAction: 'convert', dryRun: false });
  assert.equal(controller.state().status, 'applied');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'artboard');
});
