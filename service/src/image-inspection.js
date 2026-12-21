'use strict';

const sharp = require('sharp');
const { problem } = require('./contract');

// Photoshop 抓取的高分辨率照片 PNG 很容易超过 10 MB（2048×2560 写实照片常在
// 12~25 MB）。真正的防护要按像素算（见 inspectImage 里的 budget），这里的
// MAX_IMAGE_BYTES 只是「无论多大的图都不接受超过这个数」的兜底，防止异常数据
// 把单线程服务的内存撑爆。
const MAX_IMAGE_BYTES = 128 * 1024 * 1024;
// 合法的 PNG 不会比解码后的 16 位 RGBA 原始数据更大（8 字节/像素），再留一点元数据余量。
const BYTES_PER_PIXEL_CEILING = 8;
const SLACK_BYTES = 4 * 1024 * 1024;

// 本地服务是单线程 HTTP：一张 8192² 的图逐像素扫一遍是 6700 万次迭代，
// 整段同步跑完期间连 /health 都不响应，面板的轮询请求会全排在后面，
// 界面看起来就是「服务卡死了」。每扫若干行主动让一次事件循环，
// 代价只有几十次 setTimeout，换来的是扫描期间服务仍然可用。
const YIELD_ROWS = 256;
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

// 4 通道 RGBA 的 alpha 扫描 + 不透明/透明包围盒统计。
async function scanAlpha(pixels, width, height) {
  let left = width, top = height, right = 0, bottom = 0;
  let tLeft = width, tTop = height, tRight = 0, tBottom = 0;
  let transparentCount = 0;
  for (let y = 0; y < height; y++) {
    if (y > 0 && y % YIELD_ROWS === 0) await yieldToLoop();
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const alpha = pixels[row + x * 4 + 3];
      if (alpha === 0) {
        transparentCount++;
        if (x < tLeft) tLeft = x;
        if (x + 1 > tRight) tRight = x + 1;
        // 透明区按行累加，只需在首末行更新上下边界
        if (y < tTop) tTop = y;
        if (y + 1 > tBottom) tBottom = y + 1;
      } else {
        if (x < left) left = x;
        if (x + 1 > right) right = x + 1;
        if (y < top) top = y;
        if (y + 1 > bottom) bottom = y + 1;
      }
    }
  }
  return { left, top, right, bottom, tLeft, tTop, tRight, tBottom, transparentCount };
}

// 「规则透明」= 照片区不透明、其余透明，但允许照片边界留一圈过渡带。
// 原来的判定要求每个像素严格等于 255 或 0，只要照片边缘有抗锯齿、描边或柔和投影，
// 就会被判成「不规则透明」——用户会在扩图时收到「请先整理画布」这种毫无线索的报错，
// 而他其实什么都没做错。过渡带以外的杂散半透明仍然判不规则（那才是真的要整理）。
async function scanRegular(pixels, width, height, box) {
  const edge = 2;
  for (let y = 0; y < height; y++) {
    if (y > 0 && y % YIELD_ROWS === 0) await yieldToLoop();
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const alpha = pixels[row + x * 4 + 3];
      const inside = x >= box.left && x < box.right && y >= box.top && y < box.bottom;
      if (alpha === (inside ? 255 : 0)) continue;
      const nearEdge = x >= box.left - edge && x < box.right + edge && y >= box.top - edge && y < box.bottom + edge
        && (x < box.left + edge || x >= box.right - edge || y < box.top + edge || y >= box.bottom - edge);
      if (!nearEdge) return false;
    }
  }
  return true;
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) {
    throw problem('INVALID_IMAGE_DATA', '图像编码无效。');
  }
  return Buffer.from(value, 'base64');
}

