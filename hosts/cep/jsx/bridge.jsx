#target photoshop
if (typeof JSON === 'undefined' || !JSON.stringify || !JSON.parse) {
    try { $.evalFile(File($.fileName).parent.fsName + '/json2.js'); } catch (_) {}
}

var Studio = Studio || {};

// 脚本自身的修改时间，显示在面板信息行上。
// 这轮调试最大的坑就是「改了代码但面板加载的还是旧的、服务进程也没重启」，
// 光看效果根本分不清是逻辑没修对还是代码没生效。有了这个标记就能一眼确认。
Studio.BUILD = (function () {
    try {
        var d = File($.fileName).modified;
        if (!d) return '';
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        return pad(d.getHours()) + ':' + pad(d.getMinutes());
    } catch (_) { return ''; }
})();

Studio.safe = function (fn) {
    try { return JSON.stringify({ ok: true, value: fn() }); }
    catch (error) {
        var detail = '';
        try { detail = (error && error.message) ? String(error.message) : String(error); } catch (_) { detail = ''; }
        var line = (error && typeof error.line === 'number') ? (' (line ' + error.line + ')') : '';
        return JSON.stringify({ ok: false, code: error.studioCode || 'HOST_ERROR', message: (error.studioMessage || detail || 'Photoshop 操作失败，请检查当前文档。') + line });
    }
};

Studio.fail = function (code, message) {
    var error = new Error(message);
    error.studioCode = code;
    error.studioMessage = message;
    throw error;
};

// ExtendScript 的异常不一定是 Error，有时是字符串或裸对象，
// 诊断信息必须能安全地转成文本带出去（之前的 catch(_){} 就是因为怕抛错而把原因吞了）。
Studio.msg = function (error) {
    try { return (error && error.message) ? String(error.message) : String(error); } catch (_) { return 'unknown'; }
};

// 把 {left,top,right,bottom} 打成一行，用于诊断输出。
Studio.rectText = function (r) {
    if (!r) return 'null';
    if (r.left === undefined) return String(r);
    return r.left + ',' + r.top + ',' + r.right + ',' + r.bottom;
};

Studio.selectionBounds = function (doc) {
    try {
        var b = doc.selection.bounds;
        return { left: b[0].as('px'), top: b[1].as('px'), right: b[2].as('px'), bottom: b[3].as('px') };
    } catch (_) { return null; }
};

Studio.layerBounds = function (doc) {
    // 原图层在画布上的实际范围。扩图应用阶段要靠它把生成结果裁成「只留新增边缘」，
    // 这是 Photoshop 自己算出来的数，比「分析导出 PNG 的 alpha 反解比例」可靠得多：
    // 后者一旦透明区被压平成白底、或照片边缘有半透明像素，整条链路就失效，
    // 结果就是「未能裁出新增区域」、不合并、停在新图层上。
    try {
        var b = doc.activeLayer.bounds;
        var rect = { left: b[0].as('px'), top: b[1].as('px'), right: b[2].as('px'), bottom: b[3].as('px') };
        if (!(rect.right - rect.left > 0) || !(rect.bottom - rect.top > 0)) return null;
        return rect;
    } catch (_) { return null; }
};

Studio.context = function (doc) {
    var layerId = null;
    var layerName = '';
    // 记下捕获时的活动图层，应用结果时要把生成内容合回这一层，
    // 而不是留一个独立的新图层（用户切换图层不会产生历史记录，所以必须靠 id 定位）。
    try { layerId = doc.activeLayer.id; layerName = doc.activeLayer.name || ''; } catch (_) { layerId = null; }
    return {
        documentId: doc.id,
        historyId: doc.activeHistoryState.id,
        width: Math.round(doc.width.as('px')),
        height: Math.round(doc.height.as('px')),
        colorMode: String(doc.mode),
        depth: String(doc.bitsPerChannel),
        activeLayerId: layerId,
        activeLayerName: layerName,
        layerBounds: Studio.layerBounds(doc),
        selectionBounds: Studio.selectionBounds(doc)
    };
};

Studio.requireRgb8 = function (doc) {
    if (doc.mode !== DocumentMode.RGB || doc.bitsPerChannel !== BitsPerChannelType.EIGHT)
        Studio.fail('UNSUPPORTED_DOCUMENT', '首版只支持 RGB 8 位文档。');
};

Studio.inspect = function () {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var doc = app.activeDocument;
        Studio.requireRgb8(doc);
        var info = Studio.context(doc);
        info.build = Studio.BUILD;
        return info;
    });
};

Studio.savePng = function (doc, file) {
    var options = new PNGSaveOptions();
    doc.saveAs(file, options, true, Extension.LOWERCASE);
};

Studio.selectTopVisibleLayer = function (doc) {
    // mergeVisibleLayers 在「当前图层不可见」时会报「合并可见图层当前不可用」，
    // 这里先选中最上方的可见图层（或直接新建一个可见图层兜底）。
    for (var i = 0; i < doc.layers.length; i++) {
        var layer = doc.layers[i];
        if (layer.visible) { doc.activeLayer = layer; return; }
    }
    // 没有可见图层时，新增一个透明可见图层
    doc.artLayers.add();
};

Studio.workArea = function (context) {
    var full = { left: 0, top: 0, right: context.width, bottom: context.height };
    if (context.width <= 4096 && context.height <= 4096) return full;
    var b = context.selectionBounds;
    if (!b) Studio.fail('NO_SELECTION', '大图局部编辑需要先选择区域。');
    if (Math.ceil(b.right) - Math.floor(b.left) > 4096 || Math.ceil(b.bottom) - Math.floor(b.top) > 4096)
        Studio.fail('SELECTION_TOO_LARGE', '选区超过 4096 像素，请缩小选区后重试。');
    function axis(length, start, end) {
        var size = Math.min(length, 4096, Math.max(512, Math.ceil(end) - Math.floor(start) + 512));
        var center = (start + end) / 2;
        var left = Math.max(0, Math.min(length - size, Math.floor(center - size / 2)));
        return [left, left + size];
    }
    var x = axis(context.width, b.left, b.right);
    var y = axis(context.height, b.top, b.bottom);
    return { left: x[0], top: y[0], right: x[1], bottom: y[1] };
};

Studio.cropToArea = function (doc, area) {
    doc.crop([UnitValue(area.left, 'px'), UnitValue(area.top, 'px'), UnitValue(area.right, 'px'), UnitValue(area.bottom, 'px')]);
};

Studio.findLayerById = function (container, id) {
    if (!container || !id) return null;
    var layers = container.layers;
    for (var i = 0; i < layers.length; i++) {
        var item = layers[i];
        try {
            if (item.id === id) return item;
            if (item.typename === 'LayerSet') {
                var found = Studio.findLayerById(item, id);
                if (found) return found;
            }
        } catch (_) { /* 个别图层属性不可读时跳过 */ }
    }
    return null;
};

// 由扩图比例反推「原照片在最终画布里的矩形」。
// 比例满足 left + right - 1 = 画布宽 / 原宽，所以原宽可直接反解出来。
Studio.innerRect = function (canvas, scales) {
    if (!scales) return null;
    var sx = Number(scales.left) + Number(scales.right) - 1;
    var sy = Number(scales.top) + Number(scales.bottom) - 1;
    if (!(sx > 0) || !(sy > 0)) return null;
    var width = canvas.width / sx;
    var height = canvas.height / sy;
    if (!(width > 0) || !(height > 0)) return null;
    var left = Math.round(width * (Number(scales.left) - 1));
    var top = Math.round(height * (Number(scales.top) - 1));
    var rect = { left: left, top: top, right: left + Math.round(width), bottom: top + Math.round(height) };
    // 合理性校验：反解结果必须落在画布内、且不小于画布的 1/4。
    // 比例要是来自滑块而不是画布透明边，算出来的矩形会离墙，宁可不动也不裁错。
    if (rect.left < 0 || rect.top < 0 || rect.right > canvas.width || rect.bottom > canvas.height) return null;
    if (rect.right - rect.left < canvas.width / 4 || rect.bottom - rect.top < canvas.height / 4) return null;
    return rect;
};

// 以前这里还有 selectRect / clearSelection / maskFromSelection 三个函数，用来「建选区→清除像素」
// 或「建选区→加图层蒙版」把结果裁成只剩新增边缘。它们在 PS CC 2018 中文版上都会报
// 「该功能不在这个版本的 Photoshop 中使用」（Dlt / Mk 两条 ActionManager 命令不可用），
// 所以整条路已废弃：现在改用 crop + duplicate 的纯 DOM 方案（见 applyExpand）。
// 两个候选范围是不是指着同一块照片。容差取画布的 2%：既要容得下半透明描边
// 和取整误差（几十像素），又不能让一整条透明带混过去。
Studio.sameRect = function (a, b, frame) {
    if (!a || !b) return false;
    var tolX = Math.max(4, frame.width * 0.02);
    var tolY = Math.max(4, frame.height * 0.02);
    return Math.abs(a.left - b.left) <= tolX && Math.abs(a.right - b.right) <= tolX
        && Math.abs(a.top - b.top) <= tolY && Math.abs(a.bottom - b.bottom) <= tolY;
};

// 由「捕获时的原图层范围」或「扩图比例」解出原照片在画布里的矩形。
// layout 分支说明画布是被 resize 出来的，原照片贴住左上角。
Studio.resolveInner = function (snapshot, frame, layout) {
    if (layout) {
        return {
            left: layout.left,
            top: layout.top,
            right: layout.left + snapshot.width,
            bottom: layout.top + snapshot.height
        };
    }
    // 比例来自画布透明边时，按比例反解出的矩形就是「画布减去透明区」，也就是原照片。
    // 而 layerBounds 只是活动图层的范围：用户把活动层停在底部那条透明带上时，它只是
    // 画面的一角。拿它当照片，整条带子会被当成新增区，结果贴到画布外面去——面板显示
    // 「已合并」、画布上却看不见。所以两个候选都在时先看它们是否一致，不一致信反解。
    var byScales = snapshot.scalesDerived ? Studio.innerRect(frame, snapshot.scales) : null;
    var lb = snapshot.layerBounds;
    if (lb) {
        var lbW = lb.right - lb.left;
        var lbH = lb.bottom - lb.top;
        // 图层铺满整张画布时它就不是「原照片」（多图层合并、或本来就没扩边），
        // 这个范围信不过，退到按比例反解。
        var coversAll = lbW >= frame.width * 0.98 && lbH >= frame.height * 0.98;
        if (!coversAll && lb.left >= 0 && lb.top >= 0 && lb.right <= frame.width && lb.bottom <= frame.height) {
            if (byScales && !Studio.sameRect(byScales, lb, frame)) return byScales;
            return { left: lb.left, top: lb.top, right: lb.right, bottom: lb.bottom };
        }
    }
    // 没有图层范围（活动层是空层/组，或 bounds 不可读）时再用比例反解。
    // 不再要求 scalesDerived 为真：innerRect 自身有「落在画布内、不小于画布 1/4」的校验。
    return byScales || Studio.innerRect(frame, snapshot.scales);
};

// 把「画布减去原照片」拆成最多 4 个矩形条带。
// 为什么要拆：整块裁掉原照片区只能靠「选区 + 清除」或「选区 + 蒙版」，而这两条命令
// 在 PS CC 2018 中文版上都会报「该功能不在这个版本的 Photoshop 中使用」。
// 逐条 crop 只用 DOM，稳定、无副作用，也不依赖选区状态。
Studio.newStrips = function (frame, inner) {
    var strips = [];
    var add = function (l, t, r, b) {
        l = Math.max(0, Math.round(l));
        t = Math.max(0, Math.round(t));
        r = Math.min(frame.width, Math.round(r));
        b = Math.min(frame.height, Math.round(b));
        if (r - l >= 1 && b - t >= 1) strips.push({ left: l, top: t, right: r, bottom: b });
    };
    // 只在「确实有扩张的那一侧」向内让 1px：比例是浮点反解出来的，取整误差会在照片
    // 边缘留一条透明缝，让 1px 出来能把接缝盖住；没扩张的边不让，避免凭空多出一条
    // 1px 的生成像素压在原图上。
    if (inner.left > 0) add(0, 0, inner.left + 1, frame.height);
    if (inner.right < frame.width) add(inner.right - 1, 0, frame.width, frame.height);
    if (inner.top > 0) add(inner.left, 0, inner.right, inner.top + 1);
    if (inner.bottom < frame.height) add(inner.left, inner.bottom - 1, inner.right, frame.height);
    return strips;
};

// 结果文档整体缩放到画布尺寸。模型输出会被量化到 16 的倍数（请求 1402 返回 1392
// 很常见），不先对齐的话，下面按条带裁切的坐标就会整体错位。
// 但「差十几个像素」和「差一截」是两回事：前者是量化误差，缩放对齐即可；后者说明
// 服务端没有按约定输出「画布尺寸 + 只有新增区有像素」的图，硬拉伸只会得到一张变形画面，
// 贴上去就是「扩展区糊成一片」。这种情况必须让调用方中断并单独打开结果。
Studio.fitSourceToFrame = function (source, frame) {
    var w = Math.round(source.width.as('px'));
    var h = Math.round(source.height.as('px'));
    if (w === frame.width && h === frame.height) return true;
    var toleranceW = Math.max(16, Math.round(frame.width * 0.02));
    var toleranceH = Math.max(16, Math.round(frame.height * 0.02));
    if (Math.abs(w - frame.width) > toleranceW || Math.abs(h - frame.height) > toleranceH)
        Studio.fail('RESULT_SIZE', '生成结果尺寸与画布对不上（' + w + '×' + h + ' / 画布 ' + frame.width + '×' + frame.height + '），结果将单独打开。');
    source.resizeImage(UnitValue(frame.width, 'px'), UnitValue(frame.height, 'px'));
    return true;
};

// 条带并集：结果图只在这块区域里有像素，对齐和校验都以它为基准。
Studio.stripUnion = function (strips) {
    var rect = null;
    for (var i = 0; i < strips.length; i++) {
        var s = strips[i];
        if (!rect) { rect = { left: s.left, top: s.top, right: s.right, bottom: s.bottom }; continue; }
        if (s.left < rect.left) rect.left = s.left;
        if (s.top < rect.top) rect.top = s.top;
        if (s.right > rect.right) rect.right = s.right;
        if (s.bottom > rect.bottom) rect.bottom = s.bottom;
    }
    return rect;
};

// 扩图结果落成**独立图层**，原图层不动。
//
// 服务端返回的结果图已经是「画布尺寸 + 只有新增区有像素」（两个供应商都在服务端
// 用 composeExpand 合成过），所以整层贴进来后，照片区 alpha=0、原图照旧透出来，
// 视觉上等价于「只贴新增区」；而原图层一个像素都不被改写。
//
// 以前为了「只贴新增区」做了「复制文档 → crop 成条带 → 复制图层 → 按绝对坐标平移 → 合并」。
// 前三步在 PS CC 2018 上都是静默杀手：crop 的边界解释随版本变、跨文档复制图层时落点
// 由 PS 自己决定（会按比例/居中放）、空图层的 bounds 也不一定为 0。任何一步错到底，
// 表现都完全一样——面板说「已合并到原图层」，画布上扩图区却整片透明，
// 也就是用户看到的「生成好了，一合并就不见了」，而且全程不报错。
// 合并这一步本身也已经去掉：不可逆、没法对比、还会破坏智能对象的可编辑性。
// 现在只保留一次图层复制：位置靠 bounds 反推，对不上就把原因带出去。
Studio.applyExpand = function (target, source, snapshot, frame, layout) {
    var out = { trimmed: false, merged: false, layer: null };
    Studio.trimReason = '';
    var inner = Studio.resolveInner(snapshot, frame, layout);
    if (!inner) {
        Studio.trimReason = 'no-inner lb=' + Studio.rectText(snapshot.layerBounds) + ' scales=' + Studio.rectText(snapshot.scales) + ' frame=' + frame.width + 'x' + frame.height;
        return out;
    }
    var strips = Studio.newStrips(frame, inner);
    if (!strips.length) {
        Studio.trimReason = 'full-canvas inner=' + Studio.rectText(inner);
        return out;
    }
    // 尺寸差太多说明这批像素不可信，让错误冒上去，由 apply 回退并让结果单独打开。
    Studio.fitSourceToFrame(source, frame);
    var union = Studio.stripUnion(strips);
    // 两条相邻边一起扩（右+下）时，新增区本身是 L 形，它的包围盒天然等于整幅画布：
    // 右边条带横跨全长、下边条带铺满全宽。这时候「bounds 等于画布」根本不是
    // 「模型画了整张画面」的证据——照旧用它判断，每次双向扩图都会误报一次
    // 「模型重写了整张画面」，而实际上图层里只有新增区有像素、照片区是透明的。
    // 只有「要扩的这块本身就接近整幅画布」时，包围盒等于画布才算证据。
    var unionCoversFrame = (union.right - union.left) >= frame.width * 0.98
        && (union.bottom - union.top) >= frame.height * 0.98;

    var layer = null;
    try {
        app.activeDocument = source;
        layer = source.activeLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
        app.activeDocument = target;
    } catch (e) {
        Studio.trimReason = 'place ' + Studio.msg(e);
        return out;
    }

    // 对齐：读图层真实 bounds 反推「结果图的画布原点」被放到了哪里，再平移回 (0,0)。
    // 不能假设复制过来就落在 (0,0)——那正是上一版栽的跟头。
    var before = layer.bounds;
    var bx0 = Math.round(Number(before[0].as('px')));
    var by0 = Math.round(Number(before[1].as('px')));
    var bw0 = Math.round(Number(before[2].as('px'))) - bx0;
    var bh0 = Math.round(Number(before[3].as('px'))) - by0;
    var ox = bx0 - union.left;
    var oy = by0 - union.top;
    // 结果本身就是整张画面时，条带并集不能用来反推原点（并集只是画布的一部分），
    // 只能把左上角对齐到画布原点，否则会把它整块推出去。
    if (bw0 >= frame.width * 0.98 && bh0 >= frame.height * 0.98) { ox = bx0; oy = by0; }
    if (ox || oy) { try { layer.translate(UnitValue(-ox, 'px'), UnitValue(-oy, 'px')); } catch (_) { /* 锁定的图层不能平移 */ } }

    var b = layer.bounds;
    var ax = Math.round(Number(b[0].as('px')));
    var ay = Math.round(Number(b[1].as('px')));
    var aw = Math.round(Number(b[2].as('px'))) - ax;
    var ah = Math.round(Number(b[3].as('px'))) - ay;
    var aligned = Math.abs(ax - union.left) <= 2 && Math.abs(ay - union.top) <= 2 && aw >= 1 && ah >= 1;
    // 结果是「整张画面」而不是「只有新增区」时不能合并：那样会把原照片一起替换掉
    // （看起来就像整图重绘）。这种留成独立图层，用户自己决定用不用。
    // 注意这条必须先判：整张画面时 bounds 从 0 开始，天然不满足「对齐到条带起点」。
    var fullFrame = !unionCoversFrame && aw >= frame.width * 0.98 && ah >= frame.height * 0.98;
    layer.name = 'AI 图像工坊 扩图';
    if (fullFrame || !aligned) {
        Studio.trimReason = fullFrame
            ? 'full-result ' + aw + 'x' + ah
            : 'align want=' + union.left + ',' + union.top + ' got=' + ax + ',' + ay + ' size=' + aw + 'x' + ah;
        // 名字里就写清楚是哪一种：只留一层「AI 图像工坊 扩图」时，用户没法判断
        // 它是「只补了边缘」还是「把整张画面重画了一遍」——这两者该怎么用完全不同。
        layer.name = fullFrame ? 'AI 图像工坊 扩图（整张画面）' : 'AI 图像工坊 扩图（未对齐）';
        out.layer = layer;
        out.trimmed = true;
        out.separate = true;
        return out;
    }

    // 扩图结果一律留成独立图层，原图层一个像素都不动。
    //
    // 之前是合并回原图层，看着「干净」，代价却是不可逆：合并完就没法对比模型补了什么、
    // 没法单独删掉重来，原图层若是智能对象或文字层，合并还会顺手把可编辑性毁掉，
    // 而这一切都不报错。独立图层叠上去视觉完全一样（照片区是透明的，原图照旧透出来），
    // 想合并随时 Ctrl+E——这个决定应该留给用户，而不是替用户做掉。
    out.trimmed = true;
    out.merged = false;
    out.separate = true;
    out.layer = layer;
    return out;
};

Studio.isolateActiveLayer = function (doc) {
    var target = doc.activeLayer;
    if (!target) return;
    var keep = {};
    var cur = target;
    while (cur && cur.typename !== 'Document') {
        try { if (cur.id) keep[cur.id] = true; } catch (_) {}
        cur = cur.parent;
    }
    var walk = function (layers) {
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            var isKeep = false;
            try { isKeep = !!keep[layer.id]; } catch (_) {}
            if (!isKeep) {
                try { layer.visible = false; } catch (_) {}
            } else {
                try { layer.visible = true; } catch (_) {}
                if (layer.typename === 'LayerSet' && layer !== target && layer.layers) walk(layer.layers);
            }
        }
    };
    walk(doc.layers);
};

Studio.capture = function (operation, options) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var original = app.activeDocument;
        Studio.requireRgb8(original);
        var context = Studio.context(original);
        if (operation === 'editMasked' && !context.selectionBounds)
            Studio.fail('NO_SELECTION', '请先框选需要编辑的区域。');
        var folder = Folder.temp;
        var token = String(new Date().getTime()) + '-' + String(Math.floor(Math.random() * 1000000));
        var imageFile = File(folder.fsName + '/studio-image-' + token + '.png');
        var duplicate = null;
        try {
            // 遮罩绝不在这里生成。makeSelectionPng 曾用 selection.fill() 在新建的
            // 灰度文档里画黑白矩形，但 ExtendScript 的 fill 走 action manager，
            // 在部分 PS 版本（含中文 CC 2018）会作用到前台的原文档而不是临时文档，
            // 把用户框选的那块直接填黑——生成过程中画面被破坏就是这么来的。
            // 现在只抓图；遮罩由 JS 侧用 context.selectionBounds 生成（与 UXP 一致）。
            duplicate = original.duplicate('AI IMAGE STUDIO capture', false);
            app.activeDocument = duplicate;
            if (options && options.captureSource === 'active') {
                Studio.isolateActiveLayer(duplicate);
            }
            // 只有 editMasked（含溶图，v1.17 起两者同一条链路）裁成「选区 + 一圈上下文」
            // 那一块；editWhole / expand 要整画布。
            var area = operation === 'editMasked' ? Studio.workArea(context) : { left: 0, top: 0, right: context.width, bottom: context.height };
            context.workArea = area;
            var cropped = area.left || area.top || area.right !== context.width || area.bottom !== context.height;
            // 注意：不调用 mergeVisibleLayers()。它在「活动图层不可见」等场景会报
            // 「合并可见图层当前不可用」并弹模态框阻塞。saveAs PNG 时 PS 会自动合成
            // 所有可见图层，无需手动合并。
            if (cropped) Studio.cropToArea(duplicate, area);
            Studio.savePng(duplicate, imageFile);
            context.operation = operation;
            context.scales = options && options.scales ? options.scales : null;
            return { context: context, imagePath: imageFile.fsName, maskPath: null, applyMaskPath: null };
        } catch (error) {
            if (imageFile.exists) imageFile.remove();
            throw error;
        } finally {
            if (duplicate) duplicate.close(SaveOptions.DONOTSAVECHANGES);
            app.activeDocument = original;
        }
    });
};

