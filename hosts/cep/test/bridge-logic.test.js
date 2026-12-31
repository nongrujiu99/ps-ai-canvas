const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function bridge() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  const context = vm.createContext({});
  vm.runInContext(source, context);
  return context.Studio;
}

test('legacy bridge crops a large document around a small selection', () => {
  const area = bridge().workArea({ width: 10000, height: 8000, selectionBounds: { left: 6000, top: 4000, right: 6200, bottom: 4200 } });
  assert.equal(area.right - area.left, 712);
  assert.equal(area.bottom - area.top, 712);
  assert.ok(area.left <= 6000 && area.right >= 6200);
});

test('expandLayoutTolerant absorbs the 16px quantization into the right edge', () => {
  // 模型把输出宽量化到 16 的倍数：请求 1200*1.168≈1402，实际返回 1392
  const snapshot = { width: 1200, height: 800, scales: { left: 1, right: 1.168, top: 1, bottom: 1 } };
  const layout = bridge().expandLayoutTolerant(snapshot, 1392, 800);
  assert.deepEqual(JSON.parse(JSON.stringify(layout)), { left: 0, right: 192, top: 0, bottom: 0 });
  // 输出比画布还小 → 无法扩画布，交给「缩放贴合」那条路
  assert.equal(bridge().expandLayoutTolerant(snapshot, 1100, 800), null);
});

test('innerRect recovers the original photo area from right-side expansion scales', () => {
  // 画布 1152 宽，照片占左侧 906 px，只向右扩（right = 1152 / 906）
  const rect = bridge().innerRect({ width: 1152, height: 1136 }, { top: 1, right: 1152 / 906, bottom: 1, left: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(rect)), { left: 0, top: 0, right: 906, bottom: 1136 });
});

test('innerRect handles expansion on both sides', () => {
  // 左右各扩 25%：原图 768 宽，居中，left = 192
  const rect = bridge().innerRect({ width: 1152, height: 800 }, { top: 1, right: 1.25, bottom: 1, left: 1.25 });
  assert.deepEqual(JSON.parse(JSON.stringify(rect)), { left: 192, top: 0, right: 960, bottom: 800 });
});

test('innerRect refuses implausible scales', () => {
  // 比例全为 1 = 没有扩张，原图就是整张画布
  assert.deepEqual(JSON.parse(JSON.stringify(bridge().innerRect({ width: 1000, height: 1000 }, { top: 1, right: 1, bottom: 1, left: 1 }))), { left: 0, top: 0, right: 1000, bottom: 1000 });
  // 反解出来比画布还大 → 比例不可信，拒绝
  assert.equal(bridge().innerRect({ width: 1000, height: 1000 }, { top: 1, right: 0.5, bottom: 1, left: 1 }), null);
  assert.equal(bridge().innerRect({ width: 1000, height: 1000 }, null), null);
});

// 以下三个测试锁住「扩图落回原图层」的几何计算。
// 之所以不用「选区 + 清除/蒙版」而改成条带裁切：PS CC 2018 中文版上
// Dlt / Mk 两条 ActionManager 命令会报「该功能不在这个版本的 Photoshop 中使用」。
test('resolveInner prefers the layer bounds Photoshop itself reports', () => {
  const snapshot = {
    width: 2048, height: 2560,
    layerBounds: { left: 0, top: 0, right: 2048, bottom: 2560 },
    scales: { top: 1, right: 1.501, bottom: 1, left: 1 }
  };
  const inner = bridge().resolveInner(snapshot, { width: 3074, height: 2560 }, null);
  assert.deepEqual(JSON.parse(JSON.stringify(inner)), { left: 0, top: 0, right: 2048, bottom: 2560 });
});

test('resolveInner falls back to scales when the layer covers the whole canvas', () => {
  const snapshot = {
    width: 1000, height: 1000,
    // 图层铺满画布 → 它不是「原照片」，这个范围信不过
    layerBounds: { left: 0, top: 0, right: 1000, bottom: 1000 },
    scales: { top: 1, right: 1.5, bottom: 1, left: 1 }
  };
  const inner = bridge().resolveInner(snapshot, { width: 1500, height: 1000 }, null);
  assert.deepEqual(JSON.parse(JSON.stringify(inner)), { left: 0, top: 0, right: 1000, bottom: 1000 });
});

test('newStrips keeps only the expanded border, with 1px overlap into the photo', () => {
  // 只向右边扩：唯一条带 = 照片右边界往内让 1px 到画布右边缘
  const frame = { width: 3074, height: 2560 };
  const strips = bridge().newStrips(frame, { left: 0, top: 0, right: 2048, bottom: 2560 });
  assert.deepEqual(JSON.parse(JSON.stringify(strips)), [{ left: 2047, top: 0, right: 3074, bottom: 2560 }]);
  // 没有扩张 → 一条条带都没有，调用方据此判断「无需裁切」
  assert.equal(bridge().newStrips(frame, { left: 0, top: 0, right: 3074, bottom: 2560 }).length, 0);
  // 四边都扩 → 4 条，且都落在画布内
  const four = JSON.parse(JSON.stringify(bridge().newStrips({ width: 840, height: 580 }, { left: 100, top: 50, right: 700, bottom: 450 })));
  assert.equal(four.length, 4);
  four.forEach((r) => {
    assert.ok(r.left >= 0 && r.top >= 0 && r.right <= 840 && r.bottom <= 580);
    assert.ok(r.right - r.left >= 1 && r.bottom - r.top >= 1);
  });
});

test('a result sized far off the canvas is rejected instead of being stretched onto it', () => {
  // 服务端约定返回「画布尺寸 + 只有新增区有像素」的图。尺寸差一截说明它没按约定来，
  // 硬拉伸只会得到一张变形的画面——宁可报错让结果单独打开，也不要贴一张糊图上去。
  const Studio = bridge();
  const far = { width: { as: () => 700 }, height: { as: () => 800 } };
  assert.throws(() => Studio.fitSourceToFrame(far, { width: 1000, height: 800 }), /尺寸/);
});

// ---- 扩图落位的假 DOM ----
// 这一段模拟 Photoshop 的对象模型，只实现 applyExpand 真正会碰的那几个成员。
// 目的：把「合并后扩图区整片透明」这类只在真机上才暴露的问题提前锁住。
// 关键点是 bounds——它是唯一能判断「像素实际落在哪里」的信号，所以假 DOM 让它严格
// 反映图层内容（而不是图层矩形），跟 PS 对普通像素图层的行为一致。

function uv(px) { return { as: () => px }; }

function fakeBridge(options) {
  const opts = options || {};
  const placement = opts.placement || { x: 0, y: 0 };
  const mergeBehaviour = opts.merge || 'ok';
  const translateEnabled = opts.translate !== false;
  const sandbox = {};
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  vm.runInContext(source, context);
  // ExtendScript 的全局在这一步注入：bridge.jsx 只在函数体里引用它们，
  // 所以先加载脚本、后补全局是可以的。
  // ExtendScript 里 UnitValue 既支持 new 也支持当函数调用，这里两种都伺候。
  context.UnitValue = function UnitValue(value) {
    if (!(this instanceof UnitValue)) return { value: value };
    this.value = value;
  };
  context.ElementPlacement = { PLACEATBEGINNING: 'beginning', PLACEBEFORE: 'before' };
  context.app = { activeDocument: null };
  let nextId = 1;

  function makeLayer(doc, content) {
    return {
      id: nextId++,
      typename: 'ArtLayer',
      kind: 1,
      parent: doc,
      name: '',
      content: { left: content.left, top: content.top, width: content.width, height: content.height },
      get bounds() {
        const c = this.content;
        return [uv(c.left), uv(c.top), uv(c.left + c.width), uv(c.top + c.height)];
      },
      translate(dx, dy) {
        if (!translateEnabled) return;
        this.content.left += dx.value;
        this.content.top += dy.value;
      },
      duplicate(target, where) {
        const copy = makeLayer(target, { left: placement.x, top: placement.y, width: this.content.width, height: this.content.height });
        if (where === 'beginning') target.layers.unshift(copy); else target.layers.push(copy);
        target.activeLayer = copy;
        return copy;
      },
      move(reference, where) {
        const arr = doc.layers;
        const from = arr.indexOf(this);
        if (from >= 0) arr.splice(from, 1);
        const to = arr.indexOf(reference);
        arr.splice(where === 'before' ? to : to + 1, 0, this);
      },
      merge() {
        const arr = doc.layers;
        const index = arr.indexOf(this);
        const below = arr[index + 1];
        arr.splice(index, 1);
        if (!below) return;
        doc.activeLayer = below;
        // 'lost'：PS 报告合并成功，但像素没真的并进去——正是真机上的实际故障。
        if (mergeBehaviour === 'lost') return;
        const left = Math.min(this.content.left, below.content.left);
        const top = Math.min(this.content.top, below.content.top);
        const right = Math.max(this.content.left + this.content.width, below.content.left + below.content.width);
        const bottom = Math.max(this.content.top + this.content.height, below.content.top + below.content.height);
        below.content = { left, top, width: right - left, height: bottom - top };
      }
    };
  }

  function makeDoc() {
    return { id: nextId++, typename: 'Document', layers: [], activeLayer: null };
  }

  return { context, makeLayer, makeDoc, Studio: context.Studio };
}

// 场景：画布 2618×2560，照片占左侧 2048，结果图只有右侧 2047..2618 有像素。
function expandScene(options) {
  const opts = options || {};
  // 双向扩图（右+下）时画布更高，而且新图层的包围盒天然等于整幅画布——这条路径
  // 以前会被误判成「模型画了整张画面」，所以单独做一个场景。
  const twoSided = !!opts.twoSided;
  const frameW = 2618;
  const frameH = twoSided ? 3142 : 2560;
  const fake = fakeBridge(options);
  const target = fake.makeDoc();
  const photo = fake.makeLayer(target, { left: 0, top: 0, width: 2048, height: 2560 });
  target.layers.push(photo);
  target.activeLayer = photo;
  const result = fake.makeDoc();
  const stripLeft = (twoSided || (options && options.resultFullFrame)) ? 0 : 2047;
  const stripWidth = twoSided ? frameW : (options && options.resultFullFrame ? 2618 : 571);
  const stripHeight = twoSided ? frameH : 2560;
  const source = fake.makeLayer(result, { left: stripLeft, top: 0, width: stripWidth, height: stripHeight });
  result.layers.push(source);
  result.activeLayer = source;
  result.width = { as: () => frameW };
  result.height = { as: () => frameH };
  fake.context.app.activeDocument = target;
  const snapshot = {
    width: frameW,
    height: frameH,
    layerBounds: { left: 0, top: 0, right: 2048, bottom: 2560 },
    activeLayerId: photo.id
  };
  const out = fake.Studio.applyExpand(target, result, snapshot, { width: frameW, height: frameH }, null);
  // 失败原因走的是 Studio.trimReason 这个「全局诊断字段」，由 apply 一起带回面板，
  // 所以测试也读它，而不是读 applyExpand 的返回值。
  out.trimReason = fake.Studio.trimReason;
  return { fake, target, photo, source, out, snapshot };
}

test('stripUnion covers every expanded side', () => {
  const Studio = bridge();
  const union = Studio.stripUnion([
    { left: 0, top: 0, right: 100, bottom: 800 },
    { left: 700, top: 0, right: 800, bottom: 800 },
    { left: 100, top: 760, right: 700, bottom: 800 }
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(union)), { left: 0, top: 0, right: 800, bottom: 800 });
});

test('an expand result lands on its own layer, aligned, with the photo untouched', () => {
  // PS 把图层搬进另一个文档时，落点由它自己决定（实测会居中）。旧代码按绝对坐标平移，
  // 整块被推到画布外，扩图区一片透明，却仍然报告「已合并」。
  // 现在扩图一律独立成层：位置仍然要对，但原图层一个像素都不动。
  const { target, photo, out } = expandScene({ placement: { x: 300, y: 120 } });
  assert.equal(out.separate, true);
  assert.equal(out.merged, false, '扩图不再合并回原图层');
  assert.equal(target.layers.length, 2, '结果单独一层，原图层还在');
  assert.equal(photo.content.left, 0);
  assert.equal(photo.content.width, 2048, '原图层必须保持原样');
  assert.equal(out.layer.content.left, 2047, '新图层要摆回扩图区的位置');
  assert.equal(out.layer.content.width, 571);
  assert.equal(out.layer.name, 'AI 图像工坊 扩图');
});

test('a layer that cannot be moved into place is kept separate and flagged, not merged blindly', () => {
  // 平移不生效（锁定图层、或 PS 不认这次 translate）时，条带会停在错的位置。
  // 这时必须先把位置判出来、在名字和原因里说清楚，而不是让用户以为扩图成功了。
  const { target, out } = expandScene({ placement: { x: 300, y: 120 }, translate: false });
  assert.equal(out.merged, false);
  assert.match(out.trimReason, /^align/);
  assert.equal(target.layers.length, 2, '对不齐时结果要留在新图层上，不能丢');
  assert.match(out.layer.name, /未对齐/);
});

test('a full-frame result is kept as its own layer so it cannot overwrite the photo', () => {
  const { target, photo, out } = expandScene({ resultFullFrame: true });
  assert.equal(out.merged, false);
  assert.match(out.trimReason, /full-result/);
  assert.equal(target.layers.length, 2);
  assert.equal(photo.content.width, 2048, '原图层不能被整图覆盖');
  assert.match(out.layer.name, /整张画面/, '名字要能看出这是整图重绘');
});

// 右+下一起扩：新增区是 L 形，包围盒必然等于整幅画布（右边条带横跨全长、
// 下边条带铺满全宽）。用包围盒判「整张画面」会 100% 误报，用户看到的就是
// 「模型重写了整张画面，不只是边缘」——而实际图层里只有新增区有像素。
test('extending two sides at once is not reported as a full-frame repaint', () => {
  const { photo, out } = expandScene({ twoSided: true });
  assert.equal(out.separate, true);
  assert.equal(out.trimReason, '', 'L 形新增区不能判成整图重绘');
  assert.equal(out.layer.name, 'AI 图像工坊 扩图', '名字里不该出现「整张画面」');
  assert.equal(photo.content.width, 2048, '原图层一个像素都不动');
});

test('a genuinely full-frame result in a two-sided canvas is still kept apart', () => {
  // 万一渠道真的回了整幅不透明的图，这条兜底也不能丢：它至少是独立图层，
  // 用户能一眼看出照片被盖住并删掉；只是不再谎报「模型重绘」。
  const { target, photo, out } = expandScene({ twoSided: true });
  assert.equal(target.layers.length, 2);
  assert.equal(out.layer.content.left, 0);
  assert.equal(photo.content.width, 2048);
});

// 11 月 13 日的现场：活动层停在底部那条 285 高的透明带上。
// 比例来自画布透明边（scalesDerived），反解出的矩形是 {0,0,2048,2560}；
// 而图层范围是 {0,2559,2048,2844}——一个只落在画面底部的条带。
// 旧逻辑无条件信图层范围，于是「新增区」被算成那条带子，结果贴到了画布外面：
// 面板说「已合并」，画布上却什么都看不见。
test('resolveInner ignores a layer bounds that is just the transparent strip', () => {
  const snapshot = {
    width: 2048, height: 2844,
    layerBounds: { left: 0, top: 2559, right: 2048, bottom: 2844 },
    scales: { top: 1, right: 1, bottom: 1.111, left: 1 },
    scalesDerived: true
  };
  const inner = bridge().resolveInner(snapshot, { width: 2048, height: 2844 }, null);
  assert.deepEqual(JSON.parse(JSON.stringify(inner)), { left: 0, top: 0, right: 2048, bottom: 2560 });
});

test('resolveInner still prefers the layer bounds when both agree', () => {
  // 两者一致（差 6px 以内）时用 Photoshop 的：它不受半透明描边影响，更准。
  const snapshot = {
    width: 2048, height: 2560,
    layerBounds: { left: 0, top: 0, right: 2042, bottom: 2560 },
    scales: { top: 1, right: 1, bottom: 1.111, left: 1 },
    scalesDerived: true
  };
  const inner = bridge().resolveInner(snapshot, { width: 2048, height: 2844 }, null);
  assert.deepEqual(JSON.parse(JSON.stringify(inner)), { left: 0, top: 0, right: 2042, bottom: 2560 });
});

// ── applyLayers：拆层一次成 N 个图层（T12）─────────────────────────────────
// 这个函数最怕两件事：① 只铺了前几层就报错，留下半个图层栈；
// ② 每层各记一条历史，用户要按 N 次撤销。所以它必须在一个 try 里做完，
// 失败时把已经建的层删干净。这里用一个最小的 PS 假对象验这两条。
function layersBridge(overrides) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  const opened = [];
  const made = [];
  // 每次 duplicate 时「来源文档是不是前台」。真实 PS 只认前台文档当来源，
  // 这个数组就是给那条规则留证据。
  const frontmost = [];
  // 改名发生在哪一版前台 —— 真实 PS 要求「图层所属的文档」在前台才能改属性，
  // 这里记下来当断言，而不是只靠「没报错」。
  const namedWhile = [];
  function makeDoc(id, width, height) {
    const doc = {
      id, width: { as: () => width }, height: { as: () => height },
      mode: 'RGB', bitsPerChannel: 'EIGHT',
      selection: { bounds: null },
      activeLayer: { id: 10 + id, bounds: null, duplicate: null },
      activeHistoryState: { id: 500 + id },
      close() {
        if (doc.closed) return;
        doc.closed = true;
        fakeApp.documents = fakeApp.documents.filter((d) => d !== doc);
        // 关掉前台文档后 PS 会自己另挑一个激活，不挑就不对了。
        if (fakeApp.activeDocument === doc) fakeApp.activeDocument = fakeApp.documents[0] || null;
      }
    };
    doc.activeLayer.duplicate = (target) => {
      // 真实 PS 的硬规则：跨文档复制图层时，**来源文档必须是最前面的文档**，
      // 否则抛「您只能从最前面的文档复制图层。」。假对象一开始不模拟这条，
      // 于是「先把 target 切回前台再 duplicate」这种写法在测试里全绿、真机必挂
      // （2026-12-11 的分层就是这么炸的）。这里补上，让它成为可回归的断言。
      if (fakeApp.activeDocument !== doc) throw new Error('您只能从最前面的文档复制图层。');
      frontmost.push(doc.id);
      const layer = {
        id: 900 + made.length,
        remove() { layer.removed = true; }
      };
      // 第二条真机规则（同一天第二次撞）：给图层改名要求「这层所在的文档」在前台。
      // 上一版 `name` 是普通属性，写进去永远成功，于是 applyLayers 漏了
      // 「duplicate 之后立刻切回 target」这一行，测试全绿、真机报
      // 「请求的动作要求目标文档是最前面的文档。」并且一层都留不下。
      Object.defineProperty(layer, 'name', {
        get() { return layer._name || ''; },
        set(value) {
          if (fakeApp.activeDocument !== target) throw new Error('请求的动作要求目标文档是最前面的文档。');
          layer._name = value;
          namedWhile.push({ layerId: layer.id, frontmost: target.id });
        }
      });
      made.push(layer);
      target.layers.push(layer);
      return layer;
    };
    return doc;
  }
  const target = makeDoc(1, 1024, 1024);
  target.layers = [];
  const fakeApp = {
    documents: [target],
    activeDocument: target,
    open(file) {
      const doc = makeDoc(Number(String(file).replace(/\D/g, '')) || 2, overrides && overrides.width ? overrides.width : 1024, 1024);
      opened.push(doc);
      fakeApp.activeDocument = doc;
      return doc;
    }
  };
  const context = vm.createContext({
    app: fakeApp,
    File: (p) => ({ exists: !(overrides && overrides.missing === p), fsName: p }),
    ElementPlacement: { PLACEATBEGINNING: 'beginning' },
    SaveOptions: { DONOTSAVECHANGES: 'no' }
  });
  vm.runInContext(source, context);
  return { Studio: context.Studio, target, made, opened, fakeApp, frontmost, namedWhile };
}

