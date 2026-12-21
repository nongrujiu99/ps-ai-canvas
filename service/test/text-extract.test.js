const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const {
  buildTextExtractPrompt,
  buildTextErasePrompt,
  buildTextEraseFallbackPrompt,
  normalizeHexColor,
  parseExtractedText,
  fillCompactBadgesLocally,
  buildTextMask,
  refineTextBoxesFromDiff
} = require('../src/text-extract');
const { createVertexProvider } = require('../src/providers/vertex');
const { createOpenAiCompatProvider } = require('../src/providers/openai-compat');
const { createJobManager } = require('../src/jobs');

async function makeCanvasPng(width, height, bg = { r: 20, g: 40, b: 80, alpha: 1 }) {
  return sharp({
    create: { width, height, channels: 4, background: bg }
  }).png().toBuffer();
}

test('normalizeHexColor 与 parseExtractedText 正确映射归一化坐标、颜色与角度', () => {
  assert.equal(normalizeHexColor('fff'), '#FFFFFF');
  assert.equal(normalizeHexColor('#a1b2c3'), '#A1B2C3');
  assert.equal(normalizeHexColor('invalid'), '#111111');

  const raw = '```json\n' + JSON.stringify({
    items: [
      {
        text: '夏季新品\n限时特惠',
        box_2d: [100, 200, 300, 800],
        color: '#fff',
        font_size_norm: 75,
        font_style: 'sans',
        font_weight: 'bold',
        align: 'center',
        angle: 1.1,
        writing_mode: 'horizontal'
      },
      {
        text: '',
        box_2d: [0, 0, 50, 50]
      }
    ]
  }) + '\n```';

  const region = { left: 100, top: 200, right: 600, bottom: 1000 };
  const canvas = { width: 1000, height: 1200 };
  const items = parseExtractedText(raw, region, canvas);
  assert.equal(items.length, 1);
  assert.equal(items[0].text, '夏季新品\n限时特惠');
  assert.equal(items[0].left, 200);
  assert.equal(items[0].top, 280);
  assert.equal(items[0].right, 500);
  assert.equal(items[0].bottom, 440);
  assert.equal(items[0].color, '#FFFFFF');
  assert.equal(items[0].fontStyle, 'sans');
  assert.equal(items[0].fontWeight, 'bold');
  assert.equal(items[0].align, 'center');
  assert.equal(items[0].angle, 0, '小幅角度抖动应吸附为 0');
  assert.ok(items[0].fontSize >= 48 && items[0].fontSize <= 115);

  // 多色 spans 与 has_shadow 解析
  const spanJson = JSON.stringify({
    items: [{
      text: '【多通路阻击黑色素】 才是关键',
      box_2d: [800, 200, 860, 800],
      color: '#333333',
      font_size_norm: 30,
      has_shadow: true,
      spans: [
        { text: '【多通路阻击黑色素】', color: '#1F5699', font_weight: 'bold' },
        { text: ' 才是关键', color: '#333333', font_weight: 'normal' }
      ]
    }]
  });
  const spanItems = parseExtractedText(spanJson, null, { width: 800, height: 800 });
  assert.equal(spanItems[0].hasShadow, true);
  assert.equal(spanItems[0].spans.length, 2);
  assert.equal(spanItems[0].spans[0].color, '#1F5699');
  assert.equal(spanItems[0].spans[1].color, '#333333');

  assert.deepEqual(parseExtractedText('{"items":[]}', null, canvas), []);
  assert.throws(() => parseExtractedText('not json', null, canvas), { code: 'TEXT_EXTRACT_INVALID' });
});

test('buildTextMask 生成膨胀文字遮罩并严格受用户选区裁剪', async () => {
  const canvas = { width: 100, height: 100 };
  const items = [
    { left: 20, top: 20, right: 40, bottom: 30 },
    { left: 70, top: 70, right: 90, bottom: 80 }
  ];
  const selBuf = Buffer.alloc(100 * 100, 0);
  for (let y = 0; y < 50; y++) {
    for (let x = 0; x < 60; x++) selBuf[y * 100 + x] = 255;
  }
  const selPng = await sharp(selBuf, { raw: { width: 100, height: 100, channels: 1 } }).png().toBuffer();
  const maskRes = await buildTextMask(items, canvas, selPng);
  assert.ok(maskRes.whitePixels > 0);
  assert.ok(maskRes.unionBounds.right <= 60, '选区外的第二个文字框必须被选区遮罩清零');
  assert.ok(maskRes.unionBounds.bottom <= 50);

  const rawMask = await sharp(maskRes.maskPng).greyscale().raw().toBuffer();
  assert.equal(rawMask[25 * 100 + 30], 255, '第一个文字中心应为白色待擦除区');
  assert.equal(rawMask[75 * 100 + 80], 0, '选区外文字区应为黑色保留区');
});

test('buildTextMask 对大标题收紧顶部膨胀并按倾斜角生成旋转紧致框，保护上方皇冠与右下角装饰不被抹掉', async () => {
  const canvas = { width: 400, height: 300 };
  const maskRes = await buildTextMask([
    { left: 60, top: 45, right: 340, bottom: 135, angle: 0 }, // 90px 高大标题，padY 上限 10px（top>=35）
    { left: 50, top: 150, right: 350, bottom: 230, angle: -10 } // -10° 斜排，中心 (200, 190)
  ], canvas);
  const raw = await sharp(maskRes.maskPng).greyscale().raw().toBuffer();

  // 大标题上方 20px（y=25）的皇冠装饰区应保持黑色不擦除（旧版 28px 膨胀会误擦到 y=17）
  assert.equal(raw[25 * 400 + 90], 0, '大标题上方 20px 装饰应保持黑色受保护');
  // 斜排文字中心与斜带内为白色，而外接框的左上角 (60, 155) 与右下角 (340, 225) 空三角保持黑色
  assert.equal(raw[190 * 400 + 200], 255, '斜排文字中心应为白色');
  assert.equal(raw[155 * 400 + 60], 0, '斜排框左上角无字空白死角应保留黑色');
  assert.equal(raw[225 * 400 + 340], 0, '斜排框右下角装饰弧线位置应保留黑色');

  // 斜排大字号（fontSize=135, angle=-6）即使框宽 750 也不得把中间高偏旁顶部「亠」帽留在遮罩外
  const bigMaskRes = await buildTextMask([
    { text: '儿童相机', left: 50, top: 100, right: 800, bottom: 284, fontSize: 135, angle: -6 }
  ], { width: 900, height: 400 });
  const bigRaw = await sharp(bigMaskRes.maskPng).greyscale().raw().toBuffer();
  assert.equal(bigRaw[115 * 900 + 425], 255, '倾斜大字中间偏旁顶帽区域应被完整覆盖擦除');
  assert.equal(bigRaw[92 * 900 + 120], 0, '左上方错开文字的皇冠区域仍保持黑色受保护');
});

