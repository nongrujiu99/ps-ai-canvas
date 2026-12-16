'use strict';

// 溶图通用保真提示词封装。
//
// 为什么需要这层底线（2026-12-15 真机实测）：
// 电商语境下的「融入环境」指统一光影、色温与接触阴影，但轻量模型（如 3.1 Flash）在
// 没有任何主体保真约束时，会把「让蓝色产品融入环境」按物理字面画成半透明玻璃/融化效果。
//
// 设计原则：
// 1. 只守住所有溶图场景通用的底线（锁结构/形态/固有色/原有材质特性，只动光影与阴影）；
// 2. 绝不写死具体光位（如棚拍光、左侧光）或具体材质（如禁止透明、保持哑光），
//    避免误伤玻璃瓶、金属反光、逆光、暗调等正常溶图场景；
// 3. 前端输入框仍保持用户的纯文本，仅在服务端发给模型时针对溶图（softMask=true）拼装，
//    Gemini 原生 / Vertex AI / OpenAI 通用全渠道一致生效。

const BLEND_FIDELITY_PREFIX =
  '商业摄影级溶图融合：保持选区内主体的形状、轮廓、表面丝印文字图标与原有材质特性（不透明物体不变透明），'
  + '保持产品固有色彩干净通透、不发灰不发黑无杂色噪点；'
  + '按周围环境光方向自然统一受光边缘、柔和通透的环境漫反射与接触缝隙处的干净阴影，消除合成贴图感。';

const BLEND_AUTO_SUFFIX = '请根据周围背景的主光方向与冷暖色温，自然完成通透干净的光影与阴影融合。';

function buildBlendPrompt(userPrompt) {
  const clean = String(userPrompt || '').trim();
  if (!clean) return BLEND_FIDELITY_PREFIX + BLEND_AUTO_SUFFIX;
  if (clean.indexOf('商业摄影级溶图融合') >= 0) return clean;
  return BLEND_FIDELITY_PREFIX + '具体光影要求：' + clean;
}

module.exports = {
  BLEND_FIDELITY_PREFIX,
  BLEND_AUTO_SUFFIX,
  buildBlendPrompt
};
