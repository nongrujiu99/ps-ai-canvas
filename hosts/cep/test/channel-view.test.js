const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannelView, renderRouteSwitcher, providerSummary, upscaleNote, shortModelName } = require('../js/channel-view');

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
  assert.match(box.innerHTML, /Comfly · NB3/);
  assert.match(box.innerHTML, /官方 · 3\.1 Flash/);
  assert.equal(box.innerHTML.includes('track-sub'), false);

  // 2. 存在多模型渠道且当前选中多模型渠道 → 上轨渠道 + 下轨模型
  const multiModel = sampleView({ activeChannelId: 'official-1', activeModel: 'gemini-3-pro-image' });
  renderRouteSwitcher(box, multiModel, 'edit', { width: 1024, height: 1024 });
  assert.equal(box.innerHTML.includes('track-sub'), true);
  assert.match(box.innerHTML, /3\.1 Flash/);
  assert.match(box.innerHTML, /3 Pro/);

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
  assert.equal(shortModelName('google/gemini-nano-banana-3'), 'NB3');
});
