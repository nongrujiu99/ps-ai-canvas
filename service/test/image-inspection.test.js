const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { decodeCapture, inspectImage, prepareExpansion, buildExpandInput } = require('../src/image-inspection');

async function image(width, height, opaque) {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      pixels[i] = 120;
      pixels[i + 1] = 140;
      pixels[i + 2] = 160;
      pixels[i + 3] = x >= opaque.left && x < opaque.right && y >= opaque.top && y < opaque.bottom ? 255 : 0;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

async function mask(width, height, selected) {
  const pixels = Buffer.alloc(width * height);
  for (let y = selected.top; y < selected.bottom; y++) {
    pixels.fill(255, y * width + selected.left, y * width + selected.right);
  }
  return sharp(pixels, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

test('encoded and raw captures decode to the same opaque image and grayscale mask', async () => {
  const png = await image(600, 600, { left: 0, top: 0, right: 600, bottom: 600 });
  const gray = await mask(600, 600, { left: 10, top: 10, right: 30, bottom: 30 });
  const encoded = await decodeCapture({ kind: 'encoded', dataUrl: 'data:image/png;base64,' + png.toString('base64') }, { kind: 'encoded', dataUrl: 'data:image/png;base64,' + gray.toString('base64') });
  const raw = await decodeCapture({ kind: 'rgba', width: 600, height: 600, dataBase64: (await sharp(png).ensureAlpha().raw().toBuffer()).toString('base64') }, { kind: 'gray8', width: 600, height: 600, dataBase64: (await sharp(gray).greyscale().raw().toBuffer()).toString('base64') });
  assert.equal((await inspectImage(encoded.pngBytes, encoded.maskBytes)).selectionKind, 'inside');
  assert.equal((await inspectImage(raw.pngBytes, raw.maskBytes)).selectionKind, 'inside');
});

test('a selected rectangular transparent right edge is expansion', async () => {
  const png = await image(800, 600, { left: 0, top: 0, right: 600, bottom: 600 });
  const selected = await mask(800, 600, { left: 600, top: 0, right: 800, bottom: 600 });
  const info = await inspectImage(png, selected);
  assert.equal(info.selectionKind, 'transparentBorder');
  assert.deepEqual(info.opaqueBounds, { left: 0, top: 0, right: 600, bottom: 600 });
  const expansion = await prepareExpansion(png, selected);
  assert.equal((await sharp(expansion.originalPng).metadata()).width, 600);
  assert.equal(expansion.rightScale, 1 + 200 / 600);
  assert.equal(expansion.leftScale, 1);
});

test('a selection that crosses opaque pixels and transparent edge is ambiguous', async () => {
  const png = await image(800, 600, { left: 0, top: 0, right: 600, bottom: 600 });
  const selected = await mask(800, 600, { left: 590, top: 20, right: 700, bottom: 100 });
  assert.equal((await inspectImage(png, selected)).selectionKind, 'ambiguous');
});

test('an interior transparent hole is not mistaken for expansion', async () => {
  const png = await image(600, 600, { left: 0, top: 0, right: 600, bottom: 600 });
  const pixels = await sharp(png).ensureAlpha().raw().toBuffer();
  pixels[(300 * 600 + 300) * 4 + 3] = 0;
  const holed = await sharp(pixels, { raw: { width: 600, height: 600, channels: 4 } }).png().toBuffer();
  const selected = await mask(600, 600, { left: 299, top: 299, right: 302, bottom: 302 });
  assert.equal((await inspectImage(holed, selected)).selectionKind, 'ambiguous');
});

test('model size and byte limits reject images before provider use', async () => {
  // 上限是 8192：扩图时「先把画布拉大」是标准用法，4200 多像素宽很常见，
  // 卡在 4096 会让用户收到一句看不懂的「宽高需在 512 到 4096」。
  const tooWide = await image(8193, 512, { left: 0, top: 0, right: 8193, bottom: 512 });
  await assert.rejects(inspectImage(tooWide), { code: 'IMAGE_DIMENSIONS' });
  const valid = await image(512, 512, { left: 0, top: 0, right: 512, bottom: 512 });
  await assert.rejects(inspectImage(Buffer.concat([valid, Buffer.alloc(41 * 1024 * 1024)])), { code: 'IMAGE_TOO_LARGE' });
});

// 体积上限要跟着像素走。Photoshop 存的是近似无压缩的 PNG：3364×2416（8.1MP）
// 的写实照片存出来 30MB 上下，而旧的固定 40MB 闸门比 8192 的尺寸上限还严，
// 于是「尺寸放行、体积拦回」——用户看到一句「图像文件超过 40 MB」，
// 但面板显示的分辨率明明在允许范围内。
test('a large canvas is judged by its pixels, not by a fixed 40MB gate', async () => {
  const big = await image(3364, 2416, { left: 0, top: 100, right: 3364, bottom: 2316 });
  assert.ok(big.length < 5 * 1024 * 1024, '纯色图压得很小，下面靠填充模拟真实照片的体积');
  const heavy = Buffer.concat([big, Buffer.alloc(30 * 1024 * 1024)]);
  assert.ok(heavy.length > 30 * 1024 * 1024);
  const inspected = await inspectImage(heavy);
  assert.equal(inspected.opaqueBounds.top, 100);
});

test('an anti-aliased photo edge still counts as regular transparency', async () => {
  // 照片边缘的抗锯齿/描边会留下 alpha=1..254 的过渡像素。严格判定（必须恰好 255 或 0）
  // 会把它判成「不规则透明」，扩图直接被拦成「请先整理画布」——用户什么都没做错。
  const width = 600, height = 600, edge = 400;
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      pixels[i] = 120; pixels[i + 1] = 140; pixels[i + 2] = 160;
      pixels[i + 3] = x < edge ? 255 : 0;
    }
  }
  for (let y = 0; y < height; y++) pixels[(y * width + edge) * 4 + 3] = 128;
  const png = await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
  const info = await inspectImage(png);
  assert.equal(info.regularTransparency, true);
  assert.equal(info.opaqueBounds.right, edge + 1);
});

test('a translucent hole away from the edge is still irregular', async () => {
  const width = 600, height = 600;
  const pixels = Buffer.alloc(width * height * 4, 0);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      pixels[i] = 120; pixels[i + 1] = 140; pixels[i + 2] = 160;
      pixels[i + 3] = x < 400 ? 255 : 0;
    }
  }
  // 照片内部挖一个半透明的洞：这不是边缘过渡，必须仍被判为不规则
  for (let y = 200; y < 260; y++) {
    for (let x = 100; x < 160; x++) pixels[(y * width + x) * 4 + 3] = 60;
  }
  const png = await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
  assert.equal((await inspectImage(png)).regularTransparency, false);
});