async function decodeOne(source, expectedKind) {
  if (!source || typeof source !== 'object') throw problem('INVALID_IMAGE_DATA', '缺少图像数据。');
  if (source.kind === 'encoded') {
    const raw = String(source.dataUrl || '').replace(/\s+/g, '');
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/i.exec(raw);
    if (!match) throw problem('INVALID_IMAGE_DATA', '仅支持 PNG 或 JPEG 图像。');
    return decodeBase64(match[2]);
  }
  const components = expectedKind === 'image' ? 4 : 1;
  const kind = expectedKind === 'image' ? 'rgba' : 'gray8';
  if (source.kind !== kind || !Number.isInteger(source.width) || !Number.isInteger(source.height) || source.width < 1 || source.height < 1) {
    throw problem('INVALID_IMAGE_DATA', '原始像素参数无效。');
  }
  const bytes = decodeBase64(source.dataBase64);
  if (bytes.length !== source.width * source.height * components) {
    throw problem('INVALID_IMAGE_DATA', '原始像素长度与尺寸不符。');
  }
  return sharp(bytes, { raw: { width: source.width, height: source.height, channels: components } }).png().toBuffer();
}

async function decodeCapture(image, mask) {
  const pngBytes = await decodeOne(image, 'image');
  const maskBytes = mask ? await decodeOne(mask, 'mask') : undefined;
  return { pngBytes, maskBytes };
}

async function inspectImage(pngBytes, maskBytes, options = {}) {
  if (!Buffer.isBuffer(pngBytes)) {
    throw problem('IMAGE_TOO_LARGE', '图像数据不是有效的 PNG。');
  }
  const minSide = Number.isFinite(options && options.minSide) ? Math.max(1, options.minSide) : 512;
  // 先读文件头拿真实尺寸，再判断体积。只读头部，几 MB 和几百 MB 的代价一样。
  const meta = await sharp(pngBytes).metadata();
  const { width, height } = meta;
  // 上限从 4096 提到 8192：扩图时「先把画布拉大」是标准用法，照片本身 4000 多像素
  // 宽很常见（4200×2560 的画布以前会被一句「宽高需在 512 到 4096」直接拒掉，
  // 用户完全看不懂）。后续无论送模型还是合成都会缩放到模型能吃的尺寸，
  // 这里只需要挡住真正会撑爆内存的巨图。
  if (width < minSide || width > 8192 || height < minSide || height > 8192) {
    throw problem('IMAGE_DIMENSIONS', `图像宽高需在 ${minSide} 到 8192 像素之间（这张是 ${width}×${height}）。`);
  }
  // 体积上限必须跟着像素走，不能是个固定数字：Photoshop 存出来的是近似无压缩的
  // PNG，一张 8MP 的写实照片就有 30MB 上下，而 8192² 的合法画布本来能到上百 MB。
  // 之前那个固定 40MB 比 8192 的尺寸上限还严，结果 3364×2416 的正常扩图直接被
  // 「图像文件超过 40 MB」挡在门口——尺寸放行了、体积又把它拦回去，用户完全没法理解。
  // PNG 再怎么存也不会比它解码后的 16 位原始数据还大，超出去只能是异常数据。
  const budget = Math.min(MAX_IMAGE_BYTES, width * height * BYTES_PER_PIXEL_CEILING + SLACK_BYTES);
  if (pngBytes.length > budget) {
    throw problem('IMAGE_TOO_LARGE',
      `图像文件 ${(pngBytes.length / 1048576).toFixed(1)} MB（${width}×${height}），`
      + `超过本地上限 ${(budget / 1048576).toFixed(0)} MB。请把画布缩小一档后重试。`);
  }
  if (meta.depth && meta.depth !== 'uchar') {
    throw problem('IMAGE_DEPTH', '仅支持 8 位图像。');
  }
  if (meta.space && !['srgb', 'rgb'].includes(meta.space)) {
    throw problem('IMAGE_COLOR_MODE', '仅支持 RGB 图像。');
  }

  const pixels = await sharp(pngBytes).ensureAlpha().raw().toBuffer();
  const scan = await scanAlpha(pixels, width, height);
  if (scan.right === 0 || scan.bottom === 0) throw problem('NO_OPAQUE_REGION', '找不到不透明原图区域。');
  const opaqueBounds = { left: scan.left, top: scan.top, right: scan.right, bottom: scan.bottom };
  const transparentBounds = scan.transparentCount > 0
    ? { left: scan.tLeft, top: scan.tTop, right: scan.tRight, bottom: scan.tBottom }
    : null;
  // 透明像素一个都没有时不必再扫第二遍。
  const regular = scan.transparentCount === 0 ? true : await scanRegular(pixels, width, height, opaqueBounds);

  let selectionKind = 'none';
  let selectionBounds = null;
  if (maskBytes) {
    const maskMeta = await sharp(maskBytes).metadata();
    if (maskMeta.width !== width || maskMeta.height !== height) {
      throw problem('MASK_DIMENSIONS', '选区遮罩尺寸与图像不一致。');
    }
    const selected = await sharp(maskBytes).removeAlpha().greyscale().raw().toBuffer();
    let selectedOpaque = 0, selectedTransparent = 0;
    let sLeft = width, sTop = height, sRight = 0, sBottom = 0;
    for (let y = 0; y < height; y++) {
      if (y > 0 && y % YIELD_ROWS === 0) await yieldToLoop();
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        // 用 128 阈值而非 >0：Photoshop 选框默认抗锯齿，边界会留下半透明灰边，
        // 若按 >0 计数，稍贴边的选区就会被误判成「压住了照片」。
        if (selected[index] < 128) continue;
        if (x < sLeft) sLeft = x;
        if (x + 1 > sRight) sRight = x + 1;
        if (y < sTop) sTop = y;
        if (y + 1 > sBottom) sBottom = y + 1;
        if (pixels[index * 4 + 3] === 255) selectedOpaque++;
        else selectedTransparent++;
      }
    }
    if (sRight > sLeft && sBottom > sTop) selectionBounds = { left: sLeft, top: sTop, right: sRight, bottom: sBottom };
    if (selectedOpaque || selectedTransparent) {
      if (selectedOpaque && selectedTransparent) {
        // 选区同时跨越照片与透明区 → 不明确
        selectionKind = 'ambiguous';
      } else if (selectedOpaque) {
        // 选区完全在照片内部 → 局部编辑
        selectionKind = 'inside';
      } else if (regular) {
        // 选区完全落在透明区（只框了棋盘格）且照片透明规则 → 扩图
        selectionKind = 'transparentBorder';
      } else {
        // 选区落在透明区但照片有不规则透明（如内部洞）→ 不明确
        selectionKind = 'ambiguous';
      }
    }
  }

  return { width, height, opaqueBounds, transparentBounds, selectionBounds, selectionKind, regularTransparency: regular };
}

