'use strict';

const test = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const {
  planExpandWindows,
  windowUpload,
  applyWindowFill,
  expandDirections,
  TILE_PIXELS,
  CTX_MIN
} = require('../src/expand-tiles');

// 用户实际场景：3364×2416 的文档，照片 3364×2102、底部留 314 的扩展区。
const USER = {
  canvas: { left: 0, top: 0, right: 3364, bottom: 2416 },
  photo: { left: 0, top: 0, right: 3364, bottom: 2102 }
};

// 更宽的文档：11616×12864，底部留 512。
const BIG = {
  canvas: { left: 0, top: 0, right: 11616, bottom: 12864 },
  photo: { left: 0, top: 0, right: 11616, bottom: 12352 }
};

// 带宽 / 高度可调的测试底图：照片不透明、扩展区透明，和真实抓图一致。
async function canvasWith(width, height, photoBottom) {
  const photo = await sharp({
    create: { width, height: photoBottom, channels: 3, background: '#224466' }
  }).png().toBuffer();
  return sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: photo, left: 0, top: 0 }])
    .png().toBuffer();
}

test('only the sides with a real offset count as expansion', () => {
  assert.deepEqual(expandDirections({ top: 0, right: 0, bottom: 512, left: 0 }), ['bottom']);
  assert.deepEqual(expandDirections({ top: 300, right: 0, bottom: 512, left: 0 }), ['top', 'bottom']);
  assert.deepEqual(expandDirections({ top: 0, right: 0, bottom: 0, left: 0 }), []);
});

// 上一版最大的问题：每块只见 512px 的条带，模型认不出场景，就自己往带子里塞东西。
// 上下文至少要有扩展量的两倍，且不小于 CTX_MIN。
test('each window keeps enough context for the model to read the scene', () => {
  for (const amount of [120, 314, 700]) {
    const plan = planExpandWindows({ ...USER, direction: 'bottom', expand: amount });
    assert.ok(plan.ctx >= CTX_MIN, `扩展 ${amount}px 时上下文只有 ${plan.ctx}px`);
    if (amount * 2 > CTX_MIN) assert.ok(plan.ctx >= Math.min(amount * 2, 1600), '上下文要跟着扩展量走');
  }
});

test('windows are budget-sized and never exceed the model output tier', () => {
  const plan = planExpandWindows({ ...BIG, direction: 'bottom', expand: 512 });
  assert.ok(plan.count > 1, '11616 宽必须分段');
  assert.ok(plan.pixelsPerWindow <= TILE_PIXELS, '单窗请求不能超过预算，否则模型只会缩');
  assert.ok(plan.pixelsPerWindow > TILE_PIXELS * 0.9, '但也别切得太碎，白白多花调用次数');
});

// 拼接的正确性全压在这条不变量上：**按顺序首尾相接、铺满整条边、不留缝**。
// 唯一允许的重叠是每窗开头那几十像素的羽化带（用来把接缝化开），
// 而且必须正好等于该窗的 feather——多一点就是内容重复，少一点就是缝。
test('the paste regions line up end to end and cover the whole edge', () => {
  const total = 11616;
  const plan = planExpandWindows({ ...BIG, direction: 'bottom', expand: 512 });
  assert.equal(plan.windows[0].dest.left, 0);
  let cursor = 0;
  for (let i = 0; i < plan.windows.length; i++) {
    const win = plan.windows[i];
    assert.equal(win.dest.left, cursor - win.feather, '每一段必须接在上一段结束的位置（只许让出羽化带）');
    assert.ok(win.dest.width > 0);
    cursor = win.dest.left + win.dest.width;
  }
  assert.equal(cursor, total, '铺满整条边，不许多也不许少');
});

// 滑窗的关键：后一窗的输入里包含前一窗已经画好的那几列（covered），
// mask 只盖住还没画的列 + 一条羽化带——这样模型是「接着画」，不是另起一段。
test('later windows carry the previous result as context and only mask what is still blank', () => {
  const plan = planExpandWindows({ ...BIG, direction: 'bottom', expand: 512 });
  assert.equal(plan.windows[0].covered, 0, '第一窗全段都要画');
  assert.equal(plan.windows[0].feather, 0, '第一窗左边没有内容可羽化');
  assert.equal(plan.windows[0].mask.left, 0);
  assert.equal(plan.windows[0].mask.width, plan.windows[0].span);

  for (let i = 1; i < plan.windows.length; i++) {
    const prev = plan.windows[i - 1];
    const win = plan.windows[i];
    const overlap = prev.start + prev.span - win.start;
    assert.ok(win.covered > 0, '第 ' + (i + 1) + ' 窗必须带上上一窗已画好的内容');
    assert.equal(win.covered, overlap, 'covered 就是与上一窗重合的那几列');
    assert.ok(win.feather > 0 && win.feather <= win.covered, '羽化带不能比重合区还宽');
    assert.equal(win.mask.left, win.covered - win.feather);
    assert.equal(win.mask.width, win.span - win.covered + win.feather);
    assert.equal(win.mask.left + win.mask.width, win.span, 'mask 右边界要顶到窗口右边');
    // 上下文区（照片那一段高）不能进 mask，否则等于把原图重画一遍
    assert.equal(win.mask.top, plan.ctx);
    assert.equal(win.mask.height, 512);
  }
});

