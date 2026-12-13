const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannelView, providerSummary, upscaleNote } = require('../js/channel-view');

const IDS = ['base-url', 'openai-key', 'openai-model', 'openai-model-custom', 'openai-model-custom-wrap', 'channel-name', 'save-channel', 'test-channel', 'test-status', 'channel-openai-tab', 'channel-bfl-tab', 'channel-openai', 'channel-bfl', 'channel-lock', 'channel-status', 'protocol-chip', 'bfl-key', 'bfl-base-url', 'bfl-name'];

function fakeDom() {
  const nodes = {};
  for (const id of IDS) nodes[id] = { id, value: '', textContent: '', className: '', placeholder: '', disabled: false, onclick: null };
  return { $: (id) => nodes[id], nodes };
}

// 服务端 describe() 的形状：两块渠道配置 + 一张路由表（v1.23 起没有 generate 这一项）。
function channelView(overrides = {}) {
  return {
    version: 2,
    locked: false,
    lockedNote: '',
    routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini' },
    routeLabels: { gemini: 'Gemini', bfl: 'FLUX' },
    gemini: { baseUrl: 'https://generativelanguage.googleapis.com', protocol: 'native', model: 'gemini-nano-banana-3', name: '', hasKey: true },
    bfl: { baseUrl: 'https://api.bfl.ai', name: '', hasKey: false },
    ...overrides
  };
}

function fakeService(overrides = {}) {
  const calls = [];
  const testCalls = [];
  return {
    calls,
    testCalls,
    channel: async () => channelView(),
    saveChannel: async (payload) => {
      calls.push(payload);
      const next = channelView();
      if (payload.gemini) next.gemini = { ...next.gemini, ...payload.gemini, hasKey: true };
      if (payload.bfl) next.bfl = { ...next.bfl, ...payload.bfl, hasKey: true };
      return next;
    },
    testChannel: async (payload) => { testCalls.push(payload); return { ok: true, model: payload.model, modelFound: true, modelCount: 12, similar: [], latencyMs: 9 }; },
    ...overrides
  };
}

test('renders the saved Gemini channel and fills the matching fields', async () => {
  const dom = fakeDom();
  const view = createChannelView({ $: dom.$, service: fakeService() });
  view.bind();
  await view.load();

  assert.equal(dom.nodes['channel-openai-tab'].className, 'seg active');
  assert.equal(dom.nodes['channel-bfl-tab'].className, 'seg');
  assert.equal(dom.nodes['channel-openai'].className, 'channel-body');
  assert.equal(dom.nodes['channel-bfl'].className, 'channel-body hidden');
  assert.equal(dom.nodes['base-url'].value, 'https://generativelanguage.googleapis.com');
  assert.equal(dom.nodes['openai-key'].value, '');
  assert.match(dom.nodes['openai-key'].placeholder, /已保存/);
  assert.match(dom.nodes['channel-status'].textContent, /Gemini/);
});

// 协议徽章必须说真话：三条路径的地址拼法完全不同，混用会 404/401。
// generativelanguage 以前被判成 Vertex，徽章会写错协议——这里把它钉住。
test('协议徽章按 describe().protocol 显示 native / vertex / openai 三种', async () => {
  const cases = [
    ['native', 'Gemini API'],
    ['vertex', 'Vertex AI'],
    ['openai', '兼容中转']
  ];
  for (const [protocol, text] of cases) {
    const dom = fakeDom();
    const service = fakeService({ channel: async () => channelView({ gemini: { baseUrl: 'https://x.example.com/v1', protocol, model: 'm', name: '', hasKey: true } }) });
    const view = createChannelView({ $: dom.$, service });
    view.bind();
    await view.load();
    assert.equal(dom.nodes['protocol-chip'].textContent, text, protocol + ' 应该显示「' + text + '」');
    assert.equal(dom.nodes['protocol-chip'].className, 'provider-chip');
  }
  // 没有 protocol 字段（旧服务）时按地址预判，不能显示一个空壳。
  const dom = fakeDom();
  const service = fakeService({ channel: async () => channelView({ gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'm', name: '', hasKey: true } }) });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  assert.equal(dom.nodes['protocol-chip'].textContent, 'Vertex AI');
});

test('switching tab only toggles visibility, it does not silently submit', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();

  dom.nodes['channel-bfl-tab'].onclick();
  assert.equal(view.state.kind, 'bfl');
  assert.equal(dom.nodes['channel-bfl-tab'].className, 'seg active');
  assert.equal(dom.nodes['channel-bfl'].className, 'channel-body');
  assert.equal(dom.nodes['channel-openai'].className, 'channel-body hidden');
  assert.equal(service.calls.length, 0);

  dom.nodes['channel-openai-tab'].onclick();
  assert.equal(view.state.kind, 'gemini');
  assert.equal(service.calls.length, 0);
});

