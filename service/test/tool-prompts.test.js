'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { validateJob } = require('../src/contract');
const { buildPresetToolPrompt } = require('../src/tool-prompts');
const { buildRemovePrompt } = require('../src/remove-prompt');
const { buildScenePrompt } = require('../src/scene-prompt');
const { buildGradePrompt } = require('../src/grade-prompt');
const { buildRelightPrompt } = require('../src/relight-prompt');
const { buildRestorePrompt } = require('../src/restore-prompt');
const { buildTextPrompt } = require('../src/text-prompt');
const { buildTranslatePrompt } = require('../src/translate-prompt');

const BANNED_SUPPRESSION_RE = /100% 保留|严禁|严格锁死|严格锁定|严格保持|绝不|仅清除/;
const image = { kind: 'encoded', dataUrl: 'data:image/png;base64,aGVsbG8=' };
const mask = { kind: 'gray8', width: 2, height: 2, dataBase64: '/////w==' };

test('7 个新入口提示词模块均不包含思考模型强否定/压制词，且满足各自档位与幂等性', () => {
  const cases = [
    buildRemovePrompt('', 'standard'),
    buildRemovePrompt('延续木纹桌面', 'with_shadow'),
    buildScenePrompt('大理石台面', 'natural'),
    buildScenePrompt('', 'studio', { hasReference: true }),
    buildScenePrompt('清晨窗光', 'bright'),
    buildGradePrompt('', 'clean_ecom'),
    buildGradePrompt('高光略暖', 'custom'),
    buildGradePrompt('', 'warm_sun', { hasReference: true }),
    buildGradePrompt('', 'fresh'),
    buildGradePrompt('', 'muted_gray'),
    buildGradePrompt('', 'cinema'),
    buildRelightPrompt('', 'left_soft', 'light'),
    buildRelightPrompt('', 'right_soft', 'medium'),
    buildRelightPrompt('', 'rim', 'strong'),
    buildRelightPrompt('加冷色轮廓光', 'studio', 'medium'),
    buildRelightPrompt('', 'window', 'medium'),
    buildRelightPrompt('左侧主光', 'custom', 'medium'),
    buildRestorePrompt('', 'auto'),
    buildRestorePrompt('', 'scratch'),
    buildRestorePrompt('', 'colorize', { hasReference: true }),
    buildRestorePrompt('保留颗粒', 'glare'),
    buildTextPrompt('SUMMER SALE', 'keep_font'),
    buildTextPrompt('夏日特惠', 'match_prompt'),
    buildTranslatePrompt('', 'en', 'fit_box'),
    buildTranslatePrompt('', 'zh_cn', 'concise'),
    buildTranslatePrompt('品牌名保留', 'ja', 'faithful')
  ];

  for (const text of cases) {
    assert.ok(text.length > 20);
    assert.doesNotMatch(text, BANNED_SUPPRESSION_RE, '禁止出现思考模型压制词：' + text);
  }

  // 幂等性校验
  const r = buildRemovePrompt('木地板', 'with_shadow');
  assert.equal(buildRemovePrompt(r, 'with_shadow'), r);
  const s = buildScenePrompt('海边', 'studio');
  assert.equal(buildScenePrompt(s, 'studio'), s);
  const g = buildGradePrompt('通透', 'cinema');
  assert.equal(buildGradePrompt(g, 'cinema'), g);
  const rl = buildRelightPrompt('逆光', 'rim', 'strong');
  assert.equal(buildRelightPrompt(rl, 'rim', 'strong'), rl);
  const rs = buildRestorePrompt('去折痕', 'scratch');
  assert.equal(buildRestorePrompt(rs, 'scratch'), rs);
  const tx = buildTextPrompt('NEW', 'keep_font');
  assert.equal(buildTextPrompt(tx, 'keep_font'), tx);
  const tr = buildTranslatePrompt('术语', 'ko', 'concise');
  assert.equal(buildTranslatePrompt(tr, 'ko', 'concise'), tr);
});