Studio.captureLayerRef = function () {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var original = app.activeDocument;
        Studio.requireRgb8(original);
        var context = Studio.context(original);
        if (!context.activeLayerId) Studio.fail('NO_LAYER', '当前没有选中的图层。');
        var folder = Folder.temp;
        var token = String(new Date().getTime()) + '-' + String(Math.floor(Math.random() * 1000000));
        var imageFile = File(folder.fsName + '/studio-ref-' + token + '.png');
        var duplicate = null;
        try {
            duplicate = original.duplicate('AI IMAGE STUDIO ref', false);
            app.activeDocument = duplicate;
            Studio.isolateActiveLayer(duplicate);
            var lb = context.layerBounds;
            var area = lb ? {
                left: Math.max(0, Math.min(context.width - 1, Math.round(lb.left))),
                top: Math.max(0, Math.min(context.height - 1, Math.round(lb.top))),
                right: Math.max(1, Math.min(context.width, Math.round(lb.right))),
                bottom: Math.max(1, Math.min(context.height, Math.round(lb.bottom)))
            } : { left: 0, top: 0, right: context.width, bottom: context.height };
            if (area.left || area.top || area.right !== context.width || area.bottom !== context.height) {
                Studio.cropToArea(duplicate, area);
            }
            Studio.savePng(duplicate, imageFile);
            return {
                imagePath: imageFile.fsName,
                docId: context.documentId,
                layerId: context.activeLayerId,
                layerName: context.activeLayerName || '当前图层',
                width: Math.max(1, area.right - area.left),
                height: Math.max(1, area.bottom - area.top)
            };
        } catch (error) {
            if (imageFile.exists) imageFile.remove();
            throw error;
        } finally {
            if (duplicate) duplicate.close(SaveOptions.DONOTSAVECHANGES);
            app.activeDocument = original;
        }
    });
};

Studio.revealSelectionMask = function () {
    var desc = new ActionDescriptor();
    var ref = new ActionReference();
    ref.putClass(charIDToTypeID('Chnl'));
    desc.putReference(charIDToTypeID('Nw  '), ref);
    var target = new ActionReference();
    target.putEnumerated(charIDToTypeID('Chnl'), charIDToTypeID('Chnl'), charIDToTypeID('Msk '));
    desc.putReference(charIDToTypeID('At  '), target);
    desc.putEnumerated(charIDToTypeID('Usng'), charIDToTypeID('UsrM'), charIDToTypeID('RvlS'));
    executeAction(charIDToTypeID('Mk  '), desc, DialogModes.NO);
};

// 模型会把输出尺寸量化到 16 的倍数（请求 1402 宽、实际返回 1392 是常态），
// 所以不能要求像素级一致：左上方向按比例取整，取整误差全部塞给右/下。
Studio.expandLayoutTolerant = function (snapshot, resultWidth, resultHeight) {
    var scales = snapshot.scales;
    if (!scales) return null;
    var left = Math.round(snapshot.width * (Number(scales.left) - 1));
    var top = Math.round(snapshot.height * (Number(scales.top) - 1));
    if (left < 0 || top < 0) return null;
    var right = resultWidth - snapshot.width - left;
    var bottom = resultHeight - snapshot.height - top;
    if (right < 0 || bottom < 0) return null;
    return { left: left, right: right, top: top, bottom: bottom };
};

// 把图层整体缩放到指定尺寸，并把左上角对齐到画布原点。
// 模型输出和画布差几像素时靠这个贴合，而不是放弃应用、另开一个文档。
Studio.scaleLayerToFrame = function (layer, targetWidth, targetHeight) {
    var b = layer.bounds;
    var curWidth = b[2].as('px') - b[0].as('px');
    var curHeight = b[3].as('px') - b[1].as('px');
    if (!(curWidth > 0) || !(curHeight > 0)) return false;
    var pctWidth = targetWidth / curWidth * 100;
    var pctHeight = targetHeight / curHeight * 100;
    if (Math.abs(pctWidth - 100) < 0.01 && Math.abs(pctHeight - 100) < 0.01) return true;
    var scaled = false;
    try {
        var desc = new ActionDescriptor();
        var ref = new ActionReference();
        ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
        desc.putReference(charIDToTypeID('null'), ref);
        var transform = new ActionDescriptor();
        transform.putUnitDouble(charIDToTypeID('Wdth'), charIDToTypeID('#Prc'), pctWidth);
        transform.putUnitDouble(charIDToTypeID('Hght'), charIDToTypeID('#Prc'), pctHeight);
        desc.putObject(charIDToTypeID('T   '), charIDToTypeID('Trnf'), transform);
        executeAction(charIDToTypeID('Trnf'), desc, DialogModes.NO);
        scaled = true;
    } catch (_) {
        scaled = false;
    }
    if (!scaled) {
        // 兜底：等比缩放，锚点固定在左上角，避免尺寸之外再叠一层位移误差
        layer.resize(Math.min(pctWidth, pctHeight), AnchorPosition.TOPLEFT);
    }
    var after = layer.bounds;
    var dx = -after[0].as('px');
    var dy = -after[1].as('px');
    if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) layer.translate(UnitValue(dx, 'px'), UnitValue(dy, 'px'));
    return true;
};

Studio.apply = function (resultPath, snapshot, maskPath) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('STALE_DOCUMENT', '原文档已关闭，结果将单独打开。');
        var target = app.activeDocument;
        var current = Studio.context(target);
        // 只比较「文档身份 + 画布尺寸」。历史记录 id 不能用：光是取消选区、
        // 切图层都会新增一条历史，拿它做校验会让等待期间的一切操作都变成「文档已变」，
        // 结果被迫另开新文档——这正是之前反复「跳到新画布」的原因之一。
        // 「切了文档」和「改了画布」要分开说，否则用户会去改画布大小（真机 2026-12-11 撞到）。
        if (current.documentId !== snapshot.documentId)
            Studio.fail('STALE_DOCUMENT', '这批结果属于另一个文档，请回到生成它的那个文档再点应用。');
        if (current.width !== snapshot.width || current.height !== snapshot.height)
            Studio.fail('STALE_DOCUMENT', '画布尺寸在等待期间变了（改过画布大小或裁切过），结果没法对齐，请重新生成。');
        var resultFile = File(resultPath);
        if (!resultFile.exists) Studio.fail('RESULT_MISSING', '生成结果文件不存在。');
        // 必须赶在 app.open 之前记录历史状态：打开结果文档后它就变成了前台文档，
        // 此时再读原文档的 activeHistoryState，Photoshop 会报
        // 「请求的动作要求目标文档是最前面的文档」，整个应用流程直接中断。
        var priorHistory = null;
        try { priorHistory = target.activeHistoryState; } catch (_) { priorHistory = null; }
        var source = null;
        var layer = null;
        var merged = false;
        var trimmed = false;
        var separate = false;
        var resized = false;
        // 诊断字段是全局的，每次应用前清一次，避免把上一次的失败原因带出来误导排查。
        Studio.trimReason = '';
        try {
            source = app.open(resultFile);
            // 同样要先取好：后面可能把前台切回原文档，届时再读 source.activeLayer 会报同一个错。
            var sourceLayer = source.activeLayer;
            // 这四个操作的结果都必须是整张画布（拆层也是每层一张整画布）。
            // 扩图单独走画布尺寸逻辑，放大走 openSeparate，都不在这里。
            if (snapshot.operation === 'editMasked' || snapshot.operation === 'editWhole' || snapshot.operation === 'cutout' || snapshot.operation === 'decompose') {
                var area = snapshot.workArea || { left: 0, top: 0, right: current.width, bottom: current.height };
                if (Math.round(source.width.as('px')) !== area.right - area.left || Math.round(source.height.as('px')) !== area.bottom - area.top)
                    Studio.fail('RESULT_SIZE', '结果尺寸与原文档不同，结果将单独打开。');
            }
            var resultWidth = Math.round(source.width.as('px'));
            var resultHeight = Math.round(source.height.as('px'));
            var isExpand = snapshot.operation === 'expand';
            var fitsCanvas = Math.abs(resultWidth - current.width) <= 16 && Math.abs(resultHeight - current.height) <= 16;
            // 画布本身就是最终画框：比例来自画布透明边（画布已经扩好），
            // 或者模型输出尺寸和画布基本一致。这两种情况都绝不能去动画布大小。
            var canvasIsFrame = isExpand && (!!snapshot.scalesDerived || fitsCanvas);
            var layout = null;
            if (isExpand && !canvasIsFrame) {
                layout = Studio.expandLayoutTolerant(snapshot, resultWidth, resultHeight);
                if (!layout) Studio.fail('EXPANSION_REVIEW', '模型返回的尺寸和扩图比例对不上，结果将单独打开。');
                app.activeDocument = target;
                if (layout.left || layout.top) { target.resizeCanvas(UnitValue(current.width + layout.left, 'px'), UnitValue(current.height + layout.top, 'px'), AnchorPosition.BOTTOMRIGHT); resized = true; }
                if (layout.right || layout.bottom) { target.resizeCanvas(UnitValue(resultWidth, 'px'), UnitValue(resultHeight, 'px'), AnchorPosition.TOPLEFT); resized = true; }
            }
            if (isExpand) {
                // 扩图不复制整层去覆盖：整层是「原图 + 重画过的背景」的完整重绘结果，
                // 直接盖上去会把原照片和背景一起替换掉（看起来就像「整图重绘」）。
                // applyExpand 只把新扩出来的边缘贴成独立图层，原图层保持原样。
                var frame = layout ? { width: resultWidth, height: resultHeight } : { width: current.width, height: current.height };
                var done = Studio.applyExpand(target, source, snapshot, frame, layout);
                trimmed = done.trimmed;
                merged = done.merged;
                separate = done.separate === true;
                layer = done.layer;
            } else {
                layer = sourceLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
                app.activeDocument = target;
                target.activeLayer = layer;
                if (snapshot.operation === 'editMasked' && snapshot.workArea) {
                    // 这里以前直接按 workArea 绝对坐标平移，隐含假设「复制到新文档就落在 (0,0)」。
                    // 同一个文件里 applyExpand 已经因为这个假设栽过一次：PS 把图层搬进
                    // 尺寸不同的文档时落点由它自己决定（实测会按比例/居中放置），
                    // 再叠一层绝对坐标平移就会整块偏出画布——而且全程不报错。
                    // 大画布的局部编辑（workArea 不在原点）会直接踩到。改成读真实 bounds 反推偏移。
                    var placed = layer.bounds;
                    var placedX = Math.round(Number(placed[0].as('px')));
                    var placedY = Math.round(Number(placed[1].as('px')));
                    var shiftX = snapshot.workArea.left - placedX;
                    var shiftY = snapshot.workArea.top - placedY;
                    if (shiftX || shiftY) layer.translate(UnitValue(shiftX, 'px'), UnitValue(shiftY, 'px'));
                    var norm = layer.bounds;
                    var normX = Math.round(Number(norm[0].as('px')));
                    var normY = Math.round(Number(norm[1].as('px')));
                    if (Math.abs(normX - snapshot.workArea.left) > 2 || Math.abs(normY - snapshot.workArea.top) > 2)
                        Studio.fail('RESULT_SIZE', '结果无法对齐到原选区位置（期望 ' + snapshot.workArea.left + ',' + snapshot.workArea.top + '，实际 ' + normX + ',' + normY + '），结果将单独打开。');
                }
                // 溶图在 v1.17 起与选区编辑同一条链路（快照里也是 editMasked），
                // 图层名不再单独区分——多一个分支只会让「这两个到底差在哪」更难解释。
                layer.name = snapshot.operation === 'editWhole' ? 'AI 图像工坊 整图重绘'
                    : snapshot.operation === 'cutout' ? 'AI 图像工坊 抠图'
                        : snapshot.operation === 'decompose' ? 'AI 图像工坊 分层'
                            : 'AI 图像工坊 选区编辑';
                if (snapshot.operation === 'editMasked') {
                    // 用抓图时读到的选区坐标重建选区，不再从遮罩文件加载。
                    // 遮罩文件已彻底移除：以前把它存成灰度 PNG 再 app.open 读回，
                    // 除了会污染原图，还在部分版本上因通道读取失败而报错。
                    // selectionBounds 是 capture 时从 doc.selection.bounds 只读拿到的，
                    // 坐标就是原文档坐标，直接 select 即可，全程不碰像素。
                    var b = snapshot.selectionBounds;
                    if (!b) Studio.fail('NO_SELECTION', '原选区已丢失，无法应用结果。');
                    var region = [
                        [UnitValue(b.left, 'px'), UnitValue(b.top, 'px')],
                        [UnitValue(b.right, 'px'), UnitValue(b.top, 'px')],
                        [UnitValue(b.right, 'px'), UnitValue(b.bottom, 'px')],
                        [UnitValue(b.left, 'px'), UnitValue(b.bottom, 'px')]
                    ];
                    target.selection.select(region, SelectionType.REPLACE, 0, false);
                    // 建图层蒙版（Mk '）在部分版本上会报「该功能不在这个版本的 Photoshop
                    // 中使用」。失败时保留整层并把原因带回面板，不要把已经贴好的结果整段回滚。
                    try { Studio.revealSelectionMask(); } catch (e) { Studio.trimReason = 'mask=' + Studio.msg(e); }
                }
            }
            return { documentId: target.id, layerId: layer ? layer.id : null, merged: merged, separate: separate, trimmed: trimmed, trimReason: Studio.trimReason || '', operation: snapshot.operation || null, layerName: layer ? layer.name : '' };
        } catch (error) {
            app.activeDocument = target;
            // 扩图可能已经 resize 过画布或并进了部分条带，失败了要整段回退，
            // 否则会在文档里留下「半张扩图」这种更难收拾的状态。
            // 但只在**真的动过文档**时回退：resized 改过画布、trimmed/merged 已经贴进条带。
            // 不能按「只要是扩图就回退」处理——那会把用户在等待期间做的操作（切图层、
            // 改画布、画别的东西）一起撤销，代价比这次失败本身还大。
            if ((resized || trimmed || merged) && priorHistory) {
                try { target.activeHistoryState = priorHistory; }
                catch (_) { Studio.fail('ROLLBACK_FAILED', '扩图回退失败，请检查当前文档的历史记录。'); }
            } else if (layer) {
                try { layer.remove(); } catch (_) { /* 已被合并时移除会失败，忽略 */ }
            }
            throw error;
        } finally {
            // 无论成功失败都要关掉临时打开的结果文档并把焦点还给原文档，
            // 否则出错时那张结果图会一直留在界面上，看起来就像「新建了画布」。
            if (source && source !== target) { try { source.close(SaveOptions.DONOTSAVECHANGES); } catch (_) {} }
            app.activeDocument = target;
        }
    });
};

// 拆层专用：N 张结果各自成一层，且必须是**一次**历史记录（Ctrl+Z 一下回到原样）。
// 逐张调用 apply 会让用户撤销 N 次，中途失败还会留下半个图层栈；
// 这里在一个 try 里做完，出错就把已经建的层删干净。
Studio.applyLayers = function (resultPaths, snapshot) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('STALE_DOCUMENT', '原文档已关闭，结果将单独打开。');
        var target = app.activeDocument;
        var current = Studio.context(target);
        // 同一个道理：「在另一个文档上点了应用」和「画布被改过」是两件事，混成一句，
        // 用户就去量画布了。这两个失败都不该静默另开文档——那会让人以为分层只出了一张。
        if (current.documentId !== snapshot.documentId)
            Studio.fail('STALE_DOCUMENT', '这批结果属于另一个文档，请回到生成它的那个文档再点应用。');
        if (current.width !== snapshot.width || current.height !== snapshot.height)
            Studio.fail('STALE_DOCUMENT', '画布尺寸在等待期间变了（改过画布大小或裁切过），结果没法对齐，请重新生成。');

        var paths = resultPaths || [];
        if (!paths.length) Studio.fail('NO_PREVIEW', '没有可应用的分层结果。');
        var created = [];
        var opened = [];
        var priorHistory = null;
        try { priorHistory = target.activeHistoryState; } catch (_) { priorHistory = null; }
        try {
            for (var i = 0; i < paths.length; i++) {
                var file = File(paths[i]);
                if (!file.exists) Studio.fail('RESULT_MISSING', '第 ' + (i + 1) + ' 层的结果文件不存在。');
                var source = app.open(file);
                opened.push(source);
                var sourceLayer = source.activeLayer;
                var w = Math.round(source.width.as('px'));
                var h = Math.round(source.height.as('px'));
                if (Math.abs(w - current.width) > 2 || Math.abs(h - current.height) > 2) {
                    source.close(SaveOptions.DONOTSAVECHANGES);
                    Studio.fail('RESULT_SIZE', '第 ' + (i + 1) + ' 层尺寸与画布不同，结果将单独打开。');
                }
                // **不要在复制之前把 target 切回前台**：PS 的跨文档复制图层只认
                // 「最前面的文档」当来源，先 app.activeDocument = target 再 duplicate，
                // 会直接抛「您只能从最前面的文档复制图层。」（真机 2026-12-11 撞到）。
                // 源文档是 app.open 刚打开的，本来就是前台，duplicate(target) 就够了。
                var layer = sourceLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
                // duplicate 一成功就立刻把焦点还给 target —— **再动这一层**。
                // 真机 2026-12-11 第二次撞（第 657 行 `layer.name`）：跨文档复制要求
                // 来源在前台，而给图层改名要求「这层所属的文档」在前台，两条规则压在同
                // 一处，顺序反了就是「请求的动作要求目标文档是最前面的文档。」。
                // apply() 一直是这么写的（duplicate 紧跟一行 activeDocument = target），
                // applyLayers 抄漏了，表现在画面上就是「报了错、一个图层都没有」。
                app.activeDocument = target;
                layer.name = 'AI 图像工坊 分层 ' + (i + 1);
                created.push(layer);
                // 此时 source 已经退到后台，close 不会把焦点带走；万一这个版本不让关
                // 后台文档，也不能因此丢掉已经铺好的层——留给 finally 再关一次。
                try { source.close(SaveOptions.DONOTSAVECHANGES); } catch (_) {}
                app.activeDocument = target;
            }
            app.activeDocument = target;
            var layers = [];
            for (var j = 0; j < created.length; j++) layers.push({ layerId: created[j].id, layerName: created[j].name });
            return { documentId: target.id, layers: layers, separate: true, merged: false, trimmed: true, operation: 'decompose' };
        } catch (error) {
            app.activeDocument = target;
            // 先删已建的层；历史记录也回退一次，兜住 PS 在 duplicate 时顺手加的历史。
            for (var k = created.length - 1; k >= 0; k--) { try { created[k].remove(); } catch (_) {} }
            if (priorHistory) { try { target.activeHistoryState = priorHistory; } catch (_) {} }
            throw error;
        } finally {
            for (var m = 0; m < opened.length; m++) { try { if (opened[m] !== target) opened[m].close(SaveOptions.DONOTSAVECHANGES); } catch (_) {} }
            app.activeDocument = target;
        }
    });
};

Studio.buildFontMap = function () {
    var byPs = {};
    var list = [];
    try {
        var fonts = app.fonts;
        for (var i = 0; i < fonts.length; i++) {
            var f = fonts[i];
            var ps = f.postScriptName;
            if (!ps) continue;
            var entry = {
                ps: String(ps),
                family: String(f.family || ''),
                style: String(f.style || ''),
                name: String(f.name || '')
            };
            byPs[entry.ps.toLowerCase()] = entry;
            list.push(entry);
        }
    } catch (_) {}
    return { byPs: byPs, list: list };
};

Studio.pickPostScriptFont = function (text, style, weight, fontMap) {
    var hasCJK = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(String(text || ''));
    var bold = weight === 'bold';
    var byPs = (fontMap && fontMap.byPs) || {};
    var list = (fontMap && fontMap.list) || [];
    var candidates = [];
    if (hasCJK) {
        if (style === 'serif') {
            candidates = ['SimSun', 'NSimSun', 'SongtiSC-Regular', 'STSong', 'SourceHanSerifCN-Regular', 'FangSong'];
        } else if (style === 'handwriting') {
            candidates = ['KaiTi', 'STKaiti', 'KaitiSC-Regular', 'STXingkai', 'FZShuTi'];
        } else if (bold) {
            candidates = ['MicrosoftYaHei-Bold', 'MicrosoftYaHeiBold', 'MicrosoftYaHeiUI-Bold', 'MicrosoftYaHeiUIBold', 'PingFangSC-Semibold', 'SourceHanSansCN-Bold', 'NotoSansCJKsc-Bold', 'DengXian-Bold', 'DengXianBold', 'SimHei', 'MicrosoftYaHei'];
        } else {
            candidates = ['MicrosoftYaHei', 'MicrosoftYaHeiUI', 'PingFangSC-Regular', 'SourceHanSansCN-Regular', 'NotoSansCJKsc-Regular', 'DengXian', 'SimHei'];
        }
    } else {
        if (style === 'serif') {
            candidates = bold ? ['TimesNewRomanPS-BoldMT', 'Georgia-Bold', 'TimesNewRomanPSMT'] : ['TimesNewRomanPSMT', 'Georgia', 'SimSun'];
        } else if (style === 'mono') {
            candidates = ['Consolas', 'CourierNewPSMT', 'Menlo-Regular'];
        } else if (style === 'handwriting') {
            candidates = ['SegoeScript', 'BrushScriptMT', 'KaiTi', 'ArialMT'];
        } else if (bold) {
            candidates = ['Arial-BoldMT', 'HelveticaNeue-Bold', 'SegoeUI-Bold', 'MicrosoftYaHei-Bold', 'MicrosoftYaHeiBold', 'ArialMT'];
        } else {
            candidates = ['ArialMT', 'HelveticaNeue', 'SegoeUI', 'MicrosoftYaHei'];
        }
    }
    var i;
    for (i = 0; i < candidates.length; i++) {
        var hit = byPs[candidates[i].toLowerCase()];
        if (hit) return { ps: hit.ps, isBold: /bold|black|heavy|semibold|demibold|simhei/i.test(hit.ps + ' ' + hit.style) };
    }
    if (bold) {
        var familyPattern = hasCJK ? /yahei|微软雅黑|pingfang|sourcehan|notosans|dengxian|等线|simhei|黑体/i : /arial|helvetica|segoe|yahei/i;
        for (i = 0; i < list.length; i++) {
            var e = list[i];
            if (familyPattern.test(e.family + ' ' + e.ps) && /bold|black|heavy|semibold|demibold/i.test(e.style + ' ' + e.ps)) {
                return { ps: e.ps, isBold: true };
            }
        }
    }
    if (hasCJK) {
        for (i = 0; i < list.length; i++) {
            var cjk = list[i];
            if (/yahei|微软雅黑|pingfang|simhei|simsun|song|hei|kai|sourcehan|notosans|dengxian/i.test(cjk.ps + ' ' + cjk.family)) {
                return { ps: cjk.ps, isBold: /bold|black|heavy|simhei/i.test(cjk.ps + ' ' + cjk.style) };
            }
        }
    }
    return { ps: '', isBold: false };
};

Studio.hexToRgbTriplet = function (hex) {
    var clean = String(hex || '#111111').replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return { r: 17, g: 17, b: 17 };
    return {
        r: parseInt(clean.slice(0, 2), 16),
        g: parseInt(clean.slice(2, 4), 16),
        b: parseInt(clean.slice(4, 6), 16)
    };
};

