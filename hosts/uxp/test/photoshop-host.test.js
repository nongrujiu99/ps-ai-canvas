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

  // 存在 action.batchPlay 时执行改名后应取消全部选中
  const renameBatch = [];
  const hostWithAm = createHost({
    app: s.app,
    imaging: s.imaging,
    core: s.core,
    constants: s.constants,
    action: { async batchPlay(cmds) { renameBatch.push(cmds); return []; } }
  });
  s.doc.layers = [{ id: 301, name: '旧组', kind: 'GROUP', allLocked: false, layers: [] }];
  await hostWithAm.renameLayerGroups({ scope: 'top', format: 'underscore', dryRun: false });
  assert.equal(renameBatch.flat().slice(-1)[0]._obj, 'selectNoLayers');
});

test('UXP batchArtboards supports multi-selection convert by base layer, grid arrange, ungroup cleanup, and single modal', async () => {
  const s = scene({ mode: 'RGB', depth: 'EIGHT' });
  let modals = 0;
  s.core.executeAsModal = async (fn) => { modals++; return fn(); };
  s.constants.LayerKind = { GROUP: 'GROUP' };

  const mkGroup = (id, name, children, locked) => ({
    id,
    name,
    kind: 'GROUP',
    allLocked: !!locked,
    isArtboard: false,
    layers: children,
    get bounds() {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const c of this.layers) {
        left = Math.min(left, c.bounds.left);
        top = Math.min(top, c.bounds.top);
        right = Math.max(right, c.bounds.right);
        bottom = Math.max(bottom, c.bounds.bottom);
      }
      return { left, top, right, bottom };
    },
    translate(dx, dy) {
      for (const c of this.layers) {
        c.bounds = { left: c.bounds.left + dx, top: c.bounds.top + dy, right: c.bounds.right + dx, bottom: c.bounds.bottom + dy };
      }
      if (this.artboardRect) {
        this.artboardRect = {
          left: this.artboardRect.left + dx,
          top: this.artboardRect.top + dy,
          right: this.artboardRect.right + dx,
          bottom: this.artboardRect.bottom + dy
        };
      }
    }
  });

  const g1 = mkGroup(1, '主图_A', [
    { id: 11, name: '外溢装饰', visible: true, bounds: { left: 0, top: 0, right: 900, bottom: 860 } },
    { id: 12, name: '底图', visible: true, bounds: { left: 0, top: 0, right: 800, bottom: 800 } }
  ], false);
  const g2 = mkGroup(2, '主图_B', [
    { id: 21, name: '内容', visible: true, bounds: { left: 1000, top: 0, right: 1600, bottom: 600 } }
  ], false);
  const g3 = mkGroup(3, '锁定组', [
    { id: 31, name: '锁', visible: true, bounds: { left: 0, top: 900, right: 300, bottom: 1200 } }
  ], true);

  s.doc.layers = [g1, g2, g3];
  s.doc.activeLayers = [g1, g2, g3];
  // 测试无 action.batchPlay 时的降级分支（直接验证几何规划、单 modal 与状态更新）
  const host = createHost({ app: s.app, imaging: s.imaging, core: s.core, constants: s.constants });

  const dry = await host.batchArtboards({ action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'grid', cols: 2, gapX: 100, gapY: 100, dryRun: true });
  assert.equal(dry.applied, 2);
  assert.equal(dry.skippedLocked, 1);
  assert.equal(modals, 0);

  const applied = await host.batchArtboards({ action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'grid', cols: 2, gapX: 100, gapY: 100, dryRun: false });
  assert.equal(applied.applied, 2);
  assert.equal(modals, 1);
  assert.equal(g1.isArtboard, true);
  assert.equal(g2.isArtboard, true);
  assert.equal(g3.isArtboard, false);
  assert.deepEqual(g1.artboardRect, { left: 0, top: 0, right: 800, bottom: 800 });
  assert.deepEqual(g2.artboardRect, { left: 900, top: 0, right: 1500, bottom: 600 });

  const ungroup = await host.batchArtboards({ action: 'cleanup', cleanOp: 'ungroup', scope: 'all', dryRun: false });
  assert.equal(ungroup.applied, 2);
  assert.equal(g1.isArtboard, false);
  assert.equal(g2.isArtboard, false);
});

