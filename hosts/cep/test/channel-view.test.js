const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannelView, providerSummary } = require('../js/channel-view');

const IDS = ['base-url', 'openai-key', 'openai-model', 'openai-model-custom', 'openai-model-custom-wrap', 'openai-size-mode', 'channel-name', 'save-channel', 'test-channel', 'test-status', 'channel-openai-tab', 'channel-bfl-tab', 'channel-openai', 'channel-bfl', 'channel-lock', 'channel-status', 'bfl-key', 'bfl-base-url', 'bfl-model', 'bfl-model-custom', 'bfl-model-custom-wrap', 'bfl-name', 'generate-channel'];

function fakeDom() {
  const nodes = {};
  for (const id of IDS) nodes[id] = { id, value: '', textContent: '', className: '', placeholder: '', disabled: false, onclick: null };
  return { $: (id) => nodes[id], nodes };
}

// 服务端 describe() 的形状：两块渠道配置 + 一张路由表。
function channelView(overrides = {}) {
  return {
    version: 2,
    locked: false,
    lockedNote: '',
    routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', generate: 'gemini' },
    routeLabels: { gemini: 'Gemini', bfl: 'FLUX' },
    gemini: { baseUrl: 'https://aiplatform.googleapis.com/v1', protocol: 'vertex', model: 'gemini-3.1-flash-image', name: '', sizeMode: 'tier', maxPixels: 0, hasKey: true },
    bfl: { baseUrl: 'https://api.bfl.ai', model: '', name: '', hasKey: false },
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
      next.routes = { ...next.routes, generate: payload.generate === 'bfl' ? 'bfl' : 'gemini' };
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
  assert.equal(dom.nodes['base-url'].value, 'https://aiplatform.googleapis.com/v1');
  assert.equal(dom.nodes['openai-key'].value, '');
  assert.match(dom.nodes['openai-key'].placeholder, /已保存/);
  assert.match(dom.nodes['channel-status'].textContent, /Gemini/);
});

// 路由表回填：文生图选的是 FLUX 时，下拉要停在那。
test('the generate route is reflected back into the picker', async () => {
  const dom = fakeDom();
  const service = fakeService({ channel: async () => channelView({ routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', generate: 'bfl' } }) });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  assert.equal(dom.nodes['generate-channel'].value, 'bfl');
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

test('saving the Gemini channel posts only its own block plus the generate route', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['base-url'].value = 'https://api.example.com/v1';
  dom.nodes['openai-key'].value = 'sk-test';
  dom.nodes['openai-model'].value = 'gpt-image-2.6-flare';
  dom.nodes['openai-size-mode'].value = 'tier';
  dom.nodes['generate-channel'].value = 'gemini';

  await view.save();
  assert.deepEqual(service.calls[0], {
    generate: 'gemini',
    gemini: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'gpt-image-2.6-flare', name: '', sizeMode: 'tier' }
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
  assert.equal(info.detail, 'gemini-3.1-flash-image');
  assert.equal(info.tone, 'ok');
});

test('扩图模式下顶部行换成 FLUX，即使 Gemini 也配好了', () => {
  const info = providerSummary(channelView({ bfl: { baseUrl: 'https://api.bfl.ai', model: 'flux-2-pro-preview', name: '', hasKey: true } }), 'expand');
  assert.equal(info.label, 'FLUX');
  assert.equal(info.detail, 'flux-2-pro-preview');
  assert.equal(info.tone, 'ok');
});

test('文生图模式下顶部行跟着 generate 路由走', () => {
  const view = channelView({
    routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', generate: 'bfl' },
    bfl: { baseUrl: 'https://api.bfl.ai', model: '', name: '', hasKey: true }
  });
  const info = providerSummary(view, 'generate');
  assert.equal(info.label, 'FLUX');
  // 模型留空 = 用内置默认，必须显示出来，别让顶部写着「未填模型」却已经在出图
  assert.equal(info.detail, 'flux-pro-1.1');
});

test('顶部行在缺字段时给 warn 而不是谎报就绪', () => {
  const noKey = providerSummary(channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: 'm', name: '', sizeMode: 'tier', hasKey: false } }), 'edit');
  assert.equal(noKey.tone, 'warn');
  assert.match(noKey.detail, /API Key/);

  const noUrl = providerSummary(channelView({ gemini: { baseUrl: '', model: 'm', name: '', sizeMode: 'tier', hasKey: true } }), 'edit');
  assert.equal(noUrl.tone, 'warn');
  assert.match(noUrl.detail, /服务地址/);

  const noModel = providerSummary(channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: '', name: '', sizeMode: 'tier', hasKey: true } }), 'edit');
  assert.equal(noModel.tone, 'warn');
  assert.match(noModel.detail, /模型/);

  const noBflKey = providerSummary(channelView(), 'expand');
  assert.equal(noBflKey.tone, 'warn');
  assert.match(noBflKey.detail, /API Key/);
});

