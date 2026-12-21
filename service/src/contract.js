'use strict';

// 文生图（generate）2026-12-11 下线：插件的定位是「在 Photoshop 里改现有画面」，
// 凭空生成一张图不属于这个场景，入口点击率也撑不起一条独立渠道路由。
// 面板只留 编辑 / 溶图 / 扩图 / 放大。旧面板若还发 generate，会在 OPERATIONS
// 这里被明确拒绝——不静默改操作，也不先计费再报错。
// Wave 2（2026-12-11）加两个「整张画面」操作：
//   cutout    把主体抠出来，背景变透明（PNG + alpha），贴回后原图层保留、结果单独成层
//   decompose 把画面拆成 3~6 层，每层一张带透明底的图，一次计 N 张
const OPERATIONS = new Set(['editMasked', 'editWhole', 'expand', 'upscale', 'cutout', 'decompose', 'extractText']);
const EXTRACT_LAYER_DEPTHS = new Set(['bg_text', 'bg_subject_text']);
const DEFAULT_FILL_PROMPT = '自然补全选中区域，延续周围的背景、光线与纹理。';
// 默认扩图提示词：明确「保持原图场景与材质类型」。
// 之前只写「延续背景、光线与材质」，模型容易把桌面、墙面这类平整表面
// 画成粗糙岩石/砂地——它只看到边缘一块模糊像素，需要这句来锚定语义。
const DEFAULT_EXPAND_PROMPT = '自然延伸原图画面，保持原图的场景类型与材质不变；画面中原有的人、手、物体必须保持原有形状和位置，不要重绘、变形、延展或复制到延伸区。';

// 放大不是「插值」：模型会在更高分辨率上把画面重画一遍。提示词必须写「保住什么」，
// 不要写「放大多倍」——模型对倍数没有精确控制（实测请求 4K、4:3 输入回来 3.32×），
// 写了倍数只会让它我行我素。这段文本只放在这里一处，provider 引用它，不复制。
const DEFAULT_UPSCALE_PROMPT = '在更高分辨率上重建这张图：保持构图、人物/物体的形状与位置、'
  + '光线方向与色调不变；只把纹理、边缘和材质细节补得更精细。不要新增或删除任何物体。';

// 放大的两条路（v1.24.3）。此前 provider 里一句 `if (caps.upscale) return 直通` 把重绘路径
// 锁死了：配了 Nano Banana 3 就再也用不了「重绘救糊图」。现在两条都由用户选：
//   direct  task=UPSCALE，只发原图。构图/文字/LOGO 不变，但救不了几乎没细节的图。
//   redraw  补画布 + 提示词重建。能补出细节，代价是小字与 LOGO 可能被重画。
// 两者都不吃选区，都开新文档。
const UPSCALE_MODES = new Set(['direct', 'redraw']);
// 重绘强度：**不是倍率旋钮**，而是「提示词主体 + thinkingLevel」的联合档位。
// 模型对倍数没有精确控制（实测请求 4K 回来 3.32×），所以这里一个倍数都不写。
const UPSCALE_STRENGTHS = new Set(['light', 'standard', 'strong']);
const UPSCALE_STRENGTH_PROMPTS = {
  // 轻：只碰高频，给「本来就不想让它重画」的物料用。
  light: '在更高分辨率上重建这张图：只把纹理、边缘与材质的细节补得更精细，'
    + '构图、形状位置、光线与色调一律不变；不要改动文字、数字与 LOGO。',
  // 标准：默认档，与 v1.23 以来一直在用的那句话完全相同——换档不换默认行为。
  standard: DEFAULT_UPSCALE_PROMPT,
  // 强：允许清理与合理补全，代价是小字可能被重画成相近的内容。
  strong: '在更高分辨率上重建这张图：清掉模糊、噪点与压缩痕迹，让边缘、纹理和小字都变清楚，'
    + '已经丢掉的细节可以合理补全；主体、构图与位置保持不变，不要新增或删除物体。'
};