Studio.applyTextSpansAM = function (rawText, spans, fontSize, fontStyle, fontMap) {
    try {
        var desc = new ActionDescriptor();
        var ref = new ActionReference();
        ref.putEnumerated(charIDToTypeID('TxLr'), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
        desc.putReference(charIDToTypeID('null'), ref);
        var txDesc = new ActionDescriptor();
        txDesc.putString(charIDToTypeID('Txt '), rawText);
        var list = new ActionList();
        var offset = 0;
        for (var i = 0; i < spans.length; i++) {
            var sp = spans[i];
            var spText = String((sp && sp.text) || '').replace(/\r\n/g, '\n').replace(/\n/g, '\r');
            if (!spText) continue;
            var picked = Studio.pickPostScriptFont(spText, fontStyle || 'sans', sp.fontWeight || 'normal', fontMap);
            var rgb = Studio.hexToRgbTriplet(sp.color);
            var rangeDesc = new ActionDescriptor();
            rangeDesc.putInteger(charIDToTypeID('From'), offset);
            rangeDesc.putInteger(charIDToTypeID('T   '), offset + spText.length);
            var styleDesc = new ActionDescriptor();
            if (picked.ps) styleDesc.putString(stringIDToTypeID('fontPostScriptName'), picked.ps);
            styleDesc.putUnitDouble(charIDToTypeID('Sz  '), charIDToTypeID('#Pxl'), fontSize);
            if (sp.fontWeight === 'bold' && !picked.isBold) {
                styleDesc.putBoolean(stringIDToTypeID('syntheticBold'), true);
            }
            var clrDesc = new ActionDescriptor();
            clrDesc.putDouble(charIDToTypeID('Rd  '), rgb.r);
            clrDesc.putDouble(charIDToTypeID('Grn '), rgb.g);
            clrDesc.putDouble(charIDToTypeID('Bl  '), rgb.b);
            styleDesc.putObject(charIDToTypeID('Clr '), charIDToTypeID('RGBC'), clrDesc);
            rangeDesc.putObject(charIDToTypeID('TxtS'), charIDToTypeID('TxtS'), styleDesc);
            list.putObject(charIDToTypeID('Txtt'), rangeDesc);
            offset += spText.length;
        }
        if (!offset) return;
        txDesc.putList(charIDToTypeID('Txtt'), list);
        desc.putObject(charIDToTypeID('T   '), charIDToTypeID('TxLr'), txDesc);
        executeAction(charIDToTypeID('setd'), desc, DialogModes.NO);
    } catch (_) {}
};

Studio.applySubtleDropShadow = function () {
    try {
        var desc = new ActionDescriptor();
        var ref = new ActionReference();
        ref.putProperty(charIDToTypeID('Prpr'), charIDToTypeID('Lefx'));
        ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
        desc.putReference(charIDToTypeID('null'), ref);
        var lefx = new ActionDescriptor();
        lefx.putUnitDouble(charIDToTypeID('Scl '), charIDToTypeID('#Prc'), 100);
        var drsh = new ActionDescriptor();
        drsh.putBoolean(charIDToTypeID('enab'), true);
        drsh.putEnumerated(charIDToTypeID('Md  '), charIDToTypeID('BlnM'), charIDToTypeID('Mltp'));
        var clr = new ActionDescriptor();
        clr.putDouble(charIDToTypeID('Rd  '), 0);
        clr.putDouble(charIDToTypeID('Grn '), 0);
        clr.putDouble(charIDToTypeID('Bl  '), 0);
        drsh.putObject(charIDToTypeID('Clr '), charIDToTypeID('RGBC'), clr);
        drsh.putUnitDouble(charIDToTypeID('Opct'), charIDToTypeID('#Prc'), 48);
        drsh.putBoolean(charIDToTypeID('uglg'), true);
        drsh.putUnitDouble(charIDToTypeID('lagl'), charIDToTypeID('#Ang'), 120);
        drsh.putUnitDouble(charIDToTypeID('Dstn'), charIDToTypeID('#Pxl'), 2);
        drsh.putUnitDouble(charIDToTypeID('Ckmt'), charIDToTypeID('#Pxl'), 0);
        drsh.putUnitDouble(charIDToTypeID('blur'), charIDToTypeID('#Pxl'), 6);
        drsh.putUnitDouble(charIDToTypeID('Nose'), charIDToTypeID('#Prc'), 0);
        lefx.putObject(charIDToTypeID('DrSh'), charIDToTypeID('DrSh'), drsh);
        desc.putObject(charIDToTypeID('T   '), charIDToTypeID('Lefx'), lefx);
        executeAction(charIDToTypeID('setd'), desc, DialogModes.NO);
    } catch (_) {}
};

Studio.applyTextLayers = function (resultPaths, textLayers, snapshot) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('STALE_DOCUMENT', '原文档已关闭，无法应用提字分层结果。');
        var target = app.activeDocument;
        var current = Studio.context(target);
        if (current.documentId !== snapshot.documentId)
            Studio.fail('STALE_DOCUMENT', '这批结果属于另一个文档，请回到生成它的那个文档再点应用。');
        if (current.width !== snapshot.width || current.height !== snapshot.height)
            Studio.fail('STALE_DOCUMENT', '画布尺寸在等待期间变了（改过画布大小或裁切过），结果没法对齐，请重新生成。');

        var paths = resultPaths || [];
        if (!paths.length) Studio.fail('NO_PREVIEW', '没有可应用的无字底图结果。');
        var items = textLayers || [];
        var opened = [];
        var created = [];
        var group = null;
        var priorHistory = null;
        try { priorHistory = target.activeHistoryState; } catch (_) { priorHistory = null; }
        var prevRuler = app.preferences.rulerUnits;
        var prevType = app.preferences.typeUnits;
        try {
            app.preferences.rulerUnits = Units.PIXELS;
            app.preferences.typeUnits = TypeUnits.PIXELS;
            group = target.layerSets.add();
            group.name = 'AI 图像工坊 提字分层';

            for (var i = 0; i < paths.length; i++) {
                var file = File(paths[i]);
                if (!file.exists) Studio.fail('RESULT_MISSING', '第 ' + (i + 1) + ' 层图像文件不存在。');
                var source = app.open(file);
                opened.push(source);
                var w = Math.round(source.width.as('px'));
                var h = Math.round(source.height.as('px'));
                if (Math.abs(w - current.width) > 2 || Math.abs(h - current.height) > 2) {
                    source.close(SaveOptions.DONOTSAVECHANGES);
                    Studio.fail('RESULT_SIZE', '第 ' + (i + 1) + ' 层图像尺寸与画布不同，无法应用。');
                }
                var imgLayer = source.activeLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
                app.activeDocument = target;
                imgLayer.name = i === 0 ? '无字底图' : (i === 1 ? '前景主体' : '图像层 ' + (i + 1));
                Studio._moveLayerIntoContainerTop(group, imgLayer);
                created.push(imgLayer);
                try { source.close(SaveOptions.DONOTSAVECHANGES); } catch (_) {}
                app.activeDocument = target;
            }

            var fontMap = Studio.buildFontMap();
            var createdText = [];
            for (var t = items.length - 1; t >= 0; t--) {
                var item = items[t];
                var rawText = String((item && item.text) || '').replace(/\r\n/g, '\n').replace(/\n/g, '\r');
                if (!rawText) continue;
                var tl = group.artLayers.add();
                tl.kind = LayerKind.TEXT;
                var shortName = rawText.replace(/\r/g, ' ');
                if (shortName.length > 14) shortName = shortName.slice(0, 14) + '…';
                tl.name = '文字 · ' + shortName;
                var ti = tl.textItem;
                ti.kind = TextType.POINTTEXT;
                var fontSize = Math.max(8, Number(item.fontSize) || 24);
                ti.size = UnitValue(fontSize, 'px');
                var hex = String(item.color || '#111111').replace(/^#/, '');
                if (/^[0-9a-f]{6}$/i.test(hex)) {
                    var solid = new SolidColor();
                    solid.rgb.hexValue = hex.toUpperCase();
                    ti.color = solid;
                }
                var picked = Studio.pickPostScriptFont(rawText, item.fontStyle || 'sans', item.fontWeight || 'normal', fontMap);
                if (picked.ps) {
                    try { ti.font = picked.ps; } catch (_) {}
                }
                if (item.fontWeight === 'bold' && !picked.isBold) {
                    try { ti.fauxBold = true; } catch (_) {}
                }
                ti.justification = item.align === 'center' ? Justification.CENTER
                    : item.align === 'right' ? Justification.RIGHT
                        : Justification.LEFT;
                ti.position = [UnitValue(Number(item.left) || 0, 'px'), UnitValue((Number(item.top) || 0) + fontSize, 'px')];
                ti.contents = rawText;

                if (item.spans && item.spans.length > 1) {
                    target.activeLayer = tl;
                    Studio.applyTextSpansAM(rawText, item.spans, fontSize, item.fontStyle || 'sans', fontMap);
                    try {
                        ti.justification = item.align === 'center' ? Justification.CENTER
                            : item.align === 'right' ? Justification.RIGHT
                                : Justification.LEFT;
                    } catch (_) {}
                }

                var boxTgtL = Number(item.left) || 0;
                var boxTgtR = Number(item.right) || boxTgtL;
                try {
                    var b = tl.bounds;
                    var curL = b[0].as('px');
                    var curT = b[1].as('px');
                    var curR = b[2].as('px');
                    var curB = b[3].as('px');
                    var curW = curR - curL;
                    var tgtL = boxTgtL;
                    var tgtT = Number(item.top) || 0;
                    var tgtR = Number(item.right) || (tgtL + curW);
                    var tgtB = Number(item.bottom) || (tgtT + (curB - curT));
                    var tgtW = tgtR - tgtL;
                    boxTgtR = tgtR;
                    var angleAbs = Math.abs(Number(item.angle) || 0);
                    var minShrinkRatio = angleAbs >= 2 ? 0.50 : 0.72;
                    if (curW > 0 && tgtW > 20 && curW > tgtW * 1.12) {
                        var compactRaw = String(rawText || '').replace(/\s+/g, '');
                        if (compactRaw.length >= 5) {
                            var hScale = Math.max(66, Math.min(96, Math.round(((tgtW * 1.02) / curW) * 100)));
                            try {
                                ti.horizontalScale = hScale;
                                b = tl.bounds;
                                curL = b[0].as('px');
                                curT = b[1].as('px');
                                curR = b[2].as('px');
                                curB = b[3].as('px');
                                curW = curR - curL;
                            } catch (_) {}
                        }
                        if (curW > tgtW * 1.12) {
                            var minFitSize = Math.max(8, Math.round(fontSize * minShrinkRatio));
                            var fitSize = Math.max(minFitSize, Math.round(fontSize * ((tgtW * 1.02) / curW)));
                            if (fitSize < fontSize) {
                                fontSize = fitSize;
                                if (item.spans && item.spans.length > 1) {
                                    target.activeLayer = tl;
                                    Studio.applyTextSpansAM(rawText, item.spans, fontSize, item.fontStyle || 'sans', fontMap);
                                    try {
                                        ti.justification = item.align === 'center' ? Justification.CENTER
                                            : item.align === 'right' ? Justification.RIGHT
                                                : Justification.LEFT;
                                    } catch (_) {}
                                } else {
                                    ti.size = UnitValue(fontSize, 'px');
                                }
                                b = tl.bounds;
                                curL = b[0].as('px');
                                curT = b[1].as('px');
                                curR = b[2].as('px');
                                curB = b[3].as('px');
                            }
                        }
                    }
                    if (curR > curL && curB > curT) {
                        // 目标框是紧密贴合文字的包围盒：以几何中心对齐，避免字体微差被单边放大成整体左/右偏移
                        var dx = ((tgtL + tgtR) / 2) - ((curL + curR) / 2);
                        var dy = ((tgtT + tgtB) / 2) - ((curT + curB) / 2);
                        if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
                            tl.translate(UnitValue(dx, 'px'), UnitValue(dy, 'px'));
                        }
                    }
                } catch (_) {}

                var angle = Number(item.angle) || 0;
                if (Math.abs(angle) >= 2) {
                    try { tl.rotate(angle, AnchorPosition.MIDDLECENTER); } catch (_) {}
                }
                if (boxTgtL >= 4 && boxTgtR <= current.width - 4) {
                    try {
                        var fb = tl.bounds;
                        var fL = fb[0].as('px');
                        var fR = fb[2].as('px');
                        if (fR > fL && (fR - fL) <= current.width - 8) {
                            if (fL < 4) tl.translate(UnitValue(4 - fL, 'px'), UnitValue(0, 'px'));
                            else if (fR > current.width - 4) tl.translate(UnitValue((current.width - 4) - fR, 'px'), UnitValue(0, 'px'));
                        }
                    } catch (_) {}
                }
                if (item.hasShadow) {
                    target.activeLayer = tl;
                    Studio.applySubtleDropShadow();
                }
                created.push(tl);
                createdText.push({ layerId: tl.id, layerName: tl.name });
            }

            app.activeDocument = target;
            return {
                documentId: target.id,
                groupId: group ? group.id : null,
                groupName: group ? group.name : 'AI 图像工坊 提字分层',
                imageCount: paths.length,
                textCount: createdText.length,
                operation: 'extractText'
            };
        } catch (error) {
            app.activeDocument = target;
            if (group) { try { group.remove(); } catch (_) {} }
            for (var k = created.length - 1; k >= 0; k--) { try { created[k].remove(); } catch (_) {} }
            if (priorHistory) { try { target.activeHistoryState = priorHistory; } catch (_) {} }
            throw error;
        } finally {
            try { app.preferences.rulerUnits = prevRuler; } catch (_) {}
            try { app.preferences.typeUnits = prevType; } catch (_) {}
            for (var m = 0; m < opened.length; m++) { try { if (opened[m] !== target) opened[m].close(SaveOptions.DONOTSAVECHANGES); } catch (_) {} }
            app.activeDocument = target;
        }
    });
};

Studio.openSeparate = function (resultPath) {
    return Studio.safe(function () {
        var file = File(resultPath);
        if (!file.exists) Studio.fail('RESULT_MISSING', '生成结果文件不存在。');
        var doc = app.open(file);
        return { documentId: doc.id };
    });
};

Studio.stripCopySuffix = function (name) {
    var s = String(name || '');
    var cur = s;
    while (true) {
        var next = cur.replace(/\s+(?:拷贝|copy)(?:\s+\d+)?$/i, '');
        if (next === cur) break;
        cur = next;
    }
    var trimmed = cur.replace(/\s+$/, '');
    return trimmed ? trimmed : s;
};

Studio.stripGroupPrefix = function (name) {
    var s = String(name || '');
    var cur = s;
    while (true) {
        var next = cur.replace(/^\s*\[\d{1,4}\]\s*(?:[_\-.:：]\s*)?/, '');
        if (next === cur) {
            next = cur.replace(/^\s*\d{1,4}\s*[_\-.:：]\s*/, '');
        }
        next = next.replace(/^\s+/, '');
        if (!next || next === cur) break;
        cur = next;
    }
    return cur ? cur : s;
};

Studio.formatGroupPrefix = function (num, width, format) {
    var token = String(num);
    while (token.length < width) token = '0' + token;
    if (format === 'dash') return token + '-';
    if (format === 'dot') return token + '. ';
    if (format === 'bracket') return '[' + token + '] ';
    return token + '_';
};

Studio.formatCustomGroupName = function (baseName, num, width, format, seqPosition) {
    if (seqPosition === 'none') return baseName;
    if (seqPosition === 'before') return Studio.formatGroupPrefix(num, width, format) + baseName;
    var token = String(num);
    while (token.length < width) token = '0' + token;
    if (format === 'dash') return baseName + '-' + token;
    if (format === 'dot') return baseName + '.' + token;
    if (format === 'bracket') return baseName + ' [' + token + ']';
    return baseName + '_' + token;
};

Studio.replaceAllText = function (text, findText, replaceText) {
    var src = String(text || '');
    if (!findText) return src;
    return src.split(findText).join(String(replaceText === undefined ? '' : replaceText));
};

Studio._renameLayerItem = function (item) {
    if (typeof executeAction === 'function' && typeof ActionDescriptor === 'function' && typeof ActionReference === 'function' && item.id !== undefined && item.id !== null) {
        var lid = Number(item.id);
        var newName = String(item.name);
        try {
            var selDesc = new ActionDescriptor();
            var selRef = new ActionReference();
            selRef.putIdentifier(charIDToTypeID('Lyr '), lid);
            selDesc.putReference(charIDToTypeID('null'), selRef);
            selDesc.putBoolean(charIDToTypeID('MkVs'), false);
            executeAction(charIDToTypeID('slct'), selDesc, DialogModes.NO);

            var setDesc = new ActionDescriptor();
            var setRef = new ActionReference();
            setRef.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
            setDesc.putReference(charIDToTypeID('null'), setRef);
            var nameDesc = new ActionDescriptor();
            nameDesc.putString(charIDToTypeID('Nm  '), newName);
            setDesc.putObject(charIDToTypeID('T   '), charIDToTypeID('Lyr '), nameDesc);
            executeAction(charIDToTypeID('setd'), setDesc, DialogModes.NO);
        } catch (_) {}
        return;
    }
    if (item.ref) {
        try { item.ref.name = item.name; } catch (_) {}
    }
};

Studio._applyPendingGroupRenames = function () {
    var list = Studio._pendingGroupRenames || [];
    for (var i = 0; i < list.length; i++) {
        Studio._renameLayerItem(list[i]);
    }
    if (list.length > 0) {
        var doc = null;
        try { doc = app.activeDocument; } catch (_) { doc = null; }
        Studio._deselectAllLayers(doc);
    }
};

Studio._planWrapLayerGroupsInJsx = function (nodes, opts) {
    var wrapGroup = opts && opts.wrapGroup === 'wrap' ? 'wrap' : 'skip';
    var stripCopy = !!(opts && opts.stripCopy);
    var list = nodes || [];
    var items = [];
    var changes = [];
    var wrapped = 0;
    var skippedLocked = 0;
    var skippedGroup = 0;
    var skippedOther = 0;

    for (var i = 0; i < list.length; i++) {
        var node = list[i];
        if (!node) continue;
        var oldName = String(node.name || '');
        var reason = '';
        if (node.isBackground) {
            reason = 'background';
            skippedOther++;
        } else if (node.isArtboard) {
            reason = 'artboard';
            skippedOther++;
        } else if (node.locked) {
            reason = 'locked';
            skippedLocked++;
        } else if (node.isGroup && wrapGroup !== 'wrap') {
            reason = 'group';
            skippedGroup++;
        } else if (node.hasSelectedAncestor) {
            reason = 'ancestor';
            skippedOther++;
        }

        if (reason) {
            items.push({
                id: node.id,
                oldName: oldName,
                newName: oldName,
                depth: node.depth || 0,
                changed: false,
                skipped: true,
                reason: reason,
                op: 'wrap'
            });
            continue;
        }

        var base = stripCopy ? Studio.stripCopySuffix(oldName) : oldName;
        var groupName = base.replace(/^\s+|\s+$/g, '') ? base : (oldName || '图层组');
        wrapped++;
        changes.push({ id: node.id, ref: node.ref, parentRef: node.parentRef, groupName: groupName });
        items.push({
            id: node.id,
            oldName: oldName,
            newName: groupName,
            depth: node.depth || 0,
            changed: true,
            skipped: false,
            reason: '',
            op: 'wrap'
        });
    }

    return {
        items: items,
        changes: changes,
        total: items.length,
        wrapped: wrapped,
        renamed: wrapped,
        skippedLocked: skippedLocked,
        skippedGroup: skippedGroup,
        skippedOther: skippedOther
    };
};

Studio._applyPendingWrapGroups = function () {
    var payload = Studio._pendingWrapGroups;
    if (!payload || !payload.items || !payload.items.length) return;
    var doc = payload.doc;
    var list = payload.items;
    var placeBefore = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEBEFORE) ? ElementPlacement.PLACEBEFORE : 'before';
    var placeInside = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEATBEGINNING) ? ElementPlacement.PLACEATBEGINNING : 'beginning';
    var createdIds = [];

    for (var i = 0; i < list.length; i++) {
        var it = list[i];
        var lyr = it.ref;
        if (!lyr) continue;
        var container = it.parentRef || doc;
        var grp = null;
        if (container && container.layerSets && typeof container.layerSets.add === 'function') {
            grp = container.layerSets.add();
        } else if (doc && doc.layerSets && typeof doc.layerSets.add === 'function') {
            grp = doc.layerSets.add();
        }
        if (!grp) continue;
        if (typeof grp.move === 'function') {
            try { grp.move(lyr, placeBefore); } catch (_) {}
        }
        Studio._moveLayerIntoContainerTop(grp, lyr);
        Studio._renameLayerItem({ id: grp.id, ref: grp, name: it.groupName });
        if (grp.id !== undefined && grp.id !== null) createdIds.push(grp.id);
    }

    if (createdIds.length > 0) {
        if (payload.collapse !== false) {
            Studio._collapseLayerContainers(doc, createdIds, false);
        } else {
            Studio._deselectAllLayers(doc);
        }
    }
};

Studio._wrapLayersInGroups = function (doc, opts) {
    var scope = opts && opts.scope === 'top' ? 'top' : 'selected';
    var wrapGroup = opts && opts.wrapGroup === 'wrap' ? 'wrap' : 'skip';
    var dryRun = !!(opts && opts.dryRun);
    var collapse = !(opts && opts.collapse === false);
    var candidates = [];

    if (scope === 'selected') {
        var selectedIds = Studio._selectedLayerIds(doc);
        var hasAnySelected = false;
        for (var k in selectedIds) {
            if (Object.prototype.hasOwnProperty.call(selectedIds, k)) { hasAnySelected = true; break; }
        }
        if (!hasAnySelected) Studio.fail('NO_SELECTED_LAYERS', '请先选中一个或多个需要打组的图层。');

        function walkSelected(container, depth, parentLocked, hasSelAncestor) {
            var list = container && container.layers ? container.layers : [];
            for (var i = 0; i < list.length; i++) {
                var lyr = list[i];
                if (!lyr) continue;
                var isGrp = lyr.typename === 'LayerSet';
                var isAb = isGrp ? Studio._isArtboardLayer(lyr) : false;
                var isBg = false;
                if (!isGrp) {
                    try { isBg = !!lyr.isBackgroundLayer; } catch (_) { isBg = false; }
                }
                var locked = !!parentLocked;
                if (!locked) {
                    try { locked = !!lyr.allLocked; } catch (_) { locked = false; }
                }
                var isSel = lyr.id !== undefined && lyr.id !== null && !!selectedIds[lyr.id];
                var willWrap = isSel && !isBg && !isAb && !locked && (!isGrp || wrapGroup === 'wrap') && !hasSelAncestor;
                if (isSel) {
                    candidates.push({
                        id: lyr.id,
                        ref: lyr,
                        parentRef: container,
                        name: String(lyr.name || ''),
                        isGroup: isGrp,
                        isArtboard: isAb,
                        isBackground: isBg,
                        locked: locked,
                        depth: depth,
                        hasSelectedAncestor: !!hasSelAncestor
                    });
                }
                if (isGrp && lyr.layers && lyr.layers.length) {
                    walkSelected(lyr, depth + 1, locked, hasSelAncestor || willWrap);
                }
            }
        }
        walkSelected(doc, 0, false, false);
    } else {
        var topList = doc && doc.layers ? doc.layers : [];
        for (var j = 0; j < topList.length; j++) {
            var topLyr = topList[j];
            if (!topLyr) continue;
            var topIsGrp = topLyr.typename === 'LayerSet';
            var topIsAb = topIsGrp ? Studio._isArtboardLayer(topLyr) : false;
            var topIsBg = false;
            if (!topIsGrp) {
                try { topIsBg = !!topLyr.isBackgroundLayer; } catch (_) { topIsBg = false; }
            }
            var topLocked = false;
            try { topLocked = !!topLyr.allLocked; } catch (_) { topLocked = false; }
            candidates.push({
                id: topLyr.id,
                ref: topLyr,
                parentRef: doc,
                name: String(topLyr.name || ''),
                isGroup: topIsGrp,
                isArtboard: topIsAb,
                isBackground: topIsBg,
                locked: topLocked,
                depth: 0,
                hasSelectedAncestor: false
            });
        }
    }

    var plan = Studio._planWrapLayerGroupsInJsx(candidates, opts);
    if (!dryRun && plan.changes.length > 0) {
        Studio._pendingWrapGroups = { doc: doc, items: plan.changes, collapse: collapse };
        var prevDialogs = null;
        var hasDialogs = typeof DialogModes !== 'undefined' && typeof app.displayDialogs !== 'undefined';
        if (hasDialogs) {
            try { prevDialogs = app.displayDialogs; app.displayDialogs = DialogModes.NO; } catch (_) { hasDialogs = false; }
        }
        try {
            if (typeof doc.suspendHistory === 'function') {
                doc.suspendHistory('批量分别打组', 'Studio._applyPendingWrapGroups()');
            } else {
                Studio._applyPendingWrapGroups();
            }
        } finally {
            Studio._pendingWrapGroups = null;
            if (hasDialogs) {
                try { app.displayDialogs = prevDialogs; } catch (_) {}
            }
        }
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
        dryRun: dryRun
    };
};

