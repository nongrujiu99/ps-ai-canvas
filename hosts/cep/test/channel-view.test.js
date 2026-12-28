const test = require('node:test');
const assert = require('node:assert/strict');
const { PANEL_VERSION, createChannelView, renderRouteSwitcher, renderVersionInfo, providerSummary, upscaleNote, supportsQuality, operationBlockReason, blendModelHint, shortModelName } = require('../js/channel-view');

const IDS = [
  'channel-grid', 'channel-openai', 'channel-bfl', 'editing-head-title', 'delete-channel-btn',
  'channel-name', 'proto-buttons', 'base-url', 'openai-key', 'model-route-pills',
  'new-model-id', 'add-model-btn', 'bfl-key', 'bfl-base-url', 'bfl-name',
  'save-channel', 'test-channel', 'channel-status', 'test-status', 'protocol-chip', 'channel-lock'
];

function makeNode(id) {
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    className: '',
    placeholder: '',
    title: '',
    disabled: false,
    onclick: null,
    oninput: null,
    onchange: null,
    onkeydown: null,
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
}

function fakeDom() {
  const nodes = {};
  for (const id of IDS) nodes[id] = makeNode(id);
  return { $: (id) => nodes[id], nodes };
}

function sampleView(overrides = {}) {
  return {
    version: 5,
    locked: false,
    lockedNote: '',
    routes: { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini', cutout: 'gemini', decompose: 'gemini' },
    routeLabels: { gemini: 'Gemini', bfl: 'FLUX' },
    activeChannelId: 'comfly-1',
    activeModel: 'gemini-nano-banana-3',
    channels: [
      {
        id: 'comfly-1',
        name: 'Comfly',
        baseUrl: 'https://ai.comfly.org',
        protocol: 'native',
        effectiveProtocol: 'native',
        models: ['gemini-nano-banana-3'],
        hasKey: true
      },
      {
        id: 'official-1',
        name: '官方',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'auto',
        effectiveProtocol: 'native',
        models: ['gemini-3.1-flash-image', 'gemini-3-pro-image'],
        hasKey: true
      }
    ],
    gemini: {
      channelId: 'comfly-1',
      baseUrl: 'https://ai.comfly.org',
      protocol: 'native',
      model: 'gemini-nano-banana-3',
      caps: { mask: true, upscale: true, transparent: true, thinking: true, seed: false },
      name: 'Comfly',
      hasKey: true
    },
    bfl: { baseUrl: 'https://api.bfl.ai', name: '', hasKey: false },
    ...overrides
  };
}

function fakeService(overrides = {}) {
  const calls = [];
  const testCalls = [];
  const deleteCalls = [];
  return {
    calls,
    testCalls,
    deleteCalls,
    channel: async () => sampleView(),
    saveChannel: async (payload) => {
      calls.push(payload);
      return sampleView();
    },
    deleteChannel: async (id) => {
      deleteCalls.push(id);
      const next = sampleView({
        channels: sampleView().channels.filter((c) => c.id !== id),
        activeChannelId: 'official-1',
        activeModel: 'gemini-3.1-flash-image'
      });
      return next;
    },
    testChannel: async (payload) => {
      testCalls.push(payload);
      return { ok: true, status: 200, probe: 'vertex-generate-content', probeModel: payload.model, latencyMs: 120 };
    },
    ...overrides
  };
}

test('loads multi-channel view, fills active channel fields, and renders channel grid & model pills', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();

  assert.equal(dom.nodes['channel-name'].value, 'Comfly');
  assert.equal(dom.nodes['base-url'].value, 'https://ai.comfly.org');
  assert.equal(dom.nodes['openai-key'].value, '');
  assert.match(dom.nodes['openai-key'].placeholder, /已独立加密保存/);
  assert.equal(dom.nodes['protocol-chip'].textContent, '原生 v1beta');
  assert.match(dom.nodes['channel-grid'].innerHTML, /Comfly/);
  assert.match(dom.nodes['channel-grid'].innerHTML, /官方/);
  assert.match(dom.nodes['channel-grid'].innerHTML, /添加渠道/);
  assert.match(dom.nodes['model-route-pills'].innerHTML, /gemini-nano-banana-3/);
});

