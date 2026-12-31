const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const cssPath = path.join(root, 'shared', 'panel.css');
const raw = fs.readFileSync(cssPath, 'utf8');
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

// 规范写在 docs/ui-style-guide.md 里，但「写下来」拦不住任何人。
// 这个文件把规范里最容易破的四条变成会失败的断言：
//   1. Chromium 61 黑名单语法（降级是静默的，界面只是"没生效"，很难查）
//   2. 字号 / 圆角必须落在既有阶梯内（否则界面开始长出第二套比例）
//   3. 不透明颜色只能是 :root 里的 token（否则换主题时会有元素不跟）
//   4. 模板骨架里的 class 必须真实存在（否则复制过去是个死的）
// 改规范里这些数值时，同步改这里的白名单——两处不一致本身就是错误。

const FONT_SIZES = new Set(['10', '11', '11.5', '12', '12.5', '13', '14']);
const RADII = new Set(['0', '1px', '2px', '3px', '4px', '5px', '6px', '7px', '8px', '9px', '10px', '50%']);

test('panel.css 不包含 Chromium 61 不支持的语法', () => {
  const banned = [
    [/:has\(/, ':has() 需要 Chromium 105+'],
    [/:is\(/, ':is() 需要 Chromium 88+'],
    [/:where\(/, ':where() 需要 Chromium 88+'],
    [/clamp\(/, 'clamp() 需要 Chromium 79+'],
    [/conic-gradient/, 'conic-gradient 需要 Chromium 69+'],
    [/accent-color/, 'accent-color 需要 Chromium 93+'],
    [/aspect-ratio/, 'aspect-ratio 需要 Chromium 88+'],
    [/(?<![-\w])inset\s*:/, 'inset 简写需要 Chromium 87+，请写 top/right/bottom/left'],
    [/(?<!min)max\(/, 'max() 需要 Chromium 79+'],
    [/(?<![-\w])min\(/, 'min() 需要 Chromium 79+'],
    [/(?<!grid-)gap\s*:/, 'flex/grid 的 gap 简写需要 Chromium 66+，请写 grid-gap']
  ];
  const hits = banned.filter(([re]) => re.test(css)).map(([, why]) => why);
  assert.deepEqual(hits, [], '这些规则在 PS 2018–2020 的 CEP 上会被整条丢弃：\n  ' + hits.join('\n  '));
});

test('字号只能取规范阶梯里的值', () => {
  const found = new Set([...css.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => m[1]));
  const extra = [...found].filter((v) => !FONT_SIZES.has(v)).sort();
  assert.deepEqual(extra, [], '出现了阶梯外的字号：' + extra.join(', ') +
    'px。若确实需要新档位，先改 docs/ui-style-guide.md 2.1 节并说明理由。');
});

test('圆角只能取规范阶梯里的值', () => {
  const found = new Set();
  for (const m of css.matchAll(/border-radius:\s*([^;}]+)/g)) {
    // 简写如 border-radius:6px 已覆盖；分写法（左上/右下）取不到，规范里也不用
    for (const part of m[1].trim().split(/\s+/)) found.add(part);
  }
  const extra = [...found].filter((v) => !RADII.has(v)).sort();
  assert.deepEqual(extra, [], '出现了阶梯外的圆角：' + extra.join(', ') +
    '。阶梯见 docs/ui-style-guide.md 3.2 节。');
});

test('不透明颜色只能来自 :root 的 token', () => {
  // 把 :root 块挖掉，剩下的地方出现不透明色值就意味着「没有走 token」，
  // 换主题时这块不会跟，浅色下会留下一块深色。
  const outside = css.replace(/:root(?:\[[^\]]*\])?\{[^}]*\}/g, '');
  const ALLOWED_HEX = new Set(['#fff']); // 预览图上的序号角标：叠加在图上，必须与图上内容解耦
  const hex = [...outside.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
  const badHex = [...new Set(hex)].filter((h) => !ALLOWED_HEX.has(h.toLowerCase()));
  assert.deepEqual(badHex, [], '这些字面色值应该改成 var(--token)：' + badHex.join(', '));

  const rgbOpaque = [...css.matchAll(/rgba?\([^)]*\)/g)]
    .map((m) => m[0])
    .filter((v) => !v.startsWith('rgba(') || /,\s*1(\.0*)?\s*\)$/.test(v));
  assert.deepEqual([...new Set(rgbOpaque)], [],
    '不透明 rgb() 应该改成 var(--token)；只有半透明叠加（光晕、遮罩、渐变）允许用 rgba。');
});

test('焦点线用 inset 阴影画，不用 outline 边框', () => {
  // Chromium 61 的 outline 永远是直角，套在圆角控件上像贴了张方纸；outline-offset 还会伸出容器。
  // 所以焦点一律 box-shadow:inset（跟随圆角），outline 只用来清零浏览器默认框。
  const values = [...new Set([...css.matchAll(/outline:\s*([^;}]+)/g)].map((m) => m[1].trim()))];
  const bad = values.filter((v) => v !== '0' && v !== 'none');
  assert.deepEqual(bad, [], '这些 outline 用了实际线条（直角 + 破坏圆角）：' + bad.join(', ') +
    '。焦点请改用 box-shadow:inset 0 0 0 1px var(--focus-line)。');
  assert.equal(/outline-offset/.test(css), false,
    '出现了 outline-offset：说明又在用 outline 画焦点框了。Chromium 61 下它是直角且会溢出容器。');
});

test('var() 引用的 token 都已在 :root 定义', () => {
  const defined = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
  const missing = [...used].filter((v) => !defined.has(v)).sort();
  assert.deepEqual(missing, [], '这些 token 没有定义，会用成透明/继承值：' + missing.join(', '));
});
test('三套主题（深/浅/PS 灰）定义了同一组 token', () => {
  // 少一个 token 不会报错，只会「某个控件在新主题下还是旧主题的颜色」——最难查的一类问题。
  const block = (attr) => {
    const re = new RegExp(':root' + (attr ? '\\[data-theme="' + attr + '"\\]' : '') + '\\{([^}]*)\\}');
    const m = css.match(re);
    return m ? new Set([...m[1].matchAll(/(--[a-z0-9-]+)\s*:/g)].map((x) => x[1])) : new Set();
  };
  const base = block('');
  const light = block('light');
  const ps = block('ps');
  assert.ok(base.size > 10, '没解析到 :root 的 token 列表');
  for (const [name, set] of [['浅色', light], ['PS 灰', ps]]) {
    const missing = [...base].filter((t) => !set.has(t)).sort();
    assert.deepEqual(missing, [], name + '主题缺这些 token（会沿用深色值）：' + missing.join(', '));
    const extra = [...set].filter((t) => !base.has(t)).sort();
    assert.deepEqual(extra, [], name + '主题多出这些 token（深色里没有，等于死值）：' + extra.join(', '));
  }
});

test('模板骨架里的 class 都能在 panel.css 找到定义', () => {
  const defined = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
  const skeleton = fs.readFileSync(path.join(root, '..', 'docs', 'ui-template', 'skeleton.html'), 'utf8');
  const used = new Set();
  for (const m of skeleton.matchAll(/class="([^"]+)"/g)) {
    for (const c of m[1].split(/\s+/)) if (c) used.add(c);
  }
  const missing = [...used].filter((c) => !defined.has(c)).sort();
  assert.deepEqual(missing, [], '模板里用了不存在的 class（复制过去不会有样式）：' + missing.join(', '));
});