Studio._planSmartObjectsInJsx = function (nodes, opts) {
    var existingSmart = opts && opts.existingSmart === 'wrap' ? 'wrap' : 'skip';
    var stripCopy = !!(opts && opts.stripCopy);
    var list = nodes || [];
    var items = [];
    var changes = [];
    var converted = 0;
    var skippedLocked = 0;
    var skippedSmart = 0;
    var skippedOther = 0;

    for (var i = 0; i < list.length; i++) {
        var node = list[i];
        if (!node) continue;
        var oldName = String(node.name || '');
        var reason = '';
        if (node.isBackground) {
            reason = 'background';
            skippedOther++;
        } else if (node.isArtboard) {
            reason = 'artboard';
            skippedOther++;
        } else if (node.locked) {
            reason = 'locked';
            skippedLocked++;
        } else if (node.isGroup && node.isEmptyGroup) {
            reason = 'empty';
            skippedOther++;
        } else if (node.isSmartObject && existingSmart !== 'wrap') {
            reason = 'smart';
            skippedSmart++;
        } else if (node.hasSelectedAncestor) {
            reason = 'ancestor';
            skippedOther++;
        }

        if (reason) {
            items.push({
                id: node.id,
                oldName: oldName,
                newName: oldName,
                depth: node.depth || 0,
                changed: false,
                skipped: true,
                reason: reason,
                op: 'smart'
            });
            continue;
        }

        var base = stripCopy ? Studio.stripCopySuffix(oldName) : oldName;
        var targetName = base.replace(/^\s+|\s+$/g, '') ? base : (oldName || '智能对象');
        converted++;
        changes.push({ id: node.id, ref: node.ref, oldName: oldName, targetName: targetName });
        items.push({
            id: node.id,
            oldName: oldName,
            newName: targetName,
            depth: node.depth || 0,
            changed: true,
            skipped: false,
            reason: '',
            op: 'smart'
        });
    }

    return {
        items: items,
        changes: changes,
        total: items.length,
        converted: converted,
        renamed: converted,
        skippedLocked: skippedLocked,
        skippedSmart: skippedSmart,
        skippedOther: skippedOther
    };
};

Studio._applyPendingSmartObjects = function () {
    var payload = Studio._pendingSmartObjects;
    if (!payload || !payload.items || !payload.items.length) return;
    var doc = payload.doc;
    var list = payload.items;
    var hasAm = typeof executeAction === 'function' && typeof stringIDToTypeID === 'function' && typeof ActionDescriptor === 'function';

    for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (hasAm) {
            Studio._selectLayerById(doc, it.id);
            executeAction(stringIDToTypeID('newPlacedLayer'), new ActionDescriptor(), DialogModes.NO);
            if (it.targetName !== it.oldName) {
                var active = null;
                try { active = doc.activeLayer; } catch (_) { active = null; }
                if (active) {
                    Studio._renameLayerItem({ id: active.id, ref: active, name: it.targetName });
                }
            }
        } else if (it.ref) {
            if (typeof it.ref.convertToSmartObject === 'function') {
                it.ref.convertToSmartObject();
            } else {
                it.ref.kind = (typeof LayerKind !== 'undefined' && LayerKind.SMARTOBJECT !== undefined) ? LayerKind.SMARTOBJECT : 'SMARTOBJECT';
            }
            if (it.targetName !== it.oldName) {
                it.ref.name = it.targetName;
            }
        }
    }

    Studio._deselectAllLayers(doc);
};

Studio._convertLayersToSmartObjects = function (doc, opts) {
    var scope = opts && (opts.scope === 'active_children' || opts.scope === 'top_layers' || opts.scope === 'top_groups') ? opts.scope : 'selected';
    var existingSmart = opts && opts.existingSmart === 'wrap' ? 'wrap' : 'skip';
    var dryRun = !!(opts && opts.dryRun);
    var candidates = [];

    function pushLayerCandidate(lyr, depth, parentLocked, hasSelAncestor) {
        var isGrp = lyr.typename === 'LayerSet';
        var isEmptyGrp = isGrp && (!lyr.layers || !lyr.layers.length);
        var isAb = isGrp ? Studio._isArtboardLayer(lyr) : false;
        var isBg = false;
        if (!isGrp) {
            try { isBg = !!lyr.isBackgroundLayer; } catch (_) { isBg = false; }
        }
        var isSo = !isGrp && Studio._isSmartObjectLayer(lyr);
        var locked = !!parentLocked;
        if (!locked) {
            try { locked = !!lyr.allLocked; } catch (_) { locked = false; }
        }
        candidates.push({
            id: lyr.id,
            ref: lyr,
            name: String(lyr.name || ''),
            isGroup: isGrp,
            isEmptyGroup: isEmptyGrp,
            isArtboard: isAb,
            isBackground: isBg,
            isSmartObject: isSo,
            locked: locked,
            depth: depth,
            hasSelectedAncestor: !!hasSelAncestor
        });
        return !isBg && !isAb && !locked && !isEmptyGrp && (!isSo || existingSmart === 'wrap') && !hasSelAncestor;
    }

    if (scope === 'selected') {
        var selectedIds = Studio._selectedLayerIds(doc);
        var hasAnySelected = false;
        for (var k in selectedIds) {
            if (Object.prototype.hasOwnProperty.call(selectedIds, k)) { hasAnySelected = true; break; }
        }
        if (!hasAnySelected) Studio.fail('NO_SELECTED_LAYERS', '请先选中一个或多个需要转为智能对象的图层或分组。');

        function walkSelected(container, depth, parentLocked, hasSelAncestor) {
            var list = container && container.layers ? container.layers : [];
            for (var i = 0; i < list.length; i++) {
                var lyr = list[i];
                if (!lyr) continue;
                var isGrp = lyr.typename === 'LayerSet';
                var locked = !!parentLocked;
                if (!locked) {
                    try { locked = !!lyr.allLocked; } catch (_) { locked = false; }
                }
                var isSel = lyr.id !== undefined && lyr.id !== null && !!selectedIds[lyr.id];
                var willConvert = false;
                if (isSel) {
                    willConvert = pushLayerCandidate(lyr, depth, parentLocked, hasSelAncestor);
                }
                if (isGrp && lyr.layers && lyr.layers.length) {
                    walkSelected(lyr, depth + 1, locked, hasSelAncestor || willConvert);
                }
            }
        }
        walkSelected(doc, 0, false, false);
    } else if (scope === 'active_children') {
        var active = null;
        try { active = doc.activeLayer; } catch (_) { active = null; }
        if (!active) Studio.fail('NO_ACTIVE_GROUP', '请先选中一个图层组，或选中某个图层组内的图层。');
        var groupRef = active.typename === 'LayerSet' ? active : (active.parent && active.parent.typename === 'LayerSet' ? active.parent : null);
        if (!groupRef) Studio.fail('NO_ACTIVE_GROUP', '请先选中一个图层组，或选中某个图层组内的图层。');
        var grpLocked = false;
        try { grpLocked = !!groupRef.allLocked; } catch (_) { grpLocked = false; }
        var chList = groupRef.layers || [];
        for (var ci = 0; ci < chList.length; ci++) {
            if (chList[ci]) pushLayerCandidate(chList[ci], 0, grpLocked, false);
        }
    } else {
        var topList = doc && doc.layers ? doc.layers : [];
        for (var j = 0; j < topList.length; j++) {
            var topLyr = topList[j];
            if (!topLyr) continue;
            var topIsGrp = topLyr.typename === 'LayerSet';
            if (scope === 'top_layers' && topIsGrp) continue;
            if (scope === 'top_groups' && (!topIsGrp || Studio._isArtboardLayer(topLyr))) continue;
            pushLayerCandidate(topLyr, 0, false, false);
        }
    }

    var plan = Studio._planSmartObjectsInJsx(candidates, opts);
    if (!dryRun && plan.changes.length > 0) {
        Studio._pendingSmartObjects = { doc: doc, items: plan.changes };
        var prevDialogs = null;
        var hasDialogs = typeof DialogModes !== 'undefined' && typeof app.displayDialogs !== 'undefined';
        if (hasDialogs) {
            try { prevDialogs = app.displayDialogs; app.displayDialogs = DialogModes.NO; } catch (_) { hasDialogs = false; }
        }
        try {
            if (typeof doc.suspendHistory === 'function') {
                doc.suspendHistory('批量转为智能对象', 'Studio._applyPendingSmartObjects()');
            } else {
                Studio._applyPendingSmartObjects();
            }
        } finally {
            Studio._pendingSmartObjects = null;
            if (hasDialogs) {
                try { app.displayDialogs = prevDialogs; } catch (_) {}
            }
        }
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
        dryRun: dryRun
    };
};

Studio.renameLayerGroups = function (options) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var doc = app.activeDocument;
        var opts = options || {};
        if (opts.action === 'wrap') {
            return Studio._wrapLayersInGroups(doc, opts);
        }
        if (opts.action === 'smart') {
            return Studio._convertLayersToSmartObjects(doc, opts);
        }
        var scope = opts.scope === 'nested' || opts.scope === 'active' || opts.scope === 'all_layers' ? opts.scope : 'top';
        var reverse = opts.direction === 'bottom_up';
        var format = opts.format || 'underscore';
        var action = opts.action || (format === 'none' ? 'clean' : 'prefix');
        var renameKind = opts.renameKind === 'replace' ? 'replace' : 'custom';
        var customName = String(opts.customName === undefined ? '' : opts.customName).replace(/^\s+|\s+$/g, '');
        var seqPosition = opts.seqPosition === 'before' || opts.seqPosition === 'none' ? opts.seqPosition : 'after';
        var findText = String(opts.findText === undefined ? '' : opts.findText);
        var replaceText = String(opts.replaceText === undefined ? '' : opts.replaceText);
        var digitsOpt = String(opts.digits || 'auto');
        var stripExisting = opts.stripExisting !== false;
        var stripCopy = opts.stripCopy !== false;
        var dryRun = !!opts.dryRun;
        var startRaw = Number(opts.startIndex === undefined ? 1 : opts.startIndex);
        var startIndex = isNaN(startRaw) ? 1 : Math.max(0, Math.min(9999, Math.floor(startRaw)));

        if (action === 'rename' && renameKind === 'custom' && !customName) {
            Studio.fail('EMPTY_NEW_NAME', '请输入要统一改成的名称，例如「主图」。');
        }
        if (action === 'rename' && renameKind === 'replace' && !findText) {
            Studio.fail('EMPTY_FIND_TEXT', '请输入要查找的文字（替换为留空可删除指定文字）。');
        }

        var rootContainer = doc;
        if (scope === 'active') {
            var active = null;
            try { active = doc.activeLayer; } catch (_) { active = null; }
            if (!active) Studio.fail('NO_ACTIVE_GROUP', '请先选中一个图层组，或选中某个图层组内的图层。');
            if (active.typename === 'LayerSet') {
                rootContainer = active;
            } else if (active.parent && active.parent.typename === 'LayerSet') {
                rootContainer = active.parent;
            } else {
                Studio.fail('NO_ACTIVE_GROUP', '请先选中一个图层组，或选中某个图层组内的图层。');
            }
        }

        var items = [];
        var changes = [];
        var renamed = 0;
        var skippedLocked = 0;
        var unchanged = 0;
        var includeAll = scope === 'all_layers';

        function walk(container, depth, parentLocked) {
            var rawList = includeAll
                ? (container && container.layers ? container.layers : [])
                : (container && container.layerSets ? container.layerSets : []);
            if (!rawList.length) return;
            var sets = [];
            var i;
            for (i = 0; i < rawList.length; i++) {
                var cand = rawList[i];
                if (includeAll && cand.typename !== 'LayerSet') {
                    var isBg = false;
                    try { isBg = !!cand.isBackgroundLayer; } catch (_) { isBg = false; }
                    if (isBg) continue;
                }
                sets.push(cand);
            }
            if (!sets.length) return;
            var ordered = [];
            if (reverse) {
                for (i = sets.length - 1; i >= 0; i--) ordered.push(sets[i]);
            } else {
                for (i = 0; i < sets.length; i++) ordered.push(sets[i]);
            }
            var activeCount = 0;
            var lockedFlags = [];
            for (i = 0; i < ordered.length; i++) {
                var isLocked = !!parentLocked;
                if (!isLocked) {
                    try { isLocked = !!ordered[i].allLocked; } catch (_) { isLocked = false; }
                }
                lockedFlags.push(isLocked);
                if (!isLocked) activeCount++;
            }
            var maxNum = startIndex + Math.max(0, activeCount - 1);
            var width = digitsOpt === '1' ? 1
                : digitsOpt === '2' ? 2
                    : digitsOpt === '3' ? 3
                        : Math.max(2, String(maxNum).length);
            var seq = startIndex;
            for (i = 0; i < ordered.length; i++) {
                var grp = ordered[i];
                var oldName = String(grp.name || '');
                var locked = lockedFlags[i];
                if (locked) {
                    skippedLocked++;
                    items.push({ id: grp.id, oldName: oldName, newName: oldName, depth: depth, changed: false, skipped: true, reason: 'locked' });
                } else {
                    var newName = oldName;
                    if (action === 'rename') {
                        if (renameKind === 'replace') {
                            var replaced = findText ? Studio.replaceAllText(oldName, findText, replaceText) : oldName;
                            newName = replaced ? replaced : oldName;
                        } else if (customName) {
                            newName = Studio.formatCustomGroupName(customName, seq, width, format, seqPosition);
                            if (seqPosition !== 'none') seq++;
                        }
                    } else {
                        var base = oldName;
                        if (stripCopy) base = Studio.stripCopySuffix(base);
                        if (stripExisting) base = Studio.stripGroupPrefix(base);
                        newName = (action === 'clean' || format === 'none') ? base : (Studio.formatGroupPrefix(seq, width, format) + base);
                        if (action !== 'clean' && format !== 'none') seq++;
                    }
                    var changed = newName !== oldName;
                    if (changed) {
                        renamed++;
                        changes.push({ id: grp.id, ref: grp, name: newName });
                    } else {
                        unchanged++;
                    }
                    items.push({ id: grp.id, oldName: oldName, newName: newName, depth: depth, changed: changed, skipped: false, reason: '' });
                }
                if (scope === 'nested' && grp.layerSets && grp.layerSets.length) {
                    walk(grp, depth + 1, locked);
                } else if (includeAll && grp.typename === 'LayerSet' && grp.layers && grp.layers.length) {
                    walk(grp, depth + 1, locked);
                }
            }
        }

        walk(rootContainer, 0, false);

        if (!dryRun && changes.length > 0) {
            Studio._pendingGroupRenames = changes;
            var prevDialogs = null;
            var hasDialogs = typeof DialogModes !== 'undefined' && typeof app.displayDialogs !== 'undefined';
            if (hasDialogs) {
                try { prevDialogs = app.displayDialogs; app.displayDialogs = DialogModes.NO; } catch (_) { hasDialogs = false; }
            }
            try {
                var histTitle = action === 'clean' ? '批量清理图层名称' : (action === 'rename' ? '批量重命名图层' : '批量重命名图层组');
                if (typeof doc.suspendHistory === 'function') {
                    doc.suspendHistory(histTitle, 'Studio._applyPendingGroupRenames()');
                } else {
                    Studio._applyPendingGroupRenames();
                }
            } finally {
                Studio._pendingGroupRenames = null;
                if (hasDialogs) {
                    try { app.displayDialogs = prevDialogs; } catch (_) {}
                }
            }
        }

        return {
            documentId: doc.id,
            items: items,
            total: items.length,
            renamed: renamed,
            skippedLocked: skippedLocked,
            unchanged: unchanged,
            dryRun: dryRun
        };
    });
};

// ── 画板批处理（分组转画板 / 自动与自定义排列 / 常规整理） ──
Studio._pxNumber = function (uv) {
    if (uv === undefined || uv === null) return NaN;
    if (typeof uv === 'number') return uv;
    if (typeof uv.as === 'function') {
        try { return Number(uv.as('px')); } catch (_) {}
    }
    if (uv.value !== undefined) return Number(uv.value);
    return Number(uv);
};

Studio._amBoundsRectOf = function (layer) {
    if (!layer || layer.id === undefined || layer.id === null) return null;
    if (typeof executeActionGet !== 'function' || typeof ActionReference !== 'function' || typeof stringIDToTypeID !== 'function' || typeof charIDToTypeID !== 'function') return null;
    var keys = [stringIDToTypeID('bounds'), stringIDToTypeID('boundsNoEffects')];
    var idLyr = charIDToTypeID('Lyr ');
    var idPrpr = charIDToTypeID('Prpr');
    var idLeft = stringIDToTypeID('left');
    var idTop = stringIDToTypeID('top');
    var idRight = stringIDToTypeID('right');
    var idBottom = stringIDToTypeID('bottom');
    for (var k = 0; k < keys.length; k++) {
        try {
            var ref = new ActionReference();
            ref.putProperty(idPrpr, keys[k]);
            ref.putIdentifier(idLyr, Number(layer.id));
            var desc = executeActionGet(ref);
            if (!desc || typeof desc.hasKey !== 'function' || !desc.hasKey(keys[k])) continue;
            var rDesc = desc.getObjectValue(keys[k]);
            if (!rDesc) continue;
            var l = typeof rDesc.getUnitDoubleValue === 'function' ? rDesc.getUnitDoubleValue(idLeft) : rDesc.getDouble(idLeft);
            var t = typeof rDesc.getUnitDoubleValue === 'function' ? rDesc.getUnitDoubleValue(idTop) : rDesc.getDouble(idTop);
            var r = typeof rDesc.getUnitDoubleValue === 'function' ? rDesc.getUnitDoubleValue(idRight) : rDesc.getDouble(idRight);
            var b = typeof rDesc.getUnitDoubleValue === 'function' ? rDesc.getUnitDoubleValue(idBottom) : rDesc.getDouble(idBottom);
            if (isNaN(l) || isNaN(t) || isNaN(r) || isNaN(b)) continue;
            if (r <= l || b <= t) continue;
            return { left: Math.round(l), top: Math.round(t), right: Math.round(r), bottom: Math.round(b) };
        } catch (_) {}
    }
    return null;
};

Studio._domBoundsRectOf = function (layer) {
    if (!layer) return null;
    try {
        var b = layer.bounds;
        if (!b || b.length < 4) return null;
        var left = Studio._pxNumber(b[0]);
        var top = Studio._pxNumber(b[1]);
        var right = Studio._pxNumber(b[2]);
        var bottom = Studio._pxNumber(b[3]);
        if (isNaN(left) || isNaN(top) || isNaN(right) || isNaN(bottom)) return null;
        if (right <= left || bottom <= top) return null;
        return { left: Math.round(left), top: Math.round(top), right: Math.round(right), bottom: Math.round(bottom) };
    } catch (_) { return null; }
};

Studio._unionChildBounds = function (groupLayer, depth, includeHidden) {
    if (!groupLayer || !groupLayer.layers || !groupLayer.layers.length) return null;
    if ((depth || 0) > 6) return null;
    var left = Infinity;
    var top = Infinity;
    var right = -Infinity;
    var bottom = -Infinity;
    var found = false;
    var children = groupLayer.layers;
    for (var i = 0; i < children.length; i++) {
        var ch = children[i];
        if (!ch || (!includeHidden && ch.visible === false)) continue;
        var cr = Studio._boundsRectOf(ch, (depth || 0) + 1, includeHidden);
        if (!cr) continue;
        if (cr.left < left) left = cr.left;
        if (cr.top < top) top = cr.top;
        if (cr.right > right) right = cr.right;
        if (cr.bottom > bottom) bottom = cr.bottom;
        found = true;
    }
    if (!found && !includeHidden) {
        return Studio._unionChildBounds(groupLayer, depth, true);
    }
    return found && right > left && bottom > top
        ? { left: left, top: top, right: right, bottom: bottom }
        : null;
};

Studio._boundsRectOf = function (layer, depth, includeHidden) {
    if (!layer) return null;
    // PS CC 2018 对非画板 LayerSet 的 AM bounds 在 translate() 移出初始画布后仍滞留旧 left=0 缓存，
    // 必须优先按真实子图层逐层 AM bounds 求并集，仅子层为空时才回落组级 AM/DOM bounds
    if (layer.typename === 'LayerSet' && !Studio._isArtboardLayer(layer) && layer.layers && layer.layers.length) {
        var childUnion = Studio._unionChildBounds(layer, depth || 0, includeHidden);
        if (childUnion) return childUnion;
    }
    var amRect = Studio._amBoundsRectOf(layer);
    if (amRect) return amRect;
    var domRect = Studio._domBoundsRectOf(layer);
    if (domRect) return domRect;
    return null;
};

Studio._isArtboardLayer = function (layer) {
    if (!layer) return false;
    if (layer.artboardEnabled === true || layer.isArtboard === true) return true;
    if (typeof executeActionGet === 'function' && typeof ActionReference === 'function' && typeof stringIDToTypeID === 'function' && layer.id !== undefined && layer.id !== null) {
        try {
            var ref = new ActionReference();
            ref.putProperty(charIDToTypeID('Prpr'), stringIDToTypeID('artboardEnabled'));
            ref.putIdentifier(charIDToTypeID('Lyr '), Number(layer.id));
            var desc = executeActionGet(ref);
            var key = stringIDToTypeID('artboardEnabled');
            if (desc && desc.hasKey(key)) return !!desc.getBoolean(key);
        } catch (_) {}
    }
    return false;
};

Studio._artboardRectOf = function (layer) {
    if (!layer) return null;
    if (typeof executeActionGet === 'function' && typeof ActionReference === 'function' && typeof stringIDToTypeID === 'function' && layer.id !== undefined && layer.id !== null) {
        try {
            var ref = new ActionReference();
            ref.putProperty(charIDToTypeID('Prpr'), stringIDToTypeID('artboard'));
            ref.putIdentifier(charIDToTypeID('Lyr '), Number(layer.id));
            var desc = executeActionGet(ref);
            var abKey = stringIDToTypeID('artboard');
            if (desc && desc.hasKey(abKey)) {
                var abDesc = desc.getObjectValue(abKey);
                var rectKey = stringIDToTypeID('artboardRect');
                if (abDesc && abDesc.hasKey(rectKey)) {
                    var rDesc = abDesc.getObjectValue(rectKey);
                    var top = rDesc.getDouble(stringIDToTypeID('top'));
                    var left = rDesc.getDouble(stringIDToTypeID('left'));
                    var bottom = rDesc.getDouble(stringIDToTypeID('bottom'));
                    var right = rDesc.getDouble(stringIDToTypeID('right'));
                    if (right > left && bottom > top) {
                        return { left: Math.round(left), top: Math.round(top), right: Math.round(right), bottom: Math.round(bottom) };
                    }
                }
            }
        } catch (_) {}
    }
    return Studio._boundsRectOf(layer);
};

