'use strict';

// 大照片的扩图要分块，原因有两个，都得同时满足才不会白跑：
//
//   1. BFL 的 expand / fill 端点按**解码后**体积封顶 20MB（RGB 算，约 6.7MP）。
//      整张照片送出去，相机原图必然被 422 拒。
//   2. 更要紧的是它**输出恒定约 1.5MP**：实测请求 4.0MP 回来 1.52MP。
//      整张照片送出去再拉伸回画布，新增区一定是放大的，画布越大越糊。
//
// ── 为什么从「并排切块」改成「滑窗 + mask 局部重绘」 ──────────────────────────
// 上一版把扩展边沿宽度切成互不相邻的几块，每块单独 expand 再并排贴回去。结果是
// **每块都在独立地猜想「这条带下面该是什么」**：左边续出了纸页，右边凭空长出药片和
// 瓶子，接缝处是两种内容硬碰在一起。原因很简单——expand 端点不接受「已经有了什么」，
// 它只看得到自己那一块的上下文，块与块之间没有任何信息传递。
//
// fill 端点不同：它拿一张完整的图 + 一块 mask，只重绘 mask 内的区域，**mask 外的像素
// 原样保留**（实测上下文区平均差 0.0 / 最大差 22，尺寸严格等于输入）。于是可以一段
// 一段往右推：当前这一窗的 mask 只盖住「还没画的列」，左边已经画好的那一截留在
// 输入里当上下文——模型是在**接着上面的结果画**，而不是另起一段。
//
// 代价：必须串行（后一窗依赖前一窗的结果），N 窗约 N×30 秒。
//
// ── 2026-11-27：这条路降级为兜底 ────────────────────────────────────────────
// 用户在 5504×3616 的画布上实测：切成 7 段之后，底部整条带子变成一排蓝色账本 +
// 一支烟 + 一张纸，和原图的木桌毫无关系。滑窗能保证「相邻两窗接得上」，但保证不了
// 「第二窗还记着这是张书桌」——每窗的输入只有照片的一条窄边，段数越多漂得越远。
// 现在照片超过 FLUX 单次预算时，main.js 会先把这一单交给 Gemini 整图扩（它看得见
// 整张照片）；只有没配 Gemini 的机器才落到这里。别再往这套几何里加参数试图修内容。

// 每窗的输入像素。实测 fill 收到 1.43MP 就原样返回 1.43MP；超过 1.5MP 它会缩到约
// 1.5MP 再返回，贴回时就是一次轻微放大（1.75MP 对应约 1.15×，肉眼看不出）。
// 所以这里不是「越小越清晰」，而是「够小就行」——窗越少，接缝越少。
const TILE_PIXELS = 1750000;
// 上下文：至少 2 倍扩展量、不少于 640。太短的条带模型认不出场景，只会往里塞东西。
const CTX_FACTOR = 2;
const CTX_MIN = 640;
const CTX_MAX = 1600;
// 相邻窗口的重叠。左边那截已画好的内容既是最强的衔接线索，也是唯一的「repeat」来源，
// 所以只重叠一小段：够模型接上，又不至于把内容复制两遍。
const OVERLAP_RATIO = 0.25;
const OVERLAP_MIN = 128;
const OVERLAP_MAX = 256;
// 单窗跨度下限：再窄模型就只剩几列像素可看。
const MIN_SPAN = 256;
// 窗数个数的上限：每窗 20~30 秒，再多就跑不完 10 分钟的任务总超时了。
const MAX_WINDOWS = 16;
// 接缝羽化：后一窗把已画好的那截「再盖一点点」进来，贴回时按 alpha 渐变过渡。
// 不这么做的话，接缝就是一条笔直的边——石头纹理看不出来，但一旦有物体跨过它，
// 就会出现「东西凭空从左边缘长出来」的硬边。
const FEATHER = 96;

const DIRECTIONS = ['top', 'right', 'bottom', 'left'];