// ── DOM 结构守卫 ──────────────────────────────────────────────
// 两端共用一份 panel.js / panel.css，DOM id 就是它俩的接口。id 一旦悄悄分叉，
// 症状是「某个按钮在一端没反应」而不是报错——曾经真的发生过。
const htmlIds = (rel) => new Set(
  [...fs.readFileSync(path.join(root, rel), 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
);

// 必须与规范 5.5 节的登记表逐字一致。差异可以有，但必须是被思考和登记过的差异。
const HOST_DOM_DIFF = { cep: ['start-service'], uxp: ['cost-confirm'] };

test('CEP 与 UXP 的 DOM 差异与规范 5.5 节的登记表一致', () => {
  const cep = htmlIds(path.join('cep', 'index.html'));
  const uxp = htmlIds(path.join('uxp', 'index.html'));
  const onlyCep = [...cep].filter((x) => !uxp.has(x)).sort();
  const onlyUxp = [...uxp].filter((x) => !cep.has(x)).sort();
  assert.deepEqual(onlyCep, [...HOST_DOM_DIFF.cep].sort(),
    'CEP 独有的 id 与登记表不符。若是有意的结构差异，请先改规范 5.5 节和这里的 HOST_DOM_DIFF。');
  assert.deepEqual(onlyUxp, [...HOST_DOM_DIFF.uxp].sort(),
    'UXP 独有的 id 与登记表不符。若是有意的结构差异，请先改规范 5.5 节和这里的 HOST_DOM_DIFF。');
});

test('模板骨架覆盖两端面板的全部 id', () => {
  // 骨架是「照抄就能用」的东西。少一个 id，复制过去就是一个点了没反应的按钮。
  // 口径是 CEP ∪ UXP 的并集：骨架保持全量，落地时按 5.5 节的差异表删掉不属于当前端的那 1~2 行。
  const real = new Set([
    ...htmlIds(path.join('cep', 'index.html')),
    ...htmlIds(path.join('uxp', 'index.html'))
  ]);
  const skeleton = htmlIds(path.join('..', 'docs', 'ui-template', 'skeleton.html'));
  const missing = [...real].filter((x) => !skeleton.has(x)).sort();
  assert.deepEqual(missing, [], '骨架缺这些 id（复制过去会丢功能）：' + missing.join(', '));
  const extra = [...skeleton].filter((x) => !real.has(x)).sort();
  assert.deepEqual(extra, [], '骨架多出这些 id（两端面板里都没有，会误导后来者）：' + extra.join(', '));
});

// 结构守卫：常显的参数行里只能放「每次都要看一眼」的量——质量（编辑/溶图）与
// 输出档位（放大）。三件事一起被钉住：
//   ① 这两个控件必须在 .param-row 里，不能退回折叠区
//   ② #count / #seed / #size 必须**不存在**（它们只服务已下线的文生图）
//   ③ 倍率十字不在参数行里（它是模式专属区，位置和语义都不一样）
// 来历：v1.5 把三个短参数从折叠区提到常显；v1.23 文生图下线，那三个参数一起删，
// 换成质量档。这条断言是跟着改动一起搬的，不然它会替一个不存在的界面继续把关。
test('常显参数行只放质量档与输出档位，且已下线的参数不再出现', () => {
  for (const host of ['cep', 'uxp']) {
    const html = fs.readFileSync(path.join(root, host, 'index.html'), 'utf8');
    const row = html.match(/<div id="param-row" class="param-row">([\s\S]*?)<\/div>/);
    assert.ok(row, host + ' 缺少 #param-row（质量档与输出档位必须并排常显）');
    for (const id of ['quality', 'whole', 'upscale-tier']) {
      assert.ok(row[1].includes('id="' + id + '"'), host + ' 的参数行里缺少 #' + id);
    }
    for (const id of ['count', 'seed', 'size', 'strength']) {
      assert.equal(html.includes('id="' + id + '"'), false,
        host + ' 里还留着 #' + id + '：它只服务已下线的文生图，留着就是假旋钮');
    }
    assert.equal(html.includes('id="advanced"'), false,
      host + ' 主面板不应再保留空壳 #advanced 折叠区（低频偏好请归入 #settings 设置页）');
    if (host === 'uxp') {
      const settings = html.match(/<section id="settings"[^>]*>([\s\S]*?)<\/section>/);
      assert.ok(settings && settings[1].includes('id="cost-confirm"'),
        'UXP 的 #cost-confirm 必须位于设置页 #settings 内');
    }
    // 倍率十字是模式专属区：它由画布透明边推导，和「每次都看一眼的参数」不是一类东西。
    assert.ok(!row[1].includes('id="scale-grid"'), host + ' 把倍率十字挪进参数行了');
  }
});

// v1.25 结构守卫：主面板「先选模式 .modes → 再选渠道与模型 #route-switcher」，设置页用按钮网格 .channel-grid（无下拉框）。
test('主面板模式栏在前、渠道模型分段轨 #route-switcher 紧跟其后，设置页使用按钮网格', () => {
  for (const host of ['cep', 'uxp']) {
    const html = fs.readFileSync(path.join(root, host, 'index.html'), 'utf8');
    const modesIdx = html.indexOf('<nav class="modes"');
    const switcherIdx = html.indexOf('id="route-switcher"');
    assert.ok(modesIdx > 0, host + ' 找不到操作模式栏 .modes');
    assert.ok(switcherIdx > modesIdx, host + ' 的 #route-switcher 必须位于模式栏 .modes 之后');
    assert.equal(/<button id="provider"/.test(html), false, host + ' 不应保留已移除的顶部 #provider 信号行');
    assert.ok(html.includes('id="channel-grid"'), host + ' 设置页缺少按钮化渠道网格 #channel-grid');
    assert.ok(html.includes('id="model-route-pills"'), host + ' 设置页缺少模型点亮轨 #model-route-pills');
    assert.equal(/id="openai-model"/.test(html), false, host + ' 不应残留旧版模型下拉框 #openai-model');
  }
});

// 十字布局不是 grid-area 写在 label 类上，而是 `label[for="top"]` 这类选择器钉住的。
// 把 for 改成别的值（或漏写），布局不会报错，只会静默退化成一横排——排查时很难往这想。
test('倍率十字的四个 label 必须按方向名绑定 for，布局依赖它', () => {
  for (const host of ['cep', 'uxp']) {
    const html = fs.readFileSync(path.join(root, host, 'index.html'), 'utf8');
    const grid = html.match(/<div id="scale-grid" class="scale-grid">([\s\S]*?)<\/div>/);
    assert.ok(grid, host + ' 缺少 #scale-grid');
    for (const dir of ['top', 'right', 'bottom', 'left']) {
      assert.ok(new RegExp('for="' + dir + '"').test(grid[1]), host + ' 的倍率 label 缺少 for="' + dir + '"');
      assert.ok(new RegExp('id="' + dir + '"').test(grid[1]), host + ' 缺少 #' + dir);
    }
  }
});

// 倍率框推导成功时是「读数」，但它仍然得是个框——而且要和可编辑时长得一样。
// 曾经用「边框透明」表达只读，真机上就只剩四个数字浮在标签右边，看着像控件没渲染出来。
// 现在的口径：框体不动，只把数字调灰。
test('只读倍率框保留实线框体，不许去边框或改成虚线', () => {
  const rule = css.match(/\.scale-grid\.derived\s+input\{([^}]*)\}/);
  assert.ok(rule, 'panel.css 里找不到 .scale-grid.derived input 规则');
  const body = rule[1].replace(/\s+/g, '');
  assert.ok(!/border(-(color|style|width))?:(transparent|none|0)/.test(body),
    '只读态动了边框：框会消失成一串裸数字，四个方向必须始终是实线框');
  assert.ok(!/border-style/.test(body), '只读态不要改边框样式，实线是四个方向统一的口径');
  assert.match(body, /color:var\(--text-dim\)/, '只读与可编辑的区别只剩数字颜色');
});

// 280px 窄面板下 4 列分段每格只有 ~60px，放长文案必然挤成省略号（v1.25 踩过「原生 v1b...」的坑）。
test('窄屏分段控件防挤字：4 列分段只放短词，协议栏保持 3 项明确协议', () => {
  for (const host of ['cep', 'uxp']) {
    const html = fs.readFileSync(path.join(root, host, 'index.html'), 'utf8');
    for (const m of html.matchAll(/<div[^>]*class="[^"]*\bsegmented\b[^"]*"[^>]*data-count="4"[^>]*>([\s\S]*?)<\/div>/g)) {
      const labels = [...m[1].matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((b) => b[1].trim());
      for (const text of labels) {
        assert.ok(text.length <= 4,
          `${host} 的 4 列分段按钮「${text}」过长（${text.length} 字）：280px 窄面板里会被挤成省略号，请改用 2 列或 3 列`);
      }
    }
    for (const m of html.matchAll(/<div[^>]*class="[^"]*\bsegmented\b[^"]*"[^>]*data-count="5"[^>]*>([\s\S]*?)<\/div>/g)) {
      const labels = [...m[1].matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((b) => b[1].trim());
      for (const text of labels) {
        assert.ok(text.length <= 2,
          `${host} 的 5 列分段按钮「${text}」过长（${text.length} 字）：280px 窄面板里每格仅 ~47px，必须控制在 2 字短词`);
      }
    }
    const proto = html.match(/<div id="proto-buttons"[^>]*>([\s\S]*?)<\/div>/);
    assert.ok(proto, host + ' 缺少 #proto-buttons');
    assert.match(proto[0], /data-count="3"/, host + ' 的 #proto-buttons 应为 3 列一排');
    const protos = [...proto[1].matchAll(/data-proto="([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(protos, ['native', 'vertex', 'openai'],
      host + ' 的接口协议应保留 3 项明确协议（native / vertex / openai）');
  }
});

// 绿色包覆盖升级曾因 Copy-Item 不带 \* 通配符，把新版 service 塞进 service\service，
// 导致面板是新版、后台实际运行的是旧版。把脚本关键防线钉进测试，防止回退。
test('绿色包安装脚本覆盖升级不会套娃，且包含链接保护与旧服务清理', () => {
  const script = fs.readFileSync(path.join(root, '..', 'release', 'bundle', 'install.ps1'), 'utf8');
  assert.equal(
    /Copy-Item\s+-Path\s+\(Join-Path\s+\$root\s+\$name\)\s+-Destination\s+\(Join-Path\s+\$target\s+\$name\)/.test(script),
    false,
    'install.ps1 覆盖 runtime/service 时缺少 \\* 通配符，会导致目标已存在时套娃成 service\\service'
  );
  assert.match(script, /Join-Path\s+\$root\s+"\$name\\\*"/, 'install.ps1 必须用 "$name\\*" 通配符覆盖子目录内容');
  assert.match(script, /ReparsePoint/, 'install.ps1 必须保护开发态 Junction/符号链接，避免误覆写仓库源码');
  assert.match(script, /Stop-Process/, 'install.ps1 覆盖前必须停掉旧版后台本地服务进程');
});

// 防止发版时只改了某一个 manifest 或 package.json，导致设置页误报「前后端版本不一致」。
test('前后端与两端清单版本号五处完全一致', () => {
  const repoRoot = path.join(root, '..');
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
  const svcPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'service', 'package.json'), 'utf8')).version;
  const uxpManifest = JSON.parse(fs.readFileSync(path.join(root, 'uxp', 'manifest.json'), 'utf8')).version;
  const cepXml = fs.readFileSync(path.join(root, 'cep', 'CSXS', 'manifest.xml'), 'utf8');
  const cepBundle = (cepXml.match(/ExtensionBundleVersion="([^"]+)"/) || [])[1];
  const cepExt = (cepXml.match(/<Extension\s+Id="org\.studio\.aiimg\.panel"\s+Version="([^"]+)"/) || [])[1];
  const { PANEL_VERSION } = require(path.join(root, 'shared', 'channel-view.js'));

  assert.equal(svcPkg, rootPkg, 'service/package.json 与根 package.json 版本不一致');
  assert.equal(uxpManifest, rootPkg, 'hosts/uxp/manifest.json 与根 package.json 版本不一致');
  assert.equal(cepBundle, rootPkg, 'CEP ExtensionBundleVersion 与根 package.json 版本不一致');
  assert.equal(cepExt, rootPkg, 'CEP Extension Version 与根 package.json 版本不一致');
  assert.equal(PANEL_VERSION, rootPkg, 'channel-view.js 的 PANEL_VERSION 与根 package.json 版本不一致');
});

test('顶部功能入口为 4×2 独立图标按键（20 项一级直达 + 自动更多折叠），无二级 #edit-submode 条', () => {
  const expectedTools = [
    'edit', 'retouch', 'portrait', 'blend', 'expand', 'upscale', 'cutout', 'decompose',
    'remove', 'scene', 'grade', 'relight', 'restore', 'text', 'translate', 'extractText', 'variation', 'groupRename', 'artboard', 'layerCopy'
  ];
  assert.match(css, /\.modes\{[^}]*grid-template-columns:repeat\(4,1fr\)/, '.modes 应为 4 列独立按钮网格');
  for (const host of ['cep', 'uxp']) {
    const html = fs.readFileSync(path.join(root, host, 'index.html'), 'utf8');
    const nav = html.match(/<nav class="modes"[^>]*>([\s\S]*?)<\/nav>/);
    assert.ok(nav, host + ' 缺少 .modes 导航区');
    const ids = [...nav[1].matchAll(/data-tool-id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids, expectedTools, host + ' 的 19 个独立功能入口顺序或 ID 不匹配');
    assert.equal(html.includes('id="edit-submode"'), false, host + ' 不应保留已合并升级的二级 #edit-submode');
  }
});

test('全局选中态统一为 --accent-veil 底 + 1px var(--accent) 全周描边，禁止残留底部 2px 横线', () => {
  assert.equal(/inset\s+0\s+-2px\s+0\s+0\s+var\(--accent\)/.test(css), false, 'panel.css 不应残留旧版底部 2px 琥珀横线选中态');
  const bordered = [/\.mode\.active\{([^}]+)\}/, /\.mode-more\.has-active\{([^}]+)\}/, /\.channel-card-btn\.active\{([^}]+)\}/];
  for (const re of bordered) {
    const m = css.match(re);
    assert.ok(m, '缺少选中态规则: ' + re);
    assert.ok(m[1].includes('var(--accent-veil)'), re + ' 必须使用 var(--accent-veil) 底色');
    assert.ok(m[1].includes('border-color:var(--accent)'), re + ' 必须使用 border-color:var(--accent)');
  }
  const borderless = [/\.track-item\.active\{([^}]+)\}/, /\.model-pick-btn\.bound\{([^}]+)\}/, /\.seg\.active\{([^}]+)\}/];
  for (const re of borderless) {
    const m = css.match(re);
    assert.ok(m, '缺少无边框选中态规则: ' + re);
    assert.ok(m[1].includes('var(--accent-veil)'), re + ' 必须使用 var(--accent-veil) 底色');
    assert.ok(m[1].includes('inset 0 0 0 1px var(--accent)'), re + ' 必须使用 inset 0 0 0 1px var(--accent) 全周描边');
  }
});

