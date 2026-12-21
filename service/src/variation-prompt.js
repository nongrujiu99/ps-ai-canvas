'use strict';

// 电商场景洗图（variation）：围绕场景图「微改过重 / 换搭换景 / 同风重拍」重构细节纹理、光影与次要道具，
// 支持固定构图/主体/色调、可选保留或去除海报文字，以及可选 protectMask 像素硬锁。
// 遵循坑 #10 原则：使用正向描述与清晰保留维度，不使用强否定压制词。
const VARIATION_STRENGTHS = new Set(['subtle', 'balanced', 'creative']);
const VARIATION_KEEP_ITEMS = ['layout', 'subject', 'portrait', 'style'];
const VARIATION_KEEP_ITEM_SET = new Set(VARIATION_KEEP_ITEMS);
const VARIATION_KEEPS = new Set(['layout', 'subject', 'portrait', 'swap_model', 'style', 'free']);
const VARIATION_TEXT_MODES = new Set(['keep', 'strip']);

const QUALITY_ANCHOR = '画面保持真实商业摄影的高清锐利画质、清晰自然的光影反差与真实的物理材质微纹理（如木纹、布料、石材、金属拉丝与自然噪点），质感通透立体。';

const VARIATION_PREFIXES = {
  subtle:
    '电商场景微改过重：以当前场景图为蓝本制作视觉高度一致的全新商业场景图，保持主体物位置、机位视角与主构图结构协调统一；'
    + '对背景材质肌理、局部纹理细节、光线冷暖层次及次要小配饰做自然真实的微调重构，使画面呈现全新实拍质感与清晰差异化。',
  balanced:
    '电商场景换搭洗图：以当前场景图为蓝本进行同款延伸拍摄，保留核心主体区域与整体空间比例；'
    + '明显替换周边的辅助道具、台面材质与背景陈设元素，并重新梳理主光方向与自然投影，形成同系列不同布景的商业场景图。',
  creative:
    '电商场景同风重拍：提取当前场景图的品类调性与核心主体特征，重新设计并更换全新的拍摄环境、背景空间布局、景别透视与主光时段（如改变场地材质、远景环境与冷暖光线结构），'
    + '打造与原背景构图明显区分、同时保持同系列审美格调的全新商业场景大片。'
};

const VARIATION_KEEP_CLAUSES = {
  layout: '固定维度要求：保持原画面的构图版式、前景中景背景层次、机位透视与视觉重心位置。',
  subject: '固定维度要求：保留画面中核心商品或主体的外形轮廓、表面印记与固有色彩特征（若含手持或穿戴交互时保持自然肢体比例），将其自然融入新的周边场景与环境陈设中。',
  portrait: '固定维度要求：保持画面中模特的面容神态、五官特征、发型与自然肌理质感，同时保持手部自然比例与核心商品外观特征不变，仅重构周边场景环境、道具与光线氛围，使受光边缘自然融入新场景。',
  swap_model: '固定维度要求：完整保持原图中核心商品或主推单品的外观轮廓、细节材质、表面印记与手持/展示姿态，将模特本人的脸型骨相、眉眼鼻唇五官特征、发型长短与发色造型重绘为另一位长相明显不同的新模特。',
  style: '固定维度要求：保留原图的商业摄影风格、色彩冷暖基调、材质实拍质感与整体光影氛围。',
  free: '固定维度要求：在保持同品类商业审美调性的前提下自由展开场景变化，不受原构图与陈设限制。'
};

const VARIATION_TEXT_CLAUSES = {
  keep: '视觉排版要求：若原图包含海报主副文案、卖点标签或装饰排版，完整保留这些视觉内容与层级结构清晰可读；若原图为无宣传贴片的纯场景图，则继续保持纯净实拍画面。',
  strip: '画面纯净度要求：以纯净商业实拍画面构图，呈现干净连续的背景空间与不含悬浮贴片及额外排版元素干扰的纯场景效果。'
};