test('buildTextMask 传入原图时按文字色笔画轮廓膨胀，即使 horizontal rect 横跨同高度皇冠或紧邻黄弧线也 0 误伤', async () => {
  const w = 360;
  const h = 160;
  const buf = Buffer.alloc(w * h * 4);
  const paint = (l, t, r, b, red, green, blue) => {
    for (let y = t; y < b; y++) {
      for (let x = l; x < r; x++) {
        const idx = (y * w + x) * 4;
        buf[idx] = red;
        buf[idx + 1] = green;
        buf[idx + 2] = blue;
        buf[idx + 3] = 255;
      }
    }
  };
  paint(0, 0, w, h, 246, 228, 212); // 均匀米白海报底
  // 模拟左侧小皇冠底边与「童」字最高「亠」帽在同一高度带 (y=36..68)，且相距仅数像素
  paint(50, 36, 95, 68, 249, 208, 98); // 亮黄皇冠 #F9D062
  paint(120, 42, 310, 128, 255, 255, 255); // 文字白色外发光晕
  paint(126, 48, 190, 122, 80, 136, 211); // 蓝色左半「儿童」笔画 #5088D3
  paint(220, 48, 304, 122, 80, 136, 211); // 蓝色右半「相机」笔画（中间 x=190..220 留出白色/米白空隙）
  // 正下方 12px 处还有一条黄色手绘弧线
  paint(70, 132, 290, 140, 249, 208, 98);

  const origPng = await sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const res = await buildTextMask([
    { text: '儿童相机', left: 45, top: 36, right: 315, bottom: 130, fontSize: 80, color: '#5088D3', angle: 0 }
  ], { width: w, height: h }, null, origPng);
  const mask = await sharp(res.maskPng).greyscale().raw().toBuffer();

  assert.equal(mask[80 * w + 150], 255, '蓝色文字核心应完整进入待擦除遮罩');
  assert.equal(mask[80 * w + 205], 255, '字间底色/白色外发光空隙必须保持白色实心擦除，不能留字形空心描边');
  assert.equal(mask[50 * w + 72], 0, '同高度的黄色皇冠不能进入遮罩，应原像素保留');
  assert.equal(mask[136 * w + 180], 0, '下方紧邻的黄色手绘弧线应原像素保留');

  // 金属渐变/立体描边文字（贴紧字色的高彩度金边/立体投影连通文字笔画）不得被挖黑，必须保持实心擦除
  const bevelBuf = Buffer.alloc(w * h * 4);
  const paintB = (l, t, r, b, red, green, blue) => {
    for (let y = t; y < b; y++) {
      for (let x = l; x < r; x++) {
        const idx = (y * w + x) * 4;
        bevelBuf[idx] = red;
        bevelBuf[idx + 1] = green;
        bevelBuf[idx + 2] = blue;
        bevelBuf[idx + 3] = 255;
      }
    }
  };
  paintB(0, 0, w, h, 200, 30, 30); // 大红底 #C81E1E
  paintB(60, 40, 280, 110, 255, 204, 80); // 紧贴笔画的金黄立体描边 #FFCC50 (chroma=175)
  paintB(64, 44, 276, 106, 255, 245, 225); // 象牙白文字主体 #FFF5E1
  const bevelPng = await sharp(bevelBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const bevelRes = await buildTextMask([
    { text: '官方正品', left: 56, top: 36, right: 284, bottom: 114, fontSize: 68, color: '#FFF5E1', angle: 0 }
  ], { width: w, height: h }, null, bevelPng);
  const bevelMask = await sharp(bevelRes.maskPng).greyscale().raw().toBuffer();
  assert.equal(bevelMask[42 * w + 120], 255, '贴着文字笔画的金色立体描边连通文字区，必须保持 255 实心擦除，不能留空壳');
});

test('buildTextErasePrompt 与 buildTextExtractPrompt 不含强否定压制词及去水印敏感词', () => {
  const erase = buildTextErasePrompt('木纹桌面');
  assert.match(erase, /背景自然补全/);
  assert.match(erase, /木纹桌面/);
  for (const banned of ['100% 保留', '严禁', '严格锁死', '严格锁定', '绝不', '清除', '擦除']) {
    assert.equal(erase.includes(banned), false, '不得包含压制词或易触发审核词: ' + banned);
  }
  const ext = buildTextExtractPrompt('只提主标题');
  assert.match(ext, /box_2d/);
  assert.match(ext, /只提主标题/);
});

test('vertex extractText 完成「提字 JSON → 膨胀遮罩无痕擦除 → 锁死非文字区像素 → 透传 jobManager」', async () => {
  const origPng = await makeCanvasPng(512, 512, { r: 30, g: 60, b: 90, alpha: 1 });
  const erasedPatch = await makeCanvasPng(512, 512, { r: 210, g: 220, b: 230, alpha: 1 });
  const calls = [];

  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (calls.length === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  items: [{
                    text: '测试标题',
                    box_2d: [100, 100, 200, 400],
                    color: '#FFFFFF',
                    font_size_norm: 60,
                    font_style: 'sans',
                    font_weight: 'bold',
                    align: 'center',
                    angle: 0
                  }]
                })
              }]
            }
          }]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              inlineData: { mimeType: 'image/png', data: erasedPatch.toString('base64') }
            }]
          }
        }]
      })
    };
  };

  const provider = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIzaTestKey123',
    model: 'gemini-nano-banana-3',
    protocol: 'native',
    visionModel: 'gemini-2.5-flash'
  });

  const manager = createJobManager({ provider, pollIntervalMs: 1 });
  const { jobId } = await manager.start({
    operation: 'extractText',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
    layerDepth: 'bg_text',
    quality: 'medium',
    prompt: ''
  });

  let state;
  for (let i = 0; i < 80; i++) {
    state = manager.get(jobId);
    if (state.status !== 'pending' && state.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(state.status, 'succeeded');
  assert.equal(state.resultCount, 1);
  assert.equal(state.textLayers.length, 1);
  assert.equal(state.textLayers[0].text, '测试标题');
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /gemini-2\.5-flash:generateContent/);
  assert.match(calls[1].url, /gemini-nano-banana-3:generateContent/);
  assert.equal(calls[1].body.contents[0].parts[1].imageMetadata.referenceType, 'MASK');

  const outBytes = manager.getResult(jobId, 0);
  const { data } = await sharp(outBytes).raw().toBuffer({ resolveWithObject: true });
  // 文字中心像素 (x=120, y=75) 应被无痕替换为新底色 (210,220,230)
  const insideIdx = (75 * 512 + 120) * 4;
  assert.equal(data[insideIdx], 210);
  assert.equal(data[insideIdx + 1], 220);
  // 远离文字区域的像素 (x=480, y=480) 必须逐字节保留原图 (30,60,90)
  const outsideIdx = (480 * 512 + 480) * 4;
  assert.equal(data[outsideIdx], 30);
  assert.equal(data[outsideIdx + 1], 60);
  assert.equal(data[outsideIdx + 2], 90);
});

