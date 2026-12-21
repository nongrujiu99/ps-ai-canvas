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
const { buildVariationPrompt, buildVariationFallbackPrompt } = require('../src/variation-prompt');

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
    buildTranslatePrompt('品牌名保留', 'ja', 'faithful'),
    buildVariationPrompt('', 'subtle', 'layout', { textMode: 'keep' }),
    buildVariationPrompt('', 'balanced', 'subject', { hasReference: true, textMode: 'strip' }),
    buildVariationPrompt('换成莫兰迪配色', 'creative', 'style', { textMode: 'keep' }),
    buildVariationPrompt('', 'creative', 'free', { textMode: 'strip' })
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
  const vr = buildVariationPrompt('加绿植', 'subtle', 'subject');
  assert.equal(buildVariationPrompt(vr, 'subtle', 'subject'), vr);
});

test('buildPresetToolPrompt 调度 7 个新工具并正确透传参数', () => {
  assert.match(buildPresetToolPrompt({ presetTool: 'remove', removeScope: 'with_shadow', prompt: '' }), /阴影/);
  assert.match(buildPresetToolPrompt({ presetTool: 'scene', sceneBlend: 'studio', prompt: '影棚桌面' }), /商业棚拍级换景/);
  assert.match(buildPresetToolPrompt({ presetTool: 'grade', gradeStyle: 'muted_gray', prompt: '' }), /高级灰质感调色/);
  assert.match(buildPresetToolPrompt({ presetTool: 'relight', relightDir: 'rim', relightStrength: 'strong', prompt: '' }), /逆光轮廓光/);
  assert.match(buildPresetToolPrompt({ presetTool: 'restore', restoreTask: 'glare', prompt: '' }), /去玻璃反光/);
  assert.match(buildPresetToolPrompt({ presetTool: 'text', textStyle: 'keep_font', prompt: 'OPEN' }), /OPEN/);
  assert.match(buildPresetToolPrompt({ presetTool: 'translate', translateLang: 'ja', translateLayout: 'concise', prompt: '' }), /日文/);
  assert.match(buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'subtle', variationKeep: 'layout', variationText: 'keep', prompt: '' }), /电商场景微改过重.*构图版式.*保留这些视觉内容/);
  assert.match(buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'creative', variationKeep: 'subject', variationText: 'strip', prompt: '' }), /电商场景同风重拍.*核心商品.*纯场景效果/);
  const multiPrompt = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'subtle', variationKeep: ['layout', 'subject', 'style'], variationText: 'strip', prompt: '' });
  const creativeStylePrompt = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'creative', variationKeep: ['layout', 'style'], variationText: 'strip', prompt: '' });
  const multiPortraitPrompt = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'balanced', variationKeep: ['subject', 'portrait'], variationText: 'keep', prompt: '' });
  const freeMultiPrompt = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'creative', variationKeep: [], variationText: 'strip', prompt: '' });
  assert.match(multiPrompt, /构图版式.*核心商品.*冷暖色温锚定原图.*全新模特/);
  assert.equal(/改变场地材质.*冷暖光线结构/.test(creativeStylePrompt), false, '重构·同风重拍 + 锁定色调时前缀不得写改变冷暖光线结构');
  assert.equal(/景别透视/.test(creativeStylePrompt), false, '锁定构图时前缀不得写改变景别透视');
  assert.match(creativeStylePrompt, /冷暖色温体系.*同色系全新场景大片/);
  assert.equal(/视觉高度一致/.test(multiPrompt), false, '多选未锁人像时即使搭配微改也不得写视觉高度一致压制换模特');
  assert.match(multiPortraitPrompt, /核心商品.*模特的面容神态.*同人出镜不变脸/);
  assert.match(freeMultiPrompt, /自由展开场景变化/);
  const noSubjectStrip = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'balanced', variationKeep: ['layout', 'style'], variationText: 'strip', hasReference: true, prompt: '' });
  assert.equal(/保留核心商品固有外观/.test(noSubjectStrip), false, '未锁商品 + 去除文字时不得私自偷塞保留商品外观');
  assert.match(noSubjectStrip, /可适度调整服饰搭配、道具细节或主体物件造型/);
  const refWithStyle = buildVariationPrompt('加雾气', 'balanced', ['layout', 'style'], { hasReference: true, textMode: 'keep' });
  const refNoStyle = buildVariationPrompt('加雾气', 'balanced', ['layout', 'subject'], { hasReference: true, textMode: 'keep' });
  assert.match(refWithStyle, /仅借鉴第 2 张参考图的环境陈设.*冷暖色温仍锚定第 1 张底图.*加雾气/);
  assert.match(refNoStyle, /参考第 2 张参考图的场景风格、材质与色彩氛围.*加雾气/);
  const portraitPrompt = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'balanced', variationKeep: 'portrait', variationText: 'strip', prompt: '' });
  const swapModelPrompt = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'creative', variationKeep: 'swap_model', variationText: 'strip', prompt: '' });
  const swapSubtlePrompt = buildPresetToolPrompt({ presetTool: 'variation', variationStrength: 'subtle', variationKeep: 'swap_model', variationText: 'strip', prompt: '' });
  const fallbackPrompt = buildVariationFallbackPrompt('浅蓝色光影', 'creative', ['layout', 'subject'], { textMode: 'strip' });
  assert.match(portraitPrompt, /模特的面容神态.*核心商品/);
  assert.match(swapModelPrompt, /核心商品.*全新.*模特/);
  assert.equal(/视觉高度一致|微调重构/.test(swapSubtlePrompt), false, '锁商品·换模特即便配微改·过查重也不得写视觉高度一致压制换脸');
  assert.match(swapSubtlePrompt, /脸型轮廓.*发型长短/);
  assert.match(fallbackPrompt, /浅蓝色光影/);
  for (const p of [multiPrompt, creativeStylePrompt, multiPortraitPrompt, portraitPrompt, swapModelPrompt, swapSubtlePrompt, fallbackPrompt]) {
    assert.equal(/移除|清除|擦除|文字|标题|Logo|人物|人体|皮肤/.test(p), false, '带人与去字提示词不得包含 451 敏感触发词: ' + p);
    assert.equal(BANNED_SUPPRESSION_RE.test(p), false, '不得含思考模型强否定词: ' + p);
  }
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

  // 同类生成：允许留空，透传变动幅度、固定维度、海报文字选项与可选保护选区/参考图
  const vr = validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationStrength: 'subtle', variationKeep: 'subject', variationText: 'strip', protectMask: mask, referenceImage: image, referenceRole: 'style' });
  assert.equal(vr.variationStrength, 'subtle');
  assert.equal(vr.variationKeep, 'subject');
  assert.equal(vr.variationText, 'strip');
  assert.ok(vr.protectMask);
  assert.equal(vr.referenceRole, 'style');
  assert.deepEqual(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationKeep: ['style', 'layout', 'style'] }).variationKeep, ['layout', 'style']);
  assert.deepEqual(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationKeep: [] }).variationKeep, []);
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationKeep: ['layout', 'bad'] }), { code: 'INVALID_TOOL_OPTION' });
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationKeep: 'portrait' }).variationKeep, 'portrait');
  assert.equal(validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationKeep: 'swap_model' }).variationKeep, 'swap_model');
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationStrength: 'bad' }), { code: 'INVALID_TOOL_OPTION' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationKeep: 'bad' }), { code: 'INVALID_TOOL_OPTION' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: '', presetTool: 'variation', variationText: 'bad' }), { code: 'INVALID_TOOL_OPTION' });

  // 非法参数与跨操作拦截
  assert.throws(() => validateJob({ operation: 'cutout', image, presetTool: 'remove' }), { code: 'UNSUPPORTED_OPTION' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', presetTool: 'bad' }), { code: 'INVALID_PRESET_TOOL' });
  assert.throws(() => validateJob({ operation: 'editWhole', image, prompt: 'x', presetTool: 'grade', gradeStyle: 'bad' }), { code: 'INVALID_TOOL_OPTION' });
});
