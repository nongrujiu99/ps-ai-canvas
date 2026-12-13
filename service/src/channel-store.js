'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCredentialStore } = require('./credential-store');
const { problem } = require('./contract');
const { DEFAULT_ALLOWED_SIZES } = require('./providers/openai-compat');
const { isVertexBaseUrl, isGeminiNativeBaseUrl, capsFor } = require('./providers/vertex');

// 渠道配置：按「操作」分配渠道，不是全局只选一个。
//
//   editMasked / editWhole → Gemini   （Gemini API / Vertex / OpenAI 兼容，按地址判）
//   upscale                → Gemini   （FLUX 没有「把图变细」的能力）
//   expand                 → BFL      （只有它提供参数化 expand 端点）
//
// v1.23 起文生图下线，所以「四个操作、四条固定路由」，面板里没有任何下拉。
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
const CONFIG_VERSION = 4;

// 固定路由：不给用户选，因为换渠道一定更差。写在一处，服务端和面板读同一份。
//
// 溶图（2026-11-19 回退）不再是独立操作，它就是 editMasked，所以跟着这条路由走，
// 也跟随 STUDIO_ROUTE_EDIT_MASKED 的实验开关——「和选区编辑一样」包含路由这一层。
// v1.23 起文生图下线，这张表就是**全部**路由：没有可切的键。未登记的操作现在直接
// 报错，不再按 saved.generate 猜一个——猜错就是静默送错渠道、还照常扣费。
// Wave 2 的两条也在 Gemini：抠图要透明底、拆层要多次改同一张图，FLUX 的
// fill/expand 两个端点都做不到（expand 只补四边，fill 要 mask 且不产出 alpha）。
const FIXED_ROUTES = {
  editMasked: 'gemini',
  editWhole: 'gemini',
  expand: 'bfl',
  upscale: 'gemini',
  cutout: 'gemini',
  decompose: 'gemini'
};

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