test('extractText 未检测到文字时返回 NO_TEXT_FOUND 且不发起生图消字请求；非透明模型选含主体分层提前拒绝', async () => {
  const origPng = await makeCanvasPng(512, 512);
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"items":[]}' }] } }]
      })
    };
  };

  const nb3 = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIzaTestKey123',
    model: 'gemini-nano-banana-3',
    protocol: 'native',
    visionModel: 'gemini-2.5-flash'
  });

  await assert.rejects(
    nb3.submit({
      operation: 'extractText',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
      layerDepth: 'bg_text'
    }),
    { code: 'NO_TEXT_FOUND' }
  );
  assert.equal(calls, 1, '无文字时只跑提字识别，不花消字生图的钱');

  const flash2 = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIzaTestKey123',
    model: 'gemini-3.1-flash-image',
    protocol: 'native'
  });
  await assert.rejects(
    flash2.submit({
      operation: 'extractText',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
      layerDepth: 'bg_subject_text'
    }),
    { code: 'UNSUPPORTED_OPERATION' }
  );
  assert.equal(calls, 1, '含主体分层前置校验失败时不触发请求');
});

test('vertex extractText 选「背景·主体·文字」在 NB3 下输出无字底图 + 透明主体 + 文字层，OpenAI 通用拒绝 extractText', async () => {
  const origPng = await makeCanvasPng(512, 512, { r: 30, g: 60, b: 90, alpha: 1 });
  const erasedPatch = await makeCanvasPng(512, 512, { r: 100, g: 120, b: 140, alpha: 1 });
  const subjectPng = await makeCanvasPng(512, 512, { r: 0, g: 0, b: 0, alpha: 0 });
  let step = 0;
  const fetchImpl = async () => {
    step++;
    if (step === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  items: [{ text: '标题', box_2d: [50, 50, 150, 300], color: '#FFFFFF' }]
                })
              }]
            }
          }]
        })
      };
    }
    const img = step === 2 ? erasedPatch : subjectPng;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: img.toString('base64') } }] } }]
      })
    };
  };

  const nb3 = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIzaTestKey123',
    model: 'gemini-nano-banana-3',
    protocol: 'native',
    visionModel: 'gemini-2.5-flash'
  });
  const submitted = await nb3.submit({
    operation: 'extractText',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
    layerDepth: 'bg_subject_text'
  });
  assert.equal(submitted.cost.imageCount, 2);
  assert.equal(submitted.textLayers.length, 1);
  const poll = await nb3.poll(submitted.taskId);
  assert.equal(poll.resultUrls.length, 2);

  let oaiCalls = 0;
  const oai = createOpenAiCompatProvider({
    fetchImpl: async () => { oaiCalls++; return {}; },
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-image-2.6-sunburst'
  });
  await assert.rejects(
    oai.submit({
      operation: 'extractText',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') }
    }),
    { code: 'INVALID_OPERATION' }
  );
  assert.equal(oaiCalls, 0);
});

test('vertex extractText 遮罩擦除遇 HTTP 451 安全拦截时自动切换局部重绘中性提示词重试并成功', async () => {
  const origPng = await makeCanvasPng(512, 512, { r: 25, g: 50, b: 75, alpha: 1 });
  const repairedPng = await makeCanvasPng(512, 512, { r: 190, g: 200, b: 210, alpha: 1 });
  let step = 0;
  const fetchImpl = async () => {
    step++;
    if (step === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  items: [{ text: '活动海报', box_2d: [100, 100, 220, 420], color: '#FFFFFF' }]
                })
              }]
            }
          }]
        })
      };
    }
    if (step === 2) {
      return {
        ok: false,
        status: 451,
        text: async () => JSON.stringify({
          error: { message: 'The request was rejected by the content safety policy. Please revise the prompt or reference images.' }
        })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: repairedPng.toString('base64') } }]
          }
        }]
      })
    };
  };

  const nb3 = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://ai.comfly.org',
    apiKey: 'sk-test',
    model: 'gemini-nano-banana-3',
    protocol: 'native',
    visionModel: 'gemini-3.5-flash-lite'
  });

  const submitted = await nb3.submit({
    operation: 'extractText',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
    layerDepth: 'bg_text'
  });
  assert.equal(step, 3, '遇 451 后应自动改用局部重绘重试一次并成功');
  assert.equal(submitted.textLayers.length, 1);
  const outBytes = await nb3.download('vertex-inline:' + submitted.taskId);
  const { data } = await sharp(outBytes).raw().toBuffer({ resolveWithObject: true });
  const outsideIdx = (480 * 512 + 480) * 4;
  assert.equal(data[outsideIdx], 25, '降级重绘后仍通过 blendMaskRegion 逐字节锁死非文字区');
});

