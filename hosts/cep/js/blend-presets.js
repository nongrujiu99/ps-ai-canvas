/* 提示词模板仓库（2026-11-19 支持自定义）
 *
 * 溶图不是独立操作：它和「选区编辑」走完全相同的链路（选区 + 一圈上下文 →
 * 渠道出图 → 按选区贴回）。区别只有**送出去的提示词**，所以这里只放提示词。
 *
 * 两类模板：
 *   blend（溶图）—— **没有内置**（2026-11-19 用户要求取消所有预制内容）。
 *     曾经按光位写了六条（接触阴影 / 强投影 / 柔光漫射 / 逆光轮廓 / 窗边侧光 /
 *     亮面倒影），实测结论是「通用模板给不出对的东西」：图本身光影已经完整时，
 *     选了等于白跑；台面是哑光木桌时，「亮面倒影」照样会画出一块淡影——
 *     模型不判断场景适不适用。所以内置全部删除，只留用户自己存的那几条。
 *   edit（选区编辑）—— 四条局部重绘里最常用的动作（去物 / 换材质 / 延续纹理 /
 *     清理瑕疵）。它不写光影，因为选区编辑的语义就是「改选区内那一块」。
 *
 * 模板只是起点：选中后文本填进描述框，用户还能继续改。
 * 溶图既没有内置也没有默认模板，描述框留空就是不送提示词——这时服务端会按
 * 「自然补全选中区域」兜底，那对溶图基本等于没做，所以这一栏要靠自己写。
 *
 * 自定义模板存在本机 localStorage（CEP 与 UXP 各存各的，不互通）：
 *   { version:1, blend:[{id,name,prompt}], edit:[...] }
 * 只存自定义，内置不写入——内置升级（比如又加一条光位）之后用户不用重新存。
 *
 * 两份副本必须字节一致：hosts/shared/blend-presets.js 是唯一源，
 * hosts/cep/js/ 与 hosts/uxp/src/ 下的是副本（见 panel-parity 测试）。
 */
