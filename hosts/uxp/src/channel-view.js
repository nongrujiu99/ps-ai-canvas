(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.StudioChannelView = api;
}(this, function () {
  'use strict';

  // 多渠道设置视图与主面板满宽分段轨渲染器（ES5 兼容 CEP Chromium 61）。
  //
  // - 主面板（renderRouteSwitcher）：紧跟在 .modes 模式栏下方，100% 同宽对齐。
  //   常规扩图（≤3MP）自动切为 FLUX 读数条；大图扩图（>3MP）与其余模式显示渠道/模型分段轨。
  //   每渠道 1 个模型时单轨直显；某渠道有 ≥2 个模型时自动聚合为「上轨选渠道 + 下轨选模型」。
  // - 设置页（createChannelView）：彻底取消下拉框，使用 .channel-grid 按钮网格 + 4 协议分段
  //   + .model-pick-track 模型点亮轨 + 自定义模型 ID + 删除渠道。

  var CONTROLS = ['base-url', 'openai-key', 'channel-name', 'new-model-id', 'add-model-btn', 'delete-channel-btn', 'bfl-key', 'bfl-base-url', 'bfl-name', 'save-channel'];
  var PANEL_VERSION = '1.29.0';
  var DEFAULT_CHANNEL_NAME = 'Gemini';
  var DEFAULT_BFL_NAME = 'FLUX';
  var LARGE_EXPAND_PIXELS = 3 * 1048576;

  var GEMINI_PRESET_MODELS = [
    { id: 'gemini-nano-banana-3', label: '香蕉 3' },
    { id: 'gemini-3.1-flash-image', label: '香蕉 2' },
    { id: 'gemini-3-pro-image', label: '香蕉 Pro' }
  ];

  var VERTEX_PRESET_MODELS = [
    { id: 'gemini-3.1-flash-image', label: '香蕉 2' },
    { id: 'gemini-3-pro-image', label: '香蕉 Pro' }
  ];

  var GPT_PRESET_MODELS = [
    { id: 'gpt-image-2.6-sunburst', label: 'GPT 2.6' },
    { id: 'gpt-image-2.5-sunburst', label: 'GPT 2.5' },
    { id: 'gpt-image-2', label: 'GPT 2' }
  ];

  var PRESET_MODELS = GEMINI_PRESET_MODELS;

  function presetModelsForProtocol(proto) {
    var p = String(proto || 'native').trim().toLowerCase();
    if (p === 'vertex') return VERTEX_PRESET_MODELS;
    if (p === 'openai' || p === 'chat') return GEMINI_PRESET_MODELS.concat(GPT_PRESET_MODELS);
    return GEMINI_PRESET_MODELS;
  }

  var PROTOCOL_LABEL = {
    auto: '自动识别',
    native: '原生 v1beta',
    vertex: 'Vertex AI',
    openai: 'OpenAI 通用',
    chat: 'Chat /v1'
  };
  // 280px 窄屏两列卡片内宽约 104px，副标题用精简短名，避免右侧裁切或省略号。
  var PROTOCOL_SHORT = {
    auto: '自动',
    native: 'v1beta',
    vertex: 'Vertex',
    openai: 'OpenAI',
    chat: 'Chat'
  };

  function channelName(channel, fallback) {
    return String((channel && channel.name) || '').trim() || (fallback || DEFAULT_CHANNEL_NAME);
  }

  function shortModelName(id) {
    var s = String(id || '').trim();
    if (!s) return '未选模型';
    if (/nano-banana-3|\bnb3\b/i.test(s)) return '香蕉 3';
    if (/3\.1-flash/i.test(s)) return '香蕉 2';
    if (/3-pro/i.test(s)) return '香蕉 Pro';
    if (/2\.5-flash/i.test(s)) return '香蕉 1';
    if (/^gpt-image-2\.6(?:[-_].+)?$/i.test(s)) return 'GPT 2.6';
    if (/^gpt-image-2\.5(?:[-_].+)?$/i.test(s)) return 'GPT 2.5';
    if (/^gpt-image-2$/i.test(s)) return 'GPT 2';
    var tail = s.indexOf('/') >= 0 ? s.slice(s.lastIndexOf('/') + 1) : s;
    return tail.length > 16 ? tail.slice(0, 15) + '…' : tail;
  }

  function protocolForUrl(url) {
    var text = String(url || '');
    if (/generativelanguage\.googleapis\.com/i.test(text)) return 'native';
    if (/aiplatform\.googleapis\.com|publishers\/google\/models/i.test(text)) return 'vertex';
    return 'openai';
  }

  function effectiveProtocol(baseUrl, explicit) {
    var p = String(explicit || 'auto').trim().toLowerCase();
    if (p && p !== 'auto') return p;
    return protocolForUrl(baseUrl);
  }

  function normalizedChannels(view) {
    if (!view) return [];
    if (Array.isArray(view.channels)) return view.channels;
    var g = view.gemini || {};
    if (g.baseUrl || g.model || g.hasKey) {
      return [{
        id: g.channelId || 'default',
        name: channelName(g),
        baseUrl: g.baseUrl || '',
        protocol: g.explicitProtocol || 'auto',
        effectiveProtocol: g.protocol || protocolForUrl(g.baseUrl),
        models: g.model ? [g.model] : [],
        hasKey: Boolean(g.hasKey)
      }];
    }
    return [];
  }

  function renderVersionInfo(node, serviceVersion, serviceStale) {
    if (!node) return;
    var sv = String(serviceVersion || '').trim();
    if (!sv) {
      node.textContent = '面板 v' + PANEL_VERSION + ' · 本地服务未连接';
      node.className = 'version-info';
      return;
    }
    if (sv !== PANEL_VERSION) {
      node.textContent = '面板 v' + PANEL_VERSION + ' · 服务 v' + sv + '（版本不一致，请重启服务或重装）';
      node.className = 'version-info warn';
      return;
    }
    if (serviceStale) {
      node.textContent = '面板 v' + PANEL_VERSION + ' · 服务代码已更新，请重启服务';
      node.className = 'version-info warn';
      return;
    }
    node.textContent = '面板 v' + PANEL_VERSION + ' · 服务 v' + sv;
    node.className = 'version-info';
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function createChannelView(options) {
    var $ = options.$;
    var service = options.service;
    var onChanged = typeof options.onChanged === 'function' ? options.onChanged : function () {};
    var state = {
      kind: 'gemini',          // 'gemini' | 'bfl'
      editingId: '',           // '' = 新增渠道草稿；否则为已有渠道 id
      locked: false,
      protocol: 'native',
      protocolManual: false,
      draftModels: [],
      customModels: [],
      lastView: null
    };

    function setStatus(text, tone) {
      var node = $('channel-status');
      if (!node) return;
      node.textContent = text || '';
      node.className = tone ? 'status ' + tone : 'status';
    }

    function setTestStatus(text, tone) {
      var node = $('test-status');
      if (!node) return;
      node.textContent = text || '';
      node.className = tone ? 'status ' + tone : 'status';
    }

    function paintProtocolChip() {
      var chip = $('protocol-chip');
      if (!chip) return;
      if (state.kind === 'bfl') {
        chip.textContent = 'FLUX 扩图';
        chip.className = 'provider-chip';
        chip.title = 'Black Forest Labs 扩图专用接口';
        return;
      }
      var eff = effectiveProtocol($('base-url') ? $('base-url').value : '', state.protocol);
      var text = PROTOCOL_LABEL[eff] || PROTOCOL_LABEL[state.protocol] || '';
      chip.textContent = text;
      chip.className = 'provider-chip' + (text ? '' : ' hidden');
      chip.title = text ? '当前生效协议：' + text : '';
    }

    function paintProtoButtons() {
      var wrap = $('proto-buttons');
      if (!wrap || !wrap.querySelectorAll) return;
      var btns = wrap.querySelectorAll('.seg');
      for (var i = 0; i < btns.length; i++) {
        var p = btns[i].getAttribute('data-proto');
        btns[i].className = 'seg' + (p === state.protocol ? ' active' : '');
        btns[i].disabled = state.locked;
      }
      paintProtocolChip();
    }

    function allModelCandidates() {
      var eff = effectiveProtocol($('base-url') ? $('base-url').value : '', state.protocol);
      var list = presetModelsForProtocol(eff).slice();
      var seen = {};
      var i;
      for (i = 0; i < list.length; i++) seen[list[i].id] = true;
      var extra = state.customModels.concat(state.draftModels);
      for (i = 0; i < extra.length; i++) {
        var id = String(extra[i] || '').trim();
        if (id && !seen[id]) {
          seen[id] = true;
          list.push({ id: id, label: shortModelName(id) });
        }
      }
      return list;
    }

    function paintModelPills() {
      var box = $('model-route-pills');
      if (!box) return;
      var list = allModelCandidates();
      var html = '';
      for (var i = 0; i < list.length; i++) {
        var m = list[i];
        var on = state.draftModels.indexOf(m.id) >= 0;
        html += '<button type="button" class="model-pick-btn' + (on ? ' bound' : '') + '" data-model-id="' + escapeHtml(m.id) + '" title="' + escapeHtml(m.id) + '"' + (state.locked ? ' disabled' : '') + '>' + escapeHtml(m.label) + '</button>';
      }
      box.innerHTML = html;
      if (box.querySelectorAll) {
        var btns = box.querySelectorAll('.model-pick-btn');
        for (var j = 0; j < btns.length; j++) {
          btns[j].onclick = (function (mid) {
            return function () {
              if (state.locked) return;
              var idx = state.draftModels.indexOf(mid);
              if (idx >= 0) state.draftModels.splice(idx, 1);
              else state.draftModels.push(mid);
              paintModelPills();
            };
          }(btns[j].getAttribute('data-model-id')));
        }
      }
    }

    function paintChannelGrid(view) {
      var grid = $('channel-grid');
      if (!grid) return;
      var list = normalizedChannels(view);
      var bfl = (view && view.bfl) || {};
      var html = '';
      var i;
      for (i = 0; i < list.length; i++) {
        var ch = list[i];
        var isActive = state.kind === 'gemini' && state.editingId === ch.id;
        var title = channelName(ch);
        var meta = (ch.models && ch.models.length) ? (ch.models.length + ' 模型 · ' + (PROTOCOL_SHORT[ch.effectiveProtocol] || PROTOCOL_LABEL[ch.effectiveProtocol] || ch.effectiveProtocol || '')) : '未启用模型';
        html += '<button type="button" class="channel-card-btn' + (isActive ? ' active' : '') + '" data-ch-id="' + escapeHtml(ch.id) + '">'
          + '<span class="ch-btn-top"><span class="ch-btn-title">' + escapeHtml(title) + '</span>'
          + '<span class="ch-btn-dot' + (ch.hasKey && ch.baseUrl ? '' : ' warn') + '"></span></span>'
          + '<span class="ch-btn-meta">' + escapeHtml(meta) + '</span></button>';
      }
      var bflActive = state.kind === 'bfl';
      html += '<button type="button" class="channel-card-btn' + (bflActive ? ' active' : '') + '" data-ch-id="__bfl__">'
        + '<span class="ch-btn-top"><span class="ch-btn-title">' + escapeHtml(channelName(bfl, DEFAULT_BFL_NAME)) + '</span>'
        + '<span class="ch-btn-dot' + (bfl.hasKey ? '' : ' warn') + '"></span></span>'
        + '<span class="ch-btn-meta">常规扩图（≤3MP）</span></button>';

      if (!state.locked) {
        var addActive = state.kind === 'gemini' && !state.editingId;
        html += '<button type="button" class="channel-card-btn add-btn' + (addActive ? ' active' : '') + '" data-ch-id="__add__">＋ 添加渠道</button>';
      }
      grid.innerHTML = html;

      if (grid.querySelectorAll) {
        var cards = grid.querySelectorAll('.channel-card-btn');
        for (i = 0; i < cards.length; i++) {
          cards[i].onclick = (function (cid) {
            return function () {
              if (cid === '__bfl__') selectBfl();
              else if (cid === '__add__') startNewChannel();
              else selectChannel(cid);
            };
          }(cards[i].getAttribute('data-ch-id')));
        }
      }
    }

    function syncPaneVisibility() {
      var isBfl = state.kind === 'bfl';
      if ($('channel-openai')) $('channel-openai').className = 'channel-body' + (isBfl ? ' hidden' : '');
      if ($('channel-bfl')) $('channel-bfl').className = 'channel-body' + (isBfl ? '' : ' hidden');
      var del = $('delete-channel-btn');
      if (del) {
        var showDel = !isBfl && Boolean(state.editingId) && !state.locked;
        del.className = 'mini danger' + (showDel ? '' : ' hidden');
      }
      var saveBtn = $('save-channel');
      if (saveBtn) saveBtn.textContent = (!isBfl && !state.editingId) ? '添加并保存' : '保存';
      var probe = $('test-channel');
      if (probe) {
        probe.disabled = state.locked;
        probe.title = isBfl
          ? '用一个只读请求验证 Key（BFL 走 /credits，顺带看余额），不会保存、不出图'
          : '用一个只读请求验证地址、协议和 Key，不会保存、不出图';
      }
      paintProtocolChip();
    }

    function fillChannelForm(ch) {
      if ($('editing-head-title')) {
        $('editing-head-title').textContent = ch ? ('编辑渠道 · ' + channelName(ch)) : '新增图像渠道（任意官方或第三方）';
      }
      if ($('channel-name')) $('channel-name').value = ch ? (ch.name || '') : '';
      if ($('base-url')) $('base-url').value = ch ? (ch.baseUrl || '') : '';
      if ($('openai-key')) {
        $('openai-key').value = '';
        $('openai-key').placeholder = (ch && ch.hasKey) ? '已独立加密保存，留空则沿用' : '输入后独立加密保存，不覆盖其他渠道';
      }
      var rawProto = ch ? (ch.protocol || 'auto') : 'native';
      var resolvedProto = ch ? effectiveProtocol(ch.baseUrl || '', rawProto) : 'native';
      state.protocol = resolvedProto;
      state.protocolManual = Boolean(ch && rawProto && rawProto !== 'auto');
      state.draftModels = ch && Array.isArray(ch.models) ? ch.models.slice() : ['gemini-nano-banana-3'];
      state.customModels = [];
      paintProtoButtons();
      paintModelPills();
    }

    function selectChannel(id) {
      state.kind = 'gemini';
      state.editingId = id;
      var list = normalizedChannels(state.lastView);
      var found = null;
      for (var i = 0; i < list.length; i++) if (list[i].id === id) { found = list[i]; break; }
      fillChannelForm(found);
      paintChannelGrid(state.lastView);
      syncPaneVisibility();
      setTestStatus('', '');
    }

    function startNewChannel() {
      state.kind = 'gemini';
      state.editingId = '';
      fillChannelForm(null);
      paintChannelGrid(state.lastView);
      syncPaneVisibility();
      setTestStatus('', '');
      setStatus('填好服务地址、API Key 并点亮要启用的模型后点击「添加并保存」。', '');
    }

    function selectBfl() {
      state.kind = 'bfl';
      paintChannelGrid(state.lastView);
      syncPaneVisibility();
      setTestStatus('', '');
    }

    function label(view) {
      var list = normalizedChannels(view);
      var bfl = (view && view.bfl) || {};
      var geminiPart = list.length ? (list.length + ' 条图像渠道') : '未配置图像渠道';
      var bflPart = channelName(bfl, DEFAULT_BFL_NAME) + ' · ' + (bfl.hasKey ? '扩图就绪' : '未填 Key');
      return geminiPart + '　/　' + bflPart;
    }

    function apply(view) {
      state.lastView = view || {};
      state.locked = Boolean(view && view.locked);
      var list = normalizedChannels(view);

      // 保持当前正在编辑的渠道；如果已被删或尚未选过，则落到 activeChannelId 或第一条；全空则进入新增态
      if (state.kind === 'gemini') {
        var stillExists = false;
        if (state.editingId) {
          for (var i = 0; i < list.length; i++) if (list[i].id === state.editingId) stillExists = true;
        }
        if (!stillExists) {
          var preferred = (view && view.activeChannelId) || (list[0] && list[0].id) || '';
          state.editingId = preferred;
        }
        var current = null;
        for (var j = 0; j < list.length; j++) if (list[j].id === state.editingId) { current = list[j]; break; }
        fillChannelForm(current);
      }

      var bfl = (view && view.bfl) || {};
      if ($('bfl-base-url')) $('bfl-base-url').value = bfl.baseUrl && bfl.baseUrl !== 'https://api.bfl.ai' ? bfl.baseUrl : '';
      if ($('bfl-name')) $('bfl-name').value = bfl.name || '';
      if ($('bfl-key')) {
        $('bfl-key').value = '';
        $('bfl-key').placeholder = bfl.hasKey ? '已保存，留空则沿用' : 'bfl_ 开头，输入后保存';
      }

      var lock = $('channel-lock');
      if (lock) {
        lock.className = state.locked ? 'lock' : 'lock hidden';
        lock.textContent = (view && view.lockedNote) || '由配置文件锁定';
      }

      for (var k = 0; k < CONTROLS.length; k++) {
        var node = $(CONTROLS[k]);
        if (node) node.disabled = state.locked;
      }

      paintChannelGrid(view);
      syncPaneVisibility();
      renderVersionInfo($('version-info'), view && view.serviceVersion, !!(view && view.serviceStale));
      return view;
    }

    function load() {
      return service.channel().then(function (view) {
        apply(view);
        setStatus('当前已配置：' + label(view) + '。');
        return view;
      }, function (error) {
        renderVersionInfo($('version-info'), '');
        setStatus((error && error.message) || '无法读取渠道设置。', 'error');
      });
    }

    function payload() {
      if (state.kind === 'bfl') {
        return {
          bfl: {
            baseUrl: $('bfl-base-url') ? $('bfl-base-url').value.trim() : '',
            apiKey: $('bfl-key') ? $('bfl-key').value.trim() : '',
            name: $('bfl-name') ? $('bfl-name').value.trim() : ''
          }
        };
      }
      var block = {
        name: $('channel-name') ? $('channel-name').value.trim() : '',
        baseUrl: $('base-url') ? $('base-url').value.trim() : '',
        protocol: state.protocol,
        apiKey: $('openai-key') ? $('openai-key').value.trim() : '',
        models: state.draftModels.slice(),
        activate: true
      };
      if (state.editingId) block.id = state.editingId;
      return { channel: block };
    }

    function duration(v) {
      return v >= 1000 ? (v / 1000).toFixed(1) + ' 秒' : v + 'ms';
    }

    function describeHandshake(h) {
      if (!h) return '';
      if (h.code) return '；但单独测握手失败（' + h.code + '）';
      var parts = [];
      if (typeof h.dnsMs === 'number') parts.push('DNS ' + duration(h.dnsMs));
      if (typeof h.tcpMs === 'number') parts.push('TCP ' + duration(h.tcpMs));
      if (typeof h.tlsMs === 'number') parts.push('TLS ' + duration(h.tlsMs));
      if (!parts.length) return '';
      var slow = (typeof h.tlsMs === 'number' && h.tlsMs >= 800) || (typeof h.dnsMs === 'number' && h.dnsMs >= 600);
      return '；建连 ' + parts.join(' · ') + (slow ? '（线路偏慢，出图会先卡在建连上）' : '');
    }

    function describeTest(result) {
      if (!result || result.ok !== true) return { text: '测试失败。', tone: 'error' };
      var ms = result.latencyMs ? '，' + duration(result.latencyMs) : '';
      var hand = describeHandshake(result.handshake);
      if (result.probe === 'vertex-generate-content') {
        return { text: '连通正常（原生协议）：探针 ' + (result.probeModel || 'gemini-3.5-flash-lite') + ' 返回 HTTP ' + result.status + ms + hand + '。地址和 Key 均有效。', tone: 'ok' };
      }
      if (result.probe === 'bfl-credits') {
        var credits = typeof result.credits === 'number' ? result.credits : null;
        if (credits !== null && credits <= 0) {
          return { text: 'Key 有效' + ms + hand + '，但余额是 0 credits：去 api.bfl.ai 充值后再试。', tone: 'warn' };
        }
        var money = credits !== null ? '，余额 ' + credits + ' credits' : '';
        return { text: '连通正常（BFL）：Key 有效' + money + ms + hand + '。扩图走参数化 expand 端点。', tone: 'ok' };
      }
      if (result.modelFound === true) {
        return { text: '连通正常：Key 有效，列表里有「' + result.model + '」' + ms + hand + '。', tone: 'ok' };
      }
      if (result.modelFound === false) {
        var extra = result.similar && result.similar.length ? ' 渠道里的图像模型：' + result.similar.join('、') + '。' : '';
        return { text: '地址和 Key 是好的，但列表里没有「' + result.model + '」（共 ' + result.modelCount + ' 个模型）。' + extra, tone: 'warn' };
      }
      return { text: '地址和 Key 能连上' + ms + hand + '，但渠道没有模型列表接口。', tone: 'warn' };
    }

    function test() {
      if (!service.testChannel) {
        setTestStatus('当前客户端不支持连通测试。', 'error');
        return Promise.resolve(null);
      }
      var isBfl = state.kind === 'bfl';
      var data = payload();
      var draft = isBfl
        ? { kind: 'bfl', baseUrl: data.bfl.baseUrl, apiKey: data.bfl.apiKey }
        : {
          kind: 'openai',
          channelId: state.editingId || '',
          baseUrl: data.channel.baseUrl,
          protocol: data.channel.protocol,
          apiKey: data.channel.apiKey,
          model: data.channel.models[0] || '',
          models: data.channel.models
        };
      if (!draft.baseUrl && !isBfl) {
        setTestStatus('请先填写服务地址。', 'error');
        return Promise.resolve(null);
      }
      setTestStatus('正在测试…');
      var button = $('test-channel');
      if (button) button.disabled = true;
      return service.testChannel(draft).then(function (result) {
        var info = describeTest(result);
        setTestStatus(info.text, info.tone);
        return result;
      }, function (error) {
        setTestStatus((error && error.message) || '测试失败。', 'error');
        return null;
      }).then(function (value) {
        if (button) button.disabled = state.locked;
        return value;
      });
    }

    function save() {
      if (state.locked) {
        setStatus('渠道由配置文件锁定，请修改 openai.env 后重启服务。', 'error');
        return Promise.resolve(null);
      }
      var body = payload();
      if (body.channel && !body.channel.models.length) {
        setStatus('请至少点亮一个模型后再保存。', 'error');
        return Promise.resolve(null);
      }
      setStatus('正在保存…');
      return service.saveChannel(body).then(function (view) {
        if (body.channel && view && view.activeChannelId) state.editingId = view.activeChannelId;
        apply(view);
        onChanged(view);
        setTestStatus('', '');
        setStatus('已保存，主面板已同步生效。', 'ok');
        return view;
      }, function (error) {
        setStatus((error && error.message) || '保存失败。', 'error');
        return null;
      });
    }

    function removeCurrent() {
      if (state.locked || state.kind !== 'gemini' || !state.editingId) return Promise.resolve(null);
      if (!service.deleteChannel) {
        setStatus('当前客户端不支持删除渠道。', 'error');
        return Promise.resolve(null);
      }
      var targetId = state.editingId;
      setStatus('正在删除渠道…');
      return service.deleteChannel(targetId).then(function (view) {
        state.editingId = (view && view.activeChannelId) || '';
        apply(view);
        onChanged(view);
        setStatus('渠道已删除，并已从主面板同步移除。', 'ok');
        return view;
      }, function (error) {
        setStatus((error && error.message) || '删除失败。', 'error');
        return null;
      });
    }

    function addCustomModel() {
      var input = $('new-model-id');
      if (!input || state.locked) return;
      var id = String(input.value || '').trim();
      if (!id) return;
      if (state.customModels.indexOf(id) < 0) state.customModels.push(id);
      if (state.draftModels.indexOf(id) < 0) state.draftModels.push(id);
      input.value = '';
      paintModelPills();
    }

    function bind() {
      if ($('save-channel')) $('save-channel').onclick = save;
      renderVersionInfo($('version-info'), '');
      if ($('test-channel')) $('test-channel').onclick = test;
      if ($('delete-channel-btn')) $('delete-channel-btn').onclick = removeCurrent;
      if ($('add-model-btn')) $('add-model-btn').onclick = addCustomModel;
      if ($('new-model-id')) {
        $('new-model-id').onkeydown = function (ev) {
          if (ev && ev.key === 'Enter') {
            if (ev.preventDefault) ev.preventDefault();
            addCustomModel();
          }
        };
      }
      function onBaseUrlChanged() {
        var url = $('base-url') ? $('base-url').value : '';
        var detected = protocolForUrl(url);
        if (detected === 'native' || detected === 'vertex' || !state.protocolManual) {
          state.protocol = detected;
          paintProtoButtons();
          paintModelPills();
        } else {
          paintProtocolChip();
        }
        setTestStatus('', '');
      }
      if ($('base-url')) {
        $('base-url').oninput = onBaseUrlChanged;
        $('base-url').onchange = onBaseUrlChanged;
      }
      var wrap = $('proto-buttons');
      if (wrap && wrap.querySelectorAll) {
        var btns = wrap.querySelectorAll('.seg');
        for (var i = 0; i < btns.length; i++) {
          btns[i].onclick = (function (p) {
            return function () {
              if (state.locked) return;
              state.protocol = p;
              state.protocolManual = true;
              paintProtoButtons();
              paintModelPills();
              setTestStatus('', '');
            };
          }(btns[i].getAttribute('data-proto')));
        }
      }
    }

    return {
      bind: bind,
      load: load,
      save: save,
      test: test,
      removeCurrent: removeCurrent,
      apply: apply,
      state: state,
      models: PRESET_MODELS
    };
  }

  // 主面板满宽分段轨渲染器：紧跟在 .modes 下方，100% 同宽对齐。
  function renderRouteSwitcher(container, view, mode, ctx, callbacks) {
    if (!container) return;
    if (mode === 'groupRename') {
      container.innerHTML = '<div class="route-readout ok is-static" title="纯本地 Photoshop 图层操作，无需本地服务与云端额度">'
        + '<span class="route-readout-name">本地脚本 · 图层组批处理</span>'
        + '<span class="route-readout-tag">免服务 · 零扣费</span></div>';
      return;
    }
    if (mode === 'artboard') {
      container.innerHTML = '<div class="route-readout ok is-static" title="纯本地 Photoshop 画板批处理，无需本地服务与云端额度">'
        + '<span class="route-readout-name">本地脚本 · 画板批处理</span>'
        + '<span class="route-readout-tag">免服务 · 零扣费</span></div>';
      return;
    }
    if (mode === 'layerCopy') {
      container.innerHTML = '<div class="route-readout ok is-static" title="纯本地 Photoshop 图层定点复制，无需本地服务与云端额度">'
        + '<span class="route-readout-name">本地脚本 · 定点复制</span>'
        + '<span class="route-readout-tag">免服务 · 零扣费</span></div>';
      return;
    }
    var cb = callbacks || {};
    var onSelect = typeof cb.onSelect === 'function' ? cb.onSelect : function () {};
    var onOpenSettings = typeof cb.onOpenSettings === 'function' ? cb.onOpenSettings : function () {};

    if (!view) {
      var errLabel = cb.errorLabel || '本地服务未连接';
      var errTag = cb.errorTag || '点此查看';
      var errTone = cb.errorTone || 'error';
      container.innerHTML = '<button type="button" class="route-readout ' + escapeHtml(errTone) + '">'
        + '<span class="route-readout-name">' + escapeHtml(errLabel) + '</span>'
        + '<span class="route-readout-tag">' + escapeHtml(errTag) + '</span></button>';
      var errBtn = container.querySelector('button');
      if (errBtn) errBtn.onclick = typeof cb.onErrorClick === 'function' ? cb.onErrorClick : onOpenSettings;
      return;
    }

    var isLargeExpand = mode === 'expand' && ctx && (Number(ctx.width) * Number(ctx.height) > LARGE_EXPAND_PIXELS);
    if (mode === 'expand' && !isLargeExpand) {
      var bfl = view.bfl || {};
      var bflTitle = channelName(bfl, DEFAULT_BFL_NAME) + ' · 常规扩图';
      var bflTag = bfl.hasKey ? '≤3MP 就绪' : '未填 API Key';
      var bflTone = bfl.hasKey ? 'ok' : 'warn';
      container.innerHTML = '<button type="button" class="route-readout ' + bflTone + '" title="点击配置 FLUX 扩图渠道">'
        + '<span class="route-readout-name">' + escapeHtml(bflTitle) + '</span>'
        + '<span class="route-readout-tag">' + escapeHtml(bflTag) + '</span></button>';
      var bflBtn = container.querySelector('button');
      if (bflBtn) bflBtn.onclick = onOpenSettings;
      return;
    }

    var channels = normalizedChannels(view);
    if (!channels.length) {
      container.innerHTML = '<button type="button" class="route-empty">＋ 暂未配置模型渠道，点击添加</button>';
      var emptyBtn = container.querySelector('button');
      if (emptyBtn) emptyBtn.onclick = onOpenSettings;
      return;
    }

    var activeId = view.activeChannelId || channels[0].id;
    var activeCh = channels[0];
    var i;
    for (i = 0; i < channels.length; i++) if (channels[i].id === activeId) { activeCh = channels[i]; break; }
    var activeModel = view.activeModel || (activeCh.models && activeCh.models[0]) || '';

    // 单渠道且单模型：退化成单行满宽读数条
    if (channels.length === 1 && (!activeCh.models || activeCh.models.length <= 1)) {
      var ready = Boolean(activeCh.baseUrl && activeCh.hasKey && activeModel);
      var tag = isLargeExpand ? '大图借道' : (ready ? '就绪' : '未配全');
      container.innerHTML = '<button type="button" class="route-readout ' + (ready ? 'ok' : 'warn') + '" title="' + escapeHtml(channelName(activeCh) + ' · ' + activeModel) + '">'
        + '<span class="route-readout-name">' + escapeHtml(channelName(activeCh) + ' · ' + shortModelName(activeModel)) + '</span>'
        + '<span class="route-readout-tag">' + escapeHtml(tag) + '</span></button>';
      var singleBtn = container.querySelector('button');
      if (singleBtn) singleBtn.onclick = onOpenSettings;
      return;
    }

    var anyMultiModel = false;
    for (i = 0; i < channels.length; i++) {
      if (channels[i].models && channels[i].models.length > 1) { anyMultiModel = true; break; }
    }

    var html = '';
    if (!anyMultiModel) {
      // 每渠道 ≤1 模型：单轨直显「渠道 · 模型」
      html += '<div class="track" role="group" aria-label="选择渠道与模型">';
      for (i = 0; i < channels.length; i++) {
        var c = channels[i];
        var m0 = (c.models && c.models[0]) || '';
        var on = c.id === activeCh.id;
        var warn = !(c.baseUrl && c.hasKey && m0);
        html += '<button type="button" class="track-item' + (on ? ' active' : '') + (warn ? ' warn-item' : '') + '"'
          + ' data-switch-ch="' + escapeHtml(c.id) + '" data-switch-model="' + escapeHtml(m0) + '"'
          + ' title="' + escapeHtml(channelName(c) + ' · ' + m0) + '">'
          + escapeHtml(channelName(c) + ' · ' + shortModelName(m0)) + '</button>';
      }
      html += '</div>';
    } else {
      // 存在多模型渠道：上轨选渠道，下轨紧贴选模型
      html += '<div class="track" role="group" aria-label="选择渠道">';
      for (i = 0; i < channels.length; i++) {
        var ch = channels[i];
        var isOn = ch.id === activeCh.id;
        var isWarn = !(ch.baseUrl && ch.hasKey && ch.models && ch.models.length);
        html += '<button type="button" class="track-item' + (isOn ? ' active' : '') + (isWarn ? ' warn-item' : '') + '"'
          + ' data-switch-ch="' + escapeHtml(ch.id) + '" data-switch-model="' + escapeHtml((ch.models && ch.models[0]) || '') + '"'
          + ' title="' + escapeHtml(channelName(ch)) + '">'
          + escapeHtml(channelName(ch)) + '</button>';
      }
      html += '</div>';

      if (activeCh.models && activeCh.models.length > 1) {
        html += '<div class="track track-sub" role="group" aria-label="选择模型">';
        for (i = 0; i < activeCh.models.length; i++) {
          var mid = activeCh.models[i];
          var mOn = mid === activeModel;
          html += '<button type="button" class="track-item' + (mOn ? ' active' : '') + '"'
            + ' data-switch-ch="' + escapeHtml(activeCh.id) + '" data-switch-model="' + escapeHtml(mid) + '"'
            + ' title="' + escapeHtml(mid) + '">'
            + escapeHtml(shortModelName(mid)) + '</button>';
        }
        html += '</div>';
      }
    }

    container.innerHTML = html;
    if (container.querySelectorAll) {
      var items = container.querySelectorAll('.track-item');
      for (i = 0; i < items.length; i++) {
        items[i].onclick = (function (cid, mid) {
          return function () { onSelect(cid, mid); };
        }(items[i].getAttribute('data-switch-ch'), items[i].getAttribute('data-switch-model')));
      }
    }
  }

  function summary(label, detail, tone) {
    return { label: label, detail: detail, text: label + ' · ' + detail, tone: tone };
  }

  function routeKeyForMode(mode) {
    if (mode === 'expand') return 'expand';
    if (mode === 'upscale') return 'upscale';
    return 'editMasked';
  }

  function providerSummary(view, mode) {
    if (!view) return summary('本地服务未连接', '填写连接码', 'error');
    var routes = view.routes || {
      editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl',
      upscale: 'gemini', cutout: 'gemini', decompose: 'gemini'
    };
    var route = routes[routeKeyForMode(mode)] === 'bfl' ? 'bfl' : 'gemini';
    var suffix = view.locked && route === 'gemini' ? '（已锁定）' : '';

    if (route === 'bfl') {
      var bfl = view.bfl || {};
      var bflLabel = channelName(bfl, DEFAULT_BFL_NAME);
      if (!bfl.hasKey) return summary(bflLabel, '未填 API Key', 'warn');
      return summary(bflLabel, '扩图端点' + suffix, 'ok');
    }

    var gemini = view.gemini || {};
    var label = channelName(gemini);
    if (!gemini.baseUrl) return summary(label, '未填服务地址', 'warn');
    if (!gemini.hasKey) return summary(label, '未填 API Key', 'warn');
    if (!gemini.model) return summary(label, '未填模型', 'warn');
    return summary(label, gemini.model + suffix, 'ok');
  }

  function upscaleNote(view, mode, strength) {
    var caps = view && view.gemini && view.gemini.caps;
    if (!caps) return '放大方式由当前模型决定，连上服务后这里会写明走哪一条。';
    if (mode !== 'redraw') {
      if (!caps.upscale) {
        return '当前模型没有超分能力：会按更高分辨率重绘，纹理、小字、LOGO 可能与原图不同。';
      }
      return '细节增强：构图、文字与 LOGO 保持不变，只补纹理。';
    }
    if (strength === 'strong') {
      return '重绘放大（强）：小字与 LOGO 可能被重画成相近的内容，证件、合同请人工核对。';
    }
    return '重绘放大：构图与主体保持，纹理、小字、LOGO 可能与原图不同。';
  }

  // 质量档（快速/标准/精细）仅对支持思考等级（caps.thinking=true，即原生 v1beta 下的香蕉 3）有效。
  // 渠道尚未加载时 caps 为 undefined：未知 ≠ 不支持，保持显示避免面板刚打开时闪烁。
  function supportsQuality(view) {
    var caps = view && view.gemini && view.gemini.caps;
    if (!caps) return true;
    return !!caps.thinking;
  }

  // 按当前生效渠道协议与模型能力前置校验操作是否受支持（未连服务时不拦截，未知 ≠ 不支持）。
  // 返回空串表示可执行；非空字符串可直接作为置灰主按钮的明确提示。
  var NATIVE_ONLY_TOOLS = { remove: '消除', text: '换字', translate: '翻译' };
  function operationBlockReason(view, mode, presetTool, layerDepth) {
    if (mode === 'groupRename' || mode === 'artboard' || mode === 'layerCopy') return '';
    if (!view || !view.gemini) return '';
    var caps = view.gemini.caps;
    var proto = String(view.gemini.protocol || '').toLowerCase();
    if (mode === 'cutout' || mode === 'decompose') {
      if (caps && !caps.transparent) return '需切到「香蕉 3」';
    }
    if (mode === 'extractText') {
      if (proto && proto !== 'native' && proto !== 'vertex') return '提字分层需切到「香蕉」';
      if (layerDepth === 'bg_subject_text' && caps && !caps.transparent) return '含主体分层需切到「香蕉 3」';
    }
    if (mode === 'upscale') {
      if (proto && proto !== 'native' && proto !== 'vertex') return '放大需原生 Gemini 渠道';
    }
    if (mode === 'edit' && presetTool && NATIVE_ONLY_TOOLS[presetTool]) {
      if (proto && proto !== 'native' && proto !== 'vertex') {
        return NATIVE_ONLY_TOOLS[presetTool] + '需切到「香蕉」';
      }
    }
    return '';
  }

  function blendModelHint(view, mode, submode) {
    var sub = submode === true ? 'retouch' : (submode || 'edit');
    var onBlend = mode === 'blend';
    var onRetouch = mode === 'edit' && sub === 'retouch';
    var onPortrait = mode === 'edit' && sub === 'portrait';
    if ((!onBlend && !onRetouch && !onPortrait) || !view || !view.gemini) return '';
    var model = String(view.activeModel || view.gemini.model || '').trim();
    if (!model) return '';
    var caps = view.gemini.caps;
    if (caps && model === view.gemini.model) {
      if (caps.thinking) return '';
    } else if (/nano-banana-3|\bnb3\b/i.test(model)) {
      return '';
    }
    if ((onRetouch || onPortrait) && /^gpt-image-2/i.test(model)) return '';
    if (onPortrait) {
      return '提示：当前模型不支持质量档，人像精修建议切到「香蕉 3」或「GPT 2.6」，避免轻微换脸或磨皮过重。';
    }
    return onRetouch
      ? '提示：当前模型不支持质量档，产品精修建议切到「香蕉 3」或「GPT 2.6」效果更稳。'
      : '提示：当前模型不支持质量档，溶图建议切到「香蕉 3」效果更稳。';
  }

  return {
    PANEL_VERSION: PANEL_VERSION,
    createChannelView: createChannelView,
    renderRouteSwitcher: renderRouteSwitcher,
    renderVersionInfo: renderVersionInfo,
    providerSummary: providerSummary,
    upscaleNote: upscaleNote,
    supportsQuality: supportsQuality,
    operationBlockReason: operationBlockReason,
    blendModelHint: blendModelHint,
    shortModelName: shortModelName
  };
}));
