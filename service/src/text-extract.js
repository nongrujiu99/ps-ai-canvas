'use strict';

const sharp = require('sharp');
const { problem } = require('./contract');

const EXTRACT_LAYER_DEPTHS = new Set(['bg_text', 'bg_subject_text']);
const FONT_STYLES = new Set(['sans', 'serif', 'handwriting', 'display', 'mono']);
const TEXT_ALIGNS = new Set(['left', 'center', 'right']);

function buildTextExtractPrompt(userPrompt) {
  const clean = String(userPrompt || '').trim();
  return [
    '你是一个专业的图像文字排版分析引擎。请识别这张图片中所有需要提取的可读文字区域，并严格只返回 JSON，不要输出任何额外说明或 Markdown 围栏以外的文字。',
    '输出 JSON 格式必须为：',
    '{"items":[{"text":"文字内容(同段多行用\\n分隔)","box_2d":[ymin,xmin,ymax,xmax],"color":"#RRGGBB","font_size_norm":40,"font_style":"sans|serif|handwriting|display|mono","font_weight":"normal|bold","align":"left|center|right","angle":0,"writing_mode":"horizontal|vertical","has_shadow":false,"spans":[{"text":"片段","color":"#RRGGBB","font_weight":"normal|bold"}]}]}',
    '字段要求：',
    '1. box_2d 使用 0~1000 归一化整数坐标 [ymin, xmin, ymax, xmax]，紧密贴合文字自身笔画轮廓（不要包含周围空白背景，切勿把上方的皇冠、下方手绘曲线、图标符号如音符或外圈边框框进 box_2d）；提取海报所有可编辑横竖排文案（含主副标题、卖点文案、方/圆形角标与徽章内的横排主文字、底部小字注释），仅跳过沿圆周弧形排列的环绕微字（如印章外环编号/英文环字）与实物瓶身自带印刷。',
    '2. color 为文字主体的十六进制颜色（如 #FFFFFF、#1A1A1A）。',
    '3. font_size_norm 为文字实际像素字号占当前图片总高度的千分比（0~1000 整数；中文单行字号约等于包围盒高度的 0.92~1.05 倍）。',
    '4. 同一视觉段落或连续换行标题合并为一个 item；若整句同色同字重可省略 spans；仅当同一 item 内存在多种颜色或局部加粗时，必须拆成多段 spans 按顺序覆盖完整 text（如 [{"text":"高亮前段","color":"#1E68B0","font_weight":"bold"},{"text":"后段正文","color":"#222222","font_weight":"normal"}]）。',
    '5. 若文字带有明显的深色投影或发光描边以增强可读性（如照片上的白字），设 has_shadow 为 true。',
    '6. 若图片中没有任何可读文字，返回 {"items":[]}。',
    clean ? '用户补充提取要求：' + clean : ''
  ].filter(Boolean).join('\n');
}

function buildTextErasePrompt(userPrompt) {
  const clean = String(userPrompt || '').trim();
  const base = '选区背景自然补全：用每个选区紧邻四边的局部卡片、横幅或底纹固有色彩与渐变（如红牌保持饱满红底、米白条幅保持米白）向内无缝延展填平，'
    + '去掉选区内的前景字样、立体浮雕描边与投影，避免填入灰白空白块或大背景底色，也不要留下轮廓或涂抹痕迹。';
  return clean ? base + '补充背景要求：' + clean : base;
}

function buildTextEraseFallbackPrompt(userPrompt) {
  const clean = String(userPrompt || '').trim();
  const base = '局部排版背景自然延续：用紧邻四边的局部卡片底色、渐变纹理与柔和光影向内填平选中区，'
    + '平滑还原饱满底色并避免出现灰白空白块或轮廓残影。';
  return clean ? base + '补充背景要求：' + clean : base;
}

function normalizeHexColor(value) {
  const raw = String(value || '').trim();
  const full = /^#?([0-9a-f]{6})$/i.exec(raw);
  if (full) return '#' + full[1].toUpperCase();
  const short = /^#?([0-9a-f]{3})$/i.exec(raw);
  if (short) {
    const c = short[1].toUpperCase();
    return '#' + c[0] + c[0] + c[1] + c[1] + c[2] + c[2];
  }
  return '#111111';
}

