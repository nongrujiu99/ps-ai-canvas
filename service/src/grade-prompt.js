'use strict';

// 氛围调色（grade）：基于整体色彩与影调重绘，保持构图、主体结构与文字不变。
const GRADE_STYLES = new Set(['custom', 'clean_ecom', 'warm_sun', 'fresh', 'muted_gray', 'cinema']);

const GRADE_PREFIXES = {
  custom:
    '全局色彩与影调调整：保持画面构图、主体外形、纹理细节与文字标识一致，按要求调整整幅画面的色温、色调、明暗对比与色彩氛围。',
  clean_ecom:
    '电商通透调色：保持画面构图、主体外形与文字标识一致；提升整体明度与通透感，使高光干净清亮、暗部通透不发闷、白平衡准确还原产品本色。',
  warm_sun:
    '暖阳逆光调色：保持画面构图、主体外形与文字标识一致；注入柔和温暖的金色阳光色调，高光带有自然暖调余晖、暗部保留细腻温润的层次。',
  fresh:
    '清新日系调色：保持画面构图、主体外形与文字标识一致；呈现轻盈明亮的日系通透影调，色彩柔和平滑、阴影偏浅偏清冷、画面干净舒爽。',
  muted_gray:
    '高级灰质感调色：保持画面构图、主体外形与文字标识一致；适度降低杂色饱和度、收敛高光过曝并拉开中性灰阶过渡，呈现克制沉稳的商业高级灰质感。',
  cinema:
    '电影胶片调色：保持画面构图、主体外形与文字标识一致；塑造富有层次的胶片感对比与冷暖色彩分离，高光柔和润泽、暗部深邃有质感。'
};

function buildGradePrompt(userPrompt, style, options) {
  const key = GRADE_STYLES.has(style) ? style : 'clean_ecom';
  const prefix = GRADE_PREFIXES[key];
  const clean = String(userPrompt || '').trim();
  if (clean.indexOf('调色：') >= 0 || clean.indexOf('全局色彩与影调调整：') >= 0) return clean;
  const hasRef = Boolean(options && options.hasReference);
  if (!clean) {
    return hasRef
      ? prefix + '请整体仿照参考图的色彩倾向、对比度与影调氛围完成调色。'
      : prefix;
  }
  return prefix + '具体调色要求：' + clean;
}

module.exports = {
  GRADE_STYLES,
  GRADE_PREFIXES,
  buildGradePrompt
};