test('全局下拉框 <select> 统一自定义暗房箭头与 30px 基准高度，禁止原生折行或简写覆盖箭头', () => {
  const selectRule = css.match(/(?:^|[\r\n}])select\{([^}]+)\}/);
  assert.ok(selectRule, 'panel.css 缺少全局 select{} 基准规则');
  const body = selectRule[1];
  assert.ok(body.includes('-webkit-appearance:none'), '全局 select 必须禁用 -webkit-appearance');
  assert.ok(body.includes('appearance:none'), '全局 select 必须禁用 appearance');
  assert.ok(body.includes('background-image:var(--select-arrow)'), '全局 select 必须使用随主题联动的 var(--select-arrow) 箭头');
  assert.ok(body.includes('height:30px'), '全局 select 必须锁定 30px 基准高度');
  assert.ok(body.includes('border-radius:6px'), '全局 select 必须统一 6px 圆角');
  assert.match(css, /select::picker-icon\{display:none\}/, '必须独立隐藏现代 Chromium 的 select::picker-icon，防止与自定义箭头重叠成双箭头');
  assert.match(css, /select option\{[^}]*background:var\(--surface\)/, '必须定义 select option 深浅主题底色');

  for (const [name, re] of [
    ['.param-row select', /\.param-row select\{([^}]+)\}/],
    ['.advanced-fields select', /\.advanced-fields select\{([^}]+)\}/],
    ['.settings select', /\.settings select\{([^}]+)\}/]
  ]) {
    const m = css.match(re);
    assert.ok(m, '缺少区域下拉规则: ' + name);
    assert.equal(/(?<![-\w])background\s*:/.test(m[1]), false,
      name + ' 禁止使用 background 简写（会冲掉全局自定义箭头 var(--select-arrow)），如需改底色请用 background-color');
    assert.equal(/display\s*:\s*block/.test(m[1]), false,
      name + ' 禁止对 select 写 display:block（易破坏原生盒模型导致折行或高度漂移）');
  }
});

