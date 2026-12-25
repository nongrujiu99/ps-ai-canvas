const test = require('node:test');
const assert = require('node:assert/strict');
const { createHost } = require('../src/photoshop-host');

function scene({ mode = 'RGB', depth = 'EIGHT', selection = { left: 0, top: 0, right: 2, bottom: 2 }, trim = false } = {}) {
  const calls = [];
  let disposed = 0;
  const doc = { id: 7, width: 2, height: 2, mode, bitsPerChannel: depth, activeHistoryState: { id: 9 }, selection: { bounds: selection }, colorProfileName: 'sRGB IEC61966-2.1', createPixelLayer: async () => ({ id: 55, delete: () => calls.push('delete') }) };
  const image = (bytes, width, height, components) => ({ width, height, components, getData: async () => Uint8Array.from(bytes), dispose: () => { disposed++; } });
  const imaging = {
    getPixels: async (args) => { calls.push(['getPixels', args.colorProfile]); return { sourceBounds: trim ? { left: 1, top: 0, right: 2, bottom: 2 } : { left: 0, top: 0, right: 2, bottom: 2 }, imageData: trim ? image([11, 22, 33, 255, 44, 55, 66, 255], 1, 2, 4) : image(Array(16).fill(255), 2, 2, 4) }; },
    getSelection: async () => ({ sourceBounds: { left: 0, top: 0, right: 2, bottom: 2 }, imageData: image([0, 80, 128, 255], 2, 2, 1) }),
    createImageDataFromBuffer: async (data, options) => { calls.push(['create', options.components, [...data]]); return image([], options.width, options.height, options.components); },
    putPixels: async (args) => calls.push(['pixels', args.layerID]),
    putLayerMask: async (args) => calls.push(['mask', args.layerID]),
  };
  const app = { activeDocument: doc, documents: [doc] };
  const core = { executeAsModal: async (fn) => fn() };
  const action = { batchPlay: async () => calls.push('make-mask') };
  const constants = { DocumentMode: { RGB: 'RGB' }, BitsPerChannelType: { EIGHT: 'EIGHT' } };
  return { calls, doc, app, imaging, core, action, constants, get disposed() { return disposed; } };
}

test('capture preserves full RGBA canvas, grayscale feather and disposes Photoshop buffers', async () => {
  const s = scene({ trim: true });
  const host = createHost(s);
  const capture = await host.capture('editMasked');
  assert.equal(capture.context.documentId, 7);
  assert.equal(capture.image.kind, 'rgba');
  const rgba = Buffer.from(capture.image.dataBase64, 'base64');
  assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 0]);
  assert.deepEqual([...rgba.slice(4, 8)], [11, 22, 33, 255]);
  assert.deepEqual([...Buffer.from(capture.mask.dataBase64, 'base64')], [0, 80, 128, 255]);
  assert.equal(s.disposed, 2);
  assert.deepEqual(s.calls[0], ['getPixels', 'sRGB IEC61966-2.1']);
});

test('unsupported color mode or depth and absent selection fail before image access', async () => {
  for (const options of [{ mode: 'CMYK' }, { depth: 'SIXTEEN' }, { selection: null }]) {
    const s = scene(options);
    await assert.rejects(createHost(s).capture('editMasked'));
    assert.equal(s.disposed, 0);
  }
});

test('accepted masked result creates new layer, preserves gray feather and disposes import buffers', async () => {
  const s = scene();
  const host = createHost(s);
  const capture = await host.capture('editMasked');
  const raw = { data: Uint8Array.from(Array(16).fill(255)), width: 2, height: 2 };
  const result = await host.apply(raw, capture);
  assert.equal(result.layerId, 55);
  assert.deepEqual(s.calls.filter((c) => Array.isArray(c) && c[0] === 'create').map((c) => c[1]), [4, 1]);
  assert.deepEqual(s.calls.find((c) => Array.isArray(c) && c[0] === 'create' && c[1] === 1)[2], [0, 80, 128, 255]);
  assert.ok(s.calls.includes('make-mask'));
  assert.equal(s.disposed, 4);
});

