'use strict';

// 图像修复（restore）：去划痕折痕 / 黑白上色 / 去玻璃反光 / 综合复原。
const RESTORE_TASKS = new Set(['auto', 'scratch', 'colorize', 'glare']);

const RESTORE_PREFIXES = {
  auto:
    '老旧图像综合复原：保持原图构图、人物五官神态与景物结构一致；清除模糊噪点、斑驳污渍、折痕与褪色偏色，恢复清晰自然质感与真实色彩。',
  scratch:
    '破损划痕修复：保持原图构图、人物五官与细节特征一致；彻底修补画面上的折痕、裂纹、白点、霉斑与划痕，平滑自然补全受损区域并保留真实纹理。',
  colorize:
    '黑白照片自然上色：保持原图构图、人物神态与光影明暗一致；为黑白或褪色老照片还原真实自然、色彩温润协调的生活化色彩（肤色通透自然，衣物与环境色彩真实不浮夸）。',
  glare:
    '去玻璃反光修复：保持画面主体清晰完整；显著消除照片表面或玻璃橱窗前的刺眼反光、炫光雾翳与杂乱倒影，恢复被遮挡位置的真实色彩与清晰对比。'
};

function buildRestorePrompt(userPrompt, task, options) {
  const key = RESTORE_TASKS.has(task) ? task : 'auto';
  const prefix = RESTORE_PREFIXES[key];
  const clean = String(userPrompt || '').trim();
  if (clean.indexOf('修复：') >= 0 || clean.indexOf('复原：') >= 0 || clean.indexOf('上色：') >= 0) return clean;
  const hasRef = Boolean(options && options.hasReference);
  if (!clean) {
    return hasRef && key === 'colorize'
      ? prefix + '请参考参考图的色彩风格与色调完成上色。'
      : prefix;
  }
  return prefix + '补充修复要求：' + clean;
}

module.exports = {
  RESTORE_TASKS,
  RESTORE_PREFIXES,
  buildRestorePrompt
};
