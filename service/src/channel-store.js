'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCredentialStore } = require('./credential-store');
const { problem } = require('./contract');
const { DEFAULT_ALLOWED_SIZES } = require('./providers/openai-compat');
const { isVertexBaseUrl } = require('./providers/vertex');

// 渠道配置：按「操作」分配渠道，不是全局只选一个。
//
//   editMasked / editWhole → Gemini   （openai 兼容协议 + Vertex 地址）
//   expand                → BFL      （只有它提供参数化 expand 端点）
//   generate              → 用户在面板里选 Gemini 或 BFL
//
// 之所以固定前两条路由：选区编辑要的是「语义理解 + 只要那一块」，扩图要的是
// 「按四边像素延展」的专用端点。换成通用指令式模型，这两件事都会退化成整幅重画。
//
// 存两半，各放各的地方：
//   - 非敏感字段 → %APPDATA%\Studio AI Image\channel.json
//   - API Key    → Windows 凭据管理器（Gemini 用 Studio.AiImg.ThirdParty，BFL 用 Studio.AiImg.BFL）
// Key 不落 json：这个文件用户随时会用记事本打开看。
//
// env 仍然有最高优先级：openai.env 里显式写了 STUDIO_PROVIDER，说明部署方锁定了
// Gemini 那条通道，面板改不动（只读回显）。

const OPENAI_ALIASES = new Set(['openai', 'openai-compat', 'compat', 'thirdparty', 'third-party']);
const CONFIG_VERSION = 2;

// 固定路由：不给用户选，因为换渠道一定更差。写在一处，服务端和面板读同一份。
//
// 溶图（2026-11-19 回退）不再是独立操作，它就是 editMasked，所以跟着这条路由走，
// 也跟随 STUDIO_ROUTE_EDIT_MASKED 的实验开关——「和选区编辑一样」包含路由这一层。
// 新增操作必须在这里登记：不登记的话 routeFor 会按 saved.generate 兜底，
// 静默走错渠道是这个项目最忌讳的失败方式。
const FIXED_ROUTES = { editMasked: 'gemini', editWhole: 'gemini', expand: 'bfl', upscale: 'gemini' };

// 溶图实验开关（临时）：STUDIO_ROUTE_EDIT_MASKED=bfl 让「选区编辑」改走 FLUX fill。
//
// 为什么不直接改上面那行常量：路由表被 8 个测试和面板视图同时断言，改常量会
// 把「试验状态」写进测试基线，忘了回退就会静默走错渠道——这个项目最怕的失败方式。
// 这里只在一处读 env，不设或写错值时行为与原来完全一致（非法值直接忽略，
// 拼错一个字母不该把选区编辑送去另一家）。
const ROUTE_OVERRIDES = (function readRouteOverrides() {
  const raw = String(process.env.STUDIO_ROUTE_EDIT_MASKED || '').trim().toLowerCase();
  return raw === 'bfl' || raw === 'gemini' ? { editMasked: raw } : {};
})();
// 允许用户选的只有文生图。
const GATED_ROUTES = new Set(['generate']);
const ROUTE_LABELS = { gemini: 'Gemini', bfl: 'FLUX' };

function dataDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'Studio AI Image');
}

function isOpenAiAlias(value) {
  return OPENAI_ALIASES.has(String(value || '').trim().toLowerCase());
}

// 渠道显示名称：面板顶部那一行左边显示的就是它。
// 只做两件事——去掉控制字符（换行会在单行胶囊里撑破布局）和截断，
// 不做「必须像名字」之类的校验：用户填「我的中转站」和填「ai.comfly」都合理。
const NAME_LIMIT = 24;
function cleanName(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_LIMIT);
}

// env 里的渠道配置。返回 null 表示「没配第三方」。
function fromEnv(env = process.env) {
  if (!isOpenAiAlias(env.STUDIO_PROVIDER)) return null;
  return {
    baseUrl: String(env.STUDIO_BASE_URL || '').trim(),
    apiKey: String(env.STUDIO_API_KEY || '').trim(),
    model: String(env.STUDIO_MODEL || '').trim() || 'gpt-image-1',
    name: cleanName(env.STUDIO_CHANNEL_NAME),
    allowedSizes: String(env.STUDIO_SIZES || '').split(',').map((item) => item.trim()).filter(Boolean),
    maxPixels: Number(env.STUDIO_MAX_PIXELS) > 0 ? Number(env.STUDIO_MAX_PIXELS) : undefined,
    sizeMode: String(env.STUDIO_SIZE_MODE || '').trim().toLowerCase() === 'tier' ? 'tier' : 'pixels',
    aspectRatio: String(env.STUDIO_ASPECT_RATIO || '').trim() || undefined,
    sizeParam: String(env.STUDIO_SIZE_PARAM || '').trim() || 'size',
    tierParam: String(env.STUDIO_TIER_PARAM || '').trim() || 'image_size'
  };
}