test('saving posts structured { channel: { id, name, baseUrl, protocol, apiKey, models, activate } }', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();

  dom.nodes['channel-name'].value = 'Comfly 专线';
  dom.nodes['openai-key'].value = 'sk-new-key';
  await view.save();

  assert.equal(service.calls.length, 1);
  assert.deepEqual(service.calls[0], {
    channel: {
      id: 'comfly-1',
      name: 'Comfly 专线',
      baseUrl: 'https://ai.comfly.org',
      protocol: 'native',
      apiKey: 'sk-new-key',
      models: ['gemini-nano-banana-3'],
      activate: true
    }
  });
});

test('removing current channel calls deleteChannel and refreshes grid', async () => {
  const dom = fakeDom();
  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();

  await view.removeCurrent();
  assert.deepEqual(service.deleteCalls, ['comfly-1']);
  assert.equal(view.state.editingId, 'official-1');
  assert.match(dom.nodes['channel-status'].textContent, /已删除/);
});

test('renderRouteSwitcher renders single track when each channel has 1 model, and 2-tier track when multi-model', () => {
  const box = makeNode('route-switcher');

  // 1. 每渠道 1 模型 → 单轨直显
  const singlePerCh = sampleView({
    channels: [
      { id: 'c1', name: 'Comfly', baseUrl: 'https://ai.comfly.org', effectiveProtocol: 'native', models: ['gemini-nano-banana-3'], hasKey: true },
      { id: 'c2', name: '官方', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', effectiveProtocol: 'native', models: ['gemini-3.1-flash-image'], hasKey: true }
    ],
    activeChannelId: 'c1',
    activeModel: 'gemini-nano-banana-3'
  });
  renderRouteSwitcher(box, singlePerCh, 'edit', { width: 1024, height: 1024 });
  assert.match(box.innerHTML, /Comfly · 香蕉 3/);
  assert.match(box.innerHTML, /官方 · 香蕉 2/);
  assert.equal(box.innerHTML.includes('track-sub'), false);

  // 2. 存在多模型渠道且当前选中多模型渠道 → 上轨渠道 + 下轨模型
  const multiModel = sampleView({ activeChannelId: 'official-1', activeModel: 'gemini-3-pro-image' });
  renderRouteSwitcher(box, multiModel, 'edit', { width: 1024, height: 1024 });
  assert.equal(box.innerHTML.includes('track-sub'), true);
  assert.match(box.innerHTML, /香蕉 2/);
  assert.match(box.innerHTML, /香蕉 Pro/);

  // 3. 常规扩图（≤3MP）→ FLUX 读数条
  renderRouteSwitcher(box, multiModel, 'expand', { width: 1024, height: 1024 });
  assert.match(box.innerHTML, /FLUX · 常规扩图/);

  // 4. 大图扩图（>3MP）→ 自动借道当前图像渠道分段轨
  renderRouteSwitcher(box, multiModel, 'expand', { width: 3000, height: 2000 });
  assert.equal(box.innerHTML.includes('FLUX · 常规扩图'), false);
  assert.match(box.innerHTML, /官方/);

  // 5. 渠道全部删除 → 虚线添加引导按钮
  renderRouteSwitcher(box, sampleView({ channels: [], activeChannelId: '', activeModel: '' }), 'edit', { width: 1024, height: 1024 });
  assert.match(box.innerHTML, /route-empty/);
});

test('providerSummary and upscaleNote remain accurate across modes and capabilities', () => {
  const v = sampleView();
  assert.equal(providerSummary(v, 'edit').tone, 'ok');
  assert.equal(providerSummary(v, 'expand').tone, 'warn'); // bfl.hasKey = false
  assert.match(upscaleNote(v, 'direct', 'standard'), /保持不变/);
  assert.match(upscaleNote(v, 'redraw', 'strong'), /证件、合同/);
  assert.equal(shortModelName('google/gemini-nano-banana-3'), '香蕉 3');
  assert.equal(shortModelName('gemini-3.1-flash-image'), '香蕉 2');
  assert.equal(shortModelName('gemini-3-pro-image'), '香蕉 Pro');
  assert.equal(shortModelName('gemini-2.5-flash-image'), '香蕉 1');
});

test('protocol buttons highlight Vertex AI on aiplatform URL and clear stale test status on edit/save', async () => {
  const dom = fakeDom();
  const protoBtns = ['native', 'vertex', 'openai'].map((p) => ({
    className: 'seg',
    disabled: false,
    onclick: null,
    getAttribute(name) { return name === 'data-proto' ? p : null; }
  }));
  dom.nodes['proto-buttons'].querySelectorAll = (sel) => (sel === '.seg' ? protoBtns : []);

  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();

  // 模拟之前残留的一条旧测试报错
  dom.nodes['test-status'].textContent = '连不上旧地址';
  dom.nodes['test-status'].className = 'status error';

  // 改成 Vertex AI 地址时：Vertex AI 按钮自动点亮，且旧测试红字立刻清空
  dom.nodes['base-url'].value = 'https://aiplatform.googleapis.com/v1';
  dom.nodes['base-url'].oninput();

  assert.equal(view.state.protocol, 'vertex');
  assert.equal(protoBtns[0].className, 'seg');
  assert.equal(protoBtns[1].className, 'seg active');
  assert.equal(protoBtns[2].className, 'seg');
  assert.equal(dom.nodes['protocol-chip'].textContent, 'Vertex AI');
  assert.equal(dom.nodes['test-status'].textContent, '');

  // 保存成功后也必须清掉旧的测试状态提示
  dom.nodes['test-status'].textContent = '另一条旧报错';
  await view.save();
  assert.equal(dom.nodes['test-status'].textContent, '');
});

test('preset models adapt to protocol: OpenAI 通用 shows GPT 2.6/2.5/2 + Gemini presets, Vertex hides NB3', async () => {
  const dom = fakeDom();
  const protoBtns = ['native', 'vertex', 'openai'].map((p) => ({
    className: 'seg',
    disabled: false,
    onclick: null,
    getAttribute(name) { return name === 'data-proto' ? p : null; }
  }));
  dom.nodes['proto-buttons'].querySelectorAll = (sel) => (sel === '.seg' ? protoBtns : []);

  const service = fakeService();
  const view = createChannelView({ $: dom.$, service });
  view.bind();
  await view.load();

  // 切换到 OpenAI 通用：出现 6 个预设（香蕉 3/2/Pro + GPT 2.6 / 2.5 / 2）
  protoBtns[2].onclick();
  const openaiHtml = dom.nodes['model-route-pills'].innerHTML;
  assert.match(openaiHtml, /data-model-id="gpt-image-2\.6-sunburst"/);
  assert.match(openaiHtml, /data-model-id="gpt-image-2\.5-sunburst"/);
  assert.match(openaiHtml, /data-model-id="gpt-image-2"/);
  assert.match(openaiHtml, /GPT 2\.6/);
  assert.match(openaiHtml, /GPT 2\.5/);
  assert.match(openaiHtml, /GPT 2/);
  assert.match(openaiHtml, /香蕉 3/);

  // 切换到 Vertex AI（清空 draftModels 后）：仅保留 香蕉 2 / 香蕉 Pro
  view.state.draftModels = ['gemini-3.1-flash-image'];
  protoBtns[1].onclick();
  const vertexHtml = dom.nodes['model-route-pills'].innerHTML;
  assert.equal(vertexHtml.includes('gpt-image-2.6'), false);
  assert.equal(vertexHtml.includes('gemini-nano-banana-3'), false);
  assert.match(vertexHtml, /香蕉 2/);
  assert.match(vertexHtml, /香蕉 Pro/);

  assert.equal(shortModelName('gpt-image-2.6-flare'), 'GPT 2.6');
  assert.equal(shortModelName('gpt-image-2.6-sunburst'), 'GPT 2.6');
  assert.equal(shortModelName('gpt-image-2.5-flare'), 'GPT 2.5');
  assert.equal(shortModelName('gpt-image-2'), 'GPT 2');
});

test('renderVersionInfo shows matched, mismatched warning, and offline states', () => {
  const node = makeNode('version-info');

  renderVersionInfo(node, '');
  assert.match(node.textContent, /本地服务未连接/);
  assert.equal(node.className, 'version-info');

  renderVersionInfo(node, PANEL_VERSION);
  assert.equal(node.textContent, `面板 v${PANEL_VERSION} · 服务 v${PANEL_VERSION}`);
  assert.equal(node.className, 'version-info');

  renderVersionInfo(node, '1.24.1');
  assert.match(node.textContent, /版本不一致/);
  assert.equal(node.className, 'version-info warn');

  renderVersionInfo(node, PANEL_VERSION, true);
  assert.match(node.textContent, /服务代码已更新，请重启服务/);
  assert.equal(node.className, 'version-info warn');
});

test('blendModelHint suggests 香蕉 3 on non-thinking models in blend and retouch modes', () => {
  const flashView = { activeModel: 'gemini-3.1-flash-image', gemini: { model: 'gemini-3.1-flash-image', caps: { thinking: false } } };
  const nb3View = { activeModel: 'gemini-nano-banana-3', gemini: { model: 'gemini-nano-banana-3', caps: { thinking: true } } };
  const gptView = { activeModel: 'gpt-image-2.6-sunburst', gemini: { model: 'gpt-image-2.6-sunburst', caps: { thinking: false } } };

  assert.match(blendModelHint(flashView, 'blend'), /香蕉 3/);
  assert.equal(blendModelHint(flashView, 'edit'), '');
  assert.match(blendModelHint(flashView, 'edit', true), /产品精修建议切到「香蕉 3」或「GPT 2\.6」/);
  assert.match(blendModelHint(flashView, 'edit', 'portrait'), /人像精修建议切到「香蕉 3」或「GPT 2\.6」/);
  assert.equal(blendModelHint(gptView, 'edit', true), '');
  assert.equal(blendModelHint(gptView, 'edit', 'portrait'), '');
  assert.equal(blendModelHint(nb3View, 'blend'), '');
  assert.equal(blendModelHint(nb3View, 'edit', true), '');
  assert.equal(blendModelHint(nb3View, 'edit', 'portrait'), '');

  const openaiNb3View = { activeModel: 'gemini-nano-banana-3', gemini: { model: 'gemini-nano-banana-3', caps: { thinking: false } } };
  assert.match(blendModelHint(openaiNb3View, 'blend'), /香蕉 3/, 'OpenAI 通用下 NB3 同样不支持质量档');
});

test('supportsQuality only returns true when caps.thinking is true (or caps not loaded yet)', () => {
  assert.equal(supportsQuality(null), true, '未连上服务时保持显示，未知 ≠ 不支持');
  assert.equal(supportsQuality({ gemini: { model: 'gemini-nano-banana-3', caps: { thinking: true } } }), true);
  assert.equal(supportsQuality({ gemini: { model: 'gemini-3.1-flash-image', caps: { thinking: false } } }), false);
  assert.equal(supportsQuality({ gemini: { model: 'gpt-image-2.6-sunburst', caps: { thinking: false } } }), false);
  assert.equal(supportsQuality({ gemini: { model: 'gemini-nano-banana-3', caps: { thinking: false } } }), false);
});

test('operationBlockReason blocks cutout/decompose without transparent cap and upscale on OpenAI-compat', () => {
  const nb3Native = { gemini: { protocol: 'native', caps: { transparent: true, upscale: true } } };
  const flashNative = { gemini: { protocol: 'native', caps: { transparent: false, upscale: false } } };
  const gptOpenAi = { gemini: { protocol: 'openai', caps: { transparent: false, upscale: false } } };

  assert.equal(operationBlockReason(null, 'decompose'), '', '未连上服务时不拦截');
  assert.equal(operationBlockReason(nb3Native, 'cutout'), '');
  assert.equal(operationBlockReason(nb3Native, 'decompose'), '');
  assert.equal(operationBlockReason(nb3Native, 'upscale'), '');

  assert.match(operationBlockReason(flashNative, 'cutout'), /香蕉 3/);
  assert.match(operationBlockReason(flashNative, 'decompose'), /香蕉 3/);
  assert.equal(operationBlockReason(flashNative, 'upscale'), '', '原生香蕉 2 仍支持重绘放大');

  assert.match(operationBlockReason(gptOpenAi, 'cutout'), /香蕉 3/);
  assert.match(operationBlockReason(gptOpenAi, 'decompose'), /香蕉 3/);
  assert.match(operationBlockReason(gptOpenAi, 'upscale'), /原生 Gemini/);
  assert.equal(operationBlockReason(gptOpenAi, 'edit'), '');
  assert.match(operationBlockReason(gptOpenAi, 'edit', 'remove'), /香蕉/);
  assert.match(operationBlockReason(gptOpenAi, 'edit', 'text'), /香蕉/);
  assert.match(operationBlockReason(gptOpenAi, 'edit', 'translate'), /香蕉/);
  assert.equal(operationBlockReason(flashNative, 'edit', 'remove'), '', '原生香蕉 2 支持消除');
  assert.equal(operationBlockReason(nb3Native, 'edit', 'translate'), '', '原生香蕉 3 支持翻译');
  assert.equal(operationBlockReason(gptOpenAi, 'edit', 'scene'), '', '换景保留 GPT 可用');

  assert.match(operationBlockReason(gptOpenAi, 'extractText', '', 'bg_text'), /香蕉/);
  assert.equal(operationBlockReason(flashNative, 'extractText', '', 'bg_text'), '', '原生香蕉 2 支持底图·文字层');
  assert.match(operationBlockReason(flashNative, 'extractText', '', 'bg_subject_text'), /香蕉 3/, '含主体分层需要透明底能力');
  assert.equal(operationBlockReason(nb3Native, 'extractText', '', 'bg_subject_text'), '');
  assert.equal(operationBlockReason(gptOpenAi, 'groupRename'), '', '纯本地组序号模式不受云端渠道协议限制');
  assert.equal(operationBlockReason(gptOpenAi, 'artboard'), '', '纯本地画板模式不受云端渠道协议限制');
  assert.equal(operationBlockReason(gptOpenAi, 'layerCopy'), '', '纯本地定点复制模式不受云端渠道协议限制');
});

test('renderRouteSwitcher renders local script readout for groupRename, artboard and layerCopy even when service is offline', () => {
  const container = { innerHTML: '', querySelector() { return null; }, querySelectorAll() { return []; } };
  renderRouteSwitcher(container, null, 'groupRename', null, {});
  assert.match(container.innerHTML, /本地脚本 · 图层组批处理/);
  assert.match(container.innerHTML, /免服务 · 零扣费/);

  renderRouteSwitcher(container, null, 'artboard', null, {});
  assert.match(container.innerHTML, /本地脚本 · 画板批处理/);
  assert.match(container.innerHTML, /免服务 · 零扣费/);

  renderRouteSwitcher(container, null, 'layerCopy', null, {});
  assert.match(container.innerHTML, /本地脚本 · 定点复制/);
  assert.match(container.innerHTML, /免服务 · 零扣费/);
});