Studio._findBaseLayerBounds = function (groupLayer) {
    if (!groupLayer || !groupLayer.layers || !groupLayer.layers.length) return Studio._boundsRectOf(groupLayer);
    var children = groupLayer.layers;
    var i;
    // 1. 优先按可见底图命名关键词匹配
    for (i = children.length - 1; i >= 0; i--) {
        var named = children[i];
        if (!named || named.visible === false) continue;
        var nm = String(named.name || '');
        if (/(^|[\s_-])(bg|background)([\s_-]|$)|底图|底框|背景/i.test(nm)) {
            var nr = Studio._boundsRectOf(named);
            if (nr) return nr;
        }
    }
    // 2. 否则取最底层（列表末尾）可见且有有效面积的子层/子组
    for (i = children.length - 1; i >= 0; i--) {
        var bottom = children[i];
        if (!bottom || bottom.visible === false) continue;
        var br = Studio._boundsRectOf(bottom);
        if (br) return br;
    }
    return Studio._boundsRectOf(groupLayer);
};

Studio._selectedLayerIds = function (doc) {
    var ids = {};
    var count = 0;
    if (typeof executeActionGet === 'function' && typeof ActionReference === 'function' && typeof stringIDToTypeID === 'function') {
        try {
            var ref = new ActionReference();
            ref.putProperty(charIDToTypeID('Prpr'), stringIDToTypeID('targetLayersIDs'));
            ref.putEnumerated(charIDToTypeID('Dcmn'), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
            var docDesc = executeActionGet(ref);
            var key = stringIDToTypeID('targetLayersIDs');
            if (docDesc && docDesc.hasKey(key)) {
                var list = docDesc.getList(key);
                for (var i = 0; i < list.count; i++) {
                    try {
                        var lid = list.getReference(i).getIdentifier();
                        ids[lid] = true;
                        count++;
                    } catch (_) {}
                }
            }
        } catch (_) {}
    }
    if (count === 0 && doc && doc.activeLayer && doc.activeLayer.id !== undefined) {
        ids[doc.activeLayer.id] = true;
    }
    return ids;
};

Studio._resolveTopSetOfLayer = function (doc, layer) {
    var cur = layer;
    var topSet = null;
    while (cur && cur !== doc) {
        if (cur.typename === 'LayerSet') topSet = cur;
        cur = cur.parent;
    }
    return topSet;
};

Studio._selectLayerById = function (doc, id) {
    if (typeof executeAction === 'function' && typeof ActionDescriptor === 'function' && typeof ActionReference === 'function' && id !== undefined && id !== null) {
        var selDesc = new ActionDescriptor();
        var selRef = new ActionReference();
        selRef.putIdentifier(charIDToTypeID('Lyr '), Number(id));
        selDesc.putReference(charIDToTypeID('null'), selRef);
        selDesc.putBoolean(charIDToTypeID('MkVs'), false);
        executeAction(charIDToTypeID('slct'), selDesc, DialogModes.NO);
        return doc.activeLayer;
    }
    var found = Studio.findLayerById(doc, id);
    if (found) doc.activeLayer = found;
    return found;
};

Studio._artboardBgCode = function (bg) {
    if (bg === 'black') return 2;
    if (bg === 'transparent') return 3;
    return 1; // white
};

Studio._createArtboardDesc = function (rect, name, bg) {
    var desc = new ActionDescriptor();
    var ref = new ActionReference();
    ref.putClass(stringIDToTypeID('artboardSection'));
    desc.putReference(charIDToTypeID('null'), ref);
    var abRect = new ActionDescriptor();
    abRect.putDouble(stringIDToTypeID('top'), rect.top);
    abRect.putDouble(stringIDToTypeID('left'), rect.left);
    abRect.putDouble(stringIDToTypeID('bottom'), rect.bottom);
    abRect.putDouble(stringIDToTypeID('right'), rect.right);
    desc.putObject(stringIDToTypeID('artboardRect'), stringIDToTypeID('classFloatRect'), abRect);
    var setDesc = new ActionDescriptor();
    setDesc.putString(charIDToTypeID('Nm  '), String(name || '画板'));
    desc.putObject(stringIDToTypeID('using'), stringIDToTypeID('artboardSection'), setDesc);
    executeAction(charIDToTypeID('Mk  '), desc, DialogModes.NO);
    // PS CC 2018 Mk artboardSection 已按 artboardRect 建好白底画板；仅在非白底时修改背景且避免盲发 changeSizes=1 塌缩画板框
    if (bg && bg !== 'white') {
        Studio._editArtboardProps(null, bg, true);
    }
};

Studio._editArtboardProps = function (rect, bg, withBg) {
    if (typeof executeAction !== 'function' || typeof ActionDescriptor !== 'function') return;
    function runEdit(includeChangeSizes) {
        var editDesc = new ActionDescriptor();
        var targetRef = new ActionReference();
        targetRef.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
        editDesc.putReference(charIDToTypeID('null'), targetRef);
        var abDesc = new ActionDescriptor();
        if (rect) {
            var rDesc = new ActionDescriptor();
            rDesc.putDouble(stringIDToTypeID('top'), rect.top);
            rDesc.putDouble(stringIDToTypeID('left'), rect.left);
            rDesc.putDouble(stringIDToTypeID('bottom'), rect.bottom);
            rDesc.putDouble(stringIDToTypeID('right'), rect.right);
            abDesc.putObject(stringIDToTypeID('artboardRect'), stringIDToTypeID('classFloatRect'), rDesc);
            if (includeChangeSizes) {
                editDesc.putInteger(stringIDToTypeID('changeSizes'), 1);
            }
        }
        if (withBg) {
            abDesc.putInteger(stringIDToTypeID('artboardBackgroundType'), Studio._artboardBgCode(bg));
            if (bg !== 'transparent') {
                var cDesc = new ActionDescriptor();
                var ch = bg === 'black' ? 0 : 255;
                cDesc.putDouble(stringIDToTypeID('red'), ch);
                cDesc.putDouble(stringIDToTypeID('grain'), ch);
                cDesc.putDouble(stringIDToTypeID('blue'), ch);
                abDesc.putObject(stringIDToTypeID('color'), stringIDToTypeID('RGBColor'), cDesc);
            }
            editDesc.putInteger(stringIDToTypeID('changeBackground'), 1);
        }
        editDesc.putObject(stringIDToTypeID('artboard'), stringIDToTypeID('artboard'), abDesc);
        executeAction(stringIDToTypeID('editArtboardEvent'), editDesc, DialogModes.NO);
    }
    // PS CC 2018 传 changeSizes=1 会把 artboardRect 清零塌缩为 (left,top,left,top) 0×0 点画板；
    // 先不传 changeSizes 发一次，仅当实测未生效时才回落补发 changeSizes=1（并防塌缩回退）
    runEdit(false);
    if (rect && typeof executeActionGet === 'function' && typeof app !== 'undefined' && app && app.activeDocument) {
        var abLayer = null;
        try { abLayer = app.activeDocument.activeLayer; } catch (_) { abLayer = null; }
        if (abLayer && abLayer.id !== undefined) {
            var afterNoFlag = Studio._artboardRectOf(abLayer);
            if (!Studio._rectsMatch(afterNoFlag, rect, 1)) {
                runEdit(true);
                var afterWithFlag = Studio._artboardRectOf(abLayer);
                if (!afterWithFlag || (afterNoFlag && !Studio._rectsMatch(afterWithFlag, rect, 1))) {
                    runEdit(false);
                }
            }
        }
    }
};

Studio._translateLayerPx = function (layer, dx, dy) {
    if (!layer || (dx === 0 && dy === 0)) return;
    if (typeof layer.translate === 'function') {
        layer.translate(UnitValue(dx, 'px'), UnitValue(dy, 'px'));
    }
};

Studio._translateLayerExactPx = function (layer, dx, dy) {
    if (!layer || (dx === 0 && dy === 0)) return;
    var before = Studio._boundsRectOf(layer);
    Studio._translateLayerPx(layer, dx, dy);
    if (!before) return;
    var expL = before.left + dx;
    var expT = before.top + dy;
    var attempt;
    for (attempt = 0; attempt < 2; attempt++) {
        var after = Studio._boundsRectOf(layer);
        if (!after) break;
        var errX = expL - after.left;
        var errY = expT - after.top;
        if (Math.abs(errX) <= 1 && Math.abs(errY) <= 1) break;
        var actualDx = after.left - before.left;
        var actualDy = after.top - before.top;
        if ((dx === 0 || actualDx === 0) && (dy === 0 || actualDy === 0)) break;
        var fixX = Math.abs(errX) <= 1 ? 0 : ((dx !== 0 && actualDx !== 0) ? Math.round(errX * (dx / actualDx) * 100) / 100 : errX);
        var fixY = Math.abs(errY) <= 1 ? 0 : ((dy !== 0 && actualDy !== 0) ? Math.round(errY * (dy / actualDy) * 100) / 100 : errY);
        if (fixX === 0 && fixY === 0) break;
        before = after;
        dx = fixX;
        dy = fixY;
        Studio._translateLayerPx(layer, fixX, fixY);
    }
};

Studio._rectsMatch = function (a, b, tol) {
    if (!a || !b) return false;
    var t = (tol === undefined || tol === null) ? 1 : tol;
    return Math.abs(a.left - b.left) <= t &&
        Math.abs(a.top - b.top) <= t &&
        Math.abs(a.right - b.right) <= t &&
        Math.abs(a.bottom - b.bottom) <= t;
};

Studio._isLayerInsideContainer = function (child, container) {
    if (!child || !container || !child.parent) return true;
    if (child.parent === container) return true;
    if (container.id !== undefined && child.parent.id !== undefined) {
        return Number(child.parent.id) === Number(container.id);
    }
    return false;
};

Studio._moveLayerIntoContainerTop = function (destContainer, targetLayer) {
    if (!destContainer || !targetLayer || typeof targetLayer.move !== 'function') return;
    var placeBefore = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEBEFORE) ? ElementPlacement.PLACEBEFORE : 'before';
    var placeInside = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEATBEGINNING) ? ElementPlacement.PLACEATBEGINNING : 'beginning';
    if (destContainer.artLayers && typeof destContainer.artLayers.add === 'function') {
        var dummy = null;
        try { dummy = destContainer.artLayers.add(); } catch (_) { dummy = null; }
        if (dummy && typeof dummy.remove === 'function') {
            var dummyInDest = Studio._isLayerInsideContainer(dummy, destContainer);
            if (!dummyInDest && typeof dummy.move === 'function') {
                try { dummy.move(destContainer, placeInside); } catch (_) {}
                dummyInDest = Studio._isLayerInsideContainer(dummy, destContainer);
            }
            if (dummyInDest) {
                try { targetLayer.move(dummy, placeBefore); }
                finally { try { dummy.remove(); } catch (_) {} }
                return;
            }
            try { dummy.remove(); } catch (_) {}
        }
    }
    targetLayer.move(destContainer, placeInside);
};

Studio._moveChildrenIntoContainer = function (srcContainer, destContainer, removeEmptySrc) {
    if (!srcContainer || !destContainer || !srcContainer.layers) return;
    var placeBefore = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEBEFORE) ? ElementPlacement.PLACEBEFORE : 'before';
    var placeInside = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEATBEGINNING) ? ElementPlacement.PLACEATBEGINNING : 'beginning';
    // PS CC 2018 对空画板直接用 PLACEATBEGINNING / INSIDE 会错位或抛 Illegal Argument，
    // 统一在目标容器内建临时占位层并按首层 PLACEBEFORE 依次移入，可兼容 CC 2015~2025 且严格保持原堆叠顺序
    if (destContainer.artLayers && typeof destContainer.artLayers.add === 'function') {
        var dummy = null;
        try {
            dummy = destContainer.artLayers.add();
        } catch (_) {
            dummy = null;
        }
        if (dummy && typeof dummy.remove === 'function') {
            var dummyInDest = Studio._isLayerInsideContainer(dummy, destContainer);
            if (!dummyInDest && typeof dummy.move === 'function') {
                try { dummy.move(destContainer, placeInside); } catch (_) {}
                dummyInDest = Studio._isLayerInsideContainer(dummy, destContainer);
            }
            if (dummyInDest) {
                try {
                    var guard = srcContainer.layers.length + 8;
                    while (srcContainer.layers.length > 0 && guard-- > 0) {
                        var head = srcContainer.layers[0];
                        if (!head || typeof head.move !== 'function') break;
                        head.move(dummy, placeBefore);
                    }
                } finally {
                    // ungroup 时必须在 dummy.remove() 之前先销毁已清空的原画板：
                    // PS CC 2018 删除普通组内的 dummy 会触发自动嵌套重算，把同位置的底层图从组里吸回尚未删除的空画板
                    if (removeEmptySrc && (!srcContainer.layers || srcContainer.layers.length === 0)) {
                        try { srcContainer.remove(); } catch (_) {}
                    }
                    try { dummy.remove(); } catch (_) {}
                }
                return;
            }
            try { dummy.remove(); } catch (_) {}
        }
    }
    var fallbackGuard = srcContainer.layers.length + 8;
    while (srcContainer.layers.length > 0 && fallbackGuard-- > 0) {
        var last = srcContainer.layers[srcContainer.layers.length - 1];
        if (!last || typeof last.move !== 'function') break;
        last.move(destContainer, placeInside);
    }
};

Studio._planArtboardsInJsx = function (docInfo, opts) {
    var action = opts.action === 'arrange' || opts.action === 'cleanup' ? opts.action : 'convert';
    var scope = opts.scope || 'selected';
    var naming = opts.naming === 'prefix' || opts.naming === 'suffix' ? opts.naming : 'keep';
    var sortBy = opts.sortBy === 'bottom_up' || opts.sortBy === 'by_name' ? opts.sortBy : 'top_down';
    var sizeMode = opts.sizeMode === 'inherit' ? 'inherit' : 'base_layer';
    var overflowMode = opts.overflowMode === 'fit_shrink' || opts.overflowMode === 'crop_top_left' ? opts.overflowMode : 'crop_center';
    var layout = (opts.layout === 'row' || opts.layout === 'col' || opts.layout === 'custom' || opts.layout === 'keep') ? opts.layout : 'grid';
    var cols = Math.max(1, Math.min(12, Math.floor(Number(opts.cols || 3))));
    var gapX = isNaN(Number(opts.gapX)) ? 100 : Math.max(0, Math.round(Number(opts.gapX)));
    var gapY = isNaN(Number(opts.gapY)) ? 100 : Math.max(0, Math.round(Number(opts.gapY)));
    var align = opts.align === 'center' || opts.align === 'bottom' ? opts.align : 'top';
    var originMode = opts.originMode === 'zero' || opts.originMode === 'manual' ? opts.originMode : 'first';
    var originX = Number(opts.originX || 0);
    var originY = Number(opts.originY || 0);
    var bg = opts.bg === 'transparent' || opts.bg === 'black' ? opts.bg : 'white';
    var cleanOp = opts.cleanOp === 'inherit' || opts.cleanOp === 'ungroup' ? opts.cleanOp : 'fit';

    var firstRect = docInfo.firstArtboard ? docInfo.firstArtboard.bounds : null;
    var inheritW = firstRect ? (firstRect.right - firstRect.left) : Math.max(1, docInfo.width);
    var inheritH = firstRect ? (firstRect.bottom - firstRect.top) : Math.max(1, docInfo.height);
    var wantedKind = action === 'convert' ? 'group' : 'artboard';
    var selectAll = action === 'cleanup' ? (scope === 'all') : (scope === 'all_top' || scope === 'all');

    var filtered = [];
    var i;
    for (i = 0; i < docInfo.items.length; i++) {
        var it = docInfo.items[i];
        if (!it || it.kind !== wantedKind) continue;
        if (!selectAll && !it.selected) continue;
        filtered.push(it);
    }
    if (action === 'arrange') {
        if (sortBy === 'bottom_up') filtered.reverse();
        else if (sortBy === 'by_name') {
            filtered.sort(function (a, b) {
                var sa = String(a.name || '');
                var sb = String(b.name || '');
                if (sa < sb) return -1;
                if (sa > sb) return 1;
                return 0;
            });
        }
    }

    var skippedItems = [];
    var usable = [];
    var skippedLocked = 0;
    var skippedEmpty = 0;
    for (i = 0; i < filtered.length; i++) {
        var c = filtered[i];
        if (c.locked) {
            skippedLocked++;
            skippedItems.push({ id: c.id, oldName: c.name, newName: c.name, changed: false, skipped: true, reason: 'locked', srcRect: c.bounds, targetRect: c.bounds, width: 0, height: 0, scale: 1, contentOffset: { dx: 0, dy: 0 }, bg: bg, op: action === 'cleanup' ? cleanOp : action });
            continue;
        }
        if (!c.bounds && !(action === 'cleanup' && cleanOp === 'ungroup')) {
            skippedEmpty++;
            skippedItems.push({ id: c.id, oldName: c.name, newName: c.name, changed: false, skipped: true, reason: 'empty', srcRect: null, targetRect: null, width: 0, height: 0, scale: 1, contentOffset: { dx: 0, dy: 0 }, bg: bg, op: action === 'cleanup' ? cleanOp : action });
            continue;
        }
        usable.push(c);
    }

    function padNum(n, w) { var s = String(n); while (s.length < w) s = '0' + s; return s; }
    var nameW = Math.max(2, String(Math.max(1, usable.length)).length);
    var drafts = [];
    for (i = 0; i < usable.length; i++) {
        var u = usable[i];
        var sRect = u.bounds;
        var bRect = u.baseBounds || sRect;
        var op = action === 'cleanup' ? cleanOp : action;
        var newName = u.name;
        var tw, th, kx, ky, scale = 1, cAlign = 'base_pin', anchor = bRect;
        if (action === 'convert') {
            var tok = padNum(i + 1, nameW);
            newName = naming === 'prefix' ? (tok + '_' + u.name) : (naming === 'suffix' ? (u.name + '_' + tok) : u.name);
            tw = sizeMode === 'inherit' ? inheritW : (bRect.right - bRect.left);
            th = sizeMode === 'inherit' ? inheritH : (bRect.bottom - bRect.top);
            if (sizeMode === 'inherit') {
                if (overflowMode === 'fit_shrink') {
                    var fw = sRect.right - sRect.left;
                    var fh = sRect.bottom - sRect.top;
                    scale = (fw > tw || fh > th) ? Math.min(tw / fw, th / fh) : 1;
                    cAlign = 'center';
                    anchor = sRect;
                } else if (overflowMode === 'crop_top_left') {
                    cAlign = 'top_left';
                    anchor = bRect;
                } else {
                    cAlign = 'center';
                    anchor = bRect;
                }
                kx = Math.round(bRect.left + ((bRect.right - bRect.left) - tw) / 2);
                ky = Math.round(bRect.top + ((bRect.bottom - bRect.top) - th) / 2);
            } else {
                kx = bRect.left;
                ky = bRect.top;
            }
        } else if (action === 'arrange') {
            tw = sRect.right - sRect.left;
            th = sRect.bottom - sRect.top;
            kx = sRect.left;
            ky = sRect.top;
            anchor = sRect;
        } else if (cleanOp === 'ungroup') {
            tw = sRect ? (sRect.right - sRect.left) : 0;
            th = sRect ? (sRect.bottom - sRect.top) : 0;
            kx = sRect ? sRect.left : 0;
            ky = sRect ? sRect.top : 0;
            anchor = sRect;
        } else if (cleanOp === 'inherit') {
            tw = inheritW;
            th = inheritH;
            if (overflowMode === 'fit_shrink') {
                var cfw = sRect.right - sRect.left;
                var cfh = sRect.bottom - sRect.top;
                scale = (cfw > tw || cfh > th) ? Math.min(tw / cfw, th / cfh) : 1;
                cAlign = 'center';
                anchor = sRect;
            } else if (overflowMode === 'crop_top_left') {
                cAlign = 'top_left';
                anchor = bRect;
            } else {
                cAlign = 'center';
                anchor = bRect;
            }
            kx = Math.round((sRect.left + sRect.right - tw) / 2);
            ky = Math.round((sRect.top + sRect.bottom - th) / 2);
        } else {
            tw = bRect.right - bRect.left;
            th = bRect.bottom - bRect.top;
            kx = bRect.left;
            ky = bRect.top;
            anchor = bRect;
        }
        drafts.push({ id: u.id, ref: u.ref, oldName: u.name, newName: newName, srcRect: sRect, baseRect: bRect, anchorRect: anchor, baseX: kx, baseY: ky, targetX: kx, targetY: ky, width: tw, height: th, scale: scale, contentAlign: cAlign, bg: bg, op: op });
    }

    var useLayout = action === 'convert' ? layout : (action === 'arrange' ? (layout === 'keep' ? 'grid' : layout) : 'keep');
    if (drafts.length && useLayout !== 'keep') {
        var sx, sy;
        if (useLayout === 'custom') {
            if (originMode === 'zero') { sx = 0; sy = 0; }
            else if (originMode === 'manual') { sx = isNaN(originX) ? 0 : Math.round(originX); sy = isNaN(originY) ? 0 : Math.round(originY); }
            else { sx = drafts[0].baseX; sy = drafts[0].baseY; }
        } else {
            sx = drafts[0].baseX;
            sy = drafts[0].baseY;
            for (i = 1; i < drafts.length; i++) {
                if (drafts[i].baseX < sx) sx = drafts[i].baseX;
                if (drafts[i].baseY < sy) sy = drafts[i].baseY;
            }
        }
        if (useLayout === 'row') {
            var maxH = 0;
            for (i = 0; i < drafts.length; i++) if (drafts[i].height > maxH) maxH = drafts[i].height;
            var cx = sx;
            for (i = 0; i < drafts.length; i++) {
                drafts[i].targetX = cx;
                drafts[i].targetY = align === 'center' ? Math.round(sy + (maxH - drafts[i].height) / 2) : (align === 'bottom' ? sy + (maxH - drafts[i].height) : sy);
                cx += drafts[i].width + gapX;
            }
        } else if (useLayout === 'col') {
            var maxW = 0;
            for (i = 0; i < drafts.length; i++) if (drafts[i].width > maxW) maxW = drafts[i].width;
            var cy = sy;
            for (i = 0; i < drafts.length; i++) {
                drafts[i].targetX = align === 'center' ? Math.round(sx + (maxW - drafts[i].width) / 2) : (align === 'bottom' ? sx + (maxW - drafts[i].width) : sx);
                drafts[i].targetY = cy;
                cy += drafts[i].height + gapY;
            }
        } else {
            var rowY = sy;
            for (var start = 0; start < drafts.length; start += cols) {
                var end = Math.min(drafts.length, start + cols);
                var rMaxH = 0;
                var k;
                for (k = start; k < end; k++) if (drafts[k].height > rMaxH) rMaxH = drafts[k].height;
                var rx = sx;
                for (k = start; k < end; k++) {
                    drafts[k].targetX = rx;
                    drafts[k].targetY = align === 'center' ? Math.round(rowY + (rMaxH - drafts[k].height) / 2) : (align === 'bottom' ? rowY + (rMaxH - drafts[k].height) : rowY);
                    rx += drafts[k].width + gapX;
                }
                rowY += rMaxH + gapY;
            }
        }
    }

    var finalItems = [];
    var applied = 0;
    for (i = 0; i < drafts.length; i++) {
        var d = drafts[i];
        var tRect = { left: d.targetX, top: d.targetY, right: d.targetX + d.width, bottom: d.targetY + d.height };
        var dx = 0, dy = 0;
        if (d.op === 'convert' || d.op === 'fit' || d.op === 'inherit') {
            if (d.contentAlign === 'center') {
                dx = Math.round((d.targetX + d.width / 2) - (d.anchorRect.left + d.anchorRect.right) / 2);
                dy = Math.round((d.targetY + d.height / 2) - (d.anchorRect.top + d.anchorRect.bottom) / 2);
            } else {
                dx = Math.round(d.targetX - d.anchorRect.left);
                dy = Math.round(d.targetY - d.anchorRect.top);
            }
        } else if (d.op === 'arrange') {
            dx = Math.round(d.targetX - d.srcRect.left);
            dy = Math.round(d.targetY - d.srcRect.top);
        }
        var changed = d.op === 'convert' || d.op === 'ungroup' || !d.srcRect || d.srcRect.left !== tRect.left || d.srcRect.top !== tRect.top || d.srcRect.right !== tRect.right || d.srcRect.bottom !== tRect.bottom || dx !== 0 || dy !== 0 || d.scale < 0.9999;
        if (changed) applied++;
        finalItems.push({
            id: d.id,
            ref: d.ref,
            oldName: d.oldName,
            newName: d.newName,
            changed: changed,
            skipped: false,
            reason: '',
            srcRect: d.srcRect,
            baseRect: d.baseRect,
            targetRect: tRect,
            width: d.width,
            height: d.height,
            scale: d.scale,
            contentOffset: { dx: dx, dy: dy },
            bg: d.bg,
            op: d.op
        });
    }
    for (i = 0; i < skippedItems.length; i++) finalItems.push(skippedItems[i]);
    return { items: finalItems, total: finalItems.length, applied: applied, skippedLocked: skippedLocked, skippedEmpty: skippedEmpty };
};

