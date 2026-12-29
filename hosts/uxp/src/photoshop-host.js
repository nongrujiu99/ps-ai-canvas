'use strict';

const { toBase64, readFull, readBounds } = require('./imaging-adapter');
const { workArea } = require('./work-area');
const { expansionLayout, borderMask } = require('./expansion-layout');
const { planGroupRenames, planWrapLayerGroups, planSmartObjects, planArtboards, planLayerCopies, stripCopySuffix } = require('./panel');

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
  async function wrapLayersInGroups(doc, options = {}) {
    const scope = options.scope === 'top' ? 'top' : 'selected';
    const wrapGroup = options.wrapGroup === 'wrap' ? 'wrap' : 'skip';
    const collapse = options.collapse !== false;
    const refMap = new Map();
    const nodes = [];

    if (scope === 'selected') {
      const activeList = Array.isArray(doc.activeLayers) ? doc.activeLayers : [];
      if (!activeList.length) throw problem('NO_SELECTED_LAYERS', '请先选中一个或多个需要打组的图层。');
      const selectedIds = new Set(activeList.map((l) => l && l.id).filter((id) => id !== undefined && id !== null));
      const selectedRefs = new Set(activeList);

      function walkSelected(layers, depth, parentLocked, hasSelAncestor) {
        if (!layers) return;
        for (let i = 0; i < layers.length; i++) {
          const lyr = layers[i];
          if (!lyr) continue;
          const isGrp = isGroupLayer(lyr);
          const isAb = isGrp && Boolean(lyr.isArtboard || lyr.artboardEnabled);
          let isBg = false;
          if (!isGrp) {
            try { isBg = !!lyr.isBackgroundLayer; } catch (_) { isBg = false; }
          }
          let locked = !!parentLocked;
          if (!locked) {
            try { locked = !!(lyr.allLocked || lyr.locked); } catch (_) { locked = false; }
          }
          const id = lyr.id !== undefined ? lyr.id : ('w-' + refMap.size);
          const isSel = selectedIds.has(lyr.id) || selectedRefs.has(lyr);
          const willWrap = isSel && !isBg && !isAb && !locked && (!isGrp || wrapGroup === 'wrap') && !hasSelAncestor;
          if (isSel) {
            refMap.set(id, lyr);
            nodes.push({
              id,
              name: String(lyr.name || ''),
              isGroup: isGrp,
              isArtboard: isAb,
              isBackground: isBg,
              locked,
              depth,
              hasSelectedAncestor: !!hasSelAncestor
            });
          }
          if (isGrp && lyr.layers && lyr.layers.length) {
            walkSelected(lyr.layers, depth + 1, locked, hasSelAncestor || willWrap);
          }
        }
      }
      walkSelected(doc.layers, 0, false, false);
    } else {
      const topList = doc.layers || [];
      for (let i = 0; i < topList.length; i++) {
        const lyr = topList[i];
        if (!lyr) continue;
        const isGrp = isGroupLayer(lyr);
        const isAb = isGrp && Boolean(lyr.isArtboard || lyr.artboardEnabled);
        let isBg = false;
        if (!isGrp) {
          try { isBg = !!lyr.isBackgroundLayer; } catch (_) { isBg = false; }
        }
        let locked = false;
        try { locked = !!(lyr.allLocked || lyr.locked); } catch (_) { locked = false; }
        const id = lyr.id !== undefined ? lyr.id : ('w-' + refMap.size);
        refMap.set(id, lyr);
        nodes.push({
          id,
          name: String(lyr.name || ''),
          isGroup: isGrp,
          isArtboard: isAb,
          isBackground: isBg,
          locked,
          depth: 0,
          hasSelectedAncestor: false
        });
      }
    }

    const plan = planWrapLayerGroups(nodes, options);
    if (!options.dryRun && plan.wrapped > 0) {
      await core.executeAsModal(async () => {
        const createdGroupIds = [];
        for (const item of plan.items) {
          if (!item.changed || item.skipped) continue;
          const layer = refMap.get(item.id);
          if (!layer) continue;
          if (typeof doc.createLayerGroup === 'function') {
            const grp = await doc.createLayerGroup({ name: item.newName, fromLayers: [layer] });
            if (grp && grp.id !== undefined && grp.id !== null) createdGroupIds.push(grp.id);
          } else if (action && typeof action.batchPlay === 'function') {
            await action.batchPlay([
              { _obj: 'select', _target: [{ _ref: 'layer', _id: layer.id }], makeVisible: false },
              { _obj: 'make', _target: [{ _ref: 'layerSection' }], from: { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' } },
              { _obj: 'set', _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }], to: { _obj: 'layer', name: item.newName } }
            ], {});
            const activeGrp = doc.activeLayers && doc.activeLayers[0];
            if (activeGrp && activeGrp.id !== undefined && activeGrp.id !== null) createdGroupIds.push(activeGrp.id);
          }
        }

        if (createdGroupIds.length > 0 && action && typeof action.batchPlay === 'function') {
          if (collapse) {
            const collapseCmds = [];
            for (const id of createdGroupIds) {
              collapseCmds.push(
                { _obj: 'select', _target: [{ _ref: 'layer', _id: id }], makeVisible: false },
                {
                  _obj: 'set',
                  _target: [
                    { _ref: 'property', _property: 'layerSectionExpanded' },
                    { _ref: 'layer', _id: id }
                  ],
                  to: false
                }
              );
            }
            try {
              await action.batchPlay(collapseCmds, {});
            } catch (_) {
              try {
                await action.batchPlay([{ _obj: 'collapseAllGroupsEvent' }], {});
              } catch (_) {}
            }
          }
          try {
            await action.batchPlay([
              { _obj: 'selectNoLayers', _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }] }
            ], {});
          } catch (_) {}
        }
      }, { commandName: '批量分别打组' });
    }

    return {
      documentId: doc.id,
      items: plan.items,
      total: plan.total,
      wrapped: plan.wrapped,
      renamed: plan.wrapped,
      skippedLocked: plan.skippedLocked,
      skippedGroup: plan.skippedGroup,
      skippedOther: plan.skippedOther,
      unchanged: 0,
      dryRun: !!options.dryRun
    };
  }
  async function convertLayersToSmartObjects(doc, options = {}) {
    const scope = ['active_children', 'top_layers', 'top_groups'].includes(options.scope) ? options.scope : 'selected';
    const existingSmart = options.existingSmart === 'wrap' ? 'wrap' : 'skip';
    const refMap = new Map();
    const nodes = [];

    function pushCandidate(lyr, depth, parentLocked, hasSelAncestor) {
      const isGrp = isGroupLayer(lyr);
      const isEmptyGrp = isGrp && (!lyr.layers || !lyr.layers.length);
      const isAb = isGrp && Boolean(lyr.isArtboard || lyr.artboardEnabled);
      let isBg = false;
      if (!isGrp) {
        try { isBg = !!lyr.isBackgroundLayer; } catch (_) { isBg = false; }
      }
      const isSo = !isGrp && isSmartObjectLayer(lyr);
      let locked = !!parentLocked;
      if (!locked) {
        try { locked = !!(lyr.allLocked || lyr.locked); } catch (_) { locked = false; }
      }
      const id = lyr.id !== undefined ? lyr.id : ('s-' + refMap.size);
      refMap.set(id, lyr);
      nodes.push({
        id,
        name: String(lyr.name || ''),
        isGroup: isGrp,
        isEmptyGroup: isEmptyGrp,
        isArtboard: isAb,
        isBackground: isBg,
        isSmartObject: isSo,
        locked,
        depth,
        hasSelectedAncestor: !!hasSelAncestor
      });
      return !isBg && !isAb && !locked && !isEmptyGrp && (!isSo || existingSmart === 'wrap') && !hasSelAncestor;
    }

    if (scope === 'selected') {
      const activeList = Array.isArray(doc.activeLayers) ? doc.activeLayers : [];
      if (!activeList.length) throw problem('NO_SELECTED_LAYERS', '请先选中一个或多个需要转为智能对象的图层或分组。');
      const selectedIds = new Set(activeList.map((l) => l && l.id).filter((id) => id !== undefined && id !== null));
      const selectedRefs = new Set(activeList);

      function walkSelected(layers, depth, parentLocked, hasSelAncestor) {
        if (!layers) return;
        for (let i = 0; i < layers.length; i++) {
          const lyr = layers[i];
          if (!lyr) continue;
          const isGrp = isGroupLayer(lyr);
          let locked = !!parentLocked;
          if (!locked) {
            try { locked = !!(lyr.allLocked || lyr.locked); } catch (_) { locked = false; }
          }
          const isSel = selectedIds.has(lyr.id) || selectedRefs.has(lyr);
          let willConvert = false;
          if (isSel) {
            willConvert = pushCandidate(lyr, depth, parentLocked, hasSelAncestor);
          }
          if (isGrp && lyr.layers && lyr.layers.length) {
            walkSelected(lyr.layers, depth + 1, locked, hasSelAncestor || willConvert);
          }
        }
      }
      walkSelected(doc.layers, 0, false, false);
    } else if (scope === 'active_children') {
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
      let grpLocked = false;
      try { grpLocked = !!(targetGroup.allLocked || targetGroup.locked); } catch (_) { grpLocked = false; }
      const chList = targetGroup.layers || [];
      for (let ci = 0; ci < chList.length; ci++) {
        if (chList[ci]) pushCandidate(chList[ci], 0, grpLocked, false);
      }
    } else {
      const topList = doc.layers || [];
      for (let i = 0; i < topList.length; i++) {
        const lyr = topList[i];
        if (!lyr) continue;
        const isGrp = isGroupLayer(lyr);
        if (scope === 'top_layers' && isGrp) continue;
        if (scope === 'top_groups' && (!isGrp || Boolean(lyr.isArtboard || lyr.artboardEnabled))) continue;
        pushCandidate(lyr, 0, false, false);
      }
    }

    const plan = planSmartObjects(nodes, options);
    if (!options.dryRun && plan.converted > 0) {
      await core.executeAsModal(async () => {
        for (const item of plan.items) {
          if (!item.changed || item.skipped) continue;
          const layer = refMap.get(item.id);
          if (!layer) continue;
          if (action && typeof action.batchPlay === 'function') {
            await action.batchPlay([
              { _obj: 'select', _target: [{ _ref: 'layer', _id: layer.id }], makeVisible: false },
              { _obj: 'newPlacedLayer' }
            ], {});
            if (item.newName !== item.oldName) {
              const newSo = doc.activeLayers && doc.activeLayers[0];
              if (newSo) newSo.name = item.newName;
            }
          } else {
            if (typeof layer.convertToSmartObject === 'function') await layer.convertToSmartObject();
            else layer.kind = (constants && constants.LayerKind && constants.LayerKind.SMARTOBJECT) || 'SMARTOBJECT';
            if (item.newName !== item.oldName) layer.name = item.newName;
          }
        }
        if (action && typeof action.batchPlay === 'function') {
          try {
            await action.batchPlay([
              { _obj: 'selectNoLayers', _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }] }
            ], {});
          } catch (_) {}
        }
      }, { commandName: '批量转为智能对象' });
    }

    return {
      documentId: doc.id,
      items: plan.items,
      total: plan.total,
      converted: plan.converted,
      renamed: plan.converted,
      skippedLocked: plan.skippedLocked,
      skippedSmart: plan.skippedSmart,
      skippedOther: plan.skippedOther,
      unchanged: 0,
      dryRun: !!options.dryRun
    };
  }
  async function renameLayerGroups(options = {}) {
    const doc = app.activeDocument;
    if (!doc) throw problem('NO_DOCUMENT', '请先打开 Photoshop 文档。');
    if (options.action === 'wrap') return wrapLayersInGroups(doc, options);
    if (options.action === 'smart') return convertLayersToSmartObjects(doc, options);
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
        if (action && typeof action.batchPlay === 'function') {
          try {
            await action.batchPlay([
              { _obj: 'selectNoLayers', _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }] }
            ], {});
          } catch (_) {}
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
  function boundsToRect(bounds) {
    if (!bounds) return null;
    const left = Math.round(Number(bounds.left));
    const top = Math.round(Number(bounds.top));
    const right = Math.round(Number(bounds.right));
    const bottom = Math.round(Number(bounds.bottom));
    if (![left, top, right, bottom].every(Number.isFinite)) return null;
    if (right <= left || bottom <= top) return null;
    return { left, top, right, bottom };
  }
  function findBaseLayerBounds(groupLayer) {
    if (!groupLayer || !groupLayer.layers || !groupLayer.layers.length) {
      return boundsToRect(groupLayer && groupLayer.bounds);
    }
    const children = groupLayer.layers;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (!child || child.visible === false) continue;
      if (/(^|[\s_-])(bg|background)([\s_-]|$)|底图|底框|背景/i.test(String(child.name || ''))) {
        const nr = boundsToRect(child.bounds);
        if (nr) return nr;
      }
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (!child || child.visible === false) continue;
      const br = boundsToRect(child.bounds);
      if (br) return br;
    }
    return boundsToRect(groupLayer.bounds);
  }
  function artboardBgCode(bg) {
    if (bg === 'black') return 2;
    if (bg === 'transparent') return 3;
    return 1;
  }
  async function batchArtboards(options = {}) {
    const doc = app.activeDocument;
    if (!doc) throw problem('NO_DOCUMENT', '请先打开 Photoshop 文档。');
    const selectedGroupIds = new Set();
    const activeList = Array.isArray(doc.activeLayers) ? doc.activeLayers : [];
    for (const active of activeList) {
      if (!active) continue;
      let cur = active;
      let topSet = isGroupLayer(cur) ? cur : null;
      while (cur && cur !== doc) {
        if (isGroupLayer(cur)) topSet = cur;
        cur = cur.parent;
      }
      if (topSet && topSet.id !== undefined) selectedGroupIds.add(topSet.id);
    }

    const refMap = new Map();
    const items = [];
    let firstArtboard = null;
    const actionName = options.action === 'arrange' || options.action === 'cleanup' ? options.action : 'convert';
    const scope = options.scope || 'selected';
    const cleanOp = options.cleanOp === 'inherit' || options.cleanOp === 'ungroup' ? options.cleanOp : 'fit';
    const sizeMode = options.sizeMode === 'inherit' ? 'inherit' : 'base_layer';
    const wantedKind = actionName === 'convert' ? 'group' : 'artboard';
    const selectAll = actionName === 'cleanup' ? (scope === 'all') : (scope === 'all_top' || scope === 'all');
    const needFirstAb = (actionName === 'convert' && sizeMode === 'inherit') || (actionName === 'cleanup' && cleanOp === 'inherit');
    const docLayers = doc.layers || [];
    for (let i = 0; i < docLayers.length; i++) {
      const layer = docLayers[i];
      if (!layer || !isGroupLayer(layer)) continue;
      const isAb = Boolean(layer.isArtboard || layer.artboardEnabled);
      const kind = isAb ? 'artboard' : 'group';
      const id = layer.id !== undefined ? layer.id : ('ab-' + i);
      const isSelected = selectedGroupIds.has(id);
      const inTarget = (kind === wantedKind) && (selectAll || isSelected);
      const isFirstAbCandidate = isAb && !firstArtboard && needFirstAb;
      if (!inTarget && !isFirstAbCandidate) {
        items.push({
          id,
          name: String(layer.name || ''),
          kind,
          selected: isSelected,
          locked: false,
          bounds: null,
          baseBounds: null
        });
        continue;
      }
      let locked = false;
      try { locked = !!(layer.allLocked || layer.locked); } catch (_) { locked = false; }
      let rect = boundsToRect(layer.bounds);
      if (!rect && isGroupLayer(layer) && layer.layers && layer.layers.length) {
        let uL = Infinity, uT = Infinity, uR = -Infinity, uB = -Infinity, found = false;
        for (const ch of layer.layers) {
          if (!ch || ch.visible === false) continue;
          const cr = boundsToRect(ch.bounds);
          if (!cr) continue;
          uL = Math.min(uL, cr.left);
          uT = Math.min(uT, cr.top);
          uR = Math.max(uR, cr.right);
          uB = Math.max(uB, cr.bottom);
          found = true;
        }
        if (found && uR > uL && uB > uT) rect = { left: uL, top: uT, right: uR, bottom: uB };
      }
      let baseRect = null;
      if (inTarget && !locked) {
        baseRect = findBaseLayerBounds(layer) || rect;
        if (!rect && baseRect) rect = baseRect;
      }
      refMap.set(id, layer);
      if (isFirstAbCandidate && rect) {
        firstArtboard = { id, name: String(layer.name || ''), bounds: rect };
      }
      items.push({
        id,
        name: String(layer.name || ''),
        kind,
        selected: isSelected,
        locked,
        bounds: rect,
        baseBounds: baseRect
      });
    }

    const docInfo = {
      width: Math.round(Number(doc.width) || 800),
      height: Math.round(Number(doc.height) || 800),
      firstArtboard,
      items
    };
    const plan = planArtboards(docInfo, options);

    if (!options.dryRun && plan.applied > 0) {
      const modalTitle = options.action === 'arrange'
        ? '批量排列画板'
        : (options.action === 'cleanup' ? '批量整理画板' : '批量分组转画板');
      await core.executeAsModal(async () => {
        const resultContainerIds = [];
        let prevAb = null;
        for (const item of plan.items) {
          if (!item.changed || item.skipped) continue;
          const layer = refMap.get(item.id);
          if (!layer) continue;

          if (item.op === 'convert') {
            if (item.scale < 0.9999 && typeof layer.scale === 'function') {
              await layer.scale(item.scale * 100, item.scale * 100);
            }
            if ((item.contentOffset.dx !== 0 || item.contentOffset.dy !== 0) && typeof layer.translate === 'function') {
              await layer.translate(item.contentOffset.dx, item.contentOffset.dy);
            }
            if (action && typeof action.batchPlay === 'function') {
              await action.batchPlay([
                { _obj: 'select', _target: [{ _ref: 'layer', _id: layer.id }], makeVisible: false },
                {
                  _obj: 'make',
                  _target: [{ _ref: 'artboardSection' }],
                  artboardRect: {
                    _obj: 'classFloatRect',
                    top: item.targetRect.top,
                    left: item.targetRect.left,
                    bottom: item.targetRect.bottom,
                    right: item.targetRect.right
                  },
                  using: { _obj: 'artboardSection', name: item.newName }
                },
                {
                  _obj: 'editArtboardEvent',
                  _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
                  artboard: {
                    _obj: 'artboard',
                    artboardRect: {
                      _obj: 'classFloatRect',
                      top: item.targetRect.top,
                      left: item.targetRect.left,
                      bottom: item.targetRect.bottom,
                      right: item.targetRect.right
                    },
                    artboardBackgroundType: artboardBgCode(item.bg)
                  },
                  changeSizes: 1,
                  changeBackground: 1
                }
              ], {});
              const newAb = doc.activeLayers && doc.activeLayers[0];
              if (newAb && newAb !== layer && layer.layers && typeof newAb.move === 'function') {
                const inside = constants && constants.ElementPlacement ? constants.ElementPlacement.PLACEINSIDE : undefined;
                const before = constants && constants.ElementPlacement ? constants.ElementPlacement.PLACEBEFORE : undefined;
                const after = constants && constants.ElementPlacement ? constants.ElementPlacement.PLACEAFTER : undefined;
                try {
                  if (prevAb && after) await newAb.move(prevAb, after);
                  else if (before) await newAb.move(layer, before);
                } catch (_) {}
                for (let k = layer.layers.length - 1; k >= 0; k--) {
                  const child = layer.layers[k];
                  if (child && typeof child.move === 'function') {
                    await child.move(newAb, inside);
                  }
                }
                if (typeof layer.delete === 'function') await layer.delete();
                prevAb = newAb;
                if (newAb.id !== undefined) resultContainerIds.push(newAb.id);
              } else {
                prevAb = layer;
                if (layer.id !== undefined) resultContainerIds.push(layer.id);
              }
            } else {
              layer.name = item.newName;
              layer.isArtboard = true;
              layer.artboardRect = item.targetRect;
              prevAb = layer;
              if (layer.id !== undefined) resultContainerIds.push(layer.id);
            }
          } else if (item.op === 'arrange') {
            if ((item.contentOffset.dx !== 0 || item.contentOffset.dy !== 0) && typeof layer.translate === 'function') {
              await layer.translate(item.contentOffset.dx, item.contentOffset.dy);
            } else if (!action || typeof action.batchPlay !== 'function') {
              layer.artboardRect = item.targetRect;
            }
          } else if (item.op === 'fit' || item.op === 'inherit') {
            if ((item.scale < 0.9999 || item.contentOffset.dx !== 0 || item.contentOffset.dy !== 0) && layer.layers) {
              const ax = item.srcRect ? (item.srcRect.left + item.srcRect.right) / 2 : 0;
              const ay = item.srcRect ? (item.srcRect.top + item.srcRect.bottom) / 2 : 0;
              for (const child of layer.layers) {
                let extraDx = 0;
                let extraDy = 0;
                if (item.scale < 0.9999) {
                  const cb = boundsToRect(child.bounds);
                  if (cb) {
                    extraDx = Math.round(((cb.left + cb.right) / 2 - ax) * (item.scale - 1));
                    extraDy = Math.round(((cb.top + cb.bottom) / 2 - ay) * (item.scale - 1));
                  }
                  if (typeof child.scale === 'function') await child.scale(item.scale * 100, item.scale * 100);
                }
                if ((item.contentOffset.dx + extraDx !== 0 || item.contentOffset.dy + extraDy !== 0) && typeof child.translate === 'function') {
                  await child.translate(item.contentOffset.dx + extraDx, item.contentOffset.dy + extraDy);
                }
              }
            }
            if (action && typeof action.batchPlay === 'function') {
              await action.batchPlay([
                { _obj: 'select', _target: [{ _ref: 'layer', _id: layer.id }], makeVisible: false },
                {
                  _obj: 'editArtboardEvent',
                  _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
                  artboard: {
                    _obj: 'artboard',
                    artboardRect: {
                      _obj: 'classFloatRect',
                      top: item.targetRect.top,
                      left: item.targetRect.left,
                      bottom: item.targetRect.bottom,
                      right: item.targetRect.right
                    }
                  },
                  changeSizes: 1
                }
              ], {});
            } else {
              layer.artboardRect = item.targetRect;
            }
            if (layer.id !== undefined) resultContainerIds.push(layer.id);
          } else if (item.op === 'ungroup') {
            if (typeof doc.createLayerGroup === 'function') {
              const children = layer.layers ? Array.from(layer.layers) : [];
              const grp = await doc.createLayerGroup({ name: item.oldName, fromLayers: children });
              if (typeof layer.delete === 'function') await layer.delete();
              if (grp && grp.id !== undefined) resultContainerIds.push(grp.id);
              else if (layer.id !== undefined) resultContainerIds.push(layer.id);
            } else {
              layer.isArtboard = false;
              if (layer.id !== undefined) resultContainerIds.push(layer.id);
            }
          }
        }

        // 转完或整理容器后保持收起折叠（不打开画板/分组），且执行完取消全部图层选中
        if (action && typeof action.batchPlay === 'function') {
          if (resultContainerIds.length > 0) {
            const collapseCmds = [];
            for (const id of resultContainerIds) {
              collapseCmds.push(
                { _obj: 'select', _target: [{ _ref: 'layer', _id: id }], makeVisible: false },
                {
                  _obj: 'set',
                  _target: [
                    { _ref: 'property', _property: 'layerSectionExpanded' },
                    { _ref: 'layer', _id: id }
                  ],
                  to: false
                }
              );
            }
            try {
              await action.batchPlay(collapseCmds, {});
            } catch (_) {
              try {
                await action.batchPlay([{ _obj: 'collapseAllGroupsEvent' }], {});
              } catch (_) {}
            }
          }
          try {
            await action.batchPlay([
              { _obj: 'selectNoLayers', _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }] }
            ], {});
          } catch (_) {}
        }
      }, { commandName: modalTitle });
    }

    return {
      documentId: doc.id,
      items: plan.items,
      total: plan.total,
      applied: plan.applied,
      skippedLocked: plan.skippedLocked,
      skippedEmpty: plan.skippedEmpty,
      dryRun: !!options.dryRun
    };
  }
  function isSmartObjectLayer(layer) {
    if (!layer || isGroupLayer(layer)) return false;
    if (constants && constants.LayerKind && constants.LayerKind.SMARTOBJECT !== undefined && layer.kind === constants.LayerKind.SMARTOBJECT) return true;
    const k = String(layer.kind || '').toLowerCase();
    return k === 'smartobject' || k === '5';
  }
  function uxpLayerKindLabel(layer) {
    if (!layer) return 'layer';
    if (isGroupLayer(layer)) return (layer.isArtboard || layer.artboardEnabled) ? 'artboard' : 'group';
    if (isSmartObjectLayer(layer)) return 'smartObject';
    const k = String(layer.kind || '').toLowerCase();
    if ((constants && constants.LayerKind && layer.kind === constants.LayerKind.TEXT) || k === 'text') return 'text';
    return 'layer';
  }
  function collectUxpDescendantIds(container, outArr, depth = 0) {
    if (!container || !container.layers || depth > 10) return;
    for (const ch of container.layers) {
      if (!ch) continue;
      if (ch.id !== undefined && ch.id !== null) outArr.push(ch.id);
      if (isGroupLayer(ch) && ch.layers && ch.layers.length) {
        collectUxpDescendantIds(ch, outArr, depth + 1);
      }
    }
  }
  function uxpEnclosingInfo(doc, layer) {
    let cur = layer ? layer.parent : null;
    let parentArtboard = null;
    let topContainer = null;
    let immediateGroup = null;
    const ancestorIds = [];
    while (cur && cur !== doc) {
      if (isGroupLayer(cur)) {
        if (!immediateGroup) immediateGroup = cur;
        topContainer = cur;
        if (!parentArtboard && (cur.isArtboard || cur.artboardEnabled)) parentArtboard = cur;
        if (cur.id !== undefined && cur.id !== null) ancestorIds.push(cur.id);
      }
      cur = cur.parent;
    }
    return { parentArtboard, topContainer, immediateGroup, ancestorIds };
  }
  function buildUxpSourceRecord(doc, layer) {
    const enc = uxpEnclosingInfo(doc, layer);
    const descendantIds = [];
    if (isGroupLayer(layer)) collectUxpDescendantIds(layer, descendantIds, 0);
    const pContainer = enc.topContainer || enc.immediateGroup;
    return {
      id: layer.id,
      name: String(layer.name || ''),
      kind: isGroupLayer(layer) ? 'group' : 'smartObject',
      parentContainerId: pContainer ? pContainer.id : null,
      parentArtboardId: enc.parentArtboard ? enc.parentArtboard.id : null,
      parentArtboardBounds: enc.parentArtboard ? boundsToRect(enc.parentArtboard.bounds) : null,
      parentContainerBounds: pContainer ? boundsToRect(pContainer.bounds) : null,
      bounds: boundsToRect(layer.bounds),
      ancestorIds: enc.ancestorIds,
      descendantIds
    };
  }
  function collectUxpTargetChildren(container, depth, prefixPath, outList, refMap) {
    if (!container || !container.layers || !container.layers.length || depth > 5) return;
    for (let i = 0; i < container.layers.length; i++) {
      const ch = container.layers[i];
      if (!ch) continue;
      let isBg = false;
      try { isBg = !!ch.isBackgroundLayer; } catch (_) { isBg = false; }
      let locked = false;
      try { locked = !!(ch.allLocked || ch.locked); } catch (_) { locked = false; }
      const id = ch.id;
      if (id !== undefined && id !== null && refMap) refMap.set(String(id), ch);
      const path = prefixPath.concat([i]);
      outList.push({
        id,
        name: String(ch.name || ''),
        kind: uxpLayerKindLabel(ch),
        depth,
        indexPath: path,
        flatIndex: outList.length,
        reverseIndex: depth === 0 ? (container.layers.length - 1 - i) : -1,
        isBackground: isBg,
        locked
      });
      if (isGroupLayer(ch) && ch.layers && ch.layers.length) {
        collectUxpTargetChildren(ch, depth + 1, path, outList, refMap);
      }
    }
  }
  function gatherUxpLayerCopyDocInfo(doc, sourceIds, refMap, gatherOpts = {}) {
    const includeSources = gatherOpts.includeSources !== false;
    const includeBounds = gatherOpts.includeBounds !== false;
    const includeLocks = gatherOpts.includeLocks !== undefined ? gatherOpts.includeLocks : includeBounds;
    const lazyChildren = !!gatherOpts.lazyChildren;
    const activeList = Array.isArray(doc.activeLayers) ? doc.activeLayers : [];
    const selectedIds = new Set(activeList.map((l) => l && String(l.id)).filter(Boolean));
    const sourceIdSet = new Set((sourceIds || []).map((id) => String(id)));
    const sources = [];
    const sourceDescSet = new Set();

    function walkSources(container) {
      if (!container || !container.layers) return;
      for (const lyr of container.layers) {
        if (!lyr) continue;
        const lidStr = String(lyr.id);
        if (sourceIdSet.has(lidStr)) {
          const isAb = isGroupLayer(lyr) && (lyr.isArtboard || lyr.artboardEnabled);
          if (!isAb && (isGroupLayer(lyr) || isSmartObjectLayer(lyr))) {
            const rec = buildUxpSourceRecord(doc, lyr);
            sources.push(rec);
            if (refMap) refMap.set(lidStr, lyr);
            for (const did of rec.descendantIds) sourceDescSet.add(String(did));
            continue;
          }
        }
        if (isGroupLayer(lyr) && lyr.layers && lyr.layers.length) walkSources(lyr);
      }
    }
    if (includeSources && sourceIds && sourceIds.length) walkSources(doc);

    const childSelectedContainerIds = new Set();
    let selectedRefId = null;
    let needDeepWalk = false;
    for (const active of activeList) {
      if (!active) continue;
      const aidStr = String(active.id);
      if (sourceIdSet.has(aidStr) || sourceDescSet.has(aidStr)) continue;
      if (!isGroupLayer(active) && active.parent && active.parent !== doc && isGroupLayer(active.parent)) {
        const pIdStr = String(active.parent.id);
        if (!sourceIdSet.has(pIdStr) && !sourceDescSet.has(pIdStr)) {
          childSelectedContainerIds.add(pIdStr);
          if (selectedRefId === null) selectedRefId = active.id;
          needDeepWalk = true;
        }
      } else if (isGroupLayer(active) && active.parent && active.parent !== doc) {
        needDeepWalk = true;
      }
    }

    const targets = [];
    function walkTargets(container, depth, parentAbRect) {
      if (!container || !container.layers || depth > 5) return;
      for (const item of container.layers) {
        if (!item || !isGroupLayer(item)) continue;
        const isAb = depth === 0 && Boolean(item.isArtboard || item.artboardEnabled);
        const kind = isAb ? 'artboard' : 'group';
        const idStr = String(item.id);
        const isDirectSel = selectedIds.has(idStr) && !sourceIdSet.has(idStr) && !sourceDescSet.has(idStr);
        const isSel = isDirectSel || childSelectedContainerIds.has(idStr);
        const abRect = (includeBounds && isAb) ? boundsToRect(item.bounds) : parentAbRect;
        if (depth === 0 || isSel) {
          let locked = false;
          if (includeLocks) {
            try { locked = !!(item.allLocked || item.locked); } catch (_) { locked = false; }
          }
          const children = [];
          if (!lazyChildren) collectUxpTargetChildren(item, 0, [], children, refMap);
          if (refMap) refMap.set(idStr, item);
          targets.push({
            id: item.id,
            name: String(item.name || ''),
            kind,
            topLevel: depth === 0,
            selected: isSel,
            locked,
            bounds: includeBounds ? (isAb ? abRect : boundsToRect(item.bounds)) : null,
            artboardRect: (includeBounds && isAb) ? abRect : null,
            parentArtboardRect: (includeBounds && !isAb) ? parentAbRect : null,
            children,
            _ref: lazyChildren ? item : null
          });
        }
        if (needDeepWalk && item.layers && item.layers.length) walkTargets(item, depth + 1, abRect);
      }
    }
    walkTargets(doc, 0, null);

    return { sources, targets, selectedRefId };
  }
  async function pickLayerCopySources() {
    const doc = app.activeDocument;
    if (!doc) throw problem('NO_DOCUMENT', '请先打开 Photoshop 文档。');
    const activeList = Array.isArray(doc.activeLayers) ? doc.activeLayers : [];
    const sources = [];
    for (const lyr of activeList) {
      if (!lyr) continue;
      const isAb = isGroupLayer(lyr) && (lyr.isArtboard || lyr.artboardEnabled);
      if (!isAb && (isGroupLayer(lyr) || isSmartObjectLayer(lyr))) {
        sources.push({
          id: lyr.id,
          name: String(lyr.name || ''),
          kind: isGroupLayer(lyr) ? 'group' : 'smartObject'
        });
      }
    }
    if (!sources.length) {
      throw problem('NO_VALID_SOURCE', '请先在图层面板选中至少一个图层组或智能对象（不支持直接选画板或普通像素层）。');
    }
    return {
      documentId: doc.id,
      sources,
      skippedInvalid: Math.max(0, activeList.length - sources.length)
    };
  }
  async function scanLayerCopyTargets(options = {}) {
    const doc = app.activeDocument;
    if (!doc) throw problem('NO_DOCUMENT', '请先打开 Photoshop 文档。');
    const sourceIds = Array.isArray(options.sourceIds) ? options.sourceIds : [];
    const scope = ['artboards', 'groups'].includes(options.scope) ? options.scope : 'auto';
    const docInfo = gatherUxpLayerCopyDocInfo(doc, sourceIds, null, {
      includeSources: false,
      includeBounds: false,
      lazyChildren: true
    });
    const hasExplicitSelected = docInfo.targets.some((t) => t.selected);
    const hasAnyArtboard = docInfo.targets.some((t) => t.kind === 'artboard');
    const candidates = docInfo.targets.filter((tg) => {
      if (scope === 'artboards') return tg.kind === 'artboard';
      if (scope === 'groups') return tg.kind === 'group' && tg.topLevel !== false;
      if (hasExplicitSelected) return tg.selected;
      return hasAnyArtboard ? tg.kind === 'artboard' : (tg.kind === 'group' && tg.topLevel !== false);
    });
    const first = candidates[0] || null;
    const aggMap = new Map();
    const aggList = [];
    for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci];
      if ((!cand.children || !cand.children.length) && cand._ref) {
        cand.children = [];
        collectUxpTargetChildren(cand._ref, 0, [], cand.children, null);
      }
      const chList = cand.children || [];
      const seenInContainer = new Set();
      for (let cj = 0; cj < chList.length; cj++) {
        const ch = chList[cj];
        const baseNm = stripCopySuffix(ch.name);
        const key = `${baseNm}\u0000${ch.kind}\u0000${ch.depth}`;
        let entry = aggMap.get(key);
        if (!entry) {
          entry = {
            ...ch,
            baseName: baseNm,
            reverseFlatIndex: chList.length - 1 - cj,
            containerId: cand.id,
            hitCount: 0,
            totalTargets: candidates.length,
            hasCopyVariant: baseNm !== ch.name,
            fromFirst: ci === 0
          };
          aggMap.set(key, entry);
          aggList.push(entry);
        } else if (ch.name !== entry.name) {
          entry.hasCopyVariant = true;
        }
        if (!seenInContainer.has(key)) {
          seenInContainer.add(key);
          entry.hitCount++;
        }
        if (docInfo.selectedRefId !== null && String(ch.id) === String(docInfo.selectedRefId)) {
          entry.id = ch.id;
          entry.name = ch.name;
        }
      }
    }
    const firstPart = aggList.filter((x) => x.fromFirst);
    const extraPart = aggList.filter((x) => !x.fromFirst).sort((a, b) => b.hitCount - a.hitCount);
    const refCandidates = [...firstPart, ...extraPart];
    return {
      documentId: doc.id,
      targetCount: candidates.length,
      targetKind: first ? first.kind : '',
      firstTargetName: first ? first.name : '',
      hasExplicitSelected: scope === 'auto' && hasExplicitSelected,
      selectedRefId: docInfo.selectedRefId,
      refCandidates
    };
  }
  async function makeIndependentSmartObjectUxp(doc, srcLayer) {
    if (!srcLayer) return null;
    if (action && typeof action.batchPlay === 'function') {
      await action.batchPlay([
        { _obj: 'select', _target: [{ _ref: 'layer', _id: srcLayer.id }], makeVisible: false },
        { _obj: 'placedLayerMakeCopy' }
      ], {});
      return (doc.activeLayers && doc.activeLayers[0]) || null;
    }
    return typeof srcLayer.duplicate === 'function' ? await srcLayer.duplicate() : null;
  }
  async function convertNestedSmartObjectsUxp(doc, groupLayer) {
    if (!groupLayer || !groupLayer.layers || !action || typeof action.batchPlay !== 'function') return;
    const nested = [];
    function collect(container, depth = 0) {
      if (!container || !container.layers || depth > 8) return;
      for (const ch of container.layers) {
        if (!ch) continue;
        if (isGroupLayer(ch)) collect(ch, depth + 1);
        else if (isSmartObjectLayer(ch)) nested.push(ch);
      }
    }
    collect(groupLayer, 0);
    for (const so of nested) {
      let locked = false;
      try { locked = !!(so.allLocked || so.locked); } catch (_) { locked = false; }
      if (locked) continue;
      const soName = String(so.name || '');
      try {
        await action.batchPlay([
          { _obj: 'select', _target: [{ _ref: 'layer', _id: so.id }], makeVisible: false },
          { _obj: 'placedLayerMakeCopy' }
        ], {});
        const newSo = doc.activeLayers && doc.activeLayers[0];
        if (newSo && newSo !== so) {
          if (typeof so.delete === 'function') await so.delete();
          newSo.name = soName;
        }
      } catch (_) {}
    }
  }
  async function copyLayersToTargets(options = {}) {
    const doc = app.activeDocument;
    if (!doc) throw problem('NO_DOCUMENT', '请先打开 Photoshop 文档。');
    const sourceIds = Array.isArray(options.sourceIds) ? options.sourceIds : [];
    if (!sourceIds.length) throw problem('NO_SOURCE', '请先选中要复制的图层组或智能对象，并点击「拾取源」。');
    const refMap = new Map();
    const docInfo = gatherUxpLayerCopyDocInfo(doc, sourceIds, refMap, {
      includeSources: true,
      includeBounds: options.coordMode !== 'keep',
      includeLocks: true,
      lazyChildren: true
    });
    const scope = ['artboards', 'groups'].includes(options.scope) ? options.scope : 'auto';
    const hasExplicitSel = docInfo.targets.some((t) => t.selected);
    const hasAnyAb = docInfo.targets.some((t) => t.kind === 'artboard');
    for (const tg of docInfo.targets) {
      const matchCand = scope === 'artboards'
        ? tg.kind === 'artboard'
        : (scope === 'groups'
          ? (tg.kind === 'group' && tg.topLevel !== false)
          : (hasExplicitSel ? tg.selected : (hasAnyAb ? tg.kind === 'artboard' : (tg.kind === 'group' && tg.topLevel !== false))));
      if (matchCand && (!tg.children || !tg.children.length) && tg._ref) {
        tg.children = [];
        collectUxpTargetChildren(tg._ref, 0, [], tg.children, refMap);
      }
    }
    const plan = planLayerCopies(docInfo, options);
    if (!options.dryRun && plan.copiedCount > 0) {
      await core.executeAsModal(async (executionContext) => {
        const hostCtrl = executionContext && executionContext.hostControl;
        let suspendId = null;
        if (hostCtrl && typeof hostCtrl.suspendHistory === 'function') {
          try { suspendId = await hostCtrl.suspendHistory({ documentID: doc.id, name: '定点复制图层' }); } catch (_) { suspendId = null; }
        }
        try {
          const before = constants && constants.ElementPlacement ? constants.ElementPlacement.PLACEBEFORE : 'before';
          const after = constants && constants.ElementPlacement ? constants.ElementPlacement.PLACEAFTER : 'after';
          const inside = constants && constants.ElementPlacement ? constants.ElementPlacement.PLACEINSIDE : 'inside';

          async function isUxpSectionExpanded(layerId) {
            if (!action || typeof action.batchPlay !== 'function' || layerId === undefined || layerId === null) return null;
            try {
              const res = await action.batchPlay([{
                _obj: 'get',
                _target: [
                  { _ref: 'property', _property: 'layerSectionExpanded' },
                  { _ref: 'layer', _id: Number(layerId) }
                ]
              }], {});
              if (res && res[0] && res[0].layerSectionExpanded !== undefined) return !!res[0].layerSectionExpanded;
            } catch (_) {}
            return null;
          }
          async function collectUxpGroupsPostOrder(container, outArr, seenSet, onlyCollapsed, depth = 0) {
            if (!container || !container.layers || depth > 8) return;
            for (const ch of container.layers) {
              if (!ch || !isGroupLayer(ch)) continue;
              await collectUxpGroupsPostOrder(ch, outArr, seenSet, onlyCollapsed, depth + 1);
              if (ch.id !== undefined && ch.id !== null) {
                const k = String(ch.id);
                if (!seenSet.has(k)) {
                  if (!onlyCollapsed || (await isUxpSectionExpanded(ch.id)) === false) {
                    seenSet.add(k);
                    outArr.push(ch.id);
                  }
                }
              }
            }
          }

          const collapsedInnerGroupIds = [];
          const innerSeen = new Set();
          const collapsedOuterIds = [];
          const copiedGroupIds = [];
          const copiedGroupSeen = new Set();
          for (const item of plan.items) {
            if (item.skipped || !item.copies || !item.copies.length) continue;
            const tLayer = refMap.get(String(item.targetId));
            if (tLayer) {
              await collectUxpGroupsPostOrder(tLayer, collapsedInnerGroupIds, innerSeen, true, 0);
            }
            if ((await isUxpSectionExpanded(item.targetId)) === false) {
              collapsedOuterIds.push(item.targetId);
            }
          }

          for (const item of plan.items) {
            if (item.skipped || !item.copies || !item.copies.length) continue;
            const anchor = item.placement === 'inside'
              ? refMap.get(String(item.targetId))
              : refMap.get(String(item.anchorId));
            if (!anchor) continue;
            const placement = item.placement === 'before' ? before : (item.placement === 'after' ? after : inside);
            let prevDup = null;
            for (const cp of item.copies) {
              const srcLayer = refMap.get(String(cp.sourceId));
              if (!srcLayer) continue;
              const dup = cp.independentSO
                ? await makeIndependentSmartObjectUxp(doc, srcLayer)
                : (typeof srcLayer.duplicate === 'function' ? await srcLayer.duplicate() : null);
              if (!dup) continue;
              if (cp.independentNestedSO) {
                await convertNestedSmartObjectsUxp(doc, dup);
              }
              if ((cp.dx !== 0 || cp.dy !== 0) && typeof dup.translate === 'function') {
                await dup.translate(cp.dx, cp.dy);
              }
              if (typeof dup.move === 'function') {
                if (prevDup) await dup.move(prevDup, after);
                else await dup.move(anchor, placement);
              }
              if (cp.targetName) dup.name = cp.targetName;
              if (isGroupLayer(dup)) {
                await collectUxpGroupsPostOrder(dup, copiedGroupIds, copiedGroupSeen, false, 0);
                if (dup.id !== undefined && dup.id !== null && !copiedGroupSeen.has(String(dup.id))) {
                  copiedGroupSeen.add(String(dup.id));
                  copiedGroupIds.push(dup.id);
                }
              }
              prevDup = dup;
            }
          }
          if (action && typeof action.batchPlay === 'function') {
            const collapseList = [...copiedGroupIds, ...collapsedInnerGroupIds, ...collapsedOuterIds];
            for (const gid of collapseList) {
              try {
                await action.batchPlay([
                  { _obj: 'select', _target: [{ _ref: 'layer', _id: Number(gid) }], makeVisible: false },
                  { _obj: 'set', _target: [{ _ref: 'property', _property: 'layerSectionExpanded' }, { _ref: 'layer', _id: Number(gid) }], to: false }
                ], {});
              } catch (_) {}
            }
            try {
              await action.batchPlay([
                { _obj: 'selectNoLayers', _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }] }
              ], {});
            } catch (_) {}
          }
        } finally {
          if (suspendId !== null && hostCtrl && typeof hostCtrl.resumeHistory === 'function') {
            try { await hostCtrl.resumeHistory(suspendId); } catch (_) {}
          }
        }
      }, { commandName: '定点复制图层' });
    }
    return {
      documentId: doc.id,
      items: plan.items,
      totalTargets: plan.totalTargets,
      appliedTargets: plan.appliedTargets,
      copiedCount: plan.copiedCount,
      skippedCount: plan.skippedCount,
      dryRun: !!options.dryRun
    };
  }
  return { inspect, capture, captureLayerRef, apply, applyLayers, applyTextLayers, openSeparate, renameLayerGroups, batchArtboards, pickLayerCopySources, scanLayerCopyTargets, copyLayersToTargets };
}

module.exports = { createHost };