function extractJsonPayload(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    return JSON.parse(candidate);
  } catch (_) {
    const objStart = candidate.indexOf('{');
    const objEnd = candidate.lastIndexOf('}');
    if (objStart >= 0 && objEnd > objStart) {
      try { return JSON.parse(candidate.slice(objStart, objEnd + 1)); } catch (_) {}
    }
    const arrStart = candidate.indexOf('[');
    const arrEnd = candidate.lastIndexOf(']');
    if (arrStart >= 0 && arrEnd > arrStart) {
      try { return JSON.parse(candidate.slice(arrStart, arrEnd + 1)); } catch (_) {}
    }
    return null;
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function parseExtractedText(rawText, region, canvas) {
  const parsed = extractJsonPayload(rawText);
  if (!parsed || (typeof parsed !== 'object')) {
    throw problem('TEXT_EXTRACT_INVALID', '模型返回的文字结构数据无法解析，请重试或切换模型。');
  }
  const rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.items) ? parsed.items : null);
  if (!rawItems) {
    throw problem('TEXT_EXTRACT_INVALID', '模型返回缺少 items 文字列表，请重试。');
  }

  const reg = region || { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
  const regW = Math.max(1, reg.right - reg.left);
  const regH = Math.max(1, reg.bottom - reg.top);
  const out = [];

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.text || '').replace(/\r\n/g, '\n').trim();
    if (!content) continue;
    const box = Array.isArray(item.box_2d) ? item.box_2d : (Array.isArray(item.box) ? item.box : null);
    if (!box || box.length < 4) continue;

    const ymin = clamp(Number(box[0]), 0, 1000);
    const xmin = clamp(Number(box[1]), 0, 1000);
    const ymax = clamp(Number(box[2]), 0, 1000);
    const xmax = clamp(Number(box[3]), 0, 1000);
    if (![ymin, xmin, ymax, xmax].every(Number.isFinite)) continue;
    if (ymax <= ymin || xmax <= xmin) continue;

    const left = clamp(reg.left + Math.round((xmin / 1000) * regW), 0, canvas.width - 1);
    const top = clamp(reg.top + Math.round((ymin / 1000) * regH), 0, canvas.height - 1);
    const right = clamp(reg.left + Math.round((xmax / 1000) * regW), left + 1, canvas.width);
    const bottom = clamp(reg.top + Math.round((ymax / 1000) * regH), top + 1, canvas.height);

    const boxW = right - left;
    const boxH = bottom - top;
    if (boxW < 4 || boxH < 4) continue;

    const lines = content.split('\n').filter((line) => line.length > 0).length || 1;
    const writingMode = String(item.writing_mode || '').trim().toLowerCase() === 'vertical' ? 'vertical' : 'horizontal';
    let angle = Number(item.angle);
    if (!Number.isFinite(angle)) angle = 0;
    angle = clamp(angle, -180, 180);
    if (Math.abs(angle) < 2) angle = 0;
    const hasCJK = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(content);
    const heightRatio = hasCJK ? 0.92 : 0.85;
    const thickness = effectiveTextThickness(boxW, boxH, angle, writingMode);
    const estSize = Math.round((thickness / lines) * heightRatio);
    let fontSize = estSize;
    const normVal = Number(item.font_size_norm);
    if (Number.isFinite(normVal) && normVal > 0 && normVal <= 1000) {
      const fromNorm = Math.round((normVal / 1000) * regH);
      fontSize = clamp(fromNorm, Math.max(8, Math.round(estSize * 0.65)), Math.max(10, Math.round(estSize * 1.4)));
    }
    fontSize = clamp(fontSize, 8, 2000);

    const rawStyle = String(item.font_style || '').trim().toLowerCase();
    const fontStyle = FONT_STYLES.has(rawStyle) ? rawStyle : 'sans';
    const fontWeight = String(item.font_weight || '').trim().toLowerCase() === 'bold' ? 'bold' : 'normal';
    const rawAlign = String(item.align || '').trim().toLowerCase();
    const align = TEXT_ALIGNS.has(rawAlign) ? rawAlign : 'left';
    const mainColor = normalizeHexColor(item.color);
    let spans;
    if (Array.isArray(item.spans) && item.spans.length > 1) {
      const cleanSpans = [];
      let joined = '';
      for (const sp of item.spans) {
        if (!sp || typeof sp !== 'object') continue;
        const spText = String(sp.text || '').replace(/\r\n/g, '\n');
        if (!spText) continue;
        joined += spText;
        cleanSpans.push({
          text: spText,
          color: sp.color ? normalizeHexColor(sp.color) : mainColor,
          fontWeight: String(sp.font_weight || '').trim().toLowerCase() === 'bold' ? 'bold' : fontWeight
        });
      }
      if (cleanSpans.length > 1 && joined.replace(/\s+/g, '') === content.replace(/\s+/g, '')) {
        spans = cleanSpans;
      }
    }

    out.push({
      text: content,
      left,
      top,
      right,
      bottom,
      fontSize,
      color: mainColor,
      fontStyle,
      fontWeight,
      align,
      angle: Math.round(angle * 10) / 10,
      writingMode,
      ...(item.has_shadow ? { hasShadow: true } : {}),
      ...(spans ? { spans } : {})
    });
  }

  return out;
}

function hexToRgbTuple(hex) {
  const clean = normalizeHexColor(hex).slice(1);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ];
}

function minDistToTargets(r, g, b, targets) {
  let best = Infinity;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const dr = r - t[0];
    const dg = g - t[1];
    const db = b - t[2];
    const d = Math.sqrt(dr * dr + dg * dg + db * db);
    if (d < best) best = d;
  }
  return best;
}

function collectItemTargets(item) {
  const targets = [hexToRgbTuple(item.color)];
  if (Array.isArray(item.spans)) {
    for (const sp of item.spans) {
      if (sp && sp.color) targets.push(hexToRgbTuple(sp.color));
    }
  }
  return targets;
}

function axisPadBounds(item, width, height) {
  const w = Math.max(1, item.right - item.left);
  const h = Math.max(1, item.bottom - item.top);
  const padX = clamp(Math.round(Math.min(w, h) * 0.12), 4, 14);
  const padY = clamp(Math.round(Math.min(w, h) * 0.08), 3, 10);
  return {
    l: Math.max(0, Math.floor(item.left - padX)),
    t: Math.max(0, Math.floor(item.top - padY)),
    r: Math.min(width, Math.ceil(item.right + padX)),
    b: Math.min(height, Math.ceil(item.bottom + padY))
  };
}