test('UXP batchArtboards collapses converted artboards via layerSectionExpanded and deselects layers at end', async () => {
  const s = scene({ mode: 'RGB', depth: 'EIGHT' });
  s.constants.LayerKind = { GROUP: 'GROUP' };
  s.constants.ElementPlacement = { PLACEINSIDE: 'PLACEINSIDE' };
  const batchCalls = [];
  let nextAbId = 201;
  const g1 = {
    id: 1,
    name: 'F3白',
    kind: 'GROUP',
    allLocked: false,
    layers: [{ id: 11, name: '底图', visible: true, bounds: { left: 0, top: 0, right: 600, bottom: 600 }, async move(dest) { dest.layers.push(this); } }],
    get bounds() { return { left: 0, top: 0, right: 600, bottom: 600 }; },
    async translate() {},
    async delete() { s.doc.layers = s.doc.layers.filter((x) => x !== g1); }
  };
  s.doc.layers = [g1];
  s.doc.activeLayers = [g1];
  const action = {
    async batchPlay(commands) {
      batchCalls.push(commands);
      for (const cmd of commands) {
        if (cmd._obj === 'make' && cmd._target && cmd._target[0] && cmd._target[0]._ref === 'artboardSection') {
          const ab = { id: nextAbId++, name: cmd.using.name, kind: 'GROUP', isArtboard: true, layers: [], async move() {} };
          s.doc.layers.push(ab);
          s.doc.activeLayers = [ab];
        }
      }
      return [];
    }
  };
  const host = createHost({ app: s.app, imaging: s.imaging, core: s.core, constants: s.constants, action });
  const res = await host.batchArtboards({ action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'grid', cols: 2, gapX: 100, gapY: 100, dryRun: false });
  assert.equal(res.applied, 1);
  const flat = batchCalls.flat();
  const collapseCmd = flat.find((c) => c._obj === 'set' && c._target && c._target[0] && c._target[0]._property === 'layerSectionExpanded');
  assert.ok(collapseCmd, '转换完成后应向画板发送 layerSectionExpanded=false 折叠指令');
  assert.equal(collapseCmd.to, false);
  assert.equal(collapseCmd._target[1]._id, 201);
  assert.equal(flat[flat.length - 1]._obj, 'selectNoLayers');
});