test('vertex extractText 当 NB3 遮罩擦除与局部重绘双双触发 451 时，自动借用「香蕉 2」无 thinkingConfig 补全并写入说明与计费', async () => {
  const origPng = await makeCanvasPng(512, 512, { r: 25, g: 50, b: 75, alpha: 1 });
  const repairedPng = await makeCanvasPng(512, 512, { r: 190, g: 200, b: 210, alpha: 1 });
  const seenUrls = [];
  let flash2Body = null;
  const fetchImpl = async (url, init) => {
    seenUrls.push(url);
    if (seenUrls.length === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{ text: JSON.stringify({ items: [{ text: '官方正品', box_2d: [100, 100, 220, 420], color: '#FFFFFF' }] }) }]
            }
          }]
        })
      };
    }
    if (/gemini-nano-banana-3/.test(url)) {
      return {
        ok: false,
        status: 451,
        text: async () => JSON.stringify({ error: { message: 'content safety policy' } })
      };
    }
    flash2Body = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: repairedPng.toString('base64') } }] } }]
      })
    };
  };

  const nb3 = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://ai.comfly.org',
    apiKey: 'sk-test',
    model: 'gemini-nano-banana-3',
    protocol: 'native',
    visionModel: 'gemini-3.5-flash'
  });

  const submitted = await nb3.submit({
    operation: 'extractText',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
    layerDepth: 'bg_text',
    quality: 'medium'
  });

  assert.equal(seenUrls.length, 4, '应依次经历 VLM + NB3 遮罩(451) + NB3 局部重绘(451) + 香蕉2 成功');
  assert.match(seenUrls[3], /gemini-3\.1-flash-image:generateContent/);
  assert.equal(flash2Body.generationConfig.thinkingConfig, undefined, '借用香蕉 2 时不得传 thinkingConfig');
  assert.equal(submitted.cost.model, 'gemini-3.1-flash-image');
  assert.match(submitted.notice, /香蕉 2/);
});

test('refineTextBoxesFromDiff 通过原图与无字底图差值校准右偏的 VLM 坐标框并还原真实字号', async () => {
  const w = 400;
  const h = 200;
  const cleanBuf = Buffer.alloc(w * h * 4, 0);
  const origBuf = Buffer.alloc(w * h * 4, 0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      cleanBuf[i] = 200; cleanBuf[i + 1] = 200; cleanBuf[i + 2] = 200; cleanBuf[i + 3] = 255;
      origBuf[i] = 200; origBuf[i + 1] = 200; origBuf[i + 2] = 200; origBuf[i + 3] = 255;
      // 真实文字像素严格落在 x: 100..300, y: 60..100（水平居中 x=200，字高 40px）
      if (x >= 100 && x < 300 && y >= 60 && y < 100) {
        origBuf[i] = 20; origBuf[i + 1] = 60; origBuf[i + 2] = 140;
      }
    }
  }
  const cleanPng = await sharp(cleanBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const origPng = await sharp(origBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();

  // 模拟轻量 VLM 返回右偏且偏松的包围盒 (120..340 而不是 100..300)
  const drifted = [{
    text: '危肌四伏 色斑反复',
    left: 120,
    top: 55,
    right: 340,
    bottom: 105,
    fontSize: 32,
    align: 'center'
  }];
  const refined = await refineTextBoxesFromDiff(origPng, cleanPng, drifted, { width: w, height: h });
  assert.equal(refined[0].left, 100);
  assert.equal(refined[0].right, 300);
  assert.equal(refined[0].top, 60);
  assert.equal(refined[0].bottom, 100);
  assert.equal((refined[0].left + refined[0].right) / 2, 200, '校准后中心回到 200px');
  assert.equal(refined[0].fontSize, 44, '按真实像素高度 40 / 0.90 还原字号 44px');
});

test('vertex 第三方中转站优先尝试 gemini-3.5-flash，且遇超时/轻量模型空结果自动回退不误报 NO_TEXT_FOUND', async () => {
  const origPng = await makeCanvasPng(512, 512, { r: 25, g: 50, b: 75, alpha: 1 });
  const erasedPng = await makeCanvasPng(512, 512, { r: 25, g: 50, b: 75, alpha: 1 });
  const seenModels = [];
  const fetchImpl = async (url) => {
    const m = /\/models\/([^/:]+):generateContent/i.exec(url);
    const modelId = m ? decodeURIComponent(m[1]) : 'unknown';
    seenModels.push(modelId);
    if (modelId === 'gemini-3.5-flash' || modelId === 'gemini-3.8-flash' || modelId === 'gemini-3.7-flash') {
      return {
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ error: { message: 'busy' } })
      };
    }
    if (modelId === 'gemini-3.5-flash-lite') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"items":[]}' }] } }]
        })
      };
    }
    if (modelId === 'gemini-2.5-flash') {
      const abortErr = new Error('The operation was aborted due to timeout');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (modelId === 'gemini-3-flash') {
      return {
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ error: { message: 'no channel' } })
      };
    }
    if (seenModels.length === 7) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  items: [{ text: '危肌四伏', box_2d: [80, 100, 160, 400], color: '#1E68B0', font_weight: 'bold' }]
                })
              }]
            }
          }]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: erasedPng.toString('base64') } }] } }]
      })
    };
  };

  const relayProvider = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-relay-test',
    model: 'gemini-nano-banana-3',
    protocol: 'native',
    requestTimeoutMs: 50
  });

  const out = await relayProvider.submit({
    operation: 'extractText',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
    layerDepth: 'bg_text'
  });

  assert.equal(out.textLayers.length, 1);
  assert.equal(out.textLayers[0].text, '危肌四伏');
  assert.deepEqual(
    seenModels.slice(0, 7),
    ['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-3-flash', 'gemini-nano-banana-3'],
    '中转站优先 gemini-3.5/3.8/3.7-flash，轻量模型空列表与超时模型均顺延到主模型复核'
  );
});