const VARIATION_SWAP_MODEL_PREFIXES = {
  subtle:
    '电商换模特过查重洗图：保留核心商品外观细节、手部持握方式与整体构图站位，仅对周边背景环境与光线氛围做轻度微调焕新；'
    + '核心改动是将画面中的原图模特彻底替换为另一位长相明显不同的新模特（重新塑造不同的脸型轮廓、眉眼距、鼻唇五官比例、全新发型长短与深棕/茶棕等自然发色层次，调整妆容神态与配饰细节，确保面孔一眼区分于原图）。',
  balanced:
    '电商换模特换搭洗图：保留核心商品外观细节、材质质感与主展示姿态，明显更新周边背景陈设、道具材质与主光方向；'
    + '核心改动是将原图模特彻底替换为另一位五官与风格显著不同的新模特（重绘全新脸型轮廓、眉眼鼻唇、完全不同的发型造型与发色，微调服装领型配色以协调新模特气质）。',
  creative:
    '电商换模特同风重拍：保留核心商品的外观轮廓、固有色彩与质感细节，更换全新的拍摄场地、空间构图与主光时段；'
    + '同时将画面中的模特彻底更换为另一位长相、脸型五官、发型发色与神态截然不同的新模特重新演绎商业展示大片。'
};

function normalizeVariationKeeps(keep) {
  if (Array.isArray(keep)) {
    const picked = new Set();
    for (const item of keep) {
      const k = String(item || '').trim().toLowerCase();
      if (VARIATION_KEEP_ITEM_SET.has(k)) picked.add(k);
    }
    return {
      isMulti: true,
      locks: VARIATION_KEEP_ITEMS.filter((k) => picked.has(k)),
      legacyKey: null
    };
  }
  const raw = String(keep || '').trim().toLowerCase();
  if (raw.indexOf(',') >= 0) {
    return normalizeVariationKeeps(raw.split(','));
  }
  if (!raw) {
    return { isMulti: true, locks: [], legacyKey: null };
  }
  const legacy = VARIATION_KEEPS.has(raw) ? raw : 'layout';
  return {
    isMulti: false,
    locks: VARIATION_KEEP_ITEM_SET.has(legacy) ? [legacy] : [],
    legacyKey: legacy
  };
}

