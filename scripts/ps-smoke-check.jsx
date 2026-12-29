// Photoshop 真机一键全链路冒烟验收脚本（适用 Photoshop CC 2018 ~ 2025+）
// 用法：在 Photoshop 中点击「文件 -> 脚本 -> 浏览...」，选中本文件即可全自动建临时文档跑完所有纯本地批处理测试并自动销毁临时文档。
#target photoshop

(function () {
    var selfFile = new File($.fileName);
    var repoRoot = selfFile.parent.parent;
    var bridgeFile = new File(repoRoot.fsName + '/hosts/cep/jsx/bridge.jsx');
    if (!bridgeFile.exists) {
        alert('未找到 hosts/cep/jsx/bridge.jsx：' + bridgeFile.fsName);
        return;
    }

    if (typeof JSON === 'undefined') {
        alert('当前环境缺少 JSON（请从 Photoshop CC 2018+ 运行本脚本，或先通过面板加载 bridge.jsx）。');
        return;
    }

    $.evalFile(bridgeFile);

    var report = [];
    var failCount = 0;
    var startMs = new Date().getTime();

    function check(name, cond, detail) {
        if (cond) {
            report.push('[PASS] ' + name + (detail ? ' (' + detail + ')' : ''));
        } else {
            failCount++;
            report.push('[FAIL] ' + name + (detail ? ' -> ' + detail : ''));
        }
    }

    function callBridge(fnName, argObj) {
        var raw = Studio[fnName](argObj);
        var parsed = JSON.parse(raw);
        if (!parsed || !parsed.ok) {
            throw new Error(fnName + ' 失败: ' + (parsed && parsed.message ? parsed.message : raw));
        }
        return parsed.value;
    }

    function selectByIds(doc, ids) {
        for (var i = 0; i < ids.length; i++) {
            var d = new ActionDescriptor();
            var r = new ActionReference();
            r.putIdentifier(charIDToTypeID('Lyr '), Number(ids[i]));
            d.putReference(charIDToTypeID('null'), r);
            if (i > 0) {
                d.putEnumerated(stringIDToTypeID('selectionModifier'), stringIDToTypeID('selectionModifierType'), stringIDToTypeID('addToSelection'));
            }
            d.putBoolean(charIDToTypeID('MkVs'), false);
            executeAction(charIDToTypeID('slct'), d, DialogModes.NO);
        }
    }

    function fillBox(doc, layer, l, t, r, b, rr, gg, bb) {
        doc.activeLayer = layer;
        doc.selection.select([[l, t], [r, t], [r, b], [l, b]]);
        var col = new SolidColor();
        col.rgb.red = rr;
        col.rgb.green = gg;
        col.rgb.blue = bb;
        doc.selection.fill(col);
        doc.selection.deselect();
    }

    function mkGroupWithChildren(doc, name, l, t, r, b, rr, gg, bb) {
        var grp = doc.layerSets.add();
        grp.name = name;
        var base = grp.artLayers.add();
        base.name = '底图';
        fillBox(doc, base, l, t, r, b, rr, gg, bb);
        var deco = grp.artLayers.add();
        deco.name = '溢出光效';
        fillBox(doc, deco, Math.max(0, l - 20), Math.max(0, t - 20), r + 30, b + 30, 220, 220, 220);
        return grp;
    }

    var testDoc = null;
    var prevRuler = app.preferences.rulerUnits;
    var prevDialogs = app.displayDialogs;
    app.preferences.rulerUnits = Units.PIXELS;
    app.displayDialogs = DialogModes.NO;

    try {
        testDoc = app.documents.add(UnitValue(2000, 'px'), UnitValue(1600, 'px'), 72, 'AI_Canvas_Smoke_Test', NewDocumentMode.RGB, DocumentFill.TRANSPARENT);

        // 倒序创建使图层面板从上到下顺序固定为：SKU_蓝 -> SKU_粉 -> SKU_画板外 -> SKU_锁定 -> SKU_空组 -> 角标源
        var badgeSrc = testDoc.layerSets.add();
        badgeSrc.name = '角标源';
        var badgeLayer = badgeSrc.artLayers.add();
        badgeLayer.name = '角标块';
        fillBox(testDoc, badgeLayer, 120, 120, 180, 160, 255, 80, 80);

        var gEmpty = testDoc.layerSets.add();
        gEmpty.name = 'SKU_空组';
        var gLock = mkGroupWithChildren(testDoc, 'SKU_锁定', 600, 700, 900, 1000, 180, 180, 180);
        gLock.allLocked = true;
        var gC = mkGroupWithChildren(testDoc, 'SKU_画板外', 100, 700, 500, 1100, 120, 200, 140);
        var gB = mkGroupWithChildren(testDoc, 'SKU_粉', 100, 100, 500, 500, 240, 130, 170);
        var gA = mkGroupWithChildren(testDoc, 'SKU_蓝', 100, 100, 500, 500, 80, 140, 240);

        // 1. 组序号：选中 gA + gB 批量加序号，再 undo 还原
        selectByIds(testDoc, [gA.id, gB.id]);
        var rn = callBridge('renameLayerGroups', { scope: 'active', action: 'prefix', format: 'underscore', start: 1, digits: 2 });
        check('组序号批量加前缀', rn.applied === 2 && gA.name.indexOf('0') === 0 && gB.name.indexOf('0') === 0, gA.name + ' / ' + gB.name);
        executeAction(charIDToTypeID('undo'), new ActionDescriptor(), DialogModes.NO);
        check('组序号支持单步撤销', gA.name === 'SKU_蓝' && gB.name === 'SKU_粉', gA.name + ' / ' + gB.name);

        // 2. 分组转画板（含锁定+空组过滤、占位法移入顺序、连续栈序与全部折叠）
        selectByIds(testDoc, [gA.id, gB.id, gLock.id, gEmpty.id]);
        var cv1 = callBridge('batchArtboards', { action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'row', gapX: 100, bg: 'white' });
        check('转画板数量与跳过计数', cv1.applied === 2 && cv1.skippedLocked === 1 && cv1.skippedEmpty === 1, 'applied=' + cv1.applied);

        var abA = Studio.findLayerById(testDoc, cv1.items[0].id) || testDoc.layerSets.getByName('SKU_蓝');
        var abB = Studio.findLayerById(testDoc, cv1.items[1].id) || testDoc.layerSets.getByName('SKU_粉');
        var rA = Studio._artboardRectOf(abA);
        var rB = Studio._artboardRectOf(abB);
        var bBaseB = abB && abB.layers && abB.layers.length >= 2 ? Studio._boundsRectOf(abB.layers[1]) : null;
        check('画板框尺寸与 100px 横向间距',
            rA && rB && (rA.right - rA.left) === 400 && (rB.left - rA.right) === 100,
            rA && rB ? ('A=' + rA.left + '..' + rA.right + ', B=' + rB.left + '..' + rB.right) : 'rect null');
        check('子层精准落入新画板无双重偏移',
            rB && bBaseB && Math.abs(bBaseB.left - rB.left) <= 1 && Math.abs(bBaseB.top - rB.top) <= 1,
            rB && bBaseB ? ('abB.left=' + rB.left + ', child.left=' + bBaseB.left) : 'missing bounds');
        check('子层移入无丢失且保顺序（CC 2018 占位法）',
            abB && abB.layers && abB.layers.length === 2 && abB.layers[0].name === '溢出光效' && abB.layers[1].name === '底图',
            abB && abB.layers ? ('len=' + abB.layers.length) : 'missing');
        check('新建画板不散落、按顺序紧邻排布',
            testDoc.layerSets[0].name === 'SKU_蓝' && testDoc.layerSets[1].name === 'SKU_粉',
            testDoc.layerSets[0].name + ' -> ' + testDoc.layerSets[1].name);
        check('转画板后全部保持折叠收起',
            Studio._isLayerSectionExpanded(abA.id) !== true && Studio._isLayerSectionExpanded(abB.id) !== true);

        // 3. 已有画板文档下选画板外分组转画板（坑 #37）
        selectByIds(testDoc, [gC.id]);
        var cv2 = callBridge('batchArtboards', { action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'keep', bg: 'white' });
        check('画板文档中转换画板外分组不误判空组', cv2.applied === 1 && cv2.skippedEmpty === 0, 'applied=' + cv2.applied);

        // 4. 画板排列（纵向单列 + 同步更新 artboardRect）
        var abC = testDoc.layerSets.getByName('SKU_画板外');
        selectByIds(testDoc, [abA.id, abB.id, abC.id]);
        var arr = callBridge('batchArtboards', { action: 'arrange', scope: 'selected', layout: 'col', gapY: 100, align: 'top' });
        var rB2 = Studio._artboardRectOf(abB);
        check('画板纵向重排后 artboardRect 同步更新', arr.applied >= 1 && rB2 && rB2.top === rA.bottom + 100, rB2 ? ('top=' + rB2.top) : 'null');

        // 5. 定点复制（拾取源 -> 选子层扫目标 -> 容器顶部插入）
        selectByIds(testDoc, [badgeSrc.id]);
        var pk = callBridge('pickLayerCopySources', undefined);
        check('定点复制拾取源成功', pk.sources && pk.sources.length === 1 && pk.sources[0].id === badgeSrc.id);
        var abAChildId = abA.layers[0].id;
        selectByIds(testDoc, [abAChildId]);
        var sc = callBridge('scanLayerCopyTargets', { sourceIds: [badgeSrc.id], scope: 'auto' });
        check('定点复制选中子层回溯所属画板', sc.targetCount === 1 && sc.firstTargetName === 'SKU_蓝', 'targets=' + sc.targetCount);
        var cp = callBridge('copyLayersToTargets', { sourceIds: [badgeSrc.id], scope: 'auto', place: 'top', coordMode: 'artboard', stripCopy: true });
        check('定点复制容器顶层插入且去拷贝后缀',
            cp.appliedTargets === 1 && abA.layers[0].name === '角标源' && Studio._isLayerSectionExpanded(abA.id) !== true,
            abA.layers[0].name);

        // 6. 画板转回分组
        selectByIds(testDoc, [abA.id, abB.id]);
        var ug = callBridge('batchArtboards', { action: 'cleanup', cleanOp: 'ungroup', scope: 'selected' });
        var grpA = testDoc.layerSets.getByName('SKU_蓝');
        check('画板转回分组保留子层且收起', ug.applied === 2 && !Studio._isArtboardLayer(grpA) && Studio._isLayerSectionExpanded(grpA.id) !== true);
    } catch (err) {
        failCount++;
        report.push('[ERROR] 执行异常：' + err.message);
    } finally {
        try { if (testDoc) testDoc.close(SaveOptions.DONOTSAVECHANGES); } catch (_) {}
        try { app.preferences.rulerUnits = prevRuler; } catch (_) {}
        try { app.displayDialogs = prevDialogs; } catch (_) {}
    }

    var costSec = ((new Date().getTime() - startMs) / 1000).toFixed(1);
    var header = (failCount === 0 ? 'PASS · 全部真机冒烟检查通过' : ('FAIL · ' + failCount + ' 项未通过'))
        + '（PS ' + app.version + ' · 耗时 ' + costSec + 's）';
    alert(header + '\n\n' + report.join('\n'));
}());
