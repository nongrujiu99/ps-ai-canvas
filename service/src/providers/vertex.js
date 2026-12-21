'use strict';

// Google Vertex AI 供应商（Express Mode / API Key）。
//
// 这不是「OpenAI 兼容接口换个域名」，而是另一套协议，四个地方全都不一样：
//
//   1. 路径是 POST /publishers/google/models/{model}:generateContent，
//      没有 multipart、没有 /images/edits、**没有 mask**；
//   2. 鉴权只认 x-goog-api-key。用 Authorization: Bearer 打原生接口会直接
//      401 UNAUTHENTICATED（Bearer 只对 OAuth2 令牌和 /openai/ 兼容端点有效）；
//   3. Express Mode 的 AQ. Key 不能调 GET /models（固定 401），所以模型清单
//      只能内置，连通性也只能靠一条 maxOutputTokens=1 的探针来验；
//   4. 返回体是 candidates[0].content.parts[].inlineData.data（base64），
//      不是 data[].b64_json。
//
// 几何仍然由我们自己兜底：generateContent 没有 mask，模型会「重新画一遍」，
// 所以扩图不能指望它只画新增区。做法是——先把画布补到最接近的标准比例
// （只补不裁，补出来的地方按照片边缘外推填充，模型看到的是连续画面），
// 模型回图后重采样回输入尺寸、裁回画布，再由 composeExpand 只取新增条带。
// 模型画成什么样都不会改到原照片，这是 CEP applyExpand 依赖的契约。

const { randomUUID } = require('node:crypto');
const sharp = require('sharp');
const { problem, DEFAULT_UPSCALE_PROMPT, UPSCALE_STRENGTH_PROMPTS, DEFAULT_CUTOUT_PROMPT, decomposePrompt } = require('../contract');
const { createTtlMap } = require('../ttl-map');
const {
  decodeCapture, inspectImage, buildExpandInput,
  binaryMaskPng, planMaskFrame, blendMaskRegion, blendRegionFeathered, applyProtectMask
} = require('../image-inspection');
const { composeExpand, expandStrips, saneBounds, detailEnergy } = require('../expand-compose');
const { buildExpandPrompt } = require('../expand-prompt');
const { buildBlendPrompt } = require('../blend-prompt');
const { buildRetouchPrompt } = require('../retouch-prompt');
const { buildPortraitPrompt } = require('../portrait-prompt');
const { buildPresetToolPrompt } = require('../tool-prompts');
const { normalizeVariationKeeps, buildVariationFallbackPrompt } = require('../variation-prompt');
const {
  buildTextExtractPrompt,
  buildTextErasePrompt,
  buildTextEraseFallbackPrompt,
  parseExtractedText,
  fillCompactBadgesLocally,
  buildTextMask,
  refineTextBoxesFromDiff
} = require('../text-extract');
const { aspectForCanvas, ratioValue } = require('./openai-compat');

// 连通性探针专用模型。Express Mode 不给列模型，只能拿一个确定存在的小模型试。
// 这条请求 maxOutputTokens=1，花费可以忽略；返回 200 就证明地址和 Key 都对。
const PROBE_MODEL = 'gemini-3.5-flash-lite';

// 内置生图模型清单。两条端点能看见的模型不一样，所以按 host 分开：
//   generativelanguage（AI Studio Key）→ 有 NB3
//   aiplatform（Vertex / OAuth）      → NB3 需要 locations/global + OAuth，先不列
// 面板下拉用 IMAGE_MODELS（并集），provider 内部按 host 选自己的那套。
//
// 只收实测存在过的 ID。Nano Banana 是产品昵称不是模型 ID：nano banana =
// gemini-2.5-flash-image、nano banana pro = gemini-3-pro-image、新一代 =
// gemini-3.1-flash-image；而 gemini-nano-banana-2.1 这类写法一律 404 NOT_FOUND。
const GEMINI_NATIVE_MODELS = ['gemini-nano-banana-3', 'gemini-3.1-flash-image', 'gemini-3-pro-image'];
const VERTEX_MODELS = ['gemini-3.1-flash-image', 'gemini-3-pro-image'];
const IMAGE_MODELS = GEMINI_NATIVE_MODELS;
const TEXT_EXTRACT_MODELS = ['gemini-2.5-flash', 'gemini-3-flash', PROBE_MODEL, 'gemini-3.5-flash'];
const RELAY_TEXT_EXTRACT_MODELS = ['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.7-flash', PROBE_MODEL, 'gemini-2.5-flash', 'gemini-3-flash'];
const VLM_PROBE_TIMEOUT_MS = 25000;
const extractModelCache = new Map();

// 模型能力表：**唯一真值**，provider 与（后续的）面板都读它。
//
// 为什么不能按「同一套参数发给所有模型」：NB3 传 seed/temperature 直接 400；
// 反过来旧模型没有 task / mask 能力，传了同样 400。这些差异只能查表，不能猜。
// 不认识的模型一律按保守档处理——宁可少一个能力，也别把一个必然失败的字段发出去。
const MODEL_CAPS = {
  'gemini-nano-banana-3': { mask: true, upscale: true, transparent: true, thinking: true, seed: false },
  'gemini-3.1-flash-image': { mask: false, upscale: false, transparent: false, thinking: false, seed: true },
  'gemini-3-pro-image': { mask: false, upscale: false, transparent: false, thinking: false, seed: true }
};
const DEFAULT_MODEL_CAPS = { mask: false, upscale: false, transparent: false, thinking: false, seed: true };

function capsFor(model) {
  const id = String(model || '').trim();
  if (MODEL_CAPS[id]) return MODEL_CAPS[id];
  // 兼容第三方中转站别名（如 google/gemini-nano-banana-3、gemini-nano-banana-3-vip、nb3）
  if (/nano-banana-3|\bnb3\b/i.test(id)) return MODEL_CAPS['gemini-nano-banana-3'];
  return DEFAULT_MODEL_CAPS;
}

// 重新生成一张图可能比「改一处」慢得多，4K 档尤其。默认给到 3 分钟，
// 比 openai-compat 宽松，避免大画布在正常耗时内被判超时。
const DEFAULT_REQUEST_TIMEOUT_MS = 180000;

const DEFAULT_EDIT_PROMPT = '按提示词修改这张图，未提到的部分尽量保持原样。';

// ── 整张被框住时的护栏 ─────────────────────────────────────────────────
//
// 遮罩全白 = 对模型说「整幅都要改」。提示词再空着，DEFAULT_EDIT_PROMPT 本身不带
// 任何要求，模型就按「重画这张图」处理。真机 2026-12-11：用户在 800×800 上框满整张
// 点溶图，拿回来的是一台被重画的阅读器（角度变了、旁边五个道具和窗影全没了），
// 原话是「溶图完产品不见了」。那不是模型坏了，是我们收了一次「整图重绘」的钱，
// 却没告诉用户这次做的就是整图重绘。
// 门槛 0.9：留一圈桌面（>10% 画面）就仍按正常用法放行，不打扰。
const WHOLE_SELECTION_RATIO = 0.9;
const WHOLE_SELECTION_MESSAGE = '选区几乎覆盖整张画面，这次等于整图重绘（产品与道具会被重画）。'
  + '要全幅重画，请切到编辑模式勾「整张画面重绘」；只改光影，请只框产品加一圈桌面。';

function rejectWholeCanvas(ratio) {
  if (ratio >= WHOLE_SELECTION_RATIO) throw problem('WHOLE_CANVAS_SELECTION', WHOLE_SELECTION_MESSAGE);
}

// 放大要出的是整张 4K 图，比「改一处」慢一档：实测 1448×1086 → 4800×3584 用了 29 秒，
// 大画布偶发一两分钟。默认的 180 秒正好卡在边界上，这里单独放宽。
const UPSCALE_TIMEOUT_MS = 300000;

// 重绘放大比直通慢一档：它要「补画布 → 重建整张 → 按 scale 裁回」，4K 档再叠
// thinkingLevel HIGH，单次过 5 分钟是正常的。用直通的 300 秒会冤杀正常请求，
// 而这类失败用户已经付过钱。420 秒是「别把它当性能指标」的下限，不是目标值。
const REDRAW_UPSCALE_TIMEOUT_MS = 420000;

// 拆层的每一层也是「整画布重绘一张」，和放大同档：4 层实测 123~187 秒（2026-12-11 真机），
// 单层吃过一次 180 秒正好卡死（VERTEX_TIMEOUT，钱已花、图没拿到）。默认 180 秒对这条链路
// 太紧，这里单独放宽到 5 分钟；它**不会**因此变慢，只是不再冤杀慢请求。
const DECOMPOSE_TIMEOUT_MS = 300000;

// 只认 Vertex 的域名。这条判断存在的意义是防止把普通中转站误判成 Vertex：
// 「地址里没有 /projects/」单独看太宽，几乎每家 /v1 都满足。
// Gemini API（AI Studio 的 generativelanguage）与 Vertex 共用一套请求体，
// 但**路径不同**，混用会得到 404：
//   native: /v1beta/models/{id}:generateContent
//   vertex: /v1/publishers/google/models/{id}:generateContent
// 2026-12-11 真机实测：NB3 只在前者工作。
const GEMINI_NATIVE_HOST = /(^|\.)generativelanguage\.googleapis\.com$/i;
const VERTEX_HOST = /(^|\.)aiplatform\.googleapis\.com$/i;
const GENERATELANGUAGE_HOST = GEMINI_NATIVE_HOST;