// 溶图（blend）曾经是这里的第 5 个操作，2026-11-19 已整体回退：
// 它和「选区编辑」走完全相同的链路，区别只剩提示词，而提示词属于前端
// （hosts/shared/blend-presets.js 的模板表），不需要服务端认识这个概念。
// 旧面板若还发 kind:'blend'，会在 OPERATIONS 这里被明确拒绝——不静默改操作。

const { RETOUCH_STRENGTHS } = require('./retouch-prompt');
const { PORTRAIT_STRENGTHS } = require('./portrait-prompt');
const {
  PRESET_TOOLS,
  REMOVE_SCOPES,
  SCENE_BLENDS,
  GRADE_STYLES,
  RELIGHT_DIRS,
  RELIGHT_STRENGTHS,
  RESTORE_TASKS,
  TEXT_STYLES,
  TRANSLATE_LANGS,
  TRANSLATE_LAYOUTS,
  VARIATION_STRENGTHS,
  VARIATION_KEEP_ITEMS,
  VARIATION_KEEPS,
  VARIATION_TEXT_MODES
} = require('./tool-prompts');
const REFERENCE_ROLES = new Set(['style', 'scene', 'lighting', 'object', 'color', 'text', 'general']);

// 质量档：面板上的「快速 / 标准 / 精细」三个词，映射到 Gemini 的 thinkingLevel。
// 这张表是**唯一真值**，provider 只认这里产出的三个小写词，不自己再判一遍。
// 2026-12-11 真机实测：三档都返回 200，耗时 8.7s / 9.9s / 14.4s，思考 token 316 / 748 / 2065。
// 取值写错（如 low / high 大小写混写）要在这里拦住——模型那边只会回一句
// 「Thinking level X is not supported」，用户看不懂。
const QUALITY_LEVELS = new Set(['minimal', 'medium', 'high']);

// 抠图的默认描述。必须写「主体保留、背景全透明」这个**目标状态**：
// 只写「抠图」模型会给你一张带白底的图（它不认为「抠」是个输出格式）。
// 边缘那句是实测补的——毛发和半透明材质是抠图最容易糊掉的地方。
const DEFAULT_CUTOUT_PROMPT = '把画面主体完整保留下来，背景变成完全透明；'
  + '主体边缘保持自然，发丝、绒毛、半透明材质都不要出现白边或锯齿。';

// 拆层的层数范围。2 层等于「主体 + 背景」，和抠图重复；7 层以上模型只会把同一块
// 画面拆成几张相似的图，用户付了 7 张的钱却拿到 7 张差不多的东西。
const LAYER_MIN = 2;
const LAYER_MAX = 6;
const DEFAULT_LAYERS = 4;
// 2 层是最常见的「背景 + 前景主体」二分法，单独命名避免落成「背景 + 中景」漏掉主体。
const TWO_LAYER_NAMES = [
  '背景（不含前景主体的完整环境、墙面、桌面与背景）',
  '前景主体（画面最主要的人或物）'
];
// 按「由远到近」排：背景 → 中景 → 前景主体 → 细节 → 文字 → 光效。
// 3 层及以上取前 N 条，所以 3 层永远是「背景 / 中景 / 主体」这套最稳的切法。
const LAYER_NAMES = [
  '背景（天空、墙面、地面等大面积的底）',
  '中景（环境与次要物体）',
  '前景主体（画面最主要的人或物）',
  '主体的细节（阴影、反光、高光、材质）',
  '文字与标识',
  '光效与粒子（灯晕、雾、尘埃）'
];

function decomposePrompt(index, total, userText) {
  const names = total === 2 ? TWO_LAYER_NAMES : LAYER_NAMES;
  const name = names[index] || ('第 ' + (index + 1) + ' 层');
  const context = String(userText || '').trim();
  return '这是把同一张画面拆成 ' + total + ' 个可单独调整的图层（由远到近）中的第 '
    + (index + 1) + ' 层。'
    + (context ? '画面内容：' + context + '。' : '')
    + '只输出这一层：' + name + '。'
    + '其余区域必须完全透明，画布尺寸与构图位置和原图一致；'
    + '不要移动、缩放、复制或重画其它层的内容。';
}