test('全局对齐与同排等高基准：参数行 30px 齐平、设置行 34px 齐平、横向容器统一垂直居中', () => {
  const paramRow = css.match(/\.param-row\{([^}]+)\}/);
  assert.ok(paramRow && paramRow[1].includes('align-items:stretch'), '.param-row 必须 align-items:stretch 保证同排控件底顶齐平');
  const paramLabel = css.match(/\.param-row label\{([^}]+)\}/);
  assert.ok(paramLabel && paramLabel[1].includes('flex-direction:column') && paramLabel[1].includes('justify-content:flex-end'),
    '.param-row label 必须纵向底对齐，防止同排标签和控件错位');

  const paramSelect = css.match(/\.param-row select\{([^}]+)\}/);
  const paramInput = css.match(/\.param-row input\{([^}]+)\}/);
  const checkBox = css.match(/\.param-row label\.param-check>\.check-box\{([^}]+)\}/);
  for (const [name, m] of [['.param-row select', paramSelect], ['.param-row input', paramInput], ['.check-box', checkBox]]) {
    assert.ok(m && m[1].includes('height:30px'), name + ' 必须锁定 height:30px，确保参数行内下拉框/输入框/复选盒严格等高');
  }

  const advSelect = css.match(/\.advanced-fields select\{([^}]+)\}/);
  const advNumber = css.match(/\.advanced-fields input\[type=number\]\{([^}]+)\}/);
  assert.ok(advSelect && advSelect[1].includes('height:30px'), '.advanced-fields select 必须锁定 height:30px');
  assert.ok(advNumber && advNumber[1].includes('height:30px'), '.advanced-fields input[type=number] 必须锁定 height:30px');

  const setInput = css.match(/\.settings input\{([^}]+)\}/);
  const setSelect = css.match(/\.settings select\{([^}]+)\}/);
  const addMini = css.match(/\.custom-add-row \.mini\{([^}]+)\}/);
  for (const [name, m] of [['.settings input', setInput], ['.settings select', setSelect], ['.custom-add-row .mini', addMini]]) {
    assert.ok(m && m[1].includes('height:34px'), name + ' 必须锁定 height:34px，确保设置页输入与同行按钮严格等高');
  }

  const headTitle = css.match(/\.settings-head h2\{([^}]+)\}/);
  assert.ok(headTitle && headTitle[1].includes('white-space:nowrap') && headTitle[1].includes('text-overflow:ellipsis'),
    '.settings-head h2 必须单行不折行（280px 窄屏溢出省略），避免把顶栏撑高错位');
  const viewerMini = css.match(/\.viewer-tools \.mini\{([^}]+)\}/);
  assert.ok(viewerMini && viewerMini[1].includes('height:26px') && viewerMini[1].includes('white-space:nowrap'),
    '.viewer-tools .mini 必须锁定 height:26px 且不折行，与右侧 26×26 关闭图标按钮严格等高');

  const centerRows = [
    ['.top', /\.top\{([^}]+)\}/],
    ['.field-head', /\.field-head\{([^}]+)\}/],
    ['.group-head', /\.group-head\{([^}]+)\}/],
    ['.channel-edit-head', /\.channel-edit-head\{([^}]+)\}/],
    ['.history-bar', /\.history-bar\{([^}]+)\}/],
    ['.viewer-tools', /\.viewer-tools\{([^}]+)\}/],
    ['.custom-add-row', /\.custom-add-row\{([^}]+)\}/],
    ['.advanced-fields label', /\.advanced-fields label\{([^}]+)\}/]
  ];
  for (const [name, re] of centerRows) {
    const m = css.match(re);
    assert.ok(m && m[1].includes('align-items:center'), name + ' 横向单行容器必须使用 align-items:center 垂直居中对齐');
  }

  for (const [name, re] of [
    ['.mini', /(?:^|[\r\n}])\.mini\{([^}]+)\}/],
    ['.seg', /(?:^|[\r\n}])\.seg\{([^}]+)\}/],
    ['.track-item', /(?:^|[\r\n}])\.track-item\{([^}]+)\}/]
  ]) {
    const m = css.match(re);
    assert.ok(m && m[1].includes('align-items:center') && m[1].includes('justify-content:center'),
      name + ' 按钮必须使用 flex 水平垂直居中，避免靠 padding 估算偏移');
  }
});