function buildMultiLockClause(locks, strengthKey) {
  const lockSet = new Set(locks);
  if (!lockSet.size) {
    return {
      prefix: strengthKey === 'subtle'
        ? '电商场景微改过重：以当前场景图为蓝本，不锁定固定元素，对场景材质、构图关系与光线氛围进行全新重绘演绎，呈现明显差异化的实拍大片。'
        : VARIATION_PREFIXES[strengthKey],
      clause: VARIATION_KEEP_CLAUSES.free
    };
  }

  const keepParts = [];
  if (lockSet.has('layout')) keepParts.push('保持原画面的构图版式、前后景空间层次、机位透视与视觉重心位置');
  if (lockSet.has('subject')) keepParts.push('完整保留画面中核心商品（或主推单品）的外观轮廓、材质细节、表面印记与固有色彩（含手持或穿戴交互时保持自然肢体比例）');
  if (lockSet.has('portrait')) keepParts.push('完整保持原图中模特的面容神态、五官特征、发型与自然肌理质感（同人出镜不变脸）');
  if (lockSet.has('style')) {
    keepParts.push('色调与冷暖色温锚定原图：延续原画面主色相、冷暖倾向（冷调蓝灰/冷白光则新场景背景墙面、台面与布光同属冷灰/灰蓝/银白冷色系，暖调木色/暖阳则保持暖色系）、明暗光比与饱和度一致，不向相反冷暖色温漂移');
  }

  const changeParts = [];
  if (!lockSet.has('layout')) changeParts.push('重新设计画面构图、景别视角与空间布局');
  if (!lockSet.has('subject')) changeParts.push('在不脱离所属商业品类的前提下，可适度调整服饰搭配、道具细节或主体物件造型');
  if (!lockSet.has('portrait')) {
    changeParts.push('若原图原本有出镜模特且未锁定「人像」，请将模特面孔与发型重绘为脸型轮廓、眉眼五官、发型长短与发色明显不同的全新模特（若原图为无模特纯商品实拍场景，则保持无模特出镜的纯实拍场景）');
  }
  if (!lockSet.has('style')) changeParts.push('随新布景重新梳理主光方向、环境反光与色彩层次');

  let prefix;
  if (strengthKey === 'subtle') {
    prefix = '电商场景微改过重：以当前场景图为蓝本，仅延续以下「保留维度」，对其余未锁定元素做真实重绘焕新（'
      + (lockSet.has('style') ? '维持原图同冷暖色温与主色调，仅更新材质纹理与陈设细节' : '更新背景材质肌理、局部道具与光影冷暖层次')
      + (!lockSet.has('portrait') ? '，原图若有出镜模特则换用全新面孔与发型' : '')
      + '），呈现清晰差异化。';
  } else if (strengthKey === 'balanced') {
    prefix = '电商场景换搭洗图：以当前场景图为蓝本进行延伸重拍，'
      + (lockSet.has('layout') ? '保持原本构图版式与机位透视，' : '')
      + '重点替换周边的辅助道具、台面材质与背景陈设元素，'
      + (lockSet.has('style')
        ? '并保持与原图一致的冷暖色温、主色系搭配与商业影调质感。'
        : '并重新梳理主光方向、色温氛围与自然投影。');
  } else {
    prefix = '电商场景同风重拍：提取当前场景图的品类格调，'
      + (lockSet.has('layout')
        ? '在保持原构图位置与机位视角的框架下更换全新拍摄场地与背景空间，'
        : '重新设计并更换全新的拍摄环境、背景空间布局与景别透视，')
      + (lockSet.has('style')
        ? '并务必保持原图主色相、冷暖色温体系与明暗影调协调统一（冷调场景继续使用冷灰/冷蓝调材质与清冷布光，暖调场景继续使用暖调光影），打造同色系全新场景大片。'
        : '调整场地材质与冷暖光线时段结构，打造明显区别于原图的全新商业场景大片。');
  }

  const clause = '保留维度要求：' + keepParts.join('；') + '。'
    + (changeParts.length ? '可重构维度：' + changeParts.join('；') + '。' : '');
  return { prefix, clause };
}

function buildVariationFallbackPrompt(userPrompt, strength, keep, options) {
  const sKey = VARIATION_STRENGTHS.has(strength) ? strength : 'subtle';
  const norm = normalizeVariationKeeps(keep);
  const kKey = norm.legacyKey || (norm.locks.includes('portrait') ? 'portrait' : norm.locks.includes('subject') ? 'subject' : norm.locks.includes('layout') ? 'layout' : norm.locks.includes('style') ? 'style' : 'free');
  const lockSet = new Set(norm.locks);
  const keepStyleTone = kKey === 'style' || (norm.isMulti && lockSet.has('style'));
  const actionMap = kKey === 'swap_model' || (norm.isMulti && !lockSet.has('portrait'))
    ? {
        subtle: keepStyleTone ? '按已锁定维度协调更新背景材质与未锁定的画面内容，延续原图冷暖色温。' : '按已锁定维度协调更新背景环境、光影层次与未锁定的画面内容。',
        balanced: keepStyleTone ? '更新周边环境材质与陈设，保持原图冷暖色温与色调基调一致。' : '更新周边环境材质、陈设与柔和自然光影。',
        creative: keepStyleTone ? '提取原图格调与冷暖色温体系，重塑同色系全新拍摄环境。' : '提取原图格调，重塑全新拍摄环境与光线氛围。'
      }
    : {
        subtle: '对当前商业实拍场景做自然微妙的细节纹理与层次焕新。',
        balanced: keepStyleTone ? '保持核心焦点与原图冷暖色调一致，更新周边环境材质与陈设。' : '保持核心焦点协调，更新周边环境材质、陈设与柔和自然光影。',
        creative: keepStyleTone ? '提取原图审美格调与同色温色彩体系，重塑全新拍摄环境。' : '提取原图审美格调，重塑全新拍摄环境、背景层次与光线氛围。'
      };
  let keepLine = '';
  if (norm.isMulti) {
    keepLine = buildMultiLockClause(norm.locks, sKey).clause;
  } else {
    const keepMap = {
      layout: '保持原本构图版式与机位透视。',
      subject: '保持核心商品外观造型与固有色彩协调一致。',
      portrait: '保持原本模特五官神态、手姿比例与核心商品外观一致，受光自然融入新场景。',
      swap_model: '保持核心商品或服饰外观一致，务必把模特的脸型五官、发型长短与发色重绘为另一位外观明显不同的新面孔。',
      style: '保持原本商业摄影影调与色彩氛围。',
      free: '按同格调自由重塑画面场景结构。'
    };
    keepLine = keepMap[kKey];
  }
  const tKey = options && VARIATION_TEXT_MODES.has(options.textMode) ? options.textMode : 'keep';
  const textClause = tKey === 'strip'
    ? '以纯净实拍纯场景呈现，无额外前景贴片元素。'
    : '保留原有画面内的主要信息版式与视觉平衡。';
  const clean = String(userPrompt || '').trim();
  const base = '商业摄影场景重构：' + actionMap[sKey] + keepLine + textClause + QUALITY_ANCHOR;
  return clean ? base + '补充氛围要求：' + clean : base;
}