Studio._isLayerSectionExpanded = function (layerId) {
    if (typeof executeActionGet !== 'function' || typeof ActionReference !== 'function' || typeof stringIDToTypeID !== 'function' || typeof charIDToTypeID !== 'function') return null;
    try {
        var ref = new ActionReference();
        ref.putProperty(stringIDToTypeID('property'), stringIDToTypeID('layerSectionExpanded'));
        ref.putIdentifier(charIDToTypeID('Lyr '), Number(layerId));
        var desc = executeActionGet(ref);
        var key = stringIDToTypeID('layerSectionExpanded');
        if (desc && typeof desc.hasKey === 'function' && desc.hasKey(key)) return !!desc.getBoolean(key);
    } catch (_) {}
    return null;
};

Studio._selectContainerIds = function (doc, ids) {
    if (!ids || !ids.length) return;
    if (typeof executeAction !== 'function' || typeof ActionDescriptor !== 'function' || typeof ActionReference !== 'function' || typeof stringIDToTypeID !== 'function' || typeof charIDToTypeID !== 'function') {
        var fallbackLayer = Studio.findLayerById(doc, ids[0]);
        if (fallbackLayer) {
            try { doc.activeLayer = fallbackLayer; } catch (_) {}
        }
        return;
    }
    // 禁止在此调用 DOM `doc.activeLayer = artboard`：PS 2020 DOM 赋值画板/组会误选子图层并把刚折叠的首个画板重新弹开
    var idSelect = charIDToTypeID('slct');
    var idNull = charIDToTypeID('null');
    var idLayer = charIDToTypeID('Lyr ');
    var idMkVs = charIDToTypeID('MkVs');
    var idSelectionModifier = stringIDToTypeID('selectionModifier');
    var idSelectionModifierType = stringIDToTypeID('selectionModifierType');
    var idAddToSelection = stringIDToTypeID('addToSelection');
    var dFirst = new ActionDescriptor();
    var rFirst = new ActionReference();
    rFirst.putIdentifier(idLayer, Number(ids[0]));
    dFirst.putReference(idNull, rFirst);
    dFirst.putBoolean(idMkVs, false);
    try { executeAction(idSelect, dFirst, DialogModes.NO); } catch (_) {}
    for (var i = 1; i < ids.length; i++) {
        var dAdd = new ActionDescriptor();
        var rAdd = new ActionReference();
        rAdd.putIdentifier(idLayer, Number(ids[i]));
        dAdd.putReference(idNull, rAdd);
        dAdd.putEnumerated(idSelectionModifier, idSelectionModifierType, idAddToSelection);
        dAdd.putBoolean(idMkVs, false);
        try { executeAction(idSelect, dAdd, DialogModes.NO); } catch (_) {}
    }
};

Studio._deselectAllLayers = function (doc) {
    if (typeof executeAction === 'function' && typeof ActionDescriptor === 'function' && typeof ActionReference === 'function' && typeof stringIDToTypeID === 'function' && typeof charIDToTypeID === 'function') {
        try {
            var desc = new ActionDescriptor();
            var ref = new ActionReference();
            ref.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
            desc.putReference(charIDToTypeID('null'), ref);
            executeAction(stringIDToTypeID('selectNoLayers'), desc, DialogModes.NO);
            return true;
        } catch (_) {}
    }
    return false;
};

Studio._collectLayerSetIdsPostOrder = function (container, outArr, seenMap, onlyCollapsed, depth) {
    if (!container || !container.layers || (depth || 0) > 8) return;
    var d = depth || 0;
    for (var i = 0; i < container.layers.length; i++) {
        var ch = container.layers[i];
        if (!ch || ch.typename !== 'LayerSet') continue;
        Studio._collectLayerSetIdsPostOrder(ch, outArr, seenMap, onlyCollapsed, d + 1);
        if (ch.id !== undefined && ch.id !== null) {
            var key = String(ch.id);
            if (!seenMap[key]) {
                if (!onlyCollapsed || Studio._isLayerSectionExpanded(ch.id) === false) {
                    seenMap[key] = true;
                    outArr.push(ch.id);
                }
            }
        }
    }
};

Studio._collapseLayerContainers = function (doc, ids, keepSelected, skipDeselect) {
    if (!ids || !ids.length) return;
    var retainSelection = keepSelected !== false;
    if (typeof executeAction !== 'function' || typeof ActionDescriptor !== 'function' || typeof ActionReference !== 'function' || typeof stringIDToTypeID !== 'function' || typeof charIDToTypeID !== 'function') {
        if (retainSelection) Studio._selectContainerIds(doc, ids);
        return;
    }
    var idProp = stringIDToTypeID('property');
    var idExpanded = stringIDToTypeID('layerSectionExpanded');
    var idLayer = charIDToTypeID('Lyr ');
    var idNull = charIDToTypeID('null');
    var idTo = charIDToTypeID('T   ');
    var idSet = charIDToTypeID('setd');
    var needGlobalCollapse = false;

    for (var i = 0; i < ids.length; i++) {
        var lid = Number(ids[i]);
        // 先激活目标容器本身，避免内部子图层仍处于选中态导致分组/画板拒绝折叠
        Studio._selectLayerById(doc, lid);
        var setOk = false;
        try {
            var desc = new ActionDescriptor();
            var ref = new ActionReference();
            ref.putProperty(idProp, idExpanded);
            ref.putEnumerated(idLayer, charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
            desc.putReference(idNull, ref);
            desc.putBoolean(idTo, false);
            executeAction(idSet, desc, DialogModes.NO);
            setOk = true;
        } catch (_) {}
        if (!setOk || Studio._isLayerSectionExpanded(lid) === true) {
            needGlobalCollapse = true;
        }
    }

    if (retainSelection) {
        Studio._selectContainerIds(doc, ids);
    }
    if (needGlobalCollapse) {
        try {
            executeAction(stringIDToTypeID('collapseAllGroupsEvent'), new ActionDescriptor(), DialogModes.NO);
        } catch (_) {
            try {
                if (typeof app.runMenuItem === 'function') app.runMenuItem(stringIDToTypeID('collapseAllGroupsEvent'));
            } catch (_) {}
        }
        if (retainSelection) {
            Studio._selectContainerIds(doc, ids);
        }
    }
    if (!retainSelection && !skipDeselect) {
        Studio._deselectAllLayers(doc);
    }
};

Studio._applyPendingArtboards = function () {
    var ctx = Studio._pendingArtboards;
    if (!ctx || !ctx.items || !ctx.items.length) return;
    var doc = ctx.doc;
    var items = ctx.items;
    var resultContainerIds = [];
    var prevAb = null;
    var placeBefore = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEBEFORE) ? ElementPlacement.PLACEBEFORE : 'before';
    var placeAfter = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEAFTER) ? ElementPlacement.PLACEAFTER : 'after';
    var i;
    // convert 阶段一：在任何新画板建立之前，先把所有松散分组缩放并精准平移到 targetRect（带实测比例自校准），
    // 既避免画板内移子层被 AM move(pixelsUnit) 放大或被自动嵌套踢出成为孤立像素层，也杜绝新建后再平移 newAb 造成间距翻倍
    for (i = 0; i < items.length; i++) {
        var pre = items[i];
        if (!pre.changed || pre.skipped || pre.op !== 'convert') continue;
        var preLayer = Studio._selectLayerById(doc, pre.id) || pre.ref;
        if (!preLayer) continue;
        pre._resolvedLayer = preLayer;
        if (itemScaleNeeded(pre.scale) && typeof preLayer.resize === 'function') {
            var pct = pre.scale * 100;
            preLayer.resize(pct, pct, typeof AnchorPosition !== 'undefined' ? AnchorPosition.MIDDLECENTER : undefined);
        }
        var preStartBounds = Studio._boundsRectOf(preLayer) || pre.srcRect;
        if (pre.contentOffset.dx !== 0 || pre.contentOffset.dy !== 0) {
            Studio._translateLayerExactPx(preLayer, pre.contentOffset.dx, pre.contentOffset.dy);
        }
        if (preStartBounds) {
            pre._expectedLeft = preStartBounds.left + pre.contentOffset.dx;
            pre._expectedTop = preStartBounds.top + pre.contentOffset.dy;
        }
    }

    for (i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it.changed || it.skipped) continue;
        var layer = it._resolvedLayer || Studio._selectLayerById(doc, it.id) || it.ref;
        if (!layer) continue;

        if (it.op === 'convert') {
            if (typeof executeAction === 'function' && typeof ActionDescriptor === 'function' && typeof stringIDToTypeID === 'function') {
                // 阶段二前再复核松散组坐标，防止 PS 建首张画板/扩画布时顺带位移后续松散组导致移入时被自动嵌套踢出
                if (it._expectedLeft !== undefined && it._expectedTop !== undefined) {
                    var curPreBounds = Studio._boundsRectOf(layer);
                    if (curPreBounds) {
                        var driftX = it._expectedLeft - curPreBounds.left;
                        var driftY = it._expectedTop - curPreBounds.top;
                        if (Math.abs(driftX) > 2 || Math.abs(driftY) > 2) {
                            Studio._translateLayerExactPx(layer, driftX, driftY);
                        }
                    }
                }
                // convert 阶段二：先建画板并立即按原组邻位串联落位，再移入已就位的子层；绝不在顶层(index 0)先搬子层再长距离拖动满画板
                Studio._selectLayerById(doc, it.id);
                Studio._createArtboardDesc(it.targetRect, it.newName, it.bg);
                var newAb = doc.activeLayer;
                if (newAb && newAb !== layer) {
                    if (newAb.id !== undefined) {
                        var abRectNow = Studio._artboardRectOf(newAb);
                        if (!Studio._rectsMatch(abRectNow, it.targetRect, 1)) {
                            Studio._selectLayerById(doc, newAb.id);
                            Studio._editArtboardProps(it.targetRect, it.bg, true);
                        }
                    }
                    if (it.newName && newAb.name !== it.newName) {
                        try {
                            if (newAb.id !== undefined) Studio._renameLayerItem({ id: newAb.id, ref: newAb, name: it.newName });
                            else newAb.name = it.newName;
                        } catch (_) {}
                    }
                    if (typeof newAb.move === 'function') {
                        try {
                            if (prevAb) newAb.move(prevAb, placeAfter);
                            else newAb.move(layer, placeBefore);
                        } catch (_) {}
                    }
                    if (it._expectedLeft !== undefined && it._expectedTop !== undefined) {
                        var curPreBounds2 = Studio._boundsRectOf(layer);
                        if (curPreBounds2) {
                            var driftX2 = it._expectedLeft - curPreBounds2.left;
                            var driftY2 = it._expectedTop - curPreBounds2.top;
                            if (Math.abs(driftX2) > 2 || Math.abs(driftY2) > 2) {
                                Studio._translateLayerExactPx(layer, driftX2, driftY2);
                            }
                        }
                    }
                    if (newAb.id !== undefined) {
                        try { Studio._selectLayerById(doc, newAb.id); } catch (_) {}
                    }
                    Studio._moveChildrenIntoContainer(layer, newAb);
                    if (newAb.id !== undefined) {
                        var abRectAfterMove = Studio._artboardRectOf(newAb);
                        if (!Studio._rectsMatch(abRectAfterMove, it.targetRect, 1)) {
                            Studio._selectLayerById(doc, newAb.id);
                            Studio._editArtboardProps(it.targetRect, null, false);
                        }
                    }
                    if (!layer.layers || layer.layers.length === 0) {
                        try { layer.remove(); } catch (_) {}
                    }
                    prevAb = newAb;
                    if (newAb.id !== undefined) resultContainerIds.push(newAb.id);
                } else {
                    Studio._selectLayerById(doc, layer.id);
                    Studio._editArtboardProps(it.targetRect, null, false);
                    prevAb = layer;
                    if (layer.id !== undefined) resultContainerIds.push(layer.id);
                }
            } else {
                layer.name = it.newName;
                layer.artboardEnabled = true;
                layer.artboardRect = it.targetRect;
                prevAb = layer;
                if (layer.id !== undefined) resultContainerIds.push(layer.id);
            }
        } else if (it.op === 'arrange') {
            if (it.contentOffset.dx !== 0 || it.contentOffset.dy !== 0) {
                Studio._translateLayerPx(layer, it.contentOffset.dx, it.contentOffset.dy);
            }
            if (typeof executeAction === 'function' && typeof stringIDToTypeID === 'function') {
                // CC 2018 对画板调用 DOM translate() 只移动子层不更新画板框（或带 ±1px 舍入误差导致下次宽高变 401px）；
                // 必须以 tol=0 精确比对 _artboardRectOf，差 1px 即补调 _editArtboardProps 锁回目标框
                var curArrRect = Studio._artboardRectOf(layer);
                if (!Studio._rectsMatch(curArrRect, it.targetRect, 0)) {
                    Studio._selectLayerById(doc, it.id);
                    Studio._editArtboardProps(it.targetRect, null, false);
                }
            } else {
                layer.artboardRect = it.targetRect;
            }
        } else if (it.op === 'fit' || it.op === 'inherit') {
            if ((it.scale < 0.9999 || it.contentOffset.dx !== 0 || it.contentOffset.dy !== 0) && layer.layers && layer.layers.length) {
                var ax = it.srcRect ? (it.srcRect.left + it.srcRect.right) / 2 : 0;
                var ay = it.srcRect ? (it.srcRect.top + it.srcRect.bottom) / 2 : 0;
                var k;
                for (k = 0; k < layer.layers.length; k++) {
                    var child = layer.layers[k];
                    var extraDx = 0;
                    var extraDy = 0;
                    if (it.scale < 0.9999) {
                        var cb = Studio._boundsRectOf(child);
                        if (cb) {
                            var ccx = (cb.left + cb.right) / 2;
                            var ccy = (cb.top + cb.bottom) / 2;
                            extraDx = Math.round((ccx - ax) * (it.scale - 1));
                            extraDy = Math.round((ccy - ay) * (it.scale - 1));
                        }
                        if (typeof child.resize === 'function') {
                            var cPct = it.scale * 100;
                            child.resize(cPct, cPct, typeof AnchorPosition !== 'undefined' ? AnchorPosition.MIDDLECENTER : undefined);
                        }
                    }
                    Studio._translateLayerPx(child, it.contentOffset.dx + extraDx, it.contentOffset.dy + extraDy);
                }
            }
            if (typeof executeAction === 'function' && typeof stringIDToTypeID === 'function') {
                Studio._selectLayerById(doc, it.id);
                Studio._editArtboardProps(it.targetRect, it.bg, false);
            } else {
                layer.artboardRect = it.targetRect;
            }
            if (layer.id !== undefined) resultContainerIds.push(layer.id);
        } else if (it.op === 'ungroup') {
            if (doc.layerSets && typeof doc.layerSets.add === 'function') {
                var grp = doc.layerSets.add();
                Studio._renameLayerItem({ id: grp.id, ref: grp, name: it.oldName });
                if (typeof grp.move === 'function') {
                    try { grp.move(layer, placeBefore); } catch (_) {}
                }
                Studio._moveChildrenIntoContainer(layer, grp, true);
                if (!layer.layers || layer.layers.length === 0) {
                    try { layer.remove(); } catch (_) {}
                }
                if (grp && grp.id !== undefined) resultContainerIds.push(grp.id);
            } else {
                layer.artboardEnabled = false;
                if (layer.id !== undefined) resultContainerIds.push(layer.id);
            }
        }
    }
    if (resultContainerIds.length > 0) {
        Studio._collapseLayerContainers(doc, resultContainerIds, false, true);
    }
    Studio._deselectAllLayers(doc);
    function itemScaleNeeded(s) { return typeof s === 'number' && s < 0.9999; }
};

Studio.batchArtboards = function (options) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var doc = app.activeDocument;
        var opts = options || {};
        var prevRuler = null;
        var hasRuler = typeof Units !== 'undefined' && app.preferences && app.preferences.rulerUnits !== undefined;
        if (hasRuler) {
            try { prevRuler = app.preferences.rulerUnits; app.preferences.rulerUnits = Units.PIXELS; } catch (_) { hasRuler = false; }
        }
        try {
            var topSets = doc.layerSets || [];
            var topSetById = {};
            for (var ti = 0; ti < topSets.length; ti++) {
                if (topSets[ti] && topSets[ti].id !== undefined) topSetById[topSets[ti].id] = topSets[ti];
            }
            var selectedIds = Studio._selectedLayerIds(doc);
            var selectedGroupIds = {};
            for (var sid in selectedIds) {
                if (!Object.prototype.hasOwnProperty.call(selectedIds, sid)) continue;
                if (topSetById[sid]) {
                    selectedGroupIds[topSetById[sid].id] = true;
                    continue;
                }
                var hit = Studio.findLayerById(doc, Number(sid)) || Studio.findLayerById(doc, sid);
                if (hit) {
                    if (hit.typename === 'LayerSet') selectedGroupIds[hit.id] = true;
                    else {
                        var topSet = Studio._resolveTopSetOfLayer(doc, hit);
                        if (topSet) selectedGroupIds[topSet.id] = true;
                    }
                }
            }

            var action = opts.action === 'arrange' || opts.action === 'cleanup' ? opts.action : 'convert';
            var scope = opts.scope || 'selected';
            var cleanOp = opts.cleanOp === 'inherit' || opts.cleanOp === 'ungroup' ? opts.cleanOp : 'fit';
            var sizeMode = opts.sizeMode === 'inherit' ? 'inherit' : 'base_layer';
            var wantedKind = action === 'convert' ? 'group' : 'artboard';
            var selectAll = action === 'cleanup' ? (scope === 'all') : (scope === 'all_top' || scope === 'all');
            var needFirstAb = (action === 'convert' && sizeMode === 'inherit') || (action === 'cleanup' && cleanOp === 'inherit');

            var items = [];
            var firstArtboard = null;
            for (var i = 0; i < topSets.length; i++) {
                var set = topSets[i];
                if (!set) continue;
                var isAb = Studio._isArtboardLayer(set);
                var kind = isAb ? 'artboard' : 'group';
                var isSelected = !!selectedGroupIds[set.id];
                var inTarget = (kind === wantedKind) && (selectAll || isSelected);
                var isFirstAbCandidate = isAb && !firstArtboard && needFirstAb;

                if (!inTarget && !isFirstAbCandidate) {
                    items.push({
                        id: set.id,
                        ref: set,
                        name: String(set.name || ''),
                        kind: kind,
                        selected: isSelected,
                        locked: false,
                        bounds: null,
                        baseBounds: null
                    });
                    continue;
                }

                var locked = false;
                try { locked = !!set.allLocked; } catch (_) { locked = false; }
                var rect = isAb ? Studio._artboardRectOf(set) : Studio._boundsRectOf(set);
                var baseRect = null;
                if (inTarget && !locked) {
                    baseRect = Studio._findBaseLayerBounds(set) || rect;
                    if (!rect && baseRect) rect = baseRect;
                }
                if (isFirstAbCandidate && rect) {
                    firstArtboard = { id: set.id, name: String(set.name || ''), bounds: rect };
                }
                items.push({
                    id: set.id,
                    ref: set,
                    name: String(set.name || ''),
                    kind: kind,
                    selected: isSelected,
                    locked: locked,
                    bounds: rect,
                    baseBounds: baseRect
                });
            }

            var docInfo = {
                width: Math.round(Studio._pxNumber(doc.width)),
                height: Math.round(Studio._pxNumber(doc.height)),
                firstArtboard: firstArtboard,
                items: items
            };
            var plan = Studio._planArtboardsInJsx(docInfo, opts);

            if (!opts.dryRun && plan.applied > 0) {
                Studio._pendingArtboards = { doc: doc, items: plan.items };
                var prevDialogs = null;
                var hasDialogs = typeof DialogModes !== 'undefined' && typeof app.displayDialogs !== 'undefined';
                if (hasDialogs) {
                    try { prevDialogs = app.displayDialogs; app.displayDialogs = DialogModes.NO; } catch (_) { hasDialogs = false; }
                }
                try {
                    var histTitle = opts.action === 'arrange' ? '批量排列画板' : (opts.action === 'cleanup' ? '批量整理画板' : '批量分组转画板');
                    if (typeof doc.suspendHistory === 'function') {
                        doc.suspendHistory(histTitle, 'Studio._applyPendingArtboards()');
                    } else {
                        Studio._applyPendingArtboards();
                    }
                } finally {
                    Studio._pendingArtboards = null;
                    if (hasDialogs) {
                        try { app.displayDialogs = prevDialogs; } catch (_) {}
                    }
                }
            }

            var cleanItems = [];
            for (var j = 0; j < plan.items.length; j++) {
                var p = plan.items[j];
                cleanItems.push({
                    id: p.id,
                    oldName: p.oldName,
                    newName: p.newName,
                    changed: p.changed,
                    skipped: p.skipped,
                    reason: p.reason,
                    width: p.width,
                    height: p.height,
                    scale: p.scale,
                    targetRect: p.targetRect,
                    op: p.op
                });
            }

            return {
                documentId: doc.id,
                items: cleanItems,
                total: plan.total,
                applied: plan.applied,
                skippedLocked: plan.skippedLocked,
                skippedEmpty: plan.skippedEmpty,
                dryRun: !!opts.dryRun
            };
        } finally {
            if (hasRuler) {
                try { app.preferences.rulerUnits = prevRuler; } catch (_) {}
            }
        }
    });
};

// ── 定点复制（选中的图层组 / 智能对象 → 指定分组或画板某一层） ──
Studio._isSmartObjectLayer = function (layer) {
    if (!layer || layer.typename === 'LayerSet') return false;
    if (typeof LayerKind !== 'undefined' && LayerKind.SMARTOBJECT !== undefined && layer.kind === LayerKind.SMARTOBJECT) return true;
    if (layer.kind === 'SMARTOBJECT' || layer.kind === 'smartObject') return true;
    if (typeof executeActionGet === 'function' && typeof ActionReference === 'function' && typeof stringIDToTypeID === 'function' && layer.id !== undefined && layer.id !== null) {
        try {
            var ref = new ActionReference();
            ref.putProperty(charIDToTypeID('Prpr'), stringIDToTypeID('layerKind'));
            ref.putIdentifier(charIDToTypeID('Lyr '), Number(layer.id));
            var desc = executeActionGet(ref);
            var key = stringIDToTypeID('layerKind');
            if (desc && desc.hasKey(key)) return desc.getInteger(key) === 5;
        } catch (_) {}
    }
    return false;
};

Studio._layerKindLabel = function (layer) {
    if (!layer) return 'layer';
    if (layer.typename === 'LayerSet') return Studio._isArtboardLayer(layer) ? 'artboard' : 'group';
    if (Studio._isSmartObjectLayer(layer)) return 'smartObject';
    if (typeof LayerKind !== 'undefined' && LayerKind.TEXT !== undefined && layer.kind === LayerKind.TEXT) return 'text';
    return 'layer';
};