// 「想用第三方」和「不许面板改」是两件事，必须分开。
// start-openai.js 会自动补 STUDIO_PROVIDER，如果它同时意味着「锁定」，
// 那面板里的渠道设置永远改不动——这个坑很隐蔽。
function isLockFlag(env = process.env) {
  const value = String(env.STUDIO_LOCK_PROVIDER || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

// 旧配置（v1）：{ kind: 'aliyun'|'openai'|'bfl', openai: {...}, aliyun: {...}, bfl: {...} }
// 升到 v2：{ version: 2, generate: 'gemini'|'bfl', gemini: {...}, bfl: {...} }
//
// 旧 openai 块就是现在的 gemini 块（同一个凭据槽、同一套协议），直接搬。
// 旧 aliyun 块整块丢弃：业务空间 ID 在新结构里没有对应物，也没有渠道再用它。
// 旧 kind=aliyun 的用户升级后会看到「Gemini 未配置」，必须去设置页填一次——
// 这是有意为之：百炼已经不在选项里，静默换成任何别的渠道都会在第一次出图时才暴露。
function migrate(data) {
  if (!data || typeof data !== 'object') return { version: CONFIG_VERSION };
  if (Number(data.version) >= CONFIG_VERSION) return data;
  const next = { version: CONFIG_VERSION };
  const gemini = data.gemini && typeof data.gemini === 'object'
    ? data.gemini
    : (data.openai && typeof data.openai === 'object' ? data.openai : null);
  if (gemini) next.gemini = gemini;
  if (data.bfl && typeof data.bfl === 'object') next.bfl = data.bfl;
  next.generate = data.generate === 'bfl' || data.kind === 'bfl' ? 'bfl' : 'gemini';
  return next;
}

function createChannelStore({
  dir = dataDir(),
  gemini = createCredentialStore({ target: 'Studio.AiImg.ThirdParty' }),
  bfl = createCredentialStore({ target: 'Studio.AiImg.BFL' }),
  env = process.env
} = {}) {
  const file = path.join(dir, 'channel.json');
  const envConfig = fromEnv(env);
  const locked = envConfig && isLockFlag(env) ? envConfig : null;

  function readSaved() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      // 文件不存在是最常见的情况（首次使用），不吵；解析失败要说一声，
      // 否则用户改了 json 却不生效，会以为面板坏了。
      if (!error || error.code !== 'ENOENT') {
        process.stderr.write('[channel] 配置文件无法读取，按默认渠道处理：' + (error && error.code) + '\n');
      }
      return { version: CONFIG_VERSION };
    }
    const next = migrate(raw);
    // 迁移结果**落盘**：只在内存里换形状的话，磁盘上会一直留着 v1 的 aliyun 块，
    // 每次启动都要重新迁移一遍，而且用户打开 channel.json 会看到两条互相矛盾的结构。
    // 写失败不影响本次使用（目录只读、被占用都可能），静默跳过。
    if (next !== raw) {
      try { writeSaved(next); } catch { /* 只影响下次启动，不阻断 */ }
    }
    return next;
  }

  function writeSaved(data) {
    fs.mkdirSync(dir, { recursive: true });
    // 先写临时文件再改名：写到一半断电不会留下半截 json 把面板锁死。
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(temp, file);
  }

  // 凭据读失败（没配过、凭据库异常）不该让整个设置页崩掉，一律当「没有 Key」。
  async function readKey(store) {
    try {
      const value = await store.read();
      return value && typeof value.apiKey === 'string' && value.apiKey ? value : null;
    } catch {
      return null;
    }
  }

  // 某个操作该用哪个渠道。固定路由优先，其余按 saved.generate 走。
  function routeFor(operation, saved) {
    const key = String(operation || '');
    if (Object.prototype.hasOwnProperty.call(ROUTE_OVERRIDES, key)) return ROUTE_OVERRIDES[key];
    if (Object.prototype.hasOwnProperty.call(FIXED_ROUTES, key)) return FIXED_ROUTES[key];
    return saved && saved.generate === 'bfl' ? 'bfl' : 'gemini';
  }

  function geminiConfigOf(saved) {
    if (locked) return { ...locked, allowedSizes: locked.allowedSizes.length ? locked.allowedSizes : DEFAULT_ALLOWED_SIZES };
    const config = saved.gemini && typeof saved.gemini === 'object' ? saved.gemini : null;
    // 面板里还没存过渠道时，env 的配置当默认值用——但不锁定，用户随时能改。
    if (!config || (!config.baseUrl && !config.model)) {
      if (envConfig) return { ...envConfig, allowedSizes: envConfig.allowedSizes.length ? envConfig.allowedSizes : DEFAULT_ALLOWED_SIZES };
    }
    const source = config || {};
    return {
      baseUrl: String(source.baseUrl || ''),
      model: String(source.model || ''),
      name: cleanName(source.name),
      sizeMode: source.sizeMode === 'tier' ? 'tier' : 'pixels',
      maxPixels: Number(source.maxPixels) > 0 ? Number(source.maxPixels) : undefined,
      aspectRatio: String(source.aspectRatio || '').trim() || undefined,
      allowedSizes: DEFAULT_ALLOWED_SIZES,
      sizeParam: 'size',
      tierParam: 'image_size'
    };
  }

  function bflConfigOf(saved) {
    const config = saved.bfl && typeof saved.bfl === 'object' ? saved.bfl : {};
    return {
      baseUrl: String(config.baseUrl || '') || 'https://api.bfl.ai',
      model: String(config.model || ''),
      name: cleanName(config.name)
    };
  }

  // 取指定渠道的配置，**不看路由**。
  // 只有一种场景用它：扩图默认走 FLUX，但照片大到 FLUX 单次吃不下时要临时改走
  // Gemini（见 main.js 的 largeExpendFallback）——那不是改路由表，是这一次任务的
  // 兜底，所以不能按 routeFor 去问「expand 该用谁」，那只会拿回 FLUX。
  async function resolveChannel(name) {
    const saved = readSaved();
    const route = name === 'bfl' ? 'bfl' : 'gemini';
    if (route === 'bfl') {
      const credential = await readKey(bfl);
      return {
        kind: 'bfl',
        route: 'bfl',
        source: locked ? 'env' : 'panel',
        ...bflConfigOf(saved),
        apiKey: credential ? credential.apiKey : ''
      };
    }
    const credential = await readKey(gemini);
    return {
      kind: 'openai',
      route: 'gemini',
      source: locked ? 'env' : 'panel',
      ...geminiConfigOf(saved),
      apiKey: locked ? locked.apiKey : (credential ? credential.apiKey : '')
    };
  }

  // 服务端真正拿去建 provider 的配置（含明文 Key，只在进程内流转，不返回给面板）。
  // 必须带 operation：同一个面板里三个操作可能走两个不同渠道。
  async function resolve(operation) {
    return resolveChannel(routeFor(operation, readSaved()));
  }

  // 给面板看的安全视图：只有「有没有 Key」，没有 Key 本身。
  // 两个渠道块**一起返回**，面板切 tab 时才能立刻回填另一家已经存好的配置。
  async function describe() {
    const saved = readSaved();
    const [geminiCredential, bflCredential] = await Promise.all([readKey(gemini), readKey(bfl)]);
    const geminiConfig = geminiConfigOf(saved);
    const bflConfig = bflConfigOf(saved);
    return {
      version: CONFIG_VERSION,
      locked: Boolean(locked),
      lockedNote: locked ? 'Gemini 渠道已由 openai.env 的 STUDIO_LOCK_PROVIDER 固定，改这里不会生效。' : '',
      // 路由表原样回给面板，界面照着它显示「哪个操作用哪个渠道」，
      // 避免前端自己再写一份路由规则（两份规则一定会分叉）。
      routes: {
        editMasked: routeFor('editMasked', saved),
        editWhole: routeFor('editWhole', saved),
        expand: routeFor('expand', saved),
        upscale: routeFor('upscale', saved),
        generate: routeFor('generate', saved)
      },
      routeLabels: ROUTE_LABELS,
      gemini: {
        baseUrl: geminiConfig.baseUrl,
        // 面板按协议换模型预设：Vertex 的模型名和中转站的清单不是一回事，
        // 混在一起列会让人选到一个必然 404 的名字。
        protocol: isVertexBaseUrl(geminiConfig.baseUrl) ? 'vertex' : 'openai',
        model: geminiConfig.model,
        // 显示名称只影响顶部那一行怎么称呼这个渠道，不参与任何请求。
        name: geminiConfig.name,
        sizeMode: geminiConfig.sizeMode,
        maxPixels: geminiConfig.maxPixels || 0,
        hasKey: Boolean(locked ? locked.apiKey : geminiCredential)
      },
      bfl: {
        ...bflConfig,
        hasKey: Boolean(bflCredential)
      }
    };
  }

  // 测试连通用的「草稿」：拿面板里还没保存的值（可能连 Key 都是刚敲进去的）拼一份
  // 跟 resolve() 同形的配置。不写文件、不碰凭据库，测完就丢。
  // Key 留空时沿用已保存的那把——这样用户只改模型也能直接测，不用重填 Key。
  async function resolveDraft(input) {
    const payload = input && typeof input === 'object' ? input : {};
    // 兼容旧面板：kind 字段已不再参与路由，但老副本还会发它。
    const block = payload.block && typeof payload.block === 'object' ? payload.block : payload;
    const isBfl = payload.kind === 'bfl' || payload.channel === 'bfl';
    if (payload.kind && payload.kind !== 'openai' && payload.kind !== 'bfl') {
      throw problem('INVALID_CHANNEL', '这个渠道已经不再支持，请改用 Gemini 或 FLUX。');
    }
    // BFL 的地址可以不填（就一个官方域名），模型也可以不填（适配器有默认值）：
    // 这两个字段在 BFL 上不存在「选错就静默失效」的风险，没必要拿它们拦住测试。
    const baseUrl = String(block.baseUrl || '').trim() || (isBfl ? 'https://api.bfl.ai' : '');
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) throw problem('INVALID_CHANNEL', '服务地址需要以 http:// 或 https:// 开头。');
    const model = String(block.model || '').trim();
    const typed = String(block.apiKey || '').trim();
    const credential = typed ? null : await readKey(isBfl ? bfl : gemini);
    const apiKey = typed || (credential ? credential.apiKey : '');
    if (!apiKey) throw problem('INVALID_CHANNEL', '请先填写 API Key。');
    // Vertex Express Mode 的探针用的是内置的固定模型，跟用户选的生图模型无关，
    // 所以这种情况下不该拿「还没选模型」拦住连通测试——地址和 Key 先验了再说。
    if (!model && !isBfl && !isVertexBaseUrl(baseUrl)) throw problem('INVALID_CHANNEL', '请先选择模型。');
    return { kind: isBfl ? 'bfl' : 'openai', baseUrl, model, apiKey, sizeMode: block.sizeMode === 'tier' ? 'tier' : 'pixels' };
  }

  // 校验并保存 Gemini 那一块。允许只改地址/模型而不重填 Key。
  async function saveGemini(block, previous) {
    const before = previous && typeof previous === 'object' ? previous : {};
    const baseUrl = String(block.baseUrl || '').trim();
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) throw problem('INVALID_CHANNEL', '服务地址需要以 http:// 或 https:// 开头。');
    const model = String(block.model || '').trim();
    if (!model) throw problem('INVALID_CHANNEL', '请填写模型名称。');
    const apiKey = String(block.apiKey || '').trim();
    if (!apiKey && !(await readKey(gemini))) throw problem('INVALID_CHANNEL', '请填写 API Key。');
    if (apiKey) await gemini.save({ apiKey });
    return {
      baseUrl,
      model,
      // 留空就回落成默认的「Gemini」，所以空字符串照存，不写 undefined。
      name: cleanName(block.name),
      sizeMode: block.sizeMode === 'tier' ? 'tier' : 'pixels',
      // 面板没有「送图像素上限」这个字段。没传就沿用已保存的值，
      // 否则用户改一下模型就被悄悄重置成默认，大图被降采样还不报错。
      maxPixels: Number(block.maxPixels) > 0
        ? Math.round(Number(block.maxPixels))
        : (Number(before.maxPixels) > 0 ? Number(before.maxPixels) : 0),
      aspectRatio: String(block.aspectRatio || '').trim() || String(before.aspectRatio || '').trim()
    };
  }

  async function saveBfl(block) {
    // 地址可以留空：官方只有这一个域名，绝大多数人就是用它。
    const baseUrl = String(block.baseUrl || '').trim() || 'https://api.bfl.ai';
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) throw problem('INVALID_CHANNEL', '服务地址需要以 http:// 或 https:// 开头。');
    // 模型留空是允许的：适配器回落到内置默认（flux-pro-1.1）。
    // 第三方那条不能这样放过——地址留着、模型空着，请求会打到根本不存在的模型上。
    const model = String(block.model || '').trim();
    const apiKey = String(block.apiKey || '').trim();
    if (!apiKey && !(await readKey(bfl))) throw problem('INVALID_CHANNEL', '请填写 API Key。');
    if (apiKey) await bfl.save({ apiKey });
    return { baseUrl, model, name: cleanName(block.name) };
  }

  async function save(input) {
    const payload = input && typeof input === 'object' ? input : {};
    const saved = readSaved();
    // 文生图渠道：显式传了就用传的，没传保持原样。
    // 旧面板（只有 kind、没有 generate）保存 BFL 时视为「想全用 BFL」，把 generate 一起带过去。
    const pickedGenerate = payload.generate === 'bfl' ? 'bfl'
      : payload.generate === 'gemini' ? 'gemini'
        : (payload.kind === 'bfl' ? 'bfl' : (saved.generate === 'bfl' ? 'bfl' : 'gemini'));
    const next = {
      version: CONFIG_VERSION,
      // 只存「文生图用哪个」。其余两条是固定路由，写进配置只会让人以为能改。
      generate: pickedGenerate,
      gemini: saved.gemini || {},
      bfl: saved.bfl || {}
    };

    // 新形态：{ gemini: {...}, bfl: {...}, generate }
    const geminiBlock = payload.gemini && typeof payload.gemini === 'object' ? payload.gemini : null;
    const bflBlock = payload.bfl && typeof payload.bfl === 'object' ? payload.bfl : null;
    // 旧形态（尚未更新的面板副本）：{ kind, baseUrl, apiKey, model, ... }
    const legacyBlock = !geminiBlock && !bflBlock && payload.kind
      ? (payload.kind === 'bfl' ? { channel: 'bfl', block: payload } : { channel: 'gemini', block: payload })
      : null;

    if (payload.kind === 'aliyun' && !geminiBlock && !bflBlock) {
      throw problem('INVALID_CHANNEL', '百炼渠道已经移除，请改配 Gemini 或 FLUX。');
    }
    // env 锁定只针对 Gemini 那一块：只改 BFL 凭据或只切文生图路由时，
    // 不该被一起拦下——这两件事跟 STUDIO_PROVIDER 没有任何关系。
    if (locked && (geminiBlock || (legacyBlock && legacyBlock.channel === 'gemini'))) {
      throw problem('CHANNEL_LOCKED', 'Gemini 渠道由 openai.env 的 STUDIO_PROVIDER 固定，请改配置文件后重启服务。');
    }
    if (geminiBlock) next.gemini = await saveGemini(geminiBlock, saved.gemini);
    if (bflBlock) next.bfl = await saveBfl(bflBlock);
    if (legacyBlock && legacyBlock.channel === 'bfl') next.bfl = await saveBfl(legacyBlock.block);
    if (legacyBlock && legacyBlock.channel === 'gemini') next.gemini = await saveGemini(legacyBlock.block, saved.gemini);

    // 什么都没带时只改「文生图渠道」，不碰已有两块。
    writeSaved(next);
    return describe();
  }

  // 某个操作现在能不能真的发出去。server 在收任务时用它给出可执行的提示，
  // 而不是等到 providerFactory 里才抛一句「未配置」。
  async function readiness(operation) {
    const channel = await resolve(operation);
    const route = channel.route || (channel.kind === 'bfl' ? 'bfl' : 'gemini');
    if (route === 'bfl') {
      return channel.apiKey ? { ok: true, route, channel } : { ok: false, route, reason: '扩图走 FLUX 渠道，请先在设置页填写 BFL 的 API Key。' };
    }
    if (!channel.baseUrl) return { ok: false, route, reason: '这个操作走 Gemini 渠道，请先在设置页填写服务地址。' };
    if (!channel.apiKey) return { ok: false, route, reason: '这个操作走 Gemini 渠道，请先在设置页填写 API Key。' };
    if (!channel.model) return { ok: false, route, reason: '这个操作走 Gemini 渠道，请先在设置页选择模型。' };
    return { ok: true, route, channel };
  }

  return { resolve, resolveChannel, readiness, resolveDraft, describe, save, routeFor, file, locked: Boolean(locked) };
}

module.exports = {
  createChannelStore, fromEnv, isOpenAiAlias, dataDir, cleanName,
  OPENAI_ALIASES, FIXED_ROUTES, GATED_ROUTES, ROUTE_LABELS, CONFIG_VERSION, migrate
};