// 哪些方向真的在扩。offset 是「照片到画布边缘」的像素。
function expandDirections(offsets) {
  return DIRECTIONS.filter((side) => Number(offsets[side]) > 0);
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

// photo / canvas 都是 { left, top, right, bottom }（画布坐标）。
// direction 是唯一在扩的那条边；expand 是它要扩多少像素。
//
// 返回的每个 window 都带三个矩形，全部围绕「这一次请求」：
//   window —— 从当前画布裁哪一块送给模型（原图上下文 + 待画的那段带）
//   mask   —— 窗口内哪些像素要重绘（只盖住还没画的列，已画好的留着当上下文）
//   dest   —— 画完之后把 mask 那块贴回画布的位置
function planExpandWindows({ photo, canvas, direction, expand, tilePixels = TILE_PIXELS }) {
  if (!DIRECTIONS.includes(direction)) throw new Error('未知的扩展方向：' + direction);
  const amount = Math.round(Number(expand));
  if (!(amount > 0)) throw new Error('扩展像素必须大于 0。');

  const photoW = Math.round(photo.right - photo.left);
  const photoH = Math.round(photo.bottom - photo.top);
  if (photoW <= 0 || photoH <= 0) throw new Error('照片范围无效。');

  // 上下扩 → 沿 x 滑窗（上下文取照片的一段高）；左右扩 → 沿 y 滑窗。
  const horizontal = direction === 'top' || direction === 'bottom';
  const spanTotal = horizontal ? photoW : photoH;
  const ctxAvail = horizontal ? photoH : photoW;
  const ctx = Math.round(Math.min(ctxAvail,
    clamp(Math.max(amount * CTX_FACTOR, CTX_MIN), CTX_MIN, CTX_MAX)));

  const usable = Math.floor(tilePixels / (ctx + amount));
  if (usable < MIN_SPAN) {
    // 扩展量本身就把预算吃光了：再怎么切都不会清晰，早点说清楚。
    throw new Error('扩展 ' + amount + ' 像素太大，单窗放不下。');
  }
  const maxSpan = Math.min(spanTotal, usable);

  // 窗数取「能铺满的最少个数」：接缝是唯一的硬伤，能不切就不切。
  // 每窗宽一点只会轻微放大（≤1.15×），比多一条内容可能对不上的接缝划算。
  let count = Math.max(1, Math.ceil(spanTotal / maxSpan));
  let overlap = 0;
  let span = spanTotal;
  if (count > 1) {
    overlap = Math.min(OVERLAP_MAX, Math.max(OVERLAP_MIN,
      Math.round(spanTotal / count * OVERLAP_RATIO)));
    while (count < MAX_WINDOWS) {
      span = Math.ceil((spanTotal + (count - 1) * overlap) / count);
      if (span <= maxSpan) break;
      count += 1;
    }
    span = Math.min(span, spanTotal);
  }

  const step = span - overlap;
  const starts = [];
  for (let i = 0; i < count; i++) {
    const value = i * step;
    if (value >= spanTotal - span) break;
    starts.push(value);
  }
  starts.push(spanTotal - span);

  const windows = starts.map((start, i) => {
    const covered = i === 0 ? 0 : Math.max(0,
      Math.min(span, starts[i - 1] + span - start));
    return buildWindow({ photo, direction, amount, ctx, horizontal, start, span, covered });
  });

  return {
    direction,
    expand: amount,
    ctx,
    span,
    overlap,
    count: windows.length,
    // 单窗请求像素，给日志和测试用
    pixelsPerWindow: span * (ctx + amount),
    windows
  };
}

function buildWindow({ photo, direction, amount, ctx, horizontal, start, span, covered }) {
  // 盖进已画区域的那几列：模型也会重画它们，贴回时用 alpha 渐变收口，接缝就没有硬边。
  const feather = covered > 0 ? Math.min(covered, FEATHER) : 0;
  const open = span - covered + feather;
  const from = covered - feather;
  if (horizontal) {
    const left = Math.round(photo.left + start);
    const bottom = direction === 'bottom';
    return {
      axis: 'x',
      start,
      span,
      covered,
      feather,
      // 送出去的窗口：照片里的一段高 + 下方（或上方）那条待画的带
      window: bottom
        ? { left, top: Math.round(photo.bottom) - ctx, width: span, height: ctx + amount }
        : { left, top: Math.round(photo.top) - amount, width: span, height: ctx + amount },
      // 窗口内坐标：重绘「还没画的列 + 一小段已画好的」（用来羽化）
      mask: bottom
        ? { left: from, top: ctx, width: open, height: amount }
        : { left: from, top: 0, width: open, height: amount },
      // 画布坐标：贴回的位置
      dest: {
        left: Math.round(photo.left + start + from),
        top: bottom ? Math.round(photo.bottom) : Math.round(photo.top) - amount,
        width: open,
        height: amount
      }
    };
  }

  const top = Math.round(photo.top + start);
  const right = direction === 'right';
  return {
    axis: 'y',
    start,
    span,
    covered,
    feather,
    window: right
      ? { left: Math.round(photo.right) - ctx, top, width: ctx + amount, height: span }
      : { left: Math.round(photo.left) - amount, top, width: ctx + amount, height: span },
    mask: right
      ? { left: ctx, top: from, width: amount, height: open }
      : { left: 0, top: from, width: amount, height: open },
    dest: {
      left: right ? Math.round(photo.right) : Math.round(photo.left) - amount,
      top: Math.round(photo.top + start + from),
      width: amount,
      height: open
    }
  };
}

// 把画布上的一块裁出来当输入：透明区（还没画的部分）必须填成不透明色，
// BFL 会把带 alpha 的图按 RGBA 解码而顶到 20MB，透明区还会被判成内容违规。
async function windowUpload(sharp, work, win, background) {
  const image = await sharp(work)
    .extract(win.window)
    .flatten({ background })
    .png().toBuffer();
  const white = await sharp({
    create: { width: win.mask.width, height: win.mask.height, channels: 3, background: '#ffffff' }
  }).png().toBuffer();
  const mask = await sharp({
    create: { width: win.window.width, height: win.window.height, channels: 3, background: '#000000' }
  }).composite([{ input: white, left: win.mask.left, top: win.mask.top }]).png().toBuffer();
  return { image, mask };
}

// 只把 mask 那一块贴回去。模型会顺带把上下文区也「重画」一点点（实测最大差 22），
// 那不是我们要的：这张图要能当作独立图层贴回 Photoshop，新增区以外必须零改动。
//
// 带羽化的窗口（除第一窗以外都有）在靠近上一窗的那一侧走 alpha 渐变：
// 交界处先让旧像素露出来，再逐渐换成新的，接缝就不是一条硬边了。
async function applyWindowFill(sharp, work, win, modelOut) {
  const { width, height } = win.mask;
  // 先裁成纯 RGB，再单独 join 一条 alpha：sharp 的 removeAlpha 在管线末尾才执行，
  // 写在同一串里会把刚 join 进去的 alpha 又剥掉（表现为羽化完全没生效）。
  const flat = await sharp(modelOut)
    .resize(win.window.width, win.window.height, { fit: 'fill' })
    .extract(win.mask)
    .removeAlpha()
    .png().toBuffer();
  const ramp = Math.min(win.feather || 0, win.axis === 'x' ? width : height);
  let piece = flat;
  if (ramp > 0) {
    const alpha = Buffer.alloc(width * height, 255);
    for (let i = 0; i < ramp; i++) {
      const value = Math.round(255 * (i + 1) / ramp);
      for (let j = 0; j < (win.axis === 'x' ? height : width); j++) {
        const x = win.axis === 'x' ? i : j;
        const y = win.axis === 'x' ? j : i;
        alpha[y * width + x] = value;
      }
    }
    piece = await sharp(flat)
      .joinChannel(alpha, { raw: { width, height, channels: 1 } })
      .png().toBuffer();
  }
  return sharp(work)
    .composite([{ input: piece, left: win.dest.left, top: win.dest.top }])
    .png().toBuffer();
}

module.exports = {
  planExpandWindows,
  windowUpload,
  applyWindowFill,
  expandDirections,
  TILE_PIXELS,
  CTX_FACTOR,
  CTX_MIN,
  CTX_MAX,
  OVERLAP_RATIO,
  OVERLAP_MIN,
  OVERLAP_MAX,
  MIN_SPAN,
  DIRECTIONS
};