test('applyLayers 把 N 张结果铺成 N 个带序号的图层', () => {
  const { Studio, target, made } = layersBridge();
  const started = { documentId: 1, width: 1024, height: 1024 };
  const result = JSON.parse(Studio.applyLayers(['/tmp/l1.png', '/tmp/l2.png', '/tmp/l3.png'], started));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.value.layers.length, 3);
  assert.deepEqual(result.value.layers.map((l) => l.layerName), [
    'AI 图像工坊 分层 1', 'AI 图像工坊 分层 2', 'AI 图像工坊 分层 3'
  ]);
  assert.equal(result.value.separate, true, '拆层和扩图一样必须单独成层，绝不并进原图层');
  assert.equal(made.length, 3);
  assert.equal(target.layers.length, 3, '三层都要真的落进目标文档');
});

// 真机 2026-12-11：`app.activeDocument = target;` 写在 duplicate 之前，PS 直接回
// 「您只能从最前面的文档复制图层。」——一层都没铺上，面板只显示一句英文以外的报错。
// 假对象里补了同一条规则，所以这条用例同时保证「不切前台」和「切了会红」。
test('每一层都在来源文档仍是前台时复制，不预先切走 activeDocument', () => {
  const { Studio, frontmost } = layersBridge();
  const result = JSON.parse(Studio.applyLayers(['/tmp/l1.png', '/tmp/l2.png'], { documentId: 1, width: 1024, height: 1024 }));
  assert.equal(result.ok, true, result.message);
  assert.equal(frontmost.length, 2, '两次复制都该真的走到 duplicate');
});

// 真机 2026-12-11 第二次撞（第 657 行）：duplicate 之后没切回 target 就改名，
// PS 回「请求的动作要求目标文档是最前面的文档。」；catch 里回退历史把刚铺的层一起
// 清掉，用户看到的只有「应用后没有图层」。这条用例把「改名时前台是 target」钉死。
test('每层改名都发生在 target 回到前台之后', () => {
  const { Studio, namedWhile, target } = layersBridge();
  const result = JSON.parse(Studio.applyLayers(['/tmp/l1.png', '/tmp/l2.png', '/tmp/l3.png'], { documentId: 1, width: 1024, height: 1024 }));
  assert.equal(result.ok, true, result.message);
  assert.equal(namedWhile.length, 3);
  assert.deepEqual(namedWhile.map((n) => n.frontmost), [target.id, target.id, target.id]);
});

