'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cepRoot = path.resolve(__dirname, '..');
const bridgePath = path.join(cepRoot, 'jsx', 'bridge.jsx');
const hostPath = path.join(cepRoot, 'js', 'host.js');

const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
const hostSrc = fs.readFileSync(hostPath, 'utf8');

/**
 * 剥离注释与字符串字面量，仅保留真实代码骨架做 ES3 语法红线检测（避免中文提示词误触发）。
 */
function stripCommentsAndStrings(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += quote;
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === '\\') i += 2;
        else i++;
      }
      out += quote;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function extractBody(src, anchor) {
  const idx = src.indexOf(anchor);
  assert.ok(idx >= 0, '未找到符号: ' + anchor);
  const rest = src.slice(idx);
  const endMatch = rest.match(/\nStudio\.[A-Za-z0-9_]+\s*=/);
  return endMatch ? rest.slice(0, endMatch.index) : rest;
}

test('bridge.jsx 严格遵守 ExtendScript ES3 语法红线（防止 PS 2018~2025 报解析错误）', () => {
  const clean = stripCommentsAndStrings(bridgeSrc);
  const banned = [
    [/\b(?:let|const|class)\s+[A-Za-z_$]/, 'ExtendScript 不支持 let / const / class 声明，请使用 var'],
    [/=>/, 'ExtendScript 不支持箭头函数 =>，请使用 function () {}'],
    [/`/, 'ExtendScript 不支持模板字符串反引号'],
    [/\.\.\.[A-Za-z_$]/, 'ExtendScript 不支持展开运算符 ...'],
    [/\.includes\s*\(/, 'ExtendScript ES3 无 Array/String.prototype.includes，请用 indexOf >= 0'],
    [/\bObject\.(?:assign|entries|values)\s*\(/, 'ExtendScript ES3 无 Object.assign/entries/values']
  ];
  for (const [re, msg] of banned) {
    assert.equal(re.test(clean), false, msg);
  }
});

test('bridge.jsx 遵守 PS CC 2018 容器/画板兼容红线（防占位错位、防松散自动嵌套、防无 parentLayerID 失灵）', () => {
  const clean = stripCommentsAndStrings(bridgeSrc);

  // 1. 全文件禁用 DOM ElementPlacement.INSIDE（PS 已知 Error 1220）
  assert.equal(/ElementPlacement\.INSIDE\b/.test(clean), false,
    'Photoshop DOM 中禁止直接传 ElementPlacement.INSIDE（易触发 Illegal Argument）');

  // 2. 容器移入子层与置顶插入必须优先走 artLayers.add 占位层 + PLACEBEFORE，不能直接把空画板当 PLACEATBEGINNING 唯一路径
  const moveChildrenFn = extractBody(bridgeSrc, 'Studio._moveChildrenIntoContainer =');
  assert.match(moveChildrenFn, /artLayers\.add\s*\(/,
    'Studio._moveChildrenIntoContainer 必须保留临时占位层主路径以兼容 CC 2018');
  assert.match(moveChildrenFn, /PLACEBEFORE/,
    'Studio._moveChildrenIntoContainer 必须通过占位层 PLACEBEFORE 移入子层');

  const moveTopFn = extractBody(bridgeSrc, 'Studio._moveLayerIntoContainerTop =');
  assert.match(moveTopFn, /PLACEBEFORE[\s\S]*artLayers\.add\s*\(|artLayers\.add\s*\([\s\S]*PLACEBEFORE/,
    'Studio._moveLayerIntoContainerTop 必须走占位层 PLACEBEFORE 兼容 CC 2018');

  const applyLayerCopiesFn = extractBody(bridgeSrc, 'Studio._applyPendingLayerCopies =');
  assert.match(applyLayerCopiesFn, /_moveLayerIntoContainerTop/,
    'Studio._applyPendingLayerCopies 置顶插入必须复用 Studio._moveLayerIntoContainerTop');

  // 3. AM 选中画板/分组容器禁止混用 DOM doc.activeLayer = ...（防 PS 2020 重新弹开刚折叠的首画板）
  const selectContainersFn = extractBody(bridgeSrc, 'Studio._selectContainerIds =');
  const amSectionIdx = selectContainersFn.indexOf('idSelect');
  assert.ok(amSectionIdx > 0);
  const amSection = selectContainersFn.slice(amSectionIdx);
  assert.equal(/doc\.activeLayer\s*=/.test(amSection), false,
    'Studio._selectContainerIds 的 AM 分支禁止调用 doc.activeLayer = container（会弹开折叠画板）');

  // 4. 收起容器函数必须保留 collapseAllGroupsEvent 兜底（CC 2018 / PS 2020 不支持 set layerSectionExpanded=false）
  const collapseFn = extractBody(bridgeSrc, 'Studio._collapseLayerContainers =');
  assert.match(collapseFn, /collapseAllGroupsEvent/,
    'Studio._collapseLayerContainers 必须保留 collapseAllGroupsEvent 兜底');

  // 5. 定点复制必须显式判断 parentId !== null（CC 2018 无 parentLayerID 时不能跳过树形回溯）
  const gatherFn = extractBody(bridgeSrc, 'Studio._gatherLayerCopyDocInfo =');
  assert.match(gatherFn, /qInfo\s*&&\s*qInfo\.parentId\s*!==\s*null/,
    'Studio._gatherLayerCopyDocInfo 必须校验 parentId !== null，兼容缺失 parentLayerID 的 CC 2018');

  // 6. convert 必须两阶段执行：先在松散状态下通过 _translateLayerExactPx 就位再建画板，绝不在建好 newAb 后平移 newAb 或用 AM move(offset) 移出画板；arrange 需校对并补齐 _editArtboardProps
  const applyArtboardsFn = extractBody(bridgeSrc, 'Studio._applyPendingArtboards =');
  assert.equal(/_translateLayerPx\s*\(\s*newAb\b/.test(applyArtboardsFn), false,
    'convert 禁止在 targetRect 创建 newAb 后直接对 newAb 调用 _translateLayerPx（会导致间距二次偏移）');
  assert.equal(/_amMoveOffset/.test(applyArtboardsFn), false,
    'batchArtboards 禁止再使用易受高 DPI 放大及自动嵌套踢出影响的 AM move(offset)');
  assert.match(applyArtboardsFn, /_translateLayerExactPx\s*\(\s*preLayer\b/,
    'convert 阶段一必须先通过 _translateLayerExactPx 在松散状态下就位所有目标组并自校准');
  assert.match(applyArtboardsFn, /newAb\.move\s*\([\s\S]*_moveChildrenIntoContainer\s*\(\s*layer\s*,\s*newAb\s*\)/,
    'convert 阶段二必须先将空画板 newAb 移到目标栈位，再调用 _moveChildrenIntoContainer 搬入子层');
  assert.match(moveChildrenFn, /_isLayerInsideContainer/,
    'Studio._moveChildrenIntoContainer 必须校验占位层 dummy 是否真的落在目标容器内');
  assert.match(applyArtboardsFn, /it\.op === 'arrange'[\s\S]*_editArtboardProps/,
    'arrange 分支在平移画板后必须校对并在未同步时补发 _editArtboardProps 锁定目标框');
  const createAbFn = extractBody(bridgeSrc, 'Studio._createArtboardDesc =');
  const editAbFn = extractBody(bridgeSrc, 'Studio._editArtboardProps =');
  assert.equal(/Studio\._editArtboardProps\s*\(\s*rect\b/.test(createAbFn), false,
    '_createArtboardDesc 禁止把刚 Mk 好的画板矩形再送进含 changeSizes 的 _editArtboardProps（CC 2018 会塌缩成 0×0，见坑 #48）');
  assert.match(editAbFn, /runEdit\s*\(\s*false\s*\)[\s\S]*_artboardRectOf/,
    '_editArtboardProps 必须先不带 changeSizes 更新画板并核对 _artboardRectOf 防止 CC 2018 塌缩（坑 #48）');
  const boundsRectFn = extractBody(bridgeSrc, 'Studio._boundsRectOf =');
  const unionChildFn = extractBody(bridgeSrc, 'Studio._unionChildBounds =');
  assert.match(boundsRectFn, /_isArtboardLayer\s*\(\s*layer\s*\)[\s\S]*_unionChildBounds[\s\S]*_amBoundsRectOf/,
    'Studio._boundsRectOf 对非画板 LayerSet 必须优先走 _unionChildBounds 真实子层并集，不能先采信滞后的组级 AM bounds（坑 #49）');
  assert.match(unionChildFn, /includeHidden/,
    'Studio._unionChildBounds 必须支持全隐藏分组的 includeHidden 兜底扫描');
  const rectsMatchFn = extractBody(bridgeSrc, 'Studio._rectsMatch =');
  assert.equal(/tol\s*\|\|\s*1/.test(rectsMatchFn), false,
    'Studio._rectsMatch 禁止用 tol || 1（会把 tol=0 误算成 1 导致 arrange 漏校 1px 误差，见坑 #50）');
  assert.match(applyArtboardsFn, /it\.op === 'ungroup'[\s\S]*_moveChildrenIntoContainer\s*\(\s*layer\s*,\s*grp\s*,\s*true\s*\)/,
    'ungroup 必须传 removeEmptySrc=true 在删 dummy 前先删除空画板（防 CC 2018 吸回底图，见坑 #50）');

  // 7. 批处理入口统一锁定 Pixels 标尺单位并在 finally 还原、使用 suspendHistory + DialogModes.NO
  for (const entry of ['Studio.batchArtboards =', 'Studio.copyLayersToTargets =', 'Studio.applyTextLayers =']) {
    const body = extractBody(bridgeSrc, entry);
    assert.match(body, /Units\.PIXELS/, entry + ' 必须临时固定 Units.PIXELS');
    assert.match(body, /finally[\s\S]*rulerUnits\s*=\s*prevRuler/, entry + ' 必须在 finally 还原 rulerUnits');
  }
  for (const batchEntry of ['Studio.renameLayerGroups =', 'Studio.batchArtboards =', 'Studio.copyLayersToTargets =']) {
    const body = extractBody(bridgeSrc, batchEntry);
    assert.match(body, /suspendHistory/, batchEntry + ' 必须支持 doc.suspendHistory 单步撤销');
    assert.match(body, /DialogModes\.NO/, batchEntry + ' 必须静默弹窗 DialogModes.NO');
  }
});

test('hosts/cep/js/host.js 的 scriptCall 白名单必须覆盖全部本地批处理桥接方法', () => {
  const required = [
    'inspect', 'capture', 'captureLayerRef', 'apply', 'applyLayers', 'applyTextLayers', 'openSeparate',
    'renameLayerGroups', 'batchArtboards', 'pickLayerCopySources', 'scanLayerCopyTargets', 'copyLayersToTargets'
  ];
  for (const method of required) {
    assert.ok(hostSrc.includes(method), 'host.js scriptCall 白名单缺少 ' + method);
    assert.ok(bridgeSrc.includes('Studio.' + method + ' ='), 'bridge.jsx 缺少方法 Studio.' + method);
  }
});