test('saving the Gemini channel posts only its own block', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['base-url'].value = 'https://api.example.com/v1';
  dom.nodes['openai-key'].value = 'sk-test';
  dom.nodes['openai-model'].value = 'gemini-3.1-flash-image';

  await view.save();
  assert.deepEqual(service.calls[0], {
    gemini: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'gemini-3.1-flash-image', name: '' }
  });
  assert.match(dom.nodes['channel-status'].textContent, /已保存/);
});

test('a channel pinned by the config file is disabled and refuses to save', async () => {
  const dom = fakeDom();
  const service = fakeService({
    channel: async () => channelView({ locked: true, lockedNote: 'Gemini 渠道已由 openai.env 固定，改这里不会生效。' })
  });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();

  assert.equal(dom.nodes['channel-lock'].className, 'lock');
  assert.match(dom.nodes['channel-lock'].textContent, /openai\.env/);
  assert.equal(dom.nodes['base-url'].disabled, true);
  assert.equal(dom.nodes['save-channel'].disabled, true);

  await view.save();
  assert.equal(service.calls.length, 0, '锁定时不该发保存请求');
  assert.match(dom.nodes['channel-status'].textContent, /锁定/);
});

// ── 顶部渠道行：必须跟着当前模式走 ──────────────────────────────────────
test('选区编辑模式下顶部行说的是 Gemini', () => {
  const info = providerSummary(channelView(), 'edit');
  assert.equal(info.label, 'Gemini');
  assert.equal(info.detail, 'gemini-nano-banana-3');
  assert.equal(info.tone, 'ok');
});

test('扩图模式下顶部行换成 FLUX，说的是扩图端点而不是一个没被用到的模型名', () => {
  const info = providerSummary(channelView({ bfl: { baseUrl: 'https://api.bfl.ai', name: '', hasKey: true } }), 'expand');
  assert.equal(info.label, 'FLUX');
  assert.equal(info.detail, '扩图端点');
  assert.equal(info.tone, 'ok');
});

// 文生图的 generate 路由已随 v1.23 下线：残留的键不能把顶部行带到另一家渠道。
test('残留的 generate 路由不会影响任何模式的显示', () => {
  const view = channelView({
    routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini', generate: 'bfl' },
    bfl: { baseUrl: 'https://api.bfl.ai', name: '', hasKey: true }
  });
  assert.equal(providerSummary(view, 'edit').label, 'Gemini');
  assert.equal(providerSummary(view, 'upscale').label, 'Gemini');
  assert.equal(providerSummary(view, 'expand').label, 'FLUX');
});

test('顶部行在缺字段时给 warn 而不是谎报就绪', () => {
  const noKey = providerSummary(channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: 'm', name: '', hasKey: false } }), 'edit');
  assert.equal(noKey.tone, 'warn');
  assert.match(noKey.detail, /API Key/);

  const noUrl = providerSummary(channelView({ gemini: { baseUrl: '', model: 'm', name: '', hasKey: true } }), 'edit');
  assert.equal(noUrl.tone, 'warn');
  assert.match(noUrl.detail, /服务地址/);

  const noModel = providerSummary(channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: '', name: '', hasKey: true } }), 'edit');
  assert.equal(noModel.tone, 'warn');
  assert.match(noModel.detail, /模型/);

  const noBflKey = providerSummary(channelView(), 'expand');
  assert.equal(noBflKey.tone, 'warn');
  assert.match(noBflKey.detail, /API Key/);
});

test('锁定状态只标注在 Gemini 上，扩图那条不受影响', () => {
  const locked = channelView({ locked: true, bfl: { baseUrl: 'https://api.bfl.ai', name: '', hasKey: true } });
  assert.match(providerSummary(locked, 'edit').detail, /已锁定/);
  assert.equal(providerSummary(locked, 'expand').detail.indexOf('已锁定'), -1);
});