// 切了文档再点应用是另一个错误，不该和「改了画布大小」共用一句话：
// 挤在一起时用户会去量画布，而真正的问题是「这不是那个文档」。
test('结果属于另一个文档时，报错点名文档而不是尺寸', () => {
  const { Studio } = layersBridge();
  const result = JSON.parse(Studio.applyLayers(['/tmp/l1.png'], { documentId: 99, width: 1024, height: 1024 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STALE_DOCUMENT');
  assert.match(result.message, /另一个文档/);
});

test('applyLayers 中途失败时把已建的层删干净，不留半个图层栈', () => {
  const { Studio, made, target } = layersBridge({ missing: '/tmp/l2.png' });
  const result = JSON.parse(Studio.applyLayers(['/tmp/l1.png', '/tmp/l2.png', '/tmp/l3.png'], { documentId: 1, width: 1024, height: 1024 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RESULT_MISSING');
  assert.equal(made.filter((layer) => !layer.removed).length, 0, '已经建好的第一层必须被删掉');
  assert.equal(target.layers.filter((layer) => !layer.removed).length, 0);
});

test('applyLayers 拒绝尺寸不一致的那一层，而不是把它拉伸铺满', () => {
  const { Studio, made, target } = layersBridge({ width: 2048 });
  const result = JSON.parse(Studio.applyLayers(['/tmp/l1.png'], { documentId: 1, width: 1024, height: 1024 }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RESULT_SIZE');
  assert.equal(made.length, 0);
  assert.equal(target.layers.length, 0);
});

test('renameLayerGroups 按顺序加前缀、支持撤销合并、跳过锁定组且支持 active/nested 范围', () => {
  const sandbox = {
    JSON,
    app: null,
    DocumentMode: { RGB: 'RGB', CMYK: 'CMYK' },
    BitsPerChannelType: { EIGHT: 'EIGHT' }
  };
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  vm.runInContext(source, context);

  const mkGroup = (id, name, extra = {}) => ({
    id,
    name,
    typename: 'LayerSet',
    allLocked: !!extra.locked,
    layerSets: extra.children || [],
    parent: extra.parent || null
  });
  const sub1 = mkGroup(11, '标题');
  const sub2 = mkGroup(12, '背景');
  const g1 = mkGroup(1, '首屏', { children: [sub1, sub2] });
  sub1.parent = g1; sub2.parent = g1;
  const g2 = mkGroup(2, '01_卖点');
  const g3 = mkGroup(3, '水印（已锁）', { locked: true });
  const g4 = mkGroup(4, '2026新品');
  let historyCalls = 0;
  const doc = {
    id: 9,
    mode: 'CMYK',
    layerSets: [g1, g2, g3, g4],
    activeLayer: sub1,
    suspendHistory(_title, code) {
      historyCalls++;
      vm.runInContext(code, context);
    }
  };
  sandbox.app = { documents: [doc], activeDocument: doc };

  // 1) dryRun 不写 name，不记历史
  const preview = JSON.parse(context.Studio.renameLayerGroups({ scope: 'top', direction: 'top_down', format: 'underscore', digits: 'auto', startIndex: 1, stripExisting: true, dryRun: true }));
  assert.equal(preview.ok, true);
  assert.equal(preview.value.renamed, 3);
  assert.equal(preview.value.skippedLocked, 1);
  assert.equal(historyCalls, 0);
  assert.equal(g1.name, '首屏');

  // 2) 实际重命名：1 次 suspendHistory，跳过锁定组，不误伤 2026新品，清除旧前缀 01_
  const applied = JSON.parse(context.Studio.renameLayerGroups({ scope: 'top', direction: 'top_down', format: 'underscore', digits: 'auto', startIndex: 1, stripExisting: true, dryRun: false }));
  assert.equal(applied.ok, true);
  assert.equal(historyCalls, 1);
  assert.equal(g1.name, '01_首屏');
  assert.equal(g2.name, '02_卖点');
  assert.equal(g3.name, '水印（已锁）');
  assert.equal(g4.name, '03_2026新品');

  // 3) 再次无改动重命名不产生冗余历史记录
  const noop = JSON.parse(context.Studio.renameLayerGroups({ scope: 'top', direction: 'top_down', format: 'underscore', digits: 'auto', startIndex: 1, stripExisting: true, dryRun: false }));
  assert.equal(noop.value.renamed, 0);
  assert.equal(historyCalls, 1);

  // 4) active 作用域能从组内子图层找到所属父图层组
  const childArt = { id: 99, typename: 'ArtLayer', parent: g1 };
  doc.activeLayer = childArt;
  const activeRes = JSON.parse(context.Studio.renameLayerGroups({ scope: 'active', direction: 'bottom_up', format: 'dot', digits: '2', startIndex: 1, stripExisting: true, dryRun: false }));
  assert.equal(activeRes.ok, true);
  assert.equal(sub2.name, '01. 背景');
  assert.equal(sub1.name, '02. 标题');

  // 5) 选中顶层普通图层时 scope=active 明确报错
  doc.activeLayer = { id: 100, typename: 'ArtLayer', parent: doc };
  const errRes = JSON.parse(context.Studio.renameLayerGroups({ scope: 'active' }));
  assert.equal(errRes.ok, false);
  assert.equal(errRes.code, 'NO_ACTIVE_GROUP');
});

test('renameLayerGroups 在存在 ActionManager 环境时对每项执行 slct(putIdentifier, MkVs=false) + setd(Ordn/Trgt, Nm)，避免 PS 2020 静默只改首层且不触发原生弹窗（坑 #35）', () => {
  let actions = [];
  const domSetCalls = [];
  const sandbox = {
    JSON,
    app: null,
    DialogModes: { NO: 'NO', ALL: 'ALL' },
    charIDToTypeID: (s) => s,
    stringIDToTypeID: (s) => s,
    ActionReference: function () {
      this.ops = [];
      this.putIdentifier = (cls, id) => this.ops.push(['putIdentifier', cls, id]);
      this.putEnumerated = (cls, type, val) => this.ops.push(['putEnumerated', cls, type, val]);
    },
    ActionDescriptor: function () {
      this.fields = {};
      this.putReference = (k, v) => { this.fields[k] = v.ops; };
      this.putBoolean = (k, v) => { this.fields[k] = v; };
      this.putString = (k, v) => { this.fields[k] = v; };
      this.putEnumerated = (k, t, v) => { this.fields[k] = [t, v]; };
      this.putObject = (k, t, d) => { this.fields[k] = { type: t, fields: d.fields }; };
    },
    executeAction: (id, desc, mode) => {
      actions.push({ id, fields: desc.fields, mode });
    }
  };
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  vm.runInContext(source, context);

  assert.equal(context.Studio.stripGroupPrefix('36_001_AI 图像工坊 提字分层'), 'AI 图像工坊 提字分层');
  assert.equal(context.Studio.stripGroupPrefix('2026新品'), '2026新品');

  const mkGroup = (id, rawName) => {
    let curName = rawName;
    return {
      id,
      typename: 'LayerSet',
      allLocked: false,
      layerSets: [],
      get name() { return curName; },
      set name(v) { domSetCalls.push({ id, v }); curName = v; }
    };
  };
  const g1 = mkGroup(101, '36_001_AI 图像工坊 提字分层');
  const g2 = mkGroup(102, '026_AI 图像工坊 提字分层 拷贝 23');
  const doc = {
    id: 5,
    layerSets: [g1, g2],
    suspendHistory(_title, code) { vm.runInContext(code, context); }
  };
  sandbox.app = { documents: [doc], activeDocument: doc, displayDialogs: 'ALL' };

  const res = JSON.parse(context.Studio.renameLayerGroups({ scope: 'top', direction: 'top_down', format: 'bracket', digits: 'auto', startIndex: 1, stripExisting: true, stripCopy: true, dryRun: false }));
  assert.equal(res.ok, true);
  assert.equal(res.value.renamed, 2);
  assert.equal(sandbox.app.displayDialogs, 'ALL', '执行完成后需恢复 app.displayDialogs');
  assert.equal(domSetCalls.length, 0, '存在 ActionManager 时严禁直接写 DOM LayerSet.name');
  assert.equal(actions.length, 5, '每组必须先 slct(putIdentifier, MkVs=false) 再 setd(Ordn/Trgt, Nm)，末尾取消选中');
  assert.equal(actions[0].id, 'slct');
  assert.deepEqual(actions[0].fields['null'], [['putIdentifier', 'Lyr ', 101]]);
  assert.equal(actions[0].fields['MkVs'], false);
  assert.equal(actions[0].mode, 'NO');
  assert.equal(actions[1].id, 'setd');
  assert.deepEqual(actions[1].fields['null'], [['putEnumerated', 'Lyr ', 'Ordn', 'Trgt']]);
  assert.equal(actions[1].fields['T   '].fields['Nm  '], '[01] AI 图像工坊 提字分层');
  assert.equal(actions[1].mode, 'NO');
  assert.equal(actions[2].id, 'slct');
  assert.deepEqual(actions[2].fields['null'], [['putIdentifier', 'Lyr ', 102]]);
  assert.equal(actions[3].id, 'setd');
  assert.equal(actions[3].fields['T   '].fields['Nm  '], '[02] AI 图像工坊 提字分层');
  assert.equal(actions[4].id, 'selectNoLayers');
});

test('renameLayerGroups 在 scope=all_layers 且 format=none 时可一键清除组与普通图层的「拷贝 N」后缀并跳过背景层', () => {
  const sandbox = { JSON, app: null };
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  vm.runInContext(source, context);

  const child = { id: 11, name: '图层 2 拷贝 3', typename: 'ArtLayer', allLocked: false, isBackgroundLayer: false };
  const grp = { id: 1, name: '提字分层 拷贝 24', typename: 'LayerSet', allLocked: false, isBackgroundLayer: false, layers: [child], layerSets: [] };
  const lockedChild = { id: 41, name: '锁定组内图层 拷贝', typename: 'ArtLayer', allLocked: false, isBackgroundLayer: false };
  const lockedGrp = { id: 4, name: '已锁父组 拷贝', typename: 'LayerSet', allLocked: true, layers: [lockedChild], layerSets: [] };
  const solo = { id: 2, name: 'Banner copy 2', typename: 'ArtLayer', allLocked: false, isBackgroundLayer: false };
  const bg = { id: 3, name: '背景', typename: 'ArtLayer', allLocked: true, isBackgroundLayer: true };
  let historyTitle = '';
  const doc = {
    id: 8,
    layers: [grp, solo, bg, lockedGrp],
    layerSets: [grp, lockedGrp],
    suspendHistory(title, code) { historyTitle = title; vm.runInContext(code, context); }
  };
  sandbox.app = { documents: [doc], activeDocument: doc };

  const res = JSON.parse(context.Studio.renameLayerGroups({ scope: 'all_layers', format: 'none', stripExisting: false, stripCopy: true, dryRun: false }));
  assert.equal(res.ok, true);
  assert.equal(res.value.total, 5);
  assert.equal(res.value.renamed, 3);
  assert.equal(res.value.skippedLocked, 2, '锁定父组及其子图层都应继承跳过');
  assert.equal(historyTitle, '批量清理图层名称');
  assert.equal(grp.name, '提字分层');
  assert.equal(child.name, '图层 2');
  assert.equal(solo.name, 'Banner');
  assert.equal(bg.name, '背景');
  assert.equal(lockedChild.name, '锁定组内图层 拷贝');
});

test('renameLayerGroups 在 action=rename 时支持「统一改名（后缀/前置/无序号）」与「查找替换/删除」并阻断空输入', () => {
  const sandbox = { JSON, app: null };
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  vm.runInContext(source, context);

  const g1 = { id: 1, name: 'AI 图像工坊 提字分层', typename: 'LayerSet', allLocked: false, layerSets: [] };
  const g2 = { id: 2, name: 'AI 图像工坊 提字分层 拷贝', typename: 'LayerSet', allLocked: false, layerSets: [] };
  let historyTitle = '';
  const doc = {
    id: 9,
    layers: [g1, g2],
    layerSets: [g1, g2],
    suspendHistory(title, code) { historyTitle = title; vm.runInContext(code, context); }
  };
  sandbox.app = { documents: [doc], activeDocument: doc };

  const badCustom = JSON.parse(context.Studio.renameLayerGroups({ action: 'rename', renameKind: 'custom', customName: '  ' }));
  assert.equal(badCustom.ok, false);
  assert.equal(badCustom.code, 'EMPTY_NEW_NAME');

  const badFind = JSON.parse(context.Studio.renameLayerGroups({ action: 'rename', renameKind: 'replace', findText: '' }));
  assert.equal(badFind.ok, false);
  assert.equal(badFind.code, 'EMPTY_FIND_TEXT');

  const repRes = JSON.parse(context.Studio.renameLayerGroups({
    action: 'rename', renameKind: 'replace', findText: '提字分层', replaceText: '详情页', scope: 'top', dryRun: false
  }));
  assert.equal(repRes.ok, true);
  assert.equal(historyTitle, '批量重命名图层');
  assert.equal(g1.name, 'AI 图像工坊 详情页');
  assert.equal(g2.name, 'AI 图像工坊 详情页 拷贝');

  const customRes = JSON.parse(context.Studio.renameLayerGroups({
    action: 'rename', renameKind: 'custom', customName: '主图', seqPosition: 'after',
    format: 'underscore', digits: '2', startIndex: 1, direction: 'bottom_up', scope: 'top', dryRun: false
  }));
  assert.equal(customRes.ok, true);
  assert.equal(g2.name, '主图_01');
  assert.equal(g1.name, '主图_02');
});

test('batchArtboards 支持多选分组转画板、按组内底图/背景定尺寸、100px 网格排列、单步历史记录与画板转回分组', () => {
  const sandbox = {
    JSON,
    app: null,
    UnitValue: (v) => ({ value: v }),
    DialogModes: { NO: 'NO', ALL: 'ALL' }
  };
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  vm.runInContext(source, context);

  const mkChild = (id, name, rect) => ({
    id, name, typename: 'ArtLayer', visible: true,
    bounds: [uv(rect[0]), uv(rect[1]), uv(rect[2]), uv(rect[3])],
    translate(dx, dy) {
      const x = dx.value, y = dy.value;
      this.bounds = [uv(this.bounds[0].as() + x), uv(this.bounds[1].as() + y), uv(this.bounds[2].as() + x), uv(this.bounds[3].as() + y)];
    }
  });
  const mkGroup = (id, name, children, locked) => ({
    id,
    name,
    typename: 'LayerSet',
    allLocked: !!locked,
    artboardEnabled: false,
    artboardRect: null,
    layers: children,
    get bounds() {
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const c of this.layers) {
        l = Math.min(l, c.bounds[0].as());
        t = Math.min(t, c.bounds[1].as());
        r = Math.max(r, c.bounds[2].as());
        b = Math.max(b, c.bounds[3].as());
      }
      return [uv(l), uv(t), uv(r), uv(b)];
    },
    translate(dx, dy) {
      for (const c of this.layers) c.translate(dx, dy);
      if (this.artboardRect) {
        this.artboardRect = {
          left: this.artboardRect.left + dx.value,
          top: this.artboardRect.top + dy.value,
          right: this.artboardRect.right + dx.value,
          bottom: this.artboardRect.bottom + dy.value
        };
      }
    }
  });

  // 组 1：含底图 800x800 与溢出阴影 920x860
  const g1 = mkGroup(1, '主图_01', [
    mkChild(11, '溢出光效', [0, 0, 920, 860]),
    mkChild(12, '底图', [0, 0, 800, 800])
  ], false);
  // 组 2：600x600
  const g2 = mkGroup(2, '主图_02', [
    mkChild(21, '产品', [1000, 100, 1600, 700])
  ], false);
  // 组 3：锁定组
  const g3 = mkGroup(3, '锁定组', [mkChild(31, '层', [0, 0, 400, 400])], true);

  let historyCalls = 0;
  let lastHistoryTitle = '';
  const doc = {
    id: 55,
    width: uv(800),
    height: uv(800),
    activeLayer: g1,
    layerSets: [g1, g2, g3],
    layers: [g1, g2, g3],
    suspendHistory(title, code) { historyCalls++; lastHistoryTitle = title; vm.runInContext(code, context); }
  };
  sandbox.app = { documents: [doc], activeDocument: doc, displayDialogs: 'ALL' };

  // 模拟多选 g1/g2/g3：无 AM 时 _selectedLayerIds 回退 activeLayer，用 scope='all_top' 覆盖全部三组
  const dry = JSON.parse(context.Studio.batchArtboards({
    action: 'convert', scope: 'all_top', sizeMode: 'base_layer', layout: 'grid', cols: 2, gapX: 100, gapY: 100, dryRun: true
  }));
  assert.equal(dry.ok, true);
  assert.equal(dry.value.applied, 2);
  assert.equal(dry.value.skippedLocked, 1);
  assert.equal(historyCalls, 0);
  assert.equal(g1.artboardEnabled, false);

  const applied = JSON.parse(context.Studio.batchArtboards({
    action: 'convert', scope: 'all_top', sizeMode: 'base_layer', layout: 'grid', cols: 2, gapX: 100, gapY: 100, dryRun: false
  }));
  assert.equal(applied.ok, true);
  assert.equal(historyCalls, 1);
  assert.equal(lastHistoryTitle, '批量分组转画板');
  assert.equal(g1.artboardEnabled, true);
  assert.equal(g2.artboardEnabled, true);
  assert.equal(g3.artboardEnabled, false, '锁定组必须跳过');
  assert.deepEqual(JSON.parse(JSON.stringify(g1.artboardRect)), { left: 0, top: 0, right: 800, bottom: 800 });
  assert.deepEqual(JSON.parse(JSON.stringify(g2.artboardRect)), { left: 900, top: 0, right: 1500, bottom: 600 });

  // 常规整理：画板转回分组
  const ungroup = JSON.parse(context.Studio.batchArtboards({
    action: 'cleanup', cleanOp: 'ungroup', scope: 'all', dryRun: false
  }));
  assert.equal(ungroup.ok, true);
  assert.equal(g1.artboardEnabled, false);
  assert.equal(g2.artboardEnabled, false);
});

test('batchArtboards 转画板后自动折叠画板/分组并在结束时取消全部选中（支持 AM set 与 PS 2020 collapseAllGroupsEvent 兜底）', () => {
  function runWithMockAm(rejectExpandedSet) {
    const events = [];
    const expandedState = { 101: true, 102: true };
    function mkDesc() {
      const store = {};
      return {
        _store: store,
        putReference(k, v) { store[k] = { type: 'ref', v }; },
        putBoolean(k, v) { store[k] = { type: 'bool', v }; },
        putDouble(k, v) { store[k] = { type: 'double', v }; },
        putInteger(k, v) { store[k] = { type: 'int', v }; },
        putString(k, v) { store[k] = { type: 'str', v }; },
        putObject(k, c, v) { store[k] = { type: 'obj', c, v }; },
        putEnumerated(k, t, v) { store[k] = { type: 'enum', t, v }; },
        hasKey(k) { return Object.prototype.hasOwnProperty.call(store, k); },
        getBoolean(k) { return !!store[k]; }
      };
    }
    function mkRef() {
      const parts = [];
      return {
        _parts: parts,
        putClass(c) { parts.push({ kind: 'class', c }); },
        putProperty(c, p) { parts.push({ kind: 'prop', c, p }); },
        putIdentifier(c, id) { parts.push({ kind: 'id', c, id }); },
        putEnumerated(c, t, v) { parts.push({ kind: 'enum', c, t, v }); }
      };
    }
    let nextAbId = 101;
    let activeLayerDomSetCount = 0;
    const g1Children = [{ id: 11, name: '底图', typename: 'ArtLayer', visible: true, bounds: [uv(0), uv(0), uv(600), uv(600)], move(dest) { dest.layers.push(this); this._src.layers = this._src.layers.filter((x) => x !== this); } }];
    const g2Children = [{ id: 21, name: '主图', typename: 'ArtLayer', visible: true, bounds: [uv(700), uv(0), uv(1300), uv(600)], move(dest) { dest.layers.push(this); this._src.layers = this._src.layers.filter((x) => x !== this); } }];
    const mkAmGroup = (id, name, children) => {
      const grp = {
        id,
        name,
        typename: 'LayerSet',
        allLocked: false,
        artboardEnabled: false,
        layers: children,
        get bounds() {
          let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
          for (const c of this.layers) {
            l = Math.min(l, c.bounds[0].as());
            t = Math.min(t, c.bounds[1].as());
            r = Math.max(r, c.bounds[2].as());
            b = Math.max(b, c.bounds[3].as());
          }
          return [uv(l), uv(t), uv(r), uv(b)];
        },
        remove() { doc.layerSets = doc.layerSets.filter((x) => x !== grp); },
        translate() {}
      };
      for (const c of children) c._src = grp;
      return grp;
    };
    const anchorOther = mkAmGroup(90, '其他顶部画板', [{ id: 901, name: 'd', typename: 'ArtLayer', visible: true, bounds: [uv(0), uv(-500), uv(100), uv(-400)] }]);
    anchorOther.artboardEnabled = true;
    const g1 = mkAmGroup(1, 'F3白', g1Children);
    const g2 = mkAmGroup(2, 'F3粉', g2Children);
    let currentActive = g1;
    const doc = {
      id: 99,
      width: uv(800),
      height: uv(800),
      get activeLayer() { return currentActive; },
      set activeLayer(v) { activeLayerDomSetCount++; currentActive = v; },
      layerSets: [anchorOther, g1, g2],
      layers: [anchorOther, g1, g2],
      suspendHistory(_title, code) { vm.runInContext(code, context); }
    };
    const sandbox = {
      JSON,
      UnitValue: (v) => ({ value: v }),
      DialogModes: { NO: 'NO', ALL: 'ALL' },
      ElementPlacement: { PLACEATBEGINNING: 'beginning', PLACEBEFORE: 'before', PLACEAFTER: 'after' },
      stringIDToTypeID: (s) => 'S:' + s,
      charIDToTypeID: (c) => 'C:' + c,
      ActionDescriptor: mkDesc,
      ActionReference: mkRef,
      executeActionGet(ref) {
        const idPart = ref._parts.find((p) => p.kind === 'id');
        const propPart = ref._parts.find((p) => p.kind === 'prop');
        if (propPart && propPart.p === 'S:layerSectionExpanded' && idPart) {
          return {
            hasKey: (k) => k === 'S:layerSectionExpanded',
            getBoolean: () => !!expandedState[idPart.id]
          };
        }
        return { hasKey: () => false };
      },
      executeAction(eventId, desc) {
        events.push(eventId);
        if (eventId === 'C:Mk  ') {
          const id = nextAbId++;
          const ab = {
            id,
            name: 'ab-' + id,
            typename: 'LayerSet',
            artboardEnabled: true,
            layers: [],
            move(target, placement) {
              doc.layerSets = doc.layerSets.filter((x) => x !== ab);
              const idx = doc.layerSets.indexOf(target);
              if (idx >= 0) {
                doc.layerSets.splice(placement === 'after' ? idx + 1 : idx, 0, ab);
              } else {
                doc.layerSets.unshift(ab);
              }
            }
          };
          // 模拟 Photoshop 默认把新建画板插到文档最顶部，验证 move() 能排回原组邻位并串联顺序
          doc.layerSets.unshift(ab);
          currentActive = ab;
          expandedState[id] = true;
        } else if (eventId === 'C:slct' && desc && desc._store['C:null']) {
          const idPart = desc._store['C:null'].v._parts.find((p) => p.kind === 'id');
          if (idPart) {
            const found = doc.layerSets.find((x) => x.id === idPart.id);
            if (found) currentActive = found;
          }
        } else if (eventId === 'C:setd' && desc && desc._store['C:null']) {
          const propPart = desc._store['C:null'].v._parts.find((p) => p.kind === 'prop');
          if (propPart && propPart.p === 'S:layerSectionExpanded') {
            if (rejectExpandedSet) throw new Error('The command Set is not currently available');
            if (currentActive && expandedState[currentActive.id] !== undefined) {
              expandedState[currentActive.id] = !!desc._store['C:T   '].v;
            }
          }
        } else if (eventId === 'S:collapseAllGroupsEvent') {
          for (const k of Object.keys(expandedState)) expandedState[k] = false;
        }
      },
      app: { documents: [doc], activeDocument: doc, displayDialogs: 'ALL' }
    };
    const context = vm.createContext(sandbox);
    const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
    vm.runInContext(source, context);
    const res = JSON.parse(context.Studio.batchArtboards({
      action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'grid', cols: 2, gapX: 100, gapY: 100, dryRun: false
    }));
    // 预设 g1/g2 被选中（跳过 anchorOther）—— 无 AM targetLayersIDs 时仅选中 g1，改为 all_top? 用 targetLayersIDs 模拟只选 g1+g2
    return { res, events, expandedState, doc, activeLayerDomSetCount };
  }

  // 场景 A：新版 PS 支持 AM set layerSectionExpanded=false，不误触发全局折叠，且结束时取消选中
  const modern = runWithMockAm(false);
  assert.equal(modern.res.ok, true);
  assert.equal(modern.expandedState[101], false);
  assert.equal(modern.events.includes('S:collapseAllGroupsEvent'), false);
  assert.equal(modern.activeLayerDomSetCount, 0, 'AM 路径不应触发 DOM doc.activeLayer = artboard');
  assert.equal(modern.events[modern.events.length - 1], 'S:selectNoLayers');

  // 场景 B：PS 2020 等旧版 CEP 拒绝 set layerSectionExpanded 时自动降级 collapseAllGroupsEvent，且多画板连续排列不拆散
  const legacyEvents = [];
  const expanded2 = { 101: true, 102: true };
  let nextAbId2 = 101;
  function mkDesc2() { const s = {}; return { _store: s, putReference: (k, v) => { s[k] = { type: 'ref', v }; }, putBoolean: (k, v) => { s[k] = { type: 'bool', v }; }, putDouble: (k, v) => { s[k] = { type: 'double', v }; }, putInteger: (k, v) => { s[k] = { type: 'int', v }; }, putString: (k, v) => { s[k] = { type: 'str', v }; }, putObject: (k, c, v) => { s[k] = { type: 'obj', c, v }; }, putEnumerated: (k, t, v) => { s[k] = { type: 'enum', t, v }; } }; }
  function mkRef2() { const p = []; return { _parts: p, putClass: (c) => p.push({ kind: 'class', c }), putProperty: (c, pr) => p.push({ kind: 'prop', c, p: pr }), putIdentifier: (c, id) => p.push({ kind: 'id', c, id }), putEnumerated: (c, t, v) => p.push({ kind: 'enum', c, t, v }) }; }
  const mkG2 = (id, name, left) => {
    const ch = [{ id: id * 100, name: '底图', typename: 'ArtLayer', visible: true, bounds: [uv(left), uv(0), uv(left + 600), uv(600)], move(d) { d.layers.push(this); ch_src.layers = ch_src.layers.filter((x) => x !== this); } }];
    const ch_src = {
      id, name, typename: 'LayerSet', allLocked: false, artboardEnabled: false, layers: ch,
      get bounds() { return [uv(left), uv(0), uv(left + 600), uv(600)]; },
      remove() { doc2.layerSets = doc2.layerSets.filter((x) => x !== ch_src); },
      translate() {}
    };
    return ch_src;
  };
  const topAnchor = { id: 90, name: 'F3白', typename: 'LayerSet', allLocked: false, artboardEnabled: true, layers: [], get bounds() { return [uv(0), uv(-900), uv(600), uv(-300)]; } };
  const ga = mkG2(1, 'F2 26蓝', 0);
  const gb = mkG2(2, 'F2 26黄', 700);
  const doc2 = { id: 88, width: uv(800), height: uv(800), activeLayer: ga, layerSets: [topAnchor, ga, gb], layers: [topAnchor, ga, gb], suspendHistory(_t, code) { vm.runInContext(code, ctx2); } };
  const ctx2 = vm.createContext({
    JSON, UnitValue: (v) => ({ value: v }), DialogModes: { NO: 'NO' }, ElementPlacement: { PLACEATBEGINNING: 'beginning', PLACEBEFORE: 'before', PLACEAFTER: 'after' },
    stringIDToTypeID: (s) => 'S:' + s, charIDToTypeID: (c) => 'C:' + c, ActionDescriptor: mkDesc2, ActionReference: mkRef2,
    executeActionGet(ref) {
      const idPart = ref._parts.find((p) => p.kind === 'id');
      const propPart = ref._parts.find((p) => p.kind === 'prop');
      if (propPart && propPart.p === 'S:layerSectionExpanded' && idPart) {
        return { hasKey: (k) => k === 'S:layerSectionExpanded', getBoolean: () => !!expanded2[idPart.id] };
      }
      return { hasKey: () => false };
    },
    executeAction(e, d) {
      legacyEvents.push(e);
      if (e === 'C:Mk  ') {
        const id = nextAbId2++;
        const ab = {
          id, name: 'ab-' + id, typename: 'LayerSet', artboardEnabled: true, layers: [],
          move(target, placement) {
            doc2.layerSets = doc2.layerSets.filter((x) => x !== ab);
            const idx = doc2.layerSets.indexOf(target);
            if (idx >= 0) doc2.layerSets.splice(placement === 'after' ? idx + 1 : idx, 0, ab);
          }
        };
        doc2.layerSets.unshift(ab);
        doc2.activeLayer = ab;
        expanded2[id] = true;
      } else if (e === 'C:slct' && d && d._store['C:null']) {
        const idPart = d._store['C:null'].v._parts.find((p) => p.kind === 'id');
        if (idPart) { const f = doc2.layerSets.find((x) => x.id === idPart.id); if (f) doc2.activeLayer = f; }
      } else if (e === 'C:setd' && d && d._store['C:null']) {
        const propPart = d._store['C:null'].v._parts.find((p) => p.kind === 'prop');
        if (propPart && propPart.p === 'S:layerSectionExpanded') throw new Error('The command Set is not currently available');
      } else if (e === 'S:collapseAllGroupsEvent') {
        for (const k of Object.keys(expanded2)) expanded2[k] = false;
      }
    },
    app: { documents: [doc2], activeDocument: doc2, displayDialogs: 'ALL' }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), ctx2);
  const res2 = JSON.parse(ctx2.Studio.batchArtboards({ action: 'convert', scope: 'all_top', sizeMode: 'base_layer', layout: 'row', gapX: 100, dryRun: false }));
  assert.equal(res2.ok, true);
  assert.equal(expanded2[101], false);
  assert.equal(expanded2[102], false);
  assert.ok(legacyEvents.includes('S:collapseAllGroupsEvent'));
  assert.deepEqual(doc2.layerSets.map((x) => x.id), [90, 101, 102], '新画板应紧邻原组位置按 1..N 顺序排在一起，不被 PS 拆散到顶部');
});

test('batchArtboards 在已有画板文档中读取画板外分组时优先走 AM bounds/子层并集，且未选中分组不触发 bounds 扫描', () => {
  let unselectedBoundsRead = 0;
  function mkDesc() {
    const store = {};
    return {
      _store: store,
      putReference(k, v) { store[k] = { type: 'ref', v }; },
      putBoolean(k, v) { store[k] = { type: 'bool', v }; },
      putDouble(k, v) { store[k] = { type: 'double', v }; },
      putInteger(k, v) { store[k] = { type: 'int', v }; },
      putString(k, v) { store[k] = { type: 'str', v }; },
      putObject(k, c, v) { store[k] = { type: 'obj', c, v }; },
      putEnumerated(k, t, v) { store[k] = { type: 'enum', t, v }; },
      putEnumerated(k, t, v) { store[k] = { type: 'enum', t, v }; }
    };
  }
  function mkRef() {
    const parts = [];
    return {
      _parts: parts,
      putClass(c) { parts.push({ kind: 'class', c }); },
      putProperty(c, p) { parts.push({ kind: 'prop', c, p }); },
      putIdentifier(c, id) { parts.push({ kind: 'id', c, id }); },
      putEnumerated(c, t, v) { parts.push({ kind: 'enum', c, t, v }); }
    };
  }
  const amBoundsById = {
    201: { left: 0, top: 2000, right: 800, bottom: 2800 },
    2011: { left: 0, top: 2000, right: 800, bottom: 2800 }
  };
  const existingAb = {
    id: 100,
    name: 'F3白',
    typename: 'LayerSet',
    allLocked: false,
    artboardEnabled: true,
    layers: [],
    get bounds() { unselectedBoundsRead++; return [uv(0), uv(0), uv(800), uv(800)]; }
  };
  const untouchedGroup = {
    id: 300,
    name: 'F2天青',
    typename: 'LayerSet',
    allLocked: false,
    artboardEnabled: false,
    layers: [],
    get bounds() { unselectedBoundsRead++; return [uv(0), uv(3000), uv(800), uv(3800)]; }
  };
  // DOM layer.bounds 被画板裁成 [0,0,0,0]，模拟真实 PS 画板文档中的画板外分组
  const targetGroup = {
    id: 201,
    name: 'F2 26蓝',
    typename: 'LayerSet',
    allLocked: false,
    artboardEnabled: false,
    layers: [{
      id: 2011,
      name: '底图',
      typename: 'ArtLayer',
      visible: true,
      get bounds() { return [uv(0), uv(0), uv(0), uv(0)]; }
    }],
    get bounds() { return [uv(0), uv(0), uv(0), uv(0)]; }
  };
  const doc = {
    id: 77,
    width: uv(800),
    height: uv(800),
    activeLayer: targetGroup,
    layerSets: [existingAb, targetGroup, untouchedGroup],
    layers: [existingAb, targetGroup, untouchedGroup]
  };
  const sandbox = {
    JSON,
    UnitValue: (v) => ({ value: v }),
    DialogModes: { NO: 'NO', ALL: 'ALL' },
    stringIDToTypeID: (s) => 'S:' + s,
    charIDToTypeID: (c) => 'C:' + c,
    ActionDescriptor: mkDesc,
    ActionReference: mkRef,
    executeActionGet(ref) {
      const idPart = ref._parts.find((p) => p.kind === 'id');
      const propPart = ref._parts.find((p) => p.kind === 'prop');
      if (propPart && propPart.p === 'S:bounds' && idPart && amBoundsById[idPart.id]) {
        const b = amBoundsById[idPart.id];
        return {
          hasKey: (k) => k === 'S:bounds',
          getObjectValue: () => ({
            getUnitDoubleValue: (k) => (k === 'S:left' ? b.left : (k === 'S:top' ? b.top : (k === 'S:right' ? b.right : b.bottom)))
          })
        };
      }
      return { hasKey: () => false };
    },
    app: { documents: [doc], activeDocument: doc }
  };
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, '');
  vm.runInContext(source, context);

  const dry = JSON.parse(context.Studio.batchArtboards({
    action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'row', gapX: 100, dryRun: true
  }));
  assert.equal(dry.ok, true);
  assert.equal(dry.value.applied, 1);
  assert.equal(dry.value.skippedEmpty, 0);
  assert.equal(dry.value.items[0].width, 800);
  assert.equal(dry.value.items[0].height, 800);
  assert.equal(unselectedBoundsRead, 0, '未选中的画板与分组在 scope=selected 时不应触发 DOM bounds 读取');
});

test('batchArtboards 兼容 CC 2018：两阶段先松散就位再占位法建画板、支持漂移自校准与 arrange 同步画板框', () => {
  const editRects = [];
  const moveEvents = [];
  let newAbDomTranslateCalls = 0;
  let placeAtBeginningCount = 0;
  let nextAbId = 301;
  function mkDesc() {
    const s = {};
    return {
      _store: s,
      putReference: (k, v) => { s[k] = { type: 'ref', v }; },
      putBoolean: (k, v) => { s[k] = { type: 'bool', v }; },
      putDouble: (k, v) => { s[k] = { type: 'double', v }; },
      putUnitDouble: (k, u, v) => { s[k] = { type: 'unitDouble', unit: u, v }; },
      putInteger: (k, v) => { s[k] = { type: 'int', v }; },
      putString: (k, v) => { s[k] = { type: 'str', v }; },
      putObject: (k, c, v) => { s[k] = { type: 'obj', c, v }; },
      putEnumerated: (k, t, v) => { s[k] = { type: 'enum', t, v }; }
    };
  }
  function mkRef() {
    const p = [];
    return {
      _parts: p,
      putClass: (c) => p.push({ kind: 'class', c }),
      putProperty: (c, pr) => p.push({ kind: 'prop', c, p: pr }),
      putIdentifier: (c, id) => p.push({ kind: 'id', c, id }),
      putEnumerated: (c, t, v) => p.push({ kind: 'enum', c, t, v })
    };
  }
  function findById(list, id) {
    for (const item of (list || [])) {
      if (item.id === id) return item;
      if (item.layers) {
        const sub = findById(item.layers, id);
        if (sub) return sub;
      }
    }
    return null;
  }
  const makeChild = (id, name, rect, owner) => ({
    id,
    name,
    typename: 'ArtLayer',
    visible: true,
    bounds: [uv(rect[0]), uv(rect[1]), uv(rect[2]), uv(rect[3])],
    move(target, placement) {
      if (placement === 'beginning') {
        placeAtBeginningCount++;
        throw new Error('Illegal Argument in CC 2018');
      }
      owner.layers = owner.layers.filter((x) => x !== this);
      const destOwner = target._owner || target;
      const idx = destOwner.layers.indexOf(target);
      destOwner.layers.splice(idx >= 0 ? idx : destOwner.layers.length, 0, this);
      owner = destOwner;
    },
    translate(dx, dy) {
      this.bounds = [uv(this.bounds[0].as() + dx.value), uv(this.bounds[1].as() + dy.value), uv(this.bounds[2].as() + dx.value), uv(this.bounds[3].as() + dy.value)];
    }
  });
  const groupBoundsOf = (grp) => {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const c of grp.layers) {
      l = Math.min(l, c.bounds[0].as());
      t = Math.min(t, c.bounds[1].as());
      r = Math.max(r, c.bounds[2].as());
      b = Math.max(b, c.bounds[3].as());
    }
    return [uv(l), uv(t), uv(r), uv(b)];
  };
  let createdArtboardCount = 0;
  let looseTranslateAfterMk = 0;
  const srcGroup = {
    id: 1,
    name: 'SKU_01',
    typename: 'LayerSet',
    allLocked: false,
    artboardEnabled: false,
    layers: [],
    get bounds() { return groupBoundsOf(this); },
    remove() { doc.layerSets = doc.layerSets.filter((x) => x !== srcGroup); },
    translate(dx, dy) {
      if (createdArtboardCount > 0) looseTranslateAfterMk++;
      for (const c of this.layers) c.translate(dx, dy);
    }
  };
  srcGroup.layers.push(
    makeChild(11, '顶部文案', [50, 50, 200, 100], srcGroup),
    makeChild(12, '产品图', [20, 20, 480, 480], srcGroup),
    makeChild(13, '底图', [0, 0, 500, 500], srcGroup)
  );
  // 模拟非 72 DPI / 缩放异常：初次 DOM translate 放大 8 倍，验证 _translateLayerExactPx 自动测量并精准回纠到 ±1px
  const srcGroup2 = {
    id: 2,
    name: 'SKU_02',
    typename: 'LayerSet',
    allLocked: false,
    artboardEnabled: false,
    layers: [],
    get bounds() { return groupBoundsOf(this); },
    remove() { doc.layerSets = doc.layerSets.filter((x) => x !== srcGroup2); },
    translate(dx, dy) {
      if (createdArtboardCount > 0) looseTranslateAfterMk++;
      for (const c of this.layers) c.translate({ value: dx.value * 8 }, { value: dy.value * 8 });
    }
  };
  srcGroup2.layers.push(makeChild(21, '底图', [0, 0, 500, 500], srcGroup2));

  const doc = {
    id: 66,
    width: uv(500),
    height: uv(500),
    activeLayer: srcGroup,
    layerSets: [srcGroup, srcGroup2],
    layers: [srcGroup, srcGroup2],
    suspendHistory(_t, code) { vm.runInContext(code, ctx); }
  };
  const ctx = vm.createContext({
    JSON,
    UnitValue: (v) => ({ value: v }),
    DialogModes: { NO: 'NO' },
    ElementPlacement: { PLACEATBEGINNING: 'beginning', PLACEBEFORE: 'before', PLACEAFTER: 'after' },
    stringIDToTypeID: (s) => 'S:' + s,
    charIDToTypeID: (c) => 'C:' + c,
    ActionDescriptor: mkDesc,
    ActionReference: mkRef,
    executeActionGet: () => ({ hasKey: () => false }),
    executeAction(e, d) {
      if (e === 'C:Mk  ') {
        createdArtboardCount++;
        const id = nextAbId++;
        const rStore = d && d._store['S:artboardRect'] && d._store['S:artboardRect'].v._store;
        const initRect = rStore
          ? { left: rStore['S:left'].v, top: rStore['S:top'].v, right: rStore['S:right'].v, bottom: rStore['S:bottom'].v }
          : { left: 0, top: 0, right: 500, bottom: 500 };
        const ab = {
          id,
          name: 'ab-' + id,
          typename: 'LayerSet',
          allLocked: false,
          artboardEnabled: true,
          artboardRect: initRect,
          layers: [],
          artLayers: {
            add() {
              const dummy = {
                id: id * 1000,
                _owner: ab,
                remove() { ab.layers = ab.layers.filter((x) => x !== dummy); }
              };
              ab.layers.push(dummy);
              return dummy;
            }
          },
          get bounds() { return [uv(ab.artboardRect.left), uv(ab.artboardRect.top), uv(ab.artboardRect.right), uv(ab.artboardRect.bottom)]; },
          move(target, placement) {
            doc.layerSets = doc.layerSets.filter((x) => x !== ab);
            const idx = doc.layerSets.indexOf(target);
            if (idx >= 0) doc.layerSets.splice(placement === 'after' ? idx + 1 : idx, 0, ab);
          },
          // 模拟 CC 2018：对画板调用 DOM translate 只平移子层不更新 artboardRect
          translate(dx, dy) {
            if (movePhase === 'convert') newAbDomTranslateCalls++;
            for (const c of ab.layers) c.translate(dx, dy);
          }
        };
        doc.layerSets.unshift(ab);
        doc.activeLayer = ab;
      } else if (e === 'S:editArtboardEvent' && d && d._store['S:artboard']) {
        const abObj = d._store['S:artboard'].v;
        if (abObj && abObj._store && abObj._store['S:artboardRect']) {
          const r = abObj._store['S:artboardRect'].v._store;
          const rect = { left: r['S:left'].v, top: r['S:top'].v, right: r['S:right'].v, bottom: r['S:bottom'].v };
          editRects.push(rect);
          if (doc.activeLayer) doc.activeLayer.artboardRect = rect;
        }
      } else if (e === 'C:slct' && d && d._store['C:null']) {
        const idPart = d._store['C:null'].v._parts.find((p) => p.kind === 'id');
        if (idPart) {
          const found = findById(doc.layerSets, idPart.id);
          if (found) doc.activeLayer = found;
        }
      } else if (e === 'S:move') {
        moveEvents.push(e);
      }
    },
    app: { documents: [doc], activeDocument: doc }
  });
  let movePhase = 'convert';
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), ctx);

  const res = JSON.parse(ctx.Studio.batchArtboards({
    action: 'convert', scope: 'all_top', sizeMode: 'base_layer', layout: 'row', gapX: 100, dryRun: false
  }));
  assert.equal(res.ok, true);
  assert.equal(res.value.applied, 2);
  assert.equal(placeAtBeginningCount, 0, '存在 artLayers.add 时禁止调用空画板 PLACEATBEGINNING');
  assert.equal(looseTranslateAfterMk, 0, '阶段一全部松散分组必须赶在任何新画板创建前先就位');
  assert.equal(newAbDomTranslateCalls, 0, 'convert 阶段二禁止再对 newAb 调用 translate');
  assert.equal(moveEvents.length, 0, 'batchArtboards 不得使用 AM move(offset)');
  assert.deepEqual(doc.layerSets[0].layers.map((l) => l.name), ['顶部文案', '产品图', '底图'], '子层移入后必须保持原堆叠顺序');
  assert.equal(doc.layerSets[1].layers.length, 1, '新画板内子层不得被踢空');
  assert.deepEqual(doc.layerSets[1].artboardRect, { left: 600, top: 0, right: 1100, bottom: 500 }, '新画板框必须精准停留在 targetRect（gapX=100）');
  assert.ok(Math.abs(doc.layerSets[1].layers[0].bounds[0].as() - 600) <= 1, '即使初次 translate 发生 8 倍漂移，自校准也必须将子层精准拉回 600');

  // 验证 arrange 在 CC 2018 DOM translate 不更新 artboardRect 时也能通过 editArtboardEvent 同步画板框
  movePhase = 'arrange';
  const arrangeRes = JSON.parse(ctx.Studio.batchArtboards({
    action: 'arrange', scope: 'all', layout: 'col', gapY: 100, dryRun: false
  }));
  assert.equal(arrangeRes.ok, true);
  assert.deepEqual(doc.layerSets[1].artboardRect, { left: 0, top: 600, right: 500, bottom: 1100 });
  assert.ok(Math.abs(doc.layerSets[1].layers[0].bounds[0].as() - 0) <= 1);
  assert.equal(doc.layerSets[1].layers[0].bounds[1].as(), 600);
  assert.ok(editRects.some((r) => r.left === 0 && r.top === 600 && r.bottom === 1100));
});

test('batchArtboards 防止 CC 2018 顶层新建空画板占位外逃、先搬后移打散图层组与跨步坐标漂移（坑 #47）', () => {
  const opTrace = [];
  let nextAbId = 401;
  function mkDesc() {
    const s = {};
    return {
      _store: s,
      putReference: (k, v) => { s[k] = { type: 'ref', v }; },
      putBoolean: (k, v) => { s[k] = { type: 'bool', v }; },
      putDouble: (k, v) => { s[k] = { type: 'double', v }; },
      putInteger: (k, v) => { s[k] = { type: 'int', v }; },
      putString: (k, v) => { s[k] = { type: 'str', v }; },
      putObject: (k, c, v) => { s[k] = { type: 'obj', c, v }; },
      putEnumerated: (k, t, v) => { s[k] = { type: 'enum', t, v }; }
    };
  }
  function mkRef() {
    const p = [];
    return {
      _parts: p,
      putClass: (c) => p.push({ kind: 'class', c }),
      putProperty: (c, pr) => p.push({ kind: 'prop', c, p: pr }),
      putIdentifier: (c, id) => p.push({ kind: 'id', c, id }),
      putEnumerated: (c, t, v) => p.push({ kind: 'enum', c, t, v })
    };
  }
  function findById(list, id) {
    for (const item of (list || [])) {
      if (item.id === id) return item;
      if (item.layers) {
        const sub = findById(item.layers, id);
        if (sub) return sub;
      }
    }
    return null;
  }

  let doc;
  const makeChild = (id, name, rect, owner) => ({
    id,
    name,
    typename: 'ArtLayer',
    visible: true,
    parent: owner,
    bounds: [uv(rect[0]), uv(rect[1]), uv(rect[2]), uv(rect[3])],
    move(target, placement) {
      opTrace.push(`childMove:${this.name}->${target.name || target.id}:${placement}`);
      if (this.parent && this.parent.layers) {
        this.parent.layers = this.parent.layers.filter((x) => x !== this);
      }
      if (placement === 'beginning' && target && target.layers) {
        target.layers.unshift(this);
        this.parent = target;
      } else if (target && target.parent && target.parent.layers) {
        const arr = target.parent.layers;
        const idx = arr.indexOf(target);
        arr.splice(placement === 'after' ? idx + 1 : idx, 0, this);
        this.parent = target.parent;
      }
    },
    translate(dx, dy) {
      this.bounds = [uv(this.bounds[0].as() + dx.value), uv(this.bounds[1].as() + dy.value), uv(this.bounds[2].as() + dx.value), uv(this.bounds[3].as() + dy.value)];
    }
  });

  const makeGroup = (id, name, rect) => {
    const grp = {
      id,
      name,
      typename: 'LayerSet',
      allLocked: false,
      artboardEnabled: false,
      get parent() { return doc; },
      layers: [],
      get bounds() {
        let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
        for (const c of this.layers) {
          l = Math.min(l, c.bounds[0].as());
          t = Math.min(t, c.bounds[1].as());
          r = Math.max(r, c.bounds[2].as());
          b = Math.max(b, c.bounds[3].as());
        }
        return [uv(l), uv(t), uv(r), uv(b)];
      },
      remove() {
        doc.layerSets = doc.layerSets.filter((x) => x !== grp);
        doc.layers = doc.layers.filter((x) => x !== grp);
      },
      translate(dx, dy) {
        for (const c of this.layers) c.translate(dx, dy);
      }
    };
    grp.layers.push(
      makeChild(id * 10 + 1, name + '-文案', [rect[0] + 100, rect[1] + 50, rect[0] + 500, rect[1] + 100], grp),
      makeChild(id * 10 + 2, name + '-主图', [rect[0], rect[1], rect[2], rect[3]], grp)
    );
    return grp;
  };

  const unrelatedTop = makeGroup(90, 'F3橙', [0, 0, 100, 100]);
  const g1 = makeGroup(1, '2橙', [300, 300, 1100, 1100]);
  const g2 = makeGroup(2, '2紫', [300, 300, 1100, 1100]);
  doc = {
    id: 140,
    width: uv(1400),
    height: uv(1400),
    activeLayer: g1,
    layerSets: [unrelatedTop, g1, g2],
    layers: [unrelatedTop, g1, g2],
    suspendHistory(_t, code) { vm.runInContext(code, ctx); }
  };

  let mkCount = 0;
  const ctx = vm.createContext({
    JSON,
    UnitValue: (v) => ({ value: v }),
    DialogModes: { NO: 'NO' },
    ElementPlacement: { PLACEATBEGINNING: 'beginning', PLACEBEFORE: 'before', PLACEAFTER: 'after' },
    stringIDToTypeID: (s) => 'S:' + s,
    charIDToTypeID: (c) => 'C:' + c,
    ActionDescriptor: mkDesc,
    ActionReference: mkRef,
    executeActionGet(ref) {
      const prop = ref._parts.find((p) => p.kind === 'prop');
      const idPart = ref._parts.find((p) => p.kind === 'id');
      if (prop && prop.p === 'S:targetLayersIDs') {
        const sel = [1, 2];
        return {
          hasKey: (k) => k === 'S:targetLayersIDs',
          getList: () => ({ count: sel.length, getReference: (idx) => ({ getIdentifier: () => sel[idx] }) })
        };
      }
      if (prop && prop.p === 'S:artboard' && idPart) {
        const found = findById(doc.layerSets, idPart.id);
        if (found && found.artboardRect) {
          const r = found.artboardRect;
          return {
            hasKey: (k) => k === 'S:artboard',
            getObjectValue: () => ({
              hasKey: (k) => k === 'S:artboardRect',
              getObjectValue: () => ({
                getDouble: (k) => (k === 'S:top' ? r.top : (k === 'S:left' ? r.left : (k === 'S:bottom' ? r.bottom : r.right)))
              })
            })
          };
        }
      }
      return { hasKey: () => false };
    },
    executeAction(e, d) {
      if (e === 'C:Mk  ') {
        mkCount++;
        const id = nextAbId++;
        const rStore = d && d._store['S:artboardRect'] && d._store['S:artboardRect'].v._store;
        const initRect = rStore
          ? { left: rStore['S:left'].v, top: rStore['S:top'].v, right: rStore['S:right'].v, bottom: rStore['S:bottom'].v }
          : { left: 0, top: 0, right: 800, bottom: 800 };
        const ab = {
          id,
          name: 'ab-' + id,
          typename: 'LayerSet',
          allLocked: false,
          artboardEnabled: true,
          artboardRect: initRect,
          parent: doc,
          layers: [],
          artLayers: {
            add() {
              opTrace.push(`addDummy:${ab.id}`);
              // 模拟 PS CC 2018 异常：artLayers.add() 初次把占位层挂在 doc 根层而非 ab 内
              const dummy = {
                id: id * 1000,
                name: 'dummy-' + id,
                parent: doc,
                move(dest, placement) {
                  opTrace.push(`dummyMove:${ab.id}->${dest.id}:${placement}`);
                  doc.layers = doc.layers.filter((x) => x !== dummy);
                  if (placement === 'beginning' && dest && dest.layers) {
                    dest.layers.unshift(dummy);
                    dummy.parent = dest;
                  }
                },
                remove() {
                  if (dummy.parent && dummy.parent.layers) {
                    dummy.parent.layers = dummy.parent.layers.filter((x) => x !== dummy);
                  }
                }
              };
              doc.layers.unshift(dummy);
              return dummy;
            }
          },
          get bounds() { return [uv(ab.artboardRect.left), uv(ab.artboardRect.top), uv(ab.artboardRect.right), uv(ab.artboardRect.bottom)]; },
          move(target, placement) {
            opTrace.push(`abMove:${ab.id}->${target.id}:${placement}`);
            for (const arr of [doc.layerSets, doc.layers]) {
              const oldIdx = arr.indexOf(ab);
              if (oldIdx >= 0) arr.splice(oldIdx, 1);
              const idx = arr.indexOf(target);
              if (idx >= 0) arr.splice(placement === 'after' ? idx + 1 : idx, 0, ab);
            }
          }
        };
        doc.layerSets.unshift(ab);
        doc.layers.unshift(ab);
        doc.activeLayer = ab;
        // 模拟建首张画板时 PS CC 2018 扩画布顺带把后续松散组 2紫 推偏 (-400, +1024)
        if (mkCount === 1) {
          g2.translate({ value: -400 }, { value: 1024 });
        }
      } else if (e === 'S:editArtboardEvent' && d && d._store['S:artboard']) {
        const abObj = d._store['S:artboard'].v;
        if (abObj && abObj._store && abObj._store['S:artboardRect']) {
          const r = abObj._store['S:artboardRect'].v._store;
          if (doc.activeLayer) {
            doc.activeLayer.artboardRect = { left: r['S:left'].v, top: r['S:top'].v, right: r['S:right'].v, bottom: r['S:bottom'].v };
          }
        }
      } else if (e === 'C:slct' && d && d._store['C:null']) {
        const idPart = d._store['C:null'].v._parts.find((p) => p.kind === 'id');
        if (idPart) {
          const found = findById(doc.layerSets, idPart.id);
          if (found) doc.activeLayer = found;
        }
      }
    },
    app: { documents: [doc], activeDocument: doc }
  });

  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), ctx);
  const res = JSON.parse(ctx.Studio.batchArtboards({
    action: 'convert', scope: 'selected', sizeMode: 'base_layer', layout: 'row', gapX: 100, dryRun: false
  }));

  assert.equal(res.ok, true);
  assert.equal(res.value.applied, 2);
  // 1. 根图层不得有被弹出的散落子图层，且顺序保持 [F3橙, 2橙(ab), 2紫(ab)]
  assert.deepEqual(doc.layers.map((l) => l.id), [90, 401, 402]);
  assert.equal(doc.layerSets[1].layers.length, 2);
  assert.equal(doc.layerSets[2].layers.length, 2);
  // 2. 必须先执行 abMove 落位，再执行 addDummy + childMove，禁止在顶部 index 0 先搬子层
  const abMoveIdx = opTrace.indexOf('abMove:401->1:before');
  const addDummyIdx = opTrace.indexOf('addDummy:401');
  assert.ok(abMoveIdx >= 0 && addDummyIdx > abMoveIdx, '必须先将新画板移到原组旁再建占位层搬入子层');
  assert.ok(opTrace.includes('dummyMove:401->401:beginning'), '若占位层被 PS 挂到文档根部，必须先移入画板再搬子层');
  // 3. 2紫 虽在建首张画板时发生 (-400, +1024) 漂移，阶段二必须自校准拉回 (1200, 300)
  assert.equal(doc.layerSets[2].layers[1].bounds[0].as(), 1200);
  assert.equal(doc.layerSets[2].layers[1].bounds[1].as(), 300);
});

test('batchArtboards 防止 PS CC 2018 editArtboardEvent 传 changeSizes=1 导致画板框塌缩为 0×0 点画板（坑 #48）', () => {
  const mkGroup = (id, name, left, top) => {
    const mkChild = (cid, cname, cb) => ({
      id: cid, name: cname, typename: 'ArtLayer', bounds: cb, parent: null,
      translate(dx, dy) { moveObj(this, dx, dy); },
      move(target, placement) {
        const oldP = this.parent;
        if (oldP && oldP.layers) {
          const i = oldP.layers.indexOf(this);
          if (i >= 0) oldP.layers.splice(i, 1);
        }
        const destParent = target.parent || doc;
        if (destParent && destParent.layers) {
          const ti = destParent.layers.indexOf(target);
          if (ti >= 0) destParent.layers.splice(placement === 'after' ? ti + 1 : ti, 0, this);
          this.parent = destParent;
        }
      }
    });
    const g = {
      id, name, typename: 'LayerSet', artboardEnabled: false, allLocked: false, visible: true,
      layers: [
        mkChild(id * 10 + 1, `${name}_fg`, [uv(left + 80), uv(top + 80), uv(left + 720), uv(top + 720)]),
        mkChild(id * 10 + 2, '背景', [uv(left), uv(top), uv(left + 800), uv(top + 800)])
      ],
      get bounds() { return unionBounds(this.layers); },
      translate(dx, dy) { for (const c of this.layers) c.translate(dx, dy); },
      remove() {
        for (const arr of [doc.layerSets, doc.layers]) {
          const idx = arr.indexOf(g);
          if (idx >= 0) arr.splice(idx, 1);
        }
      }
    };
    g.layers.forEach((c) => { c.parent = g; });
    return g;
  };
  function uv(v) { return { value: v, as() { return this.value; } }; }
  function moveObj(layer, dx, dy) {
    const nx = typeof dx === 'object' ? dx.value : dx;
    const ny = typeof dy === 'object' ? dy.value : dy;
    layer.bounds[0].value += nx; layer.bounds[1].value += ny;
    layer.bounds[2].value += nx; layer.bounds[3].value += ny;
  }
  function unionBounds(layers) {
    if (!layers.length) return [uv(0), uv(0), uv(0), uv(0)];
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const c of layers) {
      l = Math.min(l, c.bounds[0].as()); t = Math.min(t, c.bounds[1].as());
      r = Math.max(r, c.bounds[2].as()); b = Math.max(b, c.bounds[3].as());
    }
    return [uv(l), uv(t), uv(r), uv(b)];
  }
  function findById(list, id) {
    for (const item of list) {
      if (Number(item.id) === Number(id)) return item;
      if (item.layers) {
        const sub = findById(item.layers, id);
        if (sub) return sub;
      }
    }
    return null;
  }

  const g1 = mkGroup(1, 'F3橙', 300, 300);
  const g2 = mkGroup(2, 'F3天蓝', 300, 300);
  const g3 = mkGroup(3, 'F3天青', 300, 300);
  const doc = {
    id: 99, width: uv(1400), height: uv(1400),
    layerSets: [g1, g2, g3], layers: [g1, g2, g3], activeLayer: g1,
    suspendHistory(_t, code) { vm.runInContext(code, ctx); }
  };
  let nextAbId = 600;
  let changeSizesCalls = 0;

  class AD {
    constructor() { this._store = {}; }
    putReference(k, v) { this._store[k] = { k, v }; }
    putObject(k, t, v) { this._store[k] = { k, t, v }; }
    putDouble(k, v) { this._store[k] = { k, v }; }
    putInteger(k, v) { this._store[k] = { k, v }; }
    putString(k, v) { this._store[k] = { k, v }; }
    putBoolean(k, v) { this._store[k] = { k, v }; }
    putEnumerated(k, t, v) { this._store[k] = { k, t, v }; }
    hasKey(k) { return Object.prototype.hasOwnProperty.call(this._store, k); }
    getObjectValue(k) { return this._store[k].v; }
    getDouble(k) { return this._store[k].v; }
    getUnitDoubleValue(k) { return this._store[k].v; }
    getInteger(k) { return this._store[k].v; }
    getBoolean(k) { return !!this._store[k].v; }
  }
  class AR {
    constructor() { this._parts = []; }
    putClass(c) { this._parts.push({ kind: 'class', c }); }
    putProperty(p, k) { this._parts.push({ kind: 'prop', p, k }); }
    putIdentifier(t, id) { this._parts.push({ kind: 'id', t, id }); }
    putEnumerated(t, o, v) { this._parts.push({ kind: 'enum', t, o, v }); }
  }

  const ctx = vm.createContext({
    JSON, Math, Number, String, Array, Object, Boolean, Infinity, isNaN,
    UnitValue: (v) => uv(v),
    Units: { PIXELS: 'px' },
    DialogModes: { NO: 3 },
    ElementPlacement: { PLACEBEFORE: 'before', PLACEAFTER: 'after', PLACEATBEGINNING: 'beginning' },
    charIDToTypeID: (s) => `C:${s.trim()}`,
    stringIDToTypeID: (s) => `S:${s}`,
    ActionDescriptor: AD,
    ActionReference: AR,
    executeActionGet(ref) {
      const idPart = ref._parts.find((p) => p.kind === 'id');
      const target = idPart ? findById(doc.layers, idPart.id) : doc.activeLayer;
      const out = new AD();
      if (!target) return out;
      out.putBoolean('S:artboardEnabled', !!target.artboardEnabled);
      if (target.artboardEnabled && target.artboardRect) {
        const ab = new AD();
        const r = new AD();
        r.putDouble('S:left', target.artboardRect.left);
        r.putDouble('S:top', target.artboardRect.top);
        r.putDouble('S:right', target.artboardRect.right);
        r.putDouble('S:bottom', target.artboardRect.bottom);
        ab.putObject('S:artboardRect', 'S:classFloatRect', r);
        out.putObject('S:artboard', 'S:artboard', ab);
      }
      return out;
    },
    executeAction(evt, d) {
      if (evt === 'C:Mk' && d && d._store['S:artboardRect']) {
        const r = d._store['S:artboardRect'].v._store;
        const nm = d._store['S:using'] ? d._store['S:using'].v._store['C:Nm'].v : 'AB';
        const abId = ++nextAbId;
        const ab = {
          id: abId, name: nm, typename: 'LayerSet', artboardEnabled: true, allLocked: false, visible: true,
          layers: [], parent: doc,
          artboardRect: { left: r['S:left'].v, top: r['S:top'].v, right: r['S:right'].v, bottom: r['S:bottom'].v },
          artLayers: {
            add() {
              const dm = {
                id: ++nextAbId, name: 'dummy', typename: 'ArtLayer', parent: ab, bounds: [uv(0), uv(0), uv(0), uv(0)],
                remove() { const idx = ab.layers.indexOf(dm); if (idx >= 0) ab.layers.splice(idx, 1); }
              };
              ab.layers.unshift(dm);
              return dm;
            }
          },
          get bounds() { return [uv(ab.artboardRect.left), uv(ab.artboardRect.top), uv(ab.artboardRect.right), uv(ab.artboardRect.bottom)]; },
          move(target, placement) {
            for (const arr of [doc.layerSets, doc.layers]) {
              const oldIdx = arr.indexOf(ab);
              if (oldIdx >= 0) arr.splice(oldIdx, 1);
              const idx = arr.indexOf(target);
              if (idx >= 0) arr.splice(placement === 'after' ? idx + 1 : idx, 0, ab);
            }
          }
        };
        ab.layers.forEach = Array.prototype.forEach;
        doc.layerSets.unshift(ab);
        doc.layers.unshift(ab);
        doc.activeLayer = ab;
      } else if (evt === 'S:editArtboardEvent' && d && d._store['S:artboard']) {
        const abObj = d._store['S:artboard'].v;
        if (abObj && abObj._store && abObj._store['S:artboardRect'] && doc.activeLayer) {
          const r = abObj._store['S:artboardRect'].v._store;
          if (d.hasKey('S:changeSizes')) {
            changeSizesCalls++;
            // 真实 PS CC 2018 缺陷：传 changeSizes=1 会把画板矩形塌缩成 0×0（right=left, bottom=top）
            doc.activeLayer.artboardRect = { left: r['S:left'].v, top: r['S:top'].v, right: r['S:left'].v, bottom: r['S:top'].v };
          } else {
            doc.activeLayer.artboardRect = { left: r['S:left'].v, top: r['S:top'].v, right: r['S:right'].v, bottom: r['S:bottom'].v };
          }
        }
      } else if (evt === 'C:slct' && d && d._store['C:null']) {
        const idPart = d._store['C:null'].v._parts.find((p) => p.kind === 'id');
        if (idPart) {
          const found = findById(doc.layerSets, idPart.id);
          if (found) doc.activeLayer = found;
        }
      }
    },
    app: { documents: [doc], activeDocument: doc }
  });

  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), ctx);
  const res = JSON.parse(ctx.Studio.batchArtboards({
    action: 'convert', scope: 'all_top', sizeMode: 'base_layer', bg: 'white', layout: 'row', gapX: 100, dryRun: false
  }));
  assert.equal(res.ok, true);
  assert.equal(changeSizesCalls, 0, '白底建画板与尺寸校准不应触发 CC 2018 会塌缩矩形的 changeSizes=1');
  assert.deepEqual(doc.layerSets.map((ab) => ab.artboardRect), [
    { left: 300, top: 300, right: 1100, bottom: 1100 },
    { left: 1200, top: 300, right: 2000, bottom: 1100 },
    { left: 2100, top: 300, right: 2900, bottom: 1100 }
  ]);
  for (const ab of doc.layerSets) {
    assert.equal(ab.layers.length, 2, `${ab.name} 应保留全部 2 个子层`);
  }

  // arrange 同步画板框同样必须保持 800×800 不塌缩为 0×0
  const resArr = JSON.parse(ctx.Studio.batchArtboards({
    action: 'arrange', scope: 'all_top', layout: 'row', gapX: 200, dryRun: false
  }));
  assert.equal(resArr.ok, true);
  assert.equal(changeSizesCalls, 0);
  assert.deepEqual(doc.layerSets.map((ab) => ab.artboardRect), [
    { left: 300, top: 300, right: 1100, bottom: 1100 },
    { left: 1300, top: 300, right: 2100, bottom: 1100 },
    { left: 2300, top: 300, right: 3100, bottom: 1100 }
  ]);
});