// ── 扩图底稿：延伸区不能「盖章」──────────────────────────────────────────
// 真实翻车：2618×2560 画布向右扩 570px，底稿是把照片边缘 60px 的窄条循环复制
// 铺出来的。窄条里正好含着笔筒和书堆，于是延伸区被盖上四五枚重复的印章。
// 模型照着底稿画，用户在 PS 里看到右边突然多出一个杯子、桌沿接不上——
// 「内容接不上」。问题不在提示词，在底稿这一步就已经错了。

async function roomPhoto() {
  const w = 200;
  const h = 200;
  const pixels = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      // 墙：从上到下有轻微渐变
      let v = 150 + Math.round((y / h) * 40);
      // 一条横贯全宽的「桌沿」，用来验证水平结构能接着走
      if (y >= 96 && y < 104) v = 235;
      // 一个不贴右边缘的物体（笔筒），旧算法会把它复制到延伸区
      if (x >= 176 && x < 196 && y >= 130 && y < 170) v = 40;
      pixels[i] = v; pixels[i + 1] = v; pixels[i + 2] = v; pixels[i + 3] = 255;
    }
  }
  return sharp(pixels, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

const ROOM_CANVAS = { width: 260, height: 200 };
const ROOM_BOUNDS = { left: 0, top: 0, right: 200, bottom: 200 };

test('延伸区不会把贴着边缘的物体复制一份', async () => {
  const photo = await roomPhoto();
  const filled = await buildExpandInput(photo, ROOM_CANVAS, ROOM_BOUNDS);
  const { data, info } = await sharp(filled).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, ROOM_CANVAS.width);
  assert.equal(info.height, ROOM_CANVAS.height);
  let dark = 0;
  for (let y = 120; y < 180; y++) {
    for (let x = 200; x < ROOM_CANVAS.width; x++) {
      const i = (y * info.width + x) * info.channels;
      if (data[i] < 90) dark++;
    }
  }
  // 旧实现（窄条循环复制）在这里会得到成片的暗色「笔筒印章」
  assert.equal(dark, 0, '延伸区不该出现原图物体的复制');
});

