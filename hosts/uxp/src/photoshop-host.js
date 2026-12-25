'use strict';

const { toBase64, readFull, readBounds } = require('./imaging-adapter');
const { workArea } = require('./work-area');
const { expansionLayout, borderMask } = require('./expansion-layout');
const { planGroupRenames } = require('./panel');

function problem(code, message) { const error = new Error(message); error.code = code; return error; }

// 扩图要靠这个范围算「原照片在画布里的位置」。alpha 反推遇到照片边缘的半透明
// 描边/投影会算偏，条带被挤成几像素，合成出一张几乎全透明的图，
// 用户看到的正是「扩图区合并后不见了」。layer.bounds 是 Photoshop 自己算的几何真值。
function layerBoundsOf(doc) {
  try {
    const layer = doc.activeLayers && doc.activeLayers[0];
    const bounds = layer && layer.bounds;
    if (!bounds) return null;
    const rect = { left: Math.round(bounds.left), top: Math.round(bounds.top), right: Math.round(bounds.right), bottom: Math.round(bounds.bottom) };
    if (!['left', 'top', 'right', 'bottom'].every((side) => Number.isFinite(rect[side]))) return null;
    if (rect.right <= rect.left || rect.bottom <= rect.top) return null;
    return rect;
  } catch (_) { return null; }
}