test('UXP pickLayerCopySources / scanLayerCopyTargets / copyLayersToTargets supports relative coords and independent SO', async () => {
  const s = scene({ mode: 'RGB', depth: 'EIGHT' });
  s.constants.LayerKind = { GROUP: 'GROUP', SMARTOBJECT: 'SMARTOBJECT', TEXT: 'TEXT' };
  s.constants.ElementPlacement = { PLACEBEFORE: 'before', PLACEAFTER: 'after', PLACEINSIDE: 'inside' };
  let nextId = 800;
  let modals = 0;
  let suspended = 0;

  function mkUxpLayer(id, name, kind, parent, pos) {
    const lyr = {
      id,
      name,
      kind,
      isArtboard: kind === 'ARTBOARD',
      allLocked: false,
      parent,
      layers: (kind === 'GROUP' || kind === 'ARTBOARD') ? [] : undefined,
      _x: pos.x,
      _y: pos.y,
      _w: pos.w,
      _h: pos.h,
      get bounds() { return { left: this._x, top: this._y, right: this._x + this._w, bottom: this._y + this._h }; },
      async translate(dx, dy) { this._x += dx; this._y += dy; },
      async duplicate() {
        const copy = mkUxpLayer(nextId++, this.name + ' 拷贝', this.kind, this.parent, { x: this._x, y: this._y, w: this._w, h: this._h });
        copy._independent = false;
        if (this.parent && this.parent.layers) {
          const idx = this.parent.layers.indexOf(this);
          this.parent.layers.splice(Math.max(0, idx), 0, copy);
        }
        return copy;
      },
      async move(anchor, placement) {
        if (this.parent && this.parent.layers) {
          this.parent.layers = this.parent.layers.filter((x) => x !== this);
        }
        if (placement === 'inside' && anchor && anchor.layers) {
          anchor.layers.unshift(this);
          this.parent = anchor;
        } else if (anchor && anchor.parent && anchor.parent.layers) {
          const arr = anchor.parent.layers;
          const idx = arr.indexOf(anchor);
          if (idx >= 0) {
            arr.splice(placement === 'after' ? idx + 1 : idx, 0, this);
            this.parent = anchor.parent;
          }
        }
      },
      async delete() {
        if (this.parent && this.parent.layers) {
          this.parent.layers = this.parent.layers.filter((x) => x !== this);
        }
      }
    };
    return lyr;
  }

  const ab1 = mkUxpLayer(10, '画板 1', 'ARTBOARD', s.doc, { x: 0, y: 0, w: 800, h: 800 });
  ab1.kind = 'GROUP';
  const ab2 = mkUxpLayer(20, '画板 2', 'ARTBOARD', s.doc, { x: 900, y: 0, w: 800, h: 800 });
  ab2.kind = 'GROUP';
  const srcGrp = mkUxpLayer(101, '角标组', 'GROUP', ab1, { x: 30, y: 40, w: 100, h: 100 });
  const srcSo = mkUxpLayer(102, '活动Logo', 'SMARTOBJECT', ab1, { x: 50, y: 60, w: 80, h: 80 });
  const ab1Bg = mkUxpLayer(103, '底图', 'NORMAL', ab1, { x: 0, y: 0, w: 800, h: 800 });
  ab1.layers = [srcGrp, srcSo, ab1Bg];
  const ab2Title = mkUxpLayer(201, '标题', 'TEXT', ab2, { x: 920, y: 20, w: 200, h: 40 });
  const ab2Bg = mkUxpLayer(202, '底图', 'NORMAL', ab2, { x: 900, y: 0, w: 800, h: 800 });
  ab2.layers = [ab2Title, ab2Bg];
  s.doc.layers = [ab1, ab2];
  s.doc.activeLayers = [srcGrp, srcSo];

  function findById(container, id) {
    for (const l of (container.layers || [])) {
      if (l.id === id) return l;
      if (l.layers) { const f = findById(l, id); if (f) return f; }
    }
    return null;
  }
  const core = {
    async executeAsModal(fn) {
      modals++;
      return fn({
        hostControl: {
          async suspendHistory() { suspended++; return 1; },
          async resumeHistory() {}
        }
      });
    }
  };
  const uxpExpanded = { 10: true, 20: false, 101: true };
  const uxpCollapsedOrder = [];
  const action = {
    async batchPlay(commands) {
      const out = [];
      for (const cmd of commands) {
        if (cmd._obj === 'get' && cmd._target && cmd._target[0] && cmd._target[0]._property === 'layerSectionExpanded' && cmd._target[1] && cmd._target[1]._id !== undefined) {
          const lid = cmd._target[1]._id;
          out.push({ layerSectionExpanded: uxpExpanded[lid] !== undefined ? uxpExpanded[lid] : false });
        } else if (cmd._obj === 'select' && cmd._target && cmd._target[0] && cmd._target[0]._id !== undefined) {
          const hit = findById(s.doc, cmd._target[0]._id);
          if (hit) {
            if (cmd.selectionModifier && cmd.selectionModifier._value === 'addToSelection') s.doc.activeLayers.push(hit);
            else s.doc.activeLayers = [hit];
          }
        } else if (cmd._obj === 'set' && cmd._target && cmd._target[0] && cmd._target[0]._property === 'layerSectionExpanded' && cmd._target[1] && cmd._target[1]._id !== undefined) {
          const lid = cmd._target[1]._id;
          uxpExpanded[lid] = !!cmd.to;
          uxpCollapsedOrder.push(lid);
        } else if (cmd._obj === 'selectNoLayers') {
          s.doc.activeLayers = [];
        } else if (cmd._obj === 'placedLayerMakeCopy') {
          const cur = s.doc.activeLayers[0];
          const copy = await cur.duplicate();
          copy._independent = true;
          s.doc.activeLayers = [copy];
        }
      }
      return out;
    }
  };
  const host = createHost({ app: s.app, imaging: s.imaging, core, constants: s.constants, action });

  const pick = await host.pickLayerCopySources();
  assert.deepEqual(pick.sources.map((x) => x.name), ['角标组', '活动Logo']);

  // 不选目标直接扫描（保持原选区），默认落到全部画板并识别出画板 1/2
  const scan = await host.scanLayerCopyTargets({ sourceIds: [101, 102], scope: 'auto' });
  assert.equal(scan.targetCount, 2);
  assert.equal(scan.hasExplicitSelected, false);

  // 不选目标执行：自动跳过源所在的画板 1，复制到画板 2 的底图上方（默认共享源 + 相对坐标 + 去拷贝）
  const dry = await host.copyLayersToTargets({
    sourceIds: [101, 102],
    scope: 'auto',
    place: 'above',
    refLayer: { id: 103, name: '底图', depth: 0, indexPath: [2], flatIndex: 2, containerId: 10 },
    coordMode: 'artboard_rel',
    independentSO: false,
    stripCopy: true,
    skipSourceHome: true,
    dryRun: true
  });
  assert.equal(dry.appliedTargets, 1);
  assert.equal(modals, 0);

  const applied = await host.copyLayersToTargets({
    sourceIds: [101, 102],
    scope: 'auto',
    place: 'above',
    refLayer: { id: 103, name: '底图', depth: 0, indexPath: [2], flatIndex: 2, containerId: 10 },
    coordMode: 'artboard_rel',
    independentSO: false,
    stripCopy: true,
    skipSourceHome: true,
    dryRun: false
  });
  assert.equal(applied.appliedTargets, 1);
  assert.equal(applied.copiedCount, 2);
  assert.equal(modals, 1);
  assert.equal(suspended, 1);
  assert.deepEqual(ab2.layers.map((l) => l.name), ['标题', '角标组', '活动Logo', '底图']);
  assert.equal(ab2.layers[1]._x, 930);
  assert.equal(ab2.layers[2]._x, 950);
  assert.equal(ab2.layers[2]._independent, false);
  const copiedUxpGroup = ab2.layers.find((l) => l.name === '角标组');
  assert.ok(copiedUxpGroup && uxpExpanded[copiedUxpGroup.id] === false, 'UXP 复制进去的图层组必须保持收起');
  assert.equal(uxpExpanded[20], false, 'UXP 目标画板保持收起');
  assert.ok(uxpCollapsedOrder.indexOf(copiedUxpGroup.id) < uxpCollapsedOrder.indexOf(20), 'UXP 也必须先收起内部复制出来的分组，再收起外层画板');
  assert.deepEqual(s.doc.activeLayers, [], 'UXP 执行完后不得批量选中全部画板或复制图层');

  // v1.27.4：跨画板聚合扫描汇总命中数 + 缺层默认跳过不瞎插
  const agg = await host.scanLayerCopyTargets({ sourceIds: [101], scope: 'artboards' });
  const titleCand = agg.refCandidates.find((c) => c.baseName === '标题');
  assert.ok(titleCand && titleCand.hitCount === 1 && titleCand.totalTargets === 2, '仅在第二画板存在的「标题」应聚合显示为 1/2');
  const strictDry = await host.copyLayersToTargets({
    sourceIds: [101],
    scope: 'artboards',
    place: 'above',
    matchMode: 'contains',
    missingPolicy: 'skip',
    refKeyword: '标题',
    skipSourceHome: false,
    dryRun: true
  });
  assert.equal(strictDry.appliedTargets, 1, '缺少「标题」的画板 1 默认跳过，只写入画板 2');
});