test('统一输入条、预览应用、历史回填与模板导出导入控件齐备', () => {
  assert.match(css, /\.input-strip\{/, 'panel.css 缺少 .input-strip 样式');
  assert.match(css, /\.viewer-actions\{/, 'panel.css 缺少 .viewer-actions 样式');
  const menuRule = css.match(/\.ui-select-menu\{([^}]+)\}/);
  assert.ok(menuRule && menuRule[1].includes('display:none'), '.ui-select-menu 关闭态必须为 display:none，避免绝对定位菜单撑高 scrollHeight 出现幽灵滚动条');
  const requiredIds = [
    'input-strip', 'src-merged', 'src-active',
    'ref-empty-bar', 'ref-bar', 'ref-pick-layer', 'ref-pick-file', 'ref-swap-layer', 'ref-swap-file', 'ref-clear',
    'viewer-apply', 'history-replay', 'tpl-export', 'tpl-import', 'tpl-io-status'
  ];
  for (const [name, html] of [
    ['cep', fs.readFileSync(path.join(root, 'cep', 'index.html'), 'utf8')],
    ['uxp', fs.readFileSync(path.join(root, 'uxp', 'index.html'), 'utf8')],
    ['skeleton', fs.readFileSync(path.join(root, '..', 'docs', 'ui-template', 'skeleton.html'), 'utf8')]
  ]) {
    for (const id of requiredIds) {
      assert.ok(html.includes('id="' + id + '"'), name + ' 缺少 #' + id);
    }
    const viewerSection = html.match(/<section id="viewer"[\s\S]*?<\/section>/);
    assert.ok(viewerSection && viewerSection[0].includes('id="viewer-apply"'), name + ' 的 #viewer-apply 必须在 #viewer 覆盖层内');
  }
});

test('参数调整模块视觉与文案统一：相邻行紧凑间距、触发器内边距齐平、选项中点无混用空格', () => {
  assert.match(css, /\.param-row\+\.param-row\{margin-top:8px\}/, '相邻 .param-row 应使用 8px 紧凑间距，避免像独立区块');
  const trig = css.match(/\.ui-select-trigger\{([^}]+)\}/);
  assert.ok(trig && trig[1].includes('padding:0 26px 0 9px'), '.ui-select-trigger 内边距应与原生 select (0 26px 0 9px) 齐平');
  const chev = css.match(/\.ui-select-chevron\{([^}]+)\}/);
  assert.ok(chev && chev[1].includes('right:9px'), '.ui-select-chevron 右偏移应与原生 select 箭头 (right:9px) 齐平');
  const checkBox = css.match(/\.param-row label\.param-check>\.check-box\{([^}]+)\}/);
  assert.ok(checkBox && checkBox[1].includes('padding:0 9px'), '.check-box 左右内边距应与 select/input (9px) 齐平');
  const advCheck = css.match(/\.advanced-fields input\[type=checkbox\]\{([^}]+)\}/);
  assert.ok(advCheck && advCheck[1].includes('width:14px') && advCheck[1].includes('height:14px'), '.advanced-fields 复选框尺寸应与参数行一致 (14×14)');

  for (const [name, rel] of [
    ['cep', path.join('cep', 'index.html')],
    ['uxp', path.join('uxp', 'index.html')],
    ['skeleton', path.join('..', 'docs', 'ui-template', 'skeleton.html')]
  ]) {
    const html = fs.readFileSync(path.join(root, rel), 'utf8');
    const row = html.match(/<div id="param-row" class="param-row">([\s\S]*?)<\/div>/);
    assert.ok(row, name + ' 缺少 #param-row');
    assert.ok(/id="scene-blend-row" class="wide\b/.test(row[1]), name + ' 的 #scene-blend-row 应带 wide 类避免在 280px 下被挤压');
    assert.ok(/id="grade-style-row" class="wide\b/.test(row[1]), name + ' 的 #grade-style-row 应带 wide 类避免在 280px 下被挤压');
    assert.ok(/id="variation-strength-row" class="wide\b/.test(row[1]), name + ' 的 #variation-strength-row 应带 wide 类避免在 280px 下被挤压');
    assert.ok(/id="variation-keep-row" class="variation-keep-wrap\b/.test(html), name + ' 的 #variation-keep-row 应使用满宽 .variation-keep-wrap 多选胶囊组');
    assert.equal(/id="variation-text-row" class="[^"]*\bwide\b/.test(html), false, name + ' 的 #variation-text-row 应与 #quality-row 同为标准列宽，保证两行中缝对齐');
    for (const m of html.matchAll(/<div[^>]*class="param-row[^"]*"[^>]*>([\s\S]*?)<\/div>/g)) {
      const options = [...m[1].matchAll(/<option[^>]*>([^<]+)<\/option>/g)].map((o) => o[1]);
      for (const opt of options) {
        assert.equal(/\s·\s/.test(opt), false, `${name} 参数选项「${opt}」不应在中点两侧加空格，统一用紧凑「·」`);
        assert.equal(/超分（/.test(opt), false, `${name} 参数选项「${opt}」不应混用全角括号，统一用「超分·…」`);
      }
    }
  }
});

test('自定义下拉菜单展开方向同时受视口底部与 .panel 底边约束，防止底部裁切', () => {
  const motion = fs.readFileSync(path.join(root, 'shared', 'motion.js'), 'utf8');
  assert.match(motion, /panelEl\s*=\s*box\.closest\s*\?\s*box\.closest\('\.panel'\)/,
    'motion.js 必须读取 .panel 容器底边位置，防止 CEP 底部空间不足时向下展开被裁切');
  assert.match(motion, /Math\.min\(spaceBelowVp,\s*spaceBelowPanel\)/,
    'motion.js 必须取视口底部与 .panel 底部的较小剩余空间来决定 flip-up');
});

test('预览卡「应用」与 .apply-all 按钮使用琥珀微光强调态（避免 PS 灰底色下灰蒙蒙不明显）', () => {
  const previewBtn = css.match(/\.preview button\{([^}]+)\}/);
  const applyAllBtn = css.match(/\.apply-all button\{([^}]+)\}/);
  for (const [label, match] of [['.preview button', previewBtn], ['.apply-all button', applyAllBtn]]) {
    assert.ok(match, '缺少 ' + label + ' 样式');
    assert.ok(match[1].includes('var(--accent-veil)'), label + ' 应使用 var(--accent-veil) 底提高可点识别度');
    assert.ok(match[1].includes('var(--accent)'), label + ' 应使用 var(--accent) 边线清晰区分画面与操作区');
    assert.ok(match[1].includes('font-weight:600'), label + ' 应使用 600 字重保证文字清晰醒目');
  }
});