// 溶图没有自己的路由键（2026-11-19 回退）：它就是选区编辑，顶部必须显示同一条渠道。
// 如果哪天有人又给它单开一个键，这里会立刻挂——那正是要拦住的事。
test('溶图与选区编辑显示同一个渠道，包括实验开关生效时', () => {
  const view = channelView({
    routes: { editMasked: 'bfl', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini' }
  });
  assert.equal(providerSummary(view, 'edit').label, 'FLUX', '实验开关下选区编辑显示 FLUX');
  const blend = providerSummary(view, 'blend');
  assert.equal(blend.label, 'FLUX', '溶图跟着选区编辑走同一条路由');
  assert.equal(blend.tone, providerSummary(view, 'edit').tone);
});

test('服务端路由表里残留 blend 键也不会改变溶图的显示', () => {
  // 旧服务端还没升级时 routes 里可能带 blend。面板只认 editMasked，
  // 多出来的键一律忽略，不能因此显示成另一家渠道。
  const view = channelView({
    routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', blend: 'bfl' }
  });
  assert.equal(providerSummary(view, 'blend').label, 'Gemini');
});

test('未连接本地服务时顶部行说清下一步', () => {
  const offline = providerSummary(null);
  assert.equal(offline.tone, 'error');
  assert.match(offline.detail, /连接码/);
});

test('顶部行用的是用户填的显示名称', () => {
  const named = providerSummary(channelView({ gemini: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-nano-banana-3', name: '我的 Gemini', hasKey: true } }), 'edit');
  assert.equal(named.label, '我的 Gemini');
  // 空白名字回落默认称呼，回落规则只有一处
  const blank = providerSummary(channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: 'm', name: '   ', hasKey: true } }), 'edit');
  assert.equal(blank.label, 'Gemini');
});

test('providerSummary 把固定类别和变化部分拆成两段', () => {
  const info = providerSummary(channelView(), 'edit');
  assert.equal(info.text, info.label + ' · ' + info.detail);
});

// ── 模型下拉 ─────────────────────────────────────────────────────────────
test('native 协议下 NB3 在清单最前，Vertex 清单里没有它', async () => {
  const dom = fakeDom();
  const view = createChannelView({ $: dom.$, service: fakeService() });
  view.bind();
  await view.load();
  assert.match(dom.nodes['openai-model'].innerHTML, /gemini-nano-banana-3/);
  assert.equal(dom.nodes['openai-model'].value, 'gemini-nano-banana-3');
});

test('a saved model outside the verified list falls back to the custom field', async () => {
  const dom = fakeDom();
  const service = fakeService({
    channel: async () => channelView({ gemini: { baseUrl: 'https://relay.example.com/v1', protocol: 'openai', model: 'some-new-model', name: '', hasKey: true } })
  });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  assert.equal(dom.nodes['openai-model'].value, '__custom__');
  assert.equal(dom.nodes['openai-model-custom-wrap'].className, '');
  assert.equal(dom.nodes['openai-model-custom'].value, 'some-new-model');
});

test('a saved vertex channel loads with its own presets, not the native list', async () => {
  const dom = fakeDom();
  const service = fakeService({
    channel: async () => channelView({ gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', protocol: 'vertex', model: 'gemini-3-pro-image', name: '', hasKey: true } })
  });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  assert.match(dom.nodes['openai-model'].innerHTML, /gemini-3-pro-image/);
  assert.equal(/gemini-nano-banana-3/.test(dom.nodes['openai-model'].innerHTML), false,
    'NB3 不在 Vertex 清单里：那个账号不一定有权限，列出来就是承诺一件会 404 的事');
});

// ── 连通测试 ─────────────────────────────────────────────────────────────
test('the test button probes with what is typed, including an unsaved key', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['base-url'].value = 'https://ai.example.com/v1';
  dom.nodes['openai-key'].value = 'sk-typed';
  dom.nodes['openai-model'].value = 'gemini-3.1-flash-image';

  await view.test();
  assert.equal(service.testCalls.length, 1);
  assert.equal(service.testCalls[0].apiKey, 'sk-typed');
  assert.equal(service.calls.length, 0, '测试不该顺手保存');
  assert.match(dom.nodes['test-status'].textContent, /连通正常/);
});

test('BFL 的地址能留空，照样允许测试连通', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['channel-bfl-tab'].onclick();
  dom.nodes['bfl-key'].value = 'bfl-typed';
  dom.nodes['bfl-base-url'].value = '';

  await view.test();
  assert.equal(service.testCalls.length, 1);
  assert.equal(service.testCalls[0].kind, 'bfl');
  assert.equal(service.testCalls[0].apiKey, 'bfl-typed');
});

test('BFL 的探针结果带余额：这是唯一能在生成前发现「没钱了」的地方', async () => {
  const dom = fakeDom();
  const service = fakeService({ testChannel: async () => ({ ok: true, probe: 'bfl-credits', credits: 42, latencyMs: 300 }) });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['channel-bfl-tab'].onclick();
  dom.nodes['bfl-key'].value = 'bfl-typed';
  await view.test();
  assert.match(dom.nodes['test-status'].textContent, /余额 42 credits/);
  assert.equal(dom.nodes['test-status'].className, 'status ok');
});

test('余额为 0 时要说是余额问题，不是 Key 问题', async () => {
  const dom = fakeDom();
  const service = fakeService({ testChannel: async () => ({ ok: true, probe: 'bfl-credits', credits: 0, latencyMs: 200 }) });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['channel-bfl-tab'].onclick();
  dom.nodes['bfl-key'].value = 'bfl-typed';
  await view.test();
  assert.match(dom.nodes['test-status'].textContent, /余额是 0/);
  assert.equal(dom.nodes['test-status'].className, 'status warn');
});

// ── BFL 与 Gemini 互不覆盖 ───────────────────────────────────────────────
test('切到 FLUX 只换显示，不动已经填好的 Gemini 字段', async () => {
  const dom = fakeDom();
  const view = createChannelView({ $: dom.$, service: fakeService() });
  view.bind();
  await view.load();
  const before = dom.nodes['base-url'].value;
  dom.nodes['channel-bfl-tab'].onclick();
  assert.equal(dom.nodes['base-url'].value, before);
  assert.equal(dom.nodes['channel-bfl'].className, 'channel-body');
});

test('FLUX 保存只提交自己的块，不带模型或路由', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['channel-bfl-tab'].onclick();
  dom.nodes['bfl-key'].value = 'bfl-key';
  dom.nodes['bfl-name'].value = 'FLUX';

  await view.save();
  assert.deepEqual(service.calls[0], {
    bfl: { baseUrl: '', apiKey: 'bfl-key', name: 'FLUX' }
  });
});

