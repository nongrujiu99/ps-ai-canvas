'use strict';

// 商业产品精修提示词封装。
//
// 设计原则（与 blend-prompt.js 一脉相承）：
// 1. 严格守住产品商业摄影的保真底线：锁定外形轮廓、透视比例、丝印文字/Logo 与固有色相；
//    禁止把浅色面压黑发灰或引入杂色噪点；
// 2. 分三档真实强度（clean / texture / studio），用户补充描述作为追加要求，不推翻底线；
// 3. 仅在服务端针对携带 retouchStrength 的编辑任务拼装，Gemini 原生 / Vertex AI / OpenAI 通用全渠道一致生效。

const RETOUCH_STRENGTHS = new Set(['clean', 'texture', 'studio']);

const RETOUCH_PREFIXES = {
  clean:
    '商业产品去瑕精修：严格锁定产品轮廓、透视、尺寸比例、品牌 Logo/丝印文字与固有色相；'
    + '仅清除表面灰尘、指纹、划痕、杂乱反光与表面脏点，保持原始布光、色彩干净通透与原有材质纹理不变。',
  texture:
    '商业摄影级产品精修：严格锁定产品轮廓、结构比例、品牌 Logo/丝印文字与固有色彩干净通透（不发灰不发黑无杂色噪点）；'
    + '清除表面灰尘、划痕与杂乱反光，梳理自然柔和的高光过渡、细腻暗部层次与材质立体质感。',
  studio:
    '高定棚拍级商业产品精修：严格保持产品外形轮廓、透视比例、品牌 Logo/丝印文字与固有色相不变；'
    + '按商业摄影棚标准重构均匀柔和的结构渐变高光与纯净表面质感，彻底消除杂乱环境反光与脏污，画面干净通透。'
};

const RETOUCH_WHITE_BG_CLAUSE =
  '背景处理：将产品以外的背景替换为干净均匀的纯白色背景（#FFFFFF），在产品底部保留自然柔和的接触阴影，产品边缘锐利干净无白边锯齿。';

function buildRetouchPrompt(userPrompt, strength, options) {
  const key = RETOUCH_STRENGTHS.has(strength) ? strength : 'texture';
  const prefix = RETOUCH_PREFIXES[key];
  const whiteBg = Boolean(options && options.whiteBg);
  const clean = String(userPrompt || '').trim();
  const alreadyWrapped = clean.indexOf('产品去瑕精修：') >= 0 || clean.indexOf('产品精修：') >= 0;
  let out = alreadyWrapped ? clean : prefix;
  if (whiteBg && out.indexOf('纯白色背景（#FFFFFF）') < 0) {
    out += RETOUCH_WHITE_BG_CLAUSE;
  }
  if (!alreadyWrapped && clean) {
    out += '补充精修要求：' + clean;
  }
  return out;
}

module.exports = {
  RETOUCH_STRENGTHS,
  RETOUCH_PREFIXES,
  RETOUCH_WHITE_BG_CLAUSE,
  buildRetouchPrompt
};