test('锁定状态只标注在 Gemini 上，扩图那条不受影响', () => {
  const locked = channelView({ locked: true, bfl: { baseUrl: 'https://api.bfl.ai', model: 'flux-pro-1.1', name: '', hasKey: true } });
  assert.match(providerSummary(locked, 'edit').detail, /已锁定/);
  assert.equal(providerSummary(locked, 'expand').detail.indexOf('已锁定'), -1);
});

// 溶图没有自己的路由键（2026-11-19 回退）：它就是选区编辑，顶部必须显示同一条渠道。
// 如果哪天有人又给它单开一个键，这里会立刻挂——那正是要拦住的事。
test('溶图与选区编辑显示同一个渠道，包括实验开关生效时', () => {
  const view = channelView({
    routes: { editMasked: 'bfl', editWhole: 'gemini', expand: 'bfl', generate: 'gemini' }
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
    routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', blend: 'bfl', generate: 'gemini' }
  });
  assert.equal(providerSummary(view, 'blend').label, 'Gemini');
});

test('未连接本地服务时顶部行说清下一步', () => {
  const offline = providerSummary(null);
  assert.equal(offline.tone, 'error');
  assert.match(offline.detail, /连接码/);
});

test('顶部行用的是用户填的显示名称', () => {
  const named = providerSummary(channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: 'gemini-3.1-flash-image', name: '我的中转站', sizeMode: 'tier', hasKey: true } }), 'edit');
  assert.equal(named.label, '我的中转站');
  // 空白名字回落默认称呼，回落规则只有一处
  const blank = providerSummary(channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: 'm', name: '   ', sizeMode: 'tier', hasKey: true } }), 'edit');
  assert.equal(blank.label, 'Gemini');
});

test('providerSummary 把固定类别和变化部分拆成两段', () => {
  const info = providerSummary(channelView(), 'edit');
  assert.equal(info.text, info.label + ' · ' + info.detail);
});

// ── 模型下拉 ─────────────────────────────────────────────────────────────
test('a saved model outside the verified list falls back to the custom field', async () => {
  const dom = fakeDom();
  const service = fakeService({
    channel: async () => channelView({ gemini: { baseUrl: 'https://relay.example.com/v1', protocol: 'openai', model: 'some-new-model', name: '', sizeMode: 'pixels', hasKey: true } })
  });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  assert.equal(dom.nodes['openai-model'].value, '__custom__');
  assert.equal(dom.nodes['openai-model-custom-wrap'].className, '');
  assert.equal(dom.nodes['openai-model-custom'].value, 'some-new-model');
});

test('a saved vertex channel loads with its own presets, not the relay list', async () => {
  const dom = fakeDom();
  const view = createChannelView({ $: dom.$, service: fakeService() });
  view.bind();
  await view.load();
  assert.match(dom.nodes['openai-model'].innerHTML, /gemini-3-pro-image/);
  assert.equal(dom.nodes['openai-size-mode'].value, 'tier');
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

test('BFL 的地址和模型都能留空，照样允许测试连通', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['channel-bfl-tab'].onclick();
  dom.nodes['bfl-key'].value = 'bfl-typed';
  dom.nodes['bfl-base-url'].value = '';
  dom.nodes['bfl-model'].value = '';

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

test('FLUX 保存只提交自己的块，不夹带 Gemini 的字段', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  dom.nodes['channel-bfl-tab'].onclick();
  dom.nodes['bfl-key'].value = 'bfl-key';
  dom.nodes['bfl-model'].value = 'flux-2-pro-preview';
  dom.nodes['bfl-name'].value = 'FLUX';
  dom.nodes['generate-channel'].value = 'bfl';

  await view.save();
  assert.deepEqual(service.calls[0], {
    generate: 'bfl',
    bfl: { baseUrl: '', apiKey: 'bfl-key', model: 'flux-2-pro-preview', name: 'FLUX' }
  });
});

test('显示名称回填到表单并出现在状态行', async () => {
  const dom = fakeDom();
  const service = fakeService({
    channel: async () => channelView({ gemini: { baseUrl: 'https://x.example.com/v1', model: 'm', name: '我的中转站', sizeMode: 'pixels', hasKey: true } })
  });
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();
  assert.equal(dom.nodes['channel-name'].value, '我的中转站');
  assert.match(dom.nodes['channel-status'].textContent, /我的中转站/);
  assert.equal(dom.nodes['channel-openai-tab'].textContent, '我的中转站');
});

// 放大固定走 Gemini，与「选区编辑现在用哪个渠道」无关。
// 这里故意把 editMasked 也指向 BFL：只按「不是 expand/generate 就归 editMasked」的
// 兜底写法会把放大显示成 FLUX，而它其实根本不能在 FLUX 上跑。
test('放大模式顶部行固定显示 Gemini，不跟随选区编辑的渠道', () => {
  const view = channelView({ routes: { editMasked: 'bfl', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini', generate: 'bfl' } });
  const info = providerSummary(view, 'upscale');
  assert.equal(info.label, 'Gemini');
});
