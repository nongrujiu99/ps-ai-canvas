'use strict';

// 选区消除（remove）：正向目标状态写法，避免「删掉/严禁」等压制词。
const REMOVE_SCOPES = new Set(['standard', 'with_shadow']);

const REMOVE_PREFIXES = {
  standard:
    '选区内容自然消除：清除选区内的多余物体、杂物或瑕疵，以紧贴选区边界的直接相邻底色、渐变与材质向内自然延展填补选区（若选区位于色块、徽章或物体内部，延展该局部内部的底色与纹理即可），保持光线明暗与边缘柔和衔接。',
  with_shadow:
    '选区内容强力消除：将选区内的多余物体连同其投射的阴影、倒影与杂乱反光一并清除，以紧贴选区边界的直接相邻底色、材质与均匀光线向内自然延展填补选区（若选区位于色块、徽章或物体内部，延展该局部内部的底色与纹理即可），画面干净完整。'
};

function buildRemovePrompt(userPrompt, scope) {
  const key = REMOVE_SCOPES.has(scope) ? scope : 'standard';
  const prefix = REMOVE_PREFIXES[key];
  const clean = String(userPrompt || '').trim();
  if (!clean) return prefix;
  if (clean.indexOf('选区内容自然消除：') >= 0 || clean.indexOf('选区内容强力消除：') >= 0) return clean;
  return prefix + '补充背景要求：' + clean;
}

module.exports = {
  REMOVE_SCOPES,
  REMOVE_PREFIXES,
  buildRemovePrompt
};