(function (root, factory) {
  var presets = factory();
  // 两个出口**都要走**，不能写成 if/else（2026-11-19 踩过）：
  // CEP 开了 --enable-nodejs，页面里存在 module，写 else 的话全局拿不到
  // StudioBlendPresets，初始化直接 return，下拉是空的（不报错）。
  // UXP 走 require 读 module.exports。panel.js / channel-view.js 也是这样双写的。
  if (typeof module === 'object' && module.exports) module.exports = presets;
  root.StudioBlendPresets = presets;
})(this, function () {
  'use strict';

  var STORAGE_KEY = 'studio-ai-image.presets.v1';

  var CATEGORIES = ['blend', 'edit', 'retouch', 'portrait', 'scene'];

  var builtin = {
    // 均不预置任何模板，只保留用户自定义模板。
    blend: [],
    edit: [],
    retouch: [],
    portrait: [],
    scene: []
  };

  var defaults = { blend: '', edit: '', retouch: '', portrait: '', scene: '' };

  function store() {
    try { return typeof localStorage === 'undefined' ? null : localStorage; } catch (e) { return null; }
  }

  function emptyData() {
    return { version: 1, blend: [], edit: [], retouch: [], portrait: [], scene: [] };
  }

  // 外部数据一律当不可信：localStorage 里可能是旧结构、手改过的 JSON、甚至半个字符串。
  // 坏一条就丢一条，不能因为它整块模板消失。
  function normalize(list) {
    var out = [];
    if (!list || typeof list.length !== 'number') return out;
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item.prompt !== 'string' || !item.prompt) continue;
      out.push({
        id: String(item.id || ('u' + i)),
        name: String(item.name || '我的模板'),
        prompt: item.prompt
      });
    }
    return out;
  }

  function readAll() {
    var s = store();
    var raw = s && s.getItem(STORAGE_KEY);
    if (!raw) return emptyData();
    try {
      var data = JSON.parse(raw);
      var out = emptyData();
      for (var i = 0; i < CATEGORIES.length; i++) {
        var k = CATEGORIES[i];
        out[k] = normalize(data && data[k]);
      }
      return out;
    } catch (e) {
      return emptyData();
    }
  }

  function writeAll(data) {
    var s = store();
    if (!s) return false;
    try { s.setItem(STORAGE_KEY, JSON.stringify(data)); return true; } catch (e) { return false; }
  }

  function builtinFor(kind) { return (builtin[kind] || []).slice(); }

  function customFor(kind) { return readAll()[kind] || []; }

  function allFor(kind) { return builtinFor(kind).concat(customFor(kind)); }

  function find(kind, id) {
    var list = allFor(kind);
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function isCustom(kind, id) {
    if (!id) return false;
    var list = customFor(kind);
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return true;
    return false;
  }

  // 名字从提示词里取：取第一个句子（到第一个标点为止），最多 10 个字。
  // 10 而不是 8：「把选区里的水印去掉」正好 9 个字，截到 8 会变成「…水印去」，
  // 看起来像个错字。10 个字在 280px 的下拉里放得下（v1.21 起不再追加后缀）。
  function makeName(prompt) {
    var text = String(prompt || '').replace(/\s+/g, ' ').trim();
    var cut = text.search(/[，。、；：！？,.;:!?]/);
    if (cut > 0) text = text.slice(0, cut);
    // 只留汉字、字母、数字：括号引号这类混进名字里很难看。
    var name = text.replace(/[^0-9A-Za-z\u4e00-\u9fa5]/g, '');
    return name.slice(0, 10) || '我的模板';
  }

  function save(kind, text) {
    var prompt = String(text || '').trim();
    if (!prompt || !builtin.hasOwnProperty(kind)) return null;
    var data = readAll();
    var item = {
      id: 'u' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36),
      name: makeName(prompt),
      prompt: prompt
    };
    data[kind] = (data[kind] || []).concat([item]);
    // 写不进去就当失败：返回成功会让用户以为存住了，下次打开面板就没了。
    if (!writeAll(data)) return null;
    return item;
  }

  function remove(kind, id) {
    if (!isCustom(kind, id)) return false;
    var data = readAll();
    var rest = [];
    for (var i = 0; i < data[kind].length; i++) {
      if (data[kind][i].id !== id) rest.push(data[kind][i]);
    }
    data[kind] = rest;
    return writeAll(data);
  }

  function promptFor(kind, id) {
    var hit = find(kind, id);
    if (hit) return hit.prompt;
    // 找不到就回落该类的默认模板；两类都没有默认，所以这里通常返回空串。
    // 返回空串是安全的：面板只在「选中了某条模板」时才拿它覆盖描述框，
    // 空 id（「不使用模板」）根本不会走到这个函数。
    var fallback = defaults[kind] ? find(kind, defaults[kind]) : null;
    return fallback ? fallback.prompt : '';
  }

  function exportAll() {
    return JSON.stringify({
      version: 1,
      exportedAt: new Date().toISOString(),
      templates: readAll()
    }, null, 2);
  }

  function importJson(raw, options) {
    var opts = options || {};
    var merge = opts.merge !== false;
    var parsed;
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    var src = parsed.templates && typeof parsed.templates === 'object' ? parsed.templates : parsed;
    var base = merge ? readAll() : emptyData();
    var imported = 0;
    var total = 0;
    for (var i = 0; i < CATEGORIES.length; i++) {
      var k = CATEGORIES[i];
      var incoming = normalize(src[k]);
      var existing = base[k] || [];
      var seen = {};
      for (var e = 0; e < existing.length; e++) seen[existing[e].prompt] = true;
      for (var j = 0; j < incoming.length; j++) {
        var item = incoming[j];
        if (seen[item.prompt]) continue;
        seen[item.prompt] = true;
        existing.push({
          id: 'u' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36),
          name: item.name || makeName(item.prompt),
          prompt: item.prompt
        });
        imported++;
      }
      base[k] = existing;
      total += existing.length;
    }
    if (!writeAll(base)) return null;
    return { imported: imported, total: total };
  }

  return {
    storageKey: STORAGE_KEY,
    categories: CATEGORIES.slice(),
    builtinFor: builtinFor,
    customFor: customFor,
    allFor: allFor,
    find: find,
    isCustom: isCustom,
    makeName: makeName,
    save: save,
    remove: remove,
    promptFor: promptFor,
    exportAll: exportAll,
    importJson: importJson,
    defaultId: function (kind) { return defaults[kind] || ''; },
    // 内置数据本身也暴露一下：测试要按类校验措辞结构。
    builtin: builtin
  };
});