test('changed active document rejects application before creating a layer', async () => {
  const s = scene();
  const host = createHost(s);
  const capture = await host.capture('editMasked');
  s.app.activeDocument = { ...s.doc, id: 8 };
  await assert.rejects(host.apply({ data: new Uint8Array(16), width: 2, height: 2 }, capture), { code: 'STALE_DOCUMENT' });
  assert.equal(s.calls.filter((call) => Array.isArray(call) && ['create', 'pixels', 'mask'].includes(call[0])).length, 0);
});

// 溶图的结果在影响区外已经逐像素等于原图，再套一个矩形选区蒙版只会把刚画出来的
// 投影裁掉。所以 mask 要回给服务端（它靠选区算影响区），但不能进 apply。
test('blend is just a masked edit: mask goes to the server and the layer is masked the same way', async () => {
  // 2026-11-19 回退：溶图不再有独立链路，面板对它发的就是 editMasked。
  // 这条守的是「溶图必须和选区编辑一像素不差」——mask 回给服务端，selectionRaw 进 apply 建蒙版。
  const s = scene();
  const host = createHost(s);
  const capture = await host.capture('editMasked');
  assert.ok(capture.mask, '服务端要用 mask 才知道改哪块');
  assert.ok(capture.selectionRaw, 'selectionRaw 进 apply 才会按选区贴回');
  const raw = { data: Uint8Array.from(Array(16).fill(255)), width: 2, height: 2 };
  const result = await host.apply(raw, capture);
  assert.equal(result.layerName, 'AI 图像工坊 选区编辑');
});

test('text generation opens a new document and removes it if pixel placement fails', async () => {
  const s = scene();
  s.app.createDocument = async (options) => {
    s.calls.push(['document', options.width, options.height]);
    return { id: 88, width: options.width, height: options.height, createPixelLayer: async () => ({ id: 56, delete: () => s.calls.push('delete-layer') }), closeWithoutSaving: () => s.calls.push('close-document') };
  };
  s.constants.NewDocumentMode = { RGB: 'RGB' };
  s.constants.DocumentFill = { TRANSPARENT: 'TRANSPARENT' };
  const host = createHost(s);
  const raw = { data: new Uint8Array(16), width: 2, height: 2 };
  assert.deepEqual(await host.openSeparate(raw), { documentId: 88 });
  assert.deepEqual(s.calls[0], ['document', 2, 2]);
  s.imaging.putPixels = async () => { throw new Error('pixels failed'); };
  await assert.rejects(host.openSeparate(raw), /pixels failed/);
  assert.ok(s.calls.includes('delete-layer'));
  assert.ok(s.calls.includes('close-document'));
});

test('cropped edit result is placed at its original document offset', async () => {
  const s = scene();
  s.imaging.putPixels = async (args) => s.calls.push(['pixels-offset', args.targetBounds]);
  const capture = { context: { documentId: 7, historyId: 9, width: 2, height: 2, operation: 'editMasked', workArea: { left: 1, top: 1, right: 2, bottom: 2 } }, selectionRaw: Uint8Array.from([0, 255, 0, 0]) };
  await createHost(s).apply({ data: new Uint8Array(4), width: 1, height: 1 }, capture);
  assert.deepEqual(s.calls.find((call) => Array.isArray(call) && call[0] === 'pixels-offset')[1], { left: 1, top: 1 });
});