// inspection 可以传入：/v1/inspect 已经算过一遍了，再算一次等于把同一张图
// 逐像素扫两次（大图上是秒级的浪费），所以允许调用方把结果带进来复用。
async function prepareExpansion(pngBytes, maskBytes, inspection) {
  const info = inspection || await inspectImage(pngBytes, maskBytes);
  if (info.selectionKind !== 'transparentBorder') {
    throw problem('NOT_EXPANSION_SELECTION', '选区不是规则透明边缘。');
  }
  const { left, top, right, bottom } = info.opaqueBounds;
  const originalWidth = right - left;
  const originalHeight = bottom - top;
  const scales = {
    topScale: 1 + top / originalHeight,
    rightScale: 1 + (info.width - right) / originalWidth,
    bottomScale: 1 + (info.height - bottom) / originalHeight,
    leftScale: 1 + left / originalWidth,
  };
  if (Object.values(scales).some((scale) => scale > 2)) {
    throw problem('INVALID_SCALE', '透明边缘超出模型单次扩图范围。');
  }
  const originalPng = await sharp(pngBytes).extract({ left, top, width: originalWidth, height: originalHeight }).png().toBuffer();
  return { originalPng, ...scales };
}

// 指令式图像编辑模型（Gemini 的 generateContent 等）没有 scales 参数，只接受
// 「一张图 + 一句指令 + 指定输出尺寸」。所以扩图不能再说「往右扩 1.234 倍」，
// 而要先把照片铺满目标画布：延伸区变成颜色和光影连续、但没有具体内容的色带，
// 模型只需把色带重绘成真实细节。
//
// 底稿怎么铺，直接决定模型画出来像不像同一张照片。两种错法都踩过：
//
// ① 整张镜像 → 人物、手、平板被原样复制到延伸区，「左右重复」。
// ② 边缘窄条循环复制（曾经的做法）→ 更隐蔽：窄条里本来就含着笔筒、书堆、
//    桌沿这些物体碎片，循环一次就相当于在延伸区盖一枚印章。模型看到四五份
//    重复的杯子，自然就照着画出一个杯子和一堆书——用户看到的就是
//    「右边突然多出东西、内容接不上」。底稿阶段就已经错了，后面怎么调提示词
//    都救不回来。
//
// 现在改成「沿趋势外推」：只看边界那一条的走向，把它按衰减斜率延伸出去。
// 水平的桌沿、墙裙线会继续水平走；竖直的墙角、边缘会继续竖直走；而物体
// （杯子、书、手）不会被复制——它们只贡献一条边缘色，不会贡献形状。
// 模型拿到的是一张「结构对得上、内容留白」的底稿，这是它画得对的前提。
const EXTRAP_BAND_MAX = 96;
const EXTRAP_SLOPE_MAX = 1.5; // 每像素最多 ±1.5 灰阶，防止把噪声放大成斜坡