test('refineTextBoxesFromDiff 紧邻上下行仅距 12px 且带轻微阴影/底纹噪点时不串行膨胀字号', async () => {
  const w = 480;
  const h = 240;
  const bgR = 200;
  const bgG = 210;
  const bgB = 220;
  const origBuf = Buffer.alloc(w * h * 4);
  const cleanBuf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    origBuf[i * 4] = bgR;
    origBuf[i * 4 + 1] = bgG;
    origBuf[i * 4 + 2] = bgB;
    origBuf[i * 4 + 3] = 255;
    cleanBuf[i * 4] = bgR;
    cleanBuf[i * 4 + 1] = bgG;
    cleanBuf[i * 4 + 2] = bgB;
    cleanBuf[i * 4 + 3] = 255;
  }
  const paintRect = (l, t, r, b, cr, cg, cb) => {
    for (let y = t; y < b; y++) {
      for (let x = l; x < r; x++) {
        const idx = (y * w + x) * 4;
        origBuf[idx] = cr;
        origBuf[idx + 1] = cg;
        origBuf[idx + 2] = cb;
      }
    }
  };
  // 上行大标题 y=40..90 (50px)，紧邻下行副标题 y=102..130 (28px)，间距仅 12px
  paintRect(60, 40, 420, 90, 30, 104, 176);
  paintRect(100, 102, 380, 130, 35, 35, 35);
  // 模拟无字底图抹除区边缘有 14 灰阶轻度纹理偏差，以及微弱柔阴影扩散（diff=22）
  for (let y = 32; y < 138; y++) {
    for (let x = 50; x < 430; x++) {
      const idx = (y * w + x) * 4;
      cleanBuf[idx] = bgR - 14;
      cleanBuf[idx + 1] = bgG - 14;
      cleanBuf[idx + 2] = bgB - 14;
    }
  }
  const [origPng, cleanPng] = await Promise.all([
    sharp(origBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer(),
    sharp(cleanBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer()
  ]);

  const input = [
    { text: '危肌四伏 色斑反复', left: 56, top: 38, right: 424, bottom: 92, fontSize: 55, align: 'center' },
    { text: '你需要全方位解决美白难题', left: 96, top: 100, right: 384, bottom: 132, fontSize: 30, align: 'center' }
  ];
  const refined = await refineTextBoxesFromDiff(origPng, cleanPng, input, { width: w, height: h });

  assert.equal(refined[0].top, 40);
  assert.equal(refined[0].bottom, 90);
  assert.equal(refined[0].fontSize, 56, '大标题不能吃进下方 12px 外的副标题而翻倍');
  assert.equal(refined[1].top, 102);
  assert.equal(refined[1].bottom, 130);
  assert.equal(refined[1].fontSize, 31, '副标题不能吃进上方大标题而膨胀');
});

test('refineTextBoxesFromDiff 半段白字落在浅色高光底上（低对比度）时不丢失半边宽度且不误缩字号', async () => {
  const w = 320;
  const h = 120;
  const origBuf = Buffer.alloc(w * h * 4);
  const cleanBuf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      // 左半暗发丝 (#322820, diff~205), 右半浅肤色 (#DDD4D0, diff~34)；另一极端场景右半几乎纯白 (#EBE7E5, diff~20)
      const isDark = x < 160;
      const isVeryBright = x >= 210;
      const r = isDark ? 50 : (isVeryBright ? 235 : 210);
      const g = isDark ? 40 : (isVeryBright ? 232 : 200);
      const b = isDark ? 32 : (isVeryBright ? 230 : 196);
      origBuf[idx] = cleanBuf[idx] = r;
      origBuf[idx + 1] = cleanBuf[idx + 1] = g;
      origBuf[idx + 2] = cleanBuf[idx + 2] = b;
      origBuf[idx + 3] = cleanBuf[idx + 3] = 255;
    }
  }
  // 白色文字块 x=80..240, y=42..74 (160x32)
  for (let y = 42; y < 74; y++) {
    for (let x = 80; x < 240; x++) {
      const idx = (y * w + x) * 4;
      origBuf[idx] = 255;
      origBuf[idx + 1] = 255;
      origBuf[idx + 2] = 255;
    }
  }
  const [origPng, cleanPng] = await Promise.all([
    sharp(origBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer(),
    sharp(cleanBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer()
  ]);

  const input = [{ text: '干黄粗糙', left: 80, top: 42, right: 240, bottom: 74, fontSize: 34, align: 'center' }];
  const refined = await refineTextBoxesFromDiff(origPng, cleanPng, input, { width: w, height: h });

  assert.equal(refined[0].left, 80);
  assert.equal(refined[0].right, 240, '低对比度端即使被阈值漏检也要守住完整宽度 160px，不砍成半框');
  assert.equal(refined[0].fontSize, 36);
});

test('vertex detectTextItems 发送 image/jpeg，且前面 flash 超时时不让末尾生图模型的 451 盖掉超时原因', async () => {
  const origPng = await makeCanvasPng(512, 512, { r: 25, g: 50, b: 75, alpha: 1 });
  let seenMime = '';
  const fetchImpl = async (url, init) => {
    const reqBody = JSON.parse(init.body);
    const part = reqBody && reqBody.contents && reqBody.contents[0] && reqBody.contents[0].parts && reqBody.contents[0].parts[0];
    if (part && part.inlineData) seenMime = part.inlineData.mimeType;
    if (/gemini-nano-banana-3/.test(url)) {
      return {
        ok: false,
        status: 451,
        text: async () => JSON.stringify({ error: { message: 'content safety policy' } })
      };
    }
    const abortErr = new Error('The operation was aborted due to timeout');
    abortErr.name = 'AbortError';
    throw abortErr;
  };

  const provider = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-relay-test',
    model: 'gemini-nano-banana-3',
    protocol: 'native',
    requestTimeoutMs: 40
  });

  await assert.rejects(
    provider.submit({
      operation: 'extractText',
      image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
      layerDepth: 'bg_text'
    }),
    (err) => {
      assert.equal(err.code, 'VERTEX_TIMEOUT', '应保留前面 VLM flash 的真实超时错误，而不是被生图模型的 HTTP 451 误导覆盖');
      return true;
    }
  );
  assert.equal(seenMime, 'image/jpeg', '提字 OCR 应送紧凑 JPEG 以避免大图 PNG 上传超时');
});