test('batchArtboards 防止 CC 2018 LayerSet AM bounds 滞后缓存导致 Stage 2 重复平移及子层被画板居中对齐（坑 #49）', () => {
  function uv(v) { return { value: v, as() { return this.value; } }; }
  function moveRect(layer, dx, dy) {
    layer._rect.left += dx; layer._rect.top += dy;
    layer._rect.right += dx; layer._rect.bottom += dy;
  }
  const makeChild = (id, name, rect, visible, doc) => ({
    id, name, typename: 'ArtLayer', visible,
    _rect: { ...rect }, parent: null,
    get bounds() {
      // 模拟移出初始 800×800 画布后底图 DOM bounds 被 PS CC 2018 裁成 [0,0,0,0]
      if (this._rect.left >= 800 && name === '底图') return [uv(0), uv(0), uv(0), uv(0)];
      return [uv(this._rect.left), uv(this._rect.top), uv(this._rect.right), uv(this._rect.bottom)];
    },
    translate(dx, dy) { moveRect(this, typeof dx === 'object' ? dx.value : dx, typeof dy === 'object' ? dy.value : dy); },
    move(target, placement) {
      const oldP = this.parent;
      if (oldP && oldP.layers) {
        const i = oldP.layers.indexOf(this);
        if (i >= 0) oldP.layers.splice(i, 1);
      }
      const destParent = target.parent || doc;
      if (destParent && destParent.layers) {
        const ti = destParent.layers.indexOf(target);
        if (ti >= 0) destParent.layers.splice(placement === 'after' ? ti + 1 : ti, 0, this);
        this.parent = destParent;
        // 模拟真实 PS CC 2018：若子层被多推到新画板矩形外部，移入画板时会被自动居中
        if (destParent.artboardEnabled && destParent.artboardRect) {
          const abR = destParent.artboardRect;
          const outOfAb = this._rect.right <= abR.left || this._rect.left >= abR.right || this._rect.bottom <= abR.top || this._rect.top >= abR.bottom;
          if (outOfAb) {
            const w = this._rect.right - this._rect.left;
            const h = this._rect.bottom - this._rect.top;
            const cx = Math.round((abR.left + abR.right) / 2);
            const cy = Math.round((abR.top + abR.bottom) / 2);
            this._rect = { left: cx - Math.round(w / 2), top: cy - Math.round(h / 2), right: cx - Math.round(w / 2) + w, bottom: cy - Math.round(h / 2) + h };
          }
        }
      }
    }
  });

  const makeGroup = (id, name, vis) => {
    const g = {
      id, name, typename: 'LayerSet', artboardEnabled: false, allLocked: false, visible: vis,
      _staleAmRect: { left: 0, top: 0, right: 800, bottom: 800 }, // CC 2018 组级 AM bounds 滞留在 left=0！
      _translateCount: 0,
      layers: [],
      get bounds() { return [uv(0), uv(0), uv(0), uv(0)]; },
      translate(dx, dy) {
        this._translateCount++;
        const nx = typeof dx === 'object' ? dx.value : dx;
        const ny = typeof dy === 'object' ? dy.value : dy;
        for (const c of this.layers) {
          c.visible = true;
          c.translate(nx, ny);
        }
      },
      remove() {
        for (const arr of [doc.layerSets, doc.layers]) {
          const i = arr.indexOf(g);
          if (i >= 0) arr.splice(i, 1);
        }
      }
    };
    const pill = makeChild(id * 10 + 1, `${name}_高轴`, { left: 587, top: 28, right: 769, bottom: 117 }, vis, doc);
    const card = makeChild(id * 10 + 2, '底图', { left: 0, top: 0, right: 800, bottom: 800 }, vis, doc);
    pill.parent = g; card.parent = g;
    g.layers.push(pill, card);
    return g;
  };

  const doc = { id: 108, width: uv(800), height: uv(800), layerSets: [], layers: [], activeLayer: null, suspendHistory(_t, code) { vm.runInContext(code, ctx); } };
  const g1 = makeGroup(1, '2橙', true);
  const g2 = makeGroup(2, '2紫', false); // 整组隐藏，模拟多选隐藏分组场景
  doc.layerSets.push(g1, g2);
  doc.layers.push(g1, g2);
  doc.activeLayer = g1;

  function findById(list, id) {
    for (const item of list) {
      if (Number(item.id) === Number(id)) return item;
      if (item.layers) {
        const sub = findById(item.layers, id);
        if (sub) return sub;
      }
    }
    return null;
  }
  class AD {
    constructor() { this._store = {}; }
    putReference(k, v) { this._store[k] = { k, v }; }
    putObject(k, t, v) { this._store[k] = { k, t, v }; }
    putDouble(k, v) { this._store[k] = { k, v }; }
    putInteger(k, v) { this._store[k] = { k, v }; }
    putString(k, v) { this._store[k] = { k, v }; }
    putBoolean(k, v) { this._store[k] = { k, v }; }
    putEnumerated(k, t, v) { this._store[k] = { k, t, v }; }
    hasKey(k) { return Object.prototype.hasOwnProperty.call(this._store, k); }
    getObjectValue(k) { return this._store[k].v; }
    getDouble(k) { return this._store[k].v; }
    getUnitDoubleValue(k) { return this._store[k].v; }
    getInteger(k) { return this._store[k].v; }
    getBoolean(k) { return !!this._store[k].v; }
  }
  class AR {
    constructor() { this._parts = []; }
    putClass(c) { this._parts.push({ kind: 'class', c }); }
    putProperty(p, k) { this._parts.push({ kind: 'prop', p, k }); }
    putIdentifier(t, id) { this._parts.push({ kind: 'id', t, id }); }
    putEnumerated(t, o, v) { this._parts.push({ kind: 'enum', t, o, v }); }
  }
  let nextAbId = 700;
  const ctx = vm.createContext({
    JSON, Math, Number, String, Array, Object, Boolean, Infinity, isNaN,
    UnitValue: (v) => uv(v),
    Units: { PIXELS: 'px' },
    DialogModes: { NO: 3 },
    ElementPlacement: { PLACEBEFORE: 'before', PLACEAFTER: 'after', PLACEATBEGINNING: 'beginning' },
    charIDToTypeID: (s) => `C:${s.trim()}`,
    stringIDToTypeID: (s) => `S:${s}`,
    ActionDescriptor: AD,
    ActionReference: AR,
    executeActionGet(ref) {
      const idPart = ref._parts.find((p) => p.kind === 'id');
      const target = idPart ? findById(doc.layers, idPart.id) : doc.activeLayer;
      const out = new AD();
      if (!target) return out;
      out.putBoolean('S:artboardEnabled', !!target.artboardEnabled);
      if (target.artboardEnabled && target.artboardRect) {
        const ab = new AD();
        const r = new AD();
        r.putDouble('S:left', target.artboardRect.left); r.putDouble('S:top', target.artboardRect.top);
        r.putDouble('S:right', target.artboardRect.right); r.putDouble('S:bottom', target.artboardRect.bottom);
        ab.putObject('S:artboardRect', 'S:classFloatRect', r);
        out.putObject('S:artboard', 'S:artboard', ab);
      } else {
        const rect = target.typename === 'LayerSet' ? target._staleAmRect : target._rect;
        if (rect) {
          const r = new AD();
          r.putDouble('S:left', rect.left); r.putDouble('S:top', rect.top);
          r.putDouble('S:right', rect.right); r.putDouble('S:bottom', rect.bottom);
          out.putObject('S:bounds', 'S:rect', r);
        }
      }
      return out;
    },
    executeAction(evt, d) {
      if (evt === 'C:Mk' && d && d._store['S:artboardRect']) {
        const r = d._store['S:artboardRect'].v._store;
        const nm = d._store['S:using'] ? d._store['S:using'].v._store['C:Nm'].v : 'AB';
        const ab = {
          id: ++nextAbId, name: nm, typename: 'LayerSet', artboardEnabled: true, allLocked: false, visible: true,
          layers: [], parent: doc,
          artboardRect: { left: r['S:left'].v, top: r['S:top'].v, right: r['S:right'].v, bottom: r['S:bottom'].v },
          artLayers: {
            add() {
              const dm = {
                id: ++nextAbId, name: 'dummy', typename: 'ArtLayer', parent: ab, bounds: [uv(0), uv(0), uv(0), uv(0)],
                remove() { const idx = ab.layers.indexOf(dm); if (idx >= 0) ab.layers.splice(idx, 1); }
              };
              ab.layers.unshift(dm);
              return dm;
            }
          },
          get bounds() { return [uv(ab.artboardRect.left), uv(ab.artboardRect.top), uv(ab.artboardRect.right), uv(ab.artboardRect.bottom)]; },
          move(target, placement) {
            for (const arr of [doc.layerSets, doc.layers]) {
              const oldIdx = arr.indexOf(ab);
              if (oldIdx >= 0) arr.splice(oldIdx, 1);
              const idx = arr.indexOf(target);
              if (idx >= 0) arr.splice(placement === 'after' ? idx + 1 : idx, 0, ab);
            }
          }
        };
        ab.layers.forEach = Array.prototype.forEach;
        doc.layerSets.unshift(ab);
        doc.layers.unshift(ab);
        doc.activeLayer = ab;
      } else if (evt === 'C:slct' && d && d._store['C:null']) {
        const idPart = d._store['C:null'].v._parts.find((p) => p.kind === 'id');
        if (idPart) {
          const found = findById(doc.layerSets, idPart.id);
          if (found) doc.activeLayer = found;
        }
      }
    },
    app: { documents: [doc], activeDocument: doc }
  });

  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), ctx);
  const res = JSON.parse(ctx.Studio.batchArtboards({
    action: 'convert', scope: 'all_top', sizeMode: 'base_layer', bg: 'white', layout: 'row', gapX: 100, dryRun: false
  }));
  assert.equal(res.ok, true);
  assert.equal(g2._translateCount, 1, 'Stage 2 不得因 LayerSet AM bounds 滞后而对 2紫 重复平移');
  const ab2 = doc.layerSets[1];
  const pill2 = ab2.layers.find((c) => c.name === '2紫_高轴');
  // 2紫 在 (900, 0) 内的高轴角标必须保留原右上角相对位置 (900+587, 0+28)，不得被居中成 (1209, 356)
  assert.deepEqual(pill2._rect, { left: 1487, top: 28, right: 1669, bottom: 117 });
});