// at(i)：i=0 是紧贴边界那一像素，i 越大越往画面里。
// 返回边界色与「朝外」的每像素变化量：往里越走越亮，说明外面应该更亮。
function edgeTrend(at, count, band) {
  const edge = at(0);
  if (!edge) return null;
  const slope = [0, 0, 0];
  if (band >= 2 && count >= band * 2 + 2) {
    const near = [0, 0, 0];
    const far = [0, 0, 0];
    for (let k = 1; k <= band; k++) {
      const a = at(k);
      const b = at(band + k);
      if (!a || !b) continue;
      for (let c = 0; c < 3; c++) { near[c] += a[c]; far[c] += b[c]; }
    }
    for (let c = 0; c < 3; c++) {
      const v = (near[c] - far[c]) / band / band;
      slope[c] = v > EXTRAP_SLOPE_MAX ? EXTRAP_SLOPE_MAX : v < -EXTRAP_SLOPE_MAX ? -EXTRAP_SLOPE_MAX : v;
    }
  }
  return { edge: [edge[0], edge[1], edge[2]], slope };
}

// 距离 d 处的颜色：斜率按 band 宽度饱和（exp 衰减），走远之后不再线性发散。
function extrudeColor(profile, d, band) {
  const reach = band * (1 - Math.exp(-d / Math.max(1, band * 0.7)));
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const v = profile.edge[c] + profile.slope[c] * reach;
    out[c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
  }
  return out;
}

