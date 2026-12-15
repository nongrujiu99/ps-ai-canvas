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

  var builtin = {
    // 溶图高频场景预设（2026-12-15）：只保留最常用且不写死具体颜色的保真溶图模板，
    // 默认仍不自动填充（defaults.blend = ''），需要时从「光影模板」下拉一键选用。
    blend: [
      {
        id: 'scene-universal',
        label: '通用·光影融合',
        prompt: '按周围场景的主光方向与环境色温重塑产品的真实光影：统一受光面高光与背光面暗部过渡，'
          + '在产品与支撑物或周围物体的接触处画出扎实自然的接触阴影，并让产品边缘和底部染上真实的环境反光，彻底消除合成贴图感。'
      },
      {
        id: 'tabletop-contact',
        label: '桌面·接触阴影',
        prompt: '按周围环境光方向重塑产品明暗层次与色温：在产品底部与桌面接触处画出扎实自然的接触阴影与扩散软影，'
          + '并在产品下缘补充清晰的台面环境反光，消除悬浮贴图感。'
      },
      {
        id: 'handheld-soft',
        label: '手持·棚拍柔光',
        prompt: '按周围柔和棚拍光重新统一手部与产品的明暗与色温：提亮迎光面柔和反光，'
          + '明显压暗手指与产品接触缝隙及手掌内侧的接触阴影，让产品边缘染上自然环境光，消除贴图感。'
      },
      {
        id: 'handheld-side',
        label: '手持·自然侧光',
        prompt: '按画面主光方向重塑手和产品的立体光影：明确拉出受光面高光与背光面暗部过渡，'
          + '加深手指握持遮挡处和产品背光侧的真实投影，统一皮肤与产品的冷暖色温。'
      }
    ],
    edit: [
      {
        id: 'remove',
        label: '去除物体',
        // 措辞改过两次，三次都在同一张图同一个选区上实测过（2026-11-19，见日志）：
        //   ① "把选区里的物体完整去掉…"        → 把手换成了另一只手拿着别的东西；
        //   ② "把选区里的东西彻底移走，一块都不留…不要用新的物体或人物填补" → 完全没动；
        //   ③ 本条：只描述**目标状态**（这块应该只剩背景）→ 手和遥控器消失，纹理自然延续。
        // 结论：无 mask 的模型对"去掉某物"的指令要么重画一个类似的东西、要么干脆不动；
        // 说"这里应该是什么样"比说"把什么拿走"有效得多，所以模板按 ③ 写。
        prompt: '选区这块应该只剩背景：用周围背景的纹理、明暗和光斑把这整块补满，'
          + '纹理走向与四周连成一片，看不出补过的痕迹，不要保留任何物体或人的痕迹。'
      },
      {
        id: 'material',
        label: '替换材质',
        prompt: '把选区里物体的表面材质换掉：形状、轮廓和现有的光影关系保持不变，'
          + '只改变表面的质感与颜色，让新的材质和场景的光线对得上。'
      },
      {
        id: 'texture',
        label: '延续纹理',
        prompt: '只延续纹理：让选区内的纹理、颗粒和走向与紧邻的四周一致，'
          + '明暗和颜色维持现状，不改动构图和物体位置。'
      },
      {
        id: 'clean',
        label: '清理瑕疵',
        prompt: '清理选区里的污点、划痕和杂物，保留原有的纹理与光影，'
          + '被清理的位置和周围平滑过渡，不要留下模糊块。'
      }
    ]
  };

  // 每一类的默认模板。溶图**没有默认**：内置已经清空（2026-11-19），留空就该是
  // 空手写，不能凭空造一段文字塞给用户——那正是「预制内容」被取消掉的东西。
  // 选区编辑也没有默认：留空交给服务端「自然补全」，本来就是它的正常行为。
  var defaults = { blend: '', edit: '' };

  function store() {
    try { return typeof localStorage === 'undefined' ? null : localStorage; } catch (e) { return null; }
  }

  function emptyData() { return { version: 1, blend: [], edit: [] }; }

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
      return { version: 1, blend: normalize(data && data.blend), edit: normalize(data && data.edit) };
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

  return {
    storageKey: STORAGE_KEY,
    builtinFor: builtinFor,
    customFor: customFor,
    allFor: allFor,
    find: find,
    isCustom: isCustom,
    makeName: makeName,
    save: save,
    remove: remove,
    promptFor: promptFor,
    defaultId: function (kind) { return defaults[kind] || ''; },
    // 内置数据本身也暴露一下：测试要按类校验措辞结构。
    builtin: builtin
  };
});