test('batchArtboards 防止 arrange 1px 舍入误差累积及 ungroup 删占位层前未删空画板导致底层被自动嵌套吸回（坑 #50）', () => {
  function uv(v) { return { value: v, as() { return this.value; } }; }
  const opLog = [];
  const doc = { id: 110, width: uv(1000), height: uv(1000), layerSets: [], layers: [], activeLayer: null, suspendHistory(_t, code) { vm.runInContext(code, ctx); } };
  let ab1Removed = false;
  let nextId = 800;

  const mkChild = (id, name, rect, isGroup) => {
    const ch = {
      id, name, typename: isGroup ? 'LayerSet' : 'ArtLayer', artboardEnabled: false, visible: true,
      _rect: { ...rect }, parent: null,
      layers: isGroup ? [] : undefined,
      get bounds() { return [uv(this._rect.left), uv(this._rect.top), uv(this._rect.right), uv(this._rect.bottom)]; },
      translate(dx, dy) {
        const nx = typeof dx === 'object' ? dx.value : dx;
        const ny = typeof dy === 'object' ? dy.value : dy;
        this._rect.left += nx; this._rect.top += ny; this._rect.right += nx; this._rect.bottom += ny;
      },
      move(target, placement) {
        if (this.parent && this.parent.layers) {
          const i = this.parent.layers.indexOf(this);
          if (i >= 0) this.parent.layers.splice(i, 1);
        }
        const dest = placement === 'beginning' ? target : (target.parent || doc);
        if (dest && dest.layers) {
          const ti = dest.layers.indexOf(target);
          dest.layers.splice(ti >= 0 ? ti : 0, 0, this);
          this.parent = dest;
        }
      }
    };
    return ch;
  };

  const ab1 = {
    id: 10, name: 'G1', typename: 'LayerSet', artboardEnabled: true, allLocked: false, visible: true,
    artboardRect: { left: 500, top: 0, right: 900, bottom: 400 },
    layers: [], parent: doc,
    get bounds() { return [uv(ab1.artboardRect.left), uv(ab1.artboardRect.top), uv(ab1.artboardRect.right), uv(ab1.artboardRect.bottom)]; },
    translate(dx, dy) {
      const nx = typeof dx === 'object' ? dx.value : dx;
      const ny = typeof dy === 'object' ? dy.value : dy;
      for (const c of this.layers) c.translate(nx, ny);
      // 模拟 PS CC 2018 arrange 时 artboardRect 产生 -1px 舍入误差（top=549 而非 550）
      ab1.artboardRect = {
        left: ab1.artboardRect.left + nx,
        top: ab1.artboardRect.top + ny - 1,
        right: ab1.artboardRect.right + nx,
        bottom: ab1.artboardRect.bottom + ny
      };
    },
    remove() {
      ab1Removed = true;
      opLog.push('ab1.remove');
      doc.layerSets = doc.layerSets.filter((x) => x !== ab1);
      doc.layers = doc.layers.filter((x) => x !== ab1);
    }
  };
  const nestedGrp = mkChild(11, '内嵌组', { left: 550, top: 50, right: 650, bottom: 150 }, true);
  const baseArt = mkChild(12, '底图', { left: 500, top: 0, right: 900, bottom: 400 }, false);
  nestedGrp.parent = ab1; baseArt.parent = ab1;
  ab1.layers.push(nestedGrp, baseArt);
  doc.layerSets.push(ab1); doc.layers.push(ab1); doc.activeLayer = ab1;

  function findById(list, id) {
    for (const item of list) {
      if (Number(item.id) === Number(id)) return item;
      if (item.layers) {
        const sub = findById(item.layers, id);
        if (sub) return sub;
      }
    }
    return null;
  }
  doc.layerSets.add = () => {
    const grp = {
      id: ++nextId, name: '组', typename: 'LayerSet', artboardEnabled: false, allLocked: false, visible: true,
      layers: [], parent: doc,
      move(target, placement) {
        for (const arr of [doc.layerSets, doc.layers]) {
          const oi = arr.indexOf(grp); if (oi >= 0) arr.splice(oi, 1);
          const ti = arr.indexOf(target); if (ti >= 0) arr.splice(placement === 'after' ? ti + 1 : ti, 0, grp);
        }
      },
      artLayers: {
        add() {
          const dm = {
            id: ++nextId, name: 'dummy', typename: 'ArtLayer', parent: grp, bounds: [uv(0), uv(0), uv(0), uv(0)],
            remove() {
              opLog.push('dummy.remove');
              const idx = grp.layers.indexOf(dm);
              if (idx >= 0) grp.layers.splice(idx, 1);
              // 模拟 CC 2018：若删占位层时原空画板 ab1 还没被删除，底图会被自动嵌套吸回 ab1
              if (!ab1Removed && ab1.artboardEnabled) {
                const bi = grp.layers.indexOf(baseArt);
                if (bi >= 0) {
                  grp.layers.splice(bi, 1);
                  ab1.layers.push(baseArt);
                  baseArt.parent = ab1;
                }
              }
            }
          };
          grp.layers.unshift(dm);
          return dm;
        }
      }
    };
    doc.layerSets.unshift(grp);
    doc.layers.unshift(grp);
    return grp;
  };

  class AD {
    constructor() { this._store = {}; }
    putReference(k, v) { this._store[k] = { k, v }; }
    putObject(k, t, v) { this._store[k] = { k, t, v }; }
    putDouble(k, v) { this._store[k] = { k, v }; }
    putInteger(k, v) { this._store[k] = { k, v }; }
    putString(k, v) { this._store[k] = { k, v }; }
    putBoolean(k, v) { this._store[k] = { k, v }; }
    putEnumerated(k, t, v) { this._store[k] = { k, t, v }; }
    hasKey(k) { return Object.prototype.hasOwnProperty.call(this._store, k); }
    getObjectValue(k) { return this._store[k].v; }
    getDouble(k) { return this._store[k].v; }
    getUnitDoubleValue(k) { return this._store[k].v; }
    getInteger(k) { return this._store[k].v; }
    getBoolean(k) { return !!this._store[k].v; }
  }
  class AR {
    constructor() { this._parts = []; }
    putClass(c) { this._parts.push({ kind: 'class', c }); }
    putProperty(p, k) { this._parts.push({ kind: 'prop', p, k }); }
    putIdentifier(t, id) { this._parts.push({ kind: 'id', t, id }); }
    putEnumerated(t, o, v) { this._parts.push({ kind: 'enum', t, o, v }); }
  }

  const ctx = vm.createContext({
    JSON, Math, Number, String, Array, Object, Boolean, Infinity, isNaN,
    UnitValue: (v) => uv(v),
    Units: { PIXELS: 'px' },
    DialogModes: { NO: 3 },
    ElementPlacement: { PLACEBEFORE: 'before', PLACEAFTER: 'after', PLACEATBEGINNING: 'beginning' },
    charIDToTypeID: (s) => `C:${s.trim()}`,
    stringIDToTypeID: (s) => `S:${s}`,
    ActionDescriptor: AD,
    ActionReference: AR,
    executeActionGet(ref) {
      const idPart = ref._parts.find((p) => p.kind === 'id');
      const target = idPart ? findById(doc.layers, idPart.id) : doc.activeLayer;
      const out = new AD();
      if (!target) return out;
      out.putBoolean('S:artboardEnabled', !!target.artboardEnabled);
      if (target.artboardEnabled && target.artboardRect) {
        const ab = new AD();
        const r = new AD();
        r.putDouble('S:left', target.artboardRect.left); r.putDouble('S:top', target.artboardRect.top);
        r.putDouble('S:right', target.artboardRect.right); r.putDouble('S:bottom', target.artboardRect.bottom);
        ab.putObject('S:artboardRect', 'S:classFloatRect', r);
        out.putObject('S:artboard', 'S:artboard', ab);
      }
      return out;
    },
    executeAction(evt, d) {
      if (evt === 'S:editArtboardEvent' && d && d._store['S:artboard'] && doc.activeLayer) {
        const r = d._store['S:artboard'].v._store['S:artboardRect'].v._store;
        doc.activeLayer.artboardRect = { left: r['S:left'].v, top: r['S:top'].v, right: r['S:right'].v, bottom: r['S:bottom'].v };
      } else if (evt === 'C:slct' && d && d._store['C:null']) {
        const idPart = d._store['C:null'].v._parts.find((p) => p.kind === 'id');
        if (idPart) {
          const found = findById(doc.layers, idPart.id);
          if (found) doc.activeLayer = found;
        }
      } else if (evt === 'C:setd' && d && d._store['C:T'] && d._store['C:T'].v && d._store['C:T'].v._store['C:Nm']) {
        if (doc.activeLayer) doc.activeLayer.name = d._store['C:T'].v._store['C:Nm'].v;
      }
    },
    app: { documents: [doc], activeDocument: doc }
  });

  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), ctx);
  // 1. arrange 发生 -1px 舍入误差时必须通过 tol=0 精确校对并补发 _editArtboardProps 拉齐到 exact (0, 550, 400, 950)
  const arr = JSON.parse(ctx.Studio.batchArtboards({
    action: 'arrange', scope: 'all_top', layout: 'custom', originMode: 'manual', originX: 0, originY: 550, dryRun: false
  }));
  assert.equal(arr.ok, true);
  assert.deepEqual(ab1.artboardRect, { left: 0, top: 550, right: 400, bottom: 950 });

  // 2. ungroup 必须在 dummy.remove() 之前删除已清空的空画板 ab1，确保底图与内嵌组均留在新组内
  const ug = JSON.parse(ctx.Studio.batchArtboards({
    action: 'cleanup', cleanOp: 'ungroup', scope: 'all', dryRun: false
  }));
  assert.equal(ug.ok, true);
  assert.equal(doc.layerSets.length, 1);
  assert.equal(doc.layerSets[0].layers.length, 2);
  assert.ok(opLog.indexOf('ab1.remove') >= 0 && opLog.indexOf('ab1.remove') < opLog.indexOf('dummy.remove'));
});

