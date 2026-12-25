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
  assert.equal(actions.length, 4, '每组必须先 slct(putIdentifier, MkVs=false) 再 setd(Ordn/Trgt, Nm)');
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