function analyzeCompactBadge(origRaw, width, height, item, targets, l, t, r, b, inZone) {
  const origW = Math.max(1, item.right - item.left);
  const origH = Math.max(1, item.bottom - item.top);
  if (origW > 170 || origH > 170 || Math.abs(Number(item.angle) || 0) >= 2) return null;

  const il = Math.max(0, Math.floor(item.left));
  const it = Math.max(0, Math.floor(item.top));
  const ir = Math.min(width, Math.ceil(item.right));
  const ib = Math.min(height, Math.ceil(item.bottom));
  if (ir - il < 6 || ib - it < 6) return null;

  const area = (ir - il) * (ib - it);
  const step = area <= 20000 ? 1 : 2;
  const inRs = [];
  const inGs = [];
  const inBs = [];
  for (let y = it; y < ib; y += step) {
    for (let x = il; x < ir; x += step) {
      const idx = (y * width + x) * 4;
      const pr = origRaw[idx];
      const pg = origRaw[idx + 1];
      const pb = origRaw[idx + 2];
      if (minDistToTargets(pr, pg, pb, targets) < 48) continue;
      inRs.push(pr);
      inGs.push(pg);
      inBs.push(pb);
    }
  }
  if (inRs.length < 16) return null;

  const numSort = (a, c) => a - c;
  inRs.sort(numSort);
  inGs.sort(numSort);
  inBs.sort(numSort);
  const mid = Math.floor(inRs.length / 2);
  const inR = inRs[mid];
  const inG = inGs[mid];
  const inB = inBs[mid];

  // 用中位数截尾方差抵抗圆角/金框边缘占用的 20%~30% 异色角像素
  let inlierCount = 0;
  let trimmedVar = 0;
  for (let i = 0; i < inRs.length; i++) {
    const dr = inRs[i] - inR;
    const dg = inGs[i] - inG;
    const db = inBs[i] - inB;
    if (Math.hypot(dr, dg, db) <= 42) {
      inlierCount++;
      trimmedVar += dr * dr + dg * dg + db * db;
    }
  }
  if (inlierCount < 16 || (inlierCount / inRs.length) < 0.62) return null;
  const trimmedStddev = Math.sqrt(trimmedVar / (inlierCount * 3));
  if (trimmedStddev > 46) return null;
  if (minDistToTargets(inR, inG, inB, targets) < 45) return null;

  let outerCount = 0;
  let mismatchCount = 0;
  let outerVar = 0;
  let haloCount = 0;
  let haloMismatchCount = 0;
  let haloVar = 0;
  const oStepX = Math.max(1, Math.floor((r - l) / 20));
  const oStepY = Math.max(1, Math.floor((b - t) / 14));
  const sampleRing = (x, y, onHalo) => {
    const idx = (y * width + x) * 4;
    const dr = origRaw[idx] - inR;
    const dg = origRaw[idx + 1] - inG;
    const db = origRaw[idx + 2] - inB;
    const d = Math.hypot(dr, dg, db);
    if (onHalo) {
      haloCount++;
      haloVar += dr * dr + dg * dg + db * db;
      if (d >= 45) haloMismatchCount++;
    } else {
      outerCount++;
      outerVar += dr * dr + dg * dg + db * db;
      if (d >= 45) mismatchCount++;
    }
  };
  for (let x = l; x < r; x += oStepX) {
    sampleRing(x, t, false);
    sampleRing(x, b - 1, false);
  }
  for (let y = t + oStepY; y < b - 1; y += oStepY) {
    sampleRing(l, y, false);
    sampleRing(r - 1, y, false);
  }
  // 单字红圆「赠」或白底圆章「特证」的紧致字框常比外圈略小 8~14px，需外探 ±14px 环圈识别其「悬浮小贴纸」身份
  const hl = Math.max(0, l - 14);
  const ht = Math.max(0, t - 14);
  const hr = Math.min(width, r + 14);
  const hb = Math.min(height, b + 14);
  const hStepX = Math.max(1, Math.floor((hr - hl) / 20));
  const hStepY = Math.max(1, Math.floor((hb - ht) / 16));
  for (let x = hl; x < hr; x += hStepX) {
    sampleRing(x, ht, true);
    sampleRing(x, hb - 1, true);
  }
  for (let y = ht + hStepY; y < hb - 1; y += hStepY) {
    sampleRing(hl, y, true);
    sampleRing(hr - 1, y, true);
  }
  if (!outerCount) return null;
  const outerStddev = Math.max(
    Math.sqrt(outerVar / (outerCount * 3)),
    haloCount ? Math.sqrt(haloVar / (haloCount * 3)) : 0
  );
  const mismatchRate = Math.max(
    mismatchCount / outerCount,
    haloCount ? (haloMismatchCount / haloCount) : 0
  );
  const inLum = 0.299 * inR + 0.587 * inG + 0.114 * inB;
  const inChroma = Math.max(inR, inG, inB) - Math.min(inR, inG, inB);
  const extThresh = clamp(Math.round(trimmedStddev * 2.2 + 44), 48, 82);

  // 场景 A：红圆/暗圆/金框角标（内部底色饱和或深暗，外扩矩形或紧邻 ±14px 存在异色瓶盖/白墙/金框）
  if (mismatchRate >= 0.10 && (inLum < 200 || inChroma >= 35)) {
    const pad = 16;
    const xl = Math.max(0, l - pad);
    const xt = Math.max(0, t - pad);
    const xr = Math.min(width, r + pad);
    const xb = Math.min(height, b + pad);
    const ew = xr - xl;
    const eh = xb - xt;
    const ext = new Uint8Array(ew * eh);
    const q = [];
    const distIn = (x, y) => {
      const idx = (y * width + x) * 4;
      return Math.hypot(origRaw[idx] - inR, origRaw[idx + 1] - inG, origRaw[idx + 2] - inB);
    };
    const pushIfExt = (gx, gy) => {
      const lx = gx - xl;
      const ly = gy - xt;
      const p = ly * ew + lx;
      if (ext[p]) return;
      if (distIn(gx, gy) <= extThresh) return;
      ext[p] = 1;
      q.push(lx, ly);
    };
    for (let x = xl; x < xr; x++) {
      pushIfExt(x, xt);
      pushIfExt(x, xb - 1);
    }
    for (let y = xt; y < xb; y++) {
      pushIfExt(xl, y);
      pushIfExt(xr - 1, y);
    }
    for (let y = t; y < b; y++) {
      for (let x = l; x < r; x++) {
        if (x < il - 1 || x >= ir + 1 || y < it - 1 || y >= ib + 1) pushIfExt(x, y);
      }
    }
    let qHead = 0;
    const dirs4 = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    while (qHead < q.length) {
      const cx = q[qHead++];
      const cy = q[qHead++];
      for (let k = 0; k < 4; k++) {
        const nx = cx + dirs4[k][0];
        const ny = cy + dirs4[k][1];
        if (nx < 0 || nx >= ew || ny < 0 || ny >= eh) continue;
        const np = ny * ew + nx;
        if (ext[np]) continue;
        if (distIn(xl + nx, xt + ny) <= extThresh) continue;
        ext[np] = 1;
        q.push(nx, ny);
      }
    }
    // 封闭外部向内腐蚀 2px，并保留文字中心极近内边的高对比笔画（防贴边字尖残留），输出 domainMask 与紧致笔画 mask
    const safeDomain = new Uint8Array(ew * eh);
    const solidMask = [];
    for (let y = t; y < b; y++) {
      const ly = y - xt;
      for (let x = l; x < r; x++) {
        if (!inZone(x, y)) continue;
        const lx = x - xl;
        const pos = ly * ew + lx;
        let nearExt = false;
        for (let dy = -2; dy <= 2 && !nearExt; dy++) {
          const ny = ly + dy;
          if (ny < 0 || ny >= eh) { nearExt = true; break; }
          for (let dx = -2; dx <= 2; dx++) {
            const nx = lx + dx;
            if (nx < 0 || nx >= ew || ext[ny * ew + nx]) {
              nearExt = true;
              break;
            }
          }
        }
        if (!nearExt) {
          safeDomain[pos] = 1;
          solidMask.push(y * width + x);
        }
      }
    }
    if (solidMask.length >= Math.max(16, Math.round(origW * origH * 0.22))) {
      return {
        mode: 'enclosed',
        il, it, ir, ib,
        xl, xt, xr, xb, ew, eh,
        inR, inG, inB, trimmedStddev, extThresh,
        safeDomain, ext, solidMask
      };
    }
  }

  // 场景 B：浅白/冰蓝圆形认证印章（底色极浅、外周含环形微字或外环边线，用文字高反差笔画核微量膨胀 2px 避免破坏外环微字）
  if (inLum >= 185 && minDistToTargets(inR, inG, inB, targets) >= 75 && outerStddev >= 18) {
    const sl = Math.max(0, il - 2);
    const st = Math.max(0, it - 2);
    const sr = Math.min(width, ir + 2);
    const sb = Math.min(height, ib + 2);
    const ew = sr - sl;
    const eh = sb - st;
    const safeDomain = new Uint8Array(ew * eh);
    safeDomain.fill(1);
    const strokeMask = [];
    const seeds = [];
    for (let y = it; y < ib; y++) {
      for (let x = il; x < ir; x++) {
        const idx = (y * width + x) * 4;
        const pr = origRaw[idx];
        const pg = origRaw[idx + 1];
        const pb = origRaw[idx + 2];
        if (minDistToTargets(pr, pg, pb, targets) <= 120 && Math.hypot(pr - inR, pg - inG, pb - inB) >= 24) {
          seeds.push(x, y);
        }
      }
    }
    if (seeds.length >= 12) {
      const seen = new Uint8Array(ew * eh);
      for (let i = 0; i < seeds.length; i += 2) {
        const sx = seeds[i];
        const sy = seeds[i + 1];
        const y0 = Math.max(st, sy - 2);
        const y1 = Math.min(sb - 1, sy + 2);
        const x0 = Math.max(sl, sx - 2);
        const x1 = Math.min(sr - 1, sx + 2);
        for (let gy = y0; gy <= y1; gy++) {
          for (let gx = x0; gx <= x1; gx++) {
            const pos = (gy - st) * ew + (gx - sl);
            if (!seen[pos]) {
              seen[pos] = 1;
              strokeMask.push(gy * width + gx);
            }
          }
        }
      }
      return {
        mode: 'pale_seal',
        il, it, ir, ib,
        xl: sl, xt: st, xr: sr, xb: sb, ew, eh,
        inR, inG, inB, trimmedStddev, extThresh,
        safeDomain, ext: null, solidMask: strokeMask
      };
    }
  }

  return null;
}

