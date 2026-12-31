(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.StudioMotion = api;
}(this, function () {
  'use strict';

  // 暗房微交互底座（CEP / UXP 共用唯一源，ES5 兼容 Chromium 61）。
  // 设计原则：
  //   1. 原生 <select> 保留唯一 DOM id 与 change 事件真值，仅在桌面 CEP 环境下
  //      套一层 .ui-select 视觉壳；UXP 或减弱动效下自动回落原生控件。
  //   2. 静止零消耗：仅在点阵加载运行期跑 requestAnimationFrame，停止即 cancel。

  function isUxpHost() {
    if (typeof window === 'undefined') return true;
    if (window.uxp || window.__UXP__) return true;
    try {
      return typeof navigator !== 'undefined' && /UXP/i.test(navigator.userAgent || '');
    } catch (e) {
      return false;
    }
  }

  function reducedMotion() {
    try {
      return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (e) {
      return false;
    }
  }

  var openSelectBox = null;
  var globalListenersBound = false;

  function closeOpenSelect() {
    if (!openSelectBox) return;
    openSelectBox.classList.remove('is-open');
    openSelectBox.classList.remove('flip-up');
    var trig = openSelectBox.querySelector('.ui-select-trigger');
    if (trig) trig.setAttribute('aria-expanded', 'false');
    openSelectBox = null;
  }

  function bindGlobalSelectListeners() {
    if (globalListenersBound || typeof document === 'undefined') return;
    globalListenersBound = true;
    document.addEventListener('click', function () { closeOpenSelect(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && openSelectBox) closeOpenSelect();
    });
  }

  function enhanceSelect(sel) {
    if (!sel || typeof document === 'undefined') return;
    if (isUxpHost() || reducedMotion()) return;
    bindGlobalSelectListeners();

    var box = sel.parentNode && sel.parentNode.classList && sel.parentNode.classList.contains('ui-select')
      ? sel.parentNode
      : null;

    if (!box) {
      box = document.createElement('div');
      box.className = 'ui-select';
      sel.parentNode.insertBefore(box, sel);
      box.appendChild(sel);
      sel.classList.add('ui-select-native');
      sel.tabIndex = -1;

      var trig = document.createElement('button');
      trig.type = 'button';
      trig.className = 'ui-select-trigger';
      trig.setAttribute('aria-haspopup', 'listbox');
      trig.setAttribute('aria-expanded', 'false');
      trig.innerHTML = '<span class="ui-select-text"></span>'
        + '<svg class="ui-select-chevron" viewBox="0 0 12 8" aria-hidden="true"><path d="M1.5 1.75L6 6.25L10.5 1.75"/></svg>';

      var menu = document.createElement('div');
      menu.className = 'ui-select-menu';
      menu.setAttribute('role', 'listbox');

      box.appendChild(trig);
      box.appendChild(menu);

      trig.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (sel.disabled) return;
        var willOpen = !box.classList.contains('is-open');
        closeOpenSelect();
        if (!willOpen) return;
        var rect = trig.getBoundingClientRect();
        var winH = (typeof window !== 'undefined' && window.innerHeight) || 700;
        var panelEl = box.closest ? box.closest('.panel') : null;
        var panelRect = panelEl ? panelEl.getBoundingClientRect() : null;
        var spaceBelowVp = winH - rect.bottom;
        var spaceBelowPanel = panelRect ? (panelRect.bottom - rect.bottom) : spaceBelowVp;
        var spaceBelow = Math.min(spaceBelowVp, spaceBelowPanel);
        var needH = Math.min(216, Math.max(80, sel.options.length * 30 + 10));
        var spaceAbove = panelRect ? Math.min(rect.top, rect.top - panelRect.top) : rect.top;
        var shouldFlipUp = spaceBelow < needH && (spaceAbove >= needH || spaceAbove > spaceBelow);
        box.classList.toggle('flip-up', shouldFlipUp);
        menu.style.maxHeight = shouldFlipUp
          ? ''
          : (spaceBelowVp < 224 ? Math.max(120, Math.floor(spaceBelowVp - 12)) + 'px' : '');
        box.classList.add('is-open');
        trig.setAttribute('aria-expanded', 'true');
        openSelectBox = box;
      });

      trig.addEventListener('keydown', function (ev) {
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          if (!box.classList.contains('is-open')) { trig.click(); return; }
          var opts = menu.querySelectorAll('.ui-select-opt:not(:disabled)');
          if (!opts.length) return;
          var curIdx = -1;
          for (var i = 0; i < opts.length; i++) {
            if (opts[i].classList.contains('is-hi') || opts[i].classList.contains('is-selected')) curIdx = i;
          }
          if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
            var nextIdx = ev.key === 'ArrowDown'
              ? (curIdx + 1) % opts.length
              : (curIdx - 1 + opts.length) % opts.length;
            for (var j = 0; j < opts.length; j++) opts[j].classList.toggle('is-hi', j === nextIdx);
            if (opts[nextIdx].scrollIntoView) opts[nextIdx].scrollIntoView({ block: 'nearest' });
          } else {
            var hi = menu.querySelector('.ui-select-opt.is-hi');
            if (hi) hi.click();
            else closeOpenSelect();
          }
        }
      });

      sel.addEventListener('change', function () {
        syncSelect(sel);
      });
    }

    syncSelect(sel);
  }

  function syncSelect(sel) {
    if (!sel || !sel.parentNode || !sel.parentNode.classList || !sel.parentNode.classList.contains('ui-select')) return;
    var box = sel.parentNode;
    var trig = box.querySelector('.ui-select-trigger');
    var menu = box.querySelector('.ui-select-menu');
    if (!trig || !menu) return;

    trig.disabled = !!sel.disabled;
    var txt = trig.querySelector('.ui-select-text');
    var selectedOpt = sel.options[sel.selectedIndex];
    if (txt) txt.textContent = selectedOpt ? selectedOpt.textContent : '';

    menu.innerHTML = '';
    var pill = document.createElement('div');
    pill.className = 'ui-select-hover-pill';
    menu.appendChild(pill);

    function movePill(btn) {
      if (!btn) { pill.style.opacity = '0'; return; }
      pill.style.opacity = '1';
      pill.style.transform = 'translateY(' + btn.offsetTop + 'px)';
    }
    menu.onmouseleave = function () { pill.style.opacity = '0'; };

    for (var i = 0; i < sel.options.length; i++) {
      (function (opt, idx) {
        if (opt.hidden || (opt.classList && opt.classList.contains('hidden'))) return;
        var btn = document.createElement('button');
        btn.type = 'button';
        var isAction = opt.value === '__save__' || opt.value === '__delete__';
        var isSel = idx === sel.selectedIndex && !isAction;
        btn.className = 'ui-select-opt' + (isSel ? ' is-selected' : '') + (isAction ? ' is-action' : '');
        btn.disabled = !!opt.disabled;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
        btn.style.animationDelay = Math.min(idx * 14, 70) + 'ms';
        btn.innerHTML = '<span class="ui-select-opt-label"></span>'
          + '<svg class="ui-select-check" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>';
        btn.querySelector('.ui-select-opt-label').textContent = opt.textContent;
        btn.addEventListener('mouseenter', function () {
          if (!btn.disabled) movePill(btn);
        });
        btn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          if (btn.disabled) return;
          sel.value = opt.value;
          closeOpenSelect();
          syncSelect(sel);
          try {
            var evt = document.createEvent('HTMLEvents');
            evt.initEvent('change', true, false);
            sel.dispatchEvent(evt);
          } catch (e) {
            if (typeof sel.onchange === 'function') sel.onchange();
          }
        });
        menu.appendChild(btn);
      })(sel.options[i], i);
    }
  }

  function enhanceAllSelects(rootEl) {
    var scope = rootEl || (typeof document !== 'undefined' ? document : null);
    if (!scope || isUxpHost() || reducedMotion()) return;
    var list = scope.querySelectorAll('select');
    for (var i = 0; i < list.length; i++) enhanceSelect(list[i]);
  }

  // ── 弹性滑动选框 ──────────────────────────────────────────────────────────
  var thumbTracks = [];
  var thumbResizeBound = false;

  function bindThumbResize() {
    if (thumbResizeBound || typeof window === 'undefined' || !window.addEventListener) return;
    thumbResizeBound = true;
    window.addEventListener('resize', function () {
      syncAllThumbs(true);
    });
  }

  function ensureThumb(track) {
    if (!track || typeof document === 'undefined') return null;
    var thumb = track.querySelector('.seg-thumb');
    if (!thumb) {
      thumb = document.createElement('span');
      thumb.className = 'seg-thumb no-anim';
      thumb.setAttribute('aria-hidden', 'true');
      track.insertBefore(thumb, track.firstChild);
    }
    track.classList.add('has-thumb');
    if (thumbTracks.indexOf(track) < 0) thumbTracks.push(track);
    bindThumbResize();
    return thumb;
  }

  function syncThumb(track, instant) {
    if (!track) return;
    var thumb = ensureThumb(track);
    if (!thumb) return;
    var active = track.querySelector('.active, .on');
    if (!active) {
      thumb.style.opacity = '0';
      return;
    }
    var w = active.offsetWidth;
    var h = active.offsetHeight;
    if (!(w > 0 && h > 0)) {
      thumb.style.opacity = '0';
      return;
    }
    var x = active.offsetLeft;
    var y = active.offsetTop;
    if (instant || reducedMotion()) thumb.classList.add('no-anim');
    else thumb.classList.remove('no-anim');
    thumb.style.opacity = '1';
    thumb.style.width = w + 'px';
    thumb.style.height = h + 'px';
    thumb.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    if (instant) {
      thumb.offsetWidth;
      thumb.classList.remove('no-anim');
    }
    // 若同一帧内后续 DOM 增删触发竖向滚动条显隐（容器宽度变化），下一帧无感补齐位置，避免胶囊错位。
    if (typeof requestAnimationFrame === 'function') {
      if (track.__thumbSyncRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(track.__thumbSyncRaf);
      }
      track.__thumbSyncRaf = requestAnimationFrame(function () {
        track.__thumbSyncRaf = 0;
        if (typeof document !== 'undefined' && document.body && !document.body.contains(track)) return;
        var cur = track.querySelector('.active, .on');
        if (!cur || !(cur.offsetWidth > 0 && cur.offsetHeight > 0)) return;
        if (cur.offsetLeft !== x || cur.offsetTop !== y || cur.offsetWidth !== w || cur.offsetHeight !== h) {
          syncThumb(track, true);
        }
      });
    }
  }

  function syncAllThumbs(instant) {
    var forceInstant = instant !== false;
    for (var i = thumbTracks.length - 1; i >= 0; i--) {
      var trk = thumbTracks[i];
      if (!trk || (typeof document !== 'undefined' && document.body && !document.body.contains(trk))) {
        thumbTracks.splice(i, 1);
        continue;
      }
      if (trk.offsetWidth > 0 && (!trk.classList || !trk.classList.contains('hidden'))) {
        syncThumb(trk, forceInstant);
      }
    }
  }

  // ── 琥珀双焦点呼吸点阵加载（纯色暗房底，绝不叠扫光） ─────────────────────
  var dotRaf = 0;
  var dotStart = 0;

  function drawDotMatrix(canvas, now) {
    if (!canvas || !canvas.getContext) return false;
    var ctx = canvas.getContext('2d');
    if (!ctx) return false;
    var w = canvas.width;
    var h = canvas.height;
    var accent = '#e9a33f';
    var muted = '#3d3d41';
    try {
      var cs = getComputedStyle(document.documentElement);
      accent = (cs.getPropertyValue('--accent') || accent).trim();
      muted = (cs.getPropertyValue('--line-strong') || muted).trim();
    } catch (e) {}
    var staticMode = reducedMotion();
    var t = staticMode ? 1.1 : (now - dotStart) / 1000;

    ctx.clearRect(0, 0, w, h);
    var cols = 14;
    var rows = 8;
    var padX = 14;
    var padY = 12;
    var gapX = (w - padX * 2) / (cols - 1);
    var gapY = (h - padY * 2) / (rows - 1);

    var f1x = 0.5 + 0.34 * Math.sin(t * 1.35);
    var f1y = 0.5 + 0.34 * Math.cos(t * 1.05);
    var f2x = 0.5 + 0.36 * Math.cos(t * 0.95 + 1.8);
    var f2y = 0.5 + 0.30 * Math.sin(t * 1.45 + 0.9);

    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var nx = c / (cols - 1);
        var ny = r / (rows - 1);
        var d1 = Math.sqrt((nx - f1x) * (nx - f1x) + (ny - f1y) * (ny - f1y));
        var d2 = Math.sqrt((nx - f2x) * (nx - f2x) + (ny - f2y) * (ny - f2y));
        var energy = Math.max(0, 1 - Math.min(d1, d2) / 0.44);
        energy = energy * energy * (3 - 2 * energy);

        var radius = 2.1 + energy * 3.1;
        ctx.beginPath();
        ctx.arc(padX + c * gapX, padY + r * gapY, radius, 0, Math.PI * 2);
        ctx.fillStyle = energy > 0.22 ? accent : muted;
        ctx.globalAlpha = energy > 0.22 ? (0.3 + energy * 0.7) : 0.42;
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    return !staticMode;
  }

  function startDotMatrix(canvas) {
    stopDotMatrix();
    if (!canvas || typeof requestAnimationFrame !== 'function') return;
    dotStart = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    function tick(now) {
      if (!canvas.parentNode || (canvas.parentNode.classList && canvas.parentNode.classList.contains('hidden'))) {
        dotRaf = 0;
        return;
      }
      var keep = drawDotMatrix(canvas, now);
      if (keep) dotRaf = requestAnimationFrame(tick);
      else dotRaf = 0;
    }
    dotRaf = requestAnimationFrame(tick);
  }

  function stopDotMatrix() {
    if (dotRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(dotRaf);
    }
    dotRaf = 0;
  }

  // ── 主按钮极克制物理微拉（±2.5px） ────────────────────────────────────────
  function bindSubtlePull(btn) {
    if (!btn || typeof window === 'undefined' || isUxpHost() || reducedMotion()) return;
    if (btn.__subtlePullBound) return;
    btn.__subtlePullBound = true;
    var down = false;
    var sx = 0;
    var sy = 0;
    btn.addEventListener('mousedown', function (ev) {
      if (ev.button !== 0 || btn.disabled) return;
      down = true;
      sx = ev.clientX;
      sy = ev.clientY;
      btn.classList.add('is-pulling');
    });
    window.addEventListener('mousemove', function (ev) {
      if (!down) return;
      var dx = Math.max(-2.5, Math.min(2.5, (ev.clientX - sx) * 0.14));
      var dy = Math.max(-2, Math.min(2, (ev.clientY - sy) * 0.14));
      btn.style.transform = 'translate(' + dx.toFixed(2) + 'px,' + dy.toFixed(2) + 'px) scale(.985)';
    });
    window.addEventListener('mouseup', function () {
      if (!down) return;
      down = false;
      btn.classList.remove('is-pulling');
      btn.style.transform = '';
    });
  }

  return {
    enhanceSelect: enhanceSelect,
    syncSelect: syncSelect,
    enhanceAllSelects: enhanceAllSelects,
    closeOpenSelect: closeOpenSelect,
    syncThumb: syncThumb,
    syncAllThumbs: syncAllThumbs,
    startDotMatrix: startDotMatrix,
    stopDotMatrix: stopDotMatrix,
    bindSubtlePull: bindSubtlePull
  };
}));