test('parseExtractedText 对倾斜长标题扣除旋转投影高度 L*sin(angle)，防止字号按轴对齐外接框高翻倍', () => {
  const canvas = { width: 1920, height: 1080 };
  const tilted = parseExtractedText(JSON.stringify({
    items: [{
      text: '记录童年 · 发现美好',
      box_2d: [330, 150, 483, 541], // 宽 750px、高 165px、倾角 -7° 的外接框（真实字高仅约 70px）
      color: '#3B3632',
      font_weight: 'normal',
      align: 'left',
      angle: -7
    }]
  }), { left: 0, top: 0, right: 1920, bottom: 1080 }, canvas);

  assert.equal(tilted.length, 1);
  assert.ok(tilted[0].fontSize >= 65 && tilted[0].fontSize <= 90,
    '扣除旋转投影后真实字号应在 65~90px，而非轴对齐高 165px 对应的 ~152px，实际得到 ' + tilted[0].fontSize);
});

test('buildTextErasePrompt 严禁填入灰白空白块或透出全局大背景，且避开安全误判敏感词', () => {
  const erase = buildTextErasePrompt('');
  const fallback = buildTextEraseFallbackPrompt('');
  const extract = buildTextExtractPrompt('');
  for (const p of [erase, fallback]) {
    assert.ok(!/白色遮罩|严禁|清除|擦除|人物|人体|皮肤|黑色/.test(p), '擦除提示词不得含易引发误涂灰块、强否定或 451 敏感词: ' + p);
    assert.ok(/灰白空白块/.test(p), '擦除提示词须明确避免填入灰白空白块');
  }
  assert.ok(/方\/圆形角标与徽章内的横排主文字/.test(extract) && /仅跳过沿圆周弧形排列的环绕微字/.test(extract), 'OCR 提示词应提取角标徽章横排主文案且保护外环微字');
});

test('buildTextMask 对紧凑红圆角标锁死外圈底色安全边（矩形四角不刺穿圆周）并保护浅白圆章外环微字', async () => {
  const w = 240;
  const h = 240;
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      // 背景左白右银瓶
      const isBottle = x < 90;
      let r = isBottle ? 150 : 230;
      let g = isBottle ? 152 : 230;
      let b = isBottle ? 155 : 230;
      // 半径 36 的红色圆角标（圆心 90, 90）
      if (Math.hypot(x - 90, y - 90) <= 36) {
        r = 216;
        g = 32;
        b = 36;
      }
      // 中心 40x40 白字「赠」
      if (x >= 70 && x < 110 && y >= 70 && y < 110) {
        r = 252;
        g = 248;
        b = 246;
      }
      // 右下浅白圆形认证印章（圆心 180, 180，半径 42），外围灰环线 + 环绕微字 + 内部蓝色横字
      const distSeal = Math.hypot(x - 180, y - 180);
      if (distSeal <= 42) {
        r = 242;
        g = 245;
        b = 250;
        if (distSeal >= 35) {
          r = 90;
          g = 115;
          b = 175;
        }
        if (x >= 158 && x < 202 && y >= 168 && y < 192) {
          r = 28;
          g = 72;
          b = 158;
        }
      }
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = 255;
    }
  }
  const origPng = await sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const res = await buildTextMask([
    { text: '赠', left: 60, top: 60, right: 120, bottom: 120, fontSize: 44, color: '#FFFFFF', angle: 0 },
    { text: '美白祛斑\n*特证*', left: 152, top: 162, right: 208, bottom: 198, fontSize: 16, color: '#1C489E', angle: 0 }
  ], { width: w, height: h }, null, origPng);
  const mask = await sharp(res.maskPng).greyscale().raw().toBuffer();

  assert.equal(mask[90 * w + 90], 255, '红圆中心白字必须在遮罩内');
  assert.equal(mask[62 * w + 62], 0, '外扩矩形左上角在红圆之外（瓶盖区），必须锁死 0 不刺穿圆周');
  assert.equal(mask[62 * w + 118], 0, '外扩矩形右上角在红圆之外（白墙区），必须锁死 0');
  assert.equal(mask[180 * w + 180], 255, '浅白圆章中心蓝字必须在遮罩内');
  assert.equal(mask[142 * w + 180], 0, '浅白圆章顶部外环弧字区必须锁死 0');
});

test('refineTextBoxesFromDiff 单字圆徽章外框偏大时能收紧回真实笔画字高（不再撑大到整个圆章直径）', async () => {
  const w = 160;
  const h = 160;
  const origBuf = Buffer.alloc(w * h * 4);
  const cleanBuf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inCircle = Math.hypot(x - 80, y - 80) <= 38;
      const r = inCircle ? 215 : 225;
      const g = inCircle ? 32 : 225;
      const b = inCircle ? 36 : 225;
      origBuf[idx] = cleanBuf[idx] = r;
      origBuf[idx + 1] = cleanBuf[idx + 1] = g;
      origBuf[idx + 2] = cleanBuf[idx + 2] = b;
      origBuf[idx + 3] = cleanBuf[idx + 3] = 255;
      // 在圆圈中心画真实 40x42 的单字「赠」（与 VLM 误框出的 74x74 圆圈对比）
      if (x >= 60 && x < 100 && y >= 59 && y < 101) {
        origBuf[idx] = 252;
        origBuf[idx + 1] = 240;
        origBuf[idx + 2] = 236;
      }
    }
  }
  const [origPng, cleanPng] = await Promise.all([
    sharp(origBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer(),
    sharp(cleanBuf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer()
  ]);

  const input = [{ text: '赠', left: 43, top: 43, right: 117, bottom: 117, fontSize: 68, align: 'center' }];
  const refined = await refineTextBoxesFromDiff(origPng, cleanPng, input, { width: w, height: h });

  assert.equal(refined[0].top, 59);
  assert.equal(refined[0].bottom, 101);
  assert.ok(refined[0].fontSize <= 50, '单字应贴合真实笔画字高，不能撑大到整个圆章高度，实际 ' + refined[0].fontSize);
});