function tryProtectCompactBadge(origRaw, width, height, buf, item, targets, l, t, r, b, inZone) {
  const analysis = analyzeCompactBadge(origRaw, width, height, item, targets, l, t, r, b, inZone);
  if (!analysis) return false;
  for (let i = 0; i < analysis.solidMask.length; i++) {
    buf[analysis.solidMask[i]] = 255;
  }
  return true;
}

async function fillCompactBadgesLocally(pngBytes, items, canvas, selectionMaskBytes) {
  const handledIndices = new Set();
  if (!pngBytes || !Array.isArray(items) || !items.length) {
    return { pngBytes, handledIndices };
  }
  const width = Math.max(1, Math.round(canvas.width));
  const height = Math.max(1, Math.round(canvas.height));
  const raw = await sharp(pngBytes).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer();
  const sel = selectionMaskBytes
    ? await sharp(selectionMaskBytes).resize(width, height, { fit: 'fill', kernel: 'nearest' }).removeAlpha().greyscale().raw().toBuffer()
    : null;

  for (let idxItem = 0; idxItem < items.length; idxItem++) {
    const item = items[idxItem];
    if (!item || Math.abs(Number(item.angle) || 0) >= 2) continue;
    const { l, t, r, b } = axisPadBounds(item, width, height);
    if (r - l < 4 || b - t < 4) continue;
    if (sel) {
      let hasSel = false;
      for (let y = Math.floor(item.top); y < Math.ceil(item.bottom) && !hasSel; y++) {
        for (let x = Math.floor(item.left); x < Math.ceil(item.right); x++) {
          if (y >= 0 && y < height && x >= 0 && x < width && sel[y * width + x] >= 128) {
            hasSel = true;
            break;
          }
        }
      }
      if (!hasSel) continue;
    }

    const targets = collectItemTargets(item);
    const info = analyzeCompactBadge(raw, width, height, item, targets, l, t, r, b, () => true);
    // 只有底色平滑均勻/柔漸變的徽章（trimmedStddev <= 34）才走本地精準插值補底；複雜花紋角標仍交由 NB3 重繪
    if (!info || info.trimmedStddev > 34) continue;

    const { il, it, ir, ib, xl, xt, xr, xb, ew, eh, inR, inG, inB, trimmedStddev, extThresh, safeDomain, ext } = info;
    const fillMask = new Uint8Array(ew * eh);
    const seeds = [];
    const shadowMinDist = Math.max(14, Math.round(trimmedStddev * 1.4));
    const seedContrastMin = Math.max(42, Math.round(trimmedStddev * 2.5 + 24));

    for (let y = Math.max(xt, it - 1); y < Math.min(xb, ib + 1); y++) {
      const ly = y - xt;
      for (let x = Math.max(xl, il - 1); x < Math.min(xr, ir + 1); x++) {
        const lx = x - xl;
        const pos = ly * ew + lx;
        const inExtFree = ext ? ext[pos] === 0 : safeDomain[pos] === 1;
        if (!inExtFree) continue;
        const pxIdx = (y * width + x) * 4;
        const pr = raw[pxIdx];
        const pg = raw[pxIdx + 1];
        const pb = raw[pxIdx + 2];
        const dBg = Math.hypot(pr - inR, pg - inG, pb - inB);
        const dTarget = minDistToTargets(pr, pg, pb, targets);
        const inCore = x >= il && x < ir && y >= it && y < ib;
        if ((dTarget <= 135 && dBg >= 18) || (inCore && dBg >= seedContrastMin)) {
          seeds.push(lx, ly);
          fillMask[pos] = 1;
        }
      }
    }
    if (seeds.length < 12) continue;

    for (let i = 0; i < seeds.length; i += 2) {
      const sx = seeds[i];
      const sy = seeds[i + 1];
      for (let dy = -3; dy <= 3; dy++) {
        const ny = sy + dy;
        if (ny < 0 || ny >= eh) continue;
        for (let dx = -3; dx <= 3; dx++) {
          const nx = sx + dx;
          if (nx < 0 || nx >= ew) continue;
          const nPos = ny * ew + nx;
          if (!safeDomain[nPos]) continue;
          if (Math.max(Math.abs(dx), Math.abs(dy)) <= 2) {
            fillMask[nPos] = 1;
          } else {
            const pIdx = ((xt + ny) * width + (xl + nx)) * 4;
            const dBg = Math.hypot(raw[pIdx] - inR, raw[pIdx + 1] - inG, raw[pIdx + 2] - inB);
            if (dBg >= shadowMinDist) fillMask[nPos] = 1;
          }
        }
      }
    }

    if (sel) {
      for (let ly = 0; ly < eh; ly++) {
        const gy = xt + ly;
        for (let lx = 0; lx < ew; lx++) {
          if (fillMask[ly * ew + lx] && sel[gy * width + (xl + lx)] < 128) {
            fillMask[ly * ew + lx] = 0;
          }
        }
      }
    }

    // 仅允许与 badge 底色一致（<= extThresh）的未遮罩像素提供颜色边界，彻底隔绝外圈金框/银瓶/白墙/音符渗色
    const validSrc = new Uint8Array(ew * eh);
    const rBuf = new Float32Array(ew * eh);
    const gBuf = new Float32Array(ew * eh);
    const bBuf = new Float32Array(ew * eh);
    const fillCoords = [];
    for (let ly = 0; ly < eh; ly++) {
      const gy = xt + ly;
      for (let lx = 0; lx < ew; lx++) {
        const pos = ly * ew + lx;
        const pIdx = (gy * width + (xl + lx)) * 4;
        const pr = raw[pIdx];
        const pg = raw[pIdx + 1];
        const pb = raw[pIdx + 2];
        if (fillMask[pos]) {
          rBuf[pos] = inR;
          gBuf[pos] = inG;
          bBuf[pos] = inB;
          fillCoords.push(lx, ly);
        } else {
          const dBg = Math.hypot(pr - inR, pg - inG, pb - inB);
          if (dBg <= extThresh && (!ext || ext[pos] === 0 || info.mode !== 'enclosed')) {
            validSrc[pos] = 1;
          }
          rBuf[pos] = pr;
          gBuf[pos] = pg;
          bBuf[pos] = pb;
        }
      }
    }
    if (fillCoords.length < 6) continue;

    // 120 轮高斯-赛德尔调和扩散：无损保留渐变并完美抹除前景笔画与阴影
    const iters = 120;
    for (let iter = 0; iter < iters; iter++) {
      for (let i = 0; i < fillCoords.length; i += 2) {
        const lx = fillCoords[i];
        const ly = fillCoords[i + 1];
        const pos = ly * ew + lx;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let wSum = 0;
        const accum = (nx, ny) => {
          if (nx < 0 || nx >= ew || ny < 0 || ny >= eh) return;
          const nPos = ny * ew + nx;
          if (!fillMask[nPos] && !validSrc[nPos]) return;
          sr += rBuf[nPos];
          sg += gBuf[nPos];
          sb += bBuf[nPos];
          wSum += 1;
        };
        accum(lx - 1, ly);
        accum(lx + 1, ly);
        accum(lx, ly - 1);
        accum(lx, ly + 1);
        if (wSum > 0) {
          rBuf[pos] = sr / wSum;
          gBuf[pos] = sg / wSum;
          bBuf[pos] = sb / wSum;
        }
      }
    }

    for (let i = 0; i < fillCoords.length; i += 2) {
      const lx = fillCoords[i];
      const ly = fillCoords[i + 1];
      const pos = ly * ew + lx;
      const pIdx = ((xt + ly) * width + (xl + lx)) * 4;
      raw[pIdx] = clamp(Math.round(rBuf[pos]), 0, 255);
      raw[pIdx + 1] = clamp(Math.round(gBuf[pos]), 0, 255);
      raw[pIdx + 2] = clamp(Math.round(bBuf[pos]), 0, 255);
    }
    handledIndices.add(idxItem);
  }

  if (!handledIndices.size) return { pngBytes, handledIndices };
  const outPng = await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
  return { pngBytes: outPng, handledIndices };
}

