'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCredentialStore } = require('./credential-store');
const { problem } = require('./contract');
const { DEFAULT_ALLOWED_SIZES } = require('./providers/openai-compat');
const { isVertexBaseUrl, isGeminiNativeBaseUrl, capsFor } = require('./providers/vertex');

// 渠道配置：按「操作」分配渠道引擎，同时支持多个独立 Gemini / 第三方渠道共存。
//
//   editMasked / editWhole / upscale / cutout / decompose → 当前选中的图像渠道与模型
//   expand (≤3MP)                                         → BFL (FLUX)
//   expand (>3MP)                                         → 自动借道当前选中的图像渠道与模型
//
// 存两半，各放各的地方：
//   - 非敏感字段 → %APPDATA%\Studio AI Image\channel.json (v5: channels[], activeChannelId, activeModel, bfl)
//   - API Key    → Windows 凭据管理器（每个渠道独立槽位 Studio.AiImg.Ch.<id>；迁移自旧版的 default 沿用 Studio.AiImg.ThirdParty；BFL 用 Studio.AiImg.BFL）
// Key 不落 json：这个文件用户随时会用记事本打开看。

const OPENAI_ALIASES = new Set(['openai', 'openai-compat', 'compat', 'thirdparty', 'third-party']);
const VALID_PROTOCOLS = new Set(['auto', 'native', 'openai', 'chat', 'vertex']);
const CONFIG_VERSION = 5;

const FIXED_ROUTES = {
  editMasked: 'gemini',
  editWhole: 'gemini',
  expand: 'bfl',
  upscale: 'gemini',
  cutout: 'gemini',
  decompose: 'gemini',
  extractText: 'gemini'
};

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

const NAME_LIMIT = 24;
function cleanName(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_LIMIT);
}

function cleanProtocol(value) {
  const p = String(value || 'auto').trim().toLowerCase();
  return VALID_PROTOCOLS.has(p) ? p : 'auto';
}

function effectiveProtocol(baseUrl, protocol) {
  const p = cleanProtocol(protocol);
  if (p !== 'auto') return p;
  if (isGeminiNativeBaseUrl(baseUrl)) return 'native';
  if (isVertexBaseUrl(baseUrl)) return 'vertex';
  return 'openai';
}

// 协议感知的能力真值：仅原生 v1beta 与 Vertex AI 走 vertex.js，才具备思考质量档（thinking）、
// 原生二进制遮罩、直通超分与透明底能力；OpenAI 通用（images / chat）走 openai-compat.js，
// 不具备上述原生能力，避免在 OpenAI 通用渠道下选中 NB3 时仍误报支持质量档或超分。
const OPENAI_COMPAT_CAPS = { mask: false, upscale: false, transparent: false, thinking: false, seed: true };
function capsForRoute(model, protocol) {
  if (protocol === 'native' || protocol === 'vertex') return capsFor(model);
  return { ...OPENAI_COMPAT_CAPS };
}

// 旧版预设曾写入裸名 gpt-image-2.6 / gpt-image-2.5，中转站高质量精修档实际模型 ID 为 -sunburst 变体；
// 归一化让老配置无需重配即可命中高质量档，手动添加的其他变体（如 -flare）原样保留。
const LEGACY_MODEL_ALIASES = {
  'gpt-image-2.6': 'gpt-image-2.6-sunburst',
  'gpt-image-2.5': 'gpt-image-2.5-sunburst'
};

function canonicalModelId(id) {
  const s = String(id || '').trim();
  if (!s) return '';
  return LEGACY_MODEL_ALIASES[s.toLowerCase()] || s;
}