function buildVariationPrompt(userPrompt, strength, keep, options) {
  const sKey = VARIATION_STRENGTHS.has(strength) ? strength : 'subtle';
  const norm = normalizeVariationKeeps(keep);
  const tKey = options && VARIATION_TEXT_MODES.has(options.textMode) ? options.textMode : 'keep';
  const clean = String(userPrompt || '').trim();
  if (
    clean.indexOf('电商场景微改过重：') >= 0
    || clean.indexOf('电商场景换搭洗图：') >= 0
    || clean.indexOf('电商场景同风重拍：') >= 0
    || clean.indexOf('电商换模特过查重洗图：') >= 0
    || clean.indexOf('电商换模特换搭洗图：') >= 0
    || clean.indexOf('电商换模特同风重拍：') >= 0
  ) {
    return clean;
  }
  let prefix;
  let keepClause;
  if (norm.isMulti) {
    const built = buildMultiLockClause(norm.locks, sKey);
    prefix = built.prefix;
    keepClause = built.clause;
  } else {
    const kKey = norm.legacyKey;
    prefix = kKey === 'swap_model' ? VARIATION_SWAP_MODEL_PREFIXES[sKey] : VARIATION_PREFIXES[sKey];
    keepClause = VARIATION_KEEP_CLAUSES[kKey];
  }
  const base = prefix + keepClause + VARIATION_TEXT_CLAUSES[tKey] + QUALITY_ANCHOR;
  const hasRef = Boolean(options && options.hasReference);
  const locksStyle = norm.locks.includes('style') || norm.legacyKey === 'style';
  const refClause = hasRef
    ? (locksStyle
        ? '参考图使用要求：仅借鉴第 2 张参考图的环境陈设、道具结构与材质肌理融入第 1 张底图，整体色彩主调与冷暖色温仍锚定第 1 张底图。'
        : '参考图使用要求：请参考第 2 张参考图的场景风格、材质与色彩氛围融入此次洗图重绘。')
    : '';
  if (!clean) {
    return base + refClause;
  }
  return base + refClause + '补充洗图要求：' + clean;
}

module.exports = {
  VARIATION_STRENGTHS,
  VARIATION_KEEP_ITEMS,
  VARIATION_KEEPS,
  VARIATION_TEXT_MODES,
  QUALITY_ANCHOR,
  VARIATION_PREFIXES,
  VARIATION_SWAP_MODEL_PREFIXES,
  VARIATION_KEEP_CLAUSES,
  VARIATION_TEXT_CLAUSES,
  normalizeVariationKeeps,
  buildVariationPrompt,
  buildVariationFallbackPrompt
};