test('accepted slider expansion grows the PSD in the requested directions and masks the original', async () => {
  const s = scene({ selection: null });
  s.doc.resizeCanvas = async (width, height, anchor) => { s.calls.push(['resize', width, height, anchor]); s.doc.width = width; s.doc.height = height; };
  s.constants.AnchorPosition = { TOPLEFT: 'top-left', BOTTOMRIGHT: 'bottom-right' };
  const capture = { context: { documentId: 7, historyId: 9, width: 2, height: 2, operation: 'expand', scales: { left: 1.5, right: 1.5, top: 1, bottom: 1 } }, selectionRaw: null };
  const result = await createHost(s).apply({ data: new Uint8Array(4 * 2 * 4), width: 4, height: 2 }, capture);
  assert.equal(result.layerId, 55);
  assert.deepEqual(s.calls.filter((call) => Array.isArray(call) && call[0] === 'resize'), [['resize', 3, 2, 'bottom-right'], ['resize', 4, 2, 'top-left']]);
  assert.deepEqual(s.calls.find((call) => Array.isArray(call) && call[0] === 'create' && call[1] === 1)[2], [255, 0, 0, 255, 255, 0, 0, 255]);
});

test('large PSD capture sends only the selected work area and records its offset', async () => {
  const s = scene({ selection: { left: 4200, top: 100, right: 4300, bottom: 200 } });
  s.doc.width = 5000;
  s.doc.height = 512;
  const pixel = (values, components) => ({ width: 1, height: 1, components, getData: async () => Uint8Array.from(values), dispose() {} });
  s.imaging.getPixels = async (args) => { s.calls.push(['bounds', args.sourceBounds]); return { sourceBounds: { left: 4200, top: 100 }, imageData: pixel([10, 20, 30, 255], 4) }; };
  s.imaging.getSelection = async () => ({ sourceBounds: { left: 4200, top: 100 }, imageData: pixel([255], 1) });
  const capture = await createHost(s).capture('editMasked');
  assert.equal(capture.image.width, 612);
  assert.equal(capture.image.height, 512);
  assert.deepEqual(s.calls.find((call) => Array.isArray(call) && call[0] === 'bounds')[1], capture.context.workArea);
  assert.equal(capture.mask.width, 612);
  assert.equal(capture.selectionRaw.length, 5000 * 512);
});

test('capture refuses a document changed between asynchronous pixel reads', async () => {
  const s = scene();
  const original = s.imaging.getSelection;
  s.imaging.getSelection = async (...args) => {
    const result = await original(...args);
    s.doc.selection = { bounds: { left: 0, top: 0, right: 1, bottom: 1 } };
    return result;
  };
  await assert.rejects(createHost(s).capture('editMasked'), { code: 'STALE_DOCUMENT' });
});

test('a new history state from switching layers does not invalidate the result', async () => {
  // 历史记录 id 每切一次图层就会多一条。拿它判断「文档变了」会让等待期间
  // 的普通操作全部变成 STALE_DOCUMENT，结果被迫另开文档——CEP 侧踩过这个坑。
  const s = scene();
  const host = createHost(s);
  const capture = await host.capture('editMasked');
  s.doc.activeHistoryState = { id: 99 };
  const result = await host.apply({ data: Uint8Array.from(Array(16).fill(255)), width: 2, height: 2 }, capture);
  assert.equal(result.layerId, 55);
});

test('context carries the active layer bounds used to derive expansion scales', async () => {
  const s = scene();
  s.doc.activeLayers = [{ id: 1, bounds: { left: 10, top: 20, right: 90, bottom: 120 } }];
  const ctx = await createHost(s).inspect();
  assert.deepEqual(ctx.layerBounds, { left: 10, top: 20, right: 90, bottom: 120 });
});

test('apply accepts a lazy preview and resolves raw pixels itself', async () => {
  const s = scene();
  const host = createHost(s);
  const capture = await host.capture('editMasked');
  const preview = { preview: 'data:image/png;base64,AA==', loadRaw: async () => ({ data: Uint8Array.from(Array(16).fill(255)), width: 2, height: 2 }) };
  const result = await host.apply(preview, capture);
  assert.equal(result.layerId, 55);
});