function problem(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// 扩图时 Photoshop 会带上「原照片在画布里的实际范围」（layer.bounds）。
// 这是唯一可信的几何来源：服务端自己分析 PNG 的 alpha 反推，遇到照片边缘的
// 半透明描边/投影就会算大，条带被挤成几像素，合成出一张几乎全透明的图，
// 用户看到的是「扩图区合并后不见了」。这里只放行 4 个有限数值，形状不对就当作
// 没传，让服务端退回反推——畸形范围比没有范围更危险。
function canvasBoundsOf(value) {
  if (!value || typeof value !== 'object') return undefined;
  const rect = {};
  for (const side of ['left', 'top', 'right', 'bottom']) {
    const size = Number(value[side]);
    if (!Number.isFinite(size)) return undefined;
    rect[side] = size;
  }
  return rect;
}

function validateJob(input) {
  if (!input || !OPERATIONS.has(input.operation)) {
    throw problem('INVALID_OPERATION', '不支持的图像操作。');
  }
  const operation = input.operation;
  if (!input.image) {
    throw problem('IMAGE_REQUIRED', '需要当前图像。');
  }
  if (operation === 'editMasked' && !input.mask) {
    throw problem('MASK_REQUIRED', '需要选区遮罩。');
  }

  // 放大只认「整画布 + 档位」两件事。选区、倍率、修改幅度在这里一律拒绝，
  // 而不是静默忽略——收了却不生效，用户会以为那些参数起了作用。
  // 档位只属于放大。别的操作传了必须明确拒绝——收了却不生效，用户会以为
  // 「我选了 4K」这件事已经生效，实际拿到的还是 1K。
  if (input.tier !== undefined && operation !== 'upscale') {
    throw problem('UNSUPPORTED_OPTION', '只有放大有输出档位。');
  }
  let tier;
  let upscaleMode;
  let upscaleStrength;
  if (operation === 'upscale') {
    if (input.mask || input.scales || input.strength !== undefined) {
      throw problem('UNSUPPORTED_OPTION', '放大不需要选区、倍率和修改幅度。');
    }
    tier = input.tier === undefined ? '4K' : input.tier;
    if (tier !== '2K' && tier !== '4K') throw problem('INVALID_TIER', '输出档位只能是 2K 或 4K。');
    // 放大方式与强度：只在显式给出时记录。**不在这里给默认值**——默认由 provider 按
    // `caps.upscale` 决定，否则旧面板（不传这两个字段）会被契约按 NB3 的习惯误判。
    if (input.upscaleMode !== undefined) {
      if (!UPSCALE_MODES.has(input.upscaleMode)) {
        throw problem('INVALID_UPSCALE_MODE', '放大方式只能是 direct（超分）或 redraw（重绘）。');
      }
      upscaleMode = input.upscaleMode;
    }
    if (input.upscaleStrength !== undefined) {
      // 强度是重绘独有的：超分连文本都不发，三档对它全是假旋钮。
      // 收下再丢掉，用户会以为「我选了强档」已经生效——这个项目最忌讳这个。
      if (upscaleMode !== 'redraw') {
        throw problem('UNSUPPORTED_OPTION', '增强强度只属于重绘放大；超分不吃提示词。');
      }
      if (!UPSCALE_STRENGTHS.has(input.upscaleStrength)) {
        throw problem('INVALID_UPSCALE_STRENGTH', '增强强度只能是 light / standard / strong。');
      }
      upscaleStrength = input.upscaleStrength;
    }
  } else if (input.upscaleMode !== undefined || input.upscaleStrength !== undefined) {
    throw problem('UNSUPPORTED_OPTION', '只有放大有放大方式与增强强度。');
  }

  let retouchStrength;
  if (input.retouchStrength !== undefined) {
    if (operation !== 'editMasked' && operation !== 'editWhole') {
      throw problem('UNSUPPORTED_OPTION', '只有编辑与产品精修支持精修强度。');
    }
    retouchStrength = String(input.retouchStrength).trim().toLowerCase();
    if (!RETOUCH_STRENGTHS.has(retouchStrength)) {
      throw problem('INVALID_RETOUCH_STRENGTH', '精修强度只能是 clean / texture / studio。');
    }
  }

  let portraitStrength;
  if (input.portraitStrength !== undefined) {
    if (operation !== 'editMasked' && operation !== 'editWhole') {
      throw problem('UNSUPPORTED_OPTION', '只有编辑与人像精修支持精修强度。');
    }
    if (retouchStrength !== undefined) {
      throw problem('UNSUPPORTED_OPTION', '产品精修强度与人像精修强度不能同时指定。');
    }
    portraitStrength = String(input.portraitStrength).trim().toLowerCase();
    if (!PORTRAIT_STRENGTHS.has(portraitStrength)) {
      throw problem('INVALID_PORTRAIT_STRENGTH', '人像精修强度只能是 natural / texture / studio。');
    }
  }

  let presetTool;
  let toolExtras = {};
  if (input.presetTool !== undefined) {
    if (operation !== 'editMasked' && operation !== 'editWhole') {
      throw problem('UNSUPPORTED_OPTION', '只有编辑类操作支持专属工具参数。');
    }
    presetTool = String(input.presetTool).trim().toLowerCase();
    if (!PRESET_TOOLS.has(presetTool)) {
      throw problem('INVALID_PRESET_TOOL', '不支持的编辑工具类型。');
    }
    if (presetTool === 'remove' && input.removeScope !== undefined) {
      const v = String(input.removeScope).trim().toLowerCase();
      if (!REMOVE_SCOPES.has(v)) throw problem('INVALID_TOOL_OPTION', '消除范围无效。');
      toolExtras.removeScope = v;
    }
    if (presetTool === 'scene' && input.sceneBlend !== undefined) {
      const v = String(input.sceneBlend).trim().toLowerCase();
      if (!SCENE_BLENDS.has(v)) throw problem('INVALID_TOOL_OPTION', '光影融合档位无效。');
      toolExtras.sceneBlend = v;
    }
    if (presetTool === 'grade' && input.gradeStyle !== undefined) {
      const v = String(input.gradeStyle).trim().toLowerCase();
      if (!GRADE_STYLES.has(v)) throw problem('INVALID_TOOL_OPTION', '色彩风格无效。');
      toolExtras.gradeStyle = v;
    }
    if (presetTool === 'relight') {
      if (input.relightDir !== undefined) {
        const v = String(input.relightDir).trim().toLowerCase();
        if (!RELIGHT_DIRS.has(v)) throw problem('INVALID_TOOL_OPTION', '光位预设无效。');
        toolExtras.relightDir = v;
      }
      if (input.relightStrength !== undefined) {
        const v = String(input.relightStrength).trim().toLowerCase();
        if (!RELIGHT_STRENGTHS.has(v)) throw problem('INVALID_TOOL_OPTION', '重打光强度无效。');
        toolExtras.relightStrength = v;
      }
    }
    if (presetTool === 'restore' && input.restoreTask !== undefined) {
      const v = String(input.restoreTask).trim().toLowerCase();
      if (!RESTORE_TASKS.has(v)) throw problem('INVALID_TOOL_OPTION', '修复重点无效。');
      toolExtras.restoreTask = v;
    }
    if (presetTool === 'text' && input.textStyle !== undefined) {
      const v = String(input.textStyle).trim().toLowerCase();
      if (!TEXT_STYLES.has(v)) throw problem('INVALID_TOOL_OPTION', '字体样式无效。');
      toolExtras.textStyle = v;
    }
    if (presetTool === 'translate') {
      if (input.translateLang !== undefined) {
        const v = String(input.translateLang).trim().toLowerCase();
        if (!TRANSLATE_LANGS.has(v)) throw problem('INVALID_TOOL_OPTION', '目标语言无效。');
        toolExtras.translateLang = v;
      }
      if (input.translateLayout !== undefined) {
        const v = String(input.translateLayout).trim().toLowerCase();
        if (!TRANSLATE_LAYOUTS.has(v)) throw problem('INVALID_TOOL_OPTION', '排版适配档位无效。');
        toolExtras.translateLayout = v;
      }
    }
    if (presetTool === 'variation') {
      if (input.variationStrength !== undefined) {
        const v = String(input.variationStrength).trim().toLowerCase();
        if (!VARIATION_STRENGTHS.has(v)) throw problem('INVALID_TOOL_OPTION', '变动幅度无效。');
        toolExtras.variationStrength = v;
      }
      if (input.variationKeep !== undefined) {
        if (Array.isArray(input.variationKeep)) {
          const picked = new Set();
          for (const item of input.variationKeep) {
            const k = String(item || '').trim().toLowerCase();
            if (!VARIATION_KEEP_ITEMS.includes(k)) throw problem('INVALID_TOOL_OPTION', '固定维度无效。');
            picked.add(k);
          }
          toolExtras.variationKeep = VARIATION_KEEP_ITEMS.filter((k) => picked.has(k));
        } else {
          const raw = String(input.variationKeep).trim().toLowerCase();
          if (raw.indexOf(',') >= 0) {
            const picked = new Set();
            for (const part of raw.split(',')) {
              const k = part.trim();
              if (!k) continue;
              if (!VARIATION_KEEP_ITEMS.includes(k)) throw problem('INVALID_TOOL_OPTION', '固定维度无效。');
              picked.add(k);
            }
            toolExtras.variationKeep = VARIATION_KEEP_ITEMS.filter((k) => picked.has(k));
          } else {
            if (!VARIATION_KEEPS.has(raw)) throw problem('INVALID_TOOL_OPTION', '固定维度无效。');
            toolExtras.variationKeep = raw;
          }
        }
      }
      if (input.variationText !== undefined) {
        const v = String(input.variationText).trim().toLowerCase();
        if (!VARIATION_TEXT_MODES.has(v)) throw problem('INVALID_TOOL_OPTION', '海报文字选项无效。');
        toolExtras.variationText = v;
      }
    }
  }

  let protectMask;
  if (input.protectMask !== undefined) {
    if (operation !== 'editWhole') {
      throw problem('UNSUPPORTED_OPTION', '只有整张精修支持保护选区。');
    }
    protectMask = input.protectMask;
  }

  // 质量档用于支持思考等级的操作：编辑 / 溶图 / 抠图 / 拆层 / 提字分层。
  // 放大走 UPSCALE（不吃思考等级）、扩图走 FLUX（无此概念），继续明确拒绝。
  let quality;
  if (input.quality !== undefined) {
    if (operation !== 'editMasked' && operation !== 'editWhole' && operation !== 'cutout' && operation !== 'decompose' && operation !== 'extractText') {
      throw problem('UNSUPPORTED_OPTION', '只有编辑、溶图、抠图、拆层与提字分层有质量档。');
    }
    quality = String(input.quality).trim().toLowerCase();
    if (!QUALITY_LEVELS.has(quality)) {
      throw problem('INVALID_QUALITY', '质量档只能是 minimal / medium / high。');
    }
  }

  let layerDepth;
  if (input.layerDepth !== undefined) {
    if (operation !== 'extractText') {
      throw problem('UNSUPPORTED_OPTION', '只有提字分层有分层方式。');
    }
    layerDepth = String(input.layerDepth).trim().toLowerCase();
    if (!EXTRACT_LAYER_DEPTHS.has(layerDepth)) {
      throw problem('INVALID_LAYER_DEPTH', '分层方式只能是 bg_text 或 bg_subject_text。');
    }
  }

  // 抠图 / 拆层是「整张画面」的操作：选区、倍率、修改幅度在这里都没有意义。
  // 与其收下再忽略，不如明确拒绝——这是这个项目一贯的口径。
  if ((operation === 'cutout' || operation === 'decompose')
    && (input.mask || input.scales || input.strength !== undefined)) {
    throw problem('UNSUPPORTED_OPTION', '这个操作不需要选区、倍率和修改幅度。');
  }

  let referenceImage;
  let referenceRole;
  if (input.referenceImage !== undefined) {
    if (operation !== 'editMasked' && operation !== 'editWhole') {
      throw problem('UNSUPPORTED_OPTION', '只有编辑类操作支持参考图。');
    }
    if (!input.referenceImage || typeof input.referenceImage !== 'object' || (input.referenceImage.kind !== 'encoded' && input.referenceImage.kind !== 'rgba')) {
      throw problem('INVALID_REFERENCE_IMAGE', '参考图数据格式无效。');
    }
    referenceImage = input.referenceImage;
    if (input.referenceRole !== undefined) {
      const r = String(input.referenceRole).trim().toLowerCase();
      if (!REFERENCE_ROLES.has(r)) throw problem('INVALID_REFERENCE_ROLE', '参考图用途无效。');
      referenceRole = r;
    } else {
      referenceRole = 'general';
    }
  } else if (input.referenceRole !== undefined) {
    throw problem('UNSUPPORTED_OPTION', '未提供参考图时不能指定参考图用途。');
  }

  let layers;
  if (input.layers !== undefined) {
    if (operation !== 'decompose') throw problem('UNSUPPORTED_OPTION', '只有拆层有层数。');
    const value = Number(input.layers);
    if (!Number.isInteger(value) || value < LAYER_MIN || value > LAYER_MAX) {
      throw problem('INVALID_LAYERS', '层数只能是 ' + LAYER_MIN + ' 到 ' + LAYER_MAX + ' 之间的整数。');
    }
    layers = value;
  }

  // 候选数量随文生图一起下线：现在每个操作都只出 1 张（Gemini 的 generateContent
  // 一次也只回一个候选），n 恒为 1。旧面板还会带 n=2~4，这里收下但不生效——
  // 不报错，因为报了也给不出第二种选择；面板侧已把这一项删掉。
  // 拆层的 N 张是 N 个**层**，不是 N 个候选，所以走 layers，不走 n。
  const n = 1;

  let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const hasRefImg = Boolean(input.referenceImage);
  const presetRequired = presetTool === 'text'
    || (presetTool === 'scene' && !hasRefImg)
    || (presetTool === 'grade' && toolExtras.gradeStyle === 'custom' && !hasRefImg)
    || (presetTool === 'relight' && toolExtras.relightDir === 'custom' && !hasRefImg)
    || (presetTool === 'translate' && toolExtras.translateLang === 'custom');
  if (!prompt && ((operation === 'editWhole' && !retouchStrength && !portraitStrength && !presetTool) || presetRequired)) {
    throw problem('PROMPT_REQUIRED', '请先输入画面描述。');
  }
  // 仅普通选区编辑留空时兜底「自然补全周围背景」；
  // 溶图（softMask）、产品精修、人像精修与 presetTool 各有专属服务端提示词模板，留空必须保持空串。
  if (!prompt && operation === 'editMasked' && !input.softMask && !retouchStrength && !portraitStrength && !presetTool) {
    prompt = DEFAULT_FILL_PROMPT;
  }
  if (!prompt && operation === 'expand') prompt = DEFAULT_EXPAND_PROMPT;
  // 放大这里**故意不兜底**（v1.24.3）：提示词主体由 `upscaleStrength` 选模板，
  // 用户写的描述只是追加句。若在这里先填一句默认，provider 就分不清
  // 「用户没写」和「用户写的正好等于默认句」，会拼成两遍。
  if (!prompt && operation === 'cutout') prompt = DEFAULT_CUTOUT_PROMPT;

  if (input.strength !== undefined && operation !== 'editWhole') {
    throw problem('UNSUPPORTED_OPTION', '此操作不支持修改幅度。');
  }
  if (input.strength !== undefined && (!Number.isFinite(input.strength) || input.strength < 0 || input.strength > 1)) {
    throw problem('INVALID_STRENGTH', '修改幅度必须在 0 到 1 之间。');
  }

  let scales;
  if (operation === 'expand') {
    if (input.mask && input.scales) {
      throw problem('UNSUPPORTED_OPTION', '选区扩图与方向比例不能同时使用。');
    }
    if (!input.mask) {
      scales = {};
      for (const side of ['top', 'right', 'bottom', 'left']) {
        const value = input.scales && input.scales[side];
        if (!Number.isFinite(value) || value < 1 || value > 2) {
          throw problem('INVALID_SCALE', '扩图比例必须在 1.0 到 2.0 之间。');
        }
        scales[side] = value;
      }
      if (Object.values(scales).every((value) => value === 1)) {
        throw problem('NO_EXPANSION', '至少一个方向需要扩展。');
      }
    }
  }

  if (input.seed !== undefined && (!Number.isInteger(input.seed) || input.seed < 0 || input.seed > 2147483647)) {
    throw problem('INVALID_SEED', '随机种子无效。');
  }

  // 只解析一次：原来在展开对象里连调了两次 canvasBoundsOf，同一份工作做了两遍。
  const bounds = operation === 'expand' ? canvasBoundsOf(input.canvasBounds) : undefined;

  return {
    operation,
    prompt,
    n,
    ...(operation === 'editMasked' ? { image: input.image, mask: input.mask, ...(input.softMask ? { softMask: true } : {}), ...(retouchStrength ? { retouchStrength } : {}), ...(retouchStrength && input.whiteBg ? { whiteBg: true } : {}), ...(portraitStrength ? { portraitStrength } : {}), ...(presetTool ? { presetTool, ...toolExtras } : {}) } : {}),
    ...(operation === 'editWhole' ? { image: input.image, strength: input.strength === undefined ? 0.5 : input.strength, ...(retouchStrength ? { retouchStrength } : {}), ...(retouchStrength && input.whiteBg ? { whiteBg: true } : {}), ...(portraitStrength ? { portraitStrength } : {}), ...(presetTool ? { presetTool, ...toolExtras } : {}), ...(protectMask ? { protectMask } : {}) } : {}),
    ...(operation === 'expand' ? { image: input.image, ...(scales ? { scales } : { mask: input.mask }), ...(bounds ? { canvasBounds: bounds } : {}) } : {}),
    ...(operation === 'upscale' ? {
      image: input.image,
      tier,
      ...(upscaleMode === undefined ? {} : { upscaleMode }),
      ...(upscaleStrength === undefined ? {} : { upscaleStrength })
    } : {}),
    ...(operation === 'cutout' ? { image: input.image } : {}),
    ...(operation === 'decompose' ? { image: input.image, layers: layers === undefined ? DEFAULT_LAYERS : layers } : {}),
    ...(operation === 'extractText' ? { image: input.image, ...(input.mask ? { mask: input.mask } : {}), layerDepth: layerDepth || 'bg_text' } : {}),
    ...(input.seed === undefined ? {} : { seed: input.seed }),
    ...(quality === undefined ? {} : { quality }),
    ...(referenceImage ? { referenceImage, referenceRole } : {}),
  };
}

// DEFAULT_EXPAND_PROMPT 一起导出：BFL 那条线要区分「用户自己写的」和
// 「框架兜底的中文默认句」——后者对英文模型是负分，不该发出去。
module.exports = {
  validateJob,
  problem,
  // 导出操作清单，好让「路由表 / 面板模式 / provider 分派」都用它自查：
  // 加一条操作时，漏改任何一处都会在测试里直接红，而不是等到面板上表现为「点了没反应」。
  OPERATIONS,
  decomposePrompt,
  DEFAULT_EXPAND_PROMPT,
  DEFAULT_FILL_PROMPT,
  DEFAULT_UPSCALE_PROMPT,
  UPSCALE_MODES,
  UPSCALE_STRENGTHS,
  UPSCALE_STRENGTH_PROMPTS,
  DEFAULT_CUTOUT_PROMPT,
  LAYER_NAMES,
  EXTRACT_LAYER_DEPTHS
};