function cleanModels(list, fallbackModel) {
  const seen = new Set();
  const out = [];
  const raw = Array.isArray(list) ? list : (fallbackModel ? [fallbackModel] : []);
  for (const item of raw) {
    const id = canonicalModelId(item);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function makeChannelId(name) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return (slug ? slug + '-' : 'ch-') + rand;
}

function credTargetFor(channelId, storedTarget) {
  if (storedTarget && typeof storedTarget === 'string') return storedTarget;
  if (channelId === 'default') return 'Studio.AiImg.ThirdParty';
  const safe = String(channelId || 'ch').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  return 'Studio.AiImg.Ch.' + safe;
}

const TIER_SIZED_MODEL = /nano-banana|^gemini-[\w.-]*-image/i;
function sizeModeFor(model, override) {
  const forced = String(override || '').trim().toLowerCase();
  if (forced === 'tier' || forced === 'pixels') return forced;
  return TIER_SIZED_MODEL.test(String(model || '').trim()) ? 'tier' : 'pixels';
}

function fromEnv(env = process.env) {
  if (!isOpenAiAlias(env.STUDIO_PROVIDER)) return null;
  return {
    baseUrl: String(env.STUDIO_BASE_URL || '').trim(),
    apiKey: String(env.STUDIO_API_KEY || '').trim(),
    model: String(env.STUDIO_MODEL || '').trim() || 'gpt-image-1',
    name: cleanName(env.STUDIO_CHANNEL_NAME),
    protocol: cleanProtocol(env.STUDIO_PROTOCOL || 'auto'),
    allowedSizes: String(env.STUDIO_SIZES || '').split(',').map((item) => item.trim()).filter(Boolean),
    maxPixels: Number(env.STUDIO_MAX_PIXELS) > 0 ? Number(env.STUDIO_MAX_PIXELS) : undefined,
    sizeMode: sizeModeFor(String(env.STUDIO_MODEL || '').trim(), env.STUDIO_SIZE_MODE),
    aspectRatio: String(env.STUDIO_ASPECT_RATIO || '').trim() || undefined,
    sizeParam: String(env.STUDIO_SIZE_PARAM || '').trim() || 'size',
    tierParam: String(env.STUDIO_TIER_PARAM || '').trim() || 'image_size'
  };
}

function isLockFlag(env = process.env) {
  const value = String(env.STUDIO_LOCK_PROVIDER || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

// 历史迁移：
// v1: { kind, openai, aliyun, bfl }
// v2: { version: 2, generate, gemini, bfl }
// v3: { version: 3, gemini, bfl }
// v4: { version: 4, gemini, bfl }
// v5: { version: 5, channels: [...], activeChannelId, activeModel, bfl }
function migrate(data) {
  if (!data || typeof data !== 'object') {
    return { version: CONFIG_VERSION, channels: [], activeChannelId: '', activeModel: '' };
  }
  if (Number(data.version) >= CONFIG_VERSION && Array.isArray(data.channels)) {
    return data;
  }
  const next = {
    version: CONFIG_VERSION,
    channels: [],
    activeChannelId: '',
    activeModel: ''
  };
  const gemini = data.gemini && typeof data.gemini === 'object'
    ? data.gemini
    : (data.openai && typeof data.openai === 'object' ? data.openai : null);
  if (gemini && (gemini.baseUrl || gemini.model || gemini.name)) {
    const models = cleanModels(gemini.models, gemini.model);
    const ch = {
      id: 'default',
      name: cleanName(gemini.name) || 'Gemini',
      baseUrl: String(gemini.baseUrl || '').trim(),
      protocol: cleanProtocol(gemini.protocol || 'auto'),
      models,
      maxPixels: Number(gemini.maxPixels) > 0 ? Math.round(Number(gemini.maxPixels)) : 0,
      aspectRatio: String(gemini.aspectRatio || '').trim(),
      credTarget: 'Studio.AiImg.ThirdParty'
    };
    next.channels.push(ch);
    next.activeChannelId = ch.id;
    next.activeModel = models[0] || '';
  }
  if (data.bfl && typeof data.bfl === 'object') next.bfl = { ...data.bfl };
  return next;
}

function createChannelStore({
  dir = dataDir(),
  gemini = createCredentialStore({ target: 'Studio.AiImg.ThirdParty' }),
  bfl = createCredentialStore({ target: 'Studio.AiImg.BFL' }),
  credentialFactory = (target) => createCredentialStore({ target }),
  env = process.env
} = {}) {
  const file = path.join(dir, 'channel.json');
  const envConfig = fromEnv(env);
  const locked = envConfig && isLockFlag(env) ? envConfig : null;
  const credCache = new Map();
  // 进程内凭据缓存：读 Windows 凭据管理器每次要拉起一次 powershell.exe（~500ms），
  // 切模型/切渠道/打开设置页根本没改 Key，缓存读结果并在 saveKey/clearKey 时同步更新，
  // 把切换耗时从 ~1 秒降到毫秒级。
  const keyValueCache = new WeakMap();

  function credStoreFor(channel) {
    const target = credTargetFor(channel && channel.id, channel && channel.credTarget);
    if (target === 'Studio.AiImg.ThirdParty') return gemini;
    if (!credCache.has(target)) credCache.set(target, credentialFactory(target));
    return credCache.get(target);
  }

  function readSaved() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        process.stderr.write('[channel] 配置文件无法读取，按默认渠道处理：' + (error && error.code) + '\n');
      }
      return { version: CONFIG_VERSION, channels: [], activeChannelId: '', activeModel: '' };
    }
    const next = migrate(raw);
    if (next !== raw) {
      try { writeSaved(next); } catch { /* 只影响下次启动，不阻断 */ }
    }
    return next;
  }

  function writeSaved(data) {
    fs.mkdirSync(dir, { recursive: true });
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(temp, file);
  }

  async function readKey(store) {
    if (keyValueCache.has(store)) return keyValueCache.get(store);
    try {
      const value = await store.read();
      const hit = value && typeof value.apiKey === 'string' && value.apiKey ? value : null;
      keyValueCache.set(store, hit);
      return hit;
    } catch {
      return null;
    }
  }

  async function saveKey(store, apiKey) {
    await store.save({ apiKey });
    keyValueCache.set(store, { apiKey });
  }

  async function clearKey(store) {
    await store.clear();
    keyValueCache.set(store, null);
  }

  function routeFor(operation) {
    const key = String(operation || '');
    if (Object.prototype.hasOwnProperty.call(ROUTE_OVERRIDES, key)) return ROUTE_OVERRIDES[key];
    if (Object.prototype.hasOwnProperty.call(FIXED_ROUTES, key)) return FIXED_ROUTES[key];
    throw problem('INVALID_OPERATION', '这个操作没有对应渠道：' + (key || '(未指定)'));
  }

  function findActiveChannel(saved, requestedId) {
    const list = Array.isArray(saved.channels) ? saved.channels : [];
    if (!list.length) return null;
    if (requestedId) {
      const exact = list.find((c) => c && c.id === requestedId);
      if (exact) return exact;
    }
    if (saved.activeChannelId) {
      const active = list.find((c) => c && c.id === saved.activeChannelId);
      if (active) return active;
    }
    return list[0];
  }

  function resolveModelFor(channel, saved, requestedModel) {
    const models = channel && Array.isArray(channel.models) ? channel.models : [];
    if (requestedModel && (!models.length || models.includes(requestedModel))) return requestedModel;
    if (saved.activeChannelId === (channel && channel.id) && saved.activeModel && models.includes(saved.activeModel)) {
      return saved.activeModel;
    }
    return models[0] || '';
  }

  function bflConfigOf(saved) {
    const config = saved.bfl && typeof saved.bfl === 'object' ? saved.bfl : {};
    return {
      baseUrl: String(config.baseUrl || '') || 'https://api.bfl.ai',
      model: String(config.model || ''),
      name: cleanName(config.name)
    };
  }

  async function resolveChannel(name, opts = {}) {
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
    if (locked) {
      const proto = effectiveProtocol(locked.baseUrl, locked.protocol);
      return {
        kind: 'openai',
        route: 'gemini',
        source: 'env',
        channelId: 'env-locked',
        ...locked,
        protocol: proto,
        explicitProtocol: locked.protocol || 'auto',
        allowedSizes: locked.allowedSizes.length ? locked.allowedSizes : DEFAULT_ALLOWED_SIZES,
        apiKey: locked.apiKey
      };
    }
    const ch = findActiveChannel(saved, opts && opts.channelId);
    if (!ch) {
      if (envConfig) {
        const proto = effectiveProtocol(envConfig.baseUrl, envConfig.protocol);
        const credential = await readKey(gemini);
        return {
          kind: 'openai',
          route: 'gemini',
          source: 'panel',
          channelId: 'default',
          ...envConfig,
          protocol: proto,
          explicitProtocol: envConfig.protocol || 'auto',
          allowedSizes: envConfig.allowedSizes.length ? envConfig.allowedSizes : DEFAULT_ALLOWED_SIZES,
          apiKey: credential ? credential.apiKey : (envConfig.apiKey || '')
        };
      }
      return {
        kind: 'openai',
        route: 'gemini',
        source: 'panel',
        channelId: '',
        baseUrl: '',
        model: '',
        name: '',
        protocol: 'openai',
        explicitProtocol: 'auto',
        sizeMode: 'pixels',
        maxPixels: undefined,
        aspectRatio: undefined,
        allowedSizes: DEFAULT_ALLOWED_SIZES,
        sizeParam: 'size',
        tierParam: 'image_size',
        apiKey: ''
      };
    }
    const credential = await readKey(credStoreFor(ch));
    const model = resolveModelFor(ch, saved, opts && opts.model);
    const proto = effectiveProtocol(ch.baseUrl, ch.protocol);
    return {
      kind: 'openai',
      route: 'gemini',
      source: 'panel',
      channelId: ch.id,
      baseUrl: String(ch.baseUrl || ''),
      model,
      name: cleanName(ch.name),
      protocol: proto,
      explicitProtocol: cleanProtocol(ch.protocol),
      sizeMode: sizeModeFor(model, null),
      maxPixels: Number(ch.maxPixels) > 0 ? Number(ch.maxPixels) : undefined,
      aspectRatio: String(ch.aspectRatio || '').trim() || undefined,
      allowedSizes: DEFAULT_ALLOWED_SIZES,
      sizeParam: 'size',
      tierParam: 'image_size',
      apiKey: credential ? credential.apiKey : ''
    };
  }

  async function resolve(operation, opts) {
    return resolveChannel(routeFor(operation), opts);
  }

  async function describe() {
    const saved = readSaved();
    const bflCredential = await readKey(bfl);
    const bflConfig = bflConfigOf(saved);

    const list = Array.isArray(saved.channels) ? saved.channels : [];
    const channelsView = await Promise.all(list.map(async (ch) => {
      const cred = await readKey(credStoreFor(ch));
      const effProto = effectiveProtocol(ch.baseUrl, ch.protocol);
      const models = cleanModels(ch.models);
      return {
        id: ch.id,
        name: cleanName(ch.name),
        baseUrl: String(ch.baseUrl || ''),
        protocol: cleanProtocol(ch.protocol),
        effectiveProtocol: effProto,
        models,
        modelCaps: models.reduce((acc, m) => { acc[m] = capsForRoute(m, effProto); return acc; }, {}),
        maxPixels: Number(ch.maxPixels) > 0 ? Number(ch.maxPixels) : 0,
        aspectRatio: String(ch.aspectRatio || '').trim(),
        hasKey: Boolean(cred)
      };
    }));

    const active = locked ? null : findActiveChannel(saved);
    const activeView = active ? channelsView.find((c) => c.id === active.id) : null;
    const activeModel = locked
      ? locked.model
      : (active ? resolveModelFor(active, saved) : (envConfig && !list.length ? envConfig.model : ''));

    // 兼容旧面板/旧测试的 gemini 摘要块（镜像当前生效的渠道与模型）
    let geminiSummary;
    if (locked) {
      const lockedProto = effectiveProtocol(locked.baseUrl, locked.protocol);
      geminiSummary = {
        channelId: 'env-locked',
        baseUrl: locked.baseUrl,
        protocol: lockedProto,
        explicitProtocol: locked.protocol || 'auto',
        model: locked.model,
        caps: capsForRoute(locked.model, lockedProto),
        name: locked.name,
        maxPixels: locked.maxPixels || 0,
        hasKey: Boolean(locked.apiKey)
      };
    } else if (activeView) {
      geminiSummary = {
        channelId: activeView.id,
        baseUrl: activeView.baseUrl,
        protocol: activeView.effectiveProtocol,
        explicitProtocol: activeView.protocol,
        model: activeModel,
        caps: capsForRoute(activeModel, activeView.effectiveProtocol),
        name: activeView.name,
        maxPixels: activeView.maxPixels || 0,
        hasKey: activeView.hasKey
      };
    } else if (envConfig) {
      const cred = await readKey(gemini);
      const envProto = effectiveProtocol(envConfig.baseUrl, envConfig.protocol);
      geminiSummary = {
        channelId: 'default',
        baseUrl: envConfig.baseUrl,
        protocol: envProto,
        explicitProtocol: envConfig.protocol || 'auto',
        model: envConfig.model,
        caps: capsForRoute(envConfig.model, envProto),
        name: envConfig.name,
        maxPixels: envConfig.maxPixels || 0,
        hasKey: Boolean(cred || envConfig.apiKey)
      };
    } else {
      geminiSummary = {
        channelId: '',
        baseUrl: '',
        protocol: 'openai',
        explicitProtocol: 'auto',
        model: '',
        caps: capsForRoute('', 'openai'),
        name: '',
        maxPixels: 0,
        hasKey: false
      };
    }

    return {
      version: CONFIG_VERSION,
      locked: Boolean(locked),
      lockedNote: locked ? '图像渠道已由 openai.env 的 STUDIO_LOCK_PROVIDER 固定，改这里不会生效。' : '',
      routes: Object.keys(FIXED_ROUTES).reduce((acc, key) => {
        acc[key] = routeFor(key);
        return acc;
      }, {}),
      routeLabels: ROUTE_LABELS,
      channels: channelsView,
      activeChannelId: locked ? 'env-locked' : (active ? active.id : ''),
      activeModel,
      gemini: geminiSummary,
      bfl: {
        ...bflConfig,
        hasKey: Boolean(bflCredential)
      }
    };
  }

  async function resolveDraft(input) {
    const payload = input && typeof input === 'object' ? input : {};
    const block = payload.block && typeof payload.block === 'object' ? payload.block : payload;
    const isBfl = payload.kind === 'bfl' || payload.channel === 'bfl';
    if (payload.kind && payload.kind !== 'openai' && payload.kind !== 'bfl') {
      throw problem('INVALID_CHANNEL', '这个渠道已经不再支持，请改用图像渠道或 FLUX。');
    }
    const baseUrl = String(block.baseUrl || '').trim() || (isBfl ? 'https://api.bfl.ai' : '');
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) throw problem('INVALID_CHANNEL', '服务地址需要以 http:// 或 https:// 开头。');
    const models = cleanModels(block.models, block.model);
    const model = models[0] || String(block.model || '').trim();
    const typed = String(block.apiKey || '').trim();

    let apiKey = typed;
    if (!apiKey) {
      if (isBfl) {
        const cred = await readKey(bfl);
        apiKey = cred ? cred.apiKey : '';
      } else {
        const saved = readSaved();
        const chId = String(block.channelId || block.id || payload.channelId || '').trim();
        const targetCh = chId
          ? (saved.channels || []).find((c) => c && c.id === chId)
          : findActiveChannel(saved);
        const cred = targetCh ? await readKey(credStoreFor(targetCh)) : await readKey(gemini);
        apiKey = cred ? cred.apiKey : '';
      }
    }
    if (!apiKey) throw problem('INVALID_CHANNEL', '请先填写 API Key。');
    const proto = effectiveProtocol(baseUrl, block.protocol);
    if (!model && !isBfl && proto !== 'vertex' && proto !== 'native') {
      throw problem('INVALID_CHANNEL', '请先选择或启用至少一个模型。');
    }
    return {
      kind: isBfl ? 'bfl' : 'openai',
      baseUrl,
      model,
      models,
      apiKey,
      protocol: isBfl ? 'bfl' : proto,
      explicitProtocol: cleanProtocol(block.protocol),
      sizeMode: sizeModeFor(model, null)
    };
  }

  async function upsertChannel(block, saved) {
    const list = Array.isArray(saved.channels) ? saved.channels.map((c) => ({ ...c })) : [];
    const reqId = String(block.id || '').trim();
    const existingIdx = reqId ? list.findIndex((c) => c && c.id === reqId) : -1;
    const before = existingIdx >= 0 ? list[existingIdx] : null;

    const baseUrl = String(block.baseUrl || '').trim();
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) throw problem('INVALID_CHANNEL', '服务地址需要以 http:// 或 https:// 开头。');

    const models = cleanModels(block.models, block.model);
    if (!models.length) throw problem('INVALID_CHANNEL', '请至少启用一个模型。');

    const name = block.name !== undefined
      ? cleanName(block.name)
      : (before ? cleanName(before.name) : '');
    const id = before ? before.id : (reqId || makeChannelId(name));
    const credTarget = before ? credTargetFor(before.id, before.credTarget) : credTargetFor(id);
    const store = credStoreFor({ id, credTarget });

    const apiKey = String(block.apiKey || '').trim();
    if (!apiKey && !(await readKey(store))) {
      throw problem('INVALID_CHANNEL', '请填写 API Key。');
    }
    if (apiKey) await saveKey(store, apiKey);

    const record = {
      id,
      name,
      baseUrl,
      protocol: cleanProtocol(block.protocol || (before && before.protocol) || 'auto'),
      models,
      maxPixels: Number(block.maxPixels) > 0
        ? Math.round(Number(block.maxPixels))
        : (before && Number(before.maxPixels) > 0 ? Number(before.maxPixels) : 0),
      aspectRatio: String(block.aspectRatio || '').trim() || (before ? String(before.aspectRatio || '').trim() : ''),
      credTarget
    };

    if (existingIdx >= 0) list[existingIdx] = record;
    else list.push(record);

    return { list, record };
  }

  async function saveBfl(block) {
    const baseUrl = String(block.baseUrl || '').trim() || 'https://api.bfl.ai';
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) throw problem('INVALID_CHANNEL', '服务地址需要以 http:// 或 https:// 开头。');
    const model = String(block.model || '').trim();
    const apiKey = String(block.apiKey || '').trim();
    if (!apiKey && !(await readKey(bfl))) throw problem('INVALID_CHANNEL', '请填写 API Key。');
    if (apiKey) await saveKey(bfl, apiKey);
    return { baseUrl, model, name: cleanName(block.name) };
  }

  async function save(input) {
    const payload = input && typeof input === 'object' ? input : {};
    const saved = readSaved();
    const next = {
      version: CONFIG_VERSION,
      channels: Array.isArray(saved.channels) ? saved.channels.map((c) => ({ ...c })) : [],
      activeChannelId: saved.activeChannelId || '',
      activeModel: saved.activeModel || '',
      bfl: saved.bfl ? { ...saved.bfl } : {}
    };

    if (payload.kind === 'aliyun' && !payload.gemini && !payload.bfl && !payload.channel) {
      throw problem('INVALID_CHANNEL', '百炼渠道已经移除，请改配图像渠道或 FLUX。');
    }

    const channelBlock = payload.channel && typeof payload.channel === 'object' ? payload.channel : null;
    const geminiBlock = payload.gemini && typeof payload.gemini === 'object' ? payload.gemini : null;
    const bflBlock = payload.bfl && typeof payload.bfl === 'object' ? payload.bfl : null;
    const legacyBlock = !channelBlock && !geminiBlock && !bflBlock && payload.kind
      ? (payload.kind === 'bfl' ? { channel: 'bfl', block: payload } : { channel: 'gemini', block: payload })
      : null;

    const touchesGemini = Boolean(channelBlock || geminiBlock || (legacyBlock && legacyBlock.channel === 'gemini') ||
      payload.activeChannelId !== undefined || payload.activeModel !== undefined);
    if (locked && touchesGemini) {
      throw problem('CHANNEL_LOCKED', '图像渠道由 openai.env 的 STUDIO_PROVIDER 固定，请改配置文件后重启服务。');
    }

    // 1. 新版多渠道新增/更新：{ channel: { id?, name, baseUrl, protocol, apiKey?, models, activate? } }
    if (channelBlock) {
      const { list, record } = await upsertChannel(channelBlock, next);
      next.channels = list;
      if (channelBlock.activate !== false && (!next.activeChannelId || channelBlock.activate === true || next.activeChannelId === record.id)) {
        next.activeChannelId = record.id;
        if (!record.models.includes(next.activeModel)) next.activeModel = record.models[0] || '';
      }
    }

    // 2. 兼容旧版 { gemini: {...} } 或 { kind: 'openai', ... }
    const compatGemini = geminiBlock || (legacyBlock && legacyBlock.channel === 'gemini' ? legacyBlock.block : null);
    if (compatGemini) {
      const target = findActiveChannel(next);
      const merged = {
        ...compatGemini,
        id: target ? target.id : 'default',
        models: cleanModels(compatGemini.models, compatGemini.model),
        name: compatGemini.name !== undefined ? compatGemini.name : (target ? target.name : 'Gemini')
      };
      const { list, record } = await upsertChannel(merged, next);
      next.channels = list;
      next.activeChannelId = record.id;
      next.activeModel = record.models[0] || '';
    }

    // 3. 主面板快速切换当前生效渠道/模型：{ activeChannelId, activeModel }
    if (payload.activeChannelId !== undefined || payload.activeModel !== undefined) {
      const reqChId = payload.activeChannelId !== undefined ? String(payload.activeChannelId || '').trim() : next.activeChannelId;
      const target = next.channels.find((c) => c && c.id === reqChId) || next.channels[0] || null;
      if (!target) {
        next.activeChannelId = '';
        next.activeModel = '';
      } else {
        next.activeChannelId = target.id;
        const reqModel = payload.activeModel !== undefined ? canonicalModelId(payload.activeModel) : canonicalModelId(next.activeModel);
        next.activeModel = target.models.includes(reqModel) ? reqModel : (target.models[0] || '');
      }
    }

    // 4. BFL 扩图渠道
    const bflTarget = bflBlock || (legacyBlock && legacyBlock.channel === 'bfl' ? legacyBlock.block : null);
    if (bflTarget) {
      next.bfl = await saveBfl(bflTarget);
    }

    writeSaved(next);
    return describe();
  }

  async function removeChannel(channelId) {
    if (locked) {
      throw problem('CHANNEL_LOCKED', '图像渠道由 openai.env 的 STUDIO_PROVIDER 固定，请改配置文件后重启服务。');
    }
    const id = String(channelId || '').trim();
    if (!id) throw problem('INVALID_CHANNEL', '未指定要删除的渠道。');
    const saved = readSaved();
    const list = Array.isArray(saved.channels) ? saved.channels : [];
    const target = list.find((c) => c && c.id === id);
    if (!target) throw problem('NOT_FOUND', '找不到要删除的渠道。');

    // 尝试清理该渠道独立的凭据槽（清理失败不阻断删除配置）
    try {
      await clearKey(credStoreFor(target));
    } catch { /* 凭据可能本身就不存在 */ }

    const remaining = list.filter((c) => c && c.id !== id);
    const next = {
      version: CONFIG_VERSION,
      channels: remaining,
      activeChannelId: saved.activeChannelId === id ? (remaining[0] ? remaining[0].id : '') : saved.activeChannelId,
      activeModel: saved.activeChannelId === id ? (remaining[0] && remaining[0].models[0] ? remaining[0].models[0] : '') : saved.activeModel,
      bfl: saved.bfl ? { ...saved.bfl } : {}
    };
    writeSaved(next);
    return describe();
  }

  async function readiness(operation) {
    const channel = await resolve(operation);
    const route = channel.route || (channel.kind === 'bfl' ? 'bfl' : 'gemini');
    if (route === 'bfl') {
      return channel.apiKey ? { ok: true, route, channel } : { ok: false, route, reason: '扩图走 FLUX 渠道，请先在设置页填写 BFL 的 API Key。' };
    }
    if (!channel.baseUrl) return { ok: false, route, reason: '暂未配置可用 Gemini / 图像渠道，请先点右上角设置添加渠道。' };
    if (!channel.apiKey) return { ok: false, route, reason: '当前渠道缺少 API Key，请先在设置页填写。' };
    if (!channel.model) return { ok: false, route, reason: '当前渠道未启用任何模型，请先在设置页勾选模型。' };
    return { ok: true, route, channel };
  }

  return {
    resolve, resolveChannel, readiness, resolveDraft, describe, save, removeChannel,
    routeFor, file, locked: Boolean(locked)
  };
}

module.exports = {
  createChannelStore, fromEnv, isOpenAiAlias, dataDir, cleanName,
  cleanProtocol, effectiveProtocol, cleanModels,
  OPENAI_ALIASES, FIXED_ROUTES, ROUTE_LABELS, CONFIG_VERSION, migrate
};
