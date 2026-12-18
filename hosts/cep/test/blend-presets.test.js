const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 用内存里的假 localStorage 顶掉真的：CEP 与 UXP 存的都是本机浏览器存储，
// 测试只关心「写进去能不能读回来」「坏数据会不会连累内置模板」。
function memoryStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    clear() { map.clear(); }
  };
}

global.localStorage = memoryStorage();
const presets = require('../js/blend-presets');
const reset = () => global.localStorage.clear();

// 模板本身就是功能：选区编辑唯一的可选参数是这段提示词。这几条守的是「模板不能退化成
// 一句空话」——内容一旦被删成「优化画面」，模型会什么都不做，用户的原话是「跑了没效果」。
// 溶图这边相反：内置已经全部删除（2026-11-19 用户要求），所以第一条改成守「确实一条不剩」。

test('溶图与选区编辑均不预置任何模板（内置全清空，只保留自定义模板）', () => {
  assert.equal(presets.builtinFor('blend').length, 0, '溶图不应有预制模板');
  assert.equal(presets.builtinFor('edit').length, 0, '选区编辑不应有预制模板');
  assert.equal(presets.defaultId('blend'), '', '溶图没有默认 id');
  assert.equal(presets.defaultId('edit'), '', '编辑没有默认 id');
  assert.equal(presets.promptFor('blend', 'scene-universal'), '', '已删掉的溶图预制 id 不能复活');
  assert.equal(presets.promptFor('edit', 'remove'), '', '已删掉的编辑预制 id 不能复活');
  assert.equal(presets.promptFor('blend', ''), '', '「不使用模板」必须是空');
  assert.equal(presets.promptFor('edit', ''), '', '「不使用模板」必须是空');
});

test('保存自定义模板：命名取第一句，能原样读回来', () => {
  reset();
  const text = '  午后窗边的侧光，暖色调，产品下方留一点柔和的影子。  ';
  const item = presets.save('blend', text);
  assert.ok(item, '保存失败');
  assert.equal(item.prompt, text.trim(), '存进去的文字不能被改写');
  assert.equal(item.name, '午后窗边的侧光', '名字取第一个标点前的 8 字以内');
  assert.equal(presets.promptFor('blend', item.id), text.trim());
  assert.equal(presets.isCustom('blend', item.id), true);
  assert.equal(presets.customFor('blend').length, 1);
});

test('自定义模板的名字不会被截成半个词', () => {
  // 「把选区里的水印去掉」正好 9 个字：截到 8 就变成「…水印去」，看着像错字。
  assert.equal(presets.makeName('把选区里的水印去掉，保留纸张纹理。'), '把选区里的水印去掉');
  assert.equal(presets.makeName('没有标点的一条很长的提示词'), '没有标点的一条很长的');
  assert.equal(presets.makeName('！'), '我的模板', '全是标点时给一个兜底名字');
});

test('删除只对自定义模板生效，内置和空 id 都删不掉', () => {
  reset();
  const item = presets.save('edit', '把选区里的杯子换成白色陶瓷花瓶');
  assert.equal(presets.remove('edit', 'remove'), false, '内置模板不该被删');
  assert.equal(presets.remove('edit', ''), false, '空 id 不该被当成模板');
  assert.equal(presets.isCustom('edit', item.id), true, '删内置的尝试不能连累自定义项');
  assert.equal(presets.remove('edit', item.id), true);
  assert.equal(presets.customFor('edit').length, 0);
});

test('两类模板互不串台', () => {
  reset();
  presets.save('blend', '窗边的侧光落在桌面上，影子朝背光一侧。');
  assert.equal(presets.customFor('edit').length, 0, '溶图的模板不该出现在选区编辑里');
  presets.save('edit', '把选区里的文字去掉，保留底纹。');
  assert.equal(presets.customFor('blend').length, 1);
  assert.equal(presets.customFor('edit').length, 1);
});