// 输出尺寸的拼法：像素（size="1024x1024"）与档位（image_size="4K" + aspect_ratio）。
//
// 这**不是**用户选项。旧面板里它跟着模型走（channel-view 的 MODELS 每项自带 sizeMode，
// 选中模型时顺手写进配置），所以「由模型名推导」与当年的行为是一一对应的。
// 面板删掉那个控件之后，再存一份就成了没人能改、却会改变请求形状的字段——
// 用户点一次保存就可能把它悄悄换掉，那是最难查的失败方式。
//
// 只有 STUDIO_SIZE_MODE 还能显式覆盖（给自建中转留一个逃生口）。
// 与面板那份模型清单一一对应：gemini-*-image（含 NB2/NB Pro）与 nano-banana 系用档位，
// gpt-image 一类只认像素 size。
const TIER_SIZED_MODEL = /nano-banana|^gemini-[\w.-]*-image/i;
function sizeModeFor(model, override) {
  const forced = String(override || '').trim().toLowerCase();
  if (forced === 'tier' || forced === 'pixels') return forced;
  return TIER_SIZED_MODEL.test(String(model || '').trim()) ? 'tier' : 'pixels';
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
    sizeMode: sizeModeFor(String(env.STUDIO_MODEL || '').trim(), env.STUDIO_SIZE_MODE),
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
// v2：{ version: 2, generate: 'gemini'|'bfl', gemini: {...}, bfl: {...} }
// v3：{ version: 3, gemini: {...}, bfl: {...} }          ← 删掉 generate
// v4：{ version: 4, gemini: {...}, bfl: {...} }          ← 删掉 gemini.sizeMode
//
// v3 删 `generate`（文生图下线，没人再读它）。v4 删 `sizeMode`：它本来就不是
// 用户选项，而是旧面板「选中模型时顺手写进去」的派生值（见 sizeModeFor）。
// 现在由模型名推导，配置里再存一份只会和模型名分叉。
//
// `bfl.model` 仍保留：BFL 探针把它当「用户填的模型名」回显。FLUX 的两个端点
// 都不读它，但它也不会反过来影响行为，删不删属于 cosmetic。
//
// v1 的搬运规则保留：旧 openai 块就是现在的 gemini 块（同一个凭据槽、同一套协议），
// 旧 aliyun 块整块丢弃（业务空间 ID 在新结构里没有对应物，也没有渠道再用它）。
// 旧 kind=aliyun 的用户升级后会看到「Gemini 未配置」，必须去设置页填一次——
// 这是有意为之：静默换成任何别的渠道都会在第一次出图时才暴露。
function migrate(data) {
  if (!data || typeof data !== 'object') return { version: CONFIG_VERSION };
  if (Number(data.version) >= CONFIG_VERSION) return data;
  const next = { version: CONFIG_VERSION };
  const gemini = data.gemini && typeof data.gemini === 'object'
    ? data.gemini
    : (data.openai && typeof data.openai === 'object' ? data.openai : null);
  if (gemini) {
    // v4：sizeMode 不再是配置项（由模型推导，见 sizeModeFor）。
    // 这里必须**克隆**再删：migrate 的返回值会落盘，直接改 data 会把调用方
    // 手里那份（以及 v1 的 openai 块）也一起改掉。
    next.gemini = { ...gemini };
    delete next.gemini.sizeMode;
  }
  if (data.bfl && typeof data.bfl === 'object') next.bfl = data.bfl;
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

  // 某个操作该用哪个渠道。路由表是唯一真值，没有兜底分支。
  // 未登记的 key 直接报错：以前会按 saved.generate 猜一个渠道，猜错就是
  // 「静默送到另一家、还照常扣费」，这是这个项目最怕的失败方式。
  function routeFor(operation) {
    const key = String(operation || '');
    if (Object.prototype.hasOwnProperty.call(ROUTE_OVERRIDES, key)) return ROUTE_OVERRIDES[key];
    if (Object.prototype.hasOwnProperty.call(FIXED_ROUTES, key)) return FIXED_ROUTES[key];
    throw problem('INVALID_OPERATION', '这个操作没有对应渠道：' + (key || '(未指定)'));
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
      sizeMode: sizeModeFor(source.model, null),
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
    return resolveChannel(routeFor(operation));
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
      // 路由表**从 FIXED_ROUTES 派生**，不在这里再抄一遍。曾经手抄四条，T12 给
      // FIXED_ROUTES 加了 cutout / decompose 却漏了这里，于是 describe() 少两条；
      // 面板那句「缺键就按 gemini」恰好蒙对（这两条本来就走 gemini），所以没报错。
      // 蒙对不是设计——派生之后，加操作不用再记得改两处。
      routes: Object.keys(FIXED_ROUTES).reduce(function (acc, key) {
        acc[key] = routeFor(key);
        return acc;
      }, {}),
      routeLabels: ROUTE_LABELS,
      gemini: {
        baseUrl: geminiConfig.baseUrl,
        // 面板按协议换模型预设、并在设置页组标题旁显示一枚协议徽章。
        // 三值必须分开：generativelanguage 走 /v1beta/models/{id}，aiplatform 走
        // /v1/publishers/google/models/{id}，中转站走 OpenAI 兼容 /images/edits。
        // 以前 generativelanguage 也被算成 vertex（两者共同的地址判定），结果是
        // 设置页写着 Vertex、实际打的是 Gemini API——徽章必须说真话，所以这里先判 native。
        protocol: isGeminiNativeBaseUrl(geminiConfig.baseUrl)
          ? 'native'
          : (isVertexBaseUrl(geminiConfig.baseUrl) ? 'vertex' : 'openai'),
        model: geminiConfig.model,
        // 能力表原样透出，面板据此决定「哪句话可以说」。唯一真值是 providers/vertex.js
        // 的 MODEL_CAPS（按 model id 判定），这里不重复判定、也不让面板去猜模型名——
        // 猜错过一次：面板写死「构图、文字与 LOGO 保持不变，只补纹理」，而那只是
        // Nano Banana 3 的能力；换成 gemini-3-pro-image 时实际走「补画布 + 提示词重绘」，
        // 提示条就在说谎，用户按「文字不变」验收却拿到一张 LOGO 被重画的图。
        caps: capsFor(geminiConfig.model),
        // 显示名称只影响顶部那一行怎么称呼这个渠道，不参与任何请求。
        name: geminiConfig.name,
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
    return { kind: isBfl ? 'bfl' : 'openai', baseUrl, model, apiKey, sizeMode: sizeModeFor(model, null) };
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
      // 尺寸拼法不存：它由模型推导（sizeModeFor），存一份只会和模型名分叉。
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
    // v3 起配置里只剩两块凭据：路由全部固定，没有任何「选哪个渠道」的字段可存。
    const next = {
      version: CONFIG_VERSION,
      gemini: saved.gemini || {},
      bfl: saved.bfl || {}
    };

    // 新形态：{ gemini: {...}, bfl: {...} }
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
  OPENAI_ALIASES, FIXED_ROUTES, ROUTE_LABELS, CONFIG_VERSION, migrate
};
