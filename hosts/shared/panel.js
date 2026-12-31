(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.StudioPanel = api;
}(this, function () {
  'use strict';

  // 这是 CEP 与 UXP 共用的面板控制器：两端各存一份副本（CEP 用 <script> 加载、
  // UXP 用 require，打包结构不同），内容必须完全一致，由 panel-parity.test.js 保证。
  //
  // 存在的理由：这两份以前是各自演化的，结果 UXP 那份丢了「向服务端要推导比例」
  // 「用推导值覆盖手填值」「扩图失败给坐标指引」「临时文件回收」这些行为。
  // 表现是同一个操作在两端结果不同，而且 UXP 那边错得静默——用户按默认倍率
  // 点了扩图，服务端照做，生成一张方向错的图，过程中一句提示都没有。
  // 只要还有两份实现，这种分叉就会重新长出来，所以合并成一份。
  //
  // 对 host 的约定（两端适配器各自实现）：
  //   capture(operation, settings) -> { image, mask, context, maskPath?, workMaskPath? }
  //   apply(preview, capture) -> { documentId, layerId?, merged?, trimmed?, ... }
  //   openSeparate(preview) -> { documentId }
  //   dispose?(capture)
  //   inspect?() -> context
  // preview 是 service.result() 的返回值，控制器不解释它的结构，只负责回传给 host。

  function issue(code, message) { var error = new Error(message); error.code = code; return error; }

  // 没合并成功时，bridge 会把「卡在哪一步」以 `align want=… got=…` 这种形式带回来。
  // 那是给排查用的，不能原样丢给用户。这里翻译成人话；对不上就原样显示，
  // 至少不会把原因吞掉。
  var TRIM_REASONS = [
    [/^merge-lost/, '合并后原图层没有变化，像素没能并进去'],
    [/^align/, '结果没能摆到正确的位置'],
    [/^full-result/, '模型重画了整张画面，不只是边缘'],
    [/^merge-failed/, '原图层不是普通像素层，无法合并'],
    [/^no-inner/, '看不出原图在画布上的范围'],
    [/^full-canvas/, '画布上没有可以扩展的区域'],
    [/^place/, '无法把结果放进当前文档']
  ];

  function explainTrimReason(reason) {
    var text = String(reason || '');
    for (var i = 0; i < TRIM_REASONS.length; i++) {
      if (TRIM_REASONS[i][0].test(text)) return TRIM_REASONS[i][1];
    }
    return text;
  }

  // 服务端现在会带 errorMessage 回来，正常情况下直接用它（里面有尺寸、超时秒数这类
  // 只有服务端知道的信息）。这张表只是兜底：老版本服务、或错误在传输中被截断时，
  // 至少别退化成一句「生成任务未完成」。
  var FAILURE_HINTS = {
    PROVIDER_TIMEOUT: '生成超时：接口很久没有返回。画布越大越慢，可以调小扩图比例，或在设置里换更快的渠道。',
    PROVIDER_NETWORK: '连不上图像接口，请检查设置里的服务地址和本机网络。',
    PROVIDER_REQUEST_FAILED: '图像接口拒绝了这次请求，原因见服务窗口日志。',
    PROVIDER_UPSTREAM: '图像服务上游暂时不可用（中转站侧的临时故障，不是你的配置问题）。插件会自动重试几轮；仍然失败就等半分钟再点一次，或换一个模型。',
    PROVIDER_RESPONSE: '图像接口返回的内容无法识别，可能不是 OpenAI 兼容格式。',
    SIZE_REJECTED: '接口不接受这个输出尺寸，请换一个模型或调整画布大小。',
    NO_EXPAND_AREA: '画布上看不出「原图 + 透明扩展区」，请先把画布拉大再试。',
    // 渠道把留白底稿原样交回来（请求成功、图也回来了，但扩展区一个像素都没重绘）。
    // 这种情况下给用户看「生成成功」才是最大的误导，必须直说。
    // 注意：这只覆盖「什么都没画」。「画了但接不上」不再走报错——服务端会照常出图，
    // 把毛病写在 notice 里带回来（见下面的提示语），让用户自己看图判断。
    EXPAND_FLAT: '这次扩展区是空的：三种请求方式都试过，模型始终没有把延伸区画成内容。可以在「画面描述」里写一句希望延伸出来的东西（例如「右边接着白墙和木地板」）再试，或把扩图比例调小。',
    TASK_TIMEOUT: '等待超时，任务已停止。',
    CHANNEL_NOT_CONFIGURED: '还没配置图像渠道，请打开设置页填写后再试。',
    MISSING_API_KEY: '还没填 API Key，请打开设置页填写。',
    EMPTY_RESULT: '接口没有返回图像。'
  };

  function failureMessage(job) {
    if (job.errorMessage) return job.errorMessage;
    if (job.errorCode && FAILURE_HINTS[job.errorCode]) return FAILURE_HINTS[job.errorCode];
    return '生成任务未完成。' + (job.errorCode ? '（' + job.errorCode + '）' : '');
  }

  function stripCopySuffix(name) {
    var s = String(name || '');
    var cur = s;
    while (true) {
      var next = cur.replace(/\s+(?:拷贝|copy)(?:\s+\d+)?$/i, '');
      if (next === cur) break;
      cur = next;
    }
    var trimmed = cur.replace(/\s+$/, '');
    return trimmed ? trimmed : s;
  }

  function stripGroupPrefix(name) {
    var s = String(name || '');
    var cur = s;
    while (true) {
      var next = cur.replace(/^\s*\[\d{1,4}\]\s*(?:[_\-.:：]\s*)?/, '');
      if (next === cur) next = cur.replace(/^\s*\d{1,4}\s*[_\-.:：]\s*/, '');
      next = next.replace(/^\s+/, '');
      if (!next || next === cur) break;
      cur = next;
    }
    return cur ? cur : s;
  }

  function padGroupNum(num, width) {
    var s = String(num);
    while (s.length < width) s = '0' + s;
    return s;
  }

  function formatGroupPrefix(num, width, format) {
    var token = padGroupNum(num, width);
    if (format === 'dash') return token + '-';
    if (format === 'dot') return token + '. ';
    if (format === 'bracket') return '[' + token + '] ';
    return token + '_';
  }

  function formatCustomGroupName(baseName, num, width, format, seqPosition) {
    if (seqPosition === 'none') return baseName;
    if (seqPosition === 'before') return formatGroupPrefix(num, width, format) + baseName;
    var token = padGroupNum(num, width);
    if (format === 'dash') return baseName + '-' + token;
    if (format === 'dot') return baseName + '.' + token;
    if (format === 'bracket') return baseName + ' [' + token + ']';
    return baseName + '_' + token;
  }

  function replaceAllText(text, findText, replaceText) {
    var src = String(text || '');
    if (!findText) return src;
    return src.split(findText).join(String(replaceText === undefined ? '' : replaceText));
  }

  function planGroupRenames(tree, options) {
    var opts = options || {};
    var recursive = opts.scope === 'nested' || opts.scope === 'all_layers';
    var reverse = opts.direction === 'bottom_up';
    var format = opts.format || 'underscore';
    var action = opts.action || (format === 'none' ? 'clean' : 'prefix');
    var renameKind = opts.renameKind === 'replace' ? 'replace' : 'custom';
    var customName = String(opts.customName === undefined ? '' : opts.customName).trim();
    var seqPosition = ['before', 'none'].indexOf(opts.seqPosition) >= 0 ? opts.seqPosition : 'after';
    var findText = String(opts.findText === undefined ? '' : opts.findText);
    var replaceText = String(opts.replaceText === undefined ? '' : opts.replaceText);
    var stripExisting = opts.stripExisting !== false;
    var stripCopy = opts.stripCopy !== false;
    var startRaw = Number(opts.startIndex);
    var startIndex = Number.isFinite ? (Number.isFinite(startRaw) ? Math.max(0, Math.min(9999, Math.floor(startRaw))) : 1) : (isNaN(startRaw) ? 1 : Math.max(0, Math.min(9999, Math.floor(startRaw))));
    var digitsOpt = String(opts.digits || 'auto');
    var items = [];
    var renamed = 0;
    var skippedLocked = 0;
    var unchanged = 0;

    function walk(nodes, depth, parentLocked) {
      if (!nodes || !nodes.length) return;
      var ordered = [];
      var i;
      if (reverse) {
        for (i = nodes.length - 1; i >= 0; i--) ordered.push(nodes[i]);
      } else {
        for (i = 0; i < nodes.length; i++) ordered.push(nodes[i]);
      }
      var activeCount = 0;
      for (i = 0; i < ordered.length; i++) {
        if (!parentLocked && !ordered[i].locked) activeCount++;
      }
      var maxNum = startIndex + Math.max(0, activeCount - 1);
      var width = digitsOpt === '1' ? 1
        : digitsOpt === '2' ? 2
          : digitsOpt === '3' ? 3
            : Math.max(2, String(maxNum).length);
      var seq = startIndex;
      for (i = 0; i < ordered.length; i++) {
        var node = ordered[i];
        var oldName = String(node.name || '');
        var isLocked = !!(parentLocked || node.locked);
        if (isLocked) {
          skippedLocked++;
          items.push({ id: node.id, oldName: oldName, newName: oldName, depth: depth, changed: false, skipped: true, reason: 'locked' });
        } else {
          var newName = oldName;
          if (action === 'rename') {
            if (renameKind === 'replace') {
              var replaced = findText ? replaceAllText(oldName, findText, replaceText) : oldName;
              newName = replaced ? replaced : oldName;
            } else if (customName) {
              newName = formatCustomGroupName(customName, seq, width, format, seqPosition);
              if (seqPosition !== 'none') seq++;
            }
          } else {
            var base = oldName;
            if (stripCopy) base = stripCopySuffix(base);
            if (stripExisting) base = stripGroupPrefix(base);
            newName = (action === 'clean' || format === 'none') ? base : (formatGroupPrefix(seq, width, format) + base);
            if (action !== 'clean' && format !== 'none') seq++;
          }
          var changed = newName !== oldName;
          if (changed) renamed++;
          else unchanged++;
          items.push({ id: node.id, oldName: oldName, newName: newName, depth: depth, changed: changed, skipped: false, reason: '' });
        }
        if (recursive && node.children && node.children.length) {
          walk(node.children, depth + 1, isLocked);
        }
      }
    }

    walk(Array.isArray(tree) ? tree : [], 0, false);
    return {
      items: items,
      total: items.length,
      renamed: renamed,
      skippedLocked: skippedLocked,
      unchanged: unchanged
    };
  }

  function planWrapLayerGroups(nodes, options) {
    var opts = options || {};
    var wrapGroup = opts.wrapGroup === 'wrap' ? 'wrap' : 'skip';
    var stripCopy = !!opts.stripCopy;
    var list = Array.isArray(nodes) ? nodes : [];
    var items = [];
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

      var base = stripCopy ? stripCopySuffix(oldName) : oldName;
      var groupName = base.replace(/^\s+|\s+$/g, '') ? base : (oldName || '图层组');
      wrapped++;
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
      total: items.length,
      wrapped: wrapped,
      renamed: wrapped,
      skippedLocked: skippedLocked,
      skippedGroup: skippedGroup,
      skippedOther: skippedOther,
      unchanged: 0
    };
  }

  function planSmartObjects(nodes, options) {
    var opts = options || {};
    var existingSmart = opts.existingSmart === 'wrap' ? 'wrap' : 'skip';
    var stripCopy = !!opts.stripCopy;
    var list = Array.isArray(nodes) ? nodes : [];
    var items = [];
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

      var base = stripCopy ? stripCopySuffix(oldName) : oldName;
      var targetName = base.replace(/^\s+|\s+$/g, '') ? base : (oldName || '智能对象');
      converted++;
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
      total: items.length,
      converted: converted,
      renamed: converted,
      skippedLocked: skippedLocked,
      skippedSmart: skippedSmart,
      skippedOther: skippedOther,
      unchanged: 0
    };
  }

  function normalizeRect(r) {
    if (!r) return null;
    var left = Number(r.left);
    var top = Number(r.top);
    var right = Number(r.right);
    var bottom = Number(r.bottom);
    if (!isFinite(left) || !isFinite(top) || !isFinite(right) || !isFinite(bottom)) return null;
    if (right <= left || bottom <= top) return null;
    return {
      left: Math.round(left),
      top: Math.round(top),
      right: Math.round(right),
      bottom: Math.round(bottom)
    };
  }

  function rectEqual(a, b) {
    if (!a || !b) return false;
    return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
  }

  function formatArtboardName(baseName, index, total, naming) {
    var name = String(baseName || '画板');
    var width = Math.max(2, String(Math.max(1, total)).length);
    var token = padGroupNum(index + 1, width);
    if (naming === 'prefix') return token + '_' + name;
    if (naming === 'suffix') return name + '_' + token;
    return name;
  }

  function computeOverflowFit(fullRect, baseRect, targetW, targetH, overflowMode) {
    var full = fullRect || baseRect;
    var anchor = baseRect || full;
    var fw = full.right - full.left;
    var fh = full.bottom - full.top;
    var aw = anchor.right - anchor.left;
    var ah = anchor.bottom - anchor.top;
    if (overflowMode === 'fit_shrink') {
      var scale = (fw > targetW || fh > targetH) ? Math.min(targetW / fw, targetH / fh) : 1;
      return { scale: scale, align: 'center', anchorRect: full };
    }
    if (overflowMode === 'crop_top_left') {
      return { scale: 1, align: 'top_left', anchorRect: anchor };
    }
    return { scale: 1, align: 'center', anchorRect: (aw > 0 && ah > 0) ? anchor : full };
  }

  function applyArtboardPositions(drafts, layout, cols, gapX, gapY, align, originMode, originX, originY) {
    if (!drafts.length || layout === 'keep') return;
    var startX;
    var startY;
    if (layout === 'custom') {
      if (originMode === 'zero') {
        startX = 0;
        startY = 0;
      } else if (originMode === 'manual') {
        startX = isFinite(originX) ? Math.round(originX) : 0;
        startY = isFinite(originY) ? Math.round(originY) : 0;
      } else {
        startX = drafts[0].baseX;
        startY = drafts[0].baseY;
      }
    } else {
      startX = drafts[0].baseX;
      startY = drafts[0].baseY;
      for (var s = 1; s < drafts.length; s++) {
        if (drafts[s].baseX < startX) startX = drafts[s].baseX;
        if (drafts[s].baseY < startY) startY = drafts[s].baseY;
      }
    }

    if (layout === 'row') {
      var maxH = 0;
      for (var ri = 0; ri < drafts.length; ri++) {
        if (drafts[ri].height > maxH) maxH = drafts[ri].height;
      }
      var curX = startX;
      for (var rj = 0; rj < drafts.length; rj++) {
        var rowItem = drafts[rj];
        var ry = align === 'center'
          ? Math.round(startY + (maxH - rowItem.height) / 2)
          : align === 'bottom'
            ? startY + (maxH - rowItem.height)
            : startY;
        rowItem.targetX = curX;
        rowItem.targetY = ry;
        curX += rowItem.width + gapX;
      }
      return;
    }

    if (layout === 'col') {
      var maxW = 0;
      for (var ci = 0; ci < drafts.length; ci++) {
        if (drafts[ci].width > maxW) maxW = drafts[ci].width;
      }
      var curY = startY;
      for (var cj = 0; cj < drafts.length; cj++) {
        var colItem = drafts[cj];
        var cx = align === 'center'
          ? Math.round(startX + (maxW - colItem.width) / 2)
          : align === 'bottom'
            ? startX + (maxW - colItem.width)
            : startX;
        colItem.targetX = cx;
        colItem.targetY = curY;
        curY += colItem.height + gapY;
      }
      return;
    }

    // grid or custom
    var effectiveCols = Math.max(1, cols);
    var rowY = startY;
    for (var start = 0; start < drafts.length; start += effectiveCols) {
      var end = Math.min(drafts.length, start + effectiveCols);
      var rowMaxH = 0;
      var k;
      for (k = start; k < end; k++) {
        if (drafts[k].height > rowMaxH) rowMaxH = drafts[k].height;
      }
      var rx = startX;
      for (k = start; k < end; k++) {
        var item = drafts[k];
        item.targetX = rx;
        item.targetY = align === 'center'
          ? Math.round(rowY + (rowMaxH - item.height) / 2)
          : align === 'bottom'
            ? rowY + (rowMaxH - item.height)
            : rowY;
        rx += item.width + gapX;
      }
      rowY += rowMaxH + gapY;
    }
  }

  function finalizeArtboardDraft(draft) {
    var tx = draft.targetX;
    var ty = draft.targetY;
    var tw = draft.width;
    var th = draft.height;
    var targetRect = { left: tx, top: ty, right: tx + tw, bottom: ty + th };
    var anchor = draft.anchorRect || draft.baseRect || draft.srcRect;
    var scale = draft.scale || 1;
    var dx = 0;
    var dy = 0;
    if (draft.op === 'convert' || draft.op === 'fit' || draft.op === 'inherit') {
      if (draft.contentAlign === 'top_left') {
        dx = Math.round(tx - anchor.left);
        dy = Math.round(ty - anchor.top);
      } else if (draft.contentAlign === 'center') {
        var acx = (anchor.left + anchor.right) / 2;
        var acy = (anchor.top + anchor.bottom) / 2;
        dx = Math.round((tx + tw / 2) - acx);
        dy = Math.round((ty + th / 2) - acy);
      } else {
        dx = Math.round(tx - anchor.left);
        dy = Math.round(ty - anchor.top);
      }
    } else if (draft.op === 'arrange') {
      dx = Math.round(tx - draft.srcRect.left);
      dy = Math.round(ty - draft.srcRect.top);
    }
    var changed = draft.op === 'convert'
      || draft.op === 'ungroup'
      || !rectEqual(draft.srcRect, targetRect)
      || dx !== 0
      || dy !== 0
      || scale < 0.9999;
    return {
      id: draft.id,
      oldName: draft.oldName,
      newName: draft.newName,
      changed: changed,
      skipped: false,
      reason: '',
      srcRect: draft.srcRect,
      baseRect: draft.baseRect,
      targetRect: targetRect,
      width: tw,
      height: th,
      scale: scale,
      contentOffset: { dx: dx, dy: dy },
      bg: draft.bg,
      op: draft.op
    };
  }

  function planArtboards(docInfo, options) {
    var doc = docInfo || {};
    var opts = options || {};
    var action = ['convert', 'arrange', 'cleanup'].indexOf(opts.action) >= 0 ? opts.action : 'convert';
    var scope = opts.scope || 'selected';
    var naming = ['prefix', 'suffix'].indexOf(opts.naming) >= 0 ? opts.naming : 'keep';
    var sortBy = ['bottom_up', 'by_name'].indexOf(opts.sortBy) >= 0 ? opts.sortBy : 'top_down';
    var sizeMode = opts.sizeMode === 'inherit' ? 'inherit' : 'base_layer';
    var overflowMode = ['fit_shrink', 'crop_top_left'].indexOf(opts.overflowMode) >= 0 ? opts.overflowMode : 'crop_center';
    var layout = ['grid', 'row', 'col', 'custom', 'keep'].indexOf(opts.layout) >= 0 ? opts.layout : 'grid';
    var colsRaw = Number(opts.cols);
    var cols = isFinite(colsRaw) ? Math.max(1, Math.min(12, Math.floor(colsRaw))) : 3;
    var gapXRaw = Number(opts.gapX);
    var gapX = isFinite(gapXRaw) ? Math.max(0, Math.min(10000, Math.round(gapXRaw))) : 100;
    var gapYRaw = Number(opts.gapY);
    var gapY = isFinite(gapYRaw) ? Math.max(0, Math.min(10000, Math.round(gapYRaw))) : 100;
    var align = ['center', 'bottom'].indexOf(opts.align) >= 0 ? opts.align : 'top';
    var originMode = ['zero', 'manual'].indexOf(opts.originMode) >= 0 ? opts.originMode : 'first';
    var originX = Number(opts.originX);
    var originY = Number(opts.originY);
    var bg = ['transparent', 'black'].indexOf(opts.bg) >= 0 ? opts.bg : 'white';
    var cleanOp = ['fit', 'inherit', 'ungroup'].indexOf(opts.cleanOp) >= 0 ? opts.cleanOp : 'fit';

    var firstAbRect = doc.firstArtboard ? normalizeRect(doc.firstArtboard.bounds) : null;
    var inheritW = firstAbRect ? (firstAbRect.right - firstAbRect.left) : Math.max(1, Math.round(Number(doc.width) || 800));
    var inheritH = firstAbRect ? (firstAbRect.bottom - firstAbRect.top) : Math.max(1, Math.round(Number(doc.height) || 800));

    var rawList = Array.isArray(doc.items) ? doc.items : [];
    var wantedKind = action === 'convert' ? 'group' : 'artboard';
    var selectAll = action === 'cleanup' ? (scope === 'all') : (scope === 'all_top' || scope === 'all');

    var filtered = [];
    var i;
    for (i = 0; i < rawList.length; i++) {
      var candidate = rawList[i];
      if (!candidate || candidate.kind !== wantedKind) continue;
      if (!selectAll && !candidate.selected) continue;
      filtered.push(candidate);
    }

    if (action === 'arrange') {
      if (sortBy === 'bottom_up') filtered.reverse();
      else if (sortBy === 'by_name') {
        filtered.sort(function (a, b) {
          return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
        });
      }
    }

    var skippedItems = [];
    var usable = [];
    var skippedLocked = 0;
    var skippedEmpty = 0;

    for (i = 0; i < filtered.length; i++) {
      var it = filtered[i];
      var srcRect = normalizeRect(it.bounds);
      var baseRect = normalizeRect(it.baseBounds) || srcRect;
      if (it.locked) {
        skippedLocked++;
        skippedItems.push({
          id: it.id,
          oldName: String(it.name || ''),
          newName: String(it.name || ''),
          changed: false,
          skipped: true,
          reason: 'locked',
          srcRect: srcRect,
          baseRect: baseRect,
          targetRect: srcRect,
          width: srcRect ? (srcRect.right - srcRect.left) : 0,
          height: srcRect ? (srcRect.bottom - srcRect.top) : 0,
          scale: 1,
          contentOffset: { dx: 0, dy: 0 },
          bg: bg,
          op: action === 'cleanup' ? cleanOp : action
        });
        continue;
      }
      if (!srcRect && !(action === 'cleanup' && cleanOp === 'ungroup')) {
        skippedEmpty++;
        skippedItems.push({
          id: it.id,
          oldName: String(it.name || ''),
          newName: String(it.name || ''),
          changed: false,
          skipped: true,
          reason: 'empty',
          srcRect: null,
          baseRect: null,
          targetRect: null,
          width: 0,
          height: 0,
          scale: 1,
          contentOffset: { dx: 0, dy: 0 },
          bg: bg,
          op: action === 'cleanup' ? cleanOp : action
        });
        continue;
      }
      usable.push({ item: it, srcRect: srcRect, baseRect: baseRect });
    }

    var drafts = [];
    for (i = 0; i < usable.length; i++) {
      var entry = usable[i];
      var u = entry.item;
      var sRect = entry.srcRect;
      var bRect = entry.baseRect || sRect;
      if (action === 'convert') {
        var tw = sizeMode === 'inherit' ? inheritW : (bRect.right - bRect.left);
        var th = sizeMode === 'inherit' ? inheritH : (bRect.bottom - bRect.top);
        var fit = sizeMode === 'inherit'
          ? computeOverflowFit(sRect, bRect, tw, th, overflowMode)
          : { scale: 1, align: 'base_pin', anchorRect: bRect };
        var kx = sizeMode === 'inherit' ? Math.round(bRect.left + ((bRect.right - bRect.left) - tw) / 2) : bRect.left;
        var ky = sizeMode === 'inherit' ? Math.round(bRect.top + ((bRect.bottom - bRect.top) - th) / 2) : bRect.top;
        drafts.push({
          id: u.id,
          oldName: String(u.name || ''),
          newName: formatArtboardName(u.name, i, usable.length, naming),
          srcRect: sRect,
          baseRect: bRect,
          anchorRect: fit.anchorRect,
          baseX: kx,
          baseY: ky,
          targetX: kx,
          targetY: ky,
          width: tw,
          height: th,
          scale: fit.scale,
          contentAlign: fit.align,
          bg: bg,
          op: 'convert'
        });
      } else if (action === 'arrange') {
        var aw = sRect.right - sRect.left;
        var ah = sRect.bottom - sRect.top;
        drafts.push({
          id: u.id,
          oldName: String(u.name || ''),
          newName: String(u.name || ''),
          srcRect: sRect,
          baseRect: bRect,
          anchorRect: sRect,
          baseX: sRect.left,
          baseY: sRect.top,
          targetX: sRect.left,
          targetY: sRect.top,
          width: aw,
          height: ah,
          scale: 1,
          contentAlign: 'base_pin',
          bg: u.bg || bg,
          op: 'arrange'
        });
      } else {
        // cleanup
        if (cleanOp === 'ungroup') {
          var uw = sRect ? (sRect.right - sRect.left) : 0;
          var uh = sRect ? (sRect.bottom - sRect.top) : 0;
          var ux = sRect ? sRect.left : 0;
          var uy = sRect ? sRect.top : 0;
          drafts.push({
            id: u.id,
            oldName: String(u.name || ''),
            newName: String(u.name || ''),
            srcRect: sRect,
            baseRect: bRect,
            anchorRect: sRect,
            baseX: ux,
            baseY: uy,
            targetX: ux,
            targetY: uy,
            width: uw,
            height: uh,
            scale: 1,
            contentAlign: 'base_pin',
            bg: u.bg || bg,
            op: 'ungroup'
          });
        } else if (cleanOp === 'inherit') {
          var cFit = computeOverflowFit(sRect, bRect, inheritW, inheritH, overflowMode);
          var cx = Math.round((sRect.left + sRect.right - inheritW) / 2);
          var cy = Math.round((sRect.top + sRect.bottom - inheritH) / 2);
          drafts.push({
            id: u.id,
            oldName: String(u.name || ''),
            newName: String(u.name || ''),
            srcRect: sRect,
            baseRect: bRect,
            anchorRect: cFit.anchorRect,
            baseX: cx,
            baseY: cy,
            targetX: cx,
            targetY: cy,
            width: inheritW,
            height: inheritH,
            scale: cFit.scale,
            contentAlign: cFit.align,
            bg: u.bg || bg,
            op: 'inherit'
          });
        } else {
          // fit
          var fw = bRect.right - bRect.left;
          var fh = bRect.bottom - bRect.top;
          drafts.push({
            id: u.id,
            oldName: String(u.name || ''),
            newName: String(u.name || ''),
            srcRect: sRect,
            baseRect: bRect,
            anchorRect: bRect,
            baseX: bRect.left,
            baseY: bRect.top,
            targetX: bRect.left,
            targetY: bRect.top,
            width: fw,
            height: fh,
            scale: 1,
            contentAlign: 'base_pin',
            bg: u.bg || bg,
            op: 'fit'
          });
        }
      }
    }

    if (action === 'convert' && layout !== 'keep') {
      applyArtboardPositions(drafts, layout, cols, gapX, gapY, align, originMode, originX, originY);
    } else if (action === 'arrange') {
      var arrangeLayout = layout === 'keep' ? 'grid' : layout;
      applyArtboardPositions(drafts, arrangeLayout, cols, gapX, gapY, align, originMode, originX, originY);
    }

    var finalItems = [];
    var applied = 0;
    for (i = 0; i < drafts.length; i++) {
      var finalized = finalizeArtboardDraft(drafts[i]);
      if (finalized.changed) applied++;
      finalItems.push(finalized);
    }
    for (i = 0; i < skippedItems.length; i++) finalItems.push(skippedItems[i]);

    return {
      items: finalItems,
      total: finalItems.length,
      applied: applied,
      skippedLocked: skippedLocked,
      skippedEmpty: skippedEmpty,
      inheritSize: { width: inheritW, height: inheritH }
    };
  }

  function createController(options) {
    var host = options.host, service = options.service;
    var wait = options.wait || function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
    var confirmCost = options.confirmCost || function () { return true; };
    var notify = options.notify || function () {};
    var state = { mode: 'edit', status: 'idle', message: '', previews: [], origin: null, textLayers: null, groupRenameItems: [], groupRenameDryRun: false, artboardItems: [], artboardDryRun: false, layerCopyItems: [], layerCopyDryRun: false, jobId: null, capture: null, errorCode: '', historyCount: 0, historyIndex: -1 };
    var historyList = [];
    var historyIndex = -1;
    function change(patch) {
      Object.keys(patch).forEach(function (key) { state[key] = patch[key]; });
      notify(Object.assign({}, state));
    }
    function ensurePrompt(value) {
      if (!value || !value.trim()) {
        throw issue('PROMPT_REQUIRED', '请先输入画面描述。');
      }
    }
    function poll(jobId) {
      if (state.status === 'cancelled') return Promise.resolve();
      return service.get(jobId).then(function (job) {
        if (state.status === 'cancelled') return;
        if (job.status === 'succeeded') {
          var tasks = [];
          for (var i = 0; i < job.resultCount; i++) tasks.push(service.result(jobId, i));
          // 原图和结果一起取：面板要用它做滑块对比（点开图片看前后差别）。
          // 取不到不算失败——纯生成本来就没有底稿，服务端会拒绝；这时候只显示单图，
          // 不能让一张对比图把整次生成判成失败。
          var wantsOrigin = !!job.hasOrigin && typeof service.origin === 'function';
          if (wantsOrigin) tasks.push(service.origin(jobId).catch(function () { return null; }));
          return Promise.all(tasks).then(function (previews) {
            var origin = wantsOrigin ? previews.pop() : null;
            if (state.status === 'cancelled') return;
            var textLayers = Array.isArray(job.textLayers) ? job.textLayers : null;
            // 种子不再回显：Nano Banana 3 传 seed 直接 400，面板也没有「随机种子」这一项了。
            var msg = '选择满意的结果后应用。' + (job.notice ? '注意：' + job.notice : '');
            var entry = {
              previews: previews,
              origin: origin,
              textLayers: textLayers,
              message: msg,
              capture: state.capture,
              jobId: jobId,
              snapshot: lastRunSnapshot
            };
            historyList.push(entry);
            if (historyList.length > 5) historyList.shift();
            historyIndex = historyList.length - 1;
            change({
              status: 'preview',
              previews: previews,
              origin: origin,
              textLayers: textLayers,
              message: msg,
              historyCount: historyList.length,
              historyIndex: historyIndex
            });
            return previews;
          });
        }
        if (job.status === 'failed' || job.status === 'cancelled') throw issue(job.errorCode || 'JOB_FAILED', job.status === 'cancelled' ? '任务已取消。' : failureMessage(job));
        return wait(1200).then(function () { return poll(jobId); });
      });
    }
    // 扩图失败时给出可执行的坐标指引，而不是笼统的“选区不适合”。
    function expansionHint(inspection) {
      var t = inspection.transparentBounds, s = inspection.selectionBounds;
      if (!t) return '当前画面没有透明区域。请先用「图像 → 画布大小」扩大画布，再框选新出现的透明棋盘格。';
      var width = t.right - t.left, height = t.bottom - t.top;
      var vertical = height >= width;
      var region = vertical
        ? '透明区在 x ' + t.left + ' ~ ' + t.right + '（宽 ' + width + ' 像素）'
        : '透明区在 y ' + t.top + ' ~ ' + t.bottom + '（高 ' + height + ' 像素）';
      var mine = '';
      if (s) {
        mine = vertical
          ? '你的选区在 x ' + s.left + ' ~ ' + s.right + '，'
          : '你的选区在 y ' + s.top + ' ~ ' + s.bottom + '，';
      }
      return mine + region + '。请用矩形选框只框住透明区，不要框到照片内容。';
    }
    function run(input) {
      input = input || {};
      // 「结果下载失败」的重试走另一条路：图已经画好了、就在图床 CDN 上，只是没拉回来。
      // 完整重跑要重新上传、重新等模型、重新计费——为了拿一张已经存在的图付第二遍钱，
      // 这是最不该发生的事（11 月 12 日那次 71 秒的失败就是这么来的）。
      if (state.status === 'error' && state.errorCode === 'RESULT_DOWNLOAD' && state.jobId && service.recover) {
        return recoverRun(input);
      }
      return beginRun(input);
    }
    function recoverRun(input) {
      var jobId = state.jobId;
      change({ status: 'running', message: '图已经生成好了，正在重新下载…', errorCode: '' });
      return service.recover(jobId).then(function () {
        if (state.status === 'cancelled') return;
        return poll(jobId);
      }).catch(function (error) {
        if (state.status === 'cancelled') return;
        // 结果链接已经过期、或者服务端重启过把任务忘了：那就只能完整重跑一次。
        // 这几种情况是「这条路走不通」，不是「又失败了」，不该把错误甩给用户。
        if (/^(NOT_RECOVERABLE|JOB_NOT_FOUND|RESULT_UNAVAILABLE)$/.test((error && error.code) || '')) {
          return beginRun(input, { forced: true });
        }
        change({ status: 'error', message: error.message || '重新下载失败。', errorCode: (error && error.code) || '' });
        throw error;
      });
    }
    var lastRunSnapshot = null;
    function buildSnapshot(input) {
      return {
        mode: input.mode || state.mode,
        presetTool: input.presetTool || '',
        retouch: !!input.retouch,
        portrait: !!input.portrait,
        whole: !!input.whole,
        prompt: typeof input.prompt === 'string' ? input.prompt : '',
        quality: input.quality || 'medium',
        size: input.size || '2K',
        count: input.count || 1,
        retouchStrength: input.retouchStrength || 'texture',
        portraitStrength: input.portraitStrength || 'texture',
        whiteBg: !!input.whiteBg,
        protectSelection: !!input.protectSelection,
        removeScope: input.removeScope || 'standard',
        sceneBlend: input.sceneBlend || 'natural',
        gradeStyle: input.gradeStyle || 'clean_ecom',
        relightDir: input.relightDir || 'left_soft',
        relightStrength: input.relightStrength || 'medium',
        restoreTask: input.restoreTask || 'auto',
        textStyle: input.textStyle || 'keep_font',
        translateLang: input.translateLang || 'en',
        translateLayout: input.translateLayout || 'fit_box',
        variationStrength: input.variationStrength || 'subtle',
        variationKeep: Array.isArray(input.variationKeep) ? input.variationKeep.slice() : (input.variationKeep !== undefined ? input.variationKeep : ['layout', 'subject']),
        variationText: input.variationText || 'keep',
        upscaleMode: input.upscaleMode || 'direct',
        upscaleStrength: input.upscaleStrength || 'standard',
        layers: input.layers || 4,
        layerDepth: input.layerDepth || 'bg_text',
        scales: input.scales ? Object.assign({}, input.scales) : null
      };
    }
    function beginRun(input, options) {
      input = input || {};
      // 连点两次生成 = 两次抓图 + 两次付费请求，而界面只在第一次之前置灰按钮：
      // main.js 是先 await ensureService() 再调 run()，服务启动/探活那几百毫秒里
      // 按钮还是可点的。所以这层必须按状态挡，不能指望 DOM 的 disabled。
      // 只挡「真的在跑」的三个状态；preview / error / cancelled 都允许再来一批。
      // forced 只给 recoverRun 的降级用：那条路已经把状态置成 running，但它是
      // 「同一次操作换条路继续」，不是用户又点了一次。
      var forced = options && options.forced;
      if (!forced && (state.status === 'preparing' || state.status === 'submitting' || state.status === 'running')) {
        return Promise.reject(issue('BUSY', '上一批还在生成，等它出结果或点「取消」后再试。'));
      }
      var mode = input.mode || state.mode;
      var presetTool = mode === 'edit' && input.presetTool ? String(input.presetTool) : '';
      var presetWhole = ['scene', 'grade', 'relight', 'restore', 'translate', 'variation'].indexOf(presetTool) >= 0;
      var presetMasked = presetTool === 'remove' || presetTool === 'text';
      var portrait = mode === 'edit' && !presetTool && !!input.portrait;
      var retouch = mode === 'edit' && !presetTool && !portrait && !!input.retouch;
      var isRetouchAny = retouch || portrait;
      var supportsProtect = isRetouchAny || ['scene', 'grade', 'relight', 'translate', 'variation'].indexOf(presetTool) >= 0;
      var retouchStrength = retouch
        ? (input.retouchStrength === 'clean' || input.retouchStrength === 'studio' ? input.retouchStrength : 'texture')
        : undefined;
      var portraitStrength = portrait
        ? (input.portraitStrength === 'natural' || input.portraitStrength === 'studio' ? input.portraitStrength : 'texture')
        : undefined;
      var protectSelection = supportsProtect && !!input.protectSelection;
      var whiteBg = retouch && !!input.whiteBg;
      var whole = mode === 'edit' && !isRetouchAny && !presetTool && !!input.whole;
      var prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
      var hasRef = !!input.referenceImage;
      var presetRequired = presetTool === 'text'
        || (presetTool === 'scene' && !hasRef)
        || (presetTool === 'grade' && input.gradeStyle === 'custom' && !hasRef)
        || (presetTool === 'relight' && input.relightDir === 'custom' && !hasRef)
        || (presetTool === 'translate' && input.translateLang === 'custom');
      try {
        // 白名单：文生图（generate）已下线，旧面板副本或旧调用再传过来必须当场拒绝，
        // 不能悄悄按「选区编辑」跑一遍——那会拿用户的钱画一张他没要求的图。
        if (['edit', 'blend', 'expand', 'upscale', 'cutout', 'decompose', 'extractText', 'groupRename', 'artboard', 'layerCopy'].indexOf(mode) < 0) {
          throw issue('INVALID_MODE', '这个操作模式已经下线，请重新打开面板。');
        }
        if (mode === 'layerCopy') {
          if (!host || typeof host.copyLayersToTargets !== 'function') {
            throw issue('HOST_TOO_OLD', '当前 Photoshop 端的插件还不支持定点复制，请更新插件后重试。');
          }
        }
        if (mode === 'artboard') {
          if (!host || typeof host.batchArtboards !== 'function') {
            throw issue('HOST_TOO_OLD', '当前 Photoshop 端的插件还不支持画板批处理，请更新插件后重试。');
          }
        }
        if (mode === 'groupRename') {
          if (!host || typeof host.renameLayerGroups !== 'function') {
            throw issue('HOST_TOO_OLD', '当前 Photoshop 端的插件还不支持批量重命名图层组，请更新插件后重试。');
          }
          var gAction = ['prefix', 'rename', 'clean'].indexOf(input.groupAction) >= 0
            ? input.groupAction
            : (input.groupFormat === 'none' ? 'clean' : 'prefix');
          var gRenameKind = input.groupRenameKind === 'replace' ? 'replace' : 'custom';
          var gNewName = String(input.groupNewName === undefined ? '' : input.groupNewName).trim();
          var gFindText = String(input.groupFind === undefined ? '' : input.groupFind);
          if (gAction === 'rename' && gRenameKind === 'custom' && !gNewName) {
            throw issue('EMPTY_NEW_NAME', '请输入要统一改成的名称，例如「主图」。');
          }
          if (gAction === 'rename' && gRenameKind === 'replace' && !gFindText) {
            throw issue('EMPTY_FIND_TEXT', '请输入要查找的文字（替换为留空可删除指定文字）。');
          }
          var gStart = Number(input.groupStart === undefined ? 1 : input.groupStart);
          if (!isFinite(gStart) || gStart < 0 || gStart > 9999 || Math.floor(gStart) !== gStart) {
            throw issue('INVALID_GROUP_START', '起始编号需为 0 到 9999 之间的整数。');
          }
        }
        if (mode !== 'groupRename' && mode !== 'artboard' && mode !== 'layerCopy' && (whole || presetRequired)) ensurePrompt(prompt);
        // 溶图支持留空（2026-12-15）：服务端已内置中性溶图保真底线（softMask=true），
        // 留空时模型会自动匹配周围环境光与接触阴影；手写则在此基础上定向加强。
        // 每个操作都只出 1 张（模型一次也只回一个候选），「再来一批」是重新提交，
        // 不是多候选——所以这里只剩「已经有结果、还要再跑一次」这一种收费确认。
        if (mode !== 'groupRename' && mode !== 'artboard' && mode !== 'layerCopy' && state.status === 'preview' && !confirmCost()) throw issue('COST_DECLINED', '已取消额外生成请求。');
      } catch (error) { return Promise.reject(error); }
      if (mode === 'layerCopy') {
        var lcDryRun = !!input.dryRun;
        var lcSourceIds = Array.isArray(input.sourceIds) ? input.sourceIds.filter(function (id) { return id !== undefined && id !== null && id !== ''; }) : [];
        if (!lcSourceIds.length) {
          return Promise.reject(issue('NO_SOURCE', '请先选中要复制的图层组或智能对象，并点击「拾取源」。'));
        }
        var lcOpts = {
          sourceIds: lcSourceIds,
          scope: ['artboards', 'groups'].indexOf(input.scope) >= 0 ? input.scope : 'auto',
          place: ['below', 'top', 'bottom'].indexOf(input.place) >= 0 ? input.place : 'above',
          refLayer: input.refLayer && typeof input.refLayer === 'object' ? input.refLayer : null,
          matchMode: ['name', 'contains', 'index', 'reverse_index', 'name_then_index'].indexOf(input.matchMode) >= 0 ? input.matchMode : 'name',
          nameRule: input.nameRule === 'exact' ? 'exact' : 'base',
          missingPolicy: ['skip', 'top', 'bottom', 'index_fallback'].indexOf(input.missingPolicy) >= 0 ? input.missingPolicy : 'skip',
          refKeyword: String(input.refKeyword === undefined ? '' : input.refKeyword),
          refKind: ['group', 'smartObject', 'normal'].indexOf(input.refKind) >= 0 ? input.refKind : 'any',
          refIndex: input.refIndex !== undefined ? Number(input.refIndex) : undefined,
          refDepth: input.refDepth === 'any' ? 'any' : 'direct',
          coordMode: ['container_rel', 'keep'].indexOf(input.coordMode) >= 0 ? input.coordMode : 'artboard_rel',
          independentSO: !!input.independentSO,
          stripCopy: input.stripCopy !== false,
          skipSourceHome: input.skipSourceHome !== false,
          dryRun: lcDryRun
        };
        if (lcOpts.place === 'above' || lcOpts.place === 'below') {
          var hasKw = !!String(lcOpts.refKeyword || '').trim();
          var hasRefObj = !!(lcOpts.refLayer && (lcOpts.refLayer.name || lcOpts.refLayer.flatIndex !== undefined || lcOpts.refLayer.id !== undefined));
          var hasExplicitIdx = (lcOpts.matchMode === 'index' || lcOpts.matchMode === 'reverse_index') && ((lcOpts.refIndex !== undefined && Number(lcOpts.refIndex) >= 1) || hasRefObj);
          if (lcOpts.matchMode === 'contains' && !hasKw) {
            return Promise.reject(issue('NO_REF_LAYER', '请输入要匹配的图层名称关键词。'));
          }
          if ((lcOpts.matchMode === 'index' || lcOpts.matchMode === 'reverse_index') && !hasExplicitIdx) {
            return Promise.reject(issue('NO_REF_LAYER', '请填写有效的层号（从 1 开始）。'));
          }
          if ((lcOpts.matchMode === 'name' || lcOpts.matchMode === 'name_then_index') && !hasKw && !hasRefObj) {
            return Promise.reject(issue('NO_REF_LAYER', '请先点「扫目标」选择参考层，或手动输入参考层名称。'));
          }
        }
        change({
          mode: 'layerCopy',
          status: 'preparing',
          message: lcDryRun ? '正在扫描 Photoshop 目标容器与参考层…' : '正在批量复制图层到目标位置…',
          previews: [],
          origin: null,
          textLayers: null,
          groupRenameItems: [],
          groupRenameDryRun: false,
          artboardItems: [],
          artboardDryRun: false,
          layerCopyItems: [],
          layerCopyDryRun: lcDryRun,
          errorCode: ''
        });
        return host.copyLayersToTargets(lcOpts).then(function (res) {
          var out = res || { items: [], totalTargets: 0, appliedTargets: 0, copiedCount: 0, skippedCount: 0 };
          var items = Array.isArray(out.items) ? out.items : [];
          var totalTargets = typeof out.totalTargets === 'number' ? out.totalTargets : items.length;
          var appliedTargets = typeof out.appliedTargets === 'number' ? out.appliedTargets : 0;
          var copiedCount = typeof out.copiedCount === 'number' ? out.copiedCount : 0;
          var skippedCount = typeof out.skippedCount === 'number' ? out.skippedCount : 0;
          var skipText = skippedCount ? ('（跳过 ' + skippedCount + ' 个容器）') : '';
          var msg = totalTargets === 0
            ? '当前范围内没有找到可用的目标分组或画板。'
            : lcDryRun
              ? ('已预览 ' + totalTargets + ' 个目标容器，预计写入 ' + appliedTargets + ' 个容器（共 ' + copiedCount + ' 份副本）' + skipText + '；确认后点击「一键复制」。')
              : copiedCount === 0
                ? ('未复制任何图层' + skipText + '，请检查参考层或锁定状态。')
                : ('已将 ' + lcSourceIds.length + ' 项源图层复制到 ' + appliedTargets + ' 个目标容器（共 ' + copiedCount + ' 份）' + skipText + '（按 Ctrl+Z 可一步撤销）。');
          change({
            status: lcDryRun || copiedCount === 0 ? 'idle' : 'applied',
            message: msg,
            layerCopyItems: items,
            layerCopyDryRun: lcDryRun,
            errorCode: ''
          });
          return out;
        }).catch(function (error) {
          change({ status: 'error', message: error.message || '定点复制失败。', errorCode: (error && error.code) || '' });
          throw error;
        });
      }
      if (mode === 'artboard') {
        var abDryRun = !!input.dryRun;
        var abAction = ['convert', 'arrange', 'cleanup'].indexOf(input.artboardAction) >= 0 ? input.artboardAction : 'convert';
        var abOpts = {
          action: abAction,
          scope: input.artboardScope || (abAction === 'cleanup' ? 'selected' : 'selected'),
          naming: ['prefix', 'suffix'].indexOf(input.artboardNaming) >= 0 ? input.artboardNaming : 'keep',
          sortBy: ['bottom_up', 'by_name'].indexOf(input.artboardSort) >= 0 ? input.artboardSort : 'top_down',
          sizeMode: input.artboardSizeMode === 'inherit' ? 'inherit' : 'base_layer',
          overflowMode: ['fit_shrink', 'crop_top_left'].indexOf(input.artboardOverflow) >= 0 ? input.artboardOverflow : 'crop_center',
          layout: ['grid', 'row', 'col', 'custom', 'keep'].indexOf(input.artboardLayout) >= 0 ? input.artboardLayout : 'grid',
          cols: Number(input.artboardCols || 3),
          gapX: input.artboardGapX === undefined ? 100 : Number(input.artboardGapX),
          gapY: input.artboardGapY === undefined ? 100 : Number(input.artboardGapY),
          align: ['center', 'bottom'].indexOf(input.artboardAlign) >= 0 ? input.artboardAlign : 'top',
          originMode: ['zero', 'manual'].indexOf(input.artboardOriginMode) >= 0 ? input.artboardOriginMode : 'first',
          originX: input.artboardOriginX === undefined ? 100 : Number(input.artboardOriginX),
          originY: input.artboardOriginY === undefined ? 100 : Number(input.artboardOriginY),
          bg: ['transparent', 'black'].indexOf(input.artboardBg) >= 0 ? input.artboardBg : 'white',
          cleanOp: ['fit', 'inherit', 'ungroup'].indexOf(input.artboardCleanOp) >= 0 ? input.artboardCleanOp : 'fit',
          dryRun: abDryRun
        };
        change({
          mode: 'artboard',
          status: 'preparing',
          message: abDryRun ? '正在扫描 Photoshop 分组与画板…' : '正在批量处理画板…',
          previews: [],
          origin: null,
          textLayers: null,
          groupRenameItems: [],
          groupRenameDryRun: false,
          artboardItems: [],
          artboardDryRun: abDryRun,
          layerCopyItems: [],
          layerCopyDryRun: false,
          errorCode: ''
        });
        return host.batchArtboards(abOpts).then(function (res) {
          var out = res || { items: [], total: 0, applied: 0, skippedLocked: 0, skippedEmpty: 0 };
          var items = Array.isArray(out.items) ? out.items : [];
          var total = typeof out.total === 'number' ? out.total : items.length;
          var applied = typeof out.applied === 'number' ? out.applied : 0;
          var skippedLocked = typeof out.skippedLocked === 'number' ? out.skippedLocked : 0;
          var skippedEmpty = typeof out.skippedEmpty === 'number' ? out.skippedEmpty : 0;
          var skipNotes = [];
          if (skippedLocked) skipNotes.push('跳过 ' + skippedLocked + ' 项锁定');
          if (skippedEmpty) skipNotes.push('跳过 ' + skippedEmpty + ' 项空组');
          var skipText = skipNotes.length ? ('（' + skipNotes.join('、') + '）') : '';
          var noun = abAction === 'convert' ? '分组' : '画板';
          var msg = total === 0
            ? ('当前范围内没有找到可处理的' + noun + '。')
            : abDryRun
              ? ('已预览 ' + total + ' 项，预计处理 ' + applied + ' 项' + skipText + '；确认后点击主按钮执行。')
              : applied === 0
                ? ('所选' + noun + '无需调整或均被跳过' + skipText + '。')
                : abAction === 'convert'
                  ? ('已将 ' + applied + ' 个分组转为画板' + skipText + '（按 Ctrl+Z 可一步撤销）。')
                  : abAction === 'arrange'
                    ? ('已重新排列 ' + applied + ' 个画板' + skipText + '（按 Ctrl+Z 可一步撤销）。')
                    : ('已完成 ' + applied + ' 个画板整理' + skipText + '（按 Ctrl+Z 可一步撤销）。');
          change({
            status: abDryRun || total === 0 ? 'idle' : 'applied',
            message: msg,
            artboardItems: items,
            artboardDryRun: abDryRun,
            errorCode: ''
          });
          return out;
        }).catch(function (error) {
          change({ status: 'error', message: error.message || '画板批处理失败。', errorCode: (error && error.code) || '' });
          throw error;
        });
      }
      if (mode === 'groupRename') {
        var dryRun = !!input.dryRun;
        var gFmt = ['underscore', 'dash', 'dot', 'bracket', 'none'].indexOf(input.groupFormat) >= 0 ? input.groupFormat : 'underscore';
        var gAct = ['prefix', 'rename', 'clean', 'wrap', 'smart'].indexOf(input.groupAction) >= 0
          ? input.groupAction
          : (gFmt === 'none' ? 'clean' : 'prefix');
        var isWrapAct = gAct === 'wrap';
        var isSmartAct = gAct === 'smart';
        var renameOpts = isWrapAct
          ? {
            action: 'wrap',
            scope: input.groupWrapScope === 'top' ? 'top' : 'selected',
            wrapGroup: input.groupWrapGroup === 'wrap' ? 'wrap' : 'skip',
            stripCopy: !!input.groupWrapStripCopy,
            collapse: input.groupWrapCollapse !== false,
            dryRun: dryRun
          }
          : isSmartAct
            ? {
              action: 'smart',
              scope: ['active_children', 'top_layers', 'top_groups'].indexOf(input.groupSmartScope) >= 0 ? input.groupSmartScope : 'selected',
              existingSmart: input.groupSmartExisting === 'wrap' ? 'wrap' : 'skip',
              stripCopy: !!input.groupSmartStripCopy,
              dryRun: dryRun
            }
            : {
              action: gAct,
              renameKind: input.groupRenameKind === 'replace' ? 'replace' : 'custom',
              customName: String(input.groupNewName === undefined ? '' : input.groupNewName).trim(),
              seqPosition: ['before', 'none'].indexOf(input.groupSeqPos) >= 0 ? input.groupSeqPos : 'after',
              findText: String(input.groupFind === undefined ? '' : input.groupFind),
              replaceText: String(input.groupReplace === undefined ? '' : input.groupReplace),
              scope: ['nested', 'active', 'all_layers'].indexOf(input.groupScope) >= 0 ? input.groupScope : 'top',
              direction: input.groupDir === 'bottom_up' ? 'bottom_up' : 'top_down',
              format: gFmt,
              digits: ['auto', '1', '2', '3'].indexOf(String(input.groupDigits || 'auto')) >= 0 ? String(input.groupDigits || 'auto') : 'auto',
              startIndex: input.groupStart === undefined ? 1 : Number(input.groupStart),
              stripExisting: input.groupStrip !== false,
              stripCopy: input.groupStripCopy !== false,
              dryRun: dryRun
            };
        change({
          mode: 'groupRename',
          status: 'preparing',
          message: dryRun ? '正在扫描 Photoshop 图层…' : (isWrapAct ? '正在批量为图层分别打组…' : (isSmartAct ? '正在批量转为智能对象…' : '正在批量处理图层名称…')),
          previews: [],
          origin: null,
          textLayers: null,
          groupRenameItems: [],
          groupRenameDryRun: dryRun,
          artboardItems: [],
          artboardDryRun: false,
          layerCopyItems: [],
          layerCopyDryRun: false,
          errorCode: ''
        });
        return host.renameLayerGroups(renameOpts).then(function (res) {
          var out = res || { items: [], total: 0, renamed: 0, wrapped: 0, converted: 0, skippedLocked: 0, skippedGroup: 0, skippedSmart: 0, skippedOther: 0, unchanged: 0 };
          var items = Array.isArray(out.items) ? out.items : [];
          var total = typeof out.total === 'number' ? out.total : items.length;
          var renamed = typeof out.renamed === 'number' ? out.renamed : 0;
          var wrapped = typeof out.wrapped === 'number' ? out.wrapped : renamed;
          var converted = typeof out.converted === 'number' ? out.converted : renamed;
          var skippedLocked = typeof out.skippedLocked === 'number' ? out.skippedLocked : 0;
          var skippedGroup = typeof out.skippedGroup === 'number' ? out.skippedGroup : 0;
          var skippedSmart = typeof out.skippedSmart === 'number' ? out.skippedSmart : 0;
          var skippedOther = typeof out.skippedOther === 'number' ? out.skippedOther : 0;
          var lockNote = skippedLocked ? ('（跳过 ' + skippedLocked + ' 项已锁定）') : '';
          var msg = '';
          if (isWrapAct) {
            var skipParts = [];
            if (skippedGroup) skipParts.push(skippedGroup + ' 项已是组');
            if (skippedLocked) skipParts.push(skippedLocked + ' 项已锁定');
            if (skippedOther) skipParts.push(skippedOther + ' 项不可打组');
            var wrapSkipNote = skipParts.length ? ('（跳过 ' + skipParts.join('、') + '）') : '';
            msg = total === 0
              ? '当前范围内没有找到可打组的图层。'
              : dryRun
                ? ('已预览 ' + total + ' 项，预计分别建组 ' + wrapped + ' 个' + wrapSkipNote + '；确认后点击「一键分别打组」。')
                : wrapped === 0
                  ? ('当前选中项均不符合打组条件' + wrapSkipNote + '，未新建分组。')
                  : ('已为 ' + wrapped + ' 个图层分别打组并按图层名命名' + wrapSkipNote + '（按 Ctrl+Z 可一步撤销）。');
          } else if (isSmartAct) {
            var smartSkipParts = [];
            if (skippedSmart) smartSkipParts.push(skippedSmart + ' 项已是智能对象');
            if (skippedLocked) smartSkipParts.push(skippedLocked + ' 项已锁定');
            if (skippedOther) smartSkipParts.push(skippedOther + ' 项不可转换');
            var smartSkipNote = smartSkipParts.length ? ('（跳过 ' + smartSkipParts.join('、') + '）') : '';
            msg = total === 0
              ? '当前范围内没有找到可转为智能对象的图层或分组。'
              : dryRun
                ? ('已预览 ' + total + ' 项，预计转为智能对象 ' + converted + ' 项' + smartSkipNote + '；确认后点击「一键转智能对象」。')
                : converted === 0
                  ? ('当前目标均不符合转换条件' + smartSkipNote + '，未执行转换。')
                  : ('已将 ' + converted + ' 项转为智能对象' + smartSkipNote + '（按 Ctrl+Z 可一步撤销）。');
          } else {
            var isCleanOnly = renameOpts.action === 'clean' || renameOpts.format === 'none';
            var isCustomRename = renameOpts.action === 'rename';
            var noun = renameOpts.scope === 'all_layers' ? '图层与组' : '图层组';
            var applyVerb = isCleanOnly ? '一键批量移除' : (isCustomRename ? '一键批量改名' : '批量添加前缀');
            msg = total === 0
              ? ('当前范围内没有找到可处理的' + noun + '。')
              : dryRun
                ? ('已预览 ' + total + ' 项，预计更新 ' + renamed + ' 项' + lockNote + '；确认后点击「' + applyVerb + '」。')
                : renamed === 0
                  ? ('所有' + noun + (isCustomRename && renameOpts.renameKind === 'replace' ? '均未命中或名称未变化' : '名称均已符合规则') + '，无需改动' + lockNote + '。')
                  : isCleanOnly
                    ? ('已清理 ' + renamed + ' 项' + noun + '名称' + lockNote + '（按 Ctrl+Z 可一步撤销）。')
                    : isCustomRename
                      ? ('已重命名 ' + renamed + ' 项' + noun + lockNote + '（按 Ctrl+Z 可一步撤销）。')
                      : ('已为 ' + renamed + ' 项' + noun + '添加序列前缀' + lockNote + '（按 Ctrl+Z 可一步撤销）。');
          }
          change({
            status: dryRun || total === 0 || (isWrapAct && wrapped === 0) || (isSmartAct && converted === 0) ? 'idle' : 'applied',
            message: msg,
            groupRenameItems: items,
            groupRenameDryRun: dryRun,
            errorCode: ''
          });
          return out;
        }).catch(function (error) {
          change({ status: 'error', message: error.message || (isWrapAct ? '批量打组失败。' : (isSmartAct ? '批量转智能对象失败。' : '图层组重命名失败。')), errorCode: (error && error.code) || '' });
          throw error;
        });
      }
      if (state.capture && host.dispose) host.dispose(state.capture);
      lastRunSnapshot = buildSnapshot(input);
      change({ mode: mode, retouch: retouch, portrait: portrait, status: 'preparing', message: '正在检查 Photoshop 画面…', previews: [], origin: null, textLayers: null, groupRenameItems: [], groupRenameDryRun: false, artboardItems: [], artboardDryRun: false, layerCopyItems: [], layerCopyDryRun: false, capture: null, jobId: null });
      var activeCapture = null;
      // 溶图不再有自己的 operation（v1.17）：它和选区编辑走**完全相同**的链路，
      // 抓「选区 + 一圈上下文」、提交 editMasked、按选区贴回。区别只有提示词，
      // 而提示词是纯文本，不需要新通道。这样几何、贴回、失败回退全部复用同一份代码，
      // 也就不用再解释「为什么溶图的边界和选区编辑长得不一样」。
      // 抠图与拆层都是「整张画面」的操作：不需要选区，抓图也就是整画布。
      var isWholeWithOptionalProtect = isRetouchAny || presetWhole;
      var captureOp = whole || (presetWhole && !protectSelection) || (isRetouchAny && input.hasSelection === false) ? 'editWhole'
        : mode === 'expand' ? 'expand'
          : mode === 'upscale' ? 'upscale'
            : mode === 'cutout' ? 'cutout'
              : mode === 'decompose' ? 'decompose'
                : mode === 'extractText' ? 'extractText'
                  : 'editMasked';
      var captureOpts = { scales: input.scales || { top: 1, right: 1, bottom: 1, left: 1 }, captureSource: input.captureSource === 'active' ? 'active' : 'merged' };
      var capturePromise = host.capture(captureOp, captureOpts);
      if (isWholeWithOptionalProtect && captureOp === 'editMasked') {
        // 兜底：若面板缓存尚未刷新而宿主实时检测无选区（CEP/UXP 在 editMasked 下抛 NO_SELECTION），
        // 精修与带保护选区的整图工具自动降级为整画布抓图，绝不误报「请先框选需要编辑的区域」。
        capturePromise = capturePromise.catch(function (err) {
          if (err && err.code === 'NO_SELECTION') return host.capture('editWhole', captureOpts);
          throw err;
        });
      }
      return capturePromise.then(function (capture) {
        activeCapture = capture;
        // 放大最先分流：它既不看选区也不看透明边，走的是「整画布 + 更高分辨率」。
        // 必须写在 !capture.mask 之前——那次判断会把「没有遮罩」一律当成扩图。
        // 放大：两条路（超分 / 重绘）由面板显式选，服务端按选定的走；没传才由它按模型能力兜底
        // （1.24.2 及更早的面板不传这两个字段，行为必须一个字不变）。
        if (mode === 'upscale') return {
          capture: capture,
          operation: 'upscale',
          tier: input.tier,
          upscaleMode: input.upscaleMode,
          upscaleStrength: input.upscaleStrength
        };
        // 抠图/拆层和放大一样，在这里就分流：它们对整张画面作业，
        // 落到下面「!capture.mask 就按扩图处理」里会被误判成扩图。
        if (mode === 'cutout') return { capture: capture, operation: 'cutout' };
        if (mode === 'decompose') return { capture: capture, operation: 'decompose', layers: input.layers };
        if (mode === 'extractText') return { capture: capture, operation: 'extractText', layerDepth: input.layerDepth === 'bg_subject_text' ? 'bg_subject_text' : 'bg_text' };
        if (whole) return { capture: capture, operation: 'editWhole' };
        if (presetWhole) {
          if (protectSelection && capture.mask) {
            capture.skipMaskApply = true;
            return { capture: capture, operation: 'editWhole', protectMask: capture.mask };
          }
          return { capture: capture, operation: 'editWhole' };
        }
        if (isRetouchAny && !capture.mask) {
          return { capture: capture, operation: 'editWhole', retouchStrength: retouchStrength, portraitStrength: portraitStrength };
        }
        if (isRetouchAny && protectSelection && capture.mask) {
          capture.skipMaskApply = true;
          return { capture: capture, operation: 'editWhole', retouchStrength: retouchStrength, portraitStrength: portraitStrength, protectMask: capture.mask };
        }
        if (!capture.mask) {
          if (mode === 'edit' || presetMasked) throw issue('NO_SELECTION', '请先框选需要编辑的区域。');
          // 没有选区也要问服务端：画布上的透明边能把「往哪扩、扩多少」算得很准，
          // 比方向滑块靠猜靠谱得多（滑块和画布实际尺寸经常对不上）。
          return service.inspect({ image: capture.image, context: capture.context }).then(function (inspection) {
            if (inspection.expandScales) return { capture: capture, operation: 'expand', useMask: false, scales: inspection.expandScales, scalesDerived: true, expandBounds: inspection.expandBounds };
            return { capture: capture, operation: 'expand', useMask: false, scales: input.scales };
          });
        }
        return service.inspect({ image: capture.image, mask: capture.mask, context: capture.context }).then(function (inspection) {
          if (inspection.selectionKind === 'transparentBorder') return { capture: capture, operation: 'expand', useMask: true };
          if (inspection.selectionKind === 'inside' && (mode === 'edit' || mode === 'blend')) return { capture: capture, operation: 'editMasked', useMask: true, retouchStrength: retouchStrength, portraitStrength: portraitStrength };
          if (inspection.selectionKind === 'none' && isRetouchAny) return { capture: capture, operation: 'editWhole', retouchStrength: retouchStrength, portraitStrength: portraitStrength };
          // 溶图与选区编辑共用同一条链路（v1.17）：这里不再有独立的 blend 分支。
          // 之前为溶图单独抓整画布 + 服务端高低频合成，几何与贴回都是第二套代码，
          // 用户实测「不自然、有点脏」「跑了没效果」——那套合成的调参空间远大于收益。
          // 现在只保留提示词的差别，出图与贴回和选区编辑一像素不差。
          if (inspection.selectionKind === 'none' && mode !== 'expand') throw issue('NO_SELECTION', mode === 'blend' ? '请先框选要溶图的产品。' : '请先框选需要编辑的区域。');
          // 扩宽模式：只要画布存在干净的透明边，就按透明边推导比例，不依赖选区是否框准。
          if (mode === 'expand' && inspection.expandScales) {
            return { capture: capture, operation: 'expand', useMask: false, scales: inspection.expandScales, scalesDerived: true, expandBounds: inspection.expandBounds };
          }
          if (inspection.selectionKind === 'ambiguous' && (mode === 'edit' || mode === 'blend')) throw issue('AMBIGUOUS_SELECTION', '选区同时压住了照片和透明区，请只框照片内部。');
          if (mode === 'expand') throw issue('INVALID_SELECTION', '当前是「扩宽」模式，但选区没有覆盖透明区。' + expansionHint(inspection));
          throw issue('INVALID_SELECTION', '当前选区落在照片内部，适合「选区编辑」。请切到「选区编辑」后再生成。');
        });
      }).then(function (prepared) {
        var capture = prepared.capture;
        // n 恒为 1：模型一次只回一个候选，面板也没有「候选数量」这一项了。
        var job = { operation: prepared.operation, prompt: prompt, n: 1 };
        if (capture) job.image = capture.image;
        if (prepared.operation === 'editMasked' || ((prepared.operation === 'expand' || prepared.operation === 'extractText') && capture && capture.mask && (prepared.operation !== 'expand' || prepared.useMask))) job.mask = capture.mask;
        if (prepared.operation === 'extractText' && prepared.layerDepth) job.layerDepth = prepared.layerDepth;
        // 溶图启用软框选（v1.25）：不走二值硬遮罩锁死选区外，让接触阴影与反光自然溢出到周边材质。
        if (prepared.operation === 'editMasked' && mode === 'blend') job.softMask = true;
        if (prepared.retouchStrength) job.retouchStrength = prepared.retouchStrength;
        if (prepared.portraitStrength) job.portraitStrength = prepared.portraitStrength;
        if (presetTool) {
          job.presetTool = presetTool;
          ['removeScope', 'sceneBlend', 'gradeStyle', 'relightDir', 'relightStrength', 'restoreTask', 'textStyle', 'translateLang', 'translateLayout', 'variationStrength', 'variationKeep', 'variationText'].forEach(function (k) {
            if (input[k] !== undefined) job[k] = input[k];
          });
        }
        if (whiteBg) job.whiteBg = true;
        if (prepared.protectMask) job.protectMask = prepared.protectMask;
        if (input.referenceImage && typeof input.referenceImage === 'object') {
          job.referenceImage = input.referenceImage;
          if (input.referenceRole) job.referenceRole = String(input.referenceRole);
        }
        // 质量档用于支持思考等级的编辑、溶图、抠图与拆层（放大走 UPSCALE 不吃思考等级；扩图走 FLUX）。
        // 面板显式传 quality=null 表示当前模型/协议不支持思考档，省略字段不发无效参数。
        if (input.quality !== null && (prepared.operation === 'editMasked' || prepared.operation === 'editWhole' || prepared.operation === 'cutout' || prepared.operation === 'decompose' || prepared.operation === 'extractText')) {
          job.quality = input.quality === 'minimal' || input.quality === 'high' ? input.quality : 'medium';
        }
        if (prepared.operation === 'upscale') {
          if (prepared.upscaleMode) job.upscaleMode = prepared.upscaleMode;
          if (prepared.upscaleStrength) job.upscaleStrength = prepared.upscaleStrength;
          // 超分不吃任何文本（非空 text part 直接 400）：在这里清掉，别指望服务端替我们
          // 按模式丢掉它——那等于把一个会被拒的字段发出去再解释。
          if (prepared.upscaleMode === 'direct') job.prompt = '';
        }
        if (prepared.operation === 'decompose') {
          // 层数只在这里落地：面板的 select 值是字符串，服务端只认整数。
          job.layers = Number(prepared.layers) >= 2 && Number(prepared.layers) <= 6 ? Number(prepared.layers) : 4;
        }
        if (prepared.operation === 'expand' && !job.mask) {
          job.scales = prepared.scales || input.scales || { top: 1, right: 1, bottom: 1, left: 1 };
          // 只有「最终真的会用这个手填值」时才校验：画布透明边能推出比例时，
          // 用户填什么都会被覆盖，此时报错属于误伤。反过来，一旦这组数字真被送到服务端，
          // 就必须是 1.0~2.0 的倍率——有人会照着「画布向右扩了 1398 像素」填 1398，
          // 界面上看不出问题，最后却死在一条看不懂的比例错误上。
          if (!prepared.scalesDerived) {
            var sides = { top: '上', right: '右', bottom: '下', left: '左' };
            Object.keys(sides).forEach(function (side) {
              var value = Number(job.scales[side]);
              if (!Number.isFinite(value) || value < 1 || value > 2)
                throw issue('INVALID_SCALE', sides[side] + '扩图比例是倍率，须在 1.0 到 2.0 之间（1 = 不扩，1.4 = 扩到 1.4 倍）。现在填的是 ' + job.scales[side] + '。');
            });
            // 四个方向全是 1，说明既没推出比例、也没人填：再提交上去只会得到一张
            // 「原样返回」的图，还照样计费。说清楚下一步该做什么，而不是让他自己猜。
            if (Object.keys(sides).every(function (side) { return Number(job.scales[side]) === 1; }))
              throw issue('NO_EXPANSION', '读不出画布上的透明边，四个方向都是 1，没有可扩的区域。请先在 Photoshop 里把画布往要扩的方向拉大（图像 → 画布大小），再点一次；或者直接填一个 1.0~2.0 的倍率。');
          }
        }
        // 扩图必须把「原照片在画布里的位置」明确交给服务端。服务端拿不到就只剩一条路：
        // 分析捕获 PNG 的 alpha 去反推——照片边缘只要有一圈半透明（描边、柔和投影、
        // 抗锯齿），反推出的范围就会比照片大，新增条带被挤成几个像素，返回图里只有那
        // 几列有内容，贴回去看着就是「扩图区整片透明、合并后不见了」。
        //
        // 但也不能无脑用 layer.bounds：它只是**活动图层**的范围，用户把活动层停在底部
        // 那条透明带上时，它只是画面的一角。拿它提交，模型会把上方 2560px 当成原图、
        // 把下方 284px 当成新增区，贴回来就是一条竖条纹——而界面上的倍率看着完全正确，
        // 因为倍率是服务端从另一个范围推的。所以范围必须和倍率同源：
        // 服务端推导出倍率时会一起回传它用的那个范围（expandBounds），优先用它。
        if (prepared.operation === 'expand' && capture) {
          var photoBounds = prepared.expandBounds || (capture.context && capture.context.layerBounds);
          if (photoBounds) job.canvasBounds = photoBounds;
          // 应用阶段按这个范围反解原照片矩形；它和提交时用的必须是同一个，
          // 否则「生成的那块」和「贴回的那块」会对不上。
          if (photoBounds && prepared.expandBounds && capture.context) capture.context.layerBounds = photoBounds;
        }
        // 档位是用户显式选的（2K/4K），不从画布尺寸推：推出来的档永远等于原图那档，
        // 等于没放大。服务端也会再兜一次默认值。
        if (prepared.operation === 'upscale') job.tier = prepared.tier === '2K' ? '2K' : '4K';
        capture && (capture.context.operation = prepared.operation);
        if (capture && prepared.operation === 'expand' && !prepared.useMask) {
          capture.skipMaskApply = true;
          // 应用阶段要靠这组比例反推「原照片在最终画布里的位置」，才能把生成结果裁成
          // 只保留新增边缘并合并回原图层。所以必须带回真实比例，而不是方向滑块的值。
          capture.context.scales = job.scales;
          // 标记这组比例来自画布透明边（可信）。滑块比例和画布无关，不能拿来裁图。
          capture.context.scalesDerived = !!prepared.scalesDerived;
        }
        change({ capture: capture, status: 'submitting', message: '正在提交生成任务…', appliedScales: job.scales || null, scalesDerived: !!prepared.scalesDerived });
        return service.start(job);
      }).then(function (started) {
        // 放大走「新建画布」：结果不贴回当前文档，capture 提交完就没用了。
        // 这里释放并置空，accept() 就会走现成的 !capture → host.openSeparate 分支。
        // activeCapture 一起置空，否则后面 poll 失败时 catch 会对它再 dispose 一次。
        if (mode === 'upscale') {
          if (activeCapture && host.dispose) host.dispose(activeCapture);
          activeCapture = null;
          change({ capture: null });
        }
        change({ jobId: started.jobId, status: 'running', message: '正在生成预览…' });
        return poll(started.jobId);
      }).catch(function (error) {
        if (activeCapture && host.dispose) host.dispose(activeCapture);
        if (state.status === 'cancelled') return;
        change({ status: 'error', message: error.message || '操作失败。', errorCode: (error && error.code) || '' });
        throw error;
      });
    }
    function accept(index) {
      if (state.status !== 'preview' || !state.previews[index]) return Promise.reject(issue('NO_PREVIEW', '请先生成并选择结果。'));
      var preview = state.previews[index];
      var capture = state.capture;
      // 拆层是**一组**结果，单独应用其中一层没有意义（另外几层就丢了）。
      // 所以这个模式下的「应用」是把 N 层一起铺上去，一次历史记录。
      // 宿主没有 applyLayers 只有一个原因：装的是旧版 hosts 代码（安装目录是源码副本，
      // 不会跟着 sync 走）。这种情况必须明确拒绝——否则会悄悄落成「只贴第一层」，
      // 用户看着像拆层失败，却已经付了 N 张的钱。
      if (state.mode === 'decompose' && capture && !host.applyLayers) {
        return Promise.reject(issue('HOST_TOO_OLD', '当前 Photoshop 端的插件还不会一次铺多层，请更新插件后重试。'));
      }
      if (state.mode === 'decompose' && capture) {
        return host.applyLayers(state.previews, capture).then(function (result) {
          if (host.dispose) host.dispose(capture);
          var count = result && result.layers ? result.layers.length : state.previews.length;
          historyList = [];
          historyIndex = -1;
          change({ status: 'applied', capture: null, textLayers: null, message: '已拆成 ' + count + ' 个图层（原图层保持不动，一次撤销即可还原）。', historyCount: 0, historyIndex: -1 });
          return result;
        });
      }
      if (state.mode === 'extractText' && capture && !host.applyTextLayers) {
        return Promise.reject(issue('HOST_TOO_OLD', '当前 Photoshop 端的插件还不支持创建可编辑文字图层，请更新插件后重试。'));
      }
      if (state.mode === 'extractText' && capture) {
        return host.applyTextLayers(state.previews, state.textLayers || [], capture).then(function (result) {
          if (host.dispose) host.dispose(capture);
          var imgCount = (result && typeof result.imageCount === 'number') ? result.imageCount : state.previews.length;
          var txtCount = (result && typeof result.textCount === 'number') ? result.textCount : ((state.textLayers && state.textLayers.length) || 0);
          historyList = [];
          historyIndex = -1;
          change({ status: 'applied', capture: null, textLayers: null, message: '已生成 ' + imgCount + ' 个图像层与 ' + txtCount + ' 个可编辑文字图层（原图层保持不动，一次撤销即可还原）。', historyCount: 0, historyIndex: -1 });
          return result;
        });
      }
      var action = !capture ? host.openSeparate(preview) : host.apply(preview, capture).catch(function (error) {
        if (['STALE_DOCUMENT', 'STALE_SELECTION', 'RESULT_SIZE', 'EXPANSION_REVIEW'].indexOf(error.code) >= 0) {
          // 贴不回原文档时不要静默另开文档，必须把原因带回界面，
          // 否则用户只会看到「怎么又跳到一个新画布」。
          return host.openSeparate(preview).then(function (result) {
            result.fallbackReason = error.message;
            return result;
          });
        }
        throw error;
      });
      return action.then(function (result) {
        if (capture && host.dispose) host.dispose(capture);
        // 把「为什么没按预期落位」带出来：扩图正常情况是单独成层（separate），
        // 但位置对不上、或结果其实是整张画面时，必须让用户知道，而不是只说一句「已加入新图层」。
        var why = '';
        if (result && !result.merged) {
          if (result.operation && result.operation !== 'expand') {
            // 溶图与选区编辑落到同一个 operation，靠当前模式区分文案——
            // 用户点了「溶图」，就不能在回执里告诉他刚做的是「选区编辑」。
            why = '（本次操作：' + (state.portrait ? '人像精修'
              : state.retouch ? '产品精修'
                : result.operation === 'editWhole' ? '整张画面重绘'
                  : result.operation === 'editMasked' ? (state.mode === 'blend' ? '溶图' : '选区编辑')
                    : result.operation) + '）';
          } else if (result.trimmed === false) {
            why = '（未能裁出新增区域' + (result.trimReason ? '：' + explainTrimReason(result.trimReason) : '') + '）';
          } else if (result.trimmed && result.trimReason) {
            // 已经裁出新增区域但没并进原图层：多半是原图层不是普通像素层
            why = '（' + explainTrimReason(result.trimReason) + '）';
          }
        }
        var message = !result ? '结果已应用。'
          : result.fallbackReason ? '结果已单独打开（' + result.fallbackReason + '）'
            : result.merged ? '已合并到原图层，只保留新增的画面。'
              // 扩图默认走这条：结果单独成层，原图层不动。要不要合并交给用户 Ctrl+E。
              : result.separate ? '已加入新图层「' + (result.layerName || 'AI 图像工坊 扩图') + '」，原图层保持不动' + why + '。'
                : result.layerId ? '结果已加入新图层，未合并回原图层' + why + '。'
                  // 连图层都没留下来时，旧文案会说「结果已在新文档中打开」——但并没有打开任何东西，
                  // 用户只会更困惑。有原因就直接说原因。
                  : result.trimReason ? '结果没有贴回画布（' + explainTrimReason(result.trimReason) + '）。'
                    : '结果已在新文档中打开。';
        // 应用成功后清空会话历史：这些批次的 capture 已经（或即将）被释放，
        // 再留在 historyList 里，navHistory 切回去点「应用」就会拿一个失效的
        // capture 去贴回；而服务端结果 10 分钟 TTL 过期后，旧 previews 也是死的。
        // 结果已经落进 PS，用户不需要再回头应用同一批。
        historyList = [];
        historyIndex = -1;
        change({ status: 'applied', capture: null, message: message, historyCount: 0, historyIndex: -1 });
        return result;
      });
    }
    function cancel() {
      if (!state.jobId || state.status !== 'running') return Promise.resolve();
      if (state.capture && host.dispose) host.dispose(state.capture);
      change({ status: 'cancelled', message: '已停止等待；云端任务可能仍在运行。' });
      return service.cancel(state.jobId);
    }
    function navHistory(delta) {
      if (historyList.length <= 1) return;
      var next = historyIndex + delta;
      if (next < 0 || next >= historyList.length) return;
      historyIndex = next;
      var cur = historyList[historyIndex];
      change({
        status: 'preview',
        previews: cur.previews,
        origin: cur.origin,
        textLayers: cur.textLayers || null,
        message: cur.message,
        capture: cur.capture,
        jobId: cur.jobId,
        historyCount: historyList.length,
        historyIndex: historyIndex
      });
    }
    function historySnapshot() {
      var cur = historyList[historyIndex];
      return cur && cur.snapshot ? Object.assign({}, cur.snapshot) : null;
    }
    function dispose() { if (state.capture && host.dispose) host.dispose(state.capture); change({ capture: null }); }
    function clearLocalResult() {
      if (['preparing', 'submitting', 'running'].indexOf(state.status) >= 0) return;
      if (!state.groupRenameItems.length && !state.artboardItems.length && !state.layerCopyItems.length && state.status === 'idle' && !state.message && !state.errorCode) return;
      change({
        status: 'idle',
        message: '',
        errorCode: '',
        groupRenameItems: [],
        groupRenameDryRun: false,
        artboardItems: [],
        artboardDryRun: false,
        layerCopyItems: [],
        layerCopyDryRun: false
      });
    }
    return { state: function () { return Object.assign({}, state); }, setMode: function (mode) { change({ mode: mode, scalesDerived: false, groupRenameItems: [], groupRenameDryRun: false, artboardItems: [], artboardDryRun: false, layerCopyItems: [], layerCopyDryRun: false }); }, clearLocalResult: clearLocalResult, run: run, accept: accept, cancel: cancel, dispose: dispose, navHistory: navHistory, historySnapshot: historySnapshot };
  }

  function planLayerCopies(docInfo, options) {
    var opts = options || {};
    var sources = Array.isArray(docInfo && docInfo.sources) ? docInfo.sources : [];
    var targets = Array.isArray(docInfo && docInfo.targets) ? docInfo.targets : [];
    if (!sources.length) {
      throw issue('NO_SOURCE', '已拾取的源图层不存在或未选中，请重新拾取。');
    }
    var scope = ['artboards', 'groups'].indexOf(opts.scope) >= 0 ? opts.scope : 'auto';
    var place = ['below', 'top', 'bottom'].indexOf(opts.place) >= 0 ? opts.place : 'above';
    var refLayer = opts.refLayer && typeof opts.refLayer === 'object' ? opts.refLayer : null;
    var matchMode = ['name', 'contains', 'index', 'reverse_index', 'name_then_index'].indexOf(opts.matchMode) >= 0 ? opts.matchMode : 'name_then_index';
    var nameRule = opts.nameRule === 'exact' ? 'exact' : 'base';
    var missingPolicy = ['skip', 'top', 'bottom', 'index_fallback'].indexOf(opts.missingPolicy) >= 0
      ? opts.missingPolicy
      : (matchMode === 'name_then_index' ? 'index_fallback' : 'skip');
    var refKeyword = String(opts.refKeyword === undefined ? '' : opts.refKeyword).replace(/^\s+|\s+$/g, '');
    var refKind = ['group', 'smartObject', 'normal'].indexOf(opts.refKind) >= 0 ? opts.refKind : 'any';
    var refIndex = opts.refIndex !== undefined ? Math.max(1, Math.floor(Number(opts.refIndex) || 1)) : null;
    var refDepth = opts.refDepth === 'any' ? 'any' : 'direct';
    var coordMode = ['container_rel', 'keep'].indexOf(opts.coordMode) >= 0 ? opts.coordMode : 'artboard_rel';
    var independentSO = !!opts.independentSO;
    var stripCopy = opts.stripCopy !== false;
    var skipSourceHome = opts.skipSourceHome !== false;

    var sourceIdSet = {};
    var sourceDescendantSet = {};
    var sourceHomeSet = {};
    var i, j, k;
    for (i = 0; i < sources.length; i++) {
      var s = sources[i];
      if (!s) continue;
      sourceIdSet[String(s.id)] = true;
      if (s.parentContainerId !== undefined && s.parentContainerId !== null) sourceHomeSet[String(s.parentContainerId)] = true;
      if (s.parentArtboardId !== undefined && s.parentArtboardId !== null) sourceHomeSet[String(s.parentArtboardId)] = true;
      if (Array.isArray(s.descendantIds)) {
        for (j = 0; j < s.descendantIds.length; j++) {
          sourceDescendantSet[String(s.descendantIds[j])] = true;
        }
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
      if (tg.selected && !sourceIdSet[String(tg.id)] && !sourceDescendantSet[String(tg.id)]) {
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
      if (refLayer && Array.isArray(refLayer.indexPath) && refLayer.indexPath.length) {
        var pathKey = refLayer.indexPath.join('.');
        for (var c = 0; c < children.length; c++) {
          if (Array.isArray(children[c].indexPath) && children[c].indexPath.join('.') === pathKey) {
            return { child: children[c], matchedBy: 'index' };
          }
        }
      }
      var fi = refLayer && refLayer.flatIndex !== undefined ? Math.max(0, Math.floor(Number(refLayer.flatIndex || 0))) : 0;
      if (fi < children.length) return { child: children[fi], matchedBy: 'index' };
      if (missingPolicy === 'index_fallback' && children.length) return { child: children[children.length - 1], matchedBy: 'index' };
      return { error: 'no_ref', note: '层序超出（仅 ' + children.length + ' 层）' };
    }

    function findRefChild(target) {
      var children = Array.isArray(target.children) ? target.children : [];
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
          var baseRef = stripCopySuffix(targetName);
          var bestBase = null;
          var bestBaseScore = Infinity;
          for (var b2 = 0; b2 < children.length; b2++) {
            var ch2 = children[b2];
            if (stripCopySuffix(ch2.name) !== baseRef) continue;
            var dDiff2 = (!refKeyword && refLayer && refLayer.depth !== undefined) ? Math.abs((ch2.depth || 0) - refLayer.depth) : (ch2.depth || 0);
            var iDiff2 = (!refKeyword && refLayer && refLayer.flatIndex !== undefined) ? Math.abs(b2 - refLayer.flatIndex) : b2;
            var s2 = dDiff2 * 10000 + iDiff2;
            if (s2 < bestBaseScore) { bestBaseScore = s2; bestBase = ch2; }
          }
          if (bestBase) return { child: bestBase, matchedBy: 'base_name' };
        }
      }
      return { error: 'no_ref', note: '未找到「' + (nameRule === 'exact' ? targetName : (stripCopySuffix(targetName) || targetName)) + '」', missingTerm: targetName };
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
      if (sourceIdSet[tidStr] || sourceDescendantSet[tidStr]) {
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

      var children = Array.isArray(target.children) ? target.children : [];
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
              fallbackNote = '按序兜底→' + (placement === 'before' ? '插在「' : '插在「') + anchorName + (placement === 'before' ? '」上方' : '」下方');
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
  }

  return {
    createController: createController,
    stripCopySuffix: stripCopySuffix,
    stripGroupPrefix: stripGroupPrefix,
    formatGroupPrefix: formatGroupPrefix,
    planGroupRenames: planGroupRenames,
    planWrapLayerGroups: planWrapLayerGroups,
    planSmartObjects: planSmartObjects,
    planArtboards: planArtboards,
    planLayerCopies: planLayerCopies
  };
}));
