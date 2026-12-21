'use strict';

const { REMOVE_SCOPES, buildRemovePrompt } = require('./remove-prompt');
const { SCENE_BLENDS, buildScenePrompt } = require('./scene-prompt');
const { GRADE_STYLES, buildGradePrompt } = require('./grade-prompt');
const { RELIGHT_DIRS, RELIGHT_STRENGTHS, buildRelightPrompt } = require('./relight-prompt');
const { RESTORE_TASKS, buildRestorePrompt } = require('./restore-prompt');
const { TEXT_STYLES, buildTextPrompt } = require('./text-prompt');
const { TRANSLATE_LANGS, TRANSLATE_LAYOUTS, buildTranslatePrompt } = require('./translate-prompt');
const { VARIATION_STRENGTHS, VARIATION_KEEP_ITEMS, VARIATION_KEEPS, VARIATION_TEXT_MODES, buildVariationPrompt } = require('./variation-prompt');

const PRESET_TOOLS = new Set(['remove', 'scene', 'grade', 'relight', 'restore', 'text', 'translate', 'variation']);

function buildPresetToolPrompt(job) {
  if (!job || !PRESET_TOOLS.has(job.presetTool)) return null;
  const opts = { hasReference: Boolean(job.referenceImage) };
  switch (job.presetTool) {
    case 'remove': return buildRemovePrompt(job.prompt, job.removeScope);
    case 'scene': return buildScenePrompt(job.prompt, job.sceneBlend, opts);
    case 'grade': return buildGradePrompt(job.prompt, job.gradeStyle, opts);
    case 'relight': return buildRelightPrompt(job.prompt, job.relightDir, job.relightStrength, opts);
    case 'restore': return buildRestorePrompt(job.prompt, job.restoreTask, opts);
    case 'text': return buildTextPrompt(job.prompt, job.textStyle);
    case 'translate': return buildTranslatePrompt(job.prompt, job.translateLang, job.translateLayout);
    case 'variation': return buildVariationPrompt(job.prompt, job.variationStrength, job.variationKeep, { ...opts, textMode: job.variationText });
    default: return null;
  }
}

module.exports = {
  PRESET_TOOLS,
  REMOVE_SCOPES,
  SCENE_BLENDS,
  GRADE_STYLES,
  RELIGHT_DIRS,
  RELIGHT_STRENGTHS,
  RESTORE_TASKS,
  TEXT_STYLES,
  TRANSLATE_LANGS,
  TRANSLATE_LAYOUTS,
  VARIATION_STRENGTHS,
  VARIATION_KEEP_ITEMS,
  VARIATION_KEEPS,
  VARIATION_TEXT_MODES,
  buildPresetToolPrompt
};