test('extractText NB3 双 451 时自动借用 gemini-3.1-flash-image（香蕉 2）且不传 thinkingConfig', async () => {
  const origPng = await makeCanvasPng(512, 512, { r: 190, g: 30, b: 30, alpha: 1 });
  const erasedPng = await makeCanvasPng(512, 512, { r: 192, g: 32, b: 32, alpha: 1 });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (/gemini-3\.5-flash:generateContent/.test(url)) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  items: [{ text: '官方正品', box_2d: [700, 100, 820, 420], color: '#FFFFFF', font_weight: 'bold', align: 'center' }]
                })
              }]
            }
          }]
        })
      };
    }
    if (/gemini-nano-banana-3:generateContent/.test(url)) {
      return { ok: false, status: 451, text: async () => JSON.stringify({ error: { message: 'content safety policy' } }) };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: erasedPng.toString('base64') } }] } }]
      })
    };
  };

  const provider = createVertexProvider({
    fetchImpl,
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-relay-test',
    model: 'gemini-nano-banana-3',
    protocol: 'native'
  });

  const out = await provider.submit({
    operation: 'extractText',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
    quality: 'medium',
    layerDepth: 'bg_text'
  });

  const flash2Calls = calls.filter((c) => /gemini-3\.1-flash-image/.test(c.url));
  assert.equal(flash2Calls.length, 1, 'NB3 连续两次 451 后应自动借道香蕉 2 完成补全');
  assert.equal(flash2Calls[0].body.generationConfig.thinkingConfig, undefined, '香蕉 2 不能携带 thinkingConfig');
  assert.equal(out.cost.model, 'gemini-3.1-flash-image');
  assert.ok(/香蕉 2/.test(out.notice), '应通过 notice 告知已自动借用香蕉 2');
});

test('fillCompactBadgesLocally 对「新年新升级」红底金框、「赠」红圆角标与「特证」浅白圆章本地调和无痕填平，零透背零伤金框/瓶盖', async () => {
  const w = 512;
  const h = 512;
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      // 竖条纹背景墙（x % 16 < 8 ? 236 : 216），右侧含银色瓶身
      const wall = (x % 16 < 8) ? 236 : 216;
      const isBottle = x >= 280 && x < 340 && y >= 140;
      let r = isBottle ? 140 : wall;
      let g = isBottle ? 142 : wall;
      let b = isBottle ? 145 : wall;

      // 1) 左上「新年新升级」：外围 4px 金框 + 76x76 饱满红底 + 白字与深红投影
      if (x >= 36 && x < 120 && y >= 36 && y < 120) {
        const isBorder = x < 40 || x >= 116 || y < 40 || y >= 116;
        r = isBorder ? 220 : 212;
        g = isBorder ? 186 : 34;
        b = isBorder ? 92 : 34;
        if (x >= 50 && x < 106 && y >= 50 && y < 106) {
          r = 255; g = 252; b = 250; // 白字
        } else if (x >= 52 && x < 108 && y >= 52 && y < 108 && !isBorder) {
          r = 148; g = 18; b = 18; // 投影
        }
      }

      // 2) 瓶顶红圆角标「赠」（圆心 330, 145，半径 36）：中心白字
      if (Math.hypot(x - 330, y - 145) <= 36) {
        r = 216; g = 32; b = 36;
        if (x >= 310 && x < 350 && y >= 125 && y < 165) {
          r = 254; g = 248; b = 246;
        }
      }

      // 3) 左侧浅白圆形认证印章（圆心 90, 260，半径 42）：外环蓝弧字 + 中央横排蓝字
      const distSeal = Math.hypot(x - 90, y - 260);
      if (distSeal <= 42) {
        r = 242; g = 246; b = 252;
        if (distSeal >= 35) { r = 85; g = 112; b = 172; }
        if (x >= 68 && x < 112 && y >= 246 && y < 274) {
          r = 28; g = 72; b = 160;
        }
      }

      // 4) 顶部大标题（宽 300px）：不应由紧凑角标本地处理，仍应走 NB3 遮罩
      if (x >= 160 && x < 460 && y >= 380 && y < 440) {
        r = 24; g = 24; b = 24;
      }

      buf[idx] = r; buf[idx + 1] = g; buf[idx + 2] = b; buf[idx + 3] = 255;
    }
  }
  const origPng = await sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const items = [
    { text: '新年\n新升级', left: 46, top: 46, right: 110, bottom: 110, fontSize: 22, color: '#FFFFFF', angle: 0 },
    { text: '赠', left: 306, top: 121, right: 354, bottom: 169, fontSize: 44, color: '#FFFFFF', angle: 0 },
    { text: '美白祛斑\n*特证*', left: 64, top: 242, right: 116, bottom: 278, fontSize: 15, color: '#1C48A0', angle: 0 },
    { text: '主标题大字', left: 160, top: 380, right: 460, bottom: 440, fontSize: 54, color: '#181818', angle: 0 }
  ];

  const filled = await fillCompactBadgesLocally(origPng, items, { width: w, height: h }, null);
  assert.equal(filled.handledIndices.has(0), true, '新年新升级应由本地平滑补全接管');
  assert.equal(filled.handledIndices.has(1), true, '红圆角标赠应由本地平滑补全接管');
  assert.equal(filled.handledIndices.has(2), true, '浅白圆章特证应由本地平滑补全接管');
  assert.equal(filled.handledIndices.has(3), false, '大标题不能走紧凑徽章逻辑，仍应由 NB3 处理');

  const outRaw = await sharp(filled.pngBytes).ensureAlpha().raw().toBuffer();
  const px = (x, y) => {
    const i = (y * w + x) * 4;
    return [outRaw[i], outRaw[i + 1], outRaw[i + 2]];
  };

  // 验证「新年新升级」红底中心纯净饱和红且金框外缘零损伤
  const stampCenter = px(78, 78);
  assert.ok(stampCenter[0] > 190 && stampCenter[1] < 55 && stampCenter[2] < 55, '红印章中心必须填平为纯红，实际 ' + stampCenter.join(','));
  assert.deepEqual(px(38, 78), [220, 186, 92], '金框必须逐像素原封不动');

  // 验证「赠」红圆中心为纯红且外圈与瓶顶交界零透出
  const giftCenter = px(330, 145);
  assert.ok(giftCenter[0] > 195 && giftCenter[1] < 50 && giftCenter[2] < 55, '红圆角标中心必须填平为纯红，实际 ' + giftCenter.join(','));

  // 验证「特证」浅白圆章中心为纯净冰白且外环蓝弧字零损伤
  const sealCenter = px(90, 260);
  assert.ok(sealCenter[0] > 225 && sealCenter[1] > 230 && sealCenter[2] > 235, '浅白圆章中心必须填平为浅白底，实际 ' + sealCenter.join(','));
  assert.deepEqual(px(90, 222), [85, 112, 172], '浅白圆章外环弧字必须完好无损');

  // 接入 vertex submitExtractText 时：传给 NB3 的遮罩中已由本地接管的三枚徽章位置应全为 0
  let sentMaskPng = null;
  const provider = createVertexProvider({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (/gemini-3\.5-flash:generateContent/.test(url)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    items: [
                      { text: '赠', box_2d: [236, 598, 330, 691], color: '#FFFFFF', font_weight: 'bold', align: 'center' },
                      { text: '主标题大字', box_2d: [742, 312, 859, 898], color: '#181818', font_weight: 'bold', align: 'center' }
                    ]
                  })
                }]
              }
            }]
          })
        };
      }
      const parts = body.contents && body.contents[0] && body.contents[0].parts;
      if (parts && parts[1] && parts[1].inlineData) {
        sentMaskPng = Buffer.from(parts[1].inlineData.data, 'base64');
      }
      const cleanPatch = await makeCanvasPng(w, h, { r: 225, g: 225, b: 225, alpha: 1 });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: cleanPatch.toString('base64') } }] } }]
        })
      };
    },
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-relay-test',
    model: 'gemini-nano-banana-3',
    protocol: 'native'
  });

  const out = await provider.submit({
    operation: 'extractText',
    image: { kind: 'encoded', dataUrl: 'data:image/png;base64,' + origPng.toString('base64') },
    layerDepth: 'bg_text'
  });
  assert.ok(sentMaskPng, '应仅对大标题调用 NB3');
  const sentMaskRaw = await sharp(sentMaskPng).greyscale().raw().toBuffer();
  assert.equal(sentMaskRaw[145 * w + 330], 0, '本地已填平的红圆角标「赠」绝不进入 NB3 遮罩，彻底消除瓶盖透背');
  assert.equal(sentMaskRaw[410 * w + 300], 255, '大标题照常进入 NB3 遮罩');
  assert.equal(out.textLayers.length, 2, '仍保留全部 2 组可编辑文字图层元数据');
});