Studio._collectDescendantIds = function (container, outArr, depth) {
    if (!container || !container.layers || (depth || 0) > 10) return;
    for (var i = 0; i < container.layers.length; i++) {
        var ch = container.layers[i];
        if (!ch) continue;
        if (ch.id !== undefined && ch.id !== null) outArr.push(ch.id);
        if (ch.typename === 'LayerSet' && ch.layers && ch.layers.length) {
            Studio._collectDescendantIds(ch, outArr, (depth || 0) + 1);
        }
    }
};

Studio._enclosingInfoOf = function (doc, layer) {
    var cur = layer ? layer.parent : null;
    var parentArtboard = null;
    var topContainer = null;
    var immediateGroup = null;
    var ancestorIds = [];
    while (cur && cur !== doc) {
        if (cur.typename === 'LayerSet') {
            if (!immediateGroup) immediateGroup = cur;
            topContainer = cur;
            if (!parentArtboard && Studio._isArtboardLayer(cur)) parentArtboard = cur;
            if (cur.id !== undefined && cur.id !== null) ancestorIds.push(cur.id);
        }
        cur = cur.parent;
    }
    return {
        parentArtboard: parentArtboard,
        topContainer: topContainer,
        immediateGroup: immediateGroup,
        ancestorIds: ancestorIds
    };
};

Studio._buildSourceRecord = function (doc, layer) {
    var enc = Studio._enclosingInfoOf(doc, layer);
    var descIds = [];
    if (layer.typename === 'LayerSet') Studio._collectDescendantIds(layer, descIds, 0);
    var pContainer = enc.topContainer || enc.immediateGroup;
    return {
        id: layer.id,
        name: String(layer.name || ''),
        kind: layer.typename === 'LayerSet' ? 'group' : 'smartObject',
        parentContainerId: pContainer ? pContainer.id : null,
        parentArtboardId: enc.parentArtboard ? enc.parentArtboard.id : null,
        parentArtboardBounds: enc.parentArtboard ? Studio._artboardRectOf(enc.parentArtboard) : null,
        parentContainerBounds: pContainer ? (Studio._isArtboardLayer(pContainer) ? Studio._artboardRectOf(pContainer) : Studio._boundsRectOf(pContainer)) : null,
        bounds: Studio._boundsRectOf(layer),
        ancestorIds: enc.ancestorIds,
        descendantIds: descIds
    };
};

Studio._amGetLayerQuickInfo = function (layerId) {
    if (layerId === undefined || layerId === null) return null;
    if (typeof executeActionGet !== 'function' || typeof ActionReference !== 'function' || typeof stringIDToTypeID !== 'function' || typeof charIDToTypeID !== 'function') return null;
    try {
        var ref = new ActionReference();
        ref.putIdentifier(charIDToTypeID('Lyr '), Number(layerId));
        var desc = executeActionGet(ref);
        if (!desc || typeof desc.hasKey !== 'function') return null;
        var kKind = stringIDToTypeID('layerKind');
        if (!desc.hasKey(kKind)) return null;
        var kName = charIDToTypeID('Nm  ');
        var kAb = stringIDToTypeID('artboardEnabled');
        var kParent = stringIDToTypeID('parentLayerID');
        return {
            id: Number(layerId),
            name: desc.hasKey(kName) ? String(desc.getString(kName) || '') : '',
            kindCode: Number(desc.getInteger(kKind)),
            isArtboard: desc.hasKey(kAb) ? !!desc.getBoolean(kAb) : false,
            parentId: desc.hasKey(kParent) ? Number(desc.getInteger(kParent)) : null
        };
    } catch (_) {}
    return null;
};

Studio._collectTargetChildren = function (container, depth, prefixPath, outList, includeLocks, maxDepth, refById) {
    var d = depth || 0;
    var limit = maxDepth !== undefined ? maxDepth : 5;
    if (!container || !container.layers || d > limit) return;
    var ls = container.layers;
    var len = ls.length;
    if (!len) return;
    var wantLock = includeLocks !== false;
    var hasSmartEnum = typeof LayerKind !== 'undefined' && LayerKind.SMARTOBJECT !== undefined;
    var hasTextEnum = typeof LayerKind !== 'undefined' && LayerKind.TEXT !== undefined;
    for (var i = 0; i < len; i++) {
        var ch = ls[i];
        if (!ch) continue;
        if (refById && ch.id !== undefined && ch.id !== null) refById[String(ch.id)] = ch;
        var isSet = ch.typename === 'LayerSet';
        var isBg = false;
        if (!isSet && d === 0 && i === len - 1) {
            try { isBg = !!ch.isBackgroundLayer; } catch (_) { isBg = false; }
        }
        var locked = false;
        if (wantLock) {
            try { locked = !!ch.allLocked; } catch (_) { locked = false; }
        }
        var kindStr = 'layer';
        if (isSet) {
            kindStr = 'group';
        } else if ((hasSmartEnum && ch.kind === LayerKind.SMARTOBJECT) || ch.kind === 'SMARTOBJECT' || ch.kind === 'smartObject') {
            kindStr = 'smartObject';
        } else if (hasTextEnum && ch.kind === LayerKind.TEXT) {
            kindStr = 'text';
        } else if (Studio._isSmartObjectLayer(ch)) {
            kindStr = 'smartObject';
        }
        var path = prefixPath.concat([i]);
        outList.push({
            id: ch.id,
            name: String(ch.name || ''),
            kind: kindStr,
            depth: d,
            indexPath: path,
            flatIndex: outList.length,
            reverseIndex: d === 0 ? (len - 1 - i) : -1,
            isBackground: isBg,
            locked: locked
        });
        if (isSet && d < limit && ch.layers && ch.layers.length) {
            Studio._collectTargetChildren(ch, d + 1, path, outList, wantLock, limit, refById);
        }
    }
};

Studio._gatherLayerCopyDocInfo = function (doc, sourceIds, includeChildren, gatherOpts) {
    var opts = gatherOpts || {};
    var includeSources = opts.includeSources !== false;
    var includeBounds = opts.includeBounds !== false;
    var includeLocks = opts.includeLocks !== false;
    var lazyChildren = !!opts.lazyChildren;
    var selectedIds = Studio._selectedLayerIds(doc);
    var sourceIdSet = {};
    var refById = {};
    var i;
    var expectedSourceCount = 0;
    for (i = 0; i < sourceIds.length; i++) {
        if (sourceIds[i] !== undefined && sourceIds[i] !== null) {
            var sidKey = String(sourceIds[i]);
            if (!sourceIdSet[sidKey]) { sourceIdSet[sidKey] = true; expectedSourceCount++; }
        }
    }

    var sources = [];
    var sourceDescSet = {};
    function walkSources(container) {
        if (!container || !container.layers || sources.length >= expectedSourceCount) return;
        var ls = container.layers;
        var len = ls.length;
        for (var k = 0; k < len; k++) {
            if (sources.length >= expectedSourceCount) break;
            var lyr = ls[k];
            if (!lyr) continue;
            var lidStr = String(lyr.id);
            if (sourceIdSet[lidStr]) {
                var isAb = lyr.typename === 'LayerSet' && Studio._isArtboardLayer(lyr);
                if (!isAb && (lyr.typename === 'LayerSet' || Studio._isSmartObjectLayer(lyr))) {
                    refById[lidStr] = lyr;
                    var rec = Studio._buildSourceRecord(doc, lyr);
                    sources.push(rec);
                    for (var m = 0; m < rec.descendantIds.length; m++) {
                        sourceDescSet[String(rec.descendantIds[m])] = true;
                    }
                    continue;
                }
            }
            if (lyr.typename === 'LayerSet' && lyr.layers && lyr.layers.length) {
                walkSources(lyr);
            }
        }
    }
    if (includeSources && expectedSourceCount > 0) walkSources(doc);

    // 优先通过 AM putIdentifier O(1) 读取已选图层的 kind 与 parentLayerID，避免对选中列表逐个全树 findLayerById
    var childSelectedContainerIds = {};
    var selectedRefId = null;
    var unresolvedChildIds = {};
    var hasUnresolved = false;
    var needDeepWalk = false;
    for (var sid in selectedIds) {
        if (!Object.prototype.hasOwnProperty.call(selectedIds, sid)) continue;
        if (sourceIdSet[sid] || sourceDescSet[sid]) continue;
        var qInfo = Studio._amGetLayerQuickInfo(Number(sid));
        if (qInfo && qInfo.parentId !== null) {
            if (qInfo.kindCode !== 7 && qInfo.parentId > 0) {
                var pStr = String(qInfo.parentId);
                if (!sourceIdSet[pStr] && !sourceDescSet[pStr]) {
                    childSelectedContainerIds[pStr] = true;
                    if (selectedRefId === null) selectedRefId = qInfo.id;
                    needDeepWalk = true;
                }
            } else if (qInfo.kindCode === 7 && qInfo.parentId > 0) {
                needDeepWalk = true;
            }
        } else {
            unresolvedChildIds[sid] = true;
            hasUnresolved = true;
            needDeepWalk = true;
        }
    }

    var targets = [];
    function walkTargets(container, depth, parentAbRect) {
        if (!container || !container.layers || depth > 5) return;
        var ls = container.layers;
        var len = ls.length;
        for (var j = 0; j < len; j++) {
            var item = ls[j];
            if (!item) continue;
            var idStr = String(item.id);
            if (item.typename !== 'LayerSet') {
                if (hasUnresolved && unresolvedChildIds[idStr] && container !== doc && container.typename === 'LayerSet') {
                    var cpStr = String(container.id);
                    if (!sourceIdSet[cpStr] && !sourceDescSet[cpStr]) {
                        childSelectedContainerIds[cpStr] = true;
                        if (selectedRefId === null) selectedRefId = item.id;
                        for (var ti = targets.length - 1; ti >= 0; ti--) {
                            if (String(targets[ti].id) === cpStr) { targets[ti].selected = true; break; }
                        }
                    }
                }
                continue;
            }
            var isAb = depth === 0 ? Studio._isArtboardLayer(item) : false;
            var kind = isAb ? 'artboard' : 'group';
            var isDirectSel = !!selectedIds[idStr] && !sourceIdSet[idStr] && !sourceDescSet[idStr];
            var isChildSel = !!childSelectedContainerIds[idStr];
            var isSel = isDirectSel || isChildSel;
            var abRect = (includeBounds && isAb) ? Studio._artboardRectOf(item) : parentAbRect;
            if (depth === 0 || isSel) {
                refById[idStr] = item;
                var locked = false;
                if (includeLocks) {
                    try { locked = !!item.allLocked; } catch (_) { locked = false; }
                }
                var children = [];
                if (includeChildren && !lazyChildren) Studio._collectTargetChildren(item, 0, [], children, includeLocks, 5, refById);
                targets.push({
                    id: item.id,
                    name: String(item.name || ''),
                    kind: kind,
                    topLevel: depth === 0,
                    selected: isSel,
                    locked: locked,
                    bounds: includeBounds ? (isAb ? abRect : Studio._boundsRectOf(item)) : null,
                    artboardRect: (includeBounds && isAb) ? abRect : null,
                    parentArtboardRect: (includeBounds && !isAb) ? parentAbRect : null,
                    children: children,
                    _ref: lazyChildren ? item : null
                });
            }
            if (needDeepWalk && item.layers && item.layers.length) {
                walkTargets(item, depth + 1, abRect);
            }
        }
    }
    walkTargets(doc, 0, null);

    return {
        sources: sources,
        targets: targets,
        selectedRefId: selectedRefId,
        refById: refById
    };
};

Studio._planLayerCopiesInJsx = function (docInfo, opts) {
    var sources = docInfo && docInfo.sources ? docInfo.sources : [];
    var targets = docInfo && docInfo.targets ? docInfo.targets : [];
    if (!sources.length) {
        Studio.fail('NO_SOURCE', '已拾取的源图层不存在，请重新拾取。');
    }
    var scope = opts.scope === 'artboards' || opts.scope === 'groups' ? opts.scope : 'auto';
    var place = opts.place === 'below' || opts.place === 'top' || opts.place === 'bottom' ? opts.place : 'above';
    var refLayer = opts.refLayer || null;
    var matchMode = opts.matchMode === 'name' || opts.matchMode === 'contains' || opts.matchMode === 'index' || opts.matchMode === 'reverse_index' || opts.matchMode === 'name_then_index' ? opts.matchMode : 'name_then_index';
    var nameRule = opts.nameRule === 'exact' ? 'exact' : 'base';
    var missingPolicy = opts.missingPolicy === 'skip' || opts.missingPolicy === 'top' || opts.missingPolicy === 'bottom' || opts.missingPolicy === 'index_fallback'
        ? opts.missingPolicy
        : (matchMode === 'name_then_index' ? 'index_fallback' : 'skip');
    var refKeyword = String(opts.refKeyword === undefined ? '' : opts.refKeyword).replace(/^\s+|\s+$/g, '');
    var refKind = opts.refKind === 'group' || opts.refKind === 'smartObject' || opts.refKind === 'normal' ? opts.refKind : 'any';
    var refIndex = opts.refIndex !== undefined ? Math.max(1, Math.floor(Number(opts.refIndex) || 1)) : null;
    var refDepth = opts.refDepth === 'any' ? 'any' : 'direct';
    var coordMode = opts.coordMode === 'container_rel' || opts.coordMode === 'keep' ? opts.coordMode : 'artboard_rel';
    var independentSO = !!opts.independentSO;
    var stripCopy = opts.stripCopy !== false;
    var skipSourceHome = opts.skipSourceHome !== false;

    var sourceIdSet = {};
    var sourceDescSet = {};
    var sourceHomeSet = {};
    var i, j, k;
    for (i = 0; i < sources.length; i++) {
        var s = sources[i];
        if (!s) continue;
        sourceIdSet[String(s.id)] = true;
        if (s.parentContainerId !== undefined && s.parentContainerId !== null) sourceHomeSet[String(s.parentContainerId)] = true;
        if (s.parentArtboardId !== undefined && s.parentArtboardId !== null) sourceHomeSet[String(s.parentArtboardId)] = true;
        if (s.ancestorIds && s.ancestorIds.length) {
            for (j = 0; j < s.ancestorIds.length; j++) sourceHomeSet[String(s.ancestorIds[j])] = true;
        }
        if (s.descendantIds && s.descendantIds.length) {
            for (j = 0; j < s.descendantIds.length; j++) sourceDescSet[String(s.descendantIds[j])] = true;
        }
    }

    var docArtboards = [];
    var hasExplicitSelected = false;
    var hasAnyArtboard = false;
    for (i = 0; i < targets.length; i++) {
        var tg = targets[i];
        if (!tg) continue;
        if (tg.kind === 'artboard') {
            hasAnyArtboard = true;
            if (tg.artboardRect || tg.bounds) docArtboards.push({ id: tg.id, rect: tg.artboardRect || tg.bounds });
        }
        if (tg.selected && !sourceIdSet[String(tg.id)] && !sourceDescSet[String(tg.id)]) {
            hasExplicitSelected = true;
        }
    }

    var selectedTargets = [];
    var usedAutoFallback = false;
    for (i = 0; i < targets.length; i++) {
        var t = targets[i];
        if (!t) continue;
        if (scope === 'artboards') {
            if (t.kind === 'artboard') selectedTargets.push(t);
        } else if (scope === 'groups') {
            if (t.kind === 'group' && t.topLevel !== false) selectedTargets.push(t);
        } else if (hasExplicitSelected) {
            if (t.selected) selectedTargets.push(t);
        } else {
            usedAutoFallback = true;
            if (hasAnyArtboard) {
                if (t.kind === 'artboard') selectedTargets.push(t);
            } else if (t.kind === 'group' && t.topLevel !== false) {
                selectedTargets.push(t);
            }
        }
    }

    function joinPath(arr) {
        if (!arr || !arr.length) return '';
        var out = [];
        for (var x = 0; x < arr.length; x++) out.push(String(arr[x]));
        return out.join('.');
    }

    function matchesRefKind(ch) {
        if (refKind === 'any') return true;
        if (refKind === 'group') return ch.kind === 'group';
        if (refKind === 'smartObject') return ch.kind === 'smartObject';
        return ch.kind !== 'group' && ch.kind !== 'smartObject';
    }

    function containerEdgeAnchor(target, directChildren, edge) {
        if (edge === 'top') {
            if (directChildren.length > 0) return { placement: 'before', anchorId: directChildren[0].id, anchorName: directChildren[0].name };
            return { placement: 'inside', anchorId: target.id, anchorName: target.name };
        }
        if (directChildren.length > 0) {
            var lastD = directChildren[directChildren.length - 1];
            if (lastD.isBackground) return { placement: 'before', anchorId: lastD.id, anchorName: lastD.name };
            return { placement: 'after', anchorId: lastD.id, anchorName: lastD.name };
        }
        return { placement: 'inside', anchorId: target.id, anchorName: target.name };
    }

    function findIndexAnchor(children, directChildren) {
        if (matchMode === 'reverse_index') {
            var poolR = refDepth === 'any' ? children : directChildren;
            if (refIndex !== null) {
                var posR = poolR.length - refIndex;
                if (posR >= 0 && posR < poolR.length) return { child: poolR[posR], matchedBy: 'reverse_index' };
                return { error: 'no_ref', note: '倒数第 ' + refIndex + ' 层超出（仅 ' + poolR.length + ' 层）' };
            }
            if (refLayer && (refLayer.depth || 0) === 0 && refLayer.reverseIndex !== undefined && refLayer.reverseIndex >= 0 && directChildren.length) {
                var rPos = directChildren.length - 1 - Math.floor(Number(refLayer.reverseIndex));
                if (rPos >= 0 && rPos < directChildren.length) return { child: directChildren[rPos], matchedBy: 'reverse_index' };
                return { error: 'no_ref', note: '倒数层序超出（仅 ' + directChildren.length + ' 层）' };
            }
            var revFlat = refLayer && refLayer.reverseFlatIndex !== undefined ? Math.max(0, Math.floor(Number(refLayer.reverseFlatIndex))) : 0;
            var fPos = children.length - 1 - revFlat;
            if (fPos >= 0 && fPos < children.length) return { child: children[fPos], matchedBy: 'reverse_index' };
            return { error: 'no_ref', note: '倒数层序超出（仅 ' + children.length + ' 层）' };
        }
        if (refIndex !== null && matchMode === 'index') {
            var poolT = refDepth === 'any' ? children : directChildren;
            var posT = refIndex - 1;
            if (posT >= 0 && posT < poolT.length) return { child: poolT[posT], matchedBy: 'index' };
            return { error: 'no_ref', note: '第 ' + refIndex + ' 层超出（仅 ' + poolT.length + ' 层）' };
        }
        if (refLayer && (refLayer.depth || 0) === 0 && refLayer.reverseIndex === 0 && matchMode !== 'index') {
            if (directChildren.length) return { child: directChildren[directChildren.length - 1], matchedBy: 'reverse_index' };
        }
        if (refLayer && refLayer.indexPath && refLayer.indexPath.length) {
            var pKey = joinPath(refLayer.indexPath);
            for (var c = 0; c < children.length; c++) {
                if (joinPath(children[c].indexPath) === pKey) return { child: children[c], matchedBy: 'index' };
            }
        }
        var fi = refLayer && refLayer.flatIndex !== undefined ? Math.max(0, Math.floor(Number(refLayer.flatIndex || 0))) : 0;
        if (fi < children.length) return { child: children[fi], matchedBy: 'index' };
        if (missingPolicy === 'index_fallback' && children.length) return { child: children[children.length - 1], matchedBy: 'index' };
        return { error: 'no_ref', note: '层序超出（仅 ' + children.length + ' 层）' };
    }

    function findRefChild(target) {
        var children = target.children || [];
        var directChildren = [];
        for (var dc = 0; dc < children.length; dc++) {
            if ((children[dc].depth || 0) === 0) directChildren.push(children[dc]);
        }
        if (!children.length) return { error: 'no_ref', note: '目标为空容器', missingTerm: refKeyword || (refLayer && refLayer.name) || '参考层' };

        if (matchMode === 'index' || matchMode === 'reverse_index') {
            var idxRes = findIndexAnchor(children, directChildren);
            if (idxRes.child) return idxRes;
            return { error: idxRes.error || 'no_ref', note: idxRes.note || '层序超出', missingTerm: idxRes.note || '指定层序' };
        }

        if (matchMode === 'contains') {
            if (!refKeyword) return { error: 'no_ref', note: '未填写关键词', missingTerm: '关键词' };
            var kwLower = refKeyword.toLowerCase();
            var bestKw = null;
            var bestKwScore = Infinity;
            for (var k1 = 0; k1 < children.length; k1++) {
                var ck = children[k1];
                if (!matchesRefKind(ck)) continue;
                if (String(ck.name || '').toLowerCase().indexOf(kwLower) < 0) continue;
                var scoreKw = (ck.depth || 0) * 10000 + k1;
                if (scoreKw < bestKwScore) { bestKwScore = scoreKw; bestKw = ck; }
            }
            if (bestKw) return { child: bestKw, matchedBy: 'contains' };
            return { error: 'no_ref', note: '未含「' + refKeyword + '」', missingTerm: refKeyword };
        }

        var targetName = (refLayer && refLayer.name ? refLayer.name : '') || refKeyword;
        if (!targetName && (!refLayer || (refLayer.flatIndex === undefined && refLayer.id === undefined))) {
            return { error: 'no_ref', note: '未指定参考层', missingTerm: '参考层' };
        }
        if (refLayer && refLayer.id !== undefined && refLayer.id !== null && String(target.id) === String(refLayer.containerId)) {
            for (var a = 0; a < children.length; a++) {
                if (String(children[a].id) === String(refLayer.id)) return { child: children[a], matchedBy: 'id' };
            }
        }
        if (targetName) {
            var best = null;
            var bestScore = Infinity;
            for (var b = 0; b < children.length; b++) {
                var ch = children[b];
                if (ch.name !== targetName) continue;
                var depthDiff = (!refKeyword && refLayer && refLayer.depth !== undefined) ? Math.abs((ch.depth || 0) - refLayer.depth) : (ch.depth || 0);
                var idxDiff = (!refKeyword && refLayer && refLayer.flatIndex !== undefined) ? Math.abs(b - refLayer.flatIndex) : b;
                var score = depthDiff * 10000 + idxDiff;
                if (score < bestScore) { bestScore = score; best = ch; }
            }
            if (best) return { child: best, matchedBy: 'name' };
            if (nameRule !== 'exact') {
                var baseRef = Studio.stripCopySuffix(targetName);
                var bestBase = null;
                var bestBaseScore = Infinity;
                for (var b2 = 0; b2 < children.length; b2++) {
                    var ch2 = children[b2];
                    if (Studio.stripCopySuffix(ch2.name) !== baseRef) continue;
                    var dDiff2 = (!refKeyword && refLayer && refLayer.depth !== undefined) ? Math.abs((ch2.depth || 0) - refLayer.depth) : (ch2.depth || 0);
                    var iDiff2 = (!refKeyword && refLayer && refLayer.flatIndex !== undefined) ? Math.abs(b2 - refLayer.flatIndex) : b2;
                    var s2 = dDiff2 * 10000 + iDiff2;
                    if (s2 < bestBaseScore) { bestBaseScore = s2; bestBase = ch2; }
                }
                if (bestBase) return { child: bestBase, matchedBy: 'base_name' };
            }
        }
        return { error: 'no_ref', note: '未找到「' + (nameRule === 'exact' ? targetName : (Studio.stripCopySuffix(targetName) || targetName)) + '」', missingTerm: targetName };
    }

    function srcArtboardOrigin(src) {
        if (src.parentArtboardBounds) return { x: src.parentArtboardBounds.left, y: src.parentArtboardBounds.top, hasAb: true };
        if (src.bounds && docArtboards.length) {
            var cx = (src.bounds.left + src.bounds.right) / 2;
            var cy = (src.bounds.top + src.bounds.bottom) / 2;
            for (var m = 0; m < docArtboards.length; m++) {
                var r = docArtboards[m].rect;
                if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) {
                    return { x: r.left, y: r.top, hasAb: true };
                }
            }
        }
        return { x: 0, y: 0, hasAb: false };
    }

    function computeOffset(src, target) {
        if (coordMode === 'keep') return { dx: 0, dy: 0 };
        if (coordMode === 'container_rel') {
            var sr = src.parentContainerBounds || src.bounds;
            var tr = target.artboardRect || target.bounds;
            if (!sr || !tr) return { dx: 0, dy: 0 };
            return { dx: Math.round(tr.left - sr.left), dy: Math.round(tr.top - sr.top) };
        }
        var sOrigin = srcArtboardOrigin(src);
        var tOrigin = (target.kind === 'artboard' && target.artboardRect)
            ? { x: target.artboardRect.left, y: target.artboardRect.top, hasAb: true }
            : (target.parentArtboardRect
                ? { x: target.parentArtboardRect.left, y: target.parentArtboardRect.top, hasAb: true }
                : { x: 0, y: 0, hasAb: false });
        if (!sOrigin.hasAb && !tOrigin.hasAb) return { dx: 0, dy: 0 };
        return { dx: Math.round(tOrigin.x - sOrigin.x), dy: Math.round(tOrigin.y - sOrigin.y) };
    }

    var items = [];
    var appliedTargets = 0;
    var copiedCount = 0;
    var skippedCount = 0;

    for (i = 0; i < selectedTargets.length; i++) {
        var target = selectedTargets[i];
        var tidStr = String(target.id);
        if (sourceIdSet[tidStr] || sourceDescSet[tidStr]) {
            skippedCount++;
            items.push({ targetId: target.id, targetName: String(target.name || ''), targetKind: target.kind, skipped: true, reason: 'is_source', note: '源图层本身（跳过）', copies: [] });
            continue;
        }
        if (target.locked) {
            skippedCount++;
            items.push({ targetId: target.id, targetName: String(target.name || ''), targetKind: target.kind, skipped: true, reason: 'locked', note: '已锁定（跳过）', copies: [] });
            continue;
        }
        if (usedAutoFallback && skipSourceHome && sourceHomeSet[tidStr]) {
            skippedCount++;
            items.push({ targetId: target.id, targetName: String(target.name || ''), targetKind: target.kind, skipped: true, reason: 'source_home', note: '源所在容器（跳过）', copies: [] });
            continue;
        }

        var children = target.children || [];
        var directChildren = [];
        for (k = 0; k < children.length; k++) {
            if ((children[k].depth || 0) === 0) directChildren.push(children[k]);
        }
        var anchorId = null;
        var anchorName = '';
        var placement = 'inside';
        var matchedBy = '';

        var fallbackNote = '';
        if (place === 'top') {
            var topEdge = containerEdgeAnchor(target, directChildren, 'top');
            placement = topEdge.placement;
            anchorId = topEdge.anchorId;
            anchorName = topEdge.anchorName;
        } else if (place === 'bottom') {
            var botEdge = containerEdgeAnchor(target, directChildren, 'bottom');
            placement = botEdge.placement;
            anchorId = botEdge.anchorId;
            anchorName = botEdge.anchorName;
        } else {
            var foundRef = findRefChild(target);
            if (!foundRef.child) {
                if (missingPolicy === 'top') {
                    var fbTop = containerEdgeAnchor(target, directChildren, 'top');
                    placement = fbTop.placement;
                    anchorId = fbTop.anchorId;
                    anchorName = fbTop.anchorName;
                    matchedBy = 'fallback_top';
                    fallbackNote = '缺层→放最顶部';
                } else if (missingPolicy === 'bottom') {
                    var fbBot = containerEdgeAnchor(target, directChildren, 'bottom');
                    placement = fbBot.placement;
                    anchorId = fbBot.anchorId;
                    anchorName = fbBot.anchorName;
                    matchedBy = 'fallback_bottom';
                    fallbackNote = '缺层→放最底部';
                } else if (missingPolicy === 'index_fallback' && (matchMode === 'name' || matchMode === 'name_then_index') && children.length > 0 && refLayer) {
                    var fbIdx = findIndexAnchor(children, directChildren);
                    if (fbIdx.child) {
                        if (place === 'below' && fbIdx.child.isBackground) {
                            skippedCount++;
                            items.push({ targetId: target.id, targetName: String(target.name || ''), targetKind: target.kind, skipped: true, reason: 'below_background', note: '不能放到背景层下方', copies: [] });
                            continue;
                        }
                        placement = place === 'below' ? 'after' : 'before';
                        anchorId = fbIdx.child.id;
                        anchorName = fbIdx.child.name;
                        matchedBy = 'fallback_index';
                        fallbackNote = '按序兜底→插在「' + anchorName + (placement === 'before' ? '」上方' : '」下方');
                    } else {
                        skippedCount++;
                        items.push({ targetId: target.id, targetName: String(target.name || ''), targetKind: target.kind, skipped: true, reason: foundRef.error || 'no_ref', note: (foundRef.note || '未找到参考层') + '（跳过）', copies: [] });
                        continue;
                    }
                } else {
                    skippedCount++;
                    var skipNote = foundRef.note || '未找到参考层';
                    if (skipNote.indexOf('跳过') < 0) skipNote += '（跳过）';
                    items.push({ targetId: target.id, targetName: String(target.name || ''), targetKind: target.kind, skipped: true, reason: foundRef.error || 'no_ref', note: skipNote, copies: [] });
                    continue;
                }
            } else {
                if (place === 'below' && foundRef.child.isBackground) {
                    skippedCount++;
                    items.push({ targetId: target.id, targetName: String(target.name || ''), targetKind: target.kind, skipped: true, reason: 'below_background', note: '不能放到背景层下方', copies: [] });
                    continue;
                }
                placement = place === 'below' ? 'after' : 'before';
                anchorId = foundRef.child.id;
                anchorName = foundRef.child.name;
                matchedBy = foundRef.matchedBy || '';
            }
        }

        var copies = [];
        for (j = 0; j < sources.length; j++) {
            var src = sources[j];
            var delta = computeOffset(src, target);
            copies.push({
                sourceId: src.id,
                sourceName: String(src.name || ''),
                sourceKind: src.kind,
                dx: delta.dx,
                dy: delta.dy,
                independentSO: independentSO && src.kind === 'smartObject',
                independentNestedSO: independentSO && src.kind === 'group',
                targetName: stripCopy ? String(src.name || '') : ''
            });
            copiedCount++;
        }
        appliedTargets++;
        var posDesc = fallbackNote
            ? fallbackNote
            : (placement === 'inside'
                ? '放入空容器内'
                : (placement === 'before' ? ('插在「' + anchorName + '」上方') : ('插在「' + anchorName + '」下方')));
        var firstDelta = copies.length ? copies[0] : { dx: 0, dy: 0 };
        var deltaDesc = (firstDelta.dx !== 0 || firstDelta.dy !== 0)
            ? (' · 偏移(' + (firstDelta.dx >= 0 ? '+' : '') + firstDelta.dx + ',' + (firstDelta.dy >= 0 ? '+' : '') + firstDelta.dy + ')')
            : '';
        items.push({
            targetId: target.id,
            targetName: String(target.name || ''),
            targetKind: target.kind,
            skipped: false,
            reason: '',
            placement: placement,
            anchorId: anchorId,
            anchorName: anchorName,
            matchedBy: matchedBy,
            note: posDesc + deltaDesc,
            copies: copies
        });
    }

    return {
        items: items,
        totalTargets: items.length,
        appliedTargets: appliedTargets,
        copiedCount: copiedCount,
        skippedCount: skippedCount,
        usedAutoFallback: usedAutoFallback
    };
};