function trimTrailingSlash(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function parseUrl(value) {
  try {
    return new URL(trimTrailingSlash(value));
  } catch {
    return null;
  }
}

// 是不是 Vertex 的地址。除了官方域名，也接受把 Vertex 路径反代到自有域名的写法：
// 只要路径里出现 /publishers/google/models，或直接是 generativelanguage，
// 都按同一套协议处理。
function isVertexBaseUrl(baseUrl) {
  const url = parseUrl(baseUrl);
  if (!url) return false;
  if (VERTEX_HOST.test(url.hostname) || GENERATELANGUAGE_HOST.test(url.hostname)) return true;
  if (/\/publishers\/google\/models(\/|$)/i.test(url.pathname)) return true;
  return false;
}

// 地址是 Google 的 generativelanguage：走 /models/{id}，且版本号是 /v1beta。
function isGeminiNativeBaseUrl(baseUrl) {
  const url = parseUrl(baseUrl);
  return Boolean(url) && GEMINI_NATIVE_HOST.test(url.hostname);
}

// Express Mode 的 Key 前缀固定是 AQ.。这个判断只用于「提示用户别把普通 API Key 填进来」
// 之类的话术，**不再用来决定路由**——2026-12-11 实测 AQ. 同样能打 generativelanguage，
// 前缀不是协议标志，端点才是。
function isVertexApiKey(apiKey) {
  return /^AQ\./i.test(String(apiKey || '').trim());
}

// 地址指向 Vertex，但 Key 明显是别家的（中转站 sk-、百炼 sk-…）时，Google 只会回一句
// 英文的「API keys are not supported by this API. Expected OAuth2 access token」，
// 用户看不出是「地址与 Key 不同源」。这里统一判定，生成与连通测试共用同一套说法。
//
// 只排除「明显不可能」的形态：AQ.（Express Mode）、AIza（Gemini API Key）、
// OAuth2 的 JWT 与 access token。其余一律按「别家的 Key」处理——因为这套协议
// 只通过 x-goog-api-key 传 Key，Bearer 令牌本来就不支持。
function isForeignKey(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) return false;                                            // 空 Key 由调用方单独报
  if (/^AQ\./i.test(key)) return false;                              // Vertex Express Mode
  if (/^AIza/i.test(key)) return false;                              // Gemini API Key
  if (/^eyJ/.test(key) || /^ya29\./.test(key)) return false;         // OAuth2
  return true;
}

// Vertex 渠道的判定：地址是 Vertex 就算。
//
// 规范里「AQ. 开头 / 地址不含 /projects/」这两个特征是 Express Mode 的标志，
// 用来决定「能不能碰 /models」——而 /models 在这套协议里本来就不是 OpenAI 的
// data[] 格式，带项目与区域的完整路径也只是换了个调用位置，列模型同样不可靠。
// 所以这里统一按「是 Vertex 就不碰 /models」处理，判定条件取地址即可。
function isVertexChannel(channel) {
  if (!channel) return false;
  const proto = String(channel.protocol || '').trim().toLowerCase();
  if (proto === 'native' || proto === 'vertex') return true;
  if (proto === 'openai' || proto === 'chat') return false;
  return isVertexBaseUrl(channel.baseUrl);
}

// Express Mode 的判定单独留一个：面板文案、以及以后要区分「有没有项目路径」
// 的时候用得上，不该和「是不是 Vertex」混成一个布尔。
// generativelanguage 这条 native 端点不是 Express（它有完整的 /models 版本号路径）。
function isVertexExpress(channel) {
  if (!isVertexChannel(channel)) return false;
  if (isGeminiNativeBaseUrl(channel.baseUrl)) return false;
  const baseUrl = String(channel.baseUrl || '');
  return isVertexApiKey(channel.apiKey) || !/\/projects\/[^/]+\/locations\/[^/]+/i.test(baseUrl);
}

// 把用户填的种种写法收敛成一个「基址」：
//   https://aiplatform.googleapis.com/v1
//   https://aiplatform.googleapis.com
//   https://aiplatform.googleapis.com/v1/projects/p/locations/l
//   https://aiplatform.googleapis.com/v1/publishers/google/models/x:generateContent  ← 整条粘进来
// 前两种补 /v1，第三种原样保留（它自己已经带版本与范围），第四种先把模型段剥掉。
function vertexRoot(baseUrl, { protocol } = {}) {
  const url = parseUrl(baseUrl);
  if (!url) throw problem('INVALID_ENDPOINT', '接口地址无效，需要形如 https://generativelanguage.googleapis.com/v1beta 或 https://aiplatform.googleapis.com/v1 的地址。');
  if (!/^https?:$/.test(url.protocol)) throw problem('INVALID_ENDPOINT', '接口地址必须是 http 或 https。');
  let path = url.pathname.replace(/\/+$/, '');
  // 用户如果把完整 endpoint 粘进来，剥掉 /publishers/google/models/{model}:xxx 或 /models/{model}:xxx
  path = path.replace(/\/publishers\/google\/models\/[^/]+(?::[A-Za-z]+)?$/i, '');
  path = path.replace(/\/models\/[^/]+(?::[A-Za-z]+)?$/i, '');
  const isNative = protocol === 'native' || GEMINI_NATIVE_HOST.test(url.hostname);
  // 第三方中转站如果用户填了 https://xxx/v1 但显式选了原生 v1beta，自动替换成 /v1beta
  if (protocol === 'native' && !GEMINI_NATIVE_HOST.test(url.hostname) && /\/v1$/i.test(path)) {
    path = path.replace(/\/v1$/i, '/v1beta');
  }
  const fallbackVersion = isNative ? '/v1beta' : '/v1';
  if (!/\/projects\/[^/]+\/locations\/[^/]+/i.test(path) && !/\/v\d+[a-z0-9]*$/i.test(path)) {
    path += fallbackVersion;
  }
  return url.origin + path;
}

// 完整调用地址。stream=true 时给 SSE 版本，面板现在不用，但留着免得以后又拼一遍。
function vertexGenerateUrl(baseUrl, model, { stream = false, protocol } = {}) {
  const id = String(model || '').trim();
  if (!id) throw problem('INVALID_CHANNEL', '请先选择模型。');
  const root = vertexRoot(baseUrl, { protocol });
  const suffix = stream ? ':streamGenerateContent?alt=sse' : ':generateContent';
  // native（官方或第三方原生中转）没有 publishers 这一层
  const useNativePath = protocol === 'native' || isGeminiNativeBaseUrl(baseUrl);
  const path = useNativePath ? '/models/' : '/publishers/google/models/';
  return root + path + encodeURIComponent(id) + suffix;
}

function stripDataUrl(value) {
  const text = String(value || '');
  const comma = text.indexOf(',');
  return text.startsWith('data:') && comma > 0 ? text.slice(comma + 1) : text;
}

function causeCode(error) {
  let node = error;
  for (let depth = 0; node && depth < 4; depth++) {
    if (node.code) return String(node.code);
    node = node.cause;
  }
  return '';
}

// 失败必须分三类，因为用户该做的事完全不同：
//   wait-timeout  请求发出去了、对面一直不回 → 图太大/模型慢，可以再等或降档
//   connect       根本没连上（DNS 解析不了、代理 CONNECT 失败）→ 是线路/代理的问题
//   reset         连上又被掐断 → 出口抖动，重试通常就好
// 以前把 connect 也算成 timeout，于是 14 秒就挂的请求被报成「180 秒内没有返回，
// 4K 出图本来就慢」，用户只会去重试 4K，越试越亏时间。
//
// 注意：不能靠 error.name 区分「我们自己 abort 的超时」和「代理握手被 abort」——
// 两者在 undici 里都是 AbortError/UND_ERR_ABORTED。所以超时由调用方传入 timedOut 标记。
const CONNECT_CODES = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_ABORTED|ETIMEDOUT)$/;
const RESET_CODES = /^(ECONNRESET|EPIPE|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_CLOSED)$/;
// 明确「换一次也不会变」的：域名解析不了、端口被拒。重试只是把同样的失败再等一遍。
const DETERMINISTIC_CONNECT = /^(ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)$/;

function classifyNetError(error, timedOut) {
  const code = causeCode(error);
  if (timedOut) return { kind: 'wait-timeout', code };
  if (RESET_CODES.test(code)) return { kind: 'reset', code };
  if (CONNECT_CODES.test(code)) return { kind: 'connect', code };
  if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return { kind: 'wait-timeout', code };
  return { kind: 'other', code };
}

function connectHint(code) {
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return '本机 DNS 解析不了 Google 的接口域名。这个服务不会自动走系统代理：开 TUN/全局模式，或用 --use-env-proxy 启动。';
  }
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_ABORTED') {
    return '连 Google 超过 10 秒没握上手。代理端口通了但出口不通是最常见的原因——换节点，或开 TUN/全局模式。';
  }
  if (code === 'ECONNREFUSED') return '连接被本机拒绝，代理端口没在监听。';
  return '本机到 Google 的线路不通，先确认代理能用。';
}

// 出口线路抖动是真实存在的：同一条通道、同一份配置，探针 200，紧接着出图 ECONNRESET，
// 手动再点一次又 200。这类失败与请求内容无关（Key、地址、模型名都没错），重试就能过。
// 判据在 classifyNetError 里，这里只放延迟。
const NET_RETRY_DELAYS = [700, 1800];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trimDetail(text, limit = 160) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
}

// 上游错误体里通常带 { error: { code, message, status } }。把 message 捞出来接在
// 我们自己那句人话后面，用户和我们都还能看出真正原因（比如模型名拼错、区域不支持）。
function upstreamDetail(payload) {
  if (!payload) return '';
  const error = payload.error || payload;
  const message = typeof error.message === 'string' ? error.message : '';
  return trimDetail(message);
}

// 比例 → 档位。Vertex 只认 1K/2K/4K，按长边走：小图不必付 4K 的钱，
// 大图给低了会糊。
function sizeTierFor(width, height) {
  const side = Math.max(Number(width) || 0, Number(height) || 0);
  if (side <= 1024) return '1K';
  if (side <= 2048) return '2K';
  return '4K';
}

// 把画布补到最接近的标准比例（只补不裁）。
// 为什么必须补：generateContent 只能按固定比例出图，画布比例怪的时候模型会把画面
// 拉伸/裁切，回来再缩放就是二次变形。补到标准比例后，「出图比例 = 输入比例」，
// 重采样只做等比缩放，几何不变。补出来的边缘用照片像素外推填充（buildExpandInput），
// 模型看到的是连续画面，不是黑边。
function planPaddedCanvas(canvas) {
  const picked = aspectForCanvas(canvas);
  const target = ratioValue(picked.ratio) || 1;
  const aspect = canvas.width / canvas.height;
  let width = canvas.width;
  let height = canvas.height;
  if (aspect < target) width = Math.ceil(canvas.height * target);
  else if (aspect > target) height = Math.ceil(canvas.width / target);
  // 均分到两侧，原图仍在正中；奇数差多出来的 1px 放右边/下边，反正会被裁回去。
  return {
    width,
    height,
    left: Math.floor((width - canvas.width) / 2),
    top: Math.floor((height - canvas.height) / 2),
    ratio: picked.ratio
  };
}