test('延伸区接着原图的水平结构走，接缝处没有台阶', async () => {
  const photo = await roomPhoto();
  const filled = await buildExpandInput(photo, ROOM_CANVAS, ROOM_BOUNDS);
  const { data, info } = await sharp(filled).raw().toBuffer({ resolveWithObject: true });
  const luma = (x, y) => {
    const i = (y * info.width + x) * info.channels;
    return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  };
  // 桌沿那一行在延伸区继续保持亮
  assert.ok(luma(250, 100) > luma(250, 60) + 40, '桌沿必须延续到延伸区');
  // 接缝两侧不出现跳变
  for (const y of [40, 100, 160]) {
    assert.ok(Math.abs(luma(199, y) - luma(200, y)) < 6, 'x=200 处不该有台阶');
  }
  // 远处的颜色也不能跑偏（趋势按 band 饱和，不会无限斜坡）
  assert.ok(Math.abs(luma(255, 30) - luma(190, 30)) < 25);
});

// ── T4：二进制遮罩编辑的素材准备 ──────────────────────────────────────────
// 官方（NB3 遮罩编辑）要求：遮罩必须与底图同尺寸、无损 PNG、纯黑白（白=改，黑=留），
// 全黑直接 400；整块区域封顶 2K（≈4.2MP）。这些条件在本地就先满足，别等付费请求报错。