test('the window takes context from inside the photo and the mask sits in the new band', () => {
  const plan = planExpandWindows({ ...USER, direction: 'bottom', expand: 314 });
  const win = plan.windows[0];
  assert.equal(win.window.height, plan.ctx + 314);
  assert.equal(win.window.top + plan.ctx, 2102, '窗口的下沿正好落在照片底边');
  assert.equal(win.mask.top, plan.ctx);
  assert.equal(win.mask.height, 314);
  assert.equal(win.dest.top, 2102, '贴回去的位置在照片底边以下');
  assert.equal(win.dest.height, 314);
});

test('expanding upward flips the mask and the destination', () => {
  const photo = { left: 0, top: 512, right: 3364, bottom: 2416 };
  const plan = planExpandWindows({ canvas: { left: 0, top: 0, right: 3364, bottom: 2416 }, photo, direction: 'top', expand: 400 });
  const win = plan.windows[0];
  assert.equal(win.window.top, 112, '窗口上沿在照片上方');
  assert.equal(win.mask.top, 0, '新增区在窗口上半部分');
  assert.equal(win.dest.top, 112);
});

test('left and right slide along the other axis', () => {
  const photo = { left: 0, top: 0, right: 4000, bottom: 3000 };
  const canvas = { left: 0, top: 0, right: 4600, bottom: 3000 };
  const right = planExpandWindows({ canvas, photo, direction: 'right', expand: 600 });
  assert.equal(right.windows[0].axis, 'y');
  assert.equal(right.windows[0].window.left + right.ctx, 4000, '上下文贴在照片右边缘左侧');
  assert.equal(right.windows[0].mask.left, right.ctx);
  assert.equal(right.windows[0].mask.width, 600);
  assert.equal(right.windows[0].dest.left, 4000);

  let cursor = 0;
  for (const win of right.windows) {
    assert.equal(win.dest.top, cursor - win.feather);
    cursor = win.dest.top + win.dest.height;
  }
  assert.equal(cursor, 3000);

  const left = planExpandWindows({
    canvas: { left: -300, top: 0, right: 3000, bottom: 3000 },
    photo: { left: 0, top: 0, right: 3000, bottom: 3000 },
    direction: 'left',
    expand: 300
  });
  assert.equal(left.windows[0].window.left, -300);
  assert.equal(left.windows[0].mask.left, 0);
  assert.equal(left.windows[0].dest.left, -300);
});

// 小照片一次就够，不该为了「分块」而多花几次调用。
test('a photo that already fits stays a single window', () => {
  const plan = planExpandWindows({
    canvas: { left: 0, top: 0, right: 1200, bottom: 1400 },
    photo: { left: 0, top: 0, right: 1200, bottom: 1024 },
    direction: 'bottom',
    expand: 376
  });
  assert.equal(plan.count, 1);
  assert.equal(plan.overlap, 0);
  assert.equal(plan.windows[0].window.width, 1200);
});

// 送上游的图必须没有 alpha：透明区会被判内容违规，带 alpha 还会按 RGBA 解码顶到 20MB。
test('the upload is flattened and the mask covers only the band left to draw', async () => {
  const png = await canvasWith(1200, 1400, 1024);
  const plan = planExpandWindows({
    canvas: { left: 0, top: 0, right: 1200, bottom: 1400 },
    photo: { left: 0, top: 0, right: 1200, bottom: 1024 },
    direction: 'bottom',
    expand: 376
  });
  const win = plan.windows[0];
  const { image, mask } = await windowUpload(sharp, png, win, { r: 160, g: 120, b: 90 });

  const imageMeta = await sharp(image).metadata();
  assert.equal(imageMeta.width, win.window.width);
  assert.equal(imageMeta.height, win.window.height);
  assert.equal(imageMeta.channels, 3, '送上游的图不能带 alpha');

  const at = async (buf, x, y) => {
    const raw = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const i = (y * raw.info.width + x) * raw.info.channels;
    return [raw.data[i], raw.data[i + 1], raw.data[i + 2]];
  };
  assert.deepEqual(await at(image, 600, 100), [0x22, 0x44, 0x66], '照片区原样送出');
  assert.deepEqual(await at(image, 600, imageMeta.height - 8), [160, 120, 90], '透明区填成底色，不留 alpha');

  const maskAt = async (x, y) => (await at(mask, x, y))[0];
  assert.equal(await maskAt(600, 100), 0, '上下文区不能进 mask');
  assert.equal(await maskAt(600, win.mask.top + 10), 255, '待画的带子要涂白');
  assert.equal(await maskAt(600, win.window.height - 1), 255, '带子要涂到窗口底边');
});