test('CEP 与 UXP main.js 对 presetKind、promptRuleFor 与 applySnapshot 下拉同步保持一致', () => {
  const cepMain = fs.readFileSync(path.join(root, 'cep', 'js', 'main.js'), 'utf8');
  const uxpMain = fs.readFileSync(path.join(root, 'uxp', 'src', 'main.js'), 'utf8');

  for (const [label, src] of [['CEP', cepMain], ['UXP', uxpMain]]) {
    const pk = src.match(/function presetKind\(mode\)\s*\{([\s\S]*?)\n\s*\}/);
    assert.ok(pk, label + ' 缺少 presetKind');
    const idxPresetTool = pk[1].indexOf('if (presetTool)');
    const idxRetouch = pk[1].indexOf("editSubmode === 'retouch'");
    assert.ok(idxPresetTool !== -1 && idxRetouch !== -1 && idxPresetTool < idxRetouch,
      label + ' 的 presetKind 必须先判断 presetTool 再判断 editSubmode，防止残留精修/人像模板');

    const applyFn = src.match(/function applySnapshot\(snap\)\s*\{([\s\S]*?)\n\s*\}[\s\S]*?history-replay/);
    assert.ok(applyFn, label + ' 缺少 applySnapshot');
    for (const id of ['quality', 'remove-scope', 'scene-blend', 'grade-style', 'relight-dir', 'variation-strength', 'upscale-mode', 'extract-depth']) {
      assert.ok(applyFn[1].includes(`'${id}'`), `${label} 的 applySnapshot 必须通过 StudioMotion.syncSelect 同步 #${id}`);
    }
  }

  assert.match(uxpMain, /const pr = promptRuleFor\(mode, !!\(refState && refPolicyFor\(mode\)\)\);/,
    'UXP modeChanged 必须调用 promptRuleFor 同步提示词规则与参考图免填提示');
  for (const tool of ['remove', 'grade', 'relight', 'restore', 'translate', 'variation']) {
    assert.ok(uxpMain.includes(`presetTool === '${tool}'`), `UXP modeChanged 必须包含 ${tool} 专用占位符`);
  }
  const htmlFiles = [
    ['CEP', path.join(root, 'cep', 'index.html')],
    ['UXP', path.join(root, 'uxp', 'index.html')],
    ['骨架', path.join(root, '..', 'docs', 'ui-template', 'skeleton.html')],
    ['live.html', path.join(root, '..', 'preview', 'live.html')]
  ];
  for (const [name, fp] of htmlFiles) {
    const html = fs.readFileSync(fp, 'utf8');
    assert.match(
      html,
      /id="variation-keep"[^>]*class="segmented"[^>]*data-count="4"[^>]*>[\s\S]*data-keep="layout"[\s\S]*data-keep="subject"[\s\S]*data-keep="portrait"[\s\S]*data-keep="style"/,
      name + ' 的 #variation-keep 必须为 4 项可多选胶囊组（layout / subject / portrait / style）'
    );
  }
});