function createHost({ app, imaging, core, action, constants }) {
function context(doc) {
    if (!doc) throw problem('NO_DOCUMENT', '请先打开 Photoshop 文档。');
    if (doc.mode !== constants.DocumentMode.RGB || doc.bitsPerChannel !== constants.BitsPerChannelType.EIGHT)
      throw problem('UNSUPPORTED_DOCUMENT', '首版只支持 RGB 8 位文档。');
    const bounds = doc.selection.bounds;
    const active = doc.activeLayers && doc.activeLayers[0];
    return {
      documentId: doc.id,
      width: doc.width,
      height: doc.height,
      activeLayerId: active ? active.id : null,
      activeLayerName: active ? (active.name || '当前图层') : '',
      selectionBounds: bounds ? { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom } : null,
      layerBounds: layerBoundsOf(doc),
      colorProfile: 'sRGB IEC61966-2.1'
    };
  }
  function inspect() { return Promise.resolve().then(() => context(app.activeDocument)); }
  function hashBytes(bytes) {
    let h = 2166136261;
    const step = Math.max(1, Math.floor(bytes.length / 4096));
    for (let i = 0; i < bytes.length; i += step) { h ^= bytes[i]; h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16);
  }
  async function capture(operation, options = {}) {
    const doc = app.activeDocument;
    const snapshot = context(doc);
    // 溶图（v1.17 起）与选区编辑走同一条链路，这里不再需要单独的 blend 分支。
    if (operation === 'editMasked' && !snapshot.selectionBounds) throw problem('NO_SELECTION', '请先框选需要编辑的区域。');
    const area = operation === 'editMasked' ? workArea(doc.width, doc.height, snapshot.selectionBounds) : { left: 0, top: 0, right: doc.width, bottom: doc.height };
    const layerExtra = options.captureSource === 'active' && snapshot.activeLayerId ? { layerID: snapshot.activeLayerId } : null;
    const pixels = await readBounds(imaging, 'getPixels', doc, 4, area, layerExtra);
    let selected = null;
    if (snapshot.selectionBounds && (operation === 'editMasked' || operation === 'expand' || operation === 'extractText')) selected = await readFull(imaging, 'getSelection', doc, 1);
    const current = context(app.activeDocument);
    const before = snapshot.selectionBounds, after = current.selectionBounds;
    const sameSelection = before === after || before && after && ['left', 'top', 'right', 'bottom'].every((key) => before[key] === after[key]);
    // 只比「文档身份 + 画布尺寸 + 选区」。历史记录 id 不能用来判断：取消选区、
    // 切换图层都会新增一条历史，拿它做校验会把等待/读取期间的正常操作一律判成
    // 「文档已变」，结果被迫另开文档——CEP 侧就是因为这个坑反复「跳到新画布」。
    if (current.documentId !== snapshot.documentId || current.width !== snapshot.width || current.height !== snapshot.height || !sameSelection) {
      throw problem('STALE_DOCUMENT', '读取期间文档或选区发生变化，请重新生成预览。');
    }
    snapshot.operation = operation;
    snapshot.workArea = area;
    snapshot.scales = options.scales || null;
    let workSelection = selected;
    if (selected && (area.left || area.top || area.right !== doc.width || area.bottom !== doc.height)) {
      workSelection = new Uint8Array((area.right - area.left) * (area.bottom - area.top));
      for (let y = area.top; y < area.bottom; y++) workSelection.set(selected.subarray(y * doc.width + area.left, y * doc.width + area.right), (y - area.top) * (area.right - area.left));
    }
    return {
      context: snapshot,
      image: { kind: 'rgba', width: area.right - area.left, height: area.bottom - area.top, dataBase64: toBase64(pixels) },
      mask: selected ? { kind: 'gray8', width: area.right - area.left, height: area.bottom - area.top, dataBase64: toBase64(workSelection) } : null,
      // 溶图也走这条：结果按选区贴回，和选区编辑一像素不差。
      selectionRaw: selected,
    };
  }
  async function captureLayerRef() {
    const doc = app.activeDocument;
    const snapshot = context(doc);
    if (!snapshot.activeLayerId) throw problem('NO_LAYER', '当前没有选中的图层。');
    const lb = snapshot.layerBounds || { left: 0, top: 0, right: doc.width, bottom: doc.height };
    const area = {
      left: Math.max(0, Math.min(doc.width - 1, lb.left)),
      top: Math.max(0, Math.min(doc.height - 1, lb.top)),
      right: Math.max(1, Math.min(doc.width, lb.right)),
      bottom: Math.max(1, Math.min(doc.height, lb.bottom))
    };
    const w = Math.max(1, area.right - area.left);
    const h = Math.max(1, area.bottom - area.top);
    const pixels = await readBounds(imaging, 'getPixels', doc, 4, area, { layerID: snapshot.activeLayerId });
    return {
      image: { kind: 'rgba', width: w, height: h, dataBase64: toBase64(pixels) },
      docId: snapshot.documentId,
      layerId: snapshot.activeLayerId,
      layerName: snapshot.activeLayerName || '当前图层',
      width: w,
      height: h,
      contentHash: hashBytes(pixels)
    };
  }
  function guard(snapshot) {
    const current = context(app.activeDocument);
    // 同上：不看历史记录 id，只看文档身份和画布尺寸。
    if (current.documentId !== snapshot.documentId || current.width !== snapshot.width || current.height !== snapshot.height)
      throw problem('STALE_DOCUMENT', '文档在等待期间发生变化，结果将单独打开。');
    return app.activeDocument;
  }
  async function imageData(raw, profile) {
    if (!raw || !(raw.data instanceof Uint8Array) || raw.data.length !== raw.width * raw.height * 4) throw problem('RESULT_INVALID', '结果像素无效。');
    return imaging.createImageDataFromBuffer(raw.data, { width: raw.width, height: raw.height, components: 4, colorSpace: 'RGB', colorProfile: profile || 'sRGB IEC61966-2.1' });
  }
  const LABELS = {
    expand: '扩图', editWhole: '整图重绘', editMasked: '选区编辑', cutout: '抠图', decompose: '分层', extractText: '提字分层'
  };
  function layerNameOf(operation, index) {
    const base = 'AI 图像工坊 ' + (LABELS[operation] || '生成');
    // 拆层会有 N 个同名图层，加序号才能在图层面板里一眼分清前后顺序。
    return index === undefined ? base : base + ' ' + (index + 1);
  }
  async function place(raw, target, capture) {
    const operation = capture && capture.context.operation;
    const name = layerNameOf(operation);
    const layer = await target.createPixelLayer({ name: name });
    try {
      const pixels = await imageData(raw, capture && capture.context.colorProfile);
      const area = capture && capture.context.workArea;
      try { await imaging.putPixels({ documentID: target.id, layerID: layer.id, imageData: pixels, ...(area ? { targetBounds: { left: area.left, top: area.top } } : {}) }); }
      finally { pixels.dispose(); }
      if (capture && capture.selectionRaw) {
        await action.batchPlay([{ _obj: 'select', _target: [{ _ref: 'layer', _id: layer.id }], makeVisible: false }], {});
        await action.batchPlay([{ _obj: 'make', new: { _class: 'channel' }, at: { _ref: 'channel', _enum: 'channel', _value: 'mask' }, using: { _enum: 'userMaskEnabled', _value: 'revealAll' } }], {});
        const mask = await imaging.createImageDataFromBuffer(capture.selectionRaw, { width: target.width, height: target.height, components: 1, chunky: false, colorSpace: 'Grayscale', colorProfile: 'Gray Gamma 2.2' });
        try { await imaging.putLayerMask({ documentID: target.id, layerID: layer.id, imageData: mask }); }
        finally { mask.dispose(); }
      }
      // 结果始终落在新像素图层上，原图层不动。只有扩图会带 separate：
      // 它以前是合并回原图层的，现在改成独立成层，面板需要为此说一句「原图层保持不动」；
      // 生成/选区编辑本来就是新图层，沿用旧文案即可。
      return { documentId: target.id, layerId: layer.id, layerName: name, separate: operation === 'expand', merged: false, trimmed: true };
    } catch (error) { layer.delete(); throw error; }
  }
  // 预览阶段只下载 PNG（体积小），RGBA 等到真正点「应用」时再取。
  // 多候选时用户通常只用其中一张，先把所有候选的 RGBA 都拉下来纯属浪费。
  async function resolveRaw(input) {
    return input && typeof input.loadRaw === 'function' ? input.loadRaw() : input;
  }
  async function apply(input, capture) {
    const raw = await resolveRaw(input);
    guard(capture.context);
    if (capture.context.operation === 'expand' && !capture.selectionRaw && (raw.width !== capture.context.width || raw.height !== capture.context.height)) {
      const layout = expansionLayout(capture.context, raw);
      return core.executeAsModal(async () => {
        const target = guard(capture.context);
        const prior = target.activeHistoryState;
        try {
          if (layout.left || layout.top) await target.resizeCanvas(target.width + layout.left, target.height + layout.top, constants.AnchorPosition.BOTTOMRIGHT);
          if (layout.right || layout.bottom) await target.resizeCanvas(raw.width, raw.height, constants.AnchorPosition.TOPLEFT);
          const selected = borderMask(raw.width, raw.height, capture.context.width, capture.context.height, layout.left, layout.top);
          return await place(raw, target, { context: capture.context, selectionRaw: selected });
        } catch (error) {
          try { target.activeHistoryState = prior; }
          catch { throw problem('ROLLBACK_FAILED', '扩图回退失败，请检查当前文档的历史记录。'); }
          throw error;
        }
      }, { commandName: '应用 AI 图像工坊 扩图' });
    }
    const area = capture.context.workArea || { left: 0, top: 0, right: capture.context.width, bottom: capture.context.height };
    if (raw.width !== area.right - area.left || raw.height !== area.bottom - area.top)
      throw problem(capture.context.operation === 'expand' ? 'EXPANSION_REVIEW' : 'RESULT_SIZE', '结果尺寸与当前画布不同，将单独打开。');
    return core.executeAsModal(async () => place(raw, guard(capture.context), capture), { commandName: '应用 AI 图像工坊 结果' });
  }
  // 拆层专用：N 张结果各自成一层，且必须是**一次**历史记录。
  // 逐张 apply 会让用户连点 N 次撤销才能回到原样，而且中途失败会留下半个图层栈；
  // 这里在一个 modal 里做完，出错就把已经建的层删干净。
  async function applyLayers(inputs, capture) {
    const list = Array.isArray(inputs) ? inputs : [];
    if (!list.length) throw problem('NO_PREVIEW', '没有可应用的分层结果。');
    guard(capture.context);
    return core.executeAsModal(async () => {
      const target = guard(capture.context);
      const area = capture.context.workArea || { left: 0, top: 0, right: capture.context.width, bottom: capture.context.height };
      const created = [];
      try {
        for (let index = 0; index < list.length; index++) {
          const raw = await resolveRaw(list[index]);
          if (raw.width !== area.right - area.left || raw.height !== area.bottom - area.top)
            throw problem('RESULT_SIZE', '第 ' + (index + 1) + ' 层尺寸与画布不同，将单独打开。');
          const layer = await target.createPixelLayer({ name: layerNameOf('decompose', index) });
          created.push(layer);
          const pixels = await imageData(raw, capture.context.colorProfile);
          try { await imaging.putPixels({ documentID: target.id, layerID: layer.id, imageData: pixels, targetBounds: { left: area.left, top: area.top } }); }
          finally { pixels.dispose(); }
        }
        return {
          documentId: target.id,
          layers: created.map((layer, index) => ({ layerId: layer.id, layerName: layerNameOf('decompose', index) })),
          separate: true,
          merged: false,
          trimmed: true,
          operation: 'decompose'
        };
      } catch (error) {
        // 逆序删：后建的层在上，先删它才不会让 Photoshop 频繁重排。
        for (let i = created.length - 1; i >= 0; i--) { try { created[i].delete(); } catch { /* 已消失就算了 */ } }
        throw error;
      }
    }, { commandName: '应用 AI 图像工坊 分层' });
  }
  function hexToRgb(hex) {
    const clean = String(hex || '#111111').replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return { r: 17, g: 17, b: 17 };
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16)
    };
  }
  function uxpFontSpec(text, style, weight) {
    const hasCJK = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(String(text || ''));
    const bold = weight === 'bold';
    if (hasCJK) {
      if (style === 'serif') return { fontName: 'SimSun', postScriptName: 'SimSun', styleName: 'Regular' };
      if (style === 'handwriting') return { fontName: 'KaiTi', postScriptName: 'KaiTi', styleName: 'Regular' };
      return {
        fontName: 'Microsoft YaHei',
        postScriptName: bold ? 'MicrosoftYaHei-Bold' : 'MicrosoftYaHei',
        styleName: bold ? 'Bold' : 'Regular'
      };
    }
    if (style === 'serif') {
      return {
        fontName: 'Times New Roman',
        postScriptName: bold ? 'TimesNewRomanPS-BoldMT' : 'TimesNewRomanPSMT',
        styleName: bold ? 'Bold' : 'Regular'
      };
    }
    if (style === 'mono') return { fontName: 'Consolas', postScriptName: 'Consolas', styleName: 'Regular' };
    return {
      fontName: 'Arial',
      postScriptName: bold ? 'Arial-BoldMT' : 'ArialMT',
      styleName: bold ? 'Bold' : 'Regular'
    };
  }
  async function applyTextLayers(inputs, textLayers, capture) {
    const list = Array.isArray(inputs) ? inputs : [];
    if (!list.length) throw problem('NO_PREVIEW', '没有可应用的无字底图结果。');
    const items = Array.isArray(textLayers) ? textLayers : [];
    guard(capture.context);
    return core.executeAsModal(async () => {
      const target = guard(capture.context);
      const area = capture.context.workArea || { left: 0, top: 0, right: capture.context.width, bottom: capture.context.height };
      const created = [];
      let textCount = 0;
      try {
        for (let index = 0; index < list.length; index++) {
          const raw = await resolveRaw(list[index]);
          if (raw.width !== area.right - area.left || raw.height !== area.bottom - area.top)
            throw problem('RESULT_SIZE', '第 ' + (index + 1) + ' 层图像尺寸与画布不同，无法应用。');
          const imgName = index === 0 ? '无字底图' : (index === 1 ? '前景主体' : '图像层 ' + (index + 1));
          const layer = await target.createPixelLayer({ name: imgName });
          created.push(layer);
          const pixels = await imageData(raw, capture.context.colorProfile);
          try { await imaging.putPixels({ documentID: target.id, layerID: layer.id, imageData: pixels, targetBounds: { left: area.left, top: area.top } }); }
          finally { pixels.dispose(); }
        }

        for (let t = items.length - 1; t >= 0; t--) {
          const item = items[t];
          const text = String((item && item.text) || '').replace(/\r\n/g, '\n').replace(/\n/g, '\r');
          if (!text) continue;
          const shortName = text.replace(/\r/g, ' ');
          const layerName = '文字 · ' + (shortName.length > 14 ? shortName.slice(0, 14) + '…' : shortName);
          const fontSize = Math.max(8, Number(item.fontSize) || 24);
          const rgb = hexToRgb(item.color);
          const fontSpec = uxpFontSpec(text, item.fontStyle || 'sans', item.fontWeight || 'normal');
          const alignVal = item.align === 'center' ? 'center' : (item.align === 'right' ? 'right' : 'left');
          const clickX = ((Number(item.left) || 0) / Math.max(1, target.width)) * 100;
          const clickY = (((Number(item.top) || 0) + fontSize) / Math.max(1, target.height)) * 100;

          const spans = Array.isArray(item.spans) && item.spans.length > 1 ? item.spans : null;
          const textStyleRange = [];
          if (spans) {
            let pos = 0;
            for (const sp of spans) {
              const spText = String((sp && sp.text) || '').replace(/\r\n/g, '\n').replace(/\n/g, '\r');
              if (!spText) continue;
              const spRgb = hexToRgb(sp.color || item.color);
              const spFont = uxpFontSpec(spText, item.fontStyle || 'sans', sp.fontWeight || item.fontWeight || 'normal');
              textStyleRange.push({
                _obj: 'textStyleRange',
                from: pos,
                to: pos + spText.length,
                textStyle: {
                  _obj: 'textStyle',
                  fontName: spFont.fontName,
                  fontStyleName: spFont.styleName,
                  fontPostScriptName: spFont.postScriptName,
                  size: { _unit: 'pixelsUnit', _value: fontSize },
                  color: { _obj: 'RGBColor', red: spRgb.r, grain: spRgb.g, blue: spRgb.b }
                }
              });
              pos += spText.length;
            }
          }
          if (!textStyleRange.length) {
            textStyleRange.push({
              _obj: 'textStyleRange',
              from: 0,
              to: text.length,
              textStyle: {
                _obj: 'textStyle',
                fontName: fontSpec.fontName,
                fontStyleName: fontSpec.styleName,
                fontPostScriptName: fontSpec.postScriptName,
                size: { _unit: 'pixelsUnit', _value: fontSize },
                color: { _obj: 'RGBColor', red: rgb.r, grain: rgb.g, blue: rgb.b }
              }
            });
          }

          await action.batchPlay([{
            _obj: 'make',
            _target: [{ _ref: 'textLayer' }],
            using: {
              _obj: 'textLayer',
              name: layerName,
              textKey: text,
              textClickPoint: {
                _obj: 'paint',
                horizontal: { _unit: 'percentUnit', _value: clickX },
                vertical: { _unit: 'percentUnit', _value: clickY }
              },
              textStyleRange,
              paragraphStyleRange: [{
                _obj: 'paragraphStyleRange',
                from: 0,
                to: text.length,
                paragraphStyle: {
                  _obj: 'paragraphStyle',
                  align: { _enum: 'alignmentType', _value: alignVal }
                }
              }]
            }
          }], {});

          const tl = target.activeLayers && target.activeLayers[0];
          if (tl) {
            created.push(tl);
            if (tl.bounds && typeof tl.translate === 'function') {
              const curL = tl.bounds.left;
              const curT = tl.bounds.top;
              const curR = tl.bounds.right;
              const curB = tl.bounds.bottom;
              if (curR > curL && curB > curT) {
                const tgtL = Number(item.left) || 0;
                const tgtT = Number(item.top) || 0;
                const tgtR = Number(item.right) || (tgtL + (curR - curL));
                const tgtB = Number(item.bottom) || (tgtT + (curB - curT));
                const dx = ((tgtL + tgtR) / 2) - ((curL + curR) / 2);
                const dy = ((tgtT + tgtB) / 2) - ((curT + curB) / 2);
                if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) await tl.translate(dx, dy);
              }
            }
            const angle = Number(item.angle) || 0;
            if (Math.abs(angle) >= 2 && typeof tl.rotate === 'function') {
              try { await tl.rotate(angle); } catch { /* 旋转失败不阻断建字 */ }
            }
            if (item.hasShadow) {
              try {
                await action.batchPlay([{
                  _obj: 'set',
                  _target: [{ _ref: 'property', _property: 'layerEffects' }, { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
                  to: {
                    _obj: 'layerEffects',
                    scale: { _unit: 'percentUnit', _value: 100 },
                    dropShadow: {
                      _obj: 'dropShadow',
                      enabled: true,
                      mode: { _enum: 'blendMode', _value: 'multiply' },
                      color: { _obj: 'RGBColor', red: 0, grain: 0, blue: 0 },
                      opacity: { _unit: 'percentUnit', _value: 48 },
                      useGlobalAngle: true,
                      localLightingAngle: { _unit: 'angleUnit', _value: 120 },
                      distance: { _unit: 'pixelsUnit', _value: 2 },
                      chokeMatte: { _unit: 'pixelsUnit', _value: 0 },
                      blur: { _unit: 'pixelsUnit', _value: 6 }
                    }
                  }
                }], {});
              } catch { /* 图层样式失败不阻断 */ }
            }
          }
          textCount++;
        }

        if (typeof target.createLayerGroup === 'function' && created.length) {
          try { await target.createLayerGroup({ name: 'AI 图像工坊 提字分层', fromLayers: created }); }
          catch { /* 不支持分组时保留平铺图层 */ }
        }
        return {
          documentId: target.id,
          groupName: 'AI 图像工坊 提字分层',
          imageCount: list.length,
          textCount,
          operation: 'extractText'
        };
      } catch (error) {
        for (let i = created.length - 1; i >= 0; i--) { try { created[i].delete(); } catch { /* 已消失就算了 */ } }
        throw error;
      }
    }, { commandName: '应用 AI 图像工坊 提字分层' });
  }
  async function openSeparate(input) {
    const raw = await resolveRaw(input);
    return core.executeAsModal(async () => {
      const doc = await app.createDocument({ width: raw.width, height: raw.height, mode: constants.NewDocumentMode.RGB, fill: constants.DocumentFill.TRANSPARENT, name: 'AI 图像工坊 结果' });
      try {
        await place(raw, doc, null);
        return { documentId: doc.id };
      } catch (error) { doc.closeWithoutSaving(); throw error; }
    }, { commandName: '打开 AI 图像工坊 结果' });
  }
  function isGroupLayer(layer) {
    if (!layer) return false;
    if (constants && constants.LayerKind && layer.kind === constants.LayerKind.GROUP) return true;
    if (layer.isGroupLayer === true) return true;
    return !!(layer.layers && typeof layer.layers.length === 'number');
  }
  function collectGroupTree(layers, scope, refMap) {
    const nodes = [];
    if (!layers) return nodes;
    const includeAll = scope === 'all_layers';
    const recursive = scope === 'nested' || includeAll;
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (!layer) continue;
      const isGrp = isGroupLayer(layer);
      if (!includeAll && !isGrp) continue;
      if (includeAll && !isGrp) {
        let isBg = false;
        try { isBg = !!layer.isBackgroundLayer; } catch (_) { isBg = false; }
        if (isBg) continue;
      }
      let locked = false;
      try { locked = !!(layer.allLocked || layer.locked); } catch (_) { locked = false; }
      const id = layer.id !== undefined ? layer.id : ('g-' + refMap.size);
      refMap.set(id, layer);
      nodes.push({
        id,
        name: String(layer.name || ''),
        locked,
        children: recursive && isGrp ? collectGroupTree(layer.layers, scope, refMap) : []
      });
    }
    return nodes;
  }
  async function renameLayerGroups(options = {}) {
    const doc = app.activeDocument;
    if (!doc) throw problem('NO_DOCUMENT', '请先打开 Photoshop 文档。');
    const scope = ['nested', 'active', 'all_layers'].includes(options.scope) ? options.scope : 'top';
    let rootLayers = doc.layers;
    if (scope === 'active') {
      const active = doc.activeLayers && doc.activeLayers[0];
      if (!active) throw problem('NO_ACTIVE_GROUP', '请先选中一个图层组，或选中某个图层组内的图层。');
      let targetGroup = isGroupLayer(active) ? active : null;
      if (!targetGroup) {
        let cur = active.parent;
        while (cur && cur !== doc) {
          if (isGroupLayer(cur)) { targetGroup = cur; break; }
          cur = cur.parent;
        }
      }
      if (!targetGroup) throw problem('NO_ACTIVE_GROUP', '请先选中一个图层组，或选中某个图层组内的图层。');
      rootLayers = targetGroup.layers;
    }
    const refMap = new Map();
    const tree = collectGroupTree(rootLayers, scope, refMap);
    const plan = planGroupRenames(tree, options);
    if (!options.dryRun && plan.renamed > 0) {
      const modalTitle = (options.action === 'clean' || options.format === 'none')
        ? '批量清理图层名称'
        : (options.action === 'rename' ? '批量重命名图层' : '批量重命名图层组');
      await core.executeAsModal(async () => {
        for (const item of plan.items) {
          if (!item.changed || item.skipped) continue;
          const layer = refMap.get(item.id);
          if (layer) layer.name = item.newName;
        }
      }, { commandName: modalTitle });
    }
    return {
      documentId: doc.id,
      items: plan.items,
      total: plan.total,
      renamed: plan.renamed,
      skippedLocked: plan.skippedLocked,
      unchanged: plan.unchanged,
      dryRun: !!options.dryRun
    };
  }
  return { inspect, capture, captureLayerRef, apply, applyLayers, applyTextLayers, openSeparate, renameLayerGroups };
}

module.exports = { createHost };