test('pickLayerCopySources / scanLayerCopyTargets / copyLayersToTargets 支持跨画板相对坐标复制、独立智能对象与单次撤销', () => {
  const executed = [];
  let nextId = 500;
  function mkLayer(id, name, kind, parent, pos) {
    const lyr = {
      id,
      name,
      typename: kind === 'group' || kind === 'artboard' ? 'LayerSet' : 'ArtLayer',
      kind: kind === 'smartObject' ? 'SMARTOBJECT' : (kind === 'text' ? 'TEXT' : 'NORMAL'),
      artboardEnabled: kind === 'artboard',
      allLocked: false,
      visible: true,
      parent,
      layers: kind === 'group' || kind === 'artboard' ? [] : undefined,
      _x: pos ? pos.x : 0,
      _y: pos ? pos.y : 0,
      _w: pos ? pos.w : 100,
      _h: pos ? pos.h : 100,
      get bounds() { return [uv(this._x), uv(this._y), uv(this._x + this._w), uv(this._y + this._h)]; },
      translate(dx, dy) {
        this._x += typeof dx === 'number' ? dx : dx.value;
        this._y += typeof dy === 'number' ? dy : dy.value;
      },
      duplicate() {
        const nid = nextId++;
        const copy = mkLayer(nid, this.name + ' 拷贝', kind, this.parent, { x: this._x, y: this._y, w: this._w, h: this._h });
        copy._independent = false;
        if (this.parent && this.parent.layers) {
          const idx = this.parent.layers.indexOf(this);
          this.parent.layers.splice(Math.max(0, idx), 0, copy);
        }
        return copy;
      },
      move(anchor, placement) {
        if (this.parent && this.parent.layers) {
          this.parent.layers = this.parent.layers.filter((x) => x !== this);
        }
        if (placement === 'beginning' && anchor && anchor.layers) {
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
      remove() {
        if (this.parent && this.parent.layers) {
          this.parent.layers = this.parent.layers.filter((x) => x !== this);
        }
      }
    };
    return lyr;
  }

  const doc = { id: 88, width: uv(2000), height: uv(1000), layers: [], layerSets: [] };
  const ab1 = mkLayer(10, '画板 1', 'artboard', doc, { x: 0, y: 0, w: 800, h: 800 });
  const ab2 = mkLayer(20, '画板 2', 'artboard', doc, { x: 900, y: 100, w: 800, h: 800 });
  const srcGroup = mkLayer(101, '角标组', 'group', ab1, { x: 20, y: 20, w: 100, h: 100 });
  const srcSo = mkLayer(102, '促销Logo', 'smartObject', ab1, { x: 40, y: 50, w: 80, h: 80 });
  const ab1Bg = mkLayer(103, '底图', 'normal', ab1, { x: 0, y: 0, w: 800, h: 800 });
  ab1.layers = [srcGroup, srcSo, ab1Bg];

  const ab2Title = mkLayer(201, '标题', 'text', ab2, { x: 920, y: 120, w: 200, h: 40 });
  const ab2Bg = mkLayer(202, '底图', 'normal', ab2, { x: 900, y: 100, w: 800, h: 800 });
  ab2.layers = [ab2Title, ab2Bg];

  doc.layers = [ab1, ab2];
  doc.layerSets = [ab1, ab2];
  doc.activeLayer = srcGroup;

  let selectedIds = [101, 102];
  const abRects = {
    10: { left: 0, top: 0, right: 800, bottom: 800 },
    20: { left: 900, top: 100, right: 1700, bottom: 900 }
  };
  let historyCount = 0;
  let mockSelection = [101, 102];
  const expandedMap = { 101: true, 20: false, 30: false };
  const collapsedOrder = [];
  function mkDesc() {
    const store = {};
    return {
      _store: store,
      putReference(k, v) { store[k] = { type: 'ref', v }; },
      putBoolean(k, v) { store[k] = { type: 'bool', v }; },
      putString(k, v) { store[k] = { type: 'str', v }; },
      putObject(k, c, v) { store[k] = { type: 'obj', c, v }; },
      putEnumerated(k, t, v) { store[k] = { type: 'enum', t, v }; }
    };
  }
  function mkRef() {
    const parts = [];
    return {
      _parts: parts,
      putProperty(c, p) { parts.push({ kind: 'prop', c, p }); },
      putIdentifier(c, id) { parts.push({ kind: 'id', c, id }); },
      putEnumerated(c, t, v) { parts.push({ kind: 'enum', c, t, v }); }
    };
  }
  function findAny(container, id) {
    for (const l of (container.layers || [])) {
      if (l.id === id) return l;
      if (l.layers) { const f = findAny(l, id); if (f) return f; }
    }
    return null;
  }

  const sandbox = {
    JSON,
    UnitValue: (v) => ({ value: v }),
    DialogModes: { NO: 'NO', ALL: 'ALL' },
    ElementPlacement: { PLACEBEFORE: 'before', PLACEAFTER: 'after', PLACEATBEGINNING: 'beginning' },
    LayerKind: { SMARTOBJECT: 'SMARTOBJECT', TEXT: 'TEXT', NORMAL: 'NORMAL' },
    stringIDToTypeID: (s) => 'S:' + s,
    charIDToTypeID: (c) => 'C:' + c,
    ActionDescriptor: mkDesc,
    ActionReference: mkRef,
    executeActionGet(ref) {
      const prop = ref._parts.find((p) => p.kind === 'prop');
      const idp = ref._parts.find((p) => p.kind === 'id');
      if (prop && prop.p === 'S:targetLayersIDs') {
        return {
          hasKey: (k) => k === 'S:targetLayersIDs',
          getList: () => ({
            count: selectedIds.length,
            getReference: (idx) => ({ getIdentifier: () => selectedIds[idx] })
          })
        };
      }
      if (prop && prop.p === 'S:layerSectionExpanded' && idp) {
        const exp = expandedMap[idp.id] !== undefined ? expandedMap[idp.id] : false;
        return {
          hasKey: (k) => k === 'S:layerSectionExpanded',
          getBoolean: () => exp
        };
      }
      if (prop && prop.p === 'S:artboard' && idp && abRects[idp.id]) {
        const r = abRects[idp.id];
        return {
          hasKey: (k) => k === 'S:artboard',
          getObjectValue: () => ({
            hasKey: (k) => k === 'S:artboardRect',
            getObjectValue: () => ({ getDouble: (k) => (k === 'S:top' ? r.top : (k === 'S:left' ? r.left : (k === 'S:bottom' ? r.bottom : r.right))) })
          })
        };
      }
      return { hasKey: () => false };
    },
    executeAction(evt, desc) {
      executed.push(evt);
      if (evt === 'C:slct' && desc && desc._store['C:null']) {
        const idp = desc._store['C:null'].v._parts.find((p) => p.kind === 'id');
        if (idp) {
          const f = findAny(doc, idp.id);
          if (f) doc.activeLayer = f;
          const isAdd = !!(desc._store['S:selectionModifier']);
          if (isAdd) mockSelection.push(idp.id);
          else mockSelection = [idp.id];
        }
      } else if (evt === 'S:selectNoLayers') {
        mockSelection = [];
      } else if (evt === 'S:placedLayerMakeCopy') {
        const cur = doc.activeLayer;
        const copy = cur.duplicate();
        copy._independent = true;
        doc.activeLayer = copy;
      } else if (evt === 'C:setd' && desc && desc._store['C:T   ']) {
        const targetStore = desc._store['C:T   '];
        if (targetStore.type === 'obj' && targetStore.v && targetStore.v._store['C:Nm  ']) {
          const nm = targetStore.v._store['C:Nm  '].v;
          if (doc.activeLayer) doc.activeLayer.name = nm;
        } else if (targetStore.type === 'bool' && doc.activeLayer) {
          expandedMap[doc.activeLayer.id] = targetStore.v;
          collapsedOrder.push(doc.activeLayer.id);
        }
      }
    },
    app: { documents: [doc], activeDocument: doc, displayDialogs: 'ALL' }
  };
  doc.suspendHistory = (title, code) => { historyCount++; vm.runInContext(code, context); };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), context);

  // 1. 拾取源图层（同时包含图层组与智能对象）
  const pick = JSON.parse(context.Studio.pickLayerCopySources());
  assert.equal(pick.ok, true, pick.message);
  assert.deepEqual(pick.value.sources.map((s) => s.name), ['角标组', '促销Logo']);

  // 2. 不选目标（保持原选区），扫描默认兜底到画板
  const scan = JSON.parse(context.Studio.scanLayerCopyTargets({ sourceIds: [101, 102], scope: 'auto' }));
  assert.equal(scan.ok, true);
  assert.equal(scan.value.targetCount, 2);
  assert.equal(scan.value.hasExplicitSelected, false);

  // 3. 选中画板 2，执行复制到「底图」上方（开启独立智能对象 + 去掉拷贝后缀 + 相对坐标）
  selectedIds = [20];
  const runRes = JSON.parse(context.Studio.copyLayersToTargets({
    sourceIds: [101, 102],
    scope: 'auto',
    place: 'above',
    refLayer: { id: 202, name: '底图', depth: 0, indexPath: [1], flatIndex: 1, containerId: 20 },
    matchMode: 'name_then_index',
    coordMode: 'artboard_rel',
    independentSO: true,
    stripCopy: true,
    dryRun: false
  }));
  assert.equal(runRes.ok, true, runRes.message);
  assert.equal(runRes.value.appliedTargets, 1);
  assert.equal(runRes.value.copiedCount, 2);
  assert.equal(historyCount, 1, '整批复制必须折叠进单次 suspendHistory');
  assert.deepEqual(ab2.layers.map((l) => l.name), ['标题', '角标组', '促销Logo', '底图'], '保持源图层堆叠顺序且插在底图上方，并去除拷贝后缀');
  assert.equal(ab2.layers[1]._x, 920);
  assert.equal(ab2.layers[1]._y, 120);
  assert.equal(ab2.layers[2]._x, 940);
  assert.equal(ab2.layers[2]._y, 150);
  assert.equal(ab2.layers[2]._independent, true, '开启独立智能对象开关后触发 placedLayerMakeCopy');

  // 4. 坑 #39：参考层带不同「拷贝 N」后缀且各画板层数不一致时，依然精准落到同名基础层上方
  const ab3 = mkLayer(30, '画板 3', 'artboard', doc, { x: 1800, y: 100, w: 800, h: 800 });
  const ab3Top = mkLayer(301, '主图', 'normal', ab3, { x: 1800, y: 100, w: 800, h: 800 });
  const ab3Mid = mkLayer(302, '装饰', 'normal', ab3, { x: 1800, y: 100, w: 800, h: 800 });
  const ab3Base = mkLayer(303, '底图 拷贝 23', 'normal', ab3, { x: 1800, y: 100, w: 800, h: 800 });
  ab3.layers = [ab3Top, ab3Mid, ab3Base];
  doc.layers.push(ab3);
  doc.layerSets.push(ab3);
  abRects[30] = { left: 1800, top: 100, right: 2600, bottom: 900 };
  selectedIds = [30];
  const ab2BaseCopy = mkLayer(203, '底图 拷贝 20', 'normal', ab2, { x: 900, y: 100, w: 800, h: 800 });
  ab2.layers.push(ab2BaseCopy);
  const resSuffix = JSON.parse(context.Studio.copyLayersToTargets({
    sourceIds: [102],
    scope: 'auto',
    place: 'above',
    refLayer: { id: 203, name: '底图 拷贝 20', depth: 0, indexPath: [4], flatIndex: 4, reverseIndex: 0, containerId: 20 },
    matchMode: 'name_then_index',
    coordMode: 'artboard_rel',
    independentSO: false,
    stripCopy: true,
    dryRun: false
  }));
  assert.equal(resSuffix.ok, true, resSuffix.message);
  assert.deepEqual(ab3.layers.map((l) => l.name), ['主图', '装饰', '促销Logo', '底图 拷贝 23'], '不同画板层数不同且参考层带「拷贝 23」后缀时应精准插在「底图 拷贝 23」上方');

  // 5. v1.27.4：scanLayerCopyTargets 跨画板聚合汇总（包含仅第 3 画板才有的层 + 拷贝变体统计）及关键词/缺层跳过
  selectedIds = [];
  const aggScan = JSON.parse(context.Studio.scanLayerCopyTargets({ sourceIds: [101], scope: 'artboards' }));
  assert.equal(aggScan.ok, true);
  assert.ok(aggScan.value.refCandidates.some((c) => c.name === '装饰' && c.hitCount === 1), '第 3 画板特有的图层也应聚合出现在候选参考层里');
  const baseAgg = aggScan.value.refCandidates.find((c) => c.baseName === '底图');
  assert.ok(baseAgg && baseAgg.hitCount === 3 && baseAgg.totalTargets === 3 && baseAgg.hasCopyVariant === true, '跨画板同名与拷贝变体应去重汇总并标记命中数');

  const kwRun = JSON.parse(context.Studio.copyLayersToTargets({
    sourceIds: [102],
    scope: 'artboards',
    place: 'above',
    matchMode: 'contains',
    missingPolicy: 'skip',
    refKeyword: '装饰',
    refKind: 'any',
    skipSourceHome: true,
    dryRun: true
  }));
  assert.equal(kwRun.ok, true);
  assert.equal(kwRun.value.appliedTargets, 1, '仅画板 3 含有「装饰」，缺层的画板 2 必须跳过不乱插');

  // 6. 坑 #40：执行完后不能全部选中画板或分组，且复制进去的分组及其外层容器保持收起不打开
  const copiedGroup = ab2.layers.find((l) => l.name === '角标组');
  assert.ok(copiedGroup && expandedMap[copiedGroup.id] === false, '复制进去的图层组「角标组」必须收起不打开');
  assert.equal(expandedMap[20], false, '外层目标画板 2 保持收起');
  assert.ok(collapsedOrder.indexOf(copiedGroup.id) < collapsedOrder.indexOf(20), '必须先收起内部复制出来的分组，再收起外层画板（防止选中子组把外层画板重新弹开）');
  assert.deepEqual(mockSelection, [], '执行完后必须取消选区，不能把目标画板或分组全部选中');
});