test('图层组批处理模式 groupRename 控件与预览区在两端及模板中完整一致', () => {
  assert.match(css, /\.group-rename-preview\{/, 'panel.css 缺少 .group-rename-preview 样式');
  const groupIds = [
    'group-rename-note', 'group-action-seg', 'group-scope', 'group-dir', 'group-rename-kind-row', 'group-rename-kind',
    'group-rename-row', 'group-new-name-row', 'group-new-name', 'group-seq-pos-row', 'group-seq-pos',
    'group-find-row', 'group-find', 'group-replace-row', 'group-replace',
    'group-wrap-scope-row', 'group-wrap-scope', 'group-wrap-group-row', 'group-wrap-group',
    'group-wrap-row', 'group-wrap-strip-copy-row', 'group-wrap-strip-copy', 'group-wrap-collapse-row', 'group-wrap-collapse',
    'group-smart-scope-row', 'group-smart-scope', 'group-smart-existing-row', 'group-smart-existing',
    'group-smart-row', 'group-smart-strip-copy-row', 'group-smart-strip-copy',
    'group-format', 'group-format-label', 'group-digits',
    'group-extra-row', 'group-start', 'group-strip', 'group-strip-text', 'group-rename-dir-row', 'group-rename-dir',
    'group-clean-row', 'group-strip-copy', 'group-preview-btn', 'group-rename-preview'
  ];
  for (const [name, fp] of [
    ['CEP', path.join(root, 'cep', 'index.html')],
    ['UXP', path.join(root, 'uxp', 'index.html')],
    ['骨架', path.join(root, '..', 'docs', 'ui-template', 'skeleton.html')],
    ['live.html', path.join(root, '..', 'preview', 'live.html')]
  ]) {
    const html = fs.readFileSync(fp, 'utf8');
    for (const id of groupIds) {
      assert.ok(html.includes('id="' + id + '"'), name + ' 缺少 #' + id);
    }
    assert.match(html, /id="group-action-seg"[^>]*data-count="5"/, name + ' 的 #group-action-seg 必须为 5 段操作');
    for (const wideId of ['group-start-row', 'group-new-name-row', 'group-find-row', 'group-wrap-scope-row', 'group-wrap-strip-copy-row', 'group-smart-scope-row']) {
      assert.match(html, new RegExp('id="' + wideId + '"[^>]*class="[^"]*\\bwide\\b'),
        name + ' 的 #' + wideId + ' 必须带 .wide 与左列中缝对齐');
    }
  }
  const cepMain = fs.readFileSync(path.join(root, 'cep', 'js', 'main.js'), 'utf8');
  const uxpMain = fs.readFileSync(path.join(root, 'uxp', 'src', 'main.js'), 'utf8');
  for (const [label, src] of [['CEP', cepMain], ['UXP', uxpMain]]) {
    assert.match(src, /\$\('group-clean-row'\)\.classList\.toggle\('hidden',\s*!onGroup\s*\|\|\s*!cleanOnly\)/,
      label + ' 的 syncGroupRenameControls 必须在「批量加序号」下隐藏 #group-clean-row，仅在「批量去前后缀」显示');
    assert.match(src, /groupStripCopy:\s*groupAction === 'clean'/,
      label + ' 的 values() 仅在「批量去前后缀」开启 groupStripCopy，不在「批量加序号」重复清理拷贝后缀');
    assert.match(src, /\$\('group-wrap-row'\)\.classList\.toggle\('hidden',\s*!\(onGroup\s*&&\s*wrapOnly\)\)/,
      label + ' 的 syncGroupRenameControls 必须仅在「分别打组」下显示 #group-wrap-row');
    assert.match(src, /\$\('group-smart-row'\)\.classList\.toggle\('hidden',\s*!\(onGroup\s*&&\s*smartOnly\)\)/,
      label + ' 的 syncGroupRenameControls 必须仅在「转为智能」下显示 #group-smart-row');
  }
});

test('画板批处理模式 artboard 控件与预览区在两端及模板中完整一致，且保持默认 100px 间距与无效项隐藏联动', () => {
  const artboardIds = [
    'artboard-note', 'artboard-action-seg', 'ab-scope-row', 'ab-scope', 'ab-naming-row', 'ab-naming',
    'ab-sort-row', 'ab-sort', 'ab-clean-op-row', 'ab-clean-op', 'ab-clean-scope-row', 'ab-clean-scope',
    'ab-size-row', 'ab-size-mode-row', 'ab-size-mode', 'ab-overflow-row', 'ab-overflow',
    'ab-layout-row', 'ab-layout-wrap', 'ab-layout', 'ab-layout-keep', 'ab-cols-row', 'ab-cols', 'ab-bg-row', 'ab-bg',
    'ab-gaps-row', 'ab-gap-x-row', 'ab-gap-x', 'ab-gap-y-row', 'ab-gap-y', 'ab-align-row', 'ab-align',
    'ab-custom-row', 'ab-origin-row', 'ab-origin-mode', 'ab-manual-row', 'ab-ox-row', 'ab-ox', 'ab-oy-row', 'ab-oy',
    'artboard-preview-btn', 'artboard-preview'
  ];
  for (const [name, fp] of [
    ['CEP', path.join(root, 'cep', 'index.html')],
    ['UXP', path.join(root, 'uxp', 'index.html')],
    ['骨架', path.join(root, '..', 'docs', 'ui-template', 'skeleton.html')],
    ['live.html', path.join(root, '..', 'preview', 'live.html')]
  ]) {
    const html = fs.readFileSync(fp, 'utf8');
    for (const id of artboardIds) {
      assert.ok(html.includes('id="' + id + '"'), name + ' 缺少 #' + id);
    }
    assert.match(html, /id="artboard-action-seg"[^>]*data-count="3"/, name + ' 的 #artboard-action-seg 必须为 3 段操作');
    assert.match(html, /id="ab-gap-x"[^>]*value="100"/, name + ' 的 #ab-gap-x 默认间距应为 100px');
    assert.match(html, /id="ab-gap-y"[^>]*value="100"/, name + ' 的 #ab-gap-y 默认间距应为 100px');
    assert.equal(html.includes('ab-padding'), false, name + ' 不应包含已移除的边距留白控件');
    for (const wideId of ['ab-scope-row', 'ab-clean-op-row', 'ab-size-mode-row', 'ab-layout-wrap', 'ab-gap-x-row', 'ab-origin-row', 'ab-ox-row']) {
      assert.match(html, new RegExp('id="' + wideId + '"[^>]*class="wide\\b'),
        name + ' 的 #' + wideId + ' 必须带 .wide 与左列中缝对齐');
    }
  }
  const cepMain = fs.readFileSync(path.join(root, 'cep', 'js', 'main.js'), 'utf8');
  const uxpMain = fs.readFileSync(path.join(root, 'uxp', 'src', 'main.js'), 'utf8');
  for (const [label, src] of [['CEP', cepMain], ['UXP', uxpMain]]) {
    assert.match(src, /const showAlign = showGaps && !\(isConvert && sizeMode === 'inherit'\)|var showAlign = showGaps && !\(isConvert && sizeMode === 'inherit'\)/,
      label + ' 的 syncArtboardControls 必须在「继承文档/首画板」时隐藏对齐基准');
    assert.match(src, /layout === 'col'[\s\S]*左对齐/,
      label + ' 的 syncArtboardControls 在纵向单列时应切为左/中/右对齐文案');
    assert.match(src, /#ab-bg-row[\s\S]*#ab-align-row|ab-bg-row[\s\S]*ab-align-row/,
      label + ' 的 syncArtboardControls 必须动态重排 #ab-bg-row 与 #ab-align-row 维持两列中缝对齐');
  }
});

test('定点复制模式 layerCopy 控件与预览区在两端及模板中完整一致，且保持两列中缝对齐与选项规范', () => {
  const lcIds = [
    'layer-copy-note', 'lc-source-strip', 'lc-src-label', 'lc-src-hint', 'lc-pick-btn',
    'lc-tgt-label', 'lc-tgt-hint', 'lc-scan-btn', 'lc-place-row', 'lc-place', 'lc-so-mode-row', 'lc-so-mode',
    'lc-target-row', 'lc-ref-layer-row', 'lc-ref-layer', 'lc-ref-keyword-row', 'lc-ref-keyword',
    'lc-ref-index-row', 'lc-ref-index-label', 'lc-ref-index', 'lc-match-row', 'lc-match',
    'lc-more', 'lc-scope-row', 'lc-scope', 'lc-missing-row', 'lc-missing', 'lc-missing-index-opt',
    'lc-name-rule-row', 'lc-name-rule', 'lc-ref-kind-row', 'lc-ref-kind', 'lc-ref-depth-row', 'lc-ref-depth',
    'lc-coord-mode-row', 'lc-coord-mode', 'lc-strip-copy-row', 'lc-strip-copy', 'lc-skip-home-row', 'lc-skip-home',
    'layer-copy-preview-btn', 'layer-copy-preview'
  ];
  for (const [name, fp] of [
    ['CEP', path.join(root, 'cep', 'index.html')],
    ['UXP', path.join(root, 'uxp', 'index.html')],
    ['骨架', path.join(root, '..', 'docs', 'ui-template', 'skeleton.html')],
    ['live.html', path.join(root, '..', 'preview', 'live.html')]
  ]) {
    const html = fs.readFileSync(fp, 'utf8');
    for (const id of lcIds) {
      assert.ok(html.includes('id="' + id + '"'), name + ' 缺少 #' + id);
    }
    for (const wideId of ['lc-place-row', 'lc-ref-layer-row', 'lc-ref-keyword-row', 'lc-ref-index-row']) {
      assert.match(html, new RegExp('id="' + wideId + '"[^>]*class="[^"]*\\bwide\\b'),
        name + ' 的 #' + wideId + ' 必须带 .wide 与左列中缝对齐');
    }
    assert.match(html, /<details id="lc-more"[^>]*>\s*<summary>[^<]+<\/summary>\s*<div class="advanced-fields">/,
      name + ' 必须将低频定点复制参数收进默认折叠的 #lc-more .advanced-fields');
  }
  assert.match(css, /\.advanced-fields \.ui-select\{flex:none;width:136px\}/,
    'panel.css 的 .advanced-fields .ui-select 必须锁定固定右列宽，防止撑满整行把左侧标签挤成竖排');
  assert.match(css, /\.advanced-fields label>span\{[^}]*white-space:nowrap/,
    'panel.css 的 .advanced-fields label>span 必须禁止折行，避免标签竖排重叠');
  const cepMain = fs.readFileSync(path.join(root, 'cep', 'js', 'main.js'), 'utf8');
  const uxpMain = fs.readFileSync(path.join(root, 'uxp', 'src', 'main.js'), 'utf8');
  for (const [label, src] of [['CEP', cepMain], ['UXP', uxpMain]]) {
    assert.match(src, /function syncLayerCopyControls\(\)/, label + ' 缺少 syncLayerCopyControls');
    assert.match(src, /function pickLayerCopySources\(\)/, label + ' 缺少 pickLayerCopySources');
    assert.match(src, /function scanLayerCopyTargets\(/, label + ' 缺少 scanLayerCopyTargets');
    assert.match(src, /lc-missing-index-opt/, label + ' 必须在从上/下数层序模式下隐藏无效的「按同层序兜底」选项');
  }
});

test('滑动选框 .seg-thumb 禁止鼠标点出双琥珀边框，且在显隐切换/预览/尺寸变化后重算对齐（坑 #51）', () => {
  assert.match(css, /\.legacy-focus\.pointer \.segmented\.has-thumb \.seg\.active:focus,\s*\.legacy-focus\.pointer \.track-row\.has-thumb \.track-item\.active:focus\{outline:0;box-shadow:none\}/,
    'panel.css 必须用更高权重在 .legacy-focus.pointer 下清掉 .has-thumb 按钮点击后的残留琥珀焦点框，防止与 .seg-thumb 叠成双框');
  assert.match(css, /\.segmented\.has-thumb \.seg\.active:focus-visible,[\s\S]*\.legacy-focus \.segmented\.has-thumb \.seg\.active:focus[\s\S]*box-shadow:inset 0 0 0 2px var\(--focus-line\)/,
    'panel.css 对已启用 .seg-thumb 的键盘焦点只能叠中性 --focus-line，不得再画第二圈 --accent');
  const motion = fs.readFileSync(path.join(root, 'shared', 'motion.js'), 'utf8');
  assert.match(motion, /function syncAllThumbs\(/, 'motion.js 必须导出 syncAllThumbs 供渲染预览与布局变化后对齐全部滑动胶囊');
  assert.match(motion, /addEventListener\('resize'/, 'motion.js 必须监听窗口 resize 重算 .seg-thumb 位置与宽度');
  assert.match(motion, /requestAnimationFrame/, 'motion.js 的 syncThumb 需在同帧布局变更（如滚动条显隐）后复检并纠偏');
  const cepMain = fs.readFileSync(path.join(root, 'cep', 'js', 'main.js'), 'utf8');
  const uxpMain = fs.readFileSync(path.join(root, 'uxp', 'src', 'main.js'), 'utf8');
  for (const [label, src] of [['CEP', cepMain], ['UXP', uxpMain]]) {
    const grBody = src.match(/function syncGroupRenameControls[\s\S]*?\n\s*\}\r?\n\s*if \(\$\('group-action-seg'\)\)/);
    assert.ok(grBody, label + ' 未找到 syncGroupRenameControls 函数体');
    const grSyncIdx = grBody[0].indexOf('StudioMotion.syncThumb');
    const grHideIdx = grBody[0].indexOf('hideEmptyParamRow()');
    assert.ok(grSyncIdx > grHideIdx && grHideIdx > 0,
      label + ' 的 syncGroupRenameControls 必须在所有行显隐与 hideEmptyParamRow 之后再调用 StudioMotion.syncThumb（防止滚动条变化导致偏移）');
    const abBody = src.match(/function syncArtboardControls[\s\S]*?\n\s*\}\r?\n\s*if \(\$\('artboard-action-seg'\)\)/);
    assert.ok(abBody, label + ' 未找到 syncArtboardControls 函数体');
    const abSyncIdx = abBody[0].indexOf('StudioMotion.syncThumb');
    const abHideIdx = abBody[0].indexOf('hideEmptyParamRow()');
    assert.ok(abSyncIdx > abHideIdx && abHideIdx > 0,
      label + ' 的 syncArtboardControls 必须在所有行显隐与 hideEmptyParamRow 之后再调用 StudioMotion.syncThumb');
    assert.match(src, /renderPreviews\(state\);\s*(?:if \([^)]*syncAllThumbs[^)]*\) StudioMotion\.syncAllThumbs\(true\);)/,
      label + ' 的 render() 末尾渲染完预览列表后必须调用 StudioMotion.syncAllThumbs(true)');
    assert.match(src, /controller\.clearLocalResult/,
      label + ' 切换分段子操作时应清理上一子操作的残留状态与预览列表');
    assert.match(src, /function closeSettings\(\)[\s\S]*syncAllThumbs\(true\)/,
      label + ' 的 closeSettings 返回主面板时必须调用 StudioMotion.syncAllThumbs(true)');
    assert.match(src, /function paintUpscaleRows\([\s\S]*syncSelect\(\$\('upscale-mode'\)\)/,
      label + ' 的 paintUpscaleRows 更新选项禁用/默认值后必须同步 StudioMotion.syncSelect($(\'upscale-mode\'))');
  }
  assert.match(css, /\.legacy-focus\.pointer \.src-seg-btn\.on:focus\{outline:0;box-shadow:inset 0 0 0 1px var\(--accent\)\}/,
    'panel.css 必须保护 #src-seg 的 .src-seg-btn.on 在 .legacy-focus.pointer 点击后保留琥珀选中描边');
  assert.match(css, /html\{[^}]*overflow-y:scroll/,
    'panel.css 必须在根节点 html 固定 overflow-y:scroll 预留滚动条槽位，防止有/无滚动条切换时面板内容左右抖动（坑 #52）');
  assert.match(css, /\.panel\{padding:14px 4px 22px 14px/,
    'panel.css 必须配合 10px 滚动条槽将 .panel 右内边距收成 4px（4+10 === 14），保证左右视觉边距对称（坑 #52）');
  assert.match(css, /::-webkit-scrollbar\{width:10px;height:10px\}/,
    'panel.css 滚动条宽必须锁定为 10px 以与 .panel 右内边距 4px 之和对齐左侧 14px（坑 #52）');
});