// 贴回时只取 mask 那块：模型会顺带把上下文「重画」一点点（实测最大差 22），
// 那不是我们要的——这张图要能当独立图层贴回 PS，新增区以外必须零改动。
test('applying a window keeps the photo untouched and lands the band where it belongs', async () => {
  const png = await canvasWith(1200, 1400, 1024);
  const plan = planExpandWindows({
    canvas: { left: 0, top: 0, right: 1200, bottom: 1400 },
    photo: { left: 0, top: 0, right: 1200, bottom: 1024 },
    direction: 'bottom',
    expand: 376
  });
  const win = plan.windows[0];
  // 模型返回的尺寸和窗口一致（实测 fill 会原样返回）
  const drawn = await sharp({
    create: { width: win.window.width, height: win.window.height, channels: 3, background: '#ff0000' }
  }).png().toBuffer();

  const merged = await applyWindowFill(sharp, png, win, drawn);
  const meta = await sharp(merged).metadata();
  assert.equal(meta.width, 1200);
  assert.equal(meta.height, 1400, '结果必须是画布尺寸');

  const raw = await sharp(merged).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x, y) => {
    const i = (y * raw.info.width + x) * raw.info.channels;
    return [raw.data[i], raw.data[i + 1], raw.data[i + 2], raw.data[i + 3]];
  };
  assert.deepEqual(at(600, 500), [0x22, 0x44, 0x66, 255], '照片区一个像素都不能动');
  assert.deepEqual(at(600, 1300), [255, 0, 0, 255], '新增区要贴上模型画的那条');
  assert.equal(at(600, 1399)[3], 255, '新增区要铺到画布最底边');
});

// 接缝羽化：后一窗的落点比上一窗的终点往回让 96px，这 96px 按 alpha 从 0 到 1 过渡。
// 不这么做，接缝就是一条笔直的硬边——一旦有物体跨过它，就会看见「东西凭空长出来」。
test('the seam is cross-faded instead of a hard vertical cut', async () => {
  const W = 2400;
  const H = 1050;
  const photoBottom = 800;
  const base = await canvasWith(W, H, photoBottom);
  // 整条带先涂成红色，代表上一窗已经画好的结果
  const red = await sharp({ create: { width: W, height: 250, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const work = await sharp(base).composite([{ input: red, left: 0, top: photoBottom }]).png().toBuffer();

  const plan = planExpandWindows({
    canvas: { left: 0, top: 0, right: W, bottom: H },
    photo: { left: 0, top: 0, right: W, bottom: photoBottom },
    direction: 'bottom',
    expand: 250
  });
  assert.ok(plan.count >= 2, '这个尺寸必须切成两窗以上，否则测不到接缝');
  const win = plan.windows[1];
  assert.ok(win.feather > 0);

  const drawn = await sharp({
    create: { width: win.window.width, height: win.window.height, channels: 3, background: '#0000ff' }
  }).png().toBuffer();
  const merged = await applyWindowFill(sharp, work, win, drawn);

  const raw = await sharp(merged).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x, y) => {
    const i = (y * raw.info.width + x) * raw.info.channels;
    return [raw.data[i], raw.data[i + 1], raw.data[i + 2]];
  };
  const y = photoBottom + 10;
  const edge = at(win.dest.left, y);
  const blended = at(win.dest.left + Math.round(win.feather / 2), y);
  const solid = at(win.dest.left + win.feather + 5, y);

  assert.ok(edge[0] > 240, '羽化起点应该几乎还是上一窗的红色（alpha≈0）');
  assert.ok(blended[2] > 60 && blended[0] > 60, '羽化中间应该是红蓝混合，不是一刀切');
  assert.ok(solid[2] > 240 && solid[0] < 15, '过了羽化带才是这一窗的蓝色');
  assert.deepEqual(at(600, 400), [0x22, 0x44, 0x66], '照片区不能被羽化波及');
});