test('promptFor：选中的自定义按原样返回，未知或已删除 id 返回空', () => {
  reset();
  const mine = presets.save('blend', '午后左侧窗光，产品下方一层柔和接触阴影。');
  assert.equal(presets.promptFor('blend', mine.id), mine.prompt, '自己存的模板必须能原样取回');
  const editMine = presets.save('edit', '移除选区中手里的物品，自然填充，手的姿势保持不变');
  assert.equal(presets.promptFor('edit', editMine.id), editMine.prompt);
  // 两类都没有预制和默认模板：未知 id / 空 id 一律返回空串，面板就不会用它覆盖描述框。
  assert.equal(presets.promptFor('blend', 'nope'), '');
  assert.equal(presets.promptFor('edit', 'clean'), '');
  assert.equal(presets.promptFor('edit', 'nope'), '');
});

test('存不进去时返回 null，不假装成功', () => {
  const real = global.localStorage;
  global.localStorage = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
  try {
    assert.equal(presets.save('blend', '一句测试用的提示词'), null);
  } finally {
    global.localStorage = real;
  }
});

test('坏掉的本地数据只丢坏的那条，有效自定义模板照常可用', () => {
  reset();
  global.localStorage.setItem(presets.storageKey, '{不是 json');
  assert.equal(presets.customFor('blend').length, 0);
  assert.equal(presets.builtinFor('edit').length, 0);

  global.localStorage.setItem(presets.storageKey, JSON.stringify({
    blend: [{ name: '没有 prompt' }, null, { id: 'ok', name: '好的', prompt: '留着' }]
  }));
  const list = presets.customFor('blend');
  assert.equal(list.length, 1, '缺 prompt 的条目要被丢掉，不能整块消失');
  assert.equal(list[0].prompt, '留着');
});

// 2026-11-19 的 bug：UMD 写成 if/else，CEP 开了 --enable-nodejs 之后页面里有 module，
// 走 if 分支就不写全局了 —— 面板拿不到 StudioBlendPresets，下拉是空的（截图里就是一条空框）。
// 所以两个出口必须**同时**写，这里用 vm 把两种环境都造出来。
const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'blend-presets.js'), 'utf8');

test('存在 module 时，全局和 CommonJS 两个出口都要有（CEP 的 --enable-nodejs）', () => {
  const cep = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(source, cep);
  assert.equal(typeof cep.StudioBlendPresets, 'object', 'CEP 里拿不到全局就成了空下拉');
  assert.equal(typeof cep.StudioBlendPresets.promptFor, 'function');
  assert.equal(typeof cep.module.exports.promptFor, 'function', 'UXP 走的是这条出口');
});

test('没有 module 时也能挂到全局（普通浏览器 / 预览页）', () => {
  const browser = {};
  vm.runInNewContext(source, browser);
  assert.equal(typeof browser.StudioBlendPresets, 'object');
  assert.equal(browser.StudioBlendPresets.builtinFor('edit').length, presets.builtinFor('edit').length);
});

test('支持 5 类模板（blend/edit/retouch/portrait/scene）及 JSON 导出合并导入去重', () => {
  reset();
  assert.deepEqual(presets.categories, ['blend', 'edit', 'retouch', 'portrait', 'scene']);
  const a = presets.save('retouch', '玻璃瓶身去反光，高光细腻');
  const b = presets.save('portrait', '商业人像保留肤理');
  const c = presets.save('scene', '法式大理石台面自然光');
  assert.ok(a && b && c);
  const exported = presets.exportAll();
  const parsed = JSON.parse(exported);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.templates.retouch.length, 1);
  assert.equal(parsed.templates.scene[0].prompt, '法式大理石台面自然光');

  // 合并导入：重复项自动去重，新增项写入
  const res = presets.importJson(JSON.stringify({
    templates: {
      retouch: [{ name: '重复', prompt: '玻璃瓶身去反光，高光细腻' }, { name: '新精修', prompt: '金属拉丝质感增强' }],
      scene: [{ name: '新场景', prompt: '木质咖啡桌晨光' }]
    }
  }));
  assert.equal(res.imported, 2);
  assert.equal(presets.customFor('retouch').length, 2);
  assert.equal(presets.customFor('scene').length, 2);
  assert.equal(presets.importJson('{bad json'), null);
});