Studio.pickLayerCopySources = function () {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var doc = app.activeDocument;
        var selectedIds = Studio._selectedLayerIds(doc);
        var sources = [];
        var pickedCount = 0;
        var selectedCount = 0;
        var amAllOk = true;
        for (var sid in selectedIds) {
            if (!Object.prototype.hasOwnProperty.call(selectedIds, sid)) continue;
            selectedCount++;
            var info = Studio._amGetLayerQuickInfo(Number(sid));
            if (!info) {
                amAllOk = false;
            } else if (!info.isArtboard && (info.kindCode === 7 || info.kindCode === 5)) {
                sources.push({
                    id: info.id,
                    name: info.name,
                    kind: info.kindCode === 7 ? 'group' : 'smartObject'
                });
                pickedCount++;
            }
        }
        if (!amAllOk) {
            sources = [];
            pickedCount = 0;
            function walkPick(container) {
                if (!container || !container.layers) return;
                var ls = container.layers;
                var len = ls.length;
                for (var i = 0; i < len; i++) {
                    var lyr = ls[i];
                    if (!lyr) continue;
                    var isSel = !!selectedIds[String(lyr.id)];
                    if (isSel) {
                        var isAb = lyr.typename === 'LayerSet' && Studio._isArtboardLayer(lyr);
                        if (!isAb && (lyr.typename === 'LayerSet' || Studio._isSmartObjectLayer(lyr))) {
                            sources.push({
                                id: lyr.id,
                                name: String(lyr.name || ''),
                                kind: lyr.typename === 'LayerSet' ? 'group' : 'smartObject'
                            });
                            pickedCount++;
                            continue;
                        }
                    }
                    if (lyr.typename === 'LayerSet' && lyr.layers && lyr.layers.length) {
                        walkPick(lyr);
                    }
                }
            }
            walkPick(doc);
        }
        if (!sources.length) {
            Studio.fail('NO_VALID_SOURCE', '请先在图层面板选中至少一个图层组或智能对象（不支持直接选画板或普通像素层）。');
        }
        return {
            documentId: doc.id,
            sources: sources,
            skippedInvalid: Math.max(0, selectedCount - pickedCount)
        };
    });
};

Studio.scanLayerCopyTargets = function (options) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var doc = app.activeDocument;
        var opts = options || {};
        var sourceIds = opts.sourceIds || [];
        var scope = opts.scope === 'artboards' || opts.scope === 'groups' ? opts.scope : 'auto';
        var docInfo = Studio._gatherLayerCopyDocInfo(doc, sourceIds, true, {
            includeSources: false,
            includeBounds: false,
            includeLocks: false,
            lazyChildren: true
        });
        var candidates = [];
        var hasExplicitSelected = false;
        var hasAnyArtboard = false;
        var i;
        for (i = 0; i < docInfo.targets.length; i++) {
            var t = docInfo.targets[i];
            if (t.kind === 'artboard') hasAnyArtboard = true;
            if (t.selected) hasExplicitSelected = true;
        }
        for (i = 0; i < docInfo.targets.length; i++) {
            var tg = docInfo.targets[i];
            if (scope === 'artboards') {
                if (tg.kind === 'artboard') candidates.push(tg);
            } else if (scope === 'groups') {
                if (tg.kind === 'group' && tg.topLevel !== false) candidates.push(tg);
            } else if (hasExplicitSelected) {
                if (tg.selected) candidates.push(tg);
            } else {
                if (hasAnyArtboard ? tg.kind === 'artboard' : (tg.kind === 'group' && tg.topLevel !== false)) {
                    candidates.push(tg);
                }
            }
        }
        var first = candidates.length ? candidates[0] : null;
        var aggMap = {};
        var aggList = [];
        var ci, cj;
        for (ci = 0; ci < candidates.length; ci++) {
            var cand = candidates[ci];
            if ((!cand.children || !cand.children.length) && cand._ref) {
                cand.children = [];
                Studio._collectTargetChildren(cand._ref, 0, [], cand.children, false, 3);
            }
            var chList = cand.children || [];
            var seenInContainer = {};
            for (cj = 0; cj < chList.length; cj++) {
                var ch = chList[cj];
                var baseNm = Studio.stripCopySuffix(ch.name);
                var key = baseNm + '\u0000' + ch.kind + '\u0000' + ch.depth;
                var entry = aggMap[key];
                if (!entry) {
                    entry = {
                        id: ch.id,
                        name: ch.name,
                        baseName: baseNm,
                        kind: ch.kind,
                        depth: ch.depth,
                        indexPath: ch.indexPath,
                        flatIndex: ch.flatIndex,
                        reverseIndex: ch.reverseIndex,
                        reverseFlatIndex: chList.length - 1 - cj,
                        isBackground: ch.isBackground,
                        containerId: cand.id,
                        hitCount: 0,
                        totalTargets: candidates.length,
                        hasCopyVariant: baseNm !== ch.name,
                        fromFirst: ci === 0
                    };
                    aggMap[key] = entry;
                    aggList.push(entry);
                } else if (ch.name !== entry.name) {
                    entry.hasCopyVariant = true;
                }
                if (!seenInContainer[key]) {
                    seenInContainer[key] = true;
                    entry.hitCount++;
                }
                if (docInfo.selectedRefId !== null && String(ch.id) === String(docInfo.selectedRefId)) {
                    entry.id = ch.id;
                    entry.name = ch.name;
                }
            }
        }
        var firstPart = [];
        var extraPart = [];
        for (ci = 0; ci < aggList.length; ci++) {
            if (aggList[ci].fromFirst) firstPart.push(aggList[ci]);
            else extraPart.push(aggList[ci]);
        }
        extraPart.sort(function (a, b) { return b.hitCount - a.hitCount; });
        var refCandidates = firstPart.concat(extraPart);
        return {
            documentId: doc.id,
            targetCount: candidates.length,
            targetKind: first ? first.kind : '',
            firstTargetName: first ? first.name : '',
            hasExplicitSelected: scope === 'auto' && hasExplicitSelected,
            selectedRefId: docInfo.selectedRefId,
            refCandidates: refCandidates
        };
    });
};

Studio._makeIndependentSmartObject = function (doc, srcLayer) {
    if (!srcLayer) return null;
    if (typeof executeAction === 'function' && typeof stringIDToTypeID === 'function' && typeof ActionDescriptor === 'function') {
        Studio._selectLayerById(doc, srcLayer.id);
        executeAction(stringIDToTypeID('placedLayerMakeCopy'), new ActionDescriptor(), DialogModes.NO);
        return doc.activeLayer;
    }
    return typeof srcLayer.duplicate === 'function' ? srcLayer.duplicate() : null;
};

Studio._convertNestedSmartObjects = function (doc, groupLayer) {
    if (!groupLayer || !groupLayer.layers || typeof executeAction !== 'function' || typeof stringIDToTypeID !== 'function') return;
    var nested = [];
    function collect(container, depth) {
        if (!container || !container.layers || depth > 8) return;
        var ls = container.layers;
        var len = ls.length;
        for (var i = 0; i < len; i++) {
            var ch = ls[i];
            if (!ch) continue;
            if (ch.typename === 'LayerSet') collect(ch, depth + 1);
            else if (Studio._isSmartObjectLayer(ch)) nested.push(ch);
        }
    }
    collect(groupLayer, 0);
    for (var j = 0; j < nested.length; j++) {
        var so = nested[j];
        var locked = false;
        try { locked = !!so.allLocked; } catch (_) { locked = false; }
        if (locked) continue;
        var soName = String(so.name || '');
        var soGrouped = false;
        try { soGrouped = !!so.grouped; } catch (_) { soGrouped = false; }
        try {
            Studio._selectLayerById(doc, so.id);
            executeAction(stringIDToTypeID('placedLayerMakeCopy'), new ActionDescriptor(), DialogModes.NO);
            var newSo = doc.activeLayer;
            if (newSo && newSo !== so) {
                if (soGrouped && newSo.grouped !== undefined) {
                    try { newSo.grouped = true; } catch (_) {}
                }
                try { so.remove(); } catch (_) {}
                Studio._renameLayerItem({ id: newSo.id, ref: newSo, name: soName });
            }
        } catch (_) {}
    }
};

Studio._hasNestedLayerSet = function (container) {
    if (!container || !container.layers) return false;
    var ls = container.layers;
    var len = ls.length;
    for (var i = 0; i < len; i++) {
        if (ls[i] && ls[i].typename === 'LayerSet') return true;
    }
    return false;
};

Studio._applyPendingLayerCopies = function () {
    var ctx = Studio._pendingLayerCopies;
    if (!ctx || !ctx.items || !ctx.items.length) return;
    var doc = ctx.doc;
    var items = ctx.items;
    var refById = ctx.refById || {};
    var placeBefore = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEBEFORE) ? ElementPlacement.PLACEBEFORE : 'before';
    var placeAfter = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEAFTER) ? ElementPlacement.PLACEAFTER : 'after';
    var placeInside = (typeof ElementPlacement !== 'undefined' && ElementPlacement.PLACEATBEGINNING) ? ElementPlacement.PLACEATBEGINNING : 'beginning';

    function resolveLayer(idVal) {
        if (idVal === undefined || idVal === null) return null;
        return refById[String(idVal)] || Studio.findLayerById(doc, idVal);
    }

    var collapsedOuterIds = [];
    var collapsedInnerGroupIds = [];
    var innerSeen = {};
    var copiedGroupIds = [];
    var copiedGroupSeen = {};
    var srcNestedCheck = {};
    var i, j;
    for (i = 0; i < items.length; i++) {
        var tItem = items[i];
        if (tItem.skipped || !tItem.copies || !tItem.copies.length) continue;
        var tLayer = resolveLayer(tItem.targetId);
        if (tLayer && Studio._hasNestedLayerSet(tLayer)) {
            Studio._collectLayerSetIdsPostOrder(tLayer, collapsedInnerGroupIds, innerSeen, true, 0);
        }
        if (Studio._isLayerSectionExpanded(tItem.targetId) === false) {
            collapsedOuterIds.push(tItem.targetId);
        }
    }

    for (i = 0; i < items.length; i++) {
        var item = items[i];
        if (item.skipped || !item.copies || !item.copies.length) continue;
        var anchor = item.placement === 'inside'
            ? resolveLayer(item.targetId)
            : resolveLayer(item.anchorId);
        if (!anchor) continue;
        var placement = item.placement === 'before' ? placeBefore : (item.placement === 'after' ? placeAfter : placeInside);
        var prevDup = null;
        for (j = 0; j < item.copies.length; j++) {
            var cp = item.copies[j];
            var srcLayer = resolveLayer(cp.sourceId);
            if (!srcLayer) continue;
            var dup = cp.independentSO
                ? Studio._makeIndependentSmartObject(doc, srcLayer)
                : (typeof srcLayer.duplicate === 'function' ? srcLayer.duplicate() : null);
            if (!dup) continue;
            if (cp.independentNestedSO) {
                Studio._convertNestedSmartObjects(doc, dup);
            }
            if (cp.dx !== 0 || cp.dy !== 0) {
                Studio._translateLayerExactPx(dup, cp.dx, cp.dy);
            }
            if (typeof dup.move === 'function') {
                if (prevDup) dup.move(prevDup, placeAfter);
                else if (item.placement === 'inside') Studio._moveLayerIntoContainerTop(anchor, dup);
                else dup.move(anchor, placement);
            }
            if (cp.targetName) {
                Studio._renameLayerItem({ id: dup.id, ref: dup, name: cp.targetName });
            }
            if (dup.typename === 'LayerSet') {
                var sk = String(cp.sourceId);
                if (srcNestedCheck[sk] === undefined) {
                    srcNestedCheck[sk] = Studio._hasNestedLayerSet(srcLayer);
                }
                if (srcNestedCheck[sk]) {
                    Studio._collectLayerSetIdsPostOrder(dup, copiedGroupIds, copiedGroupSeen, false, 0);
                }
                if (dup.id !== undefined && dup.id !== null && !copiedGroupSeen[String(dup.id)]) {
                    copiedGroupSeen[String(dup.id)] = true;
                    copiedGroupIds.push(dup.id);
                }
            }
            prevDup = dup;
        }
    }

    // 先由内到外折叠：先折叠复制出来的图层组及其内嵌子组 + 原先收起的目标内部组，
    // 最后再折叠外层目标画板/分组（避免选内部组时把刚收起的外层画板重新弹开），且结束时一次性取消全选。
    if (copiedGroupIds.length > 0) {
        Studio._collapseLayerContainers(doc, copiedGroupIds, false, true);
    }
    if (collapsedInnerGroupIds.length > 0) {
        Studio._collapseLayerContainers(doc, collapsedInnerGroupIds, false, true);
    }
    if (collapsedOuterIds.length > 0) {
        Studio._collapseLayerContainers(doc, collapsedOuterIds, false, true);
    }
    Studio._deselectAllLayers(doc);
};

Studio.copyLayersToTargets = function (options) {
    return Studio.safe(function () {
        if (!app.documents.length) Studio.fail('NO_DOCUMENT', '请先打开 Photoshop 文档。');
        var doc = app.activeDocument;
        var opts = options || {};
        var sourceIds = opts.sourceIds || [];
        if (!sourceIds.length) Studio.fail('NO_SOURCE', '请先选中要复制的图层组或智能对象，并点击「拾取源」。');
        var prevRuler = null;
        var hasRuler = typeof Units !== 'undefined' && app.preferences && app.preferences.rulerUnits !== undefined;
        if (hasRuler) {
            try { prevRuler = app.preferences.rulerUnits; app.preferences.rulerUnits = Units.PIXELS; } catch (_) { hasRuler = false; }
        }
        try {
            var docInfo = Studio._gatherLayerCopyDocInfo(doc, sourceIds, true, {
                includeSources: true,
                includeBounds: opts.coordMode !== 'keep',
                includeLocks: true,
                lazyChildren: true
            });
            var scope = opts.scope === 'artboards' || opts.scope === 'groups' ? opts.scope : 'auto';
            var hasExplicitSel = false;
            var hasAnyAb = false;
            var ti;
            for (ti = 0; ti < docInfo.targets.length; ti++) {
                if (docInfo.targets[ti].kind === 'artboard') hasAnyAb = true;
                if (docInfo.targets[ti].selected) hasExplicitSel = true;
            }
            for (ti = 0; ti < docInfo.targets.length; ti++) {
                var tg = docInfo.targets[ti];
                var matchCand = scope === 'artboards'
                    ? (tg.kind === 'artboard')
                    : (scope === 'groups'
                        ? (tg.kind === 'group' && tg.topLevel !== false)
                        : (hasExplicitSel
                            ? tg.selected
                            : (hasAnyAb ? tg.kind === 'artboard' : (tg.kind === 'group' && tg.topLevel !== false))));
                if (matchCand && (!tg.children || !tg.children.length) && tg._ref) {
                    tg.children = [];
                    Studio._collectTargetChildren(tg._ref, 0, [], tg.children, true, 5, docInfo.refById);
                }
            }
            var plan = Studio._planLayerCopiesInJsx(docInfo, opts);
            if (!opts.dryRun && plan.copiedCount > 0) {
                Studio._pendingLayerCopies = { doc: doc, items: plan.items, refById: docInfo.refById || {} };
                var prevDialogs = null;
                var hasDialogs = typeof DialogModes !== 'undefined' && typeof app.displayDialogs !== 'undefined';
                if (hasDialogs) {
                    try { prevDialogs = app.displayDialogs; app.displayDialogs = DialogModes.NO; } catch (_) { hasDialogs = false; }
                }
                try {
                    if (typeof doc.suspendHistory === 'function') {
                        doc.suspendHistory('定点复制图层', 'Studio._applyPendingLayerCopies()');
                    } else {
                        Studio._applyPendingLayerCopies();
                    }
                } finally {
                    Studio._pendingLayerCopies = null;
                    if (hasDialogs) {
                        try { app.displayDialogs = prevDialogs; } catch (_) {}
                    }
                }
            }
            return {
                documentId: doc.id,
                items: plan.items,
                totalTargets: plan.totalTargets,
                appliedTargets: plan.appliedTargets,
                copiedCount: plan.copiedCount,
                skippedCount: plan.skippedCount,
                dryRun: !!opts.dryRun
            };
        } finally {
            if (hasRuler) {
                try { app.preferences.rulerUnits = prevRuler; } catch (_) {}
            }
        }
    });
};