test('UXP renameLayerGroups action=wrap wraps selected layers into named groups, collapses them, and skips background/group', async () => {
  const s = scene({ mode: 'RGB', depth: 'EIGHT' });
  s.constants.LayerKind = { GROUP: 'GROUP', NORMAL: 'NORMAL' };
  let modals = 0;
  let nextId = 500;
  const collapsed = {};
  const batchCalls = [];
  s.core.executeAsModal = async (fn) => { modals++; return fn(); };

  const l1 = { id: 1, name: '产品主体 拷贝 2', kind: 'NORMAL', allLocked: false, isBackgroundLayer: false };
  const l2 = { id: 2, name: '价格标签', kind: 'NORMAL', allLocked: false, isBackgroundLayer: false };
  const g1 = { id: 3, name: '已有分组', kind: 'GROUP', allLocked: false, layers: [] };
  const bg = { id: 4, name: '背景', kind: 'NORMAL', allLocked: true, isBackgroundLayer: true };
  s.doc.layers = [l1, l2, g1, bg];
  s.doc.activeLayers = [l1, l2, g1, bg];
  s.doc.createLayerGroup = async ({ name, fromLayers }) => {
    const grp = { id: nextId++, name, kind: 'GROUP', layers: [...fromLayers] };
    const idx = s.doc.layers.indexOf(fromLayers[0]);
    if (idx >= 0) s.doc.layers.splice(idx, 1, grp);
    return grp;
  };
  const action = {
    async batchPlay(cmds) {
      batchCalls.push(cmds);
      for (const c of cmds) {
        if (c._obj === 'set' && c._target && c._target[0] && c._target[0]._property === 'layerSectionExpanded') {
          collapsed[c._target[1]._id] = c.to;
        } else if (c._obj === 'selectNoLayers') {
          s.doc.activeLayers = [];
        }
      }
      return [];
    }
  };
  const host = createHost({ app: s.app, imaging: s.imaging, core: s.core, constants: s.constants, action });

  const dry = await host.renameLayerGroups({ action: 'wrap', scope: 'selected', wrapGroup: 'skip', stripCopy: true, dryRun: true });
  assert.equal(dry.wrapped, 2);
  assert.equal(dry.skippedGroup, 1);
  assert.equal(modals, 0);

  const applied = await host.renameLayerGroups({ action: 'wrap', scope: 'selected', wrapGroup: 'skip', stripCopy: true, collapse: true, dryRun: false });
  assert.equal(applied.wrapped, 2);
  assert.equal(modals, 1);
  assert.equal(s.doc.layers[0].kind, 'GROUP');
  assert.equal(s.doc.layers[0].name, '产品主体');
  assert.deepEqual(s.doc.layers[0].layers, [l1]);
  assert.equal(s.doc.layers[1].kind, 'GROUP');
  assert.equal(s.doc.layers[1].name, '价格标签');
  assert.deepEqual(s.doc.layers[1].layers, [l2]);
  assert.equal(collapsed[s.doc.layers[0].id], false);
  assert.equal(collapsed[s.doc.layers[1].id], false);
  assert.deepEqual(s.doc.activeLayers, [], 'UXP 分别打组执行完后不得保留选中状态');
  assert.equal(batchCalls.flat().slice(-1)[0]._obj, 'selectNoLayers');
});

