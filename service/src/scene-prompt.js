'use strict';

// 智能换景（scene）：保持主体造型、固有色与细节一致，替换背景环境并匹配光影反光。
const SCENE_BLENDS = new Set(['natural', 'studio', 'bright']);

const SCENE_PREFIXES = {
  natural:
    '商业换景合成：保持画面主体的外形轮廓、透视比例、表面文字与固有色一致；'
    + '将背景环境替换为目标场景，按新场景的主光方向、冷暖色温与桌面/地面材质匹配自然柔和的环境漫反射与真实接触阴影，消除抠图边缘感。',
  studio:
    '商业棚拍级换景：保持画面主体的外形轮廓、透视比例、表面文字与固有色一致；'
    + '将背景替换为目标商业影棚场景，塑造均匀细腻的结构高光、干净高级的景深虚化与精准的底部接触阴影，呈现商业成片质感。',
  bright:
    '通透柔光商业换景：保持画面主体的外形轮廓、透视比例、表面文字与固有色一致；'
    + '将背景替换为明亮通透的清新目标场景，赋予柔和均匀的漫射光照与干净通透的浅影过渡，主体色彩明快不发灰。'
};

function buildScenePrompt(userPrompt, blend, options) {
  const key = SCENE_BLENDS.has(blend) ? blend : 'natural';
  const prefix = SCENE_PREFIXES[key];
  const clean = String(userPrompt || '').trim();
  if (clean.indexOf('商业换景合成：') >= 0 || clean.indexOf('商业棚拍级换景：') >= 0 || clean.indexOf('通透柔光商业换景：') >= 0) {
    return clean;
  }
  const hasRef = Boolean(options && options.hasReference);
  if (!clean) {
    return hasRef
      ? prefix + '目标场景与光影氛围请参照参考图迁移，保持主体比例与位置不变。'
      : prefix;
  }
  return prefix + '目标场景要求：' + clean;
}

module.exports = {
  SCENE_BLENDS,
  SCENE_PREFIXES,
  buildScenePrompt
};