test('显示名称回填到表单并出现在状态行', async () => {
  const dom = fakeDom();
  const service = fakeService({
    channel: async () => channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: 'm', name: '我的中转站', protocol: 'openai', hasKey: true } })
  });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  assert.equal(dom.nodes['channel-name'].value, '我的中转站');
  assert.match(dom.nodes['channel-status'].textContent, /我的中转站/);
  assert.equal(dom.nodes['channel-openai-tab'].textContent, '我的中转站');
});

// 放大固定走 Gemini，与「选区编辑现在用哪个渠道」无关。
// 这里故意把 editMasked 也指向 BFL：只按「不是 expand 就归 editMasked」的
// 兜底写法会把放大显示成 FLUX，而它其实根本不能在 FLUX 上跑。
test('放大模式顶部行固定显示 Gemini，不跟随选区编辑的渠道', () => {
  const view = channelView({ routes: { editMasked: 'bfl', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini' } });
  const info = providerSummary(view, 'upscale');
  assert.equal(info.label, 'Gemini');
});

// 放大提示条的第二句：能力不同，说法必须不同。
// 写死过一次（「文字与 LOGO 保持不变」= NB3 专属能力），换模型后就成了假承诺。
test('放大的说明条跟着模型能力走：超分 / 重绘 / 还不知道，三种说法', () => {
  const direct = { gemini: { caps: { upscale: true, mask: true } } };
  assert.match(upscaleNote(direct), /保持不变/, '有超分能力才敢承诺文字与 LOGO 不变');

  const redraw = { gemini: { caps: { upscale: false, mask: false } } };
  const text = upscaleNote(redraw);
  assert.match(text, /重绘/, '没超分就说清是重绘');
  assert.match(text, /LOGO/, '重绘会改 LOGO，这句必须明写');
  assert.doesNotMatch(text, /保持不变/, '不能一边重绘一边承诺不变');

  // 没连上服务 / 旧服务端没有 caps：不许替任何一方打包票。
  for (const view of [null, {}, { gemini: {} }]) {
    const unknown = upscaleNote(view);
    assert.doesNotMatch(unknown, /保持不变|重绘，纹理/, '未知能力时不能给结论');
    assert.match(unknown, /模型决定/);
  }
});

// 选了重绘就不许再说「保持不变」：NB3 也能选重绘，此时那句话是假承诺。
// 强度还会改说法——强档真的会把小字重画成相近内容，必须叫用户核对。
test('放大说明条跟着「方式 + 强度」走，不只跟着模型能力走', () => {
  const nb3 = { gemini: { caps: { upscale: true, mask: true } } };

  // 同一个模型，两条路两种说法。
  assert.match(upscaleNote(nb3, 'direct', 'standard'), /保持不变/);
  const redraw = upscaleNote(nb3, 'redraw', 'standard');
  assert.doesNotMatch(redraw, /保持不变/, '走重绘就不能承诺不变');
  assert.match(redraw, /可能与原图不同/);

  // 强档：必须明说「可能被重画成相近内容」并让人核对，而不是笼统的「可能不同」。
  const strong = upscaleNote(nb3, 'redraw', 'strong');
  assert.match(strong, /人工核对/);

  // 没有超分能力却传了 direct（面板会置灰，这里兜住万一）：如实说只能重绘。
  const noDirect = upscaleNote({ gemini: { caps: { upscale: false } } }, 'direct', 'standard');
  assert.match(noDirect, /没有超分能力/);
});