function paintProtectedSolidMask(origRaw, width, buf, item, l, t, r, b, inZone) {
  const winW = r - l;
  const winH = b - t;
  if (winW < 4 || winH < 4) return false;

  const targets = collectItemTargets(item);

  if (origRaw) {
    const height = Math.round(origRaw.length / (width * 4));
    if (tryProtectCompactBadge(origRaw, width, height, buf, item, targets, l, t, r, b, inZone)) {
      return true;
    }
  }

  // 先按完整几何区域涂白：保证字间缝隙与笔画反走样边缘全在遮罩内部，杜绝逐字贴边遮罩在底图留下空心描边残影
  let inZoneCount = 0;
  for (let y = t; y < b; y++) {
    const row = y * width;
    for (let x = l; x < r; x++) {
      if (!inZone(x, y)) continue;
      buf[row + x] = 255;
      inZoneCount++;
    }
  }
  if (!origRaw || inZoneCount < 16) return true;

  // 采样周界判定是否为干净均匀底色，同时检查目标色是否覆盖完整文字跨度（避免多色漏拆 spans 被当成异色装饰挖空）
  const perim = [];
  const stepX = Math.max(1, Math.floor(winW / 20));
  const stepY = Math.max(1, Math.floor(winH / 12));
  for (let x = l; x < r; x += stepX) {
    perim.push((t * width + x) * 4);
    perim.push(((b - 1) * width + x) * 4);
  }
  for (let y = t + stepY; y < b - 1; y += stepY) {
    perim.push((y * width + l) * 4);
    perim.push((y * width + (r - 1)) * 4);
  }
  if (!perim.length) return true;

  const rs = [];
  const gs = [];
  const bs = [];
  for (let i = 0; i < perim.length; i++) {
    const idx = perim[i];
    rs.push(origRaw[idx]);
    gs.push(origRaw[idx + 1]);
    bs.push(origRaw[idx + 2]);
  }
  const numSort = (a, c) => a - c;
  rs.sort(numSort);
  gs.sort(numSort);
  bs.sort(numSort);
  const mid = Math.floor(rs.length / 2);
  const bgR = rs[mid];
  const bgG = gs[mid];
  const bgB = bs[mid];
  let varSum = 0;
  for (let i = 0; i < perim.length; i++) {
    const idx = perim[i];
    const dr = origRaw[idx] - bgR;
    const dg = origRaw[idx + 1] - bgG;
    const db = origRaw[idx + 2] - bgB;
    varSum += dr * dr + dg * dg + db * db;
  }
  if (Math.sqrt(varSum / (perim.length * 3)) > 44) return true;
  if (minDistToTargets(bgR, bgG, bgB, targets) < 48) return true;

  const total = winW * winH;
  const seedDist = new Int16Array(total);
  seedDist.fill(-1);
  const candGrid = new Uint8Array(total);
  const sqx = [];
  const sqy = [];
  let minTX = winW;
  let maxTX = -1;
  let candCount = 0;

  for (let y = t; y < b; y++) {
    const ly = y - t;
    const rowBase = ly * winW;
    for (let x = l; x < r; x++) {
      if (!inZone(x, y)) continue;
      const idx = (y * width + x) * 4;
      const pr = origRaw[idx];
      const pg = origRaw[idx + 1];
      const pb = origRaw[idx + 2];
      const dTarget = minDistToTargets(pr, pg, pb, targets);
      const dBg = Math.hypot(pr - bgR, pg - bgG, pb - bgB);
      const chroma = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
      const lx = x - l;
      const pos = rowBase + lx;
      if (dTarget <= 105 && dBg >= 24) {
        seedDist[pos] = 0;
        sqx.push(lx);
        sqy.push(ly);
        if (lx < minTX) minTX = lx;
        if (lx > maxTX) maxTX = lx;
      } else if (dBg >= 48 && dTarget >= 125 && chroma >= 55) {
        candGrid[pos] = 1;
        candCount++;
      }
    }
  }

  const origW = Math.max(1, item.right - item.left);
  if (sqx.length < 16 || (maxTX - minTX + 1) < origW * 0.62 || !candCount) {
    return true;
  }

  // 把文字笔画向外膨胀 5px，凡是与文字膨胀区相连通的彩度像素（金属斜边/描边/高光）视为文字一部分，绝不挖空
  let sHead = 0;
  const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
  while (sHead < sqx.length) {
    const cx = sqx[sHead];
    const cy = sqy[sHead];
    sHead++;
    const d = seedDist[cy * winW + cx];
    if (d >= 5) continue;
    for (let k = 0; k < dirs.length; k++) {
      const nx = cx + dirs[k][0];
      const ny = cy + dirs[k][1];
      if (nx < 0 || nx >= winW || ny < 0 || ny >= winH) continue;
      const nPos = ny * winW + nx;
      if (seedDist[nPos] >= 0) continue;
      seedDist[nPos] = d + 1;
      sqx.push(nx);
      sqy.push(ny);
    }
  }

  // 仅对「完全脱离文字膨胀区（距离文字笔画 >= 6px）」的独立彩色连通块（如皇冠、手绘黄弧线）做局部挖黑保护
  const visited = new Uint8Array(total);
  for (let sy = 0; sy < winH; sy++) {
    for (let sx = 0; sx < winW; sx++) {
      const startPos = sy * winW + sx;
      if (!candGrid[startPos] || visited[startPos]) continue;
      visited[startPos] = 1;
      const compX = [sx];
      const compY = [sy];
      let touchesText = seedDist[startPos] >= 0;
      let cHead = 0;
      while (cHead < compX.length) {
        const cx = compX[cHead];
        const cy = compY[cHead];
        cHead++;
        for (let k = 0; k < dirs.length; k++) {
          const nx = cx + dirs[k][0];
          const ny = cy + dirs[k][1];
          if (nx < 0 || nx >= winW || ny < 0 || ny >= winH) continue;
          const nPos = ny * winW + nx;
          if (!candGrid[nPos] || visited[nPos]) continue;
          visited[nPos] = 1;
          if (seedDist[nPos] >= 0) touchesText = true;
          compX.push(nx);
          compY.push(ny);
        }
      }
      if (touchesText) continue;
      for (let i = 0; i < compX.length; i++) {
        const y0 = Math.max(t, t + compY[i] - 2);
        const y1 = Math.min(b - 1, t + compY[i] + 2);
        const x0 = Math.max(l, l + compX[i] - 2);
        const x1 = Math.min(r - 1, l + compX[i] + 2);
        for (let gy = y0; gy <= y1; gy++) {
          const row = gy * width;
          for (let gx = x0; gx <= x1; gx++) {
            const idx = (gy * width + gx) * 4;
            const dTarget = minDistToTargets(origRaw[idx], origRaw[idx + 1], origRaw[idx + 2], targets);
            if (dTarget > 75) {
              buf[row + gx] = 0;
            }
          }
        }
      }
    }
  }
  return true;
}

