'use strict';

// 重打光（relight）：重构主光源方向与明暗立体感，保持主体造型与固有材质。
const RELIGHT_DIRS = new Set(['custom', 'left_soft', 'right_soft', 'rim', 'studio', 'window']);
const RELIGHT_STRENGTHS = new Set(['light', 'medium', 'strong']);

const DIR_CLAUSES = {
  custom: '按描述重构画面的主光源方向、高光落点与投影走向',
  left_soft: '主光源改自画面左侧柔和射入，左侧形成自然高光受光面，右侧过渡柔和暗部与向右延伸的干净软影',
  right_soft: '主光源改自画面右侧柔和射入，右侧形成清晰立体受光面，左侧保留柔和渐暗层次与向左延伸的软影',
  rim: '增加清晰的逆光轮廓光，勾勒主体边缘通透光晕与立体轮廓，同时保持正面细节清晰可读',
  studio: '采用商业棚拍多灯柔和布光，高光过渡均匀顺滑、受光立体饱满、消除杂乱硬影',
  window: '模拟自然窗光投射效果，在画面与背景上呈现柔和自然的斜向窗影光斑与明暗层次'
};

const STRENGTH_CLAUSES = {
  light: '光影调整幅度轻柔自然，保留原图大部分明暗关系。',
  medium: '光影立体对比鲜明自然，受光面与投影真实协调。',
  strong: '光影重塑强烈有戏剧张力，明暗反差与高光轮廓鲜明突出。'
};

function buildRelightPrompt(userPrompt, dir, strength, options) {
  const dirKey = RELIGHT_DIRS.has(dir) ? dir : 'left_soft';
  const strKey = RELIGHT_STRENGTHS.has(strength) ? strength : 'medium';
  const clean = String(userPrompt || '').trim();
  if (clean.indexOf('商业重打光：') >= 0) return clean;
  const hasRef = Boolean(options && options.hasReference);
  const base = '商业重打光：保持主体外形、结构透视、固有色与文字标识一致；'
    + (hasRef && dirKey === 'custom' ? '复刻参考图的主光方向、光影冷暖与明暗对比；' : DIR_CLAUSES[dirKey] + '；')
    + STRENGTH_CLAUSES[strKey];
  return clean ? base + '补充布光要求：' + clean : base;
}

module.exports = {
  RELIGHT_DIRS,
  RELIGHT_STRENGTHS,
  buildRelightPrompt
};
