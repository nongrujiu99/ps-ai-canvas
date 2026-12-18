'use strict';

// 局部换字（text）：保持选区周边背景与质感，精准替换选区文字。
const TEXT_STYLES = new Set(['keep_font', 'match_prompt']);

function buildTextPrompt(userPrompt, style) {
  const key = TEXT_STYLES.has(style) ? style : 'keep_font';
  const clean = String(userPrompt || '').trim();
  if (clean.indexOf('局部文字替换：') >= 0) return clean;
  const styleClause = key === 'match_prompt'
    ? '按描述中的字体与排版风格要求设计新文字，并自然融合进原图的光影、透视与表面材质中。'
    : '保持原图文字的字体风格、字重、字号比例、颜色、透视角度与表面立体质感一致，与周围背景无缝融合。';
  return '局部文字替换：将选区内的原有文字精准替换为「' + clean + '」，字形清晰无错字漏字；' + styleClause;
}

module.exports = {
  TEXT_STYLES,
  buildTextPrompt
};