function createVertexProvider({
  fetchImpl = fetch,
  baseUrl,
  apiKey,
  model,
  protocol,
  imageSize,
  visionModel,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
} = {}) {
  const explicitNative = String(protocol || '').trim().toLowerCase() === 'native';
  const isGoogleHost = isVertexBaseUrl(baseUrl);
  if (!isGoogleHost && !explicitNative) {
    throw problem('INVALID_ENDPOINT', '这个地址不是 Google 的直连接口：需要 https://generativelanguage.googleapis.com/v1beta 或 https://aiplatform.googleapis.com/v1；如使用第三方中转站，请在渠道设置中选择「原生 v1beta」协议。');
  }
  if (!apiKey) throw problem('CHANNEL_NOT_CONFIGURED', '还没填 API Key。');
  // 只有直连 Google 域名时才拦截非 Google 格式的 Key；第三方原生中转站允许 sk- 等任意格式 Key。
  if (isGoogleHost && isForeignKey(apiKey)) {
    throw problem('VERTEX_KEY_FORMAT',
      '服务地址是 Google 的直连接口，但 Key 看起来不是 Google 的（AI Studio 生成的 Key 以 AQ. 或 AIza 开头，'
      + '中转站的 Key 通常是 sk- 开头）。请到 AI Studio 的 API keys 页面生成 Key 后重填；'
      + '如果你实际用的是中转站，请把服务地址改成该中转站地址。');
  }

  const native = explicitNative || isGeminiNativeBaseUrl(baseUrl);
  const catalog = native ? GEMINI_NATIVE_MODELS : VERTEX_MODELS;
  model = String(model || catalog[0]).trim();
  const caps = capsFor(model);

  const root = vertexRoot(baseUrl, { protocol: native ? 'native' : protocol });
  const hostName = (() => { try { return new URL(root).hostname; } catch { return 'Google 的接口'; } })();
  const pending = createTtlMap();

  const THINKING_LEVELS = { minimal: 'MINIMAL', medium: 'MEDIUM', high: 'HIGH' };
  function thinkingOf(quality) {
    if (!caps.thinking) return null;
    const level = THINKING_LEVELS[String(quality || '').trim().toLowerCase()];
    return level ? { thinkingConfig: { thinkingLevel: level } } : null;
  }

  async function call(modelId, body, timeoutMs = requestTimeoutMs) {
    const url = vertexGenerateUrl(root, modelId, { protocol: native ? 'native' : protocol });
    // 官方 Google 直连只认 x-goog-api-key（带 Bearer 会 401）；
    // 第三方原生中转站（如 NewAPI / OneAPI）有的认 x-goog-api-key、有的认 Bearer，双头并行最稳。
    const authHeaders = isGoogleHost
      ? { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }
      : { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, Authorization: 'Bearer ' + apiKey };
    let response;
    let timer = null;
    let timedOut = false;
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      timedOut = false;
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify(body),
          signal: controller.signal
        });
        break;
      } catch (error) {
        clearTimeout(timer);
        const { kind, code } = classifyNetError(error, timedOut);
        process.stderr.write('[vertex] 请求失败 kind=' + kind + (code ? ' code=' + code : '') + '\n');

        if (kind === 'wait-timeout') {
          throw problem('VERTEX_TIMEOUT', `请求已发出，${Math.round(timeoutMs / 1000)} 秒内没有回话。画布越大越慢，4K 档偶尔要一两分钟；如果每次都在同一秒数卡死，那就是出口线路的问题，不是模型慢。`);
        }
        // 连不上时重试要克制：ENOTFOUND / ECONNREFUSED 是确定的，再等一遍只是白白多等十几秒。
        const retryable = kind === 'reset'
          || (kind === 'connect' && !DETERMINISTIC_CONNECT.test(code));
        if (retryable && attempt < NET_RETRY_DELAYS.length) {
          process.stderr.write('[vertex] ' + (code || kind) + '，第 ' + (attempt + 1) + ' 次重试\n');
          await delay(NET_RETRY_DELAYS[attempt]);
          continue;
        }
        if (kind === 'connect') {
          throw problem('VERTEX_UNREACHABLE', `连不上 ${hostName}${code ? '（' + code + '）' : ''}：${connectHint(code)}`);
        }
        throw problem('VERTEX_UNREACHABLE', `连接被中断${code ? '（' + code + '）' : ''}：出口线路抖了一下，已经自动重试 ${attempt} 次仍没成功，过一会儿再点一次通常就好。`);
      }
    }

    // body 读取不能只靠 abort：代理卡住时 abort 未必能传到 body 流。
    // 这里显式赛一道，保证「无论如何都会退出」，不会让面板停在「生成中」。
    let text = '';
    let bodyTimedOut = false;
    let bodyTimerId = null;
    const bodyGuard = new Promise((_, reject) => {
      bodyTimerId = setTimeout(() => { bodyTimedOut = true; reject(new Error('BODY_TIMEOUT')); }, timeoutMs);
    });
    try {
      text = await Promise.race([response.text(), bodyGuard]);
      clearTimeout(bodyTimerId);
    } catch (error) {
      clearTimeout(bodyTimerId);
      if (bodyTimedOut || timedOut) {
        throw problem('VERTEX_TIMEOUT', `已经连上 ${hostName} 并拿到响应头（HTTP ${response.status}），但 ${Math.round(timeoutMs / 1000)} 秒内读不到结果。通常是代理转发响应体卡住：把代理换成 TUN / 系统代理模式再试。`);
      }
      throw problem('VERTEX_UNREACHABLE', `读取 Vertex 的响应时中断（HTTP ${response.status}）。`);
    }
    clearTimeout(timer);
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    const detail = upstreamDetail(payload);

    if (response.status === 401 || response.status === 403) {
      throw problem('VERTEX_AUTH_FAILED', `${hostName} 拒绝了这把 Key（HTTP ${response.status}）${detail ? '：' + detail : '。'}Key 只能通过 x-goog-api-key 传，确认没填成别家的，也没把它当成 OAuth 令牌用。`);
    }
    if (response.status === 404) {
      throw problem('VERTEX_MODEL_MISSING', `${hostName} 上找不到模型「${modelId}」（HTTP 404）${detail ? '：' + detail : '。'}检查模型名，并确认地址用的是 /v1beta（generativelanguage）还是 /v1（aiplatform）。`);
    }
    if (response.status === 429) {
      throw problem('VERTEX_RATE_LIMITED', `接口限流或配额用尽（HTTP 429）${detail ? '：' + detail : '。'}稍等一会儿再试，或换一个模型。`);
    }
    if (!response.ok || (payload && payload.error)) {
      const err = problem('VERTEX_REQUEST_FAILED', `${hostName} 返回 HTTP ${response.status}${detail ? '：' + detail : '。'}`);
      err.httpStatus = response.status;
      throw err;
    }
    if (!payload) throw problem('VERTEX_RESPONSE', '接口返回了无法识别的响应。');

    // 请求的模型名和响应里报的版本不一致，是「被顶替」的唯一可见线索。
    // 官方 Vertex 一般不会发生，但反代/中转会，留一行日志比事后猜便宜。
    const returned = String(payload.modelVersion || '');
    if (returned && returned !== modelId) {
      process.stderr.write('[vertex] 请求 model=' + modelId + ' 响应 modelVersion=' + returned + '\n');
    }
    return payload;
  }

  // 从 candidates[0].content.parts[] 里找 inlineData。找不到图就把模型说的话带出来，
  // 否则用户只看到「未返回图像」，完全不知道是安全策略还是模型名错了。
  function extractImage(payload) {
    const candidate = Array.isArray(payload && payload.candidates) ? payload.candidates[0] : null;
    const parts = (candidate && candidate.content && candidate.content.parts) || [];
    for (const part of parts) {
      // 开了 thinking 的模型会把思考过程也放在 parts 里（part.thought = true）。
      // 里面偶尔也带 inlineData，那是「思考草图」，不是结果——取错就等于把草稿交给用户。
      if (!part || part.thought === true) continue;
      const inline = part.inlineData || part.inline_data;
      if (inline && typeof inline.data === 'string' && inline.data) {
        return Buffer.from(stripDataUrl(inline.data), 'base64');
      }
    }
    const said = parts.filter((part) => part && typeof part.text === 'string')
      .map((part) => part.text).join(' ').trim();
    const finish = candidate && candidate.finishReason ? `（finishReason=${candidate.finishReason}）` : '';
    const blocked = payload && payload.promptFeedback && payload.promptFeedback.blockReason
      ? `（提示词被拦截：${payload.promptFeedback.blockReason}）` : '';
    throw problem('VERTEX_NO_IMAGE', '模型没有返回图像' + finish + blocked
      + (said ? '：' + trimDetail(said) : '。') + '');
  }

  // 文生图（submitGenerate）随 generate 操作在 2026-12-11 下线，一并删除。
  // 它原本是这里唯一带 seed 与 target 尺寸的路径；现在每个操作都有底图，
  // 结果尺寸由画布决定，不再需要「按请求尺寸缩回去」。

  // tierOverride：放大要的档位来自用户选择（2K/4K），不能按输入尺寸推——
  // 按输入推的话「放大」永远只会拿到和原图同档的输出，等于没放大。
  // quality 只有面板的编辑/溶图会带：它决定思考量，直接换速度与准确度。
  const REFERENCE_ROLE_GUIDES = {
    style: '参考第 2 张图的整体视觉风格、质感与影调处理，应用于第 1 张底图：',
    scene: '将第 2 张图作为目标场景/背景参考，自然融入第 1 张底图中的主体：',
    lighting: '参考第 2 张图的布光方向、光线冷暖与阴影氛围，重塑第 1 张底图光影：',
    object: '参考第 2 张图中的核心元素与外观特征，融合到第 1 张底图：',
    color: '参考第 2 张图的色彩搭配与色调氛围，为第 1 张底图调色/上色：',
    text: '参考第 2 张图的字体风格与版面排版样式，处理第 1 张底图中的文字：',
    general: '结合第 2 张参考图的视觉特征，编辑第 1 张底图：'
  };

  async function prepareReferenceImage(refImg) {
    if (!refImg) return null;
    const { pngBytes } = await decodeCapture(refImg, undefined);
    return sharp(pngBytes)
      .resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
  }

  function withRefPrompt(prompt, options) {
    if (!options || !options.referenceBytes) return prompt;
    const guide = REFERENCE_ROLE_GUIDES[options.referenceRole] || REFERENCE_ROLE_GUIDES.general;
    return guide + (prompt || '');
  }

  function buildBody(inputBytes, prompt, padded, tierOverride, quality, options) {
    const thinking = thinkingOf(quality);
    // 只有抠图会传 background：它要的是「主体保留、背景透明」，输出必须是带 alpha 的 PNG。
    // 其余操作不传——传了模型会把整张图改成透明底，编辑结果贴回就成了一个洞。
    const background = options && options.background ? { background: options.background } : {};
    const parts = [
      { inlineData: { mimeType: 'image/png', data: inputBytes.toString('base64') } }
    ];
    if (options && options.referenceBytes) {
      parts.push({ inlineData: { mimeType: 'image/png', data: options.referenceBytes.toString('base64') } });
    }
    parts.push({ text: withRefPrompt(prompt, options) });
    return {
      contents: [{
        role: 'user',
        parts
      }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        ...(thinking || {}),
        imageConfig: {
          aspectRatio: padded.ratio,
          imageSize: tierOverride || imageSize || sizeTierFor(padded.width, padded.height),
          ...background
        }
      }
    };
  }

  // 二进制遮罩编辑的请求体（官方口径，2026-12-11 真机验过）：
  //   · 两段 inlineData，分别打 imageMetadata.referenceType = BASE_IMAGE / MASK；
  //   · **不传 imageConfig**：输出尺寸永远等于 BASE_IMAGE，传档位被忽略，传 4K/8K 反而 400；
  //   · **不传 seed**：NB3 收到 seed 直接 INVALID_ARGUMENT。
  function buildMaskBody(baseBytes, maskBytes, prompt, quality, options) {
    const thinking = thinkingOf(quality);
    const parts = [
      { inlineData: { mimeType: 'image/png', data: baseBytes.toString('base64') },
        imageMetadata: { referenceType: 'BASE_IMAGE' } },
      { inlineData: { mimeType: 'image/png', data: maskBytes.toString('base64') },
        imageMetadata: { referenceType: 'MASK' } }
    ];
    if (options && options.referenceBytes) {
      parts.push({ inlineData: { mimeType: 'image/png', data: options.referenceBytes.toString('base64') } });
    }
    parts.push({ text: withRefPrompt(prompt, options) });
    return {
      contents: [{
        role: 'user',
        parts
      }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], ...(thinking || {}) }
    };
  }

  // ── 选区编辑：二进制遮罩（NB3）────────────────────────────────────────
  //
  // 送的是「选区 + 上下文」那一块，但用遮罩明确告诉模型「只改白区、黑区保留」，
  // 回来再按遮罩羽化混合。与旧的「整块重画再矩形贴回」相比，差别就在那圈上下文：
  // 旧做法它会被轻微重画（实测 4 灰度级），照片上能看到一圈方框印子。
  async function renderMaskedRegion(pngBytes, maskBytes, info, canvas, selectionBounds, prompt, quality, options) {
    if (!maskBytes) throw problem('MASK_REQUIRED', '选区编辑需要选区遮罩，这次没有收到。');
    // 先二值化（顺带校验尺寸）：白=改、黑=留，全黑在这里就被拒，不花冤枉钱。
    const binary = await binaryMaskPng(maskBytes, canvas.width, canvas.height);
    if (!options || !options.allowWholeMask) {
      // 全白遮罩不花这次钱：它在语义上已经不是「改选区」，是「重画整张」。
      rejectWholeCanvas(binary.whitePixels / (canvas.width * canvas.height));
    }
    const frame = planMaskFrame(canvas, selectionBounds || info.selectionBounds || info.opaqueBounds);
    const region = frame.region;
    const width = region.right - region.left;
    const height = region.bottom - region.top;
    const crop = { left: region.left, top: region.top, width, height };

    let baseRegion = await sharp(pngBytes).extract(crop).png().toBuffer();
    // 官方要求底图完全不透明。画布里有透明区（扩图之后很常见）时用边缘外推补满：
    // 只影响「模型看到什么」，结果按遮罩贴回，补出来的像素不会落到成品上。
    if (info.transparentBounds && info.opaqueBounds) {
      const photo = {
        left: Math.max(0, info.opaqueBounds.left - region.left),
        top: Math.max(0, info.opaqueBounds.top - region.top),
        right: Math.min(width, info.opaqueBounds.right - region.left),
        bottom: Math.min(height, info.opaqueBounds.bottom - region.top)
      };
      if (photo.right > photo.left && photo.bottom > photo.top) {
        baseRegion = await buildExpandInput(baseRegion, { width, height }, photo);
      }
    }

    let maskRegion = await sharp(binary.png).extract(crop).png().toBuffer();
    if (frame.scale !== 1) {
      const sw = frame.send.width;
      const sh = frame.send.height;
      baseRegion = await sharp(baseRegion).resize(sw, sh, { fit: 'fill' }).png().toBuffer();
      // 缩放遮罩只能用最近邻，插值出来的灰边会被模型当成半透明选区。
      maskRegion = await sharp(maskRegion).resize(sw, sh, { fit: 'fill', kernel: 'nearest' })
        .greyscale().threshold(128).png().toBuffer();
    }

    const payload = await call(model, buildMaskBody(baseRegion, maskRegion, prompt, quality, options));
    const edited = await sharp(extractImage(payload)).resize(width, height, { fit: 'fill' }).png().toBuffer();
    const patched = await blendMaskRegion(pngBytes, edited, binary.png, region);
    return { patched, region, width, height, frame };
  }

  async function submitMaskedEdit(pngBytes, maskBytes, info, canvas, prompt, quality, options) {
    const { patched, width, height, frame } = await renderMaskedRegion(
      pngBytes, maskBytes, info, canvas, info.selectionBounds || info.opaqueBounds, prompt, quality, options
    );
    const taskId = 'vertex-' + randomUUID();
    pending.set(taskId, { source: patched, composite: null });
    process.stderr.write('[vertex] 遮罩编辑 画布 ' + canvas.width + 'x' + canvas.height
      + ' 取景 ' + width + 'x' + height + (frame.scale === 1 ? '' : '（缩放到 ' + frame.send.width + 'x' + frame.send.height + '）')
      + '，遮罩外逐像素保留\n');
    return {
      taskId,
      size: canvas.width + '*' + canvas.height,
      notice: frame.scale === 1 ? '' : '选区和画布偏大，本次把取景缩到 2K 内处理，选区细节会有轻微软化。',
      // 遮罩编辑不传 imageConfig，输出就是底图尺寸，所以档位由画布本身决定。
      cost: { channel: 'openai', label: 'gemini', model, imageCount: 1, tier: sizeTierFor(canvas.width, canvas.height) }
    };
  }

  const isSafetyBlock = (err) => Boolean(err && (err.httpStatus === 451
    || /451|content safety|safety policy|safety system|finishReason=SAFETY|PROHIBITED/i.test(String(err.message || ''))));

  // 送一块「取景」进去，拿回来同尺寸的一块。
  //
  // region 是画布坐标下要改的那块；photo 是原照片在 region 里的位置（扩图时照片只占
  // region 的一部分，剩下的就是新增区）。整个 region 会先补到标准比例再送模型，
  // 回来重采样 + 裁边，得到的就是 region 大小的成品，几何一次都没有被拉伸。
  async function renderRegion(pngBytes, region, photo, prompt, quality, options, timeoutMs, modelOverride) {
    const regionW = region.right - region.left;
    const regionH = region.bottom - region.top;
    const padded = planPaddedCanvas({ width: regionW, height: regionH });
    const inner = {
      left: photo.left - region.left + padded.left,
      top: photo.top - region.top + padded.top,
      right: photo.right - region.left + padded.left,
      bottom: photo.bottom - region.top + padded.top
    };
    // 取景图先按画布坐标裁出来，再补到标准比例。
    let crop = regionW === 0 || regionH === 0
      ? pngBytes
      : await sharp(pngBytes).extract({ left: region.left, top: region.top, width: regionW, height: regionH }).png().toBuffer();
    if (padded.width !== regionW || padded.height !== regionH) {
      // 先补成 padded 尺寸，才能让下面 buildExpandInput 的「照片在画布里的位置」
      // 和它要裁的源图对得上：那个函数是按「源图 == 目标画布」写的前提。
      // 补出来的底色活不下来——照片以外的地方会被边缘外推整块覆盖。
      crop = await sharp(crop).extend({
        left: padded.left,
        top: padded.top,
        right: padded.width - regionW - padded.left,
        bottom: padded.height - regionH - padded.top
      }).png().toBuffer();
    }
    const inputBytes = await buildExpandInput(crop, { width: padded.width, height: padded.height }, inner);

    // timeoutMs 走位置参数而不是塞进 options：options 是直接喂给 buildBody 的，
    // 混进去一个 buildBody 不认识的键，将来它若改成展开式传参就会悄悄进请求体。
    const useModel = modelOverride || model;
    const useQuality = modelOverride && !capsFor(useModel).thinking ? undefined : quality;
    const payload = await call(useModel, buildBody(inputBytes, prompt, padded, undefined, useQuality, options), timeoutMs);
    const raw = extractImage(payload);
    let out = await sharp(raw).resize(padded.width, padded.height, { fit: 'fill' }).png().toBuffer();
    if (padded.width !== regionW || padded.height !== regionH) {
      out = await sharp(out)
        .extract({ left: padded.left, top: padded.top, width: regionW, height: regionH })
        .png().toBuffer();
    }
    return { bytes: out, region, padded };
  }

  // ── 直通放大（NB3 的 task=UPSCALE）────────────────────────────────────
  //
  // 和「靠提示词重绘」的根本差别：这一步不生成新内容，只补细节，所以构图、文字、
  // LOGO 都不会变。代价是三件不能做的事——不拼提示词（任何非空文本都会被 400 拒掉）、
  // 不补画布（模型保持输入比例）、不传 aspectRatio（同属被拒字段）。
  async function submitDirectUpscale(pngBytes, canvas, tier) {
    const body = {
      contents: [{
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } }]
      }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: { task: 'UPSCALE', imageSize: tier }
      }
    };
    const payload = await call(model, body, UPSCALE_TIMEOUT_MS);
    let out = await sharp(extractImage(payload)).png().toBuffer();
    let got = await sharp(out).metadata();

    // 档位是「约」：输入 4:3、请求 2K，实测回来 2048×1536 或 2048×1600 都可能。
    // 比例跑偏时按长边裁回原比例——裁掉的是模型多画的那一条，不是把画面压扁。
    const want = canvas.width / canvas.height;
    const have = got.width / got.height;
    if (Math.abs(have - want) / want > 0.005) {
      const targetH = Math.round(got.width / want);
      const targetW = Math.round(got.height * want);
      const crop = targetH <= got.height
        ? { left: 0, top: Math.floor((got.height - targetH) / 2), width: got.width, height: targetH }
        : { left: Math.floor((got.width - targetW) / 2), top: 0, width: targetW, height: got.height };
      out = await sharp(out).extract(crop).png().toBuffer();
      got = await sharp(out).metadata();
      process.stderr.write('[vertex] 放大 比例校正 ' + have.toFixed(3) + ' → ' + (got.width / got.height).toFixed(3) + '\n');
    }

    const taskId = 'vertex-' + randomUUID();
    // 不带 target：放大要的正是模型原样给的那个尺寸，download 不能再缩回画布。
    pending.set(taskId, { source: out, composite: null });
    const tierSide = tier === '2K' ? 2048 : 4096;
    const side = Math.max(canvas.width, canvas.height);
    // 原图已经达到档位时，UPSCALE 反而会把图缩小（官方：4K 输入 + 2K 档 = 缩到 2K）。
    // 不说清楚，用户会以为「点了放大怎么变小了」。
    const notice = side >= tierSide
      ? `原图长边已经 ${side}px，达到 ${tier} 档，这一档不会再放大；要更大的图请选更高档。`
      : `已按 ${tier} 档直通放大：构图、文字与 LOGO 保持不变，只补细节纹理。`;
    process.stderr.write('[vertex] 放大(直通) ' + canvas.width + 'x' + canvas.height
      + ' → ' + got.width + 'x' + got.height + '（' + tier + '）\n');
    return {
      taskId,
      size: canvas.width + '*' + canvas.height,
      notice,
      // 用户选的那一档就是这次真正请求的档位（task=UPSCALE + imageSize=tier）。
      cost: { channel: 'openai', label: 'gemini', model, imageCount: 1, tier }
    };
  }

  // 放大与另外四件事的根本差别：结果**不回到画布尺寸**。
  //
  // 其余分支结尾都在缩回 canvas（那是「贴得回去」的前提），而放大要的正是那个更大的
  // 尺寸，所以这里单独一条路：只裁掉为了凑比例补出来的边，绝不缩放。
  // 一旦在这里顺手 resize 回画布，整个功能就等于没做——面板上写着 4K，拿回来还是原尺寸。
  async function submitUpscale(job) {
    const { pngBytes } = await decodeCapture(job.image, undefined);
    const meta = await sharp(pngBytes).metadata();
    const canvas = { width: meta.width, height: meta.height };
    const tier = job.tier === '2K' ? '2K' : '4K';
    // 两条路（v1.24.3）：用户显式选了就按选的走；没选（v1.24.2 及更早的面板不传这个字段）
    // 才按能力兜底——这样旧面板的行为一个字都不变，不会因为升级服务端而突然换了链路。
    // 但显式选「超分」而模型没有这个能力时必须当场拒绝：静默降级到重绘，等于让用户
    // 拿着一句「构图文字不变」的承诺去验收一张会被重画的图。
    const requested = job.upscaleMode;
    if (requested === 'direct' && !caps.upscale) {
      throw problem('UNSUPPORTED_OPTION', '当前模型没有超分能力，放大只能选「重绘」。');
    }
    const upscaleMode = requested || (caps.upscale ? 'direct' : 'redraw');
    if (upscaleMode === 'direct') return submitDirectUpscale(pngBytes, canvas, tier);

    // 画布比例不在标准档里时先补边、出图后裁回，避免模型把画面拉伸/裁切。
    // 补出来的边用边缘外推填充（buildExpandInput），模型看到的是连续画面而不是黑框。
    const padded = planPaddedCanvas(canvas);
    const paddedDiffers = padded.width !== canvas.width || padded.height !== canvas.height;
    // buildExpandInput 的前提是「源图已经等于目标画布」，所以先 extend 到 padded，
    // 再让它把照片以外的地方用边缘外推填满（这一步和 renderRegion 的做法一致）。
    const input = paddedDiffers ? await buildExpandInput(
      await sharp(pngBytes).extend({
        left: padded.left,
        top: padded.top,
        right: padded.width - canvas.width - padded.left,
        bottom: padded.height - canvas.height - padded.top
      }).png().toBuffer(),
      { width: padded.width, height: padded.height },
      { left: padded.left, top: padded.top, right: padded.left + canvas.width, bottom: padded.top + canvas.height }
    ) : pngBytes;

    // 强度决定提示词**主体**，用户描述只做**追加**。反过来（用户描述替换模板）就等于
    // 随手写一句「放大」把档位作废——三档立刻变成假的。
    const strength = job.upscaleStrength === 'light' || job.upscaleStrength === 'strong'
      ? job.upscaleStrength
      : 'standard';
    const template = UPSCALE_STRENGTH_PROMPTS[strength] || DEFAULT_UPSCALE_PROMPT;
    const extra = String(job.prompt || '').trim();
    const prompt = extra ? template + ' ' + extra : template;
    // thinkingLevel 跟着强度走（轻=MINIMAL / 标准=MEDIUM / 强=HIGH）。`buildBody` 里的
    // `thinkingOf()` 会按 caps.thinking 再挡一道：模型不支持时这个字段根本不会发出去。
    const thinking = strength === 'light' ? 'minimal' : strength === 'strong' ? 'high' : 'medium';
    const payload = await call(
      model,
      buildBody(input, prompt, { ...padded }, tier, thinking),
      REDRAW_UPSCALE_TIMEOUT_MS
    );
    let out = await sharp(extractImage(payload)).png().toBuffer();

    // 模型对「档位」的响应是「约」：请求 4K、输入 4:3，实测回来 4800×3584。
    // 所以裁切按反解出的 scale 走，不假设它是整数倍。
    let got = await sharp(out).metadata();
    if (paddedDiffers) {
      const scale = got.width / padded.width;
      const width = Math.min(got.width, Math.round(canvas.width * scale));
      const height = Math.min(got.height, Math.round(canvas.height * scale));
      const left = Math.min(got.width - width, Math.max(0, Math.round(padded.left * scale)));
      const top = Math.min(got.height - height, Math.max(0, Math.round(padded.top * scale)));
      out = await sharp(out).extract({ left, top, width, height }).png().toBuffer();
      got = await sharp(out).metadata();
      // 比例偏差大到裁不回去时留一行日志：用户只会看到「形状不对」，不会去看图。
      const want = canvas.width / canvas.height;
      const have = got.width / got.height;
      if (Math.abs(have - want) / want > 0.05) {
        process.stderr.write('[vertex] 放大 比例偏差 ' + have.toFixed(3) + ' vs ' + want.toFixed(3) + '\n');
      }
    }

    const taskId = 'vertex-' + randomUUID();
    // 注意这里**不带 target**：download() 只有看到 target 才会 resize，
    // 而放大要的正是模型原样给的那个尺寸。
    pending.set(taskId, { source: out, composite: null });
    process.stderr.write('[vertex] 放大(重绘/' + strength + ')' + canvas.width + 'x' + canvas.height
      + ' → ' + got.width + 'x' + got.height
      + '（' + tier + '，' + (got.width / canvas.width).toFixed(2) + '×）\n');
    // 强度越高，能改的东西越多，验收风险也越高——提示行必须跟着变。
    // 「轻」也不能承诺完全不变：只要走的是重绘，就可能动到小字。
    const notice = strength === 'light'
      ? '重绘放大（轻）：构图保持，纹理与边缘更实，小字可能被轻微改动。'
      : strength === 'strong'
        ? '重绘放大（强）：小字与 LOGO 可能被重画成相近的内容，证件、合同请人工核对。'
        : '重绘放大（标准）：构图与主体保持，纹理、小字、LOGO 可能与原图不同。';
    return {
      taskId,
      size: canvas.width + '*' + canvas.height,
      notice,
      // 旧模型这条路把 tier 当 tierOverride 传给 buildBody，出图也按这一档。
      cost: { channel: 'openai', label: 'gemini', model, imageCount: 1, tier }
    };
  }

  // 新增区「糊成一片」的兜底检测。
  //
  // 扩图最怕的不是接缝，是模型把延伸区画成一整块平滑渐变——接缝处颜色对得上，
  // 往右三十像素就只剩色块，和原图那层绒面/砖缝/木纹的密度完全不是一回事，
  // 放大一眼就看出是拼的。中转站那条路有 extensionFidelity 管这件事（判出 flat
  // 就换一种问法重画），Gemini 这边一直没人管：画平了也照收。
  //
  // 判据只取比值，不取绝对值：浅景深照片的新增区本来就该比照片更虚，所以阈值放得很松，
  // 只拦「整块几乎没有结构」这一种。照片区自己就没细节时（比值无意义）直接放过。
  const FLAT_RATIO = 0.45;

  async function stripDetailRatio(candidate, base, strips, bounds) {
    if (!bounds || !strips || !strips.length) return null;
    try {
      const cand = await sharp(candidate).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const photo = await sharp(base).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let stripSum = 0;
      let used = 0;
      for (const s of strips) {
        const w = Math.min(s.right, cand.info.width) - Math.max(s.left, 0);
        const h = Math.min(s.bottom, cand.info.height) - Math.max(s.top, 0);
        if (w < 8 || h < 8) continue;
        stripSum += detailEnergy(cand, s.left, s.right, s.top, s.bottom);
        used++;
      }
      if (!used) return null;
      const photoDetail = detailEnergy(photo, bounds.left, bounds.right, bounds.top, bounds.bottom);
      if (!(photoDetail > 0.5)) return null;
      const stripDetail = stripSum / used;
      return { stripDetail, photoDetail, ratio: stripDetail / photoDetail };
    } catch (err) {
      // 量不出来不算失败：宁可少一次重画，也不要因为统计出错把正常结果判废。
      process.stderr.write('[vertex] 扩图细节检测跳过：' + ((err && err.message) || err) + '\n');
      return null;
    }
  }

  // ── 抠图：整张图重出一版透明底的（Wave 2）──────────────────────────────
  //
  // 和遮罩编辑不是一条路：遮罩是「只改这块，其余逐字节保留」，抠图是「整张图
  // 重新画一版、背景透明」。所以它不传 mask，也不需要选区。
  // 2026-12-11 真机验过 background=TRANSPARENT：返回真 alpha PNG（透明像素 95.8%）。
  async function submitCutout(job) {
    if (!caps.transparent) {
      throw problem('UNSUPPORTED_OPERATION',
        '抠图需要支持透明底的模型（Nano Banana 3）。当前模型做不到透明背景，换模型后重试。');
    }
    const { pngBytes } = await decodeCapture(job.image, job.mask);
    const info = await inspectImage(pngBytes);
    const canvas = { width: info.width, height: info.height };
    const prompt = String(job.prompt || '').trim() || DEFAULT_CUTOUT_PROMPT;
    const view = { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
    const rendered = await renderRegion(pngBytes, view, view, prompt, job.quality, { background: 'TRANSPARENT' });

    const taskId = 'vertex-' + randomUUID();
    pending.set(taskId, { source: rendered.bytes, composite: null });
    process.stderr.write('[vertex] 抠图 画布 ' + canvas.width + 'x' + canvas.height
      + ' 补到 ' + rendered.padded.width + 'x' + rendered.padded.height + '，背景透明\n');
    return {
      taskId,
      size: canvas.width + '*' + canvas.height,
      // 抠图结果的用途就是「单独成层」，这一点得说清楚，否则用户会以为原图被替换了。
      notice: '抠图结果是透明底图层，已单独成层，原图层保持不动。',
      cost: { channel: 'openai', label: 'gemini', model, imageCount: 1,
        tier: imageSize || sizeTierFor(rendered.padded.width, rendered.padded.height) }
    };
  }

  // ── 拆层：按层数出 N 张透明底图（Wave 2）─────────────────────────────────
  //
  // 一次任务 = N 次 generateContent（候选是「同一层的多个变体」，不是不同层，
  // 所以 candidateCount 帮不上忙）。串行发：并发会让同一账号瞬时限流，
  // 而且后一层要看前一层的内容时也没有并发可言。
  // 代价是耗时与费用都乘 N——契约层与面板都必须提前说清（按张计费）。
  async function submitDecompose(job) {
    if (!caps.transparent) {
      throw problem('UNSUPPORTED_OPERATION',
        '拆层需要支持透明底的模型（Nano Banana 3）。当前模型做不到透明背景，换模型后重试。');
    }
    const { pngBytes } = await decodeCapture(job.image, job.mask);
    const info = await inspectImage(pngBytes);
    const canvas = { width: info.width, height: info.height };
    const total = Math.min(6, Math.max(2, Number(job.layers) || 4));
    const view = { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
    const sources = [];
    let tier = '';
    let failure = null;
    for (let index = 0; index < total; index++) {
      const prompt = decomposePrompt(index, total, job.prompt);
      try {
        const rendered = await renderRegion(pngBytes, view, view, prompt, job.quality, { background: 'TRANSPARENT' }, DECOMPOSE_TIMEOUT_MS);
        sources.push(rendered.bytes);
        tier = imageSize || sizeTierFor(rendered.padded.width, rendered.padded.height);
        process.stderr.write('[vertex] 拆层 ' + (index + 1) + '/' + total
          + ' 画布 ' + canvas.width + 'x' + canvas.height + ' 补到 '
          + rendered.padded.width + 'x' + rendered.padded.height + '，背景透明\n');
      } catch (error) {
        // 已经出的层不能跟着一起丢：那是付过钱的图，而且面板就是按张数计费的。
        // 一层都没成时仍然原样抛出——保留「为什么失败」的原话，不包装成半成品。
        if (!sources.length) throw error;
        failure = { index: index + 1, code: (error && error.code) || 'VERTEX_ERROR' };
        process.stderr.write('[vertex] 拆层 ' + (index + 1) + '/' + total
          + ' 失败（' + failure.code + '），保留已完成 ' + sources.length + ' 层\n');
        break;
      }
    }

    const done = sources.length;
    const taskId = 'vertex-' + randomUUID();
    pending.set(taskId, { sources });
    return {
      taskId,
      size: canvas.width + '*' + canvas.height,
      notice: failure
        ? '只拆出 ' + done + '/' + total + ' 层：第 ' + failure.index + ' 层失败（' + failure.code
          + '），后面的层没有继续请求，按 ' + done + ' 张计费；原图层保持不动。'
        : '已拆成 ' + total + ' 个透明底图层，按 ' + total + ' 张计费；原图层保持不动。',
      cost: { channel: 'openai', label: 'gemini', model, imageCount: done, tier }
    };
  }

  function extractResponseText(payload) {
    const candidate = Array.isArray(payload && payload.candidates) ? payload.candidates[0] : null;
    const parts = (candidate && candidate.content && candidate.content.parts) || [];
    return parts
      .filter((part) => part && part.thought !== true && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
      .trim();
  }

  async function detectTextItems(vlmBytes, region, canvas, userPrompt) {
    const envModel = String(visionModel || process.env.STUDIO_TEXT_EXTRACT_MODEL || '').trim();
    const cacheKey = root + '|' + model;
    const cached = extractModelCache.get(cacheKey);
    const modelOrder = isGoogleHost ? TEXT_EXTRACT_MODELS : RELAY_TEXT_EXTRACT_MODELS;
    const candidates = [];
    for (const m of [envModel, cached, ...modelOrder, model]) {
      const id = String(m || '').trim();
      if (id && candidates.indexOf(id) < 0) candidates.push(id);
    }
    const prompt = buildTextExtractPrompt(userPrompt);
    const probeTimeoutMs = Math.min(requestTimeoutMs, VLM_PROBE_TIMEOUT_MS);
    let lastError = null;
    let lastEmpty = null;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const hasMore = i < candidates.length - 1;
      const isImageModel = /nano-banana|\bnb3\b|-image\b/i.test(cand);
      const body = {
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/jpeg', data: vlmBytes.toString('base64') } },
            { text: prompt }
          ]
        }],
        generationConfig: {
          temperature: 0.1,
          ...(isImageModel ? {} : { responseMimeType: 'application/json' })
        }
      };
      try {
        const payload = await call(cand, body, probeTimeoutMs);
        const rawText = extractResponseText(payload);
        if (!rawText) {
          lastError = problem('TEXT_EXTRACT_INVALID', `模型「${cand}」未返回文字识别文本。`);
          continue;
        }
        const items = parseExtractedText(rawText, region, canvas);
        if (!items.length && cand === PROBE_MODEL && hasMore) {
          // 轻量兜底模型偶发空列表误判时，继续向后续更强模型（如当前主模型）复核，不直接断定无文字
          lastEmpty = items;
          process.stderr.write('[vertex] 提字模型 ' + cand + ' 未识别到文字，尝试下一候选复核\n');
          continue;
        }
        if (cand !== PROBE_MODEL) extractModelCache.set(cacheKey, cand);
        return items;
      } catch (error) {
        const code = error && error.code;
        if (code === 'VERTEX_MODEL_MISSING'
          || code === 'VERTEX_REQUEST_FAILED'
          || code === 'VERTEX_TIMEOUT'
          || code === 'VERTEX_RESPONSE'
          || code === 'TEXT_EXTRACT_INVALID') {
          const msg = String(error.message || '');
          const isMissingOrNoChannel = code === 'VERTEX_MODEL_MISSING'
            || (error.httpStatus === 503 && /无可用渠道|no available|invalid_request|model/i.test(msg));
          const isImageSafetyNoise = isImageModel && (error.httpStatus === 451
            || /451|content safety|safety policy/i.test(msg));
          if (!((isImageSafetyNoise || isMissingOrNoChannel) && lastError)) lastError = error;
          process.stderr.write('[vertex] 提字模型 ' + cand + ' 不可用（' + code + '），尝试下一候选\n');
          continue;
        }
        throw error;
      }
    }
    if (lastEmpty) return lastEmpty;
    throw lastError || problem('TEXT_EXTRACT_FAILED', '未能从画面中提取文字结构，请稍后重试。');
  }

  async function submitExtractText(job) {
    const layerDepth = job.layerDepth === 'bg_subject_text' ? 'bg_subject_text' : 'bg_text';
    if (layerDepth === 'bg_subject_text' && !caps.transparent) {
      throw problem('UNSUPPORTED_OPERATION',
        '含主体分层需要支持透明底的模型（Nano Banana 3）。当前模型不支持透明背景，切回「底图·文字层」或换「香蕉 3」后重试。');
    }
    const { pngBytes, maskBytes } = await decodeCapture(job.image, job.mask);
    const info = await inspectImage(pngBytes, maskBytes);
    const canvas = { width: info.width, height: info.height };

    let binarySel = null;
    let extractRegion = { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
    if (maskBytes) {
      binarySel = await binaryMaskPng(maskBytes, canvas.width, canvas.height);
      if (info.selectionBounds) {
        extractRegion = {
          left: Math.max(0, Math.min(canvas.width - 1, info.selectionBounds.left)),
          top: Math.max(0, Math.min(canvas.height - 1, info.selectionBounds.top)),
          right: Math.max(1, Math.min(canvas.width, info.selectionBounds.right)),
          bottom: Math.max(1, Math.min(canvas.height, info.selectionBounds.bottom))
        };
      }
    }

    const regW = Math.max(1, extractRegion.right - extractRegion.left);
    const regH = Math.max(1, extractRegion.bottom - extractRegion.top);
    let vlmPipeline = sharp(pngBytes);
    if (regW !== canvas.width || regH !== canvas.height) {
      vlmPipeline = vlmPipeline.extract({ left: extractRegion.left, top: extractRegion.top, width: regW, height: regH });
    }
    if (Math.max(regW, regH) > 1280) {
      vlmPipeline = vlmPipeline.resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true });
    }
    // 提字 OCR 送 JPEG（体积缩小 ~10 倍、显著减少中转超时），消字与像素差校准仍保留无损 pngBytes
    const vlmBytes = await vlmPipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();

    const items = await detectTextItems(vlmBytes, extractRegion, canvas, job.prompt);
    if (!items.length) {
      throw problem('NO_TEXT_FOUND', '未在当前画面中识别到可转换的文字。请确认画面包含清晰文字，或框选文字区域后重试。');
    }

    const localBadge = await fillCompactBadgesLocally(pngBytes, items, canvas, binarySel ? binarySel.png : null);
    const basePng = localBadge.pngBytes;
    const remainingItems = items.filter((_, i) => !localBadge.handledIndices.has(i));
    const textMask = remainingItems.length
      ? await buildTextMask(remainingItems, canvas, binarySel ? binarySel.png : null, basePng)
      : { maskPng: null, unionBounds: null, whitePixels: 0 };
    if (!localBadge.handledIndices.size && (!textMask.unionBounds || textMask.whitePixels === 0)) {
      throw problem('NO_TEXT_FOUND', '选区内未识别到可转换的文字，请重新框选文字区域后重试。');
    }

    const erasePrompt = buildTextErasePrompt(job.prompt);
    const coverage = textMask.whitePixels / (canvas.width * canvas.height);
    let eraseModel = model;
    let eraseFallbackNote = '';

    async function renderRegionWithSafetyFallback(frameRegion, promptText, passQuality) {
      try {
        const rendered = await renderRegion(basePng, frameRegion, frameRegion, promptText, passQuality);
        return await blendMaskRegion(basePng, rendered.bytes, textMask.maskPng, frameRegion);
      } catch (retryErr) {
        const canBorrowFlash2 = isSafetyBlock(retryErr) && /nano-banana-3|\bnb3\b/i.test(model) && native;
        if (!canBorrowFlash2) {
          if (isSafetyBlock(retryErr)) {
            throw problem('VERTEX_REQUEST_FAILED', retryErr.message + '（提示：画面或文字触发了渠道安全审核，可尝试框选局部文字或切换到「香蕉 2」重试）');
          }
          throw retryErr;
        }
        process.stderr.write('[vertex] NB3 局部重绘仍触发安全策略（451），自动借用 gemini-3.1-flash-image（香蕉 2）补全无字底图\n');
        try {
          const rendered2 = await renderRegion(
            basePng,
            frameRegion,
            frameRegion,
            buildTextEraseFallbackPrompt(job.prompt),
            undefined,
            undefined,
            undefined,
            'gemini-3.1-flash-image'
          );
          eraseModel = 'gemini-3.1-flash-image';
          eraseFallbackNote = '因「香蕉 3」触发渠道内容安全拦截（451），已自动借用「香蕉 2」补全无字底图并逐字节锁死非文字区。';
          return await blendMaskRegion(basePng, rendered2.bytes, textMask.maskPng, frameRegion);
        } catch (flash2Err) {
          if (isSafetyBlock(flash2Err)) {
            throw problem('VERTEX_REQUEST_FAILED', flash2Err.message + '（提示：画面触发渠道安全审核，请尝试在 PS 中先用选区单独框住文字区域后再运行）');
          }
          throw flash2Err;
        }
      }
    }

    let cleanBgBytes;
    if (!textMask.unionBounds || textMask.whitePixels === 0) {
      cleanBgBytes = basePng;
    } else if (caps.mask && coverage < 0.9) {
      try {
        const res = await renderMaskedRegion(
          basePng,
          textMask.maskPng,
          info,
          canvas,
          textMask.unionBounds,
          erasePrompt,
          job.quality,
          { allowWholeMask: true }
        );
        cleanBgBytes = res.patched;
      } catch (err) {
        if (!isSafetyBlock(err)) throw err;
        process.stderr.write('[vertex] 提字遮罩擦除触发安全策略（451），改用局部重绘形态重试\n');
        const frame = planMaskFrame(canvas, textMask.unionBounds);
        cleanBgBytes = await renderRegionWithSafetyFallback(frame.region, buildTextEraseFallbackPrompt(job.prompt), job.quality);
      }
    } else {
      const frame = planMaskFrame(canvas, textMask.unionBounds);
      try {
        const rendered = await renderRegion(basePng, frame.region, frame.region, erasePrompt, job.quality);
        cleanBgBytes = await blendMaskRegion(basePng, rendered.bytes, textMask.maskPng, frame.region);
      } catch (err) {
        if (!isSafetyBlock(err)) throw err;
        process.stderr.write('[vertex] 提字局部重绘触发安全策略（451），换用中性修复提示重试\n');
        cleanBgBytes = await renderRegionWithSafetyFallback(frame.region, buildTextEraseFallbackPrompt(job.prompt), job.quality);
      }
    }

    const refinedItems = await refineTextBoxesFromDiff(pngBytes, cleanBgBytes, items, canvas);

    const sources = [cleanBgBytes];
    if (layerDepth === 'bg_subject_text') {
      const fullView = { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
      const subjectRendered = await renderRegion(
        cleanBgBytes,
        fullView,
        fullView,
        DEFAULT_CUTOUT_PROMPT,
        job.quality,
        { background: 'TRANSPARENT' }
      );
      sources.push(subjectRendered.bytes);
    }

    const taskId = 'vertex-' + randomUUID();
    pending.set(taskId, sources.length > 1 ? { sources, textLayers: refinedItems } : { source: sources[0], textLayers: refinedItems });
    process.stderr.write('[vertex] 提字分层 画布 ' + canvas.width + 'x' + canvas.height
      + ' model=' + model + ' 识别 ' + refinedItems.length + ' 组文字，交付 ' + sources.length + ' 个图像层\n');
    return {
      taskId,
      size: canvas.width + '*' + canvas.height,
      textLayers: refinedItems,
      notice: (eraseFallbackNote ? eraseFallbackNote + ' ' : '')
        + '已识别 ' + refinedItems.length + ' 组可编辑文字并无痕擦除文字区域（原图层保持不动）。',
      cost: {
        channel: 'openai',
        label: 'gemini',
        model: eraseModel,
        ...(layerDepth === 'bg_subject_text' && eraseModel !== model ? { models: [eraseModel, model] } : {}),
        imageCount: sources.length,
        tier: imageSize || sizeTierFor(canvas.width, canvas.height)
      }
    };
  }

  async function submitImageTask(job) {
    const { pngBytes, maskBytes } = await decodeCapture(job.image, job.mask);
    const info = await inspectImage(pngBytes, maskBytes);
    const canvas = { width: info.width, height: info.height };
    const isExpand = job.operation === 'expand';
    // ── 扩图：整张画布取景，合成时只取新增条带 ──────────────────────────────
    if (isExpand) {
      // 和另外两个供应商同一条规矩：Photoshop 传来的图层范围是几何真值，
      // alpha 反推只作备胎（照片边缘的半透明描边会让反推偏大）。
      let bounds = saneBounds(job.canvasBounds, canvas);
      if (!bounds) bounds = saneBounds(info.opaqueBounds, canvas);
      if (!bounds) {
        throw problem('NO_EXPAND_AREA', '画布上看不出清晰的「原图 + 透明扩展区」。请先把画布拉大、让原图贴住其中一侧后重试。');
      }
      const view = { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
      const strips = expandStrips(canvas.width, canvas.height, bounds);
      const prompt = buildExpandPrompt(job.prompt, { bounds, canvas, masked: false });
      let rendered = await renderRegion(pngBytes, view, bounds, prompt);
      const quality = await stripDetailRatio(rendered.bytes, pngBytes, strips, bounds);
      if (quality) {
        process.stderr.write('[vertex] 扩图新增区细节 ' + quality.stripDetail.toFixed(2)
          + ' / 照片 ' + quality.photoDetail.toFixed(2) + ' = ' + quality.ratio.toFixed(2) + '\n');
        if (quality.ratio < FLAT_RATIO) {
          process.stderr.write('[vertex] 新增区几乎没有结构（比值 ' + quality.ratio.toFixed(2)
            + ' < ' + FLAT_RATIO + '），按「上一版糊成一片」重画一次\n');
          const retryPrompt = buildExpandPrompt(job.prompt, {
            bounds, canvas, masked: false, attempt: 2, reason: 'flat'
          });
          const second = await renderRegion(pngBytes, view, bounds, retryPrompt);
          const again = await stripDetailRatio(second.bytes, pngBytes, strips, bounds);
          if (again) {
            process.stderr.write('[vertex] 重画后细节比值 ' + again.ratio.toFixed(2) + '\n');
            if (again.ratio > quality.ratio) rendered = second;
          }
        }
      }
      const composite = {
        window: { left: 0, top: 0, right: canvas.width, bottom: canvas.height },
        strips,
        frame: canvas,
        bounds,
        base: pngBytes
      };
      const taskId = 'vertex-' + randomUUID();
      pending.set(taskId, { source: rendered.bytes, composite });
      process.stderr.write('[vertex] 扩图 画布 ' + canvas.width + 'x' + canvas.height
        + ' 补到 ' + rendered.padded.width + 'x' + rendered.padded.height + '（' + rendered.padded.ratio + '）'
        + ' 档位 ' + (imageSize || sizeTierFor(rendered.padded.width, rendered.padded.height))
        + '，合成只取新增条带 ' + strips.length + ' 条\n');
      return { taskId, size: canvas.width + '*' + canvas.height, notice: '',
        // 扩图这次真正请求的档位就是 buildBody 算出来的那个（补画布后的尺寸）。
        cost: { channel: 'openai', label: 'gemini', model, imageCount: 1, tier: imageSize || sizeTierFor(rendered.padded.width, rendered.padded.height) } };
    }

    // ── 选区编辑 ─────────────────────────────────────────────────────────
    // 模型支持二进制遮罩时走 mask 直通（只改白区、遮罩外逐字节保留）；
    // 旧模型没有这个能力，保持「选区 + 30% 上下文整块重画再贴回」。
    //
    // 为什么不整张送：模型会顺手把整幅重画一遍，选区边缘于是对不上（照片里
    // 「键盘按键变大」就是这么来的）。取景之后模型只在原生尺度上动那一块。
    const selection = info.selectionKind === 'inside' ? info.selectionBounds : null;
    const selectionRatio = selection
      ? ((selection.right - selection.left) * (selection.bottom - selection.top)) / (canvas.width * canvas.height)
      : 0;
    // 保护选区语义同样适用于带 protectMask 的换景/调色/重打光/翻译等整图编辑
    const wholeRetouchSelection = Boolean((job.retouchStrength || job.portraitStrength) && selectionRatio >= WHOLE_SELECTION_RATIO);
    // 溶图软框选（softMask=true）：不走硬二值遮罩锁死选区外，而是把选区外扩 30% 上下文交给模型
    // 自然生成接触阴影与环境反光，避免 NB3 二值 mask 把阴影一刀切在选区边缘。
    const resolveEditPrompt = (raw) => {
      if (job.portraitStrength) return buildPortraitPrompt(raw, job.portraitStrength);
      if (job.retouchStrength) return buildRetouchPrompt(raw, job.retouchStrength, { whiteBg: !!job.whiteBg });
      if (job.presetTool) return buildPresetToolPrompt({ ...job, prompt: raw });
      if (job.softMask) return buildBlendPrompt(raw);
      return String(raw || '').trim() || DEFAULT_EDIT_PROMPT;
    };
    const referenceBytes = job.referenceImage ? await prepareReferenceImage(job.referenceImage) : null;
    const varLocksStyle = job.presetTool === 'variation'
      && (normalizeVariationKeeps(job.variationKeep).locks.includes('style') || job.variationKeep === 'style');
    const effectiveRefRole = (job.referenceRole || 'general') === 'style' && varLocksStyle
      ? 'scene'
      : (job.referenceRole || 'general');
    const refOpts = referenceBytes ? { referenceBytes, referenceRole: effectiveRefRole } : undefined;
    const useHardMask = caps.mask && !job.softMask;
    if (job.operation === 'editMasked' && !wholeRetouchSelection && useHardMask && maskBytes && info.selectionKind !== 'transparentBorder') {
      const maskPrompt = resolveEditPrompt(job.prompt);
      return submitMaskedEdit(pngBytes, maskBytes, info, canvas, maskPrompt, job.quality, refOpts);
    }
    if (job.operation === 'editMasked' && !wholeRetouchSelection && selection) {
      const prompt = resolveEditPrompt(job.prompt);
      if (useHardMask) return submitMaskedEdit(pngBytes, maskBytes, info, canvas, prompt, job.quality, refOpts);
      // 没有遮罩能力的老模型只能靠选区矩形：同样是「框满整张 = 整图重绘」，一样要拦。
      rejectWholeCanvas(((selection.right - selection.left) * (selection.bottom - selection.top))
        / (canvas.width * canvas.height));
      const marginX = Math.round((selection.right - selection.left) * 0.3);
      const marginY = Math.round((selection.bottom - selection.top) * 0.3);
      const region = {
        left: Math.max(0, selection.left - marginX),
        top: Math.max(0, selection.top - marginY),
        right: Math.min(canvas.width, selection.right + marginX),
        bottom: Math.min(canvas.height, selection.bottom + marginY)
      };
      const rendered = await renderRegion(pngBytes, region, region, prompt, job.quality, refOpts);
      const patched = await blendRegionFeathered(pngBytes, rendered.bytes, region, selection, canvas);
      const taskId = 'vertex-' + randomUUID();
      pending.set(taskId, { source: patched, composite: null });
      process.stderr.write('[vertex] 选区编辑 画布 ' + canvas.width + 'x' + canvas.height
        + ' 只送选区 ' + (region.right - region.left) + 'x' + (region.bottom - region.top)
        + '（含 30% 上下文，边缘平滑羽化贴回）\n');
      return { taskId, size: canvas.width + '*' + canvas.height, notice: '',
        // 送出去的是「选区 + 30% 上下文」那一块，出图尺寸按那块的大小算钱。
        cost: { channel: 'openai', label: 'gemini', model, imageCount: 1, tier: imageSize || sizeTierFor(rendered.padded.width, rendered.padded.height) } };
    }

    // ── 整张重绘（editWhole，或选区识别不出来的兜底）───────────────────────
    const prompt = resolveEditPrompt(job.prompt);
    const fullRect = { left: 0, top: 0, right: canvas.width, bottom: canvas.height };
    let rendered;
    let usedModel = model;
    let safetyNotice = '';
    try {
      rendered = await renderRegion(pngBytes, fullRect, fullRect, prompt, job.quality, refOpts);
    } catch (err) {
      if (!isSafetyBlock(err)) throw err;
      const canBorrowFlash2 = /nano-banana-3|\bnb3\b/i.test(model) && native;
      if (!canBorrowFlash2) {
        throw problem(err.code || 'VERTEX_REQUEST_FAILED',
          err.message + '（提示：当前画面或描述触发渠道安全审核 451，可尝试微调描述文案，或切换到「香蕉 2」/「GPT」重试）');
      }
      const fallbackPrompt = job.presetTool === 'variation'
        ? buildVariationFallbackPrompt(job.prompt, job.variationStrength, job.variationKeep, {
            hasReference: Boolean(refOpts),
            textMode: job.variationText
          })
        : prompt;
      process.stderr.write('[vertex] NB3 整图编辑触发安全策略（451），自动借用 gemini-3.1-flash-image（香蕉 2）重试\n');
      try {
        rendered = await renderRegion(
          pngBytes, fullRect, fullRect, fallbackPrompt,
          undefined, refOpts, undefined, 'gemini-3.1-flash-image'
        );
        usedModel = 'gemini-3.1-flash-image';
        safetyNotice = '因「香蕉 3」触发渠道内容安全拦截（451），已自动借用「香蕉 2」完成本次生成。';
      } catch (flash2Err) {
        if (isSafetyBlock(flash2Err)) {
          throw problem(flash2Err.code || 'VERTEX_REQUEST_FAILED',
            flash2Err.message + '（提示：当前底图或描述在「香蕉 3 / 香蕉 2」均触发渠道安全审核 451，可尝试切换「GPT」渠道或调整描述后重试）');
        }
        throw flash2Err;
      }
    }
    let finalBytes = rendered.bytes;
    if (job.operation === 'editWhole' && job.protectMask) {
      const { pngBytes: protectBytes } = await decodeCapture(job.protectMask, undefined);
      finalBytes = await applyProtectMask(pngBytes, finalBytes, protectBytes, canvas);
    }
    const taskId = 'vertex-' + randomUUID();
    pending.set(taskId, { source: finalBytes, composite: null });
    process.stderr.write('[vertex] 整图编辑 画布 ' + canvas.width + 'x' + canvas.height
      + ' model=' + usedModel + ' 补到 ' + rendered.padded.width + 'x' + rendered.padded.height + '\n');
    return { taskId, size: canvas.width + '*' + canvas.height, notice: safetyNotice,
      cost: { channel: 'openai', label: 'gemini', model: usedModel, imageCount: 1, tier: imageSize || sizeTierFor(rendered.padded.width, rendered.padded.height) } };
  }

  async function submit(job) {
    if (!job || !job.operation) throw problem('INVALID_JOB', '任务缺少操作类型。');
    if (!job.image) throw problem('IMAGE_MISSING', '这个操作需要底图。');
    // 必须写在 submitImageTask 之前：那个函数对「不是 expand、不是 editMasked」的
    // 一律按整张重绘处理，并且会缩回画布尺寸——放大掉进去就是「点放大、等一分钟、
    // 拿到一张原尺寸的图，界面还写着成功」。未识别的操作同样不许落到那里。
    if (job.operation === 'upscale') return submitUpscale(job);
    if (job.operation === 'cutout') return submitCutout(job);
    if (job.operation === 'decompose') return submitDecompose(job);
    if (job.operation === 'extractText') return submitExtractText(job);
    if (job.operation !== 'editMasked' && job.operation !== 'editWhole' && job.operation !== 'expand') {
      throw problem('INVALID_OPERATION', '这个渠道不认识该操作。');
    }
    const result = await submitImageTask(job);
    // 质量档对旧模型不存在（能力表 thinking=false）：与其让面板上那个旋钮悄悄失效，
    // 不如在回执里说一句——用户下次就知道换模型才有用。
    if (job.quality && !caps.thinking && result) {
      const note = '当前模型不支持质量档，本次按默认质量出图。';
      result.notice = result.notice ? result.notice + ' ' + note : note;
    }
    return result;
  }

  async function poll(taskId) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(taskId || ''))) throw problem('INVALID_TASK_ID', '任务编号无效。');
    // generateContent 是同步的：提交时就拿到了图，这里只是把结果交出去。
    // 不能在这里删缓存——download 还要按同一个 id 取字节。
    const item = pending.get(taskId);
    if (!item) throw problem('RESULT_UNAVAILABLE', '结果已失效。');
    // 拆层一次交回 N 张：地址带上序号，面板按下标逐张下载。
    const count = item.sources ? item.sources.length : 1;
    const resultUrls = count > 1
      ? item.sources.map((_, index) => 'vertex-inline:' + taskId + '/' + index)
      : ['vertex-inline:' + taskId];
    return { status: 'SUCCEEDED', resultUrls, errorCode: null };
  }

  async function download(url) {
    const text = String(url || '');
    if (!text.startsWith('vertex-inline:')) throw problem('RESULT_URL', '结果地址无效。');
    const match = /^vertex-inline:([A-Za-z0-9_-]+)(?:\/(\d+))?$/.exec(text);
    if (!match) throw problem('RESULT_URL', '结果地址无效。');
    const key = match[1];
    const index = match[2] === undefined ? 0 : Number(match[2]);
    const item = pending.get(key);
    if (!item) throw problem('RESULT_UNAVAILABLE', '结果已失效。');
    // 多图任务不能在第一张下载后就把缓存删掉，否则后面几张全变「结果已失效」。
    // 单图仍按旧行为立即删——它没有第二次下载的可能，留着只是占内存。
    if (!item.sources) pending.delete(key);
    if (item.sources) {
      if (!item.sources[index]) throw problem('RESULT_UNAVAILABLE', '这一层的结果已失效。');
      try { return await sharp(item.sources[index]).png().toBuffer(); }
      catch { throw problem('RESULT_IMAGE', '结果图像无法读取。'); }
    }
    if (item.composite) {
      try { return await composeExpand(item.source, item.composite); }
      catch { throw problem('RESULT_IMAGE', '结果图像无法读取。'); }
    }
    try {
      // 结果尺寸一律由画布决定（扩图走 composite，编辑与放大本身已是目标尺寸），
      // 文生图那条「按请求尺寸缩回去」的分支随 generate 一起下线了。
      return await sharp(item.source).png().toBuffer();
    }
    catch { throw problem('RESULT_IMAGE', '结果图像无法读取。'); }
  }

  // Express Mode 不支持 GET /models，所以这里直接回内置清单（按端点选的那一份）：
  // 谁调用都不会再产生一次注定 401 的请求。
  async function listModels() {
    return catalog.slice();
  }

  return { submit, poll, download, listModels, model, root };
}

module.exports = {
  createVertexProvider,
  isVertexBaseUrl,
  isGeminiNativeBaseUrl,
  isVertexApiKey,
  isVertexChannel,
  isVertexExpress,
  isForeignKey,
  vertexRoot,
  vertexGenerateUrl,
  sizeTierFor,
  planPaddedCanvas,
  PROBE_MODEL,
  IMAGE_MODELS,
  GEMINI_NATIVE_MODELS,
  VERTEX_MODELS,
  MODEL_CAPS,
  capsFor,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DECOMPOSE_TIMEOUT_MS,
  REDRAW_UPSCALE_TIMEOUT_MS,
  // 探针复用同一套归因：连不上 ≠ 等太久，两边文案不能各说一套。
  classifyNetError,
  connectHint
};