async function buildTextMask(items, canvas, selectionMaskBytes, originalPng) {
  const width = Math.max(1, Math.round(canvas.width));
  const height = Math.max(1, Math.round(canvas.height));
  const buf = Buffer.alloc(width * height, 0);
  const origRaw = originalPng
    ? await sharp(originalPng).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer()
    : null;

  for (const item of items || []) {
    const w = Math.max(1, item.right - item.left);
    const h = Math.max(1, item.bottom - item.top);
    const absAngle = Math.abs(Number(item.angle) || 0);
    if (absAngle >= 2 && absAngle <= 42) {
      // 斜排文字必须绘制旋转紧致框（OBB），否则轴对齐矩形的上下死角会误伤紧贴文字下方的手绘弧线/装饰图案；
      // 同时用 item.fontSize 兜底行厚下限，防止长标题倾角略偏时减薄 hPerp 把「童」顶部偏旁帽留在遮罩外
      const lines = String(item.text || '').split('\n').filter((line) => line.length > 0).length || 1;
      const minFromFont = Math.min(h, Math.round((Number(item.fontSize) || 0) * (lines === 1 ? 1.14 : lines * 1.25)));
      const hPerp = Math.max(effectiveTextThickness(w, h, item.angle, item.writingMode), minFromFont);
      const radAbs = (absAngle * Math.PI) / 180;
      const cosA = Math.cos(radAbs);
      const sinA = Math.sin(radAbs);
      const denom = cosA * cosA - sinA * sinA;
      const wAlong = denom > 0.15
        ? clamp(Math.round((w * cosA - h * sinA) / denom), Math.round(w * 0.4), Math.round(Math.hypot(w, h)))
        : w;
      const padAlong = clamp(Math.round(hPerp * 0.12), 4, 14);
      // 倾斜角即使仅差 1~2°，在长横幅上两端也会错开数像素；按长度补足 2% 容差确保顶部笔画不留残点
      const padPerp = clamp(Math.round(wAlong * 0.02 + hPerp * 0.10), 6, 15);
      const halfU = wAlong / 2 + padAlong;
      const halfV = hPerp / 2 + padPerp;
      const cx = (item.left + item.right) / 2;
      const cy = (item.top + item.bottom) / 2;
      const rad = ((Number(item.angle) || 0) * Math.PI) / 180;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);
      const padBox = Math.max(padAlong, padPerp);
      const l = Math.max(0, Math.floor(item.left - padBox));
      const t = Math.max(0, Math.floor(item.top - padBox));
      const r = Math.min(width, Math.ceil(item.right + padBox));
      const b = Math.min(height, Math.ceil(item.bottom + padBox));
      const inObb = (x, y) => {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        return Math.abs(dx * cosR + dy * sinR) <= halfU && Math.abs(-dx * sinR + dy * cosR) <= halfV;
      };
      paintProtectedSolidMask(origRaw, width, buf, item, l, t, r, b, inObb);
      continue;
    }

    // 收紧纵向膨胀上限（<=10px），避免大标题顶部多吃 28px 抹掉上方皇冠或下方手绘下划线
    const padX = clamp(Math.round(Math.min(w, h) * 0.12), 4, 14);
    const padY = clamp(Math.round(Math.min(w, h) * 0.08), 3, 10);
    const l = Math.max(0, Math.floor(item.left - padX));
    const t = Math.max(0, Math.floor(item.top - padY));
    const r = Math.min(width, Math.ceil(item.right + padX));
    const b = Math.min(height, Math.ceil(item.bottom + padY));
    paintProtectedSolidMask(origRaw, width, buf, item, l, t, r, b, () => true);
  }

  if (selectionMaskBytes) {
    const sel = await sharp(selectionMaskBytes)
      .resize(width, height, { fit: 'fill', kernel: 'nearest' })
      .removeAlpha()
      .greyscale()
      .raw()
      .toBuffer();
    for (let i = 0; i < buf.length; i++) {
      if (sel[i] < 128) buf[i] = 0;
    }
  }

  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  let whitePixels = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (buf[row + x] > 127) {
        whitePixels++;
        if (x < left) left = x;
        if (x + 1 > right) right = x + 1;
        if (y < top) top = y;
        if (y + 1 > bottom) bottom = y + 1;
      }
    }
  }

  const unionBounds = whitePixels > 0 ? { left, top, right, bottom } : null;
  const maskPng = await sharp(buf, { raw: { width, height, channels: 1 } }).png().toBuffer();
  return { maskPng, unionBounds, whitePixels };
}