test('fillCompactBadgesLocally 当紧凑字框完全落在 74px 红圆或 96px 白圆章内部时，±14px 外环探测仍能识出角标并本地填平', async () => {
  const w = 260;
  const h = 140;
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const wall = (x % 12 < 6) ? 236 : 210;
      const isBottle = x >= 40 && x < 72 && y >= 50;
      let r = isBottle ? 140 : wall;
      let g = isBottle ? 142 : wall;
      let b = isBottle ? 145 : wall;

      // 左侧 74px 直径红圆（圆心 70, 70，半径 37），中心只有 34x34 小白字「赠」（字框 padded 后仅 ~44x42，全落在红圆里）
      if (Math.hypot(x - 70, y - 70) <= 37) {
        r = 216; g = 32; b = 36;
        if (x >= 53 && x < 87 && y >= 53 && y < 87) {
          r = 252; g = 248; b = 246;
        }
      }

      // 右侧 96px 直径浅白圆章（圆心 190, 70，半径 48），仅最外环 41..48px 有蓝环字，中间 52x34 小蓝字框 padded 后全在白圈里
      const dSeal = Math.hypot(x - 190, y - 70);
      if (dSeal <= 48) {
        r = 242; g = 245; b = 250;
        if (dSeal >= 41) { r = 82; g = 108; b = 170; }
        if (x >= 168 && x < 212 && y >= 57 && y < 83) {
          r = 28; g = 72; b = 160;
        }
      }
      buf[idx] = r; buf[idx + 1] = g; buf[idx + 2] = b; buf[idx + 3] = 255;
    }
  }
  const origPng = await sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const filled = await fillCompactBadgesLocally(origPng, [
    { text: '赠', left: 52, top: 52, right: 88, bottom: 88, fontSize: 34, color: '#FFFFFF', angle: 0 },
    { text: '美白祛斑\n*特证*', left: 166, top: 55, right: 214, bottom: 85, fontSize: 13, color: '#1C48A0', angle: 0 }
  ], { width: w, height: h }, null);

  assert.equal(filled.handledIndices.has(0), true, '±14px 外环应捕获红圆外侧瓶盖/白墙并由本地填平');
  assert.equal(filled.handledIndices.has(1), true, '±14px 外环应捕获白圆外侧环字边线并由本地填平');
  const outRaw = await sharp(filled.pngBytes).ensureAlpha().raw().toBuffer();
  const px = (x, y) => { const i = (y * w + x) * 4; return [outRaw[i], outRaw[i + 1], outRaw[i + 2]]; };
  const gCenter = px(70, 70);
  assert.ok(gCenter[0] > 195 && gCenter[1] < 50 && gCenter[2] < 55, '红圆内「赠」必须补成纯红 ' + gCenter.join(','));
  const sCenter = px(190, 70);
  assert.ok(sCenter[0] > 228 && sCenter[1] > 232 && sCenter[2] > 238, '白圆章中心必须补成冰白底 ' + sCenter.join(','));
  assert.deepEqual(px(190, 26), [82, 108, 170], '外环弧字零损伤');
});