// ── applyLayers：拆层一次成 N 层（T12）─────────────────────────────────────
// 和 CEP 一样的两条硬要求：① 失败时删掉已建的层（不留半个图层栈）；
// ② 全部在一个 executeAsModal 里完成，用户按一次撤销就能回到原样。
test('applyLayers 在一个 modal 里创建 N 个带序号的图层', async () => {
  const s = scene();
  const host = createHost(s);
  const capture = await host.capture('decompose');
  let modals = 0;
  s.core.executeAsModal = async (fn) => { modals++; return fn(); };
  let seq = 0;
  s.doc.createPixelLayer = async (args) => {
    const layer = { id: 70 + seq, name: args.name, deleted: false, delete() { layer.deleted = true; } };
    seq++;
    s.calls.push(['name', args.name]);
    return layer;
  };
  const raw = () => ({ data: Uint8Array.from(Array(16).fill(255)), width: 2, height: 2 });
  const result = await host.applyLayers([raw(), raw(), raw()], capture);

  assert.equal(modals, 1, '三层必须在同一次 modal 里铺完');
  assert.equal(result.layers.length, 3);
  assert.deepEqual(result.layers.map((l) => l.layerName), ['AI 图像工坊 分层 1', 'AI 图像工坊 分层 2', 'AI 图像工坊 分层 3']);
  assert.equal(result.separate, true);
});

test('applyLayers 中途失败时把已经建好的层删掉', async () => {
  const s = scene();
  const host = createHost(s);
  const capture = await host.capture('decompose');
  let seq = 0;
  const created = [];
  s.doc.createPixelLayer = async () => { const layer = { id: 70 + seq, delete() { layer.deleted = true; } }; seq++; created.push(layer); return layer; };
  let puts = 0;
  s.imaging.putPixels = async () => { puts++; if (puts === 2) throw new Error('Photoshop 忙'); };
  const raw = () => ({ data: Uint8Array.from(Array(16).fill(255)), width: 2, height: 2 });
  await assert.rejects(host.applyLayers([raw(), raw(), raw()], capture), /忙/);
  assert.equal(created.length, 2, '第二层失败时只建了两层');
  assert.equal(created.filter((layer) => !layer.deleted).length, 0, '建好的层必须删干净，不能留半个图层栈');
});

test('applyTextLayers 在一个 modal 里创建无字底图与原生 textLayer 并分组', async () => {
  const s = scene({ selection: null });
  let modals = 0;
  s.core.executeAsModal = async (fn) => { modals++; return fn(); };
  const textLayer = { id: 88, bounds: { left: 0, top: 0, right: 1, bottom: 1 }, deleted: false, translate: async (dx, dy) => s.calls.push(['translate', dx, dy]), delete() { textLayer.deleted = true; } };
  s.doc.activeLayers = [textLayer];
  s.doc.createPixelLayer = async (args) => {
    const layer = { id: 70, name: args.name, deleted: false, delete() { layer.deleted = true; } };
    s.calls.push(['pixelLayer', args.name]);
    return layer;
  };
  s.doc.createLayerGroup = async (args) => {
    s.calls.push(['group', args.name, args.fromLayers.length]);
    return { id: 99, name: args.name };
  };
  s.action.batchPlay = async (descs) => {
    const d = descs[0];
    if (d._obj === 'make' && d.using) {
      s.calls.push(['batchPlay', d._obj, d.using.textKey, d.using.name, d.using.textStyleRange.length]);
    } else {
      s.calls.push(['batchPlay', d._obj]);
    }
  };
  const host = createHost(s);
  const capture = await host.capture('extractText');
  const raw = { data: Uint8Array.from(Array(16).fill(255)), width: 2, height: 2 };
  const result = await host.applyTextLayers([raw], [
    {
      text: '重点提示',
      left: 0,
      top: 0,
      right: 2,
      bottom: 2,
      fontSize: 16,
      color: '#333333',
      fontStyle: 'sans',
      fontWeight: 'bold',
      align: 'center',
      angle: 0,
      hasShadow: true,
      spans: [
        { text: '重点', color: '#1F5699', fontWeight: 'bold' },
        { text: '提示', color: '#333333', fontWeight: 'normal' }
      ]
    }
  ], capture);
  assert.equal(modals, 1);
  assert.equal(result.imageCount, 1);
  assert.equal(result.textCount, 1);
  assert.ok(s.calls.some((c) => Array.isArray(c) && c[0] === 'pixelLayer' && c[1] === '无字底图'));
  assert.ok(s.calls.some((c) => Array.isArray(c) && c[0] === 'batchPlay' && c[1] === 'make' && c[2] === '重点提示' && c[4] === 2));
  assert.ok(s.calls.some((c) => Array.isArray(c) && c[0] === 'batchPlay' && c[1] === 'set'));
  assert.ok(s.calls.some((c) => Array.isArray(c) && c[0] === 'group' && c[1] === 'AI 图像工坊 提字分层' && c[2] === 2));
});