async function buildExpandInput(pngBytes, canvas, bounds) {
  const W = canvas.width;
  const H = canvas.height;
  const photoW = bounds.right - bounds.left;
  const photoH = bounds.bottom - bounds.top;
  if (photoW < 1 || photoH < 1 || W < 1 || H < 1) throw problem('IMAGE_DIMENSIONS', '扩图区域无效。');

  const photoPng = await sharp(pngBytes)
    .extract({ left: bounds.left, top: bounds.top, width: photoW, height: photoH })
    .png().toBuffer();
  if (photoW === W && photoH === H) return photoPng;

  const { data, info } = await sharp(photoPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const C = info.channels;
  const out = Buffer.alloc(W * H * C);
  const band = Math.max(8, Math.min(EXTRAP_BAND_MAX, Math.round(Math.min(photoW, photoH) / 12)));
  const px = (x, y) => {
    const i = (y * photoW + x) * C;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const left = bounds.left;
  const right = bounds.left + photoW;
  // 第一步：把照片逐行放进画布，行方向先做一次钳制（上下扩图时上下两半各自
  // 取最近的一行，稍后再按列趋势重算，这里只是给后面两步一个可用的底子）。
  for (let y = 0; y < H; y++) {
    const ry = y - bounds.top;
    const sy = ry < 0 ? 0 : ry >= photoH ? photoH - 1 : ry;
    const srcRow = sy * photoW * C;
    for (let x = 0; x < photoW; x++) {
      const di = (y * W + (x + left)) * C;
      const si = srcRow + x * C;
      out[di] = data[si];
      out[di + 1] = data[si + 1];
      out[di + 2] = data[si + 2];
      out[di + 3] = 255;
    }
  }

  // 第二步：上下方向外推。按列看边界那一行往里取趋势，竖直结构（墙缝、柜边、
  // 灯罩边缘）因此能继续往上/往下走，而不会像逐行复制那样拉出一排横条。
  if (bounds.top > 0 || bounds.bottom < H) {
    const topProfiles = new Array(photoW);
    const bottomProfiles = new Array(photoW);
    for (let x = 0; x < photoW; x++) {
      topProfiles[x] = edgeTrend((i) => px(x, i), photoH, band);
      bottomProfiles[x] = edgeTrend((i) => px(x, photoH - 1 - i), photoH, band);
    }
    for (let y = 0; y < H; y++) {
      const ry = y - bounds.top;
      if (ry >= 0 && ry < photoH) continue;
      const up = ry < 0;
      const d = up ? -ry : ry - photoH + 1;
      for (let x = 0; x < photoW; x++) {
        const prof = up ? topProfiles[x] : bottomProfiles[x];
        const di = (y * W + (x + left)) * C;
        if (prof) {
          const c = extrudeColor(prof, d, band);
          out[di] = c[0]; out[di + 1] = c[1]; out[di + 2] = c[2];
        }
        out[di + 3] = 255;
      }
    }
  }

  // 第三步：左右方向外推。四角已经在第二步里填好，这一步直接读它们自己的
  // 边界列求趋势，所以斜接处不会裂开一道缝。
  //
  // 剖面先整批算完再铺色。逐行现算现铺虽然等价，但整条剖面拿到手以后才有
  // 位置做「按行校正」这类改动（试过一版按行中位数改写边缘色，出了彩条，已放弃）。
  if (left > 0 || right < W) {
    const leftProfiles = left > 0 ? new Array(H) : null;
    const rightProfiles = right < W ? new Array(H) : null;
    for (let y = 0; y < H; y++) {
      const row = y * W * C;
      const at = (i) => [out[row + i * C], out[row + i * C + 1], out[row + i * C + 2]];
      if (leftProfiles) leftProfiles[y] = edgeTrend((i) => at(left + i), photoW, band);
      if (rightProfiles) rightProfiles[y] = edgeTrend((i) => at(right - 1 - i), photoW, band);
    }
    for (let y = 0; y < H; y++) {
      const row = y * W * C;
      if (leftProfiles && leftProfiles[y]) {
        const prof = leftProfiles[y];
        for (let x = 0; x < left; x++) {
          const di = row + x * C;
          const c = extrudeColor(prof, left - x, band);
          out[di] = c[0]; out[di + 1] = c[1]; out[di + 2] = c[2]; out[di + 3] = 255;
        }
      }
      if (rightProfiles && rightProfiles[y]) {
        const prof = rightProfiles[y];
        for (let x = right; x < W; x++) {
          const di = row + x * C;
          const c = extrudeColor(prof, x - right + 1, band);
          out[di] = c[0]; out[di + 1] = c[1]; out[di + 2] = c[2]; out[di + 3] = 255;
        }
      }
    }
  }

  // 只做 1px 软化，抹掉逐行趋势在边界处的一像素台阶。
  // 早先这里压到 sigma 28（延伸区糊成平滑渐变），模型认为那块「本来就是虚化背景」，
  // 原样返回、一个像素都不重绘——右侧成了一坨平色块。底稿必须保留结构，只能微调。
  const base = await sharp(out, { raw: { width: W, height: H, channels: C } }).blur(1).png().toBuffer();
  return sharp(base)
    .composite([{ input: await sharp(photoPng).removeAlpha().png().toBuffer(), left: bounds.left, top: bounds.top }])
    .png().toBuffer();
}

// 面板要拿「原图」和生成结果叠在一起做前后对比。原图不能由面板自己提供：
// CEP 那边 capture.image 是 data URL，UXP 那边是裸 RGBA（前端没有 PNG 编码器），
// 两端各写一套必然分叉。抓图本来就经过服务端解码，顺手压一张小的留在这里最省事。
//
// 尺寸上限 1400：面板最宽 520，两倍屏也够；再大只是把十几 MB 的 PNG 原样搬进面板内存。
// 必须保留 alpha——扩图的新增区在原图里就是透明的，压掉会变成一块黑，看着像「本来就画了黑边」。
const PREVIEW_MAX_SIDE = 1400;
async function previewPng(pngBytes, maxSide = PREVIEW_MAX_SIDE) {
  return sharp(pngBytes)
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

// ── 二进制遮罩编辑的素材准备 ──────────────────────────────────────────────
//
// 官方口径（gemini-nano-banana-3 的 BASE_IMAGE / MASK 编辑）：
//   · 遮罩必须与底图**精确同尺寸**的无损 PNG，白=改、黑=留；
//   · 全黑的遮罩直接 400；
//   · 整块（底图）封顶 2K，约 4.2MP；小于约 512×512 不在支持范围内。
// 这些条件在本地算清楚，付费请求才不会被一句 INVALID_ARGUMENT 打回来。
//
// 「512 下限」官方措辞是「roughly 512x512 ... up to about 4.2 MP」，不是硬报错，
// 但低于它没有任何好处：模型看不清细节，回来还得放大。所以按下限处理。
const MASK_MAX_PIXELS = 4194304;
const MASK_MIN_SIDE = 512;
// 上采样封顶：把 160px 的选区拉成 512 已经是 3.2 倍，再多只是糊。
const MASK_MAX_UPSCALE = 4;

// 任意灰度/alpha 遮罩 → 纯黑白 PNG。阈值取 128，与 inspectImage 判选区的口径一致，
// 这样「面板认为选中的像素」和「发给模型的白区」永远是同一块。
async function binaryMaskPng(maskBytes, width, height) {
  const meta = await sharp(maskBytes).metadata();
  if (meta.width !== width || meta.height !== height) {
    throw problem('MASK_DIMENSIONS',
      `选区遮罩尺寸与图像不一致（遮罩 ${meta.width}×${meta.height}，图像 ${width}×${height}）。`);
  }
  const { data } = await sharp(maskBytes).removeAlpha().greyscale().threshold(128)
    .raw().toBuffer({ resolveWithObject: true });
  let whitePixels = 0;
  for (let i = 0; i < data.length; i++) if (data[i] > 127) whitePixels++;
  if (!whitePixels) {
    throw problem('MASK_EMPTY', '选区里没有可编辑像素（遮罩全黑）。请重新框选一块区域后再提交。');
  }
  const png = await sharp(data, { raw: { width, height, channels: 1 } }).png().toBuffer();
  return { png, whitePixels };
}

// 把一段区间向两侧扩展到至少 need 长；撞到画布边界时把剩下的长度推给另一侧。
function growSpan(start, end, limit, need) {
  let s = Math.max(0, start);
  let e = Math.min(limit, end);
  if (e - s >= need) return [s, e];
  const roomLeft = s;
  const roomRight = limit - e;
  const add = Math.min(need - (e - s), roomLeft + roomRight);
  const takeLeft = Math.min(roomLeft, Math.floor(add / 2));
  s -= takeLeft;
  let rest = add - takeLeft;
  const takeRight = Math.min(roomRight, rest);
  e += takeRight;
  rest -= takeRight;
  if (rest > 0) s = Math.max(0, s - rest);
  return [s, e];
}

// 取景规划：选区 + 上下文，压在官方上限之内。
//
// 为什么先长框、后采样：把 160px 拉成 512px 出来是糊的；多给一圈上下文让模型在同一
// 分辨率上工作，细节密度反而更高。只有画布本身就小于 512 时（小图、局部截图）才被迫
// 上采样，并封顶 MASK_MAX_UPSCALE 倍。
function planMaskFrame(canvas, selection, options = {}) {
  const marginRatio = Number.isFinite(options.marginRatio) ? options.marginRatio : 0.3;
  const maxPixels = options.maxPixels || MASK_MAX_PIXELS;
  const minSide = options.minSide || MASK_MIN_SIDE;
  const maxUpscale = options.maxUpscale || MASK_MAX_UPSCALE;
  const cw = Math.max(1, Math.round(canvas.width));
  const ch = Math.max(1, Math.round(canvas.height));

  const selLeft = Math.min(cw - 1, Math.max(0, Math.round(selection.left)));
  const selTop = Math.min(ch - 1, Math.max(0, Math.round(selection.top)));
  const selRight = Math.min(cw, Math.max(selLeft + 1, Math.round(selection.right)));
  const selBottom = Math.min(ch, Math.max(selTop + 1, Math.round(selection.bottom)));
  const marginX = Math.round((selRight - selLeft) * marginRatio);
  const marginY = Math.round((selBottom - selTop) * marginRatio);

  const [left, right] = growSpan(selLeft - marginX, selRight + marginX, cw, minSide);
  const [top, bottom] = growSpan(selTop - marginY, selBottom + marginY, ch, minSide);
  const region = { left, top, right, bottom };
  const regionW = right - left;
  const regionH = bottom - top;

  let scale = 1;
  const shortSide = Math.min(regionW, regionH);
  if (shortSide < minSide) scale = Math.min(maxUpscale, minSide / shortSide);
  if (regionW * regionH * scale * scale > maxPixels) {
    scale = Math.min(scale, Math.sqrt(maxPixels / (regionW * regionH)));
  }
  const send = {
    width: Math.max(1, Math.round(regionW * scale)),
    height: Math.max(1, Math.round(regionH * scale))
  };
  return { region, send, scale };
}

// 把模型改完的那一块贴回原图：只改遮罩覆盖的像素，其余逐字节保留。
//
// 为什么不能整块贴回取景框：模型对遮罩边界有「软过渡」，取景框里那圈上下文会被
// 轻微重画（实测 4 灰度级左右），用户看到的是一圈淡淡的方框印子。用遮罩当权重做
// 羽化混合，接缝落在遮罩外面一两个像素之内，其他地方一个字节都不动。
async function blendMaskRegion(originalPng, editedPng, maskPng, region, options = {}) {
  const feather = Number.isFinite(options.feather) ? options.feather : 2;
  const width = region.right - region.left;
  const height = region.bottom - region.top;
  if (width < 1 || height < 1) throw problem('INVALID_REGION', '编辑区域无效。');
  const crop = { left: region.left, top: region.top, width, height };
  const original = await sharp(originalPng).extract(crop).ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const edited = await sharp(editedPng).resize(width, height, { fit: 'fill' }).ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  // 权重 = 膨胀一圈后羽化的遮罩：过渡带落在遮罩外侧一两像素，接缝不露白。
  const { data: weight } = await sharp(maskPng).extract(crop).greyscale()
    .blur(feather).threshold(20).blur(feather)
    .raw().toBuffer({ resolveWithObject: true });

  const channels = original.info.channels;
  const out = Buffer.from(original.data);
  const pixels = width * height;
  for (let p = 0; p < pixels; p++) {
    const w = weight[p];
    if (!w) continue;
    const i = p * channels;
    const a = w / 255;
    for (let c = 0; c < 3; c++) {
      out[i + c] = Math.round(original.data[i + c] * (1 - a) + edited.data[i + c] * a);
    }
    // alpha 沿用原图：改的这块本来就在不透明区里，别把不透明改没了。
  }
  const patched = await sharp(out, { raw: { width, height, channels } }).png().toBuffer();
  return sharp(originalPng).composite([{ input: patched, left: region.left, top: region.top }]).png().toBuffer();
}

// 30% 上下文裁剪贴回的自适应边缘羽化（溶图与无原生遮罩模型共用）：
// 选区核心区保持 100% 新图（不稀释接触阴影与编辑结果），仅在不贴画布边界的上下文留白外沿
// 用 smoothstep 平滑过渡回原图，彻底消除 0px 硬矩形接缝。
async function blendRegionFeathered(originalPng, editedPng, region, selection, canvas) {
  const width = region.right - region.left;
  const height = region.bottom - region.top;
  if (width < 1 || height < 1) throw problem('INVALID_REGION', '编辑区域无效。');
  const crop = { left: region.left, top: region.top, width, height };
  const original = await sharp(originalPng).extract(crop).ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const edited = await sharp(editedPng).resize(width, height, { fit: 'fill' }).ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });

  const sel = selection || region;
  const cw = (canvas && canvas.width) || region.right;
  const ch = (canvas && canvas.height) || region.bottom;
  const featherOf = (touchesCanvasEdge, pad) => {
    if (touchesCanvasEdge || pad <= 0) return 0;
    return Math.min(48, Math.max(4, Math.round(pad * 0.65)));
  };
  const fL = featherOf(region.left <= 0, Math.max(0, sel.left - region.left));
  const fR = featherOf(region.right >= cw, Math.max(0, region.right - sel.right));
  const fT = featherOf(region.top <= 0, Math.max(0, sel.top - region.top));
  const fB = featherOf(region.bottom >= ch, Math.max(0, region.bottom - sel.bottom));

  const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
  const wx = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const wl = fL > 0 && x < fL ? smooth((x + 0.5) / fL) : 1;
    const wr = fR > 0 && (width - 1 - x) < fR ? smooth((width - 0.5 - x) / fR) : 1;
    wx[x] = wl * wr;
  }
  const wy = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    const wt = fT > 0 && y < fT ? smooth((y + 0.5) / fT) : 1;
    const wb = fB > 0 && (height - 1 - y) < fB ? smooth((height - 0.5 - y) / fB) : 1;
    wy[y] = wt * wb;
  }

  const channels = original.info.channels;
  const out = Buffer.from(original.data);
  for (let y = 0; y < height; y++) {
    const rowW = wy[y];
    for (let x = 0; x < width; x++) {
      const a = rowW * wx[x];
      if (a <= 0) continue;
      const i = (y * width + x) * channels;
      if (a >= 1) {
        out[i] = edited.data[i];
        out[i + 1] = edited.data[i + 1];
        out[i + 2] = edited.data[i + 2];
      } else {
        out[i] = Math.round(original.data[i] * (1 - a) + edited.data[i] * a);
        out[i + 1] = Math.round(original.data[i + 1] * (1 - a) + edited.data[i + 1] * a);
        out[i + 2] = Math.round(original.data[i + 2] * (1 - a) + edited.data[i + 2] * a);
      }
    }
  }
  const patched = await sharp(out, { raw: { width, height, channels } }).png().toBuffer();
  return sharp(originalPng).composite([{ input: patched, left: region.left, top: region.top }]).png().toBuffer();
}

