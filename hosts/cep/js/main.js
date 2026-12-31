(function () {
  'use strict';
  // PS 2021 之前的 CEP 是 Chromium 61，没有 :focus-visible，panel.css 里那条规则会被整条丢弃。
  // 这里探一下：不支持就退回 :focus，否则键盘 Tab 走一圈完全看不出焦点在哪。
  try { document.querySelector(':focus-visible'); } catch (e) { document.documentElement.className += ' legacy-focus'; }
  // 退回 :focus 的代价是「鼠标点完焦点不走」，控件上会一直留一圈框——点一下模式按钮，
  // 那圈框和选中项的琥珀指示条并排出现，看着像两层黄边。这里记住最后一次输入是鼠标还是
  // 键盘：鼠标按下加 .pointer（CSS 撤掉焦点线），一敲键盘就摘掉。鼠标用户看不到多余的框，
  // 键盘用户照样知道自己停在哪。新版本 CEP 有 :focus-visible，这套不会生效，也不需要。
  (function trackInputDevice() {
    var root = document.documentElement;
    if (!root.classList || !document.addEventListener) return;
    document.addEventListener('mousedown', function () { root.classList.add('pointer'); }, true);
    document.addEventListener('keydown', function () { root.classList.remove('pointer'); }, true);
  }());
  var cs = new CSInterface();
  var host = StudioHost.createHost({ cs: cs, fs: window.cep.fs, encoding: window.cep.encoding });
  var service = StudioService.createClient();
  // 换电脑时最容易卡住的不是配 Key，而是「开终端 → 启动服务 → 复制 43 位连接码」。
  // 连接码本来就是服务写在本机文件里的，面板有读权限，直接读即可；服务没跑就自己拉起来。
  // 服务端的校验逻辑一行没改——浏览器网页仍然打不通，少掉的只是手工粘贴。
  var extRoot = '';
  try { extRoot = cs.getSystemPath(SystemPath.EXTENSION) || ''; } catch (e) {}
  var launcher = (typeof StudioLocalService === 'object' && StudioLocalService)
    ? StudioLocalService.createLauncher({ extRoot: extRoot })
    : { readToken: function () { return null; }, canLaunch: function () { return false; }, ensure: function () { var error = new Error('启动器未加载，请重新安装扩展。'); error.code = 'NO_LAUNCHER'; return Promise.reject(error); } };
  var $ = function (id) { return document.getElementById(id); };
  var controller = StudioPanel.createController({ host: host, service: service, notify: render, confirmCost: function () { return window.confirm('更多候选或重新生成会再发起一次渠道请求，可能产生费用。继续吗？'); } });

  function fmtScale(value) {
    var n = Math.round(Number(value) * 1000) / 1000;
    return String(n);
  }
  function previewSrc(item) { return typeof item === 'string' ? item : item.preview; }
  // 预览卡片复用而不是每次 innerHTML='' 重建：重建会让 <img> 重新解码 data URL，
  // 多候选时面板会闪一下，大图尤其明显。
  // 存的是 {el, img, use, badge} 这套引用，而不是往 DOM 元素上挂自定义属性——
  // UXP 的节点是原生对象的包装，挂 expando 在不同版本上行为不一致。
  var previewCards = [];
  // 点开的大图对比层。原图来自服务端（提交时留的缩小版），不拿 capture.image：
  // UXP 那边的 capture 是裸 RGBA，前端没法直接当 <img> 用，两端各写一套必然分叉。
  var compare = StudioCompareView.createCompareView({ $: $ });
  compare.bind();
  // 卡片是复用的，点击时要拿到「当前这一批」的原图和结果，所以留一份最新的 state。
  var lastState = null;
  // 缓存最近一次 host.inspect() 的结果，用于按钮状态判断（refreshDocument 每秒刷新）。
  var lastCtx = null;
  // 编辑子模式：'edit'（普通编辑）| 'retouch'（产品精修）| 'portrait'（人像精修）。
  var editSubmode = 'edit';
  // 专属新工具：'' | 'remove' | 'scene' | 'grade' | 'relight' | 'restore' | 'text' | 'translate' | 'variation'
  var presetTool = '';

  var TOOL_NOTES = {
    remove: '<span class="note-title">模式说明</span><b>仅替换选区内容</b> · 原图其余像素不变',
    scene: '<span class="note-title">模式说明</span><b>保留主体造型与固有色</b> · 匹配光影反光',
    grade: '<span class="note-title">模式说明</span><b>AI 像素重绘</b> · 非 PS 调整图层<br>结果单独成层，可调不透明度',
    relight: '<span class="note-title">模式说明</span><b>重塑主光源方向与明暗</b> · 支持锁 Logo',
    restore: '<span class="note-title">模式说明</span><b>划痕折痕 / 上色 / 去反光</b> · 提分辨用放大',
    text: '<span class="note-title">模式说明</span><b>紧贴文字边缘框选</b> · 清除文字请用消除',
    translate: '<span class="note-title">模式说明</span><b>整图或选区原位译图</b> · 保持原有版式<br>框选 Logo 勾保护可防长译文覆盖',
    variation: '<span class="note-title">模式说明</span><b>电商场景洗图·构图可控微改</b> · 可框选锁商品/Logo'
  };

  function promptRuleFor(mode, hasRef) {
    if (mode === 'edit' && presetTool === 'text') {
      return { required: true, hint: '必填', placeholder: '输入要替换成的目标文字（默认保持原字体与质感）', missingBtn: '请先输入目标文字' };
    }
    if (mode === 'edit' && presetTool === 'scene') {
      return hasRef
        ? { required: false, hint: '可留空 · 按参考图', placeholder: '留空直接迁移参考图场景；也可补充光影与色温微调', missingBtn: '' }
        : { required: true, hint: '必填', placeholder: '描述目标场景与光线（如：浅灰大理石桌面、清晨柔和窗光）', missingBtn: '请先填写目标场景' };
    }
    if (mode === 'edit' && presetTool === 'grade' && $('grade-style') && $('grade-style').value === 'custom') {
      return hasRef
        ? { required: false, hint: '可留空 · 按参考图', placeholder: '留空直接仿照参考图色调；也可补充高光或暗部微调', missingBtn: '' }
        : { required: true, hint: '必填', placeholder: '描述想要的色彩风格（如：高光略暖、低饱和高级灰）', missingBtn: '请先填写调色描述' };
    }
    if (mode === 'edit' && presetTool === 'relight' && $('relight-dir') && $('relight-dir').value === 'custom') {
      return hasRef
        ? { required: false, hint: '可留空 · 按参考图', placeholder: '留空直接复刻参考图布光；也可补充轮廓光或色温要求', missingBtn: '' }
        : { required: true, hint: '必填', placeholder: '描述主光源方向与冷暖氛围（如：左侧窗光、右侧冷色轮廓光）', missingBtn: '请先填写布光描述' };
    }
    if (mode === 'edit' && presetTool === 'translate' && $('translate-lang') && $('translate-lang').value === 'custom') {
      return { required: true, hint: '必填', placeholder: '请写明目标语言（如：翻译成法语，品牌名保留英文）', missingBtn: '请先填写目标语言' };
    }
    if (mode === 'edit' && !presetTool && editSubmode === 'edit' && $('whole') && $('whole').checked) {
      return { required: true, hint: '必填', placeholder: '整张重绘（无需选区）：描述要如何调整整张画面（如：把背景换成日落海边，保持主体不变）', missingBtn: '请先填写画面描述' };
    }
    return { required: false, hint: '可留空', placeholder: '', missingBtn: '' };
  }
  // 生成期间显示占位卡。之前预览区在等待时是整块空白，用户分不清「在跑」还是
  // 「点了没反应」——状态栏那行小字在一个高面板里太容易被忽略。
  var placeholder = null;
  function ensurePlaceholder() {
    if (placeholder) return placeholder;
    var box = $('previews');
    placeholder = document.createElement('div');
    placeholder.className = 'preview-placeholder hidden';
    if (typeof StudioMotion !== 'undefined' && StudioMotion.startDotMatrix) {
      var canvas = document.createElement('canvas');
      canvas.className = 'dot-matrix-canvas';
      canvas.width = 308;
      canvas.height = 172;
      canvas.setAttribute('aria-hidden', 'true');
      placeholder.appendChild(canvas);
    } else {
      var ring = document.createElement('div'); ring.className = 'ph-ring';
      placeholder.appendChild(ring);
    }
    var label = document.createElement('div'); label.className = 'ph-label'; label.textContent = '生成中';
    var note = document.createElement('div'); note.className = 'ph-note'; note.textContent = '画布越大越慢，通常 30 秒到 3 分钟';
    placeholder.appendChild(label); placeholder.appendChild(note);
    box.parentNode.insertBefore(placeholder, box);
    return placeholder;
  }
  var focusedCardIndex = 0;
  function updateCardFocus(index) {
    if (previewCards.length === 0) return;
    focusedCardIndex = Math.max(0, Math.min(index, previewCards.length - 1));
    for (var i = 0; i < previewCards.length; i++) {
      if (previewCards[i] && previewCards[i].el) {
        previewCards[i].el.classList.toggle('focused', i === focusedCardIndex);
      }
    }
  }
  function renderHistoryBar(state) {
    var bar = $('history-bar');
    if (!bar) return;
    var showBar = state.status === 'preview' && (state.historyCount || 0) > 1;
    bar.classList.toggle('hidden', !showBar);
    if (!showBar) return;
    var cur = (state.historyIndex || 0) + 1;
    var total = state.historyCount || 1;
    $('history-label').textContent = '批次 ' + cur + ' / ' + total;
    $('history-prev').disabled = cur <= 1;
    $('history-next').disabled = cur >= total;
  }
  function renderPreviews(state) {
    lastState = state;
    var box = $('previews');
    var busy = ['submitting', 'running'].indexOf(state.status) >= 0;
    var ph = ensurePlaceholder();
    ph.classList.toggle('hidden', !busy);
    if (typeof StudioMotion !== 'undefined') {
      var dot = ph.querySelector('.dot-matrix-canvas');
      if (busy && dot) StudioMotion.startDotMatrix(dot);
      else StudioMotion.stopDotMatrix();
    }
    renderHistoryBar(state);
    // 分层是「一组」结果：点哪张卡都是把 N 层一起铺上去，所以卡片上不给「应用」，
    // 改在下面一个「应用全部 N 层」。提字分层多图时同理。别的模式仍然一张卡一个「应用」。
    var items = state.previews || [];
    var txtCount = (state.textLayers && state.textLayers.length) || 0;
    var grouped = state.mode === 'decompose' || (state.mode === 'extractText' && items.length > 1);
    var applyAll = $('apply-all');
    if (applyAll) applyAll.classList.toggle('hidden', !(grouped && state.status === 'preview'));
    if (state.status !== 'preview') { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    if (grouped && $('apply-all-btn')) {
      $('apply-all-btn').textContent = state.mode === 'extractText'
        ? ('应用全部（' + items.length + ' 图层 + ' + txtCount + ' 文字层）')
        : ('应用全部 ' + items.length + ' 层');
    }
    // 单张候选改成整宽（样式里按 data-count 切列数），否则图只占半边、还小得像缩略图。
    box.setAttribute('data-count', items.length);
    while (previewCards.length > items.length) box.removeChild(previewCards.pop().el);
    for (var i = 0; i < items.length; i++) {
      var card = previewCards[i];
      if (!card) {
        var el = document.createElement('div'); el.className = 'preview';
        var badge = document.createElement('span'); badge.className = 'idx';
        var img = document.createElement('img'); img.alt = '候选图 ' + (i + 1);
        // 图本身就是「看大图」的入口；右上角再放一个放大键，照顾「看不出图能点」的人。
        var zoom = document.createElement('button'); zoom.className = 'preview-zoom';
        zoom.setAttribute('aria-label', '打开对比预览');
        zoom.title = '打开对比预览';
        zoom.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 15v5h-5M15 4h5v5M9 20H4v-5"/></svg>';
        var use = document.createElement('button'); use.textContent = '应用';
        el.appendChild(badge); el.appendChild(img); el.appendChild(zoom); el.appendChild(use);
        box.appendChild(el);
        card = { el: el, img: img, zoom: zoom, use: use, badge: badge };
        previewCards[i] = card;
      }
      card.badge.textContent = (i < 9 ? '0' : '') + (i + 1);
      card.img.src = previewSrc(items[i]);
      card.use.classList.toggle('hidden', grouped);
      card.use.textContent = (state.mode === 'extractText' && !grouped && txtCount > 0)
        ? ('应用（底图 + ' + txtCount + ' 文字层）')
        : '应用';
      // 用 onclick 而不是 addEventListener：卡片是复用的，addEventListener 会越叠越多。
      card.use.onclick = (function (index) { return function () { controller.accept(index).catch(showError); }; }(i));
      card.img.onclick = (function (index) { return function () { updateCardFocus(index); openViewer(index); }; }(i));
      card.zoom.onclick = (function (index) { return function () { updateCardFocus(index); openViewer(index); }; }(i));
    }
    updateCardFocus(0);
  }
  // 打开大图对比。原图只在这次任务带回了缩小版时才有（纯生成没有底稿），
  // 没有就退化成单图预览——不要画一个拖了没反应的滑块。
  function openViewer(index) {
    var state = lastState;
    if (!state || !state.previews || !state.previews[index]) return;
    compare.open({ after: previewSrc(state.previews[index]), before: state.origin, index: index, count: state.previews.length });
  }
  // 大图在同步出图的渠道上要跑两三分钟。只写「正在生成预览…」不给时间，
  // 用户到一分钟就会以为卡死，然后关面板——任务其实还在跑。计时器让等待有进度感。
  var busySince = 0;
  var busyState = null;
  function statusText(state) {
    var text = state.message || '';
    if (!text && state.status === 'idle' && StudioChannelView && StudioChannelView.blendModelHint) {
      text = StudioChannelView.blendModelHint(lastChannelView, state.mode, editSubmode);
    }
    if (busySince) {
      var seconds = Math.round((Date.now() - busySince) / 1000);
      text += (text ? '  ·  ' : '') + seconds + ' 秒';
    }
    return text;
  }
  // 倍率框有两种身份，界面上必须分得开：推导成功时它们是「读数」（灰、只读），
  // 否则才是「输入」。不加这一层，框里会永远停着一个手填的默认值，而服务端实际
  // 用的是透明边算出来的另一个数——用户看到「右 1.5」却得到了 1.11 的扩张，
  // 只能理解成「识别不对」。
  function updateScaleNote(derived) {
    var note = $('scale-note');
    if (!note) return;
    var count = 0;
    var ids = ['top', 'right', 'bottom', 'left'];
    for (var i = 0; i < ids.length; i++) {
      var node = $(ids[i]);
      if (node && Number(node.value) > 1.001) count++;
    }
    var base = derived
      ? '四个数字由画布透明边推算，只显示、不能改。<br>描述只写材质和光线，别列物体。'
      : '倍率按画布透明边自动推算（1 = 不扩）。<br>描述只写材质和光线，别列物体。';
    if (count >= 2) {
      base += '<span class="scale-warn">提示：同时向多方向扩图易重新构图，建议单向分步扩展。</span>';
    }
    note.innerHTML = base;
  }
  function setScalesDerived(derived) {
    var grid = $('scale-grid');
    if (grid) grid.classList.toggle('derived', derived);
    var ids = ['top', 'right', 'bottom', 'left'];
    for (var i = 0; i < ids.length; i++) {
      if ($(ids[i])) $(ids[i]).readOnly = derived;
    }
    updateScaleNote(derived);
  }
  // 根据当前模式和最新画布上下文决定「生成预览」按钮的可用状态与文案。
  // 选区编辑模式下没有选区时，按钮变灰并提示用户先框选，避免点击后才报错。
  function updateRunButton(busyOverride) {
    var runBtn = $('run');
    if (!runBtn) return;
    var s = controller.state();
    var mode = s.mode;
    var running = s.status === 'running';
    var submitting = s.status === 'preparing' || s.status === 'submitting';
    var busy = busyOverride !== undefined ? busyOverride : (running || submitting);
    if ($('group-preview-btn')) $('group-preview-btn').disabled = busy;
    if ($('artboard-preview-btn')) $('artboard-preview-btn').disabled = busy;
    var lcPlace = $('lc-place') ? $('lc-place').value : 'above';
    var lcMatch = $('lc-match') ? $('lc-match').value : 'name';
    var lcNeedRef = lcPlace === 'above' || lcPlace === 'below';
    var lcHasRefObj = !!($('lc-ref-layer') && $('lc-ref-layer').value !== '' && lcRefCandidates[Number($('lc-ref-layer').value)]);
    var lcKw = String($('lc-ref-keyword') ? $('lc-ref-keyword').value : '').trim();
    var lcIdxVal = $('lc-ref-index') ? Number($('lc-ref-index').value) : 0;
    var lcRefBlocker = '';
    if (lcNeedRef) {
      if (lcMatch === 'contains' && !lcKw) lcRefBlocker = '请先填名称关键词';
      else if ((lcMatch === 'index' || lcMatch === 'reverse_index') && !(lcIdxVal >= 1 && isFinite(lcIdxVal))) lcRefBlocker = '请填写有效层号';
      else if (lcMatch === 'name' && !lcHasRefObj && !lcKw) lcRefBlocker = '请先扫目标选参考层';
    }
    if ($('layer-copy-preview-btn')) $('layer-copy-preview-btn').disabled = busy || !lcPickedSources.length || !!lcRefBlocker;
    if ($('lc-pick-btn')) $('lc-pick-btn').disabled = busy;
    if ($('lc-scan-btn')) $('lc-scan-btn').disabled = busy;
    if (mode === 'layerCopy') {
      if (busy) {
        runBtn.disabled = true;
        runBtn.classList.remove('is-stop');
        if (runBtn.textContent !== '执行中…') runBtn.textContent = '执行中…';
      } else if (!lcPickedSources.length) {
        runBtn.disabled = true;
        runBtn.classList.remove('is-stop');
        if (runBtn.textContent !== '请先拾取源图层') runBtn.textContent = '请先拾取源图层';
      } else if (lcRefBlocker) {
        runBtn.disabled = true;
        runBtn.classList.remove('is-stop');
        if (runBtn.textContent !== lcRefBlocker) runBtn.textContent = lcRefBlocker;
      } else {
        runBtn.disabled = false;
        runBtn.classList.remove('is-stop');
        var lcLabel = s.status === 'error' ? '重试' : '一键复制';
        if (runBtn.textContent !== lcLabel) runBtn.textContent = lcLabel;
      }
      return;
    }
    if (mode === 'artboard') {
      if (busy) {
        runBtn.disabled = true;
        runBtn.classList.remove('is-stop');
        if (runBtn.textContent !== '执行中…') runBtn.textContent = '执行中…';
      } else {
        runBtn.disabled = false;
        runBtn.classList.remove('is-stop');
        var abLabel = s.status === 'error' ? '重试' : (
          artboardAction === 'arrange' ? '一键排列画板'
            : (artboardAction === 'cleanup'
              ? ({ fit: '一键贴合底图', inherit: '一键统一尺寸', ungroup: '一键转回分组' }[$('ab-clean-op') ? $('ab-clean-op').value : 'fit'] || '一键整理画板')
              : '一键转画板')
        );
        if (runBtn.textContent !== abLabel) runBtn.textContent = abLabel;
      }
      return;
    }
    if (mode === 'groupRename') {
      if (busy) {
        runBtn.disabled = true;
        runBtn.classList.remove('is-stop');
        if (runBtn.textContent !== '执行中…') runBtn.textContent = '执行中…';
      } else {
        runBtn.disabled = false;
        runBtn.classList.remove('is-stop');
        var cleanOnly = groupAction === 'clean';
        var renameOnly = groupAction === 'rename';
        var wrapOnly = groupAction === 'wrap';
        var smartOnly = groupAction === 'smart';
        var gLabel = s.status === 'error' ? '重试' : (smartOnly ? '一键转智能对象' : (wrapOnly ? '一键分别打组' : (cleanOnly ? '一键批量移除' : (renameOnly ? '一键批量改名' : '批量添加前缀'))));
        if (runBtn.textContent !== gLabel) runBtn.textContent = gLabel;
      }
      return;
    }
    // 选区编辑（未勾整张重绘、非精修）和溶图需要选区；产品/人像精修免选区自动整图精修。
    var retouch = mode === 'edit' && !presetTool && editSubmode === 'retouch';
    var portrait = mode === 'edit' && !presetTool && editSubmode === 'portrait';
    var isRetouchAny = retouch || portrait;
    var supportsProtect = isRetouchAny || (mode === 'edit' && ['scene', 'grade', 'relight', 'translate', 'variation'].indexOf(presetTool) >= 0);
    var hasSel = !!(lastCtx && lastCtx.selectionBounds);
    if ($('retouch-white-bg-row')) {
      $('retouch-white-bg-row').classList.toggle('hidden', !retouch);
    }
    if ($('retouch-protect-label')) {
      $('retouch-protect-label').classList.toggle('hidden', !(supportsProtect && hasSel));
    }
    if ($('retouch-protect-text')) {
      $('retouch-protect-text').textContent = portrait ? '锁五官/细节' : (presetTool === 'scene' ? '锁主体/Logo' : presetTool === 'translate' ? '锁 Logo' : presetTool === 'variation' ? '锁选区内容' : '锁 Logo/文字');
    }
    if (typeof syncParamRowPacking === 'function') syncParamRowPacking();
    var wholeEdit = mode === 'edit' && !isRetouchAny && !presetTool && $('whole') && $('whole').checked;
    var needsSelMode = (mode === 'edit' && (presetTool === 'remove' || presetTool === 'text' || (!isRetouchAny && !presetTool && !wholeEdit))) || mode === 'blend';
    var needsSelection = needsSelMode && lastCtx && !lastCtx.selectionBounds && !busy;
    var pr = promptRuleFor(mode, !!(refState && refPolicyFor(mode)));
    var missingPrompt = !busy && pr.required && $('prompt') && !$('prompt').value.trim();
    var layerDepth = mode === 'extractText' && $('extract-depth') ? $('extract-depth').value : '';
    var blockReason = !busy && StudioChannelView.operationBlockReason
      ? StudioChannelView.operationBlockReason(lastChannelView, mode, presetTool, layerDepth)
      : '';
    if ($('tool-note') && mode === 'edit' && TOOL_NOTES[presetTool]) {
      if (blockReason) {
        $('tool-note').innerHTML = '<span class="note-title">需切换模型</span><b>请切到「香蕉 3 / 香蕉 2」</b> · 当前 GPT 协议下局部遮罩易误切边缘或文字变形';
      } else {
        $('tool-note').innerHTML = TOOL_NOTES[presetTool];
      }
    }
    if (running) {
      runBtn.disabled = false;
      runBtn.classList.add('is-stop');
      if (runBtn.textContent !== '停止生成') runBtn.textContent = '停止生成';
    } else if (busy) {
      runBtn.disabled = true;
      runBtn.classList.remove('is-stop');
      if (runBtn.textContent !== '正在提交…') runBtn.textContent = '正在提交…';
    } else if (blockReason) {
      runBtn.disabled = true;
      runBtn.classList.remove('is-stop');
      runBtn.textContent = blockReason;
    } else if (needsSelection) {
      runBtn.disabled = true;
      runBtn.classList.remove('is-stop');
      runBtn.textContent = '请先框选区域';
    } else if (missingPrompt) {
      runBtn.disabled = true;
      runBtn.classList.remove('is-stop');
      runBtn.textContent = pr.missingBtn || '请先填写画面描述';
    } else {
      runBtn.disabled = false;
      runBtn.classList.remove('is-stop');
      var label = s.status === 'error' ? '重试' : '生成预览';
      if (runBtn.textContent !== label) runBtn.textContent = label;
    }
  }
  function render(state) {
    // 扩图比例可能由画布透明边自动推导，回填到输入框，避免界面显示的值和实际用的值不一致。
    if (state.appliedScales) {
      $('top').value = fmtScale(state.appliedScales.top);
      $('right').value = fmtScale(state.appliedScales.right);
      $('bottom').value = fmtScale(state.appliedScales.bottom);
      $('left').value = fmtScale(state.appliedScales.left);
    }
    setScalesDerived(!!state.scalesDerived);
    // 默认不写教学文案：状态栏只承载「进行中 / 出错 / 完成」，
    // 空着比反复念一遍「结果会先在这里预览」更安静，也不会和按钮说法打架。
    var busy = ['preparing', 'submitting', 'running'].indexOf(state.status) >= 0;
    if (busy && !busySince) busySince = Date.now();
    if (!busy) busySince = 0;
    busyState = state;
    $('status').textContent = statusText(state);
    $('status').className = 'status' + (state.status === 'error' ? ' error' : state.status === 'applied' ? ' ok' : '');
    // 失败后把按钮改成「重试」。上游抖动这类错误九成是再点一次就好，
    // 按钮还写着「生成预览」的话，用户会以为得先改点什么配置才能继续。
    updateRunButton(busy);
    // 单按钮切换形态：停止动作已合并至 #run（is-stop 红框态），#cancel 始终保持隐藏。
    if ($('cancel')) $('cancel').classList.add('hidden');
    renderGroupRenamePreview(state);
    renderArtboardPreview(state);
    renderLayerCopyPreview(state);
    renderPreviews(state);
    if (typeof StudioMotion !== 'undefined' && StudioMotion.syncAllThumbs) StudioMotion.syncAllThumbs(true);
  }
  function renderLayerCopyPreview(state) {
    var box = $('layer-copy-preview');
    if (!box) return;
    var items = state && state.layerCopyItems;
    if (!state || state.mode !== 'layerCopy' || !Array.isArray(items) || !items.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    var activeCount = 0;
    for (var i = 0; i < items.length; i++) if (!items[i].skipped) activeCount++;
    var headTitle = state.layerCopyDryRun
      ? ('预览 · 共 ' + items.length + ' 个容器（待写入 ' + activeCount + '）')
      : ('已处理 · 共 ' + items.length + ' 个容器（已写入 ' + activeCount + '）');
    var rows = '';
    for (var j = 0; j < items.length; j++) {
      var it = items[j];
      var cls = 'group-rename-item' + (it.skipped ? ' is-locked' : '');
      var rightText = it.note || (it.skipped ? '跳过' : '已复制');
      rows += '<div class="' + cls + '">'
        + '<span class="group-rename-old" title="' + escapeGroupHtml(it.targetName || '') + '">' + escapeGroupHtml(it.targetName || '') + '</span>'
        + '<span class="group-rename-arrow" aria-hidden="true">→</span>'
        + '<span class="group-rename-new" title="' + escapeGroupHtml(rightText) + '">' + escapeGroupHtml(rightText) + '</span>'
        + '</div>';
    }
    box.innerHTML = '<div class="group-rename-head"><span>' + escapeGroupHtml(headTitle) + '</span></div>'
      + '<div class="group-rename-list">' + rows + '</div>';
    box.classList.remove('hidden');
  }
  function renderArtboardPreview(state) {
    var box = $('artboard-preview');
    if (!box) return;
    var items = state && state.artboardItems;
    if (!state || state.mode !== 'artboard' || !Array.isArray(items) || !items.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    var changedCount = 0;
    for (var i = 0; i < items.length; i++) if (items[i].changed && !items[i].skipped) changedCount++;
    var headTitle = state.artboardDryRun
      ? ('预览 · 共 ' + items.length + ' 项（待处理 ' + changedCount + '）')
      : ('已处理 · 共 ' + items.length + ' 项（已更新 ' + changedCount + '）');
    var rows = '';
    for (var j = 0; j < items.length; j++) {
      var it = items[j];
      var cls = 'group-rename-item' + (it.skipped ? ' is-locked' : (!it.changed ? ' is-unchanged' : ''));
      var rightText = it.skipped
        ? (it.reason === 'empty' ? '空分组（跳过）' : '已锁定（跳过）')
        : (it.op === 'ungroup'
          ? '转为普通分组'
          : (it.width + '×' + it.height
            + (it.scale && it.scale < 0.999 ? (' · 缩' + Math.round(it.scale * 100) + '%') : '')
            + (it.targetRect ? (' @ (' + it.targetRect.left + ',' + it.targetRect.top + ')') : '')));
      var leftName = it.newName || it.oldName || '';
      rows += '<div class="' + cls + '">'
        + '<span class="group-rename-old" title="' + escapeGroupHtml(it.oldName || leftName) + '">' + escapeGroupHtml(leftName) + '</span>'
        + '<span class="group-rename-arrow" aria-hidden="true">→</span>'
        + '<span class="group-rename-new" title="' + escapeGroupHtml(rightText) + '">' + escapeGroupHtml(rightText) + '</span>'
        + '</div>';
    }
    box.innerHTML = '<div class="group-rename-head"><span>' + escapeGroupHtml(headTitle) + '</span></div>'
      + '<div class="group-rename-list">' + rows + '</div>';
    box.classList.remove('hidden');
  }
  function escapeGroupHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function renderGroupRenamePreview(state) {
    var box = $('group-rename-preview');
    if (!box) return;
    var items = state && state.groupRenameItems;
    if (!state || state.mode !== 'groupRename' || !Array.isArray(items) || !items.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    var isWrapPreview = items[0] && items[0].op === 'wrap';
    var isSmartPreview = items[0] && items[0].op === 'smart';
    var changedCount = 0;
    for (var i = 0; i < items.length; i++) if (items[i].changed) changedCount++;
    var headTitle = isWrapPreview
      ? (state.groupRenameDryRun
        ? ('打组预览 · 共 ' + items.length + ' 项（将建 ' + changedCount + ' 组）')
        : ('已打组 · 共 ' + items.length + ' 项（已建 ' + changedCount + ' 组）'))
      : isSmartPreview
        ? (state.groupRenameDryRun
          ? ('转换预览 · 共 ' + items.length + ' 项（将转 ' + changedCount + ' 项）')
          : ('已转换 · 共 ' + items.length + ' 项（已转 ' + changedCount + ' 项）'))
      : (state.groupRenameDryRun
        ? ('预览 · 共 ' + items.length + ' 组（待更新 ' + changedCount + '）')
        : ('已处理 · 共 ' + items.length + ' 组（已更新 ' + changedCount + '）'));
    var skipReasonMap = {
      locked: '已锁定（跳过）',
      background: '背景层（跳过）',
      artboard: '画板（跳过）',
      empty: '空分组（跳过）',
      smart: '已是智能（跳过）',
      group: '已是组（跳过）',
      ancestor: '随父组（跳过）'
    };
    var rows = '';
    for (var j = 0; j < items.length; j++) {
      var it = items[j];
      var cls = 'group-rename-item' + (it.skipped ? ' is-locked' : (!it.changed ? ' is-unchanged' : ''));
      var indent = it.depth > 0 ? '<span class="group-rename-depth">' + new Array(it.depth + 1).join('└ ') + '</span>' : '';
      var rightText = it.skipped
        ? (skipReasonMap[it.reason] || '已锁定（跳过）')
        : (it.op === 'wrap' ? ('组：' + it.newName) : (it.op === 'smart' ? ('智能：' + it.newName) : it.newName));
      rows += '<div class="' + cls + '">' + indent
        + '<span class="group-rename-old" title="' + escapeGroupHtml(it.oldName) + '">' + escapeGroupHtml(it.oldName) + '</span>'
        + '<span class="group-rename-arrow" aria-hidden="true">→</span>'
        + '<span class="group-rename-new" title="' + escapeGroupHtml(rightText) + '">' + escapeGroupHtml(rightText) + '</span>'
        + '</div>';
    }
    box.innerHTML = '<div class="group-rename-head"><span>' + escapeGroupHtml(headTitle) + '</span></div>'
      + '<div class="group-rename-list">' + rows + '</div>';
    box.classList.remove('hidden');
  }
  setInterval(function () { if (busySince && busyState) $('status').textContent = statusText(busyState); }, 1000);
  function showError(error) { busySince = 0; $('status').textContent = error.message || '操作失败。'; $('status').className = 'status error'; }
  // 「更多选项」里没有可见项时整块收起来，不留一个点开是空的 ＋。
  function hideEmptyAdvanced() {
    var adv = $('advanced');
    if (!adv) return;
    var rows = adv.querySelectorAll('.advanced-fields > label');
    var anyShown = false;
    for (var i = 0; i < rows.length; i++) if (!rows[i].classList.contains('hidden')) anyShown = true;
    adv.classList.toggle('hidden', !anyShown);
  }
  // 参数行同理：扩图走 FLUX，既没有质量档也没有档位，留一行空壳比不显示更糟。
  function hideEmptyParamRow() {
    var row = $('param-row');
    if (!row) return;
    var items = row.querySelectorAll('label');
    var anyShown = false;
    for (var i = 0; i < items.length; i++) if (!items[i].classList.contains('hidden')) anyShown = true;
    row.classList.toggle('hidden', !anyShown);
  }
  // 放大说明条的第二句必须按**当前选中的方式与强度**说真话。判定放在共享的
  // channel-view.js（upscaleNote），两端同一份；这里只负责把结果写进 DOM。
  // 没连上服务时 lastChannelView 是 null，会拿到中性句，不替任何一方承诺。
  function paintUpscaleNote() {
    var el = $('upscale-note-detail');
    if (!el) return;
    var pick = $('upscale-mode');
    var strength = $('upscale-strength');
    el.textContent = StudioChannelView.upscaleNote(
      lastChannelView,
      pick ? pick.value : 'direct',
      strength ? strength.value : 'standard'
    );
  }
  // 放大两条路（v1.24.3）。「方式」决定三件事：强度块出不出现、描述框出不出来、说明条说哪句；
  // `caps.upscale` 决定「超分」这一项能不能选。三者必须一起判，否则会出现
  // 「选着重绘、描述框却藏着」和「模型不能超分、下拉还让他选」这两种自相矛盾。
  function paintUpscaleRows(mode) {
    var onUpscale = mode === 'upscale';
    var pick = $('upscale-mode');
    var caps = lastChannelView && lastChannelView.gemini && lastChannelView.gemini.caps;
    var canDirect = !!(caps && caps.upscale);
    if ($('upscale-mode-row')) $('upscale-mode-row').classList.toggle('hidden', !onUpscale);
    if (pick) {
      // 没有超分能力就把这一项标灰并写明原因，同时把当前值挪到重绘。
      // 让用户选上去再静默降级，等于拿「文字不变」的预期去等一张会被重画的图。
      // 只有**明确知道**没有超分能力时才置灰并改选。渠道还没加载时 caps 是 undefined，
      // 那时把用户的选择强制改成重绘是错的——探针当场抓到过：面板刚打开就显示「重绘」，
      // 等渠道回来才该纠正。未知 ≠ 不支持。
      var direct = pick.querySelector('option[value="direct"]');
      if (direct) {
        direct.disabled = !!caps && !caps.upscale;
        direct.textContent = caps && !caps.upscale ? '超分·模型不支持' : '超分·保真';
      }
      if (caps && !caps.upscale && pick.value === 'direct') pick.value = 'redraw';
    }
    var redraw = onUpscale && !!pick && pick.value === 'redraw';
    if ($('upscale-strength-row')) $('upscale-strength-row').classList.toggle('hidden', !redraw);
    // 描述框只在重绘时放出来：超分收到非空 text part 直接 400；组序号模式也不需要描述框。
    // 重绘那句是**追加句**（补在强度模板后面），留空合法——主体由模板决定。
    var hidePrompt = (onUpscale && !redraw) || mode === 'groupRename' || mode === 'artboard' || mode === 'layerCopy';
    if ($('prompt-head')) $('prompt-head').classList.toggle('hidden', hidePrompt);
    if ($('prompt')) $('prompt').classList.toggle('hidden', hidePrompt);
    paintUpscaleNote();
    if (typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) {
      StudioMotion.syncSelect($('upscale-mode'));
      StudioMotion.syncSelect($('upscale-strength'));
    }
    return redraw;
  }
  // 参数行自动并排打包：当质量档隐藏导致第一排只剩 1 项、且第二排（背景处理/选区保护）
  // 也只有 1 项时，自动将第二排唯一项上提到第一排并排显示并收起第二排，避免 280px 面板平白多出一排。
  var ROW2_IDS = ['retouch-white-bg-row', 'relight-strength-row', 'translate-layout-row', 'variation-text-row', 'retouch-protect-label', 'group-format-row', 'group-digits-row'];
  var VARIATION_KEEP_LABELS = { layout: '构图', subject: '商品', portrait: '人像', style: '色调' };
  function readVariationKeeps() {
    var box = $('variation-keep');
    if (!box) return ['layout', 'subject'];
    var out = [];
    var btns = box.querySelectorAll('.seg[data-keep]');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].classList.contains('active')) out.push(btns[i].getAttribute('data-keep'));
    }
    return out;
  }
  function paintVariationKeepHint() {
    var hint = $('variation-keep-hint');
    if (!hint) return;
    var keeps = readVariationKeeps();
    hint.textContent = keeps.length
      ? '已锁：' + keeps.map(function (k) { return VARIATION_KEEP_LABELS[k] || k; }).join('·')
      : '全不选·自由重绘';
  }
  function applyVariationKeeps(val) {
    var box = $('variation-keep');
    if (!box) return;
    var set = {};
    if (Array.isArray(val)) {
      for (var i = 0; i < val.length; i++) set[val[i]] = true;
    } else if (typeof val === 'string' && val) {
      if (val === 'portrait') { set.layout = true; set.subject = true; set.portrait = true; }
      else if (val === 'swap_model') { set.layout = true; set.subject = true; }
      else if (val !== 'free') {
        val.split(',').forEach(function (k) { if (k.trim()) set[k.trim()] = true; });
      }
    } else {
      set.layout = true;
      set.subject = true;
    }
    var btns = box.querySelectorAll('.seg[data-keep]');
    for (var j = 0; j < btns.length; j++) {
      var on = !!set[btns[j].getAttribute('data-keep')];
      btns[j].classList.toggle('active', on);
      btns[j].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    paintVariationKeepHint();
  }
  if ($('variation-keep')) {
    $('variation-keep').addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('.seg[data-keep]') : null;
      if (!btn || !$('variation-keep').contains(btn)) return;
      var next = !btn.classList.contains('active');
      btn.classList.toggle('active', next);
      btn.setAttribute('aria-pressed', next ? 'true' : 'false');
      paintVariationKeepHint();
    });
  }
  function syncParamRowPacking() {
    var r1 = $('param-row');
    var r2 = $('retouch-protect-row');
    var r3 = $('variation-extra-row');
    if (!r1 || !r2) return;
    for (var ri = 0; ri < ROW2_IDS.length; ri++) {
      var node = $(ROW2_IDS[ri]);
      if (node && (node.parentNode !== r2 || r2.children[ri] !== node)) r2.appendChild(node);
    }
    var v1 = 0;
    for (var i = 0; i < r1.children.length; i++) {
      var ch = r1.children[i];
      if (ch.tagName === 'LABEL' && !ch.classList.contains('hidden')) v1++;
    }
    var v2List = [];
    for (var rj = 0; rj < ROW2_IDS.length; rj++) {
      var item = $(ROW2_IDS[rj]);
      if (item && !item.classList.contains('hidden')) v2List.push(item);
    }
    if (v1 === 1 && v2List.length >= 1) {
      r1.appendChild(v2List.shift());
    }
    if (r3) {
      while (v2List.length > 2) {
        r3.appendChild(v2List.pop());
      }
      var v3Count = 0;
      for (var rk = 0; rk < r3.children.length; rk++) {
        var ch3 = r3.children[rk];
        if (ch3.tagName === 'LABEL' && !ch3.classList.contains('hidden')) v3Count++;
      }
      r3.classList.toggle('hidden', v3Count === 0);
    }
    r2.classList.toggle('hidden', v2List.length === 0);
  }
  // 质量档仅对「原生 v1beta + 香蕉 3（caps.thinking=true）」真实生效：
  // 切到香蕉 2 / Pro 或 OpenAI 通用渠道（含 GPT）时自动隐藏，不留假旋钮；重打光自身不消费质量档。
  function paintQualityRow(mode) {
    var modeUsesQuality = (mode === 'edit' && presetTool !== 'relight') || mode === 'blend' || mode === 'cutout' || mode === 'decompose' || mode === 'extractText';
    var supported = StudioChannelView.supportsQuality(lastChannelView);
    if ($('quality-row')) $('quality-row').classList.toggle('hidden', !modeUsesQuality || !supported);
    syncParamRowPacking();
    hideEmptyParamRow();
  }
  function modeChanged(mode, opts) {
    if (opts) {
      presetTool = mode === 'edit' ? (opts.presetTool || '') : '';
      if (mode === 'edit' && !presetTool) {
        editSubmode = opts.portrait ? 'portrait' : (opts.retouch ? 'retouch' : 'edit');
      }
    }
    controller.setMode(mode);
    // 换了模式，上次推导出来的倍率就不作数了：不清掉的话，切到别的模式再切回
    // 「扩图」，框里还留着上一张画布的读数，看着像刚算出来的。
    setScalesDerived(false);
    var buttons = document.querySelectorAll('.mode:not(.mode-more)');
    var activeToolId = mode === 'edit' ? (presetTool || editSubmode) : mode;
    for (var i = 0; i < buttons.length; i++) {
      var tid = buttons[i].getAttribute('data-tool-id') || buttons[i].getAttribute('data-mode');
      buttons[i].classList.toggle('active', tid === activeToolId);
    }
    if (typeof applyModeOverflow === 'function') applyModeOverflow();
    var retouch = mode === 'edit' && !presetTool && editSubmode === 'retouch';
    var portrait = mode === 'edit' && !presetTool && editSubmode === 'portrait';
    var isRetouchAny = retouch || portrait;
    var supportsProtect = isRetouchAny || (mode === 'edit' && ['scene', 'grade', 'relight', 'translate', 'variation'].indexOf(presetTool) >= 0);
    var hasSel = !!(lastCtx && lastCtx.selectionBounds);
    $('expand-directions').classList.toggle('hidden', mode !== 'expand');
    $('whole-row').classList.toggle('hidden', mode !== 'edit' || isRetouchAny || !!presetTool);
    if ($('retouch-strength-row')) $('retouch-strength-row').classList.toggle('hidden', !retouch);
    if ($('portrait-strength-row')) $('portrait-strength-row').classList.toggle('hidden', !portrait);
    if ($('remove-scope-row')) $('remove-scope-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'remove'));
    if ($('scene-blend-row')) $('scene-blend-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'scene'));
    if ($('grade-style-row')) $('grade-style-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'grade'));
    if ($('relight-dir-row')) $('relight-dir-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'relight'));
    if ($('relight-strength-row')) $('relight-strength-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'relight'));
    if ($('restore-task-row')) $('restore-task-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'restore'));
    if ($('text-style-row')) $('text-style-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'text'));
    if ($('translate-lang-row')) $('translate-lang-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'translate'));
    if ($('translate-layout-row')) $('translate-layout-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'translate'));
    if ($('variation-strength-row')) $('variation-strength-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'variation'));
    if ($('variation-keep-row')) $('variation-keep-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'variation'));
    if (mode === 'edit' && presetTool === 'variation') paintVariationKeepHint();
    if ($('variation-text-row')) $('variation-text-row').classList.toggle('hidden', !(mode === 'edit' && presetTool === 'variation'));
    if ($('retouch-white-bg-row')) $('retouch-white-bg-row').classList.toggle('hidden', !retouch);
    if ($('retouch-protect-label')) $('retouch-protect-label').classList.toggle('hidden', !(supportsProtect && hasSel));
    if ($('retouch-protect-text')) $('retouch-protect-text').textContent = portrait ? '锁五官/细节' : (presetTool === 'scene' ? '锁主体/Logo' : presetTool === 'translate' ? '锁 Logo' : presetTool === 'variation' ? '锁选区内容' : '锁 Logo/文字');
    if ($('tool-note')) {
      var tn = mode === 'edit' && TOOL_NOTES[presetTool] ? TOOL_NOTES[presetTool] : '';
      $('tool-note').classList.toggle('hidden', !tn);
      if (tn) $('tool-note').innerHTML = tn;
    }
    if (typeof syncInputStrip === 'function') syncInputStrip(mode);
    // 质量档按「模式 + 模型能力」联合判定（仅支持 thinking 的模型显示）。
    paintQualityRow(mode);
    $('upscale-row').classList.toggle('hidden', mode !== 'upscale');
    $('upscale-note').classList.toggle('hidden', mode !== 'upscale');
    paintUpscaleRows(mode);
    // 层数只有分层有：抠图永远出一张，编辑/溶图/扩图/放大都不问张数。
    // 抠图模式下三个参数项全藏起来，参数行由 hideEmptyParamRow() 整块收起。
    // 三处都判一下节点存在：安装目录是源码副本，main.js 更新了而 index.html 还是旧的
    // （漏了手工复制）时，一个 null.classList 会让整个 modeChanged 中断，全模式切换失灵。
    if ($('layers-row')) $('layers-row').classList.toggle('hidden', mode !== 'decompose');
    if ($('extract-depth-row')) $('extract-depth-row').classList.toggle('hidden', mode !== 'extractText');
    // 两条说明条各自只在对应模式出现：它们说的是「结果落在哪、原图层怎么办」，
    // 而这正是抠图与分层最容易让人担心的地方（会不会把原图盖掉）。
    if ($('cutout-note')) $('cutout-note').classList.toggle('hidden', mode !== 'cutout');
    if ($('decompose-note')) $('decompose-note').classList.toggle('hidden', mode !== 'decompose');
    if ($('extract-text-note')) $('extract-text-note').classList.toggle('hidden', mode !== 'extractText');
    if ($('group-rename-note')) $('group-rename-note').classList.toggle('hidden', mode !== 'groupRename');
    if ($('group-action-seg')) $('group-action-seg').classList.toggle('hidden', mode !== 'groupRename');
    if ($('artboard-note')) $('artboard-note').classList.toggle('hidden', mode !== 'artboard');
    if ($('artboard-action-seg')) $('artboard-action-seg').classList.toggle('hidden', mode !== 'artboard');
    if ($('layer-copy-note')) $('layer-copy-note').classList.toggle('hidden', mode !== 'layerCopy');
    if ($('lc-source-strip')) $('lc-source-strip').classList.toggle('hidden', mode !== 'layerCopy');
    if ($('input-strip')) $('input-strip').classList.toggle('hidden', mode === 'groupRename' || mode === 'artboard' || mode === 'layerCopy');
    if ($('group-scope-row')) $('group-scope-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction === 'wrap' || groupAction === 'smart');
    if ($('group-dir-row')) $('group-dir-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'prefix');
    if ($('group-rename-kind-row')) $('group-rename-kind-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'rename');
    if ($('group-rename-row')) $('group-rename-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'rename');
    if ($('group-wrap-scope-row')) $('group-wrap-scope-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'wrap');
    if ($('group-wrap-group-row')) $('group-wrap-group-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'wrap');
    if ($('group-wrap-row')) $('group-wrap-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'wrap');
    if ($('group-smart-scope-row')) $('group-smart-scope-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'smart');
    if ($('group-smart-existing-row')) $('group-smart-existing-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'smart');
    if ($('group-smart-row')) $('group-smart-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'smart');
    if ($('group-format-row')) $('group-format-row').classList.toggle('hidden', mode !== 'groupRename');
    if ($('group-digits-row')) $('group-digits-row').classList.toggle('hidden', mode !== 'groupRename');
    if ($('group-extra-row')) $('group-extra-row').classList.toggle('hidden', mode !== 'groupRename');
    if ($('group-clean-row')) $('group-clean-row').classList.toggle('hidden', mode !== 'groupRename' || groupAction !== 'clean');
    if ($('group-preview-btn')) $('group-preview-btn').classList.toggle('hidden', mode !== 'groupRename');
    if ($('artboard-preview-btn')) $('artboard-preview-btn').classList.toggle('hidden', mode !== 'artboard');
    if ($('layer-copy-preview-btn')) $('layer-copy-preview-btn').classList.toggle('hidden', mode !== 'layerCopy');
    if (mode === 'groupRename' && typeof syncGroupRenameControls === 'function') syncGroupRenameControls();
    if (typeof syncArtboardControls === 'function') syncArtboardControls();
    if (typeof syncLayerCopyControls === 'function') syncLayerCopyControls();
    // 提示词模板行（溶图 / 选区编辑共用）：标签按模式换，内容按模式换。
    // 它是这两个模式唯一的「可选参数」，所以常显在描述框下方、不进「更多选项」——
    // 折叠起来等于每次都要多点一下才能换个风格。
    var kind = presetKind(mode);
    $('blend-preset-row').classList.toggle('hidden', !kind);
    if (kind) {
      if ($('preset-label')) $('preset-label').textContent = kind === 'blend' ? '光影模板' : (portrait ? '人像模板' : retouch ? '精修模板' : '编辑模板');
      fillPresets(kind);
      // 切到溶图时，如果上次选过自己存的模板，把它的文本填回描述框（只在框是空的时候）。
      // 内置已经没有了，presetText() 常常是空串——空串就不动，别把「没内容」写进去。
      if (kind === 'blend' && !$('prompt').value.trim() && presetText()) $('prompt').value = presetText();
    }
    // 参数行与折叠区都只在有可见项时才出现，空壳比缺一块更容易让人以为面板坏了。
    syncParamRowPacking();
    hideEmptyParamRow();
    hideEmptyAdvanced();
    // 整张重绘与动态必填分支标为「必填」；其余内置保真底线允许留空。
    var pr = promptRuleFor(mode, !!(refState && refPolicyFor(mode)));
    if ($('prompt-label')) $('prompt-label').textContent = (mode === 'edit' && presetTool === 'text') ? '目标文字' : '画面描述';
    $('prompt-hint').textContent = pr.hint;
    // 扩图这一栏的措辞很要紧：写「右边加一盏台灯」它就会真的画一盏新的，右边立刻多出东西。
    // 提示里那句「只写材质和光线、别列物体」放在描述框下面的说明里（跟着输入框一起可见），
    // 占位符只留一个短例子——长句会整个被截断，还占满输入区。
    $('prompt').placeholder = pr.placeholder || (mode === 'expand'
      ? '留空按边缘自然延展；可写材质与光线（如：深色木地板延续，勿列新物体）'
      : mode === 'blend'
        // 溶图后端已自动附带主体保真底线：留空自动对齐环境光，手写可加强指定光位与阴影。
        ? '留空自动匹配环境光与接触阴影；可补充光位与冷暖（如：左侧柔光、底部加接触影）'
        : mode === 'cutout'
          // 抠图有内置提示词（contract 的 DEFAULT_CUTOUT_PROMPT），留空就是标准抠图；
          // 只有想缩小保留范围时才需要写，所以例子是「只保留…」而不是「抠出…」。
          ? '留空自动抠出主体；要缩小范围可补充（如：仅保留前景人物，不要桌面）'
          : mode === 'decompose'
            // 分层同理：留空按画面自动分层，写一句只是补「谁在前谁在后」。
            ? '留空自动按层数拆分；可补充前后景关系（如：前景是人物，背景是城市夜景）'
            : mode === 'extractText'
              ? '留空自动识别全部文字并无痕修复背景；可补充说明（如：仅提取主标题，或说明文字底下的背景材质）'
              : mode === 'upscale'
              // 重绘放大的描述是**追加句**：留空就按强度模板跑，写了只是补「这张图要注意什么」。
              // 不写成像正文的句子——灰字被当成已填过一次（溶图那次事故）。
              ? '留空按强度模板重绘放大；可补充注意点（如：清掉压缩块、让布料纹理更清晰）'
              : presetTool === 'remove'
                ? '留空自动消除选区杂物并补全背景；可补充背景材质（如：延续木纹桌面）'
                : presetTool === 'grade'
                  ? '留空按所选风格自动调色；可补充微调要求（如：高光略暖、暗部干净通透）'
                  : presetTool === 'relight'
                    ? '留空按所选光位自动重打光；可补充氛围细节（如：右侧加微弱冷色轮廓光）'
                    : presetTool === 'restore'
                      ? '留空按所选重点自动修复；可补充细节要求（如：保留老照片自然颗粒感）'
                      : presetTool === 'translate'
                        ? '留空直接译成目标语言；可补充行业术语、口吻或需保留的品牌名'
                        : presetTool === 'variation'
                          ? '留空按洗图强度与固定维度自动洗图；可补充要求（如：桌面换成浅色水磨石、加清晨窗影、整体偏暖调）'
                          : portrait
                          ? '留空按当前强度自动精修；可补充局部要求（如：淡化眼袋油光、保留自然肤质）'
                          : retouch
                            ? '留空按当前强度自动精修；可补充局部要求（如：提亮玻璃高光、保留磨砂质感）'
                            : '留空自然补全周围背景；填写则按描述局部替换（如：换成白色陶瓷花瓶）');
    // 切换模式后按选区状态重新评估按钮——用户很可能在没有选区时切到「选区编辑」。
    updateRunButton();
    if (busyState && busyState.status === 'idle') $('status').textContent = statusText(busyState);
    // 渠道按操作分配：切到扩图，顶部要显示 FLUX 的状态，不能还留着 Gemini。
    // 同步自定义暗房下拉与滑块位置
    if (typeof StudioMotion !== 'undefined') {
      StudioMotion.syncSelect($('upscale-mode'));
      StudioMotion.syncSelect($('blend-preset'));
      StudioMotion.syncSelect($('group-scope'));
      StudioMotion.syncSelect($('group-dir'));
      StudioMotion.syncSelect($('group-format'));
      StudioMotion.syncSelect($('group-digits'));
      StudioMotion.syncSelect($('group-wrap-scope'));
      StudioMotion.syncSelect($('group-wrap-group'));
      StudioMotion.syncSelect($('group-smart-scope'));
      StudioMotion.syncSelect($('group-smart-existing'));
      StudioMotion.syncSelect($('ab-scope'));
      StudioMotion.syncSelect($('ab-naming'));
      StudioMotion.syncSelect($('ab-sort'));
      StudioMotion.syncSelect($('ab-clean-op'));
      StudioMotion.syncSelect($('ab-clean-scope'));
      StudioMotion.syncSelect($('ab-size-mode'));
      StudioMotion.syncSelect($('ab-overflow'));
      StudioMotion.syncSelect($('ab-layout'));
      StudioMotion.syncSelect($('ab-cols'));
      StudioMotion.syncSelect($('ab-bg'));
      StudioMotion.syncSelect($('ab-align'));
      StudioMotion.syncSelect($('ab-origin-mode'));
    }
    paintProvider();
    if (typeof StudioMotion !== 'undefined' && StudioMotion.syncAllThumbs) StudioMotion.syncAllThumbs(true);
  }
  function values() {
    var mode = controller.state().mode;
    if (mode === 'layerCopy') {
      var lcMatchMode = $('lc-match') ? $('lc-match').value : 'name';
      var lcRefIdx = $('lc-ref-layer') ? $('lc-ref-layer').value : '';
      var lcRef = (lcMatchMode === 'name' && lcRefIdx !== '' && lcRefCandidates[Number(lcRefIdx)]) ? lcRefCandidates[Number(lcRefIdx)] : null;
      return {
        mode: 'layerCopy',
        sourceIds: lcPickedSources.map(function (s) { return s.id; }),
        scope: $('lc-scope') ? $('lc-scope').value : 'auto',
        place: $('lc-place') ? $('lc-place').value : 'above',
        refLayer: lcRef,
        matchMode: lcMatchMode,
        nameRule: $('lc-name-rule') ? $('lc-name-rule').value : 'base',
        missingPolicy: $('lc-missing') ? $('lc-missing').value : 'skip',
        refKeyword: lcMatchMode === 'contains' && $('lc-ref-keyword') ? $('lc-ref-keyword').value : '',
        refKind: $('lc-ref-kind') ? $('lc-ref-kind').value : 'any',
        refIndex: (lcMatchMode === 'index' || lcMatchMode === 'reverse_index') && $('lc-ref-index') ? Number($('lc-ref-index').value) : undefined,
        refDepth: $('lc-ref-depth') ? $('lc-ref-depth').value : 'direct',
        coordMode: $('lc-coord-mode') ? $('lc-coord-mode').value : 'artboard_rel',
        independentSO: !!($('lc-so-mode') && $('lc-so-mode').value === 'independent'),
        stripCopy: !($('lc-strip-copy') && !$('lc-strip-copy').checked),
        skipSourceHome: !($('lc-skip-home') && !$('lc-skip-home').checked)
      };
    }
    if (mode === 'artboard') {
      var abAct = ['convert', 'arrange', 'cleanup'].indexOf(artboardAction) >= 0 ? artboardAction : 'convert';
      return {
        mode: 'artboard',
        artboardAction: abAct,
        artboardScope: abAct === 'cleanup' ? ($('ab-clean-scope') ? $('ab-clean-scope').value : 'selected') : ($('ab-scope') ? $('ab-scope').value : 'selected'),
        artboardNaming: $('ab-naming') ? $('ab-naming').value : 'keep',
        artboardSort: $('ab-sort') ? $('ab-sort').value : 'top_down',
        artboardSizeMode: $('ab-size-mode') ? $('ab-size-mode').value : 'base_layer',
        artboardOverflow: $('ab-overflow') ? $('ab-overflow').value : 'crop_center',
        artboardLayout: $('ab-layout') ? $('ab-layout').value : 'grid',
        artboardCols: $('ab-cols') ? Number($('ab-cols').value) : 3,
        artboardGapX: $('ab-gap-x') ? Number($('ab-gap-x').value) : 100,
        artboardGapY: $('ab-gap-y') ? Number($('ab-gap-y').value) : 100,
        artboardAlign: $('ab-align') ? $('ab-align').value : 'top',
        artboardOriginMode: $('ab-origin-mode') ? $('ab-origin-mode').value : 'first',
        artboardOriginX: $('ab-ox') ? Number($('ab-ox').value) : 100,
        artboardOriginY: $('ab-oy') ? Number($('ab-oy').value) : 100,
        artboardBg: $('ab-bg') ? $('ab-bg').value : 'white',
        artboardCleanOp: $('ab-clean-op') ? $('ab-clean-op').value : 'fit'
      };
    }
    if (mode === 'groupRename') {
      var gAct = ['prefix', 'rename', 'clean', 'wrap', 'smart'].indexOf(groupAction) >= 0 ? groupAction : 'prefix';
      var gDirEl = gAct === 'rename' ? $('group-rename-dir') : $('group-dir');
      return {
        mode: 'groupRename',
        groupAction: gAct,
        groupRenameKind: $('group-rename-kind') ? $('group-rename-kind').value : 'custom',
        groupNewName: $('group-new-name') ? $('group-new-name').value : '',
        groupSeqPos: $('group-seq-pos') ? $('group-seq-pos').value : 'after',
        groupFind: $('group-find') ? $('group-find').value : '',
        groupReplace: $('group-replace') ? $('group-replace').value : '',
        groupScope: $('group-scope') ? $('group-scope').value : 'top',
        groupDir: gDirEl ? gDirEl.value : 'top_down',
        groupFormat: gAct === 'clean' ? 'none' : ($('group-format') ? $('group-format').value : 'underscore'),
        groupDigits: $('group-digits') ? $('group-digits').value : 'auto',
        groupStart: $('group-start') ? Number($('group-start').value) : 1,
        groupStrip: !($('group-strip') && !$('group-strip').checked),
        groupStripCopy: groupAction === 'clean' && !($('group-strip-copy') && !$('group-strip-copy').checked),
        groupWrapScope: $('group-wrap-scope') ? $('group-wrap-scope').value : 'selected',
        groupWrapGroup: $('group-wrap-group') ? $('group-wrap-group').value : 'skip',
        groupWrapStripCopy: !!($('group-wrap-strip-copy') && $('group-wrap-strip-copy').checked),
        groupWrapCollapse: !($('group-wrap-collapse') && !$('group-wrap-collapse').checked),
        groupSmartScope: $('group-smart-scope') ? $('group-smart-scope').value : 'selected',
        groupSmartExisting: $('group-smart-existing') ? $('group-smart-existing').value : 'skip',
        groupSmartStripCopy: !!($('group-smart-strip-copy') && $('group-smart-strip-copy').checked)
      };
    }
    var prompt = $('prompt').value;
    // 选中了自己存的模板、又把描述框清空时，按那条模板回填——选了模板就是要用它。
    // 「不使用模板」不兜底：那是明确的手写意图，替他把文字塞回去等于改了他的输入。
    // （2026-11-19 起溶图没有内置模板，所以默认状态下这里不产生任何文本。）
    if (mode === 'blend' && !presetPick.manual && !prompt.trim()) prompt = presetText();
    var retouch = mode === 'edit' && !presetTool && editSubmode === 'retouch';
    var portrait = mode === 'edit' && !presetTool && editSubmode === 'portrait';
    var isRetouchAny = retouch || portrait;
    var supportsProtect = isRetouchAny || (mode === 'edit' && ['scene', 'grade', 'relight', 'translate', 'variation'].indexOf(presetTool) >= 0);
    var refPol = typeof refPolicyFor === 'function' ? refPolicyFor(mode) : null;
    return {
      mode: mode, prompt: prompt, whole: !isRetouchAny && !presetTool && $('whole').checked,
      captureSource: captureSource,
      referenceImage: refState && refPol ? refState.image : undefined,
      referenceRole: refState && refPol ? refPol.role : undefined,
      retouch: retouch,
      portrait: portrait,
      presetTool: mode === 'edit' && presetTool ? presetTool : undefined,
      removeScope: presetTool === 'remove' && $('remove-scope') ? $('remove-scope').value : undefined,
      sceneBlend: presetTool === 'scene' && $('scene-blend') ? $('scene-blend').value : undefined,
      gradeStyle: presetTool === 'grade' && $('grade-style') ? $('grade-style').value : undefined,
      relightDir: presetTool === 'relight' && $('relight-dir') ? $('relight-dir').value : undefined,
      relightStrength: presetTool === 'relight' && $('relight-strength') ? $('relight-strength').value : undefined,
      restoreTask: presetTool === 'restore' && $('restore-task') ? $('restore-task').value : undefined,
      textStyle: presetTool === 'text' && $('text-style') ? $('text-style').value : undefined,
      translateLang: presetTool === 'translate' && $('translate-lang') ? $('translate-lang').value : undefined,
      translateLayout: presetTool === 'translate' && $('translate-layout') ? $('translate-layout').value : undefined,
      variationStrength: presetTool === 'variation' && $('variation-strength') ? $('variation-strength').value : undefined,
      variationKeep: presetTool === 'variation' && $('variation-keep') ? readVariationKeeps() : undefined,
      variationText: presetTool === 'variation' && $('variation-text') ? $('variation-text').value : undefined,
      hasSelection: !!(lastCtx && lastCtx.selectionBounds),
      retouchStrength: retouch && $('retouch-strength') ? $('retouch-strength').value : undefined,
      portraitStrength: portrait && $('portrait-strength') ? $('portrait-strength').value : undefined,
      whiteBg: !!(retouch && $('retouch-white-bg') && $('retouch-white-bg').checked),
      protectSelection: !!(supportsProtect && lastCtx && lastCtx.selectionBounds && $('retouch-protect') && $('retouch-protect').checked),
      // 质量档是 thinkingLevel 的真实映射（快速/标准/精细）；当前模型不支持时传 null，不发送无效参数。
      quality: StudioChannelView.supportsQuality(lastChannelView) ? $('quality').value : null,
      tier: $('upscale-tier') ? $('upscale-tier').value : undefined,
      // 放大方式与强度：只在放大模式带出去。强度只对重绘有意义，超分那条路服务端会拒收。
      upscaleMode: $('upscale-mode') ? $('upscale-mode').value : undefined,
      upscaleStrength: $('upscale-mode') && $('upscale-mode').value === 'redraw' && $('upscale-strength')
        ? $('upscale-strength').value
        : undefined,
      // 层数只在分层模式带出去；其他模式面板不出声，controller 那边也按 4 兜底。
      layers: $('layers') ? Number($('layers').value) : undefined,
      layerDepth: mode === 'extractText' && $('extract-depth') ? $('extract-depth').value : undefined,
      scales: { top: Number($('top').value), right: Number($('right').value), bottom: Number($('bottom').value), left: Number($('left').value) }
    };
  }
  // 提示词模板：内置在 hosts/shared/blend-presets.js（两份副本，字节一致），
  // 用户自定义的存本机 localStorage。取不到模块就返回 null，界面照常可用——
  // 宁可没有模板，也不能因为缺一个可选文件白屏。
  function blendPresets() {
    return typeof StudioBlendPresets !== 'undefined' ? StudioBlendPresets : null;
  }
  // 哪些模式带模板行。扩图不加：它的提示词只说材质与光线，很难复用，存成模板反而误导。
  function presetKind(mode) {
    if (mode === 'blend') return 'blend';
    if (mode === 'edit') {
      // 专用工具（除换景自成一类外）统一走通用「编辑模板」，避免先前停在产品/人像精修时切过来残留旧模板分类。
      if (presetTool) return presetTool === 'scene' ? 'scene' : 'edit';
      if (editSubmode === 'retouch') return 'retouch';
      if (editSubmode === 'portrait') return 'portrait';
      return 'edit';
    }
    return '';
  }
  // 每个模式各自记住上次选的那条（本次会话内），切走再切回来不会被悄悄换成默认。
  // 用 undefined 区分「没选过」和「选了不使用模板」（后者是空串）。
  var presetPicks = { blend: undefined, edit: undefined, retouch: undefined, portrait: undefined, scene: undefined };
  // 当前实际生效的选择。manual 为真 = 用户要自己写，values() 不再兜底。
  var presetPick = { kind: '', id: '', manual: true };
  // 上一次真正选中的模板 id：change 事件里 select.value 已经是操作项，
  // 「删除当前模板」要知道删的是哪一条。
  var presetLastId = '';

  function presetText() {
    var table = blendPresets();
    if (!table || !presetPick.kind) return '';
    return table.promptFor(presetPick.kind, presetPick.id);
  }
  function presetStatus(text) {
    $('status').textContent = text;
    $('status').className = 'status';
  }

  // 重建下拉。不用 optgroup 分组：UXP 的 DOM 支持是子集，分组标签不保证渲染；
  // 自定义项直接显示名字（v1.21 去掉了「（我的）」后缀）。
  function fillPresets(kind, keepId) {
    var table = blendPresets();
    var select = $('blend-preset');
    if (!table || !select) return;
    var want = keepId !== undefined
      ? keepId
      : presetPicks[kind] === undefined ? table.defaultId(kind) : presetPicks[kind];

    select.innerHTML = '';
    var i;
    var manual = document.createElement('option');
    manual.value = '';
    manual.textContent = '（不使用模板，自己写）';
    select.appendChild(manual);

    var builtinList = table.builtinFor(kind);
    for (i = 0; i < builtinList.length; i++) {
      var option = document.createElement('option');
      option.value = builtinList[i].id;
      option.textContent = builtinList[i].label;
      select.appendChild(option);
    }
    var customList = table.customFor(kind);
    for (i = 0; i < customList.length; i++) {
      var mine = document.createElement('option');
      mine.value = customList[i].id;
      // 名字原样显示，不再加「（我的）」后缀：280px 面板里后缀占了 4 个字位，
      // 存的名字本来就是用户自己取的，加个标记只是噪音。
      mine.textContent = customList[i].name;
      select.appendChild(mine);
    }
    var save = document.createElement('option');
    save.value = '__save__';
    save.textContent = '＋ 存为当前模板';
    select.appendChild(save);
    var del = document.createElement('option');
    del.value = '__delete__';
    del.textContent = '－ 删除当前模板';
    select.appendChild(del);

    // 原来那条可能已经被删掉，落回「不使用模板」，别留一个选不中的空值。
    var exists = false;
    for (i = 0; i < select.options.length; i++) if (select.options[i].value === want) exists = true;
    select.value = exists ? want : '';

    presetPicks[kind] = select.value;
    presetPick.kind = kind;
    presetPick.id = select.value;
    presetPick.manual = !select.value;
    presetLastId = select.value;
  }

  function onPresetChange() {
    var table = blendPresets();
    var select = $('blend-preset');
    if (!table || !select) return;
    var kind = presetPick.kind || presetKind(controller.state().mode);
    if (!kind) { select.value = presetLastId; return; }
    var value = select.value;

    if (value === '__save__') {
      var text = $('prompt').value.trim();
      if (!text) {
        select.value = presetLastId;
        presetStatus('先在描述框写一句，再「存为当前模板」。');
        return;
      }
      var item = table.save(kind, text);
      if (!item) {
        select.value = presetLastId;
        presetStatus('模板没能保存：本机存储不可用。');
        return;
      }
      fillPresets(kind, item.id);
      presetStatus('已存为模板「' + item.name + '」。');
      return;
    }
    if (value === '__delete__') {
      if (!table.isCustom(kind, presetLastId)) {
        select.value = presetLastId;
        presetStatus(presetLastId ? '内置模板不能删除。' : '先选中一条自定义模板再删除。');
        return;
      }
      table.remove(kind, presetLastId);
      // 删掉之后描述框里的字留着：用户可能正想改它，清空等于连带删了输入。
      fillPresets(kind, '');
      presetStatus('模板已删除，描述框里的文字保留。');
      return;
    }

    presetLastId = value;
    presetPick.id = value;
    presetPick.manual = !value;
    // 选模板 = 覆盖描述框（模板是「可编辑的起点」，想留原字就先复制再切）；
    // 选「不使用模板」= 清空，把输入权还给用户。
    $('prompt').value = value ? table.promptFor(kind, value) : '';
  }

  function initPresets() {
    var select = $('blend-preset');
    if (!select) return;
    select.addEventListener('change', onPresetChange);
    // 模块没加载上时给一条明确的占位，别留空框：空框会让人以为「模板没做」，
    // 2026-11-19 就因为这个空框排查了一圈。
    if (!blendPresets()) {
      var option = document.createElement('option');
      option.value = '';
      option.textContent = '模板模块未加载';
      select.appendChild(option);
    }
  }
  // 文档信息是副标：只留「多大、有没有选区」这两个直接影响下一步操作的量。
  // RGB 位深和脚本版本号只在排查时有用，收进 tooltip——它们每帧都在那儿、却从不改变操作。
  function refreshDocument() {
    host.inspect().then(function (ctx) {
      lastCtx = ctx;
      var hasSel = !!ctx.selectionBounds;
      var docEl = $('document');
      docEl.textContent = ctx.width + '×' + ctx.height;
      docEl.classList.toggle('has-selection', hasSel);
      docEl.title = ctx.width + ' × ' + ctx.height + (hasSel ? ' · 有选区' : ' · 无选区') + ' · RGB 8 位' + (ctx.build ? ' · 脚本 ' + ctx.build : '');
      updateRunButton();
      // 同步自定义暗房下拉与滑块位置
    if (typeof StudioMotion !== 'undefined') {
      StudioMotion.syncSelect($('upscale-mode'));
      StudioMotion.syncSelect($('blend-preset'));
    }
    paintProvider();
    }, function (error) {
      $('document').classList.remove('has-selection');
      $('document').textContent = error.message;
    });
  }
  // 面板加载后用户仍在 Photoshop 里改画布、拉选区，信息栏必须跟上，否则会一直显示旧状态。
  function liveRefresh() {
    refreshDocument();
  }
  function quickRoute() {
    host.inspect().then(function (ctx) {
      if (!ctx.selectionBounds) { $('status').textContent = '请先框选画面或新增的透明边缘。'; return; }
      var large = ctx.width > 4096 || ctx.height > 4096;
      host.capture(large ? 'editMasked' : 'expand', {}).then(function (capture) {
        service.inspect({ image: capture.image, mask: capture.mask }).then(function (result) {
          host.dispose(capture);
          if (result.selectionKind === 'transparentBorder' && large) { $('status').textContent = '当前画布超过 4096 像素，暂不支持扩图。'; return; }
          if (result.selectionKind === 'transparentBorder') modeChanged('expand');
          else if (result.selectionKind === 'inside') modeChanged('edit');
          else { $('status').textContent = '选区不明确，请调整选区后再试。'; return; }
          $('status').textContent = '已按选区识别操作。确认描述后点击“生成预览”。';
        }, function (error) { host.dispose(capture); showError(error); });
      }, showError);
    }, showError);
  }

  // 顶部渠道条：打开面板就能看到「连没连上 / 走哪个渠道 / 当前模型」。
  // 这些信息原来只埋在设置页里，用户往往是点了生成、失败之后才发现 Key 没填。
  // 文案判定在共享模块里（两端同一份），这里只管把结果画到 DOM 上。
  var serviceReady = false;
  // 渠道视图缓存：渠道是按操作分配的，切模式时顶部这一行要跟着换内容，
  // 但没必要每切一次就重新请求一次 /v1/channel。
  var lastChannelView = null;
  var ensurePromise = null;
  // 「连接码不对」和「服务没起来」要分开：前者只能重填，后者面板能自己救。
  var providerNeedsManualToken = false;
  var lastProviderError = null;

  function setProviderLine(label, detail, tone) {
    lastProviderError = { label: label, detail: detail || '点此查看', tone: tone || 'error' };
    StudioChannelView.renderRouteSwitcher($('route-switcher'), null, controller.state().mode, lastCtx, {
      errorLabel: label,
      errorTag: detail || '点此查看',
      errorTone: tone || 'error',
      onOpenSettings: openSettings,
      onErrorClick: function () {
        if (!serviceReady && !providerNeedsManualToken && launcher.canLaunch()) { startServiceFromPanel(); return; }
        openSettings();
      }
    });
  }
  function openSettings() {
    if ($('main-view')) $('main-view').classList.add('hidden');
    $('settings').classList.remove('hidden');
    channelView.load();
  }
  function closeSettings() {
    $('settings').classList.add('hidden');
    if ($('main-view')) $('main-view').classList.remove('hidden');
    refreshProvider();
    if (typeof StudioMotion !== 'undefined' && StudioMotion.syncAllThumbs) StudioMotion.syncAllThumbs(true);
  }

  function adoptToken() {
    var token = launcher.readToken();
    if (token) { try { service.setToken(token); } catch (e) {} }
    return token;
  }
  function ensureService() {
    if (serviceReady) return Promise.resolve();
    if (ensurePromise) return ensurePromise;
    ensurePromise = launcher.ensure().then(function (result) {
      ensurePromise = null;
      serviceReady = true;
      try { service.setToken(result.token); } catch (e) {}
    }, function (error) {
      ensurePromise = null;
      throw error;
    });
    return ensurePromise;
  }
  function startServiceFromPanel() {
    setProviderLine('本地服务', '正在启动…', 'warn');
    $('settings-status').textContent = '正在启动本地服务…';
    ensureService().then(function () {
      $('settings-status').textContent = '本地服务已启动。';
      refreshProvider();
    }, function (error) {
      setProviderLine('本地服务', error.message, 'error');
      $('settings-status').textContent = error.message;
    });
  }

  var routeSwitchSeq = 0;

  function applyOptimisticRoute(view, channelId, model) {
    if (!view) return view;
    var next = Object.assign({}, view, {
      activeChannelId: channelId,
      activeModel: model
    });
    if (Array.isArray(view.channels)) {
      var found = null;
      for (var i = 0; i < view.channels.length; i++) {
        if (view.channels[i] && view.channels[i].id === channelId) { found = view.channels[i]; break; }
      }
      if (found) {
        var resolvedModel = model || (found.models && found.models[0]) || '';
        next.activeModel = resolvedModel;
        next.gemini = Object.assign({}, view.gemini || {}, {
          channelId: found.id,
          name: found.name,
          baseUrl: found.baseUrl,
          protocol: found.effectiveProtocol || found.protocol,
          explicitProtocol: found.protocol,
          model: resolvedModel,
          caps: (found.modelCaps && found.modelCaps[resolvedModel]) || (view.gemini && view.gemini.caps),
          hasKey: found.hasKey
        });
      }
    }
    return next;
  }

  function selectActiveRoute(channelId, model) {
    var prevView = lastChannelView;
    var seq = ++routeSwitchSeq;
    if (prevView) {
      lastChannelView = applyOptimisticRoute(prevView, channelId, model);
      // 同步自定义暗房下拉与滑块位置
    if (typeof StudioMotion !== 'undefined') {
      StudioMotion.syncSelect($('upscale-mode'));
      StudioMotion.syncSelect($('blend-preset'));
    }
    paintProvider();
    }
    service.saveChannel({ activeChannelId: channelId, activeModel: model }).then(function (view) {
      if (seq !== routeSwitchSeq) return;
      lastChannelView = view;
      // 同步自定义暗房下拉与滑块位置
    if (typeof StudioMotion !== 'undefined') {
      StudioMotion.syncSelect($('upscale-mode'));
      StudioMotion.syncSelect($('blend-preset'));
    }
    paintProvider();
    }, function (error) {
      if (seq !== routeSwitchSeq) return;
      lastChannelView = prevView;
      // 同步自定义暗房下拉与滑块位置
    if (typeof StudioMotion !== 'undefined') {
      StudioMotion.syncSelect($('upscale-mode'));
      StudioMotion.syncSelect($('blend-preset'));
    }
    paintProvider();
      showError(error);
    });
  }

  function paintProvider() {
    var mode = controller.state().mode;
    if (!lastChannelView) {
      if (mode === 'groupRename' || mode === 'artboard' || mode === 'layerCopy') {
        StudioChannelView.renderRouteSwitcher($('route-switcher'), null, mode, lastCtx, {});
      } else if (lastProviderError) {
        setProviderLine(lastProviderError.label, lastProviderError.detail, lastProviderError.tone);
      }
      return;
    }
    StudioChannelView.renderRouteSwitcher($('route-switcher'), lastChannelView, mode, lastCtx, {
      onSelect: selectActiveRoute,
      onOpenSettings: openSettings
    });
    paintUpscaleRows(mode);
    paintQualityRow(mode);
    updateRunButton();
    var cur = controller.state();
    if (cur.status === 'idle' && !cur.message) {
      $('status').textContent = statusText(cur);
      $('status').className = 'status';
    }
    if (typeof StudioMotion !== 'undefined') {
      var trk = $('route-switcher') ? $('route-switcher').querySelector('.track-row') : null;
      if (trk) StudioMotion.syncThumb(trk, false);
    }
    var info = StudioChannelView.providerSummary(lastChannelView, mode);
    $('settings-status').textContent = info.tone === 'ok' ? '本地服务已连接。' : '已连接本地服务，但图像渠道还没配全。';
  }

  function refreshProvider() {
    setProviderLine('本地服务', '正在检查…', '');
    service.channel().then(function (view) {
      serviceReady = true;
      providerNeedsManualToken = false;
      lastChannelView = view;
      // 同步自定义暗房下拉与滑块位置
    if (typeof StudioMotion !== 'undefined') {
      StudioMotion.syncSelect($('upscale-mode'));
      StudioMotion.syncSelect($('blend-preset'));
    }
    paintProvider();
    }, function (error) {
      serviceReady = false;
      lastChannelView = null;
      var message = (error && error.message) || '';
      providerNeedsManualToken = /连接码无效/.test(message);
      if (providerNeedsManualToken) {
        setProviderLine('连接码无效', '点此重新填写', 'error');
      } else if (launcher.canLaunch()) {
        setProviderLine('本地服务未启动', '点此启动', 'warn');
      } else {
        setProviderLine('本地服务未启动', '点此查看', 'error');
      }
      $('settings-status').textContent = providerNeedsManualToken
        ? '连接码无效，请在下方重新填写。'
        : (launcher.canLaunch() ? '本地服务未启动，点上方「启动服务」。' : '请手动启动本地服务，并在下方填写连接码。');
    });
  }

  var MODE_ORDER_KEY = 'studio-ai-image.mode-order.v1';
  var modeNav = $('modes-nav') || document.querySelector('.modes');
  var suppressModeClick = false;
  var modesMoreOpen = false;
  var modesMoreBtn = null;
  function getModeButtons() {
    if (!modeNav) return [];
    return Array.prototype.slice.call(modeNav.querySelectorAll('.mode:not(.mode-more)'));
  }
  function applyModeOverflow() {
    if (!modeNav) return;
    var list = getModeButtons();
    if (list.length <= 8) {
      if (modesMoreBtn && modesMoreBtn.parentNode) modesMoreBtn.parentNode.removeChild(modesMoreBtn);
      for (var a = 0; a < list.length; a++) list[a].classList.remove('mode-overflow-hidden');
      return;
    }
    if (!modesMoreBtn) {
      modesMoreBtn = document.createElement('button');
      modesMoreBtn.type = 'button';
      modesMoreBtn.className = 'mode mode-more';
      modesMoreBtn.title = '展开或收起更多功能入口';
      modesMoreBtn.addEventListener('click', function () {
        modesMoreOpen = !modesMoreOpen;
        applyModeOverflow();
      });
    }
    // 将「更多」按钮固定在第 8 格（索引 7），前 7 格常驻，第 8 项及以后受展开态控制。
    modeNav.insertBefore(modesMoreBtn, list[7] || null);
    var activeHidden = null;
    for (var b = 0; b < list.length; b++) {
      var isOverflow = b >= 7;
      list[b].classList.toggle('mode-overflow-hidden', isOverflow && !modesMoreOpen);
      if (isOverflow && list[b].classList.contains('active')) activeHidden = list[b];
    }
    var hasActive = !!(activeHidden && !modesMoreOpen);
    modesMoreBtn.classList.toggle('open', modesMoreOpen);
    modesMoreBtn.classList.toggle('has-active', hasActive);
    var activeName = activeHidden && activeHidden.querySelector('span') ? activeHidden.querySelector('span').textContent : '更多';
    var iconSvg = modesMoreOpen
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>';
    modesMoreBtn.innerHTML = (hasActive ? '<i class="mode-more-dot" aria-hidden="true"></i>' : '') + iconSvg + '<span></span>';
    var moreLabel = modesMoreBtn.querySelector('span');
    if (moreLabel) moreLabel.textContent = modesMoreOpen ? '收起' : (hasActive ? activeName : '更多');
  }
  function saveModeOrder() {
    if (!modeNav) return;
    try {
      var list = getModeButtons();
      var ids = [];
      for (var k = 0; k < list.length; k++) {
        var id = list[k].getAttribute('data-tool-id') || list[k].getAttribute('data-mode');
        if (id) ids.push(id);
      }
      window.localStorage.setItem(MODE_ORDER_KEY, JSON.stringify(ids));
    } catch (e) {}
  }
  function restoreModeOrder() {
    if (!modeNav) return;
    try {
      var raw = window.localStorage.getItem(MODE_ORDER_KEY);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (!Array.isArray(saved) || !saved.length) return;
      var map = {};
      var list = getModeButtons();
      for (var k = 0; k < list.length; k++) {
        var id = list[k].getAttribute('data-tool-id') || list[k].getAttribute('data-mode');
        if (id) map[id] = list[k];
      }
      for (var j = 0; j < saved.length; j++) {
        if (map[saved[j]]) modeNav.appendChild(map[saved[j]]);
      }
    } catch (e) {}
  }
  function bindModeDragSort() {
    if (!modeNav) return;
    var dragSrc = null, dragTarget = null, startX = 0, startY = 0, moved = false;
    function clearDrag() {
      if (dragSrc) dragSrc.classList.remove('dragging');
      if (dragTarget) dragTarget.classList.remove('drag-over');
      dragSrc = null; dragTarget = null; moved = false;
    }
    modeNav.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      var el = e.target;
      while (el && el !== modeNav && (!el.classList || !el.classList.contains('mode'))) el = el.parentNode;
      if (!el || el === modeNav || el.classList.contains('mode-more')) return;
      dragSrc = el;
      startX = e.clientX;
      startY = e.clientY;
      moved = false;
    });
    document.addEventListener('mousemove', function (e) {
      if (!dragSrc) return;
      if (!moved && Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) < 6) return;
      if (!moved) {
        moved = true;
        dragSrc.classList.add('dragging');
      }
      var list = getModeButtons();
      var hit = null;
      for (var k = 0; k < list.length; k++) {
        if (list[k].classList.contains('mode-overflow-hidden')) continue;
        var r = list[k].getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
          hit = list[k];
          break;
        }
      }
      if (dragTarget && dragTarget !== hit) dragTarget.classList.remove('drag-over');
      dragTarget = hit && hit !== dragSrc ? hit : null;
      if (dragTarget) dragTarget.classList.add('drag-over');
    });
    document.addEventListener('mouseup', function () {
      if (!dragSrc) return;
      if (moved) {
        suppressModeClick = true;
        setTimeout(function () { suppressModeClick = false; }, 60);
        if (dragTarget && dragTarget !== dragSrc) {
          var list = getModeButtons();
          var srcIdx = list.indexOf(dragSrc);
          var dstIdx = list.indexOf(dragTarget);
          if (srcIdx >= 0 && dstIdx >= 0) {
            if (srcIdx < dstIdx) modeNav.insertBefore(dragSrc, dragTarget.nextSibling);
            else modeNav.insertBefore(dragSrc, dragTarget);
            saveModeOrder();
            applyModeOverflow();
          }
        }
      }
      clearDrag();
    });
  }
  restoreModeOrder();
  applyModeOverflow();
  bindModeDragSort();

  var buttons = getModeButtons();
  for (var i = 0; i < buttons.length; i++) {
    buttons[i].addEventListener('click', function () {
      if (suppressModeClick) return;
      var m = this.getAttribute('data-mode');
      var sub = this.getAttribute('data-edit-sub');
      var tool = this.getAttribute('data-preset-tool') || '';
      presetTool = m === 'edit' ? tool : '';
      if (m === 'edit' && !presetTool) editSubmode = (sub === 'retouch' || sub === 'portrait') ? sub : 'edit';
      modeChanged(m);
    });
  }
  $('whole').addEventListener('change', function () { modeChanged(controller.state().mode); });
  $('prompt').addEventListener('input', function () { updateRunButton(); });
  ['grade-style', 'relight-dir', 'translate-lang'].forEach(function (id) {
    if ($(id)) $(id).addEventListener('change', function () { modeChanged(controller.state().mode); });
  });
  if ($('extract-depth')) $('extract-depth').addEventListener('change', function () { updateRunButton(); });
  // 放大方式一改，描述框与强度块要立刻跟着变；不该走整个 modeChanged（那会顺带清掉扩图倍率的推导）。
  if ($('upscale-mode')) $('upscale-mode').addEventListener('change', function () { paintUpscaleRows(controller.state().mode); });
  // 强度只改说明条那一句（块显不显示由「方式」决定），单独绑一次就够了。
  // 漏了这条的话：从「标准」切到「强」，说明条还写着「可能与原图不同」——
  // 而强档真的会把小字重画，提示不跟上来等于少了一道提醒。
  if ($('upscale-strength')) $('upscale-strength').addEventListener('change', function () { paintUpscaleNote(); });
  // 快捷键：Ctrl+Enter / Cmd+Enter 快速触发生成，符合专业修图师盲操肌肉记忆
  $('prompt').addEventListener('keydown', function (event) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      if (event.preventDefault) event.preventDefault();
      if (!$('run').disabled) $('run').click();
    }
  });
  // 手动调倍率时实时刷新双向预警
  ['top', 'right', 'bottom', 'left'].forEach(function (id) {
    if ($(id)) $(id).addEventListener('input', function () { updateScaleNote(false); });
  });
  // 键盘快捷键体系（P2）：
  // 1. 大图预览开启时：数字键 1~4 盲操切图
  // 2. 主面板显示结果卡片时：数字键聚焦卡片、Enter 应用当前卡片、Space 打开对比、[ / ] 翻页历史批次
  document.addEventListener('keydown', function (event) {
    // Enter / 空格 / 数字键在控件聚焦时属于控件自己。以前这里只挡了输入框，
    // Tab 到「取消」「生成」按钮再按 Enter，会被抢去执行「应用结果」把图贴回
    // 原图——不可逆误操作。按钮、链接、可编辑区一律放行给它们的原生行为。
    var active = document.activeElement;
    var activeTag = active ? active.tagName.toUpperCase() : '';
    var isControlFocused = !!active && (
      activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT'
      || activeTag === 'BUTTON' || activeTag === 'A' || activeTag === 'SUMMARY'
      || active.isContentEditable === true
      || (typeof active.getAttribute === 'function' && active.getAttribute('contenteditable') !== null)
    );
    if (!isControlFocused && compare.state().open && lastState && lastState.previews && lastState.previews.length > 1) {
      var n = parseInt(event.key, 10);
      if (n >= 1 && n <= lastState.previews.length) {
        openViewer(n - 1);
        if (event.preventDefault) event.preventDefault();
        return;
      }
    }
    if (!compare.state().open && !isControlFocused && lastState && lastState.status === 'preview' && previewCards.length > 0) {
      var num = parseInt(event.key, 10);
      if (num >= 1 && num <= previewCards.length) {
        updateCardFocus(num - 1);
        if (event.preventDefault) event.preventDefault();
        return;
      }
      if (event.key === 'Enter') {
        if (previewCards[focusedCardIndex]) {
          previewCards[focusedCardIndex].use.click();
          if (event.preventDefault) event.preventDefault();
          return;
        }
      }
      if (event.key === ' ' || event.code === 'Space') {
        openViewer(focusedCardIndex);
        if (event.preventDefault) event.preventDefault();
        return;
      }
      if (event.key === '[') {
        controller.navHistory(-1);
        if (event.preventDefault) event.preventDefault();
        return;
      }
      if (event.key === ']') {
        controller.navHistory(1);
        if (event.preventDefault) event.preventDefault();
        return;
      }
    }
  });
  $('history-prev').addEventListener('click', function () { controller.navHistory(-1); });
  $('history-next').addEventListener('click', function () { controller.navHistory(1); });
  function applySnapshot(snap) {
    if (!snap) return;
    if ($('prompt')) $('prompt').value = snap.prompt || '';
    if ($('quality') && snap.quality) $('quality').value = snap.quality;
    if ($('whole')) $('whole').checked = !!snap.whole;
    if ($('retouch-strength') && snap.retouchStrength) $('retouch-strength').value = snap.retouchStrength;
    if ($('portrait-strength') && snap.portraitStrength) $('portrait-strength').value = snap.portraitStrength;
    if ($('retouch-white-bg')) $('retouch-white-bg').checked = !!snap.whiteBg;
    if ($('retouch-protect')) $('retouch-protect').checked = !!snap.protectSelection;
    if ($('remove-scope') && snap.removeScope) $('remove-scope').value = snap.removeScope;
    if ($('scene-blend') && snap.sceneBlend) $('scene-blend').value = snap.sceneBlend;
    if ($('grade-style') && snap.gradeStyle) $('grade-style').value = snap.gradeStyle;
    if ($('relight-dir') && snap.relightDir) $('relight-dir').value = snap.relightDir;
    if ($('relight-strength') && snap.relightStrength) $('relight-strength').value = snap.relightStrength;
    if ($('restore-task') && snap.restoreTask) $('restore-task').value = snap.restoreTask;
    if ($('text-style') && snap.textStyle) $('text-style').value = snap.textStyle;
    if ($('translate-lang') && snap.translateLang) $('translate-lang').value = snap.translateLang;
    if ($('translate-layout') && snap.translateLayout) $('translate-layout').value = snap.translateLayout;
    if ($('variation-strength') && snap.variationStrength) $('variation-strength').value = snap.variationStrength;
    if (snap.variationKeep !== undefined) applyVariationKeeps(snap.variationKeep);
    if ($('variation-text') && snap.variationText) $('variation-text').value = snap.variationText;
    if ($('upscale-mode') && snap.upscaleMode) $('upscale-mode').value = snap.upscaleMode;
    if ($('upscale-strength') && snap.upscaleStrength) $('upscale-strength').value = snap.upscaleStrength;
    if ($('layers') && snap.layers) $('layers').value = String(snap.layers);
    if ($('extract-depth') && snap.layerDepth) $('extract-depth').value = snap.layerDepth;
    if (typeof StudioMotion !== 'undefined') {
      [
        'quality', 'remove-scope', 'scene-blend', 'grade-style', 'relight-dir',
        'relight-strength', 'restore-task', 'text-style', 'translate-lang',
        'translate-layout', 'variation-strength', 'variation-text',
        'upscale-mode', 'upscale-strength', 'layers', 'extract-depth'
      ].forEach(function (id) {
        if ($(id)) StudioMotion.syncSelect($(id));
      });
    }
    if (snap.scales) {
      ['top', 'right', 'bottom', 'left'].forEach(function (side) {
        if ($(side) && snap.scales[side] !== undefined) $(side).value = String(snap.scales[side]);
      });
    }
    modeChanged(snap.mode || 'edit', { retouch: !!snap.retouch, portrait: !!snap.portrait, presetTool: snap.presetTool || '' });
    if ($('status')) {
      $('status').dataset.tone = '';
      $('status').textContent = '已回填这批的参数，可直接微调后再次生成。';
    }
  }
  if ($('history-replay')) $('history-replay').addEventListener('click', function () {
    applySnapshot(controller.historySnapshot && controller.historySnapshot());
  });
  var captureSource = 'merged';
  var refState = null;
  var REF_POLICY = {
    edit:      { role: 'general',  hint: '可选 · 局部参考样式或元素' },
    blend:     { role: 'lighting', hint: '可选 · 参考环境光影或氛围' },
    retouch:   { role: 'style',    hint: '可选 · 参考精修质感与影调' },
    portrait:  { role: 'style',    hint: '可选 · 参考妆造/影调风格' },
    scene:     { role: 'scene',    hint: '可选 · 直接指定目标背景图' },
    grade:     { role: 'color',    hint: '可选 · 参考色调与氛围（可留空）' },
    relight:   { role: 'lighting', hint: '可选 · 参考布光方向与冷暖（可留空）' },
    restore:   { role: 'color',    hint: '可选 · 黑白上色参考色调' },
    text:      { role: 'text',     hint: '可选 · 参考字体/排版样式' },
    translate: { role: 'text',     hint: '可选 · 参考目标语言排版样式' },
    variation: { role: 'style',    hint: '可选 · 参考目标场景风格或配色' }
  };
  function currentToolId(mode) {
    var m = mode || controller.state().mode;
    return m === 'edit' ? (presetTool || editSubmode) : m;
  }
  function refPolicyFor(mode) {
    var tid = currentToolId(mode);
    if (tid === 'restore') return $('restore-task') && $('restore-task').value === 'colorize' ? REF_POLICY.restore : null;
    return REF_POLICY[tid] || null;
  }
  function checkSameLayerCollision() {
    if (!refState || refState.sourceKind !== 'layer' || captureSource !== 'active' || !lastCtx) return '';
    if (lastCtx.documentId === refState.docId && lastCtx.activeLayerId === refState.layerId) {
      return '当前底图与参考图均为同一图层「' + refState.name + '」，请先在 Photoshop 切换图层。';
    }
    return '';
  }
  function syncInputStrip(mode) {
    if (!$('input-strip')) return;
    if ($('src-merged')) $('src-merged').classList.toggle('on', captureSource === 'merged');
    if ($('src-active')) $('src-active').classList.toggle('on', captureSource === 'active');
    var pol = refPolicyFor(mode);
    if (!pol) {
      if ($('ref-empty-bar')) $('ref-empty-bar').classList.add('hidden');
      if ($('ref-bar')) $('ref-bar').classList.add('hidden');
      return;
    }
    if (!refState) {
      if ($('ref-empty-bar')) $('ref-empty-bar').classList.remove('hidden');
      if ($('ref-bar')) $('ref-bar').classList.add('hidden');
      if ($('ref-empty-hint')) $('ref-empty-hint').textContent = pol.hint;
      if ($('ref-label')) $('ref-label').classList.remove('is-on');
      return;
    }
    if ($('ref-empty-bar')) $('ref-empty-bar').classList.add('hidden');
    if ($('ref-bar')) $('ref-bar').classList.remove('hidden');
    if ($('ref-label')) $('ref-label').classList.add('is-on');
    if ($('ref-thumb')) $('ref-thumb').src = refState.thumbUrl || '';
    if ($('ref-name')) $('ref-name').textContent = refState.name || '参考图';
    if ($('ref-sub')) {
      var kindText = refState.sourceKind === 'layer' ? 'PS 图层' : '本地文件';
      $('ref-sub').textContent = kindText + (refState.width && refState.height ? ' · ' + refState.width + '×' + refState.height : '');
    }
  }
  function setInputTip(msg, tone) {
    if (!$('status')) return;
    $('status').dataset.tone = tone || '';
    $('status').textContent = msg || '';
  }
  function attachLayerRef() {
    if (!host || !host.captureLayerRef) return;
    host.captureLayerRef().then(function (cap) {
      if (!cap || !cap.image) return;
      var prev = refState && refState.sourceKind === 'layer' ? refState : null;
      var sameLayer = !!(prev && prev.docId === cap.docId && prev.layerId === cap.layerId);
      var sameContent = !!(sameLayer && prev.contentHash && cap.contentHash && prev.contentHash === cap.contentHash);
      var thumb = cap.image.dataUrl || '';
      refState = {
        image: cap.image,
        thumbUrl: thumb,
        sourceKind: 'layer',
        name: cap.layerName || '当前图层',
        docId: cap.docId,
        layerId: cap.layerId,
        contentHash: cap.contentHash || '',
        width: cap.width,
        height: cap.height
      };
      syncInputStrip();
      updateRunButton();
      var warn = checkSameLayerCollision();
      if (warn) { setInputTip(warn, 'warn'); return; }
      if (sameContent) setInputTip('参考图已是当前图层「' + refState.name + '」（未改动），无需重复抓取。');
      else if (sameLayer) setInputTip('已刷新参考图层「' + refState.name + '」。');
      else if (prev) setInputTip('已切换参考图层：「' + refState.name + '」。');
      else setInputTip('已抓取参考图层：「' + refState.name + '」。');
    }).catch(showError);
  }
  if ($('src-merged')) $('src-merged').addEventListener('click', function () {
    captureSource = 'merged';
    syncInputStrip();
    setInputTip('底图已切为「合并可见」，生成时抓取全部可见图层。');
  });
  if ($('src-active')) $('src-active').addEventListener('click', function () {
    captureSource = 'active';
    syncInputStrip();
    var warn = checkSameLayerCollision();
    setInputTip(warn || '底图已切为「当前图层」，生成时只抓当时选中的单层。', warn ? 'warn' : '');
  });
  if ($('ref-pick-layer')) $('ref-pick-layer').addEventListener('click', attachLayerRef);
  if ($('ref-swap-layer')) $('ref-swap-layer').addEventListener('click', attachLayerRef);
  function triggerRefFile() {
    if (!$('ref-file')) return;
    $('ref-file').value = '';
    $('ref-file').click();
  }
  if ($('ref-pick-file')) $('ref-pick-file').addEventListener('click', triggerRefFile);
  if ($('ref-swap-file')) $('ref-swap-file').addEventListener('click', triggerRefFile);
  if ($('ref-file')) $('ref-file').addEventListener('change', function () {
    var file = $('ref-file').files && $('ref-file').files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var dataUrl = String(reader.result || '');
      if (!dataUrl) return;
      var img = new Image();
      img.onload = function () {
        refState = {
          image: { kind: 'encoded', dataUrl: dataUrl },
          thumbUrl: dataUrl,
          sourceKind: 'file',
          name: file.name || '本地图片',
          docId: null,
          layerId: null,
          contentHash: '',
          width: img.naturalWidth || 0,
          height: img.naturalHeight || 0
        };
        syncInputStrip();
        updateRunButton();
        setInputTip('已选用本地参考图：「' + refState.name + '」。');
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
  if ($('ref-clear')) $('ref-clear').addEventListener('click', function () {
    refState = null;
    syncInputStrip();
    updateRunButton();
    setInputTip('已移除参考图。');
  });
  if ($('restore-task')) $('restore-task').addEventListener('change', function () {
    syncInputStrip();
  });
  if ($('viewer-apply')) $('viewer-apply').addEventListener('click', function () {
    var idx = viewer && viewer.state ? (viewer.state().index || 0) : 0;
    controller.accept(idx).then(function () {
      if (viewer && viewer.close) viewer.close();
    }).catch(showError);
  });
  if ($('tpl-export')) $('tpl-export').addEventListener('click', function () {
    if (!presets || !presets.exportAll) return;
    var json = presets.exportAll();
    try {
      var blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'studio-prompt-templates.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      if ($('tpl-io-status')) $('tpl-io-status').textContent = '已导出模板 JSON 文件。';
    } catch (e) {
      if ($('tpl-io-status')) $('tpl-io-status').textContent = '导出失败：' + (e.message || '浏览器不支持下载');
    }
  });
  if ($('tpl-import') && $('tpl-import-file')) {
    $('tpl-import').addEventListener('click', function () {
      $('tpl-import-file').value = '';
      $('tpl-import-file').click();
    });
    $('tpl-import-file').addEventListener('change', function () {
      var file = $('tpl-import-file').files && $('tpl-import-file').files[0];
      if (!file || !presets || !presets.importJson) return;
      var reader = new FileReader();
      reader.onload = function () {
        var res = presets.importJson(String(reader.result || ''));
        if (!res) {
          if ($('tpl-io-status')) $('tpl-io-status').textContent = '导入失败：JSON 格式无效或无法写入本地存储。';
          return;
        }
        fillPresets();
        if ($('tpl-io-status')) $('tpl-io-status').textContent = '已导入 ' + res.imported + ' 条模板（当前共 ' + res.total + ' 条）。';
      };
      reader.readAsText(file, 'utf-8');
    });
  }
  $('run').addEventListener('click', function () {
    if (controller.state().status === 'running') {
      controller.cancel().catch(showError);
      return;
    }
    if (controller.state().mode === 'groupRename' || controller.state().mode === 'artboard' || controller.state().mode === 'layerCopy') {
      controller.run(values()).catch(showError);
      return;
    }
    liveRefresh();
    // 第一次点生成就地拉起服务：用户不必先回顶部点「启动」，再回来点生成。
    ensureService().then(function () { return controller.run(values()); }, function (error) {
      setProviderLine('本地服务', error.message, 'error');
      throw error;
    }).catch(showError);
  });
  var groupAction = 'prefix';
  var artboardAction = 'convert';
  var lcPickedSources = [];
  var lcRefCandidates = [];
  var lcTargetSummary = '';
  function updateLayerCopyStrip() {
    if ($('lc-src-label')) $('lc-src-label').classList.toggle('is-on', lcPickedSources.length > 0);
    if ($('lc-src-hint')) {
      if (!lcPickedSources.length) {
        $('lc-src-hint').textContent = '未拾取 · 选组或智能对象';
        $('lc-src-hint').title = '';
      } else {
        var names = lcPickedSources.map(function (s) { return s.name; }).join(' · ');
        $('lc-src-hint').textContent = '已拾取 ' + lcPickedSources.length + ' 项：' + names;
        $('lc-src-hint').title = names;
      }
    }
    if ($('lc-tgt-label')) $('lc-tgt-label').classList.toggle('is-on', lcRefCandidates.length > 0 || !!lcTargetSummary);
    if ($('lc-tgt-hint')) {
      $('lc-tgt-hint').textContent = lcTargetSummary || '未选默认全部画板/分组';
      $('lc-tgt-hint').title = lcTargetSummary || '';
    }
  }
  function populateLcRefSelect(candidates, preferredId) {
    var sel = $('lc-ref-layer');
    if (!sel) return;
    var prevObj = sel.value !== '' && lcRefCandidates[Number(sel.value)] ? lcRefCandidates[Number(sel.value)] : null;
    lcRefCandidates = Array.isArray(candidates) ? candidates : [];
    sel.innerHTML = '';
    if (!lcRefCandidates.length) {
      var emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = '请先点「扫目标」';
      sel.appendChild(emptyOpt);
      if (typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) StudioMotion.syncSelect(sel);
      return;
    }
    var isExactRule = !!($('lc-name-rule') && $('lc-name-rule').value === 'exact');
    var pickIdx = 0;
    for (var i = 0; i < lcRefCandidates.length; i++) {
      var c = lcRefCandidates[i];
      var opt = document.createElement('option');
      opt.value = String(i);
      var prefix = c.depth > 0 ? new Array(c.depth + 1).join('└ ') : '';
      var dispName = (!isExactRule && c.hasCopyVariant && c.baseName) ? c.baseName : c.name;
      var tag = c.kind === 'group' ? ' [组]' : (c.kind === 'smartObject' ? ' [智能对象]' : '');
      var hitText = (!isExactRule && c.totalTargets > 1 && typeof c.hitCount === 'number') ? ('（' + c.hitCount + '/' + c.totalTargets + '）') : '';
      opt.textContent = prefix + dispName + tag + hitText;
      sel.appendChild(opt);
      if (preferredId !== undefined && preferredId !== null && String(c.id) === String(preferredId)) {
        pickIdx = i;
      } else if (prevObj && (String(c.id) === String(prevObj.id) || (c.baseName && prevObj.baseName && c.baseName === prevObj.baseName && c.depth === prevObj.depth) || (c.name && c.name === prevObj.name && c.depth === prevObj.depth))) {
        pickIdx = i;
      }
    }
    sel.value = String(pickIdx);
    if (typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) StudioMotion.syncSelect(sel);
  }
  function scanLayerCopyTargets(quiet) {
    if (!host || !host.scanLayerCopyTargets) return Promise.resolve();
    var scanBtn = $('lc-scan-btn');
    if (scanBtn) { scanBtn.disabled = true; if (!quiet) scanBtn.textContent = '扫描中…'; }
    var opts = {
      sourceIds: lcPickedSources.map(function (s) { return s.id; }),
      scope: $('lc-scope') ? $('lc-scope').value : 'auto'
    };
    return host.scanLayerCopyTargets(opts).then(function (res) {
      if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = '扫目标'; }
      var r = res || {};
      var count = Number(r.targetCount || 0);
      var kindNoun = r.targetKind === 'artboard' ? '画板' : (r.targetKind === 'group' ? '分组' : '容器');
      var firstName = r.firstTargetName || '';
      var modeHint = r.hasExplicitSelected ? '已选' : '默认全';
      lcTargetSummary = count > 0
        ? (modeHint + ' ' + count + ' 个' + kindNoun + (firstName ? ('（首项：' + firstName + '）') : ''))
        : '未找到可用目标分组或画板';
      populateLcRefSelect(r.refCandidates || [], r.selectedRefId);
      updateLayerCopyStrip();
      updateRunButton();
      if (!quiet && $('status')) {
        $('status').className = count > 0 ? 'status ok' : 'status warn';
        $('status').textContent = count > 0
          ? ('已扫描 ' + count + ' 个目标' + kindNoun + '，参考层共 ' + (r.refCandidates ? r.refCandidates.length : 0) + ' 项。')
          : '当前范围内没有找到可用的目标分组或画板。';
      }
    }, function (error) {
      if (scanBtn) { scanBtn.disabled = false; scanBtn.textContent = '扫目标'; }
      if (!quiet) showError(error);
    });
  }
  function pickLayerCopySources() {
    if (!host || !host.pickLayerCopySources) return;
    var pickBtn = $('lc-pick-btn');
    if (pickBtn) { pickBtn.disabled = true; pickBtn.textContent = '拾取中…'; }
    host.pickLayerCopySources().then(function (res) {
      if (pickBtn) { pickBtn.disabled = false; pickBtn.textContent = '拾取源'; }
      var list = (res && Array.isArray(res.sources)) ? res.sources : [];
      lcPickedSources = list;
      updateLayerCopyStrip();
      updateRunButton();
      if ($('status')) {
        var skipNote = (res && res.skippedInvalid) ? ('（已忽略 ' + res.skippedInvalid + ' 项非组/非智能对象）') : '';
        $('status').className = 'status ok';
        $('status').textContent = '已拾取 ' + list.length + ' 项源图层' + skipNote + '；请选中目标分组/画板（或留空默认全部）后执行。';
      }
      scanLayerCopyTargets(true);
    }, function (error) {
      if (pickBtn) { pickBtn.disabled = false; pickBtn.textContent = '拾取源'; }
      showError(error);
    });
  }
  function syncLayerCopyControls() {
    var onLc = controller.state().mode === 'layerCopy';
    var place = $('lc-place') ? $('lc-place').value : 'above';
    var scope = $('lc-scope') ? $('lc-scope').value : 'auto';
    var matchMode = $('lc-match') ? $('lc-match').value : 'name';
    var needRef = place === 'above' || place === 'below';
    var isName = matchMode === 'name';
    var isContains = matchMode === 'contains';
    var isIndex = matchMode === 'index' || matchMode === 'reverse_index';
    if (!isName && $('lc-missing') && $('lc-missing').value === 'index_fallback') {
      $('lc-missing').value = 'skip';
    }
    if ($('lc-missing-index-opt')) {
      $('lc-missing-index-opt').classList.toggle('hidden', !isName);
      $('lc-missing-index-opt').disabled = !isName;
    }
    if ($('lc-place-row')) $('lc-place-row').classList.toggle('hidden', !onLc);
    if ($('lc-so-mode-row')) $('lc-so-mode-row').classList.toggle('hidden', !onLc);
    if ($('lc-target-row')) $('lc-target-row').classList.toggle('hidden', !(onLc && needRef));
    if ($('lc-ref-layer-row')) $('lc-ref-layer-row').classList.toggle('hidden', !isName);
    if ($('lc-ref-keyword-row')) $('lc-ref-keyword-row').classList.toggle('hidden', !isContains);
    if ($('lc-ref-index-row')) $('lc-ref-index-row').classList.toggle('hidden', !isIndex);
    if ($('lc-ref-index-label')) $('lc-ref-index-label').textContent = matchMode === 'reverse_index' ? '从下数倒数第几层' : '从上数第几层';
    if ($('lc-more')) $('lc-more').classList.toggle('hidden', !onLc);
    if ($('lc-scope-row')) $('lc-scope-row').classList.toggle('hidden', !onLc);
    if ($('lc-missing-row')) $('lc-missing-row').classList.toggle('hidden', !(onLc && needRef));
    if ($('lc-name-rule-row')) $('lc-name-rule-row').classList.toggle('hidden', !(onLc && needRef && isName));
    if ($('lc-ref-kind-row')) $('lc-ref-kind-row').classList.toggle('hidden', !(onLc && needRef && isContains));
    if ($('lc-ref-depth-row')) $('lc-ref-depth-row').classList.toggle('hidden', !(onLc && needRef && isIndex));
    if ($('lc-coord-mode-row')) $('lc-coord-mode-row').classList.toggle('hidden', !onLc);
    if ($('lc-strip-copy-row')) $('lc-strip-copy-row').classList.toggle('hidden', !onLc);
    if ($('lc-skip-home-row')) $('lc-skip-home-row').classList.toggle('hidden', !(onLc && scope === 'auto'));
    updateLayerCopyStrip();
    syncParamRowPacking();
    hideEmptyParamRow();
    updateRunButton();
    if (onLc && typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) {
      StudioMotion.syncSelect($('lc-scope'));
      StudioMotion.syncSelect($('lc-place'));
      StudioMotion.syncSelect($('lc-match'));
      StudioMotion.syncSelect($('lc-missing'));
      StudioMotion.syncSelect($('lc-ref-layer'));
      StudioMotion.syncSelect($('lc-name-rule'));
      StudioMotion.syncSelect($('lc-ref-kind'));
      StudioMotion.syncSelect($('lc-ref-depth'));
      StudioMotion.syncSelect($('lc-coord-mode'));
      StudioMotion.syncSelect($('lc-so-mode'));
    }
  }
  if ($('lc-pick-btn')) $('lc-pick-btn').addEventListener('click', pickLayerCopySources);
  if ($('lc-scan-btn')) $('lc-scan-btn').addEventListener('click', function () { scanLayerCopyTargets(false); });
  if ($('lc-place')) $('lc-place').addEventListener('change', syncLayerCopyControls);
  if ($('lc-match')) $('lc-match').addEventListener('change', syncLayerCopyControls);
  if ($('lc-missing')) $('lc-missing').addEventListener('change', updateRunButton);
  if ($('lc-ref-layer')) $('lc-ref-layer').addEventListener('change', updateRunButton);
  if ($('lc-name-rule')) $('lc-name-rule').addEventListener('change', function () { populateLcRefSelect(lcRefCandidates); updateRunButton(); });
  if ($('lc-ref-keyword')) $('lc-ref-keyword').addEventListener('input', updateRunButton);
  if ($('lc-ref-index')) $('lc-ref-index').addEventListener('input', updateRunButton);
  if ($('lc-scope')) $('lc-scope').addEventListener('change', function () { syncLayerCopyControls(); scanLayerCopyTargets(true); });
  if ($('layer-copy-preview-btn')) $('layer-copy-preview-btn').addEventListener('click', function () {
    controller.run(Object.assign({}, values(), { dryRun: true })).catch(showError);
  });
  if ($('group-preview-btn')) $('group-preview-btn').addEventListener('click', function () {
    controller.run(Object.assign({}, values(), { dryRun: true })).catch(showError);
  });
  if ($('artboard-preview-btn')) $('artboard-preview-btn').addEventListener('click', function () {
    controller.run(Object.assign({}, values(), { dryRun: true })).catch(showError);
  });
  function syncArtboardControls(thumbInstant) {
    var onAb = controller.state().mode === 'artboard';
    var isConvert = artboardAction === 'convert';
    var isArrange = artboardAction === 'arrange';
    var isCleanup = artboardAction === 'cleanup';
    var cleanOp = $('ab-clean-op') ? $('ab-clean-op').value : 'fit';
    var sizeMode = $('ab-size-mode') ? $('ab-size-mode').value : 'base_layer';
    var layout = $('ab-layout') ? $('ab-layout').value : 'grid';
    var originMode = $('ab-origin-mode') ? $('ab-origin-mode').value : 'first';

    if ($('artboard-action-seg')) {
      var abBtns = $('artboard-action-seg').querySelectorAll('.seg[data-artboard-action]');
      for (var bi = 0; bi < abBtns.length; bi++) {
        abBtns[bi].classList.toggle('active', abBtns[bi].getAttribute('data-artboard-action') === artboardAction);
      }
    }

    if ($('ab-scope-row')) $('ab-scope-row').classList.toggle('hidden', !onAb || isCleanup);
    if ($('ab-scope-label')) $('ab-scope-label').textContent = isArrange ? '排列对象' : '作用范围';
    if ($('ab-scope') && $('ab-scope').options.length >= 2) {
      $('ab-scope').options[0].text = isArrange ? '选中画板' : '选中分组';
      $('ab-scope').options[1].text = isArrange ? '全部画板' : '全部顶层分组';
    }
    if ($('ab-naming-row')) $('ab-naming-row').classList.toggle('hidden', !(onAb && isConvert));
    if ($('ab-sort-row')) $('ab-sort-row').classList.toggle('hidden', !(onAb && isArrange));
    if ($('ab-clean-op-row')) $('ab-clean-op-row').classList.toggle('hidden', !(onAb && isCleanup));
    if ($('ab-clean-scope-row')) $('ab-clean-scope-row').classList.toggle('hidden', !(onAb && isCleanup));

    if (isArrange && layout === 'keep' && $('ab-layout')) {
      $('ab-layout').value = 'grid';
      layout = 'grid';
    }
    if ($('ab-layout-keep')) {
      $('ab-layout-keep').classList.toggle('hidden', !isConvert);
      $('ab-layout-keep').disabled = !isConvert;
    }

    var showOverflow = onAb && ((isConvert && sizeMode === 'inherit') || (isCleanup && cleanOp === 'inherit'));
    var showBg = onAb && isConvert;
    var showCols = onAb && !isCleanup && (layout === 'grid' || layout === 'custom');
    var showGaps = onAb && !isCleanup && layout !== 'keep';
    var showGapX = showGaps && layout !== 'col';
    var showGapY = showGaps && layout !== 'row';
    var showAlign = showGaps && !(isConvert && sizeMode === 'inherit');
    var showCustom = onAb && !isCleanup && layout === 'custom';
    var showManual = showCustom && originMode === 'manual';

    if ($('ab-align') && $('ab-align').options.length >= 3) {
      var aOpts = $('ab-align').options;
      if (layout === 'col') {
        aOpts[0].text = '左对齐';
        aOpts[1].text = '水平居中';
        aOpts[2].text = '右对齐';
      } else {
        aOpts[0].text = '顶对齐';
        aOpts[1].text = '垂直居中';
        aOpts[2].text = '底对齐';
      }
    }

    // 严格保证每排最多 2 列（左 .wide 1.35fr | 右 1fr），消除三列错位
    var sizeRow = $('ab-size-row');
    var layoutRow = $('ab-layout-row');
    var gapsRow = $('ab-gaps-row');
    var customRow = $('ab-custom-row');
    var bgNode = $('ab-bg-row');
    var alignNode = $('ab-align-row');

    if (bgNode) {
      bgNode.classList.toggle('hidden', !showBg);
      if (isConvert && sizeMode === 'base_layer' && sizeRow) sizeRow.appendChild(bgNode);
      else if (isConvert && sizeMode === 'inherit' && !showCols && layoutRow) layoutRow.appendChild(bgNode);
      else if (customRow) customRow.appendChild(bgNode);
    }
    if (alignNode) {
      alignNode.classList.toggle('hidden', !showAlign);
      if (!showCols && showAlign && layoutRow) layoutRow.appendChild(alignNode);
      else if (customRow) customRow.appendChild(alignNode);
    }

    if (sizeRow) sizeRow.classList.toggle('hidden', !(onAb && (isConvert || (isCleanup && cleanOp === 'inherit'))));
    if ($('ab-size-mode-row')) $('ab-size-mode-row').classList.toggle('hidden', !isConvert);
    if ($('ab-overflow-row')) $('ab-overflow-row').classList.toggle('hidden', !showOverflow);

    if (layoutRow) layoutRow.classList.toggle('hidden', !(onAb && !isCleanup));
    if ($('ab-cols-row')) $('ab-cols-row').classList.toggle('hidden', !showCols);

    if (gapsRow) gapsRow.classList.toggle('hidden', !(showGapX || showGapY));
    if ($('ab-gap-x-row')) $('ab-gap-x-row').classList.toggle('hidden', !showGapX);
    if ($('ab-gap-y-row')) $('ab-gap-y-row').classList.toggle('hidden', !showGapY);

    var row5HasBg = bgNode && bgNode.parentNode === customRow && showBg;
    var row5HasAlign = alignNode && alignNode.parentNode === customRow && showAlign;
    if ($('ab-origin-row')) $('ab-origin-row').classList.toggle('hidden', !showCustom);
    if (customRow) customRow.classList.toggle('hidden', !(showCustom || row5HasBg || row5HasAlign));

    if ($('ab-manual-row')) $('ab-manual-row').classList.toggle('hidden', !showManual);
    if ($('ab-ox-row')) $('ab-ox-row').classList.toggle('hidden', !showManual);
    if ($('ab-oy-row')) $('ab-oy-row').classList.toggle('hidden', !showManual);

    syncParamRowPacking();
    hideEmptyParamRow();
    updateRunButton();
    if (onAb && typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) {
      StudioMotion.syncSelect($('ab-scope'));
      StudioMotion.syncSelect($('ab-layout'));
      StudioMotion.syncSelect($('ab-align'));
      StudioMotion.syncSelect($('ab-bg'));
    }
    if (onAb && $('artboard-action-seg') && typeof StudioMotion !== 'undefined' && StudioMotion.syncThumb) {
      StudioMotion.syncThumb($('artboard-action-seg'), thumbInstant !== false);
    }
  }
  if ($('artboard-action-seg')) {
    $('artboard-action-seg').addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('.seg[data-artboard-action]') : null;
      if (!btn || !$('artboard-action-seg').contains(btn)) return;
      var rawAct = btn.getAttribute('data-artboard-action');
      var next = ['convert', 'arrange', 'cleanup'].indexOf(rawAct) >= 0 ? rawAct : 'convert';
      if (next === artboardAction) return;
      artboardAction = next;
      if (typeof controller.clearLocalResult === 'function') controller.clearLocalResult();
      syncArtboardControls(false);
    });
  }
  if ($('ab-clean-op')) $('ab-clean-op').addEventListener('change', syncArtboardControls);
  if ($('ab-size-mode')) $('ab-size-mode').addEventListener('change', syncArtboardControls);
  if ($('ab-layout')) $('ab-layout').addEventListener('change', syncArtboardControls);
  if ($('ab-origin-mode')) $('ab-origin-mode').addEventListener('change', syncArtboardControls);
  function syncGroupRenameControls(thumbInstant) {
    var cleanOnly = groupAction === 'clean';
    var prefixOnly = groupAction === 'prefix';
    var renameOnly = groupAction === 'rename';
    var wrapOnly = groupAction === 'wrap';
    var smartOnly = groupAction === 'smart';
    var onGroup = controller.state().mode === 'groupRename';
    var renameKind = $('group-rename-kind') && $('group-rename-kind').value === 'replace' ? 'replace' : 'custom';
    var seqPos = $('group-seq-pos') ? $('group-seq-pos').value : 'after';
    var showCustom = onGroup && renameOnly && renameKind === 'custom';
    var showReplace = onGroup && renameOnly && renameKind === 'replace';
    var showSeqOpts = onGroup && (prefixOnly || (showCustom && seqPos !== 'none'));
    if ($('group-action-seg')) {
      var actBtns = $('group-action-seg').querySelectorAll('.seg[data-group-action]');
      for (var ai = 0; ai < actBtns.length; ai++) {
        actBtns[ai].classList.toggle('active', actBtns[ai].getAttribute('data-group-action') === groupAction);
      }
    }
    if ($('group-scope-row')) $('group-scope-row').classList.toggle('hidden', !(onGroup && !wrapOnly && !smartOnly));
    if ($('group-dir-row')) $('group-dir-row').classList.toggle('hidden', !(onGroup && prefixOnly));
    if ($('group-rename-kind-row')) $('group-rename-kind-row').classList.toggle('hidden', !(onGroup && renameOnly));
    if ($('group-rename-row')) $('group-rename-row').classList.toggle('hidden', !(onGroup && renameOnly));
    if ($('group-wrap-scope-row')) $('group-wrap-scope-row').classList.toggle('hidden', !(onGroup && wrapOnly));
    if ($('group-wrap-group-row')) $('group-wrap-group-row').classList.toggle('hidden', !(onGroup && wrapOnly));
    if ($('group-wrap-row')) $('group-wrap-row').classList.toggle('hidden', !(onGroup && wrapOnly));
    if ($('group-smart-scope-row')) $('group-smart-scope-row').classList.toggle('hidden', !(onGroup && smartOnly));
    if ($('group-smart-existing-row')) $('group-smart-existing-row').classList.toggle('hidden', !(onGroup && smartOnly));
    if ($('group-smart-row')) $('group-smart-row').classList.toggle('hidden', !(onGroup && smartOnly));
    if ($('group-new-name-row')) $('group-new-name-row').classList.toggle('hidden', !showCustom);
    if ($('group-seq-pos-row')) $('group-seq-pos-row').classList.toggle('hidden', !showCustom);
    if ($('group-find-row')) $('group-find-row').classList.toggle('hidden', !showReplace);
    if ($('group-replace-row')) $('group-replace-row').classList.toggle('hidden', !showReplace);
    if ($('group-format-row')) $('group-format-row').classList.toggle('hidden', !showSeqOpts);
    if ($('group-format-label')) $('group-format-label').textContent = renameOnly ? '分隔格式' : '前缀格式';
    if ($('group-digits-row')) $('group-digits-row').classList.toggle('hidden', !showSeqOpts);
    if ($('group-extra-row')) $('group-extra-row').classList.toggle('hidden', !(showSeqOpts || (onGroup && cleanOnly)));
    if ($('group-start-row')) $('group-start-row').classList.toggle('hidden', !showSeqOpts);
    if ($('group-strip-row')) $('group-strip-row').classList.toggle('hidden', !(onGroup && (prefixOnly || cleanOnly)));
    if ($('group-rename-dir-row')) $('group-rename-dir-row').classList.toggle('hidden', !(showCustom && seqPos !== 'none'));
    if ($('group-clean-row')) $('group-clean-row').classList.toggle('hidden', !onGroup || !cleanOnly);
    if ($('group-strip-text')) $('group-strip-text').textContent = cleanOnly ? '移除数字前缀' : '替换旧序号';
    syncParamRowPacking();
    hideEmptyParamRow();
    updateRunButton();
    if (onGroup && typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) {
      StudioMotion.syncSelect($('group-scope'));
      StudioMotion.syncSelect($('group-wrap-scope'));
      StudioMotion.syncSelect($('group-wrap-group'));
      StudioMotion.syncSelect($('group-smart-scope'));
      StudioMotion.syncSelect($('group-smart-existing'));
    }
    if (onGroup && $('group-action-seg') && typeof StudioMotion !== 'undefined' && StudioMotion.syncThumb) {
      StudioMotion.syncThumb($('group-action-seg'), thumbInstant !== false);
    }
  }
  if ($('group-action-seg')) {
    $('group-action-seg').addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('.seg[data-group-action]') : null;
      if (!btn || !$('group-action-seg').contains(btn)) return;
      var rawAct = btn.getAttribute('data-group-action');
      var next = ['prefix', 'rename', 'clean', 'wrap', 'smart'].indexOf(rawAct) >= 0 ? rawAct : 'prefix';
      if (next === groupAction) return;
      groupAction = next;
      if (typeof controller.clearLocalResult === 'function') controller.clearLocalResult();
      syncGroupRenameControls(false);
    });
  }
  if ($('group-rename-kind')) $('group-rename-kind').addEventListener('change', syncGroupRenameControls);
  if ($('group-seq-pos')) $('group-seq-pos').addEventListener('change', syncGroupRenameControls);
  if ($('group-dir') && $('group-rename-dir')) {
    $('group-dir').addEventListener('change', function () {
      if (typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) StudioMotion.syncSelect('group-rename-dir', $('group-dir').value);
      else $('group-rename-dir').value = $('group-dir').value;
    });
    $('group-rename-dir').addEventListener('change', function () {
      if (typeof StudioMotion !== 'undefined' && StudioMotion.syncSelect) StudioMotion.syncSelect('group-dir', $('group-rename-dir').value);
      else $('group-dir').value = $('group-rename-dir').value;
    });
  }
  $('cancel').addEventListener('click', function () { controller.cancel().catch(showError); });
  // 分层只有一个「应用」动作：一次把 N 层铺上去、一条历史记录。参数 0 只是占位，
  // accept() 在 decompose 分支里根本不看它（它铺的是 state.previews 全部）。
  if ($('apply-all-btn')) $('apply-all-btn').addEventListener('click', function () {
    controller.accept(0).catch(showError);
  });
  // 文档状态只能靠 evalScript 去问 Photoshop，没有可用的变更事件。所以轮询要保留，
  // 但把频率降下来、且只在面板可见并空闲时刷新：原来 5 秒一次无条件往返，
  // 面板整天挂着就整天在做无意义的 evalScript。回到面板时也会立刻刷一次，
  // 不必靠高频轮询来补实时性。
  var refreshTimer = null;
  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      var status = controller.state().status;
      var busy = status === 'preparing' || status === 'submitting' || status === 'running';
      if (!busy && !document.hidden) liveRefresh();
      scheduleRefresh();
    }, 15000);
  }
  window.addEventListener('focus', function () { liveRefresh(); refreshProvider(); scheduleRefresh(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) liveRefresh(); });
  scheduleRefresh();
  var channelView = StudioChannelView.createChannelView({
    $: $,
    service: service,
    onChanged: function (view) { lastChannelView = view; paintProvider(); }
  });
  channelView.bind();
  $('settings-toggle').addEventListener('click', function () {
    if ($('settings').classList.contains('hidden')) openSettings();
    else closeSettings();
  });
  $('settings-close').addEventListener('click', closeSettings);
  $('start-service').addEventListener('click', function () { startServiceFromPanel(); });
  $('save-token').addEventListener('click', function () {
    try {
      service.setToken($('client-token').value);
      $('client-token').value = '';
      service.channel().then(function () {
        serviceReady = true;
        providerNeedsManualToken = false;
        $('settings-status').textContent = '本地服务已连接。';
        refreshProvider();
        channelView.load();
      }, function (error) { serviceReady = false; $('settings-status').textContent = error.message; refreshProvider(); });
    } catch (error) { $('settings-status').textContent = error.message; }
  });
  // 面板一打开就自动配对：先读服务写好的连接码，再探活。都成功的话用户什么都不用填。
  adoptToken();
  refreshProvider();
  cs.addEventListener('org.studio.aiimg.quick', function (ev) {
    var payload = ev && typeof ev.data === 'string' ? ev.data.trim() : '';
    if (payload === 'remove') {
      modeChanged('edit', { presetTool: 'remove' });
      ensureService().then(function () { return controller.run(values()); }).catch(showError);
      return;
    }
    if (payload === 'cutout') {
      modeChanged('cutout');
      ensureService().then(function () { return controller.run(values()); }).catch(showError);
      return;
    }
    quickRoute();
  });
  window.addEventListener('unload', function () { controller.dispose(); });
  initPresets();
  if (typeof StudioMotion !== 'undefined') {
    StudioMotion.enhanceAllSelects(document);
    StudioMotion.bindSubtlePull($('run'));
  }
  modeChanged('edit');
  refreshDocument();

  // 开发态自动热刷新（仅软链开发目录生效，绿色包无 ../shared/panel.js 自动跳过）：
  // 用 mtime.getTime() + sessionStorage 防重复刷新，发现源码更新且面板空闲时仅单次 reload。
  (function initDevHotReload() {
    if (!extRoot || typeof require !== 'function') return;
    try {
      var fs = require('fs');
      var path = require('path');
      var realExt = fs.realpathSync(extRoot);
      if (!fs.existsSync(path.resolve(realExt, '..', 'shared', 'panel.js'))) return;
      var scanMtime = function () {
        var max = 0;
        var check = function (p) {
          try {
            var st = fs.statSync(p);
            var m = st && st.mtime ? st.mtime.getTime() : 0;
            if (m > max) max = m;
          } catch (e) {}
        };
        check(path.join(realExt, 'index.html'));
        check(path.join(realExt, 'css', 'panel.css'));
        try {
          var jsDir = path.join(realExt, 'js');
          var files = fs.readdirSync(jsDir);
          for (var i = 0; i < files.length; i++) {
            if (/\.js$/i.test(files[i])) check(path.join(jsDir, files[i]));
          }
        } catch (e) {}
        return max;
      };
      var bootMtime = scanMtime();
      if (!bootMtime) return;
      try {
        var prev = Number(window.sessionStorage.getItem('studio.devHotMtime') || 0);
        if (prev > bootMtime) bootMtime = prev;
        window.sessionStorage.setItem('studio.devHotMtime', String(bootMtime));
      } catch (e) {}
      var timer = setInterval(function () {
        var cur = scanMtime();
        if (!cur || cur <= bootMtime) return;
        var s = controller.state().status;
        if (s === 'preparing' || s === 'submitting' || s === 'running') return;
        if (document.activeElement && document.activeElement.id === 'prompt') return;
        clearInterval(timer);
        try { window.sessionStorage.setItem('studio.devHotMtime', String(cur)); } catch (e) {}
        window.location.reload();
      }, 2500);
    } catch (e) {}
  }());
}());