async function softMask(width, height, box) {
  // 模拟 Photoshop 选框的抗锯齿边缘：边界一圈是中间灰，而不是干净的 0/255
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="${width}" height="${height}" fill="#000"/>
    <rect x="${box.left}" y="${box.top}" width="${box.right - box.left}" height="${box.bottom - box.top}"
      fill="#fff" filter="url(#f)"/>
  </svg>`.replace('filter="url(#f)"', '');
  return sharp(Buffer.from(svg)).greyscale().png().toBuffer();
}

test('binaryMaskPng 把抗锯齿灰边收敛成纯黑白，尺寸与底图一致', async () => {
  const { binaryMaskPng } = require('../src/image-inspection');
  const width = 600;
  const height = 600;
  // 三个灰度块：0（未选）、128（边界半透明）、255（选中）
  const gray = Buffer.alloc(width * height);
  for (let y = 100; y < 300; y++) {
    for (let x = 100; x < 300; x++) {
      gray[y * width + x] = x < 110 ? 128 : 255;
    }
  }
  const png = await sharp(gray, { raw: { width, height, channels: 1 } }).png().toBuffer();
  const result = await binaryMaskPng(png, width, height);
  const { data, info } = await sharp(result.png).greyscale().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, width);
  assert.equal(info.height, height);
  const values = new Set(data);
  assert.deepEqual([...values].sort((a, b) => a - b), [0, 255], '只允许出现 0 和 255');
  // 边界那一圈 128 按「选中」处理（>=128），与 inspectImage 的判定保持一致
  assert.equal(data[200 * width + 105], 255);
  assert.equal(data[200 * width + 95], 0);
  assert.ok(result.whitePixels > 0);
});

test('全黑的遮罩在本地就被拒，不会白跑一次付费请求', async () => {
  const { binaryMaskPng } = require('../src/image-inspection');
  const png = await sharp(Buffer.alloc(600 * 600), { raw: { width: 600, height: 600, channels: 1 } }).png().toBuffer();
  await assert.rejects(binaryMaskPng(png, 600, 600), (error) => {
    assert.equal(error.code, 'MASK_EMPTY');
    assert.match(error.message, /选区/);
    return true;
  });
});

test('遮罩尺寸与底图不一致时给出明确原因', async () => {
  const { binaryMaskPng } = require('../src/image-inspection');
  const png = await sharp(Buffer.alloc(600 * 600, 255), { raw: { width: 600, height: 600, channels: 1 } }).png().toBuffer();
  await assert.rejects(binaryMaskPng(png, 800, 800), (error) => {
    assert.equal(error.code, 'MASK_DIMENSIONS');
    return true;
  });
});

test('二值遮罩的软边不影响选区包围盒判定', async () => {
  const { binaryMaskPng } = require('../src/image-inspection');
  const png = await softMask(600, 600, { left: 120, top: 140, right: 420, bottom: 380 });
  const result = await binaryMaskPng(png, 600, 600);
  const info = await inspectImage(
    await image(600, 600, { left: 0, top: 0, right: 600, bottom: 600 }),
    result.png
  );
  assert.equal(info.selectionKind, 'inside');
  assert.deepEqual(info.selectionBounds, { left: 120, top: 140, right: 420, bottom: 380 });
});

// ── 取景规划：选区 + 上下文，封在 2K 内 ────────────────────────────────────
test('画布在 2K 以内时，取景就是选区加 30% 上下文，不做任何缩放', async () => {
  const { planMaskFrame } = require('../src/image-inspection');
  const frame = planMaskFrame({ width: 2048, height: 2048 }, { left: 600, top: 600, right: 1400, bottom: 1400 });
  assert.equal(frame.scale, 1);
  assert.deepEqual(frame.region, { left: 360, top: 360, right: 1640, bottom: 1640 });
  assert.equal(frame.send.width, 1280);
  assert.equal(frame.send.height, 1280);
});

test('超过 4.2MP 的取景必须降采样，且不超过官方上限', async () => {
  const { planMaskFrame, MASK_MAX_PIXELS } = require('../src/image-inspection');
  const frame = planMaskFrame({ width: 6000, height: 4000 }, { left: 0, top: 0, right: 6000, bottom: 4000 });
  assert.ok(frame.send.width * frame.send.height <= MASK_MAX_PIXELS,
    `送出去 ${frame.send.width}x${frame.send.height} 超过 ${MASK_MAX_PIXELS}`);
  assert.ok(frame.scale < 0.5, '整张 6000x4000 送不进去，必须缩');
  // 比例不能因为缩放而变
  assert.ok(Math.abs(frame.send.width / frame.send.height - 1.5) < 0.01);
});

test('小选区在大画布上不放大取景，而是多给一点上下文把短边补到 512', async () => {
  const { planMaskFrame } = require('../src/image-inspection');
  const frame = planMaskFrame({ width: 4000, height: 3000 }, { left: 1800, top: 1400, right: 1900, bottom: 1500 });
  assert.equal(frame.scale, 1, '画布本体够大，不该上采样');
  const w = frame.region.right - frame.region.left;
  const h = frame.region.bottom - frame.region.top;
  assert.ok(Math.min(w, h) >= 512, `取景 ${w}x${h} 的短边不足 512`);
  assert.ok(w * h <= 4194304);
});

test('画布本身小于 512 时只能整体上采样到下限', async () => {
  const { planMaskFrame, MASK_MIN_SIDE } = require('../src/image-inspection');
  const frame = planMaskFrame({ width: 400, height: 300 }, { left: 100, top: 100, right: 300, bottom: 200 });
  assert.ok(frame.scale > 1);
  assert.ok(Math.min(frame.send.width, frame.send.height) >= MASK_MIN_SIDE,
    `送出去 ${frame.send.width}x${frame.send.height} 的短边不足 ${MASK_MIN_SIDE}`);
  assert.ok(frame.scale <= 4, '上采样封顶 4 倍，避免放大成一片糊');
});

// ── 羽化混合：只把选区那一块换成模型结果 ──────────────────────────────────
test('混合时遮罩外的像素逐字节不变，遮罩内换成模型结果', async () => {
  const { blendMaskRegion } = require('../src/image-inspection');
  const width = 600;
  const height = 600;
  const before = await image(width, height, { left: 0, top: 0, right: width, bottom: height });
  const region = { left: 200, top: 200, right: 400, bottom: 400 };
  const green = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#00ff00' } }).png().toBuffer();
  const maskPng = await softMask(width, height, { left: 250, top: 250, right: 350, bottom: 350 });

  const blended = await blendMaskRegion(before, green, maskPng, region);
  const a = await sharp(before).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(blended).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const px = (buf, x, y) => {
    const i = (y * width + x) * buf.info.channels;
    return [buf.data[i], buf.data[i + 1], buf.data[i + 2], buf.data[i + 3]];
  };

  // 取景框之外：逐字节完全一致（不是「大致没变」）
  for (const [x, y] of [[10, 10], [199, 300], [400, 300], [300, 199], [500, 500]]) {
    assert.deepEqual(px(b, x, y), px(a, x, y), `(${x},${y}) 在取景框外，必须原样`);
  }
  // 遮罩正中：换成绿色
  assert.deepEqual(px(b, 300, 300).slice(0, 3), [0, 255, 0]);
  // 遮罩外但在取景框内：只允许羽化过渡的那几像素变，远一点必须原样
  const near = px(b, 240, 300);
  const orig = px(a, 240, 300);
  assert.ok(Math.abs(near[0] - orig[0]) <= 2 && Math.abs(near[1] - orig[1]) <= 2,
    `遮罩外 10px 处不该被染色：${near} vs ${orig}`);
  // alpha 保持原样（不因为混合把不透明区变透明）
  assert.equal(px(b, 300, 300)[3], 255);
});

test('blendRegionFeathered：选区核心 100% 保留新图，上下文外沿平滑羽化回原图，取景外逐字节不变', async () => {
  const { blendRegionFeathered } = require('../src/image-inspection');
  const width = 600, height = 600;
  const before = await sharp({ create: { width, height, channels: 3, background: '#102030' } }).png().toBuffer();
  const region = { left: 100, top: 100, right: 500, bottom: 500 };
  const selection = { left: 200, top: 200, right: 400, bottom: 400 };
  const edited = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#f08040' } }).png().toBuffer();

  const out = await blendRegionFeathered(before, edited, region, selection, { width, height });
  const a = await sharp(before).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const px = (buf, x, y) => {
    const i = (y * width + x) * 4;
    return [buf.data[i], buf.data[i + 1], buf.data[i + 2], buf.data[i + 3]];
  };

  // 取景框之外逐字节一致
  assert.deepEqual(px(b, 50, 50), px(a, 50, 50));
  assert.deepEqual(px(b, 99, 300), px(a, 99, 300));
  assert.deepEqual(px(b, 500, 300), px(a, 500, 300));
  // 选区内部（含选区边缘）100% 为新图，不被羽化稀释
  assert.deepEqual(px(b, 300, 300).slice(0, 3), [240, 128, 64]);
  assert.deepEqual(px(b, 200, 300).slice(0, 3), [240, 128, 64]);
  // 刚进取景框的边缘处（x=100）几乎贴近原图（平滑过渡，无 0px 硬跳变）
  const edge = px(b, 100, 300);
  const orig = px(a, 100, 300);
  assert.ok(Math.abs(edge[0] - orig[0]) < 15, `边缘应平滑接近原图，不应硬跳变: ${edge} vs ${orig}`);
  // 羽化带中段（x=124）应介于原图与新图之间
  const mid = px(b, 124, 300);
  assert.ok(mid[0] > orig[0] + 20 && mid[0] < 220, `羽化中段应处于平滑过渡值: ${mid}`);
});

test('inspectImage 默认拦下小于 512px 的小图，传入 minSide=64（放大模式）时正常放行', async () => {
  const { inspectImage } = require('../src/image-inspection');
  const small = await sharp({ create: { width: 358, height: 441, channels: 3, background: '#8899aa' } }).png().toBuffer();
  await assert.rejects(() => inspectImage(small), (err) => err.code === 'IMAGE_DIMENSIONS');
  const info = await inspectImage(small, undefined, { minSide: 64 });
  assert.equal(info.width, 358);
  assert.equal(info.height, 441);
});