test('UXP renameLayerGroups handles top/nested/active, skips locked groups, works on CMYK docs, and wraps apply in single modal', async () => {
  const s = scene({ mode: 'CMYK', depth: 'SIXTEEN' });
  let modals = 0;
  s.core.executeAsModal = async (fn) => { modals++; return fn(); };
  const sub1 = { id: 11, name: '文字', kind: 'GROUP', parent: null, layers: [] };
  const sub2 = { id: 12, name: '背景', kind: 'GROUP', parent: null, layers: [] };
  const g1 = { id: 1, name: '主视觉', kind: 'GROUP', allLocked: false, layers: [sub1, sub2] };
  sub1.parent = g1; sub2.parent = g1;
  const g2 = { id: 2, name: '01_卖点', kind: 'GROUP', allLocked: false, layers: [] };
  const g3 = { id: 3, name: '锁定组', kind: 'GROUP', allLocked: true, layers: [] };
  const normal = { id: 4, name: '普通层', kind: 'NORMAL', parent: g1 };
  s.doc.layers = [g1, g2, g3];
  s.doc.activeLayers = [normal];
  s.constants.LayerKind = { GROUP: 'GROUP' };

  const host = createHost(s);
  const dry = await host.renameLayerGroups({ scope: 'top', direction: 'top_down', format: 'underscore', digits: 'auto', startIndex: 1, stripExisting: true, dryRun: true });
  assert.equal(dry.renamed, 2);
  assert.equal(dry.skippedLocked, 1);
  assert.equal(modals, 0);
  assert.equal(g1.name, '主视觉');

  const applied = await host.renameLayerGroups({ scope: 'top', direction: 'top_down', format: 'underscore', digits: 'auto', startIndex: 1, stripExisting: true, dryRun: false });
  assert.equal(applied.renamed, 2);
  assert.equal(modals, 1);
  assert.equal(g1.name, '01_主视觉');
  assert.equal(g2.name, '02_卖点');
  assert.equal(g3.name, '锁定组');

  const activeRes = await host.renameLayerGroups({ scope: 'active', direction: 'bottom_up', format: 'dash', digits: '2', startIndex: 1, stripExisting: true, dryRun: false });
  assert.equal(activeRes.renamed, 2);
  assert.equal(sub2.name, '01-背景');
  assert.equal(sub1.name, '02-文字');

  s.doc.activeLayers = [{ id: 99, name: '顶层普通层', kind: 'NORMAL', parent: s.doc }];
  await assert.rejects(host.renameLayerGroups({ scope: 'active' }), { code: 'NO_ACTIVE_GROUP' });

  const artChild = { id: 201, name: '图层 2 拷贝 3', kind: 'NORMAL' };
  const grpLayer = { id: 200, name: '提字分层 拷贝 24', kind: 'GROUP', layers: [artChild] };
  const bgLayer = { id: 202, name: '背景', kind: 'NORMAL', isBackgroundLayer: true };
  s.doc.layers = [grpLayer, bgLayer];
  const cleanRes = await host.renameLayerGroups({ scope: 'all_layers', format: 'none', stripExisting: false, stripCopy: true, dryRun: false });
  assert.equal(cleanRes.total, 2);
  assert.equal(cleanRes.renamed, 2);
  assert.equal(grpLayer.name, '提字分层');
  assert.equal(artChild.name, '图层 2');
  assert.equal(bgLayer.name, '背景');
});