test('pickLayerCopySources 与 scanLayerCopyTargets 走 AM 快速路径与惰性扫描，不触发全树与未选中画板读取（坑 #41）', () => {
  let unselectedChildReads = 0;
  let artboardRectReads = 0;
  const doc = { id: 99, name: '30画板压测', layers: [], layerSets: [], activeLayer: null };
  const ab1Layers = [{ id: 1001, name: '组 22', typename: 'LayerSet', parent: null, layers: [] }];
  const ab1 = { id: 100, name: '画板 1', typename: 'LayerSet', artboardEnabled: true, parent: doc, layers: ab1Layers };
  ab1Layers[0].parent = ab1;
  const ab2 = {
    id: 200,
    name: '画板 2（未选中）',
    typename: 'LayerSet',
    artboardEnabled: true,
    parent: doc,
    get layers() {
      unselectedChildReads++;
      return [{ id: 2001, name: '底层', typename: 'ArtLayer', kind: 'NORMAL', parent: ab2 }];
    }
  };
  doc.layers = [ab1, ab2];
  doc.layerSets = [ab1, ab2];
  let selectedIds = [1001];
  const meta = {
    100: { name: '画板 1', kindCode: 7, ab: true, parent: -1 },
    200: { name: '画板 2（未选中）', kindCode: 7, ab: true, parent: -1 },
    1001: { name: '组 22', kindCode: 7, ab: false, parent: 100 }
  };

  const sandbox = {
    JSON,
    DialogModes: { NO: 'NO' },
    LayerKind: { SMARTOBJECT: 'SMARTOBJECT', TEXT: 'TEXT', NORMAL: 'NORMAL' },
    stringIDToTypeID: (s) => 'S:' + s,
    charIDToTypeID: (c) => 'C:' + c,
    ActionReference: function mkRef() {
      const parts = [];
      return {
        _parts: parts,
        putProperty(c, p) { parts.push({ kind: 'prop', c, p }); },
        putIdentifier(c, id) { parts.push({ kind: 'id', c, id }); },
        putEnumerated(c, t, v) { parts.push({ kind: 'enum', c, t, v }); }
      };
    },
    executeActionGet(ref) {
      const prop = ref._parts.find((p) => p.kind === 'prop');
      const idp = ref._parts.find((p) => p.kind === 'id');
      if (prop && prop.p === 'S:targetLayersIDs') {
        return {
          hasKey: (k) => k === 'S:targetLayersIDs',
          getList: () => ({ count: selectedIds.length, getReference: (idx) => ({ getIdentifier: () => selectedIds[idx] }) })
        };
      }
      if (prop && prop.p === 'S:artboard') { artboardRectReads++; return { hasKey: () => false }; }
      if (!prop && idp && meta[idp.id]) {
        const m = meta[idp.id];
        return {
          hasKey: (k) => k === 'S:layerKind' || k === 'C:Nm  ' || k === 'S:artboardEnabled' || k === 'S:parentLayerID',
          getInteger: (k) => (k === 'S:layerKind' ? m.kindCode : m.parent),
          getString: () => m.name,
          getBoolean: () => m.ab
        };
      }
      return { hasKey: () => false };
    },
    app: { documents: [doc], activeDocument: doc }
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), context);

  // 1. AM 快速拾取源图层：不读取未选中画板子层，也不读包围盒
  const pick = JSON.parse(context.Studio.pickLayerCopySources());
  assert.equal(pick.ok, true, pick.message);
  assert.deepEqual(pick.value.sources, [{ id: 1001, name: '组 22', kind: 'group' }]);
  assert.equal(unselectedChildReads, 0, 'pickLayerCopySources 走 AM putIdentifier 时不应遍历文档读取画板子层');

  // 2. 显式选中画板 1 扫描目标：仅收集画板 1 子层，绝不读未选中画板 2 的子层，也不读 artboardRect
  selectedIds = [100];
  const scan = JSON.parse(context.Studio.scanLayerCopyTargets({ sourceIds: [1001], scope: 'auto' }));
  assert.equal(scan.ok, true);
  assert.equal(scan.value.targetCount, 1);
  assert.equal(unselectedChildReads, 0, '选中画板 1 扫目标时不得读取未选中画板 2 的子图层');
  assert.equal(artboardRectReads, 0, 'scanLayerCopyTargets 不得读取 artboardRect 坐标包围盒');

  // 3. 坑 #42：copyLayersToTargets 命中单个目标时走 lazyChildren + refById 缓存，绝不读取未选中画板 2 的子层，也不重复全树 findLayerById
  let findWalkCalls = 0;
  const origFind = context.Studio.findLayerById;
  context.Studio.findLayerById = function () { findWalkCalls++; return origFind.apply(this, arguments); };
  const dryExec = JSON.parse(context.Studio.copyLayersToTargets({
    sourceIds: [1001],
    scope: 'auto',
    place: 'top',
    coordMode: 'keep',
    dryRun: true
  }));
  assert.equal(dryExec.ok, true);
  assert.equal(dryExec.value.appliedTargets, 1);
  assert.equal(unselectedChildReads, 0, '选中画板 1 执行时不得收集未选中画板 2 的子图层');
  assert.equal(findWalkCalls, 0, 'exec 阶段应命中 refById 缓存，零次全树 findLayerById');
});