function effectiveTextThickness(boxW, boxH, angleDeg, writingMode) {
  const rawSpan = writingMode === 'vertical' ? boxW : boxH;
  const crossSpan = writingMode === 'vertical' ? boxH : boxW;
  const absAngle = Math.abs(Number(angleDeg) || 0);
  if (absAngle < 2 || absAngle > 42) return rawSpan;
  const rad = (absAngle * Math.PI) / 180;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  const denom = cos * cos - sin * sin;
  if (denom <= 0.15) return rawSpan;
  // 倾斜文字的轴对齐外接框高度 H = L*sinθ + h*cosθ，必须剥离旋转投影 L*sinθ 才不会随宽度成倍虚高
  const deRotated = (rawSpan * cos - crossSpan * sin) / denom;
  return Math.max(Math.round(rawSpan * 0.32), Math.min(rawSpan, Math.round(deRotated)));
}

function estimateFontSizeFromBounds(item, boxW, boxH) {
  const lines = String(item.text || '').split('\n').filter((line) => line.length > 0).length || 1;
  const hasCJK = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(String(item.text || ''));
  const isUpperAscii = !hasCJK && /^[A-Z0-9\s.,!?'"@#$%&()\[\]{}:;/\\+-]+$/.test(String(item.text || ''));
  const span = effectiveTextThickness(boxW, boxH, item.angle, item.writingMode);
  if (lines === 1) {
    const divisor = hasCJK ? 0.90 : (isUpperAscii ? 0.74 : 0.82);
    return clamp(Math.round(span / divisor), 8, 2000);
  }
  const step = span / lines;
  return clamp(Math.round(step * (hasCJK ? 0.82 : 0.76)), 8, 2000);
}

async function refineTextBoxesFromDiff(originalPng, cleanBgPng, items, canvas) {
  if (!Array.isArray(items) || !items.length || !originalPng || !cleanBgPng) return items;
  const width = Math.max(1, Math.round(canvas.width));
  const height = Math.max(1, Math.round(canvas.height));
  const [orig, clean] = await Promise.all([
    sharp(originalPng).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer(),
    sharp(cleanBgPng).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer()
  ]);

  return items.map((item, idx) => {
    const origW = Math.max(1, item.right - item.left);
    const origH = Math.max(1, item.bottom - item.top);
    const padX = clamp(Math.round(Math.max(origW * 0.18, origH * 0.8)), 10, 48);
    const padY = clamp(Math.round(origH * 0.2), 4, 12);
    const sl = Math.max(0, Math.floor(item.left - padX));
    let st = Math.max(0, Math.floor(item.top - padY));
    const sr = Math.min(width, Math.ceil(item.right + padX));
    let sb = Math.min(height, Math.ceil(item.bottom + padY));

    // 按上下相邻文字块边界硬裁搜索窗：海报/详情页上下行常仅距 10~18px，不隔离会把邻行吸进 diff 导致高度翻倍
    const midY = (item.top + item.bottom) / 2;
    const midX = (item.left + item.right) / 2;
    const sideNeighbors = [];
    for (let j = 0; j < items.length; j++) {
      if (j === idx) continue;
      const nb = items[j];
      if (!nb) continue;
      if (nb.right > sl && nb.left < sr) {
        if (nb.bottom <= midY) st = Math.max(st, Math.ceil(nb.bottom + 2));
        else if (nb.top >= midY) sb = Math.min(sb, Math.floor(nb.top - 2));
      }
      if (nb.bottom > st && nb.top < sb) {
        if (nb.right <= midX || nb.left >= midX) sideNeighbors.push(nb);
      }
    }
    st = Math.min(st, Math.max(0, Math.floor(item.top)));
    sb = Math.max(sb, Math.min(height, Math.ceil(item.bottom)));

    const winW = sr - sl;
    const winH = sb - st;
    if (winW < 4 || winH < 4) return item;

    let maxDiff = 0;
    const diffs = new Uint8Array(winW * winH);
    for (let y = 0; y < winH; y++) {
      const gy = st + y;
      for (let x = 0; x < winW; x++) {
        const gx = sl + x;
        let maskedByNeighbor = false;
        for (let n = 0; n < sideNeighbors.length; n++) {
          const nb = sideNeighbors[n];
          if (gx >= nb.left - 2 && gx < nb.right + 2 && gy >= nb.top - 2 && gy < nb.bottom + 2
            && (gx < item.left || gx >= item.right || gy < item.top || gy >= item.bottom)) {
            maskedByNeighbor = true;
            break;
          }
        }
        if (maskedByNeighbor) continue;
        const idx4 = (gy * width + gx) * 4;
        const d = Math.max(
          Math.abs(orig[idx4] - clean[idx4]),
          Math.abs(orig[idx4 + 1] - clean[idx4 + 1]),
          Math.abs(orig[idx4 + 2] - clean[idx4 + 2])
        );
        diffs[y * winW + x] = d;
        if (d > maxDiff) maxDiff = d;
      }
    }
    if (maxDiff < 24) return item;

    // 高对比端（深色底）会拉高 maxDiff，阈值若无限抬高会抹掉同一行压在浅色高光底上的另一半文字；限定上限兼顾去噪与浅底笔画
    const thresh = clamp(Math.round(maxDiff * 0.25), 24, 42);
    const colHits = new Int32Array(winW);
    const rowHits = new Int32Array(winH);
    let totalHits = 0;
    let maxCol = 0;
    let maxRow = 0;
    for (let y = 0; y < winH; y++) {
      for (let x = 0; x < winW; x++) {
        if (diffs[y * winW + x] >= thresh) {
          colHits[x]++;
          rowHits[y]++;
          totalHits++;
          if (colHits[x] > maxCol) maxCol = colHits[x];
          if (rowHits[y] > maxRow) maxRow = rowHits[y];
        }
      }
    }
    if (totalHits < 12) return item;

    const minCol = Math.max(1, Math.floor(maxCol * 0.05));
    const minRow = Math.max(2, Math.floor(maxRow * 0.20));
    let minX = winW;
    let maxX = -1;
    let minY = winH;
    let maxY = -1;
    for (let x = 0; x < winW; x++) {
      if (colHits[x] >= minCol) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    for (let y = 0; y < winH; y++) {
      if (rowHits[y] >= minRow) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < minX || maxY < minY) return item;

    const refLeft = sl + minX;
    const refTop = st + minY;
    const refRight = sl + maxX + 1;
    const refBottom = st + maxY + 1;
    const refW = refRight - refLeft;
    const refH = refBottom - refTop;
    if (refW < 8 || refH < 6 || refW < origW * 0.35 || refH < origH * 0.4) {
      return item;
    }

    // 若横向差值只扫出不到 85% 宽度（如末字压在浅色高光底上对比度不足），保留原始左右框，防止下游缩字或裁掉半边字符
    const hCollapsed = refW < origW * 0.85;
    const outLeft = hCollapsed ? item.left : refLeft;
    const outRight = hCollapsed ? item.right : refRight;
    const outW = outRight - outLeft;
    // 单字/角标若 VLM 外框把圆底徽章一并框大，实际字符 diff 往往只有原框 45%~55% 高，需允许收紧回真实字高
    const vOverExpanded = refH > origH * 1.18 || refH < origH * 0.42;
    const outTop = vOverExpanded ? item.top : refTop;
    const outBottom = vOverExpanded ? item.bottom : refBottom;
    const outH = outBottom - outTop;
    const estFromOrig = estimateFontSizeFromBounds(item, origW, origH);
    let candSize = estimateFontSizeFromBounds(item, outW, outH);
    const trimmed = String(item.text || '').trim();
    if (trimmed.length === 1 && /[\u4e00-\u9fff]/.test(trimmed) && Math.abs(Number(item.angle) || 0) < 2) {
      candSize = Math.min(candSize, Math.max(8, Math.round(outW * 1.15)));
    }
    const nextSize = clamp(candSize, Math.max(8, Math.round(estFromOrig * 0.42)), Math.max(10, Math.round(estFromOrig * 1.08)));

    return {
      ...item,
      left: outLeft,
      top: outTop,
      right: outRight,
      bottom: outBottom,
      fontSize: nextSize
    };
  });
}

module.exports = {
  EXTRACT_LAYER_DEPTHS,
  FONT_STYLES,
  TEXT_ALIGNS,
  buildTextExtractPrompt,
  buildTextErasePrompt,
  buildTextEraseFallbackPrompt,
  normalizeHexColor,
  parseExtractedText,
  fillCompactBadgesLocally,
  buildTextMask,
  refineTextBoxesFromDiff
};