test('UXP renameLayerGroups action=smart converts layers and non-empty groups via newPlacedLayer and deselects at end', async () => {
  const s = scene({ mode: 'RGB', depth: 'EIGHT' });
  s.constants.LayerKind = { GROUP: 'GROUP', NORMAL: 'NORMAL', SMARTOBJECT: 'SMARTOBJECT' };
  let modals = 0;
  let nextSoId = 700;
  const batchCalls = [];
  s.core.executeAsModal = async (fn) => { modals++; return fn(); };

  const l1 = { id: 1, name: '产品主图 拷贝 2', kind: 'NORMAL', allLocked: false, isBackgroundLayer: false };
  const g1 = { id: 2, name: '装饰组', kind: 'GROUP', allLocked: false, layers: [{ id: 21, name: '子层', kind: 'NORMAL' }] };
  const gEmpty = { id: 3, name: '空组', kind: 'GROUP', allLocked: false, layers: [] };
  const lSo = { id: 4, name: '已是智能', kind: 'SMARTOBJECT', allLocked: false, isBackgroundLayer: false };
  s.doc.layers = [l1, g1, gEmpty, lSo];
  s.doc.activeLayers = [l1, g1, gEmpty, lSo];

  const action = {
    async batchPlay(cmds) {
      batchCalls.push(cmds);
      for (const c of cmds) {
        if (c._obj === 'select' && c._target && c._target[0] && c._target[0]._id !== undefined) {
          const hit = s.doc.layers.find((x) => x.id === c._target[0]._id);
          if (hit) s.doc.activeLayers = [hit];
        } else if (c._obj === 'newPlacedLayer' && s.doc.activeLayers[0]) {
          const cur = s.doc.activeLayers[0];
          const so = { id: nextSoId++, name: cur.name, kind: 'SMARTOBJECT', allLocked: false };
          const idx = s.doc.layers.indexOf(cur);
          if (idx >= 0) s.doc.layers.splice(idx, 1, so);
          s.doc.activeLayers = [so];
        } else if (c._obj === 'selectNoLayers') {
          s.doc.activeLayers = [];
        }
      }
      return [];
    }
  };
  const host = createHost({ app: s.app, imaging: s.imaging, core: s.core, constants: s.constants, action });

  const dry = await host.renameLayerGroups({ action: 'smart', scope: 'selected', existingSmart: 'skip', stripCopy: true, dryRun: true });
  assert.equal(dry.converted, 2);
  assert.equal(dry.skippedSmart, 1);
  assert.equal(dry.skippedOther, 1);
  assert.equal(modals, 0);

  const applied = await host.renameLayerGroups({ action: 'smart', scope: 'selected', existingSmart: 'skip', stripCopy: true, dryRun: false });
  assert.equal(applied.converted, 2);
  assert.equal(modals, 1);
  assert.equal(s.doc.layers[0].kind, 'SMARTOBJECT');
  assert.equal(s.doc.layers[0].name, '产品主图');
  assert.equal(s.doc.layers[1].kind, 'SMARTOBJECT');
  assert.equal(s.doc.layers[1].name, '装饰组');
  assert.deepEqual(s.doc.activeLayers, []);
  assert.equal(batchCalls.flat().slice(-1)[0]._obj, 'selectNoLayers');
});