test('layerCopy 兼容 CC 2018：缺失 parentLayerID 时正确回溯选中子层所属画板，且置顶插入不调用空画板 PLACEATBEGINNING', () => {
  let placeBeginningCalls = 0;
  let nextId = 900;
  function mkLayer(id, name, kind, parent) {
    const lyr = {
      id,
      name,
      typename: kind === 'group' || kind === 'artboard' ? 'LayerSet' : 'ArtLayer',
      kind: kind === 'smartObject' ? 'SMARTOBJECT' : 'NORMAL',
      artboardEnabled: kind === 'artboard',
      allLocked: false,
      visible: true,
      parent,
      layers: kind === 'group' || kind === 'artboard' ? [] : undefined,
      artLayers: (kind === 'group' || kind === 'artboard') ? {
        add() {
          const dummy = {
            id: nextId++,
            _owner: lyr,
            remove() { lyr.layers = lyr.layers.filter((x) => x !== dummy); }
          };
          lyr.layers.unshift(dummy);
          return dummy;
        }
      } : undefined,
      duplicate() {
        const copy = mkLayer(nextId++, this.name + ' 拷贝', kind, this.parent);
        if (this.parent && this.parent.layers) this.parent.layers.unshift(copy);
        return copy;
      },
      move(anchor, placement) {
        if (placement === 'beginning') {
          placeBeginningCalls++;
          throw new Error('Illegal Argument in CC 2018');
        }
        if (this.parent && this.parent.layers) this.parent.layers = this.parent.layers.filter((x) => x !== this);
        const destOwner = anchor._owner || anchor.parent;
        if (destOwner && destOwner.layers) {
          const idx = destOwner.layers.indexOf(anchor);
          destOwner.layers.splice(placement === 'after' ? idx + 1 : Math.max(0, idx), 0, this);
          this.parent = destOwner;
        }
      }
    };
    return lyr;
  }

  const doc = { id: 44, width: uv(1000), height: uv(1000), layers: [], layerSets: [], suspendHistory(_t, code) { vm.runInContext(code, ctx); } };
  const abSrc = mkLayer(10, '源画板', 'artboard', doc);
  const srcItem = mkLayer(101, '角标', 'group', abSrc);
  abSrc.layers = [srcItem];

  const abDest = mkLayer(20, '目标画板', 'artboard', doc);
  const destChild = mkLayer(201, '已有层', 'normal', abDest);
  abDest.layers = [destChild];
  doc.layers = [abSrc, abDest];
  doc.layerSets = [abSrc, abDest];
  doc.activeLayer = destChild;

  // 模拟 PS CC 2018：AM 描述符有 layerKind / Nm / artboardEnabled，但无 parentLayerID
  let selectedIds = [201];
  const ctx = vm.createContext({
    JSON,
    UnitValue: (v) => ({ value: v }),
    DialogModes: { NO: 'NO' },
    ElementPlacement: { PLACEBEFORE: 'before', PLACEAFTER: 'after', PLACEATBEGINNING: 'beginning' },
    LayerKind: { SMARTOBJECT: 'SMARTOBJECT', TEXT: 'TEXT', NORMAL: 'NORMAL' },
    stringIDToTypeID: (s) => 'S:' + s,
    charIDToTypeID: (c) => 'C:' + c,
    ActionDescriptor: function () { const s = {}; return { _store: s, putReference: (k, v) => { s[k] = v; }, putBoolean: (k, v) => { s[k] = v; }, putString: (k, v) => { s[k] = v; }, putObject: (k, c, v) => { s[k] = v; }, putEnumerated: (k, t, v) => { s[k] = v; } }; },
    ActionReference: function () { const p = []; return { _parts: p, putProperty: (c, pr) => p.push({ kind: 'prop', p: pr }), putIdentifier: (c, id) => p.push({ kind: 'id', id }), putEnumerated: (c, t, v) => p.push({ kind: 'enum', c, t, v }) }; },
    executeActionGet(ref) {
      const prop = ref._parts.find((p) => p.kind === 'prop');
      const idp = ref._parts.find((p) => p.kind === 'id');
      if (prop && prop.p === 'S:targetLayersIDs') {
        return { hasKey: (k) => k === 'S:targetLayersIDs', getList: () => ({ count: selectedIds.length, getReference: (idx) => ({ getIdentifier: () => selectedIds[idx] }) }) };
      }
      if (!prop && idp && idp.id === 201) {
        return {
          hasKey: (k) => k === 'S:layerKind' || k === 'C:Nm  ' || k === 'S:artboardEnabled',
          getInteger: () => 5,
          getString: () => '已有层',
          getBoolean: () => false
        };
      }
      return { hasKey: () => false };
    },
    executeAction(evt, desc) {
      if (evt === 'C:slct' && desc && desc._store['C:null']) {
        const idp = desc._store['C:null']._parts.find((p) => p.kind === 'id');
        if (idp) {
          const stack = [...doc.layers];
          while (stack.length) {
            const cur = stack.shift();
            if (cur.id === idp.id) { doc.activeLayer = cur; break; }
            if (cur.layers) stack.push(...cur.layers);
          }
        }
      } else if (evt === 'C:setd' && desc && desc._store['C:T   '] && desc._store['C:T   ']._store && desc._store['C:T   ']._store['C:Nm  '] !== undefined) {
        if (doc.activeLayer) doc.activeLayer.name = desc._store['C:T   ']._store['C:Nm  '];
      }
    },
    app: { documents: [doc], activeDocument: doc }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), ctx);

  // 1. 选中子层 201 扫目标时（无 parentLayerID），应正确回溯所属画板 20 并带出 selectedRefId=201
  const scan = JSON.parse(ctx.Studio.scanLayerCopyTargets({ sourceIds: [101], scope: 'auto' }));
  assert.equal(scan.ok, true);
  assert.equal(scan.value.targetCount, 1);
  assert.equal(scan.value.firstTargetName, '目标画板');
  assert.equal(scan.value.selectedRefId, 201);

  // 2. 置顶插入（placement='inside'）通过临时占位层完成，不调用空画板 PLACEATBEGINNING
  const exec = JSON.parse(ctx.Studio.copyLayersToTargets({
    sourceIds: [101], scope: 'auto', place: 'top', coordMode: 'keep', stripCopy: true, dryRun: false
  }));
  assert.equal(exec.ok, true);
  assert.equal(exec.value.appliedTargets, 1);
  assert.equal(placeBeginningCalls, 0);
  assert.equal(abDest.layers[0].name, '角标');
});

test('renameLayerGroups action=wrap 支持多选图层分别打组、按图层名命名、CC2018占位移入、跳过背景/组/锁定并折叠新建组', () => {
  let nextId = 900;
  let placeBeginningCalls = 0;
  const actions = [];

  function mkContainer(id, name, typename, extra = {}) {
    const c = {
      id,
      name,
      typename,
      allLocked: !!extra.locked,
      artboardEnabled: !!extra.isArtboard,
      layers: [],
      move(anchor, placement) {
        if (this.parent && Array.isArray(this.parent.layers)) {
          const idx = this.parent.layers.indexOf(this);
          if (idx >= 0) this.parent.layers.splice(idx, 1);
        }
        const dest = (placement === 'beginning') ? anchor : anchor.parent;
        this.parent = dest;
        if (placement === 'beginning') {
          dest.layers.unshift(this);
        } else {
          const aIdx = dest.layers.indexOf(anchor);
          dest.layers.splice(aIdx >= 0 ? aIdx : 0, 0, this);
        }
      },
      layerSets: {
        add() {
          const grp = mkContainer(nextId++, '组 ' + nextId, 'LayerSet');
          grp.parent = c;
          c.layers.unshift(grp);
          return grp;
        }
      },
      artLayers: {
        add() {
          const dummy = mkArt(nextId++, '占位层');
          dummy.parent = c;
          c.layers.unshift(dummy);
          return dummy;
        }
      }
    };
    return c;
  }
  function mkArt(id, name, extra = {}) {
    const lyr = {
      id,
      name,
      typename: 'ArtLayer',
      allLocked: !!extra.locked,
      isBackgroundLayer: !!extra.isBackground,
      parent: null,
      move(anchor, placement) {
        if (placement === 'beginning') placeBeginningCalls++;
        if (this.parent && Array.isArray(this.parent.layers)) {
          const idx = this.parent.layers.indexOf(this);
          if (idx >= 0) this.parent.layers.splice(idx, 1);
        }
        const dest = (placement === 'beginning') ? anchor : anchor.parent;
        this.parent = dest;
        if (placement === 'beginning') {
          dest.layers.unshift(this);
        } else {
          const aIdx = dest.layers.indexOf(anchor);
          dest.layers.splice(aIdx >= 0 ? aIdx : 0, 0, this);
        }
      },
      remove() {
        if (this.parent && Array.isArray(this.parent.layers)) {
          const idx = this.parent.layers.indexOf(this);
          if (idx >= 0) this.parent.layers.splice(idx, 1);
        }
      }
    };
    return lyr;
  }

  const doc = mkContainer(1, 'Doc', 'Document');
  const l1 = mkArt(11, '主图产品 拷贝');
  const gExist = mkContainer(12, '已有组', 'LayerSet');
  const lInside = mkArt(13, '画板内文字');
  const ab = mkContainer(14, '画板 1', 'LayerSet', { isArtboard: true });
  ab.layers.push(lInside); lInside.parent = ab;
  const bg = mkArt(15, '背景', { isBackground: true, locked: true });
  l1.parent = doc; gExist.parent = doc; ab.parent = doc; bg.parent = doc;
  doc.layers = [l1, gExist, ab, bg];

  let historyCount = 0;
  doc.suspendHistory = (_title, code) => { historyCount++; vm.runInContext(code, context); };

  const selectedIds = [11, 12, 13, 15];
  const expanded = {};
  const sandbox = {
    JSON,
    DialogModes: { NO: 'NO', ALL: 'ALL' },
    ElementPlacement: { PLACEBEFORE: 'before', PLACEATBEGINNING: 'beginning' },
    charIDToTypeID: (s) => s,
    stringIDToTypeID: (s) => s,
    ActionReference: function () {
      this.ops = [];
      this.putProperty = (k, v) => this.ops.push(['putProperty', k, v]);
      this.putEnumerated = (a, b, c) => this.ops.push(['putEnumerated', a, b, c]);
      this.putIdentifier = (cls, id) => this.ops.push(['putIdentifier', cls, id]);
    },
    ActionDescriptor: function () {
      this.fields = {};
      this.putReference = (k, v) => { this.fields[k] = v.ops; };
      this.putBoolean = (k, v) => { this.fields[k] = v; };
      this.putString = (k, v) => { this.fields[k] = v; };
      this.putEnumerated = (k, t, v) => { this.fields[k] = [t, v]; };
      this.putObject = (k, t, d) => { this.fields[k] = { type: t, fields: d.fields }; };
    },
    executeActionGet: (ref) => {
      const prop = ref.ops.find((o) => o[0] === 'putProperty');
      const idOp = ref.ops.find((o) => o[0] === 'putIdentifier');
      if (prop && prop[2] === 'targetLayersIDs') {
        return {
          hasKey: (k) => k === 'targetLayersIDs',
          getList: () => ({ count: selectedIds.length, getReference: (i) => ({ getIdentifier: () => selectedIds[i] }) })
        };
      }
      if (prop && prop[2] === 'artboardEnabled' && idOp) {
        return { hasKey: (k) => k === 'artboardEnabled', getBoolean: () => idOp[2] === 14 };
      }
      if (prop && prop[2] === 'layerSectionExpanded' && idOp) {
        return { hasKey: () => false };
      }
      return { hasKey: () => false };
    },
    executeAction: (evt, desc) => {
      actions.push({ evt, fields: desc.fields });
      if (evt === 'setd' && desc.fields['T   '] === false) {
        const prevSlct = [...actions].reverse().find((a) => a.evt === 'slct');
        if (prevSlct) {
          const idOp = prevSlct.fields['null'].find((o) => o[0] === 'putIdentifier');
          if (idOp) expanded[idOp[2]] = false;
        }
      } else if (evt === 'setd' && desc.fields['T   '] && desc.fields['T   '].fields) {
        const newNm = desc.fields['T   '].fields['Nm  '];
        const prevSlct = [...actions].reverse().find((a) => a.evt === 'slct');
        const idOp = prevSlct && prevSlct.fields['null'].find((o) => o[0] === 'putIdentifier');
        if (idOp) {
          const find = (arr) => {
            for (const x of arr) {
              if (x.id === idOp[2]) return x;
              if (x.layers) { const r = find(x.layers); if (r) return r; }
            }
            return null;
          };
          const target = find(doc.layers);
          if (target) target.name = newNm;
        }
      }
    },
    app: { documents: [doc], activeDocument: doc, displayDialogs: 'ALL' }
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), context);

  // dryRun 不建组、不记历史
  const dry = JSON.parse(context.Studio.renameLayerGroups({
    action: 'wrap', scope: 'selected', wrapGroup: 'skip', stripCopy: false, dryRun: true
  }));
  assert.equal(dry.ok, true);
  assert.equal(dry.value.wrapped, 2);
  assert.equal(dry.value.skippedGroup, 1);
  assert.equal(historyCount, 0);

  // 实际执行：仅 1 次 suspendHistory、不调用空容器 PLACEATBEGINNING、保持原位置、折叠新组
  const res = JSON.parse(context.Studio.renameLayerGroups({
    action: 'wrap', scope: 'selected', wrapGroup: 'skip', stripCopy: false, collapse: true, dryRun: false
  }));
  assert.equal(res.ok, true);
  assert.equal(res.value.wrapped, 2);
  assert.equal(historyCount, 1);
  assert.equal(placeBeginningCalls, 0, '必须通过临时占位层移动，严禁在 CC2018 上对空组调用 PLACEATBEGINNING');
  assert.equal(doc.layers[0].typename, 'LayerSet');
  assert.equal(doc.layers[0].name, '主图产品 拷贝');
  assert.equal(doc.layers[0].layers.length, 1);
  assert.equal(doc.layers[0].layers[0], l1);
  assert.equal(doc.layers[1], gExist);
  assert.equal(ab.layers[0].typename, 'LayerSet');
  assert.equal(ab.layers[0].name, '画板内文字');
  assert.equal(ab.layers[0].layers[0], lInside);
  assert.equal(expanded[doc.layers[0].id], false);
  assert.equal(expanded[ab.layers[0].id], false);
  assert.equal(actions[actions.length - 1].evt, 'selectNoLayers', '分别打组执行完后必须取消全部选中，不保留选中状态');
});

test('renameLayerGroups action=smart 支持批量将图层与非空分组转为智能对象、去拷贝、跳过空组/已有智能对象并取消选中', () => {
  const actions = [];
  let nextSoId = 800;
  const l1 = { id: 11, name: '主图产品 拷贝', typename: 'ArtLayer', allLocked: false, isBackgroundLayer: false, kind: 'NORMAL' };
  const child1 = { id: 21, name: '组内层', typename: 'ArtLayer', allLocked: false, isBackgroundLayer: false, kind: 'NORMAL' };
  const gNonEmpty = { id: 12, name: '包装组', typename: 'LayerSet', allLocked: false, artboardEnabled: false, layers: [child1] };
  const gEmpty = { id: 13, name: '空组', typename: 'LayerSet', allLocked: false, artboardEnabled: false, layers: [] };
  const lAlreadySo = { id: 14, name: '已有智能', typename: 'ArtLayer', allLocked: false, isBackgroundLayer: false, kind: 'SMARTOBJECT' };
  const bg = { id: 15, name: '背景', typename: 'ArtLayer', allLocked: true, isBackgroundLayer: true, kind: 'NORMAL' };

  let historyCount = 0;
  const doc = {
    id: 7,
    layers: [l1, gNonEmpty, gEmpty, lAlreadySo, bg],
    activeLayer: l1,
    suspendHistory(_title, code) { historyCount++; vm.runInContext(code, context); }
  };

  const selectedIds = [11, 12, 21, 13, 14, 15];
  const sandbox = {
    JSON,
    DialogModes: { NO: 'NO', ALL: 'ALL' },
    LayerKind: { SMARTOBJECT: 'SMARTOBJECT', NORMAL: 'NORMAL' },
    charIDToTypeID: (s) => s,
    stringIDToTypeID: (s) => s,
    ActionReference: function () {
      this.ops = [];
      this.putProperty = (k, v) => this.ops.push(['putProperty', k, v]);
      this.putEnumerated = (a, b, c) => this.ops.push(['putEnumerated', a, b, c]);
      this.putIdentifier = (cls, id) => this.ops.push(['putIdentifier', cls, id]);
    },
    ActionDescriptor: function () {
      this.fields = {};
      this.putReference = (k, v) => { this.fields[k] = v.ops; };
      this.putBoolean = (k, v) => { this.fields[k] = v; };
      this.putString = (k, v) => { this.fields[k] = v; };
      this.putEnumerated = (k, t, v) => { this.fields[k] = [t, v]; };
      this.putObject = (k, t, d) => { this.fields[k] = { type: t, fields: d.fields }; };
    },
    executeActionGet: (ref) => {
      const prop = ref.ops.find((o) => o[0] === 'putProperty');
      const idOp = ref.ops.find((o) => o[0] === 'putIdentifier');
      if (prop && prop[2] === 'targetLayersIDs') {
        return {
          hasKey: (k) => k === 'targetLayersIDs',
          getList: () => ({ count: selectedIds.length, getReference: (i) => ({ getIdentifier: () => selectedIds[i] }) })
        };
      }
      if (prop && prop[2] === 'artboardEnabled' && idOp) {
        return { hasKey: (k) => k === 'artboardEnabled', getBoolean: () => false };
      }
      return { hasKey: () => false };
    },
    executeAction: (evt, desc) => {
      actions.push({ evt, fields: desc.fields });
      if (evt === 'slct' && desc.fields['null']) {
        const idOp = desc.fields['null'].find((o) => o[0] === 'putIdentifier');
        if (idOp) {
          const hit = doc.layers.find((x) => x.id === idOp[2]);
          if (hit) doc.activeLayer = hit;
        }
      } else if (evt === 'newPlacedLayer' && doc.activeLayer) {
        const idx = doc.layers.indexOf(doc.activeLayer);
        const so = {
          id: nextSoId++,
          name: doc.activeLayer.name,
          typename: 'ArtLayer',
          allLocked: false,
          isBackgroundLayer: false,
          kind: 'SMARTOBJECT'
        };
        if (idx >= 0) doc.layers.splice(idx, 1, so);
        doc.activeLayer = so;
      } else if (evt === 'setd' && desc.fields['T   '] && desc.fields['T   '].fields && doc.activeLayer) {
        doc.activeLayer.name = desc.fields['T   '].fields['Nm  '];
      } else if (evt === 'selectNoLayers') {
        doc.activeLayer = null;
      }
    },
    app: { documents: [doc], activeDocument: doc, displayDialogs: 'ALL' }
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'jsx', 'bridge.jsx'), 'utf8').replace(/^#.*$/gm, ''), context);

  const dry = JSON.parse(context.Studio.renameLayerGroups({
    action: 'smart', scope: 'selected', existingSmart: 'skip', stripCopy: true, dryRun: true
  }));
  assert.equal(dry.ok, true);
  assert.equal(dry.value.converted, 2);
  assert.equal(dry.value.skippedSmart, 1);
  assert.equal(dry.value.skippedOther, 3, '应跳过组内子层、空组与背景层');
  assert.equal(historyCount, 0);

  const res = JSON.parse(context.Studio.renameLayerGroups({
    action: 'smart', scope: 'selected', existingSmart: 'skip', stripCopy: true, dryRun: false
  }));
  assert.equal(res.ok, true);
  assert.equal(res.value.converted, 2);
  assert.equal(historyCount, 1);
  assert.equal(doc.layers[0].kind, 'SMARTOBJECT');
  assert.equal(doc.layers[0].name, '主图产品');
  assert.equal(doc.layers[1].kind, 'SMARTOBJECT');
  assert.equal(doc.layers[1].name, '包装组');
  assert.equal(actions.filter((a) => a.evt === 'newPlacedLayer').length, 2);
  assert.equal(actions[actions.length - 1].evt, 'selectNoLayers');
});
