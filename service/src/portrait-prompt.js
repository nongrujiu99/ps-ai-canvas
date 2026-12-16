'use strict';

// 商业人像精修提示词封装。
//
// 设计原则（2026-12-17 真机实测校准）：
// 1. 开启思考的模型（如 香蕉 3 / NB3）会逐条推理否定词，若写「100% 保留 / 严禁 / 严格锁死」
//    会导致模型不敢改动像素、效果极微弱；改用「精简一句保五官一致 + 正向明确精修动作」；
// 2. 分三档强度（natural / texture / studio），用户补充描述作为追加要求，不推翻底线；
// 3. 仅在服务端针对携带 portraitStrength 的编辑任务拼装，Gemini 原生 / Vertex AI / OpenAI 通用全渠道一致生效。

const PORTRAIT_STRENGTHS = new Set(['natural', 'texture', 'studio']);

const PORTRAIT_PREFIXES = {
  natural:
    '自然人像去瑕精修：保持人物五官轮廓与神态自然一致；'
    + '明显清除面部痘痘、色斑、油光、红血丝与杂乱碎发，柔和过渡局部皮肤暗沉，保留细腻真实的毛孔肌理与自然通透感。',
  texture:
    '商业摄影级人像精修：保持人物五官轮廓与神态自然一致；'
    + '彻底清理面部瑕疵与油光，显著均匀肤色通透度、淡化黑眼圈、眼袋与法令纹等杂乱阴影，修饰面部柔和立体光影过渡，呈现细腻真实的高级质感肌理与清晰发丝。',
  studio:
    '影棚级商业人像精修：保持人物五官轮廓与神态自然一致；'
    + '按商业杂志棚拍标准全面重塑柔和立体的面部光影、干净通透的均匀肤色与细腻真实肌理，明显提亮眼神光并清理杂发与皮肤瑕疵，呈现高级商业成片质感。'
};

function buildPortraitPrompt(userPrompt, strength) {
  const key = PORTRAIT_STRENGTHS.has(strength) ? strength : 'texture';
  const prefix = PORTRAIT_PREFIXES[key];
  const clean = String(userPrompt || '').trim();
  const alreadyWrapped = clean.indexOf('人像去瑕精修：') >= 0 || clean.indexOf('人像精修：') >= 0;
  let out = alreadyWrapped ? clean : prefix;
  if (!alreadyWrapped && clean) {
    out += '补充精修要求：' + clean;
  }
  return out;
}

module.exports = {
  PORTRAIT_STRENGTHS,
  PORTRAIT_PREFIXES,
  buildPortraitPrompt
};