test('buildPresetToolPrompt 调度 7 个新工具并正确透传参数', () => {
  assert.match(buildPresetToolPrompt({ presetTool: 'remove', removeScope: 'with_shadow', prompt: '' }), /阴影/);
  assert.match(buildPresetToolPrompt({ presetTool: 'scene', sceneBlend: 'studio', prompt: '影棚桌面' }), /商业棚拍级换景/);
  assert.match(buildPresetToolPrompt({ presetTool: 'grade', gradeStyle: 'muted_gray', prompt: '' }), /高级灰质感调色/);
  assert.match(buildPresetToolPrompt({ presetTool: 'relight', relightDir: 'rim', relightStrength: 'strong', prompt: '' }), /逆光轮廓光/);
  assert.match(buildPresetToolPrompt({ presetTool: 'restore', restoreTask: 'glare', prompt: '' }), /去玻璃反光/);
  assert.match(buildPresetToolPrompt({ presetTool: 'text', textStyle: 'keep_font', prompt: 'OPEN' }), /OPEN/);
  assert.match(buildPresetToolPrompt({ presetTool: 'translate', translateLang: 'ja', translateLayout: 'concise', prompt: '' }), /日文/);
  assert.equal(buildPresetToolPrompt({ presetTool: 'unknown' }), null);
});

test('contract.validateJob 校验 7 个新入口参数、动态必填规则及非法值拒绝', () => {
  // 消除：选区编辑留空，不被 DEFAULT_FILL_PROMPT 污染
  const rem = validateJob({ operation: 'editMasked', image, mask, prompt: '', presetTool: 'remove', removeScope: 'with_shadow' });
  assert.equal(rem.presetTool, 'remove');
  assert.equal(rem.removeScope, 'with_shadow');
  assert.equal(rem.prompt, '');

  // 换景：无参考图时必填；有提示词时通过
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'scene', sceneBlend: 'natural' }), { code: 'PROMPT_REQUIRED' });
  const scn = validateJob({ operation: 'editWhole', image, prompt: '大理石桌', presetTool: 'scene', sceneBlend: 'bright', protectMask: mask });
  assert.equal(scn.sceneBlend, 'bright');
  assert.ok(scn.protectMask);

  // 调色：非 custom 允许留空；custom 且无参考图必填
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'grade', gradeStyle: 'clean_ecom' }).gradeStyle, 'clean_ecom');
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'grade', gradeStyle: 'custom' }), { code: 'PROMPT_REQUIRED' });

  // 重打光：custom 无参考图必填，其余可留空
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'relight', relightDir: 'window', relightStrength: 'strong' }).relightDir, 'window');
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'relight', relightDir: 'custom', relightStrength: 'medium' }), { code: 'PROMPT_REQUIRED' });

  // 修复：允许留空
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'restore', restoreTask: 'colorize' }).restoreTask, 'colorize');

  // 换字：目标文字必填
  assert.throws(() => validateJob({ operation: 'editMasked', image, mask, prompt: '', presetTool: 'text', textStyle: 'keep_font' }), { code: 'PROMPT_REQUIRED' });
  assert.equal(validateJob({ operation: 'editMasked', image, mask, prompt: 'HELLO', presetTool: 'text', textStyle: 'match_prompt' }).textStyle, 'match_prompt');

  // 翻译：custom 必填，其余可留空
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'translate', translateLang: 'en', translateLayout: 'fit_box' }).translateLayout, 'fit_box');
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'translate', translateLang: 'custom', translateLayout: 'concise' }), { code: 'PROMPT_REQUIRED' });

  // 非法参数与跨操作拦截
  assert.throws(() => validateJob({ operation: 'cutout', image, presetTool: 'remove' }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', presetTool: 'bad' }), { code: 'INVALID_PRESET_TOOL' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', presetTool: 'grade', gradeStyle: 'bad' }), { code: 'INVALID_TOOL_OPTION' });
});
