'use strict';

// 图像原位翻译（translate）：保留原版式与设计，提供 3 档排版适配防长译文溢出。
const TRANSLATE_LANGS = new Set(['en', 'zh_cn', 'zh_tw', 'ja', 'ko', 'custom']);
const TRANSLATE_LAYOUTS = new Set(['fit_box', 'concise', 'faithful']);

const LANG_NAMES = {
  en: '英文（English）',
  zh_cn: '简体中文',
  zh_tw: '繁体中文',
  ja: '日文（日本語）',
  ko: '韩文（한국어）',
  custom: '描述中指定的目标语言'
};

const LAYOUT_CLAUSES = {
  fit_box: '自动适配原文本框边界：保持原有字号层级与对齐方式，译文偏长时可自然微调字号或合理换行，避免溢出覆盖周边图案或边框。',
  concise: '意译精简短句：优先使用地道简洁的商业短语以保持原有大字号与醒目版式不换行，视觉重心与原图一致。',
  faithful: '逐字忠实完整翻译：准确传达全部原文信息不删减，允许在原版式区域内自动换行并保持字迹清晰工整。'
};

function buildTranslatePrompt(userPrompt, lang, layout) {
  const langKey = TRANSLATE_LANGS.has(lang) ? lang : 'en';
  const layoutKey = TRANSLATE_LAYOUTS.has(layout) ? layout : 'fit_box';
  const clean = String(userPrompt || '').trim();
  if (clean.indexOf('图像原位翻译：') >= 0) return clean;
  const base = '图像原位翻译：保持原图的画面主体、背景、色彩、排版结构与品牌 Logo 图形不变，'
    + '将画面中的可读文字自然翻译并原位替换为' + LANG_NAMES[langKey]
    + '（保持原字体质感、颜色、投影与透视关系，无残影重影）；'
    + LAYOUT_CLAUSES[layoutKey];
  return clean ? base + '补充术语与翻译要求：' + clean : base;
}

module.exports = {
  TRANSLATE_LANGS,
  TRANSLATE_LAYOUTS,
  LANG_NAMES,
  LAYOUT_CLAUSES,
  buildTranslatePrompt
};