// 保护选区像素回贴（产品精修锁 Logo / 丝印文字）：
// maskPng 白色区域为「需锁死原图的保护区」，黑色区域保留精修结果。
// 对蒙版做轻度高斯模糊（sigma=1.2）平滑 1~2px 接缝，核心区保持 100% 原图像素零形变。
async function applyProtectMask(basePng, editedPng, maskPng, canvas) {
  const width = canvas && canvas.width;
  const height = canvas && canvas.height;
  if (!width || !height || !maskPng) return editedPng;
  const [base, edited, mask] = await Promise.all([
    sharp(basePng).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(editedPng).resize(width, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(maskPng).resize(width, height, { fit: 'fill' }).removeAlpha().greyscale().blur(1.2).raw().toBuffer()
  ]);
  const channels = edited.info.channels;
  const out = Buffer.from(edited.data);
  const total = width * height;
  for (let p = 0; p < total; p++) {
    const m = mask[p];
    if (m <= 0) continue;
    const i = p * channels;
    if (m >= 255) {
      out[i] = base.data[i];
      out[i + 1] = base.data[i + 1];
      out[i + 2] = base.data[i + 2];
    } else {
      const a = m / 255;
      out[i] = Math.round(edited.data[i] * (1 - a) + base.data[i] * a);
      out[i + 1] = Math.round(edited.data[i + 1] * (1 - a) + base.data[i + 1] * a);
      out[i + 2] = Math.round(edited.data[i + 2] * (1 - a) + base.data[i + 2] * a);
    }
  }
  return sharp(out, { raw: { width, height, channels } }).png().toBuffer();
}

module.exports = {
  decodeCapture,
  inspectImage,
  prepareExpansion,
  buildExpandInput,
  previewPng,
  binaryMaskPng,
  planMaskFrame,
  blendMaskRegion,
  blendRegionFeathered,
  applyProtectMask,
  MASK_MAX_PIXELS,
  MASK_MIN_SIDE
};
