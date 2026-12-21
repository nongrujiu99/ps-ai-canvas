'use strict';

const fs = require('fs');
const path = require('path');
const { createServer } = require('./server');
const { createJobManager } = require('./jobs');
const { createOpenAiCompatProvider } = require('./providers/openai-compat');
const { createVertexProvider, isVertexChannel } = require('./providers/vertex');
const { createBflProvider } = require('./providers/bfl');
const { createChannelStore, ROUTE_LABELS } = require('./channel-store');
const { createChannelProbe } = require('./channel-probe');
const { loadClientToken } = require('./client-token');
const { isRelayBillingCandidate, fetchTokenUsed, deltaUsd, comflyUnitUsd } = require('./relay-usage');

// 扩图路由的落盘记录（service/expand-history.log）。
//
// 为什么单独写一份：面板会自己重启服务（"启动服务"按钮），stdout / stderr 的重定向
// 随之丢失，service.err.log 被清成 0 字节——用户报「边缘还是明显」时，连这一单走的
// 是 FLUX 还是 Gemini、照片多大、扩了多少都查不到，只能靠猜。这个文件只追加不覆盖，
// 一行一单，定位问题时就 grep 它。
// 写失败不能影响出图，所以整体吞掉异常。
const EXPAND_HISTORY = path.join(__dirname, '..', 'expand-history.log');
function noteExpand(line) {
  // node --test 会跑真实的 /v1/jobs 流程（用假 provider），不排除的话测试尺寸
  // （3000×2500、1600×1200…）会混进真实记录里，排查时反而要先分辨真假。
  if (process.env.NODE_TEST_CONTEXT) return;
  try {
    fs.appendFileSync(EXPAND_HISTORY, new Date().toISOString() + '  ' + line + '\n');
  } catch (_) { /* 诊断日志写不进去不影响出图 */ }
}

// 渠道解析放在「每次任务」而不是「进程启动」，这样面板里换渠道立刻生效，不用重启服务。
//
// 渠道是按**操作**分配的，不是全局一个：
//   选区编辑 / 整图重绘 → Gemini
//   扩图               → FLUX（BFL）
//   放大               → Gemini
//
// 文生图（generate）已于 2026-12-11 下线：插件的定位是「改现有画面」，
// 凭空生成不属于这个场景。旧面板发过来会在契约层被 INVALID_OPERATION 拒绝。
//
// Gemini 走 OpenAI 兼容协议，地址填 Vertex 或 generativelanguage 时自动切到
// :generateContent 那套（两者的模型路径不同，见 providers/vertex.js）。
//
//   STUDIO_PROVIDER=openai
//   STUDIO_BASE_URL=https://api.example.com/v1
//   STUDIO_API_KEY=sk-xxx
//   STUDIO_MODEL=gpt-image-1
//   STUDIO_SIZES=1536x1024,1024x1024     （可选，覆盖尺寸档位）
//   STUDIO_MAX_PIXELS=4194304            （可选，覆盖送图上限）
// 大照片的扩图改走 Gemini 整图一次扩。
//
// 为什么不继续在 FLUX 里分块：分块的每一窗只看得到自己那一条（照片的一小段上下文
// + 待画的带子），窗与窗之间没有任何共同的画面参照。照片越大分得越多，每窗都在
// 独立构思「这条带子下面该是什么」——2026-11-27 实测：5504×3616 的画布被切成 7 段，
// 底部整条带子变成一排蓝色账本、一支烟和一张纸，和木桌毫无关系。羽化只能修
// 「接缝处的硬边」，修不了「内容不是同一个场景」，这是两件事。
//
// Gemini 这条路的区别是它**看得见整张照片**：画布补到标准比例后一次出图，我们只取
// 新增条带，原图像素零改动。代价是 4K 输出对 5504 宽的画布约 0.74×，条带会被放大
// 约 1.34×——轻微发虚，但内容是同一张桌子。宁可这样，也不要「清晰但完全不相干」。
//
// 阈值**不是** FLUX 的 20MB 上限（约 6.7MP）——那只是「能不能一次喂进去」，不代表
// 「喂进去好不好看」。2026-11-27 实测：1860×2048（3.6MP）的照片在 FLUX 单次扩图里
// 完全跑得动，但新增条带自带暗角、对比度偏低，接缝残差中位 9 灰阶、最大 20，
// 连跑几次都一样——这是模型的系统性偏差，不是随机失败，重试改变不了。
// 所以阈值按「质量」定在 3MP：到这个尺寸以上就让看得见整张照片的 Gemini 来扩。
//   STUDIO_EXPAND_LARGE_MP=6.7  恢复旧行为（只在 FLUX 吃不下时才借 Gemini）
//   STUDIO_EXPAND_LARGE=bfl     完全关掉这条旁路
// 没配 Gemini 的机器仍然走原来的分块，不会因为这条兜底彻底不能扩图。
const EXPAND_LARGE = String(process.env.STUDIO_EXPAND_LARGE || '').trim().toLowerCase() === 'bfl'
  ? 'bfl'
  : 'gemini';

const EXPAND_LARGE_MIN_MP = (() => {
  const value = Number(process.env.STUDIO_EXPAND_LARGE_MP);
  return Number.isFinite(value) && value > 0 ? value : 3;
})();

function photoRectOf(request) {
  const bounds = request && request.canvasBounds;
  if (!bounds) return null;
  const width = Math.round(Number(bounds.right) - Number(bounds.left));
  const height = Math.round(Number(bounds.bottom) - Number(bounds.top));
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

function photoOverLargeExpandBudget(photo) {
  return (photo.width * photo.height) / 1048576 > EXPAND_LARGE_MIN_MP;
}

function largeExpandNotice(photo) {
  const mp = (photo.width * photo.height / 1048576).toFixed(1);
  return '这张照片 ' + photo.width + '×' + photo.height + '（' + mp + 'MP）超过了 FLUX 扩图的质量阈值'
    + '（' + EXPAND_LARGE_MIN_MP + 'MP）。它的 expand 端点还能一次喂进去，但生成的新增条带会自带'
    + '暗角、对比度也偏低，和原图之间留下一道看得出颜色的接缝——重试也一样，那是模型的系统性'
    + '偏差，不是随机失败。所以这次改用 Gemini 整图一次扩，它看得见整张照片，新增区会延续'
    + '原来的场景。原图像素不会被改动。';
}

// 只在 submit 上补一句说明：面板的「提示」字段来自 submit 的返回值，而渠道本身
// 不知道自己是被临时借用的。
function withNotice(provider, notice) {
  return {
    submit: async (job) => {
      const out = await provider.submit(job);
      return { ...out, notice: [notice, out && out.notice].filter(Boolean).join(' ') };
    },
    poll: (taskId) => provider.poll(taskId),
    download: (url) => provider.download(url)
  };
}

// 对支持 /api/usage/token/ 的中转站，在 submit 前后各查一次只读累计用量，
// 只记录当次真实差值 actualUsd（不返回剩余额度）；若因异步延迟尚未入账，
// 则按已核对的 Comfly 账单单价写入 relayUsd，保证零延迟报出当次花费。
function withRelayUsage(provider, channel, opts) {
  if (!isRelayBillingCandidate(channel)) return provider;
  return {
    submit: async (job) => {
      const before = await fetchTokenUsed(channel, opts);
      const out = await provider.submit(job);
      const baseCost = out && out.cost && typeof out.cost === 'object' ? out.cost : {};
      if (before !== null) {
        const after = await fetchTokenUsed(channel, opts);
        const actualUsd = deltaUsd(before, after);
        if (actualUsd !== null) {
          return { ...out, cost: { ...baseCost, actualUsd } };
        }
      }
      const models = Array.isArray(baseCost.models) && baseCost.models.length ? baseCost.models : null;
      const tier = baseCost.tier || (job && job.tier);
      if (models) {
        const prices = models.map((m) => comflyUnitUsd(channel.baseUrl, m || channel.model, tier));
        if (prices.every((p) => p !== null)) {
          const relayUsd = prices.reduce((sum, p) => sum + p, 0);
          return { ...out, cost: { ...baseCost, relayUsd } };
        }
      }
      const model = baseCost.model || channel.model;
      const unitUsd = comflyUnitUsd(channel.baseUrl, model, tier);
      if (unitUsd !== null) {
        const count = Math.max(1, Number(baseCost.imageCount) || Number(job && job.n) || 1);
        return { ...out, cost: { ...baseCost, relayUsd: unitUsd * count } };
      }
      return out;
    },
    poll: (taskId) => provider.poll(taskId),
    download: (url) => provider.download(url)
  };
}

function createRuntime({ channelStore, providerFactory, channelProbe, allowedOrigins = ['null', 'file://', 'plugin://'], clientToken = loadClientToken() } = {}) {
  const channels = channelStore || createChannelStore();

  // 同步出图的渠道会一直等接口返回，画布大的时候远超默认值。允许部署方按需调大。
  const requestTimeoutMs = Number(process.env.STUDIO_REQUEST_TIMEOUT_MS) > 0
    ? Number(process.env.STUDIO_REQUEST_TIMEOUT_MS)
    : undefined;
  const jobTimeoutMs = Number(process.env.STUDIO_JOB_TIMEOUT_MS) > 0
    ? Number(process.env.STUDIO_JOB_TIMEOUT_MS)
    : undefined;

  const jobManager = createJobManager({
    timeoutMs: jobTimeoutMs,
    // request.operation 是 jobs.js 原样传下来的那份任务体，路由靠它决定走哪个渠道。
    providerFactory: async (request) => {
      const operation = request && request.operation;
      const gate = await channels.readiness(operation);
      if (!gate.ok) {
        // 「服务端没配渠道」以前用一句英文 missing settings 抛出去，面板显示
        // 「生成任务未完成」，用户完全不知道要去设置页填东西。这里把该配哪个渠道说清。
        const error = new Error(gate.reason);
        error.code = 'CHANNEL_NOT_CONFIGURED';
        throw error;
      }
      const channel = gate.channel;

      // 大照片扩图临时借用 Gemini：见文件顶部 EXPAND_LARGE 那段说明。
      // 放在按渠道分派之前，因为「扩图走 FLUX」是路由表的结论，而这里要改的是
      // 这一次任务——FLUX 单次能跑，但新增带的色差/暗角在重试之间是稳定的。
      if (operation === 'expand' && EXPAND_LARGE === 'gemini') {
        const photo = photoRectOf(request);
        if (photo && photoOverLargeExpandBudget(photo)) {
          const gemini = await channels.resolveChannel('gemini');
          if (gemini.baseUrl && gemini.apiKey && gemini.model) {
            const mp = (photo.width * photo.height / 1048576).toFixed(2);
            process.stderr.write('[route] 扩图 照片 ' + photo.width + 'x' + photo.height
              + '（' + mp + 'MP）超过 FLUX 质量阈值'
              + '（' + EXPAND_LARGE_MIN_MP + 'MP），改走 Gemini 整图一次扩\n');
            noteExpand('photo=' + photo.width + 'x' + photo.height + '(' + mp + 'MP) route=gemini'
              + ' model=' + (gemini.model || '?')
              + ' scales=' + JSON.stringify(request.scales || null));
            return withNotice(buildProvider(gemini), largeExpandNotice(photo));
          }
          process.stderr.write('[route] 扩图 照片 ' + photo.width + 'x' + photo.height
            + ' 超过 FLUX 质量阈值，但 Gemini 没配好，仍按 FLUX 处理\n');
        }
        if (photo) {
          noteExpand('photo=' + photo.width + 'x' + photo.height + '('
            + (photo.width * photo.height / 1048576).toFixed(2) + 'MP) route=bfl'
            + ' scales=' + JSON.stringify(request.scales || null));
        }
      }

      return buildProvider(channel);
    },
  });

  function buildProvider(channel) {
    if (providerFactory) return providerFactory(channel);
    if (channel.kind === 'bfl') return createBflProvider({ requestTimeoutMs, ...channel });
    // Vertex 是另一套协议（:generateContent + x-goog-api-key），不能交给
    // OpenAI 兼容适配器——那样会拿 Bearer 去敲 /images/edits，必然 401。
    const raw = isVertexChannel(channel)
      ? createVertexProvider({ requestTimeoutMs, ...channel })
      : createOpenAiCompatProvider({ requestTimeoutMs, ...channel });
    return withRelayUsage(raw, channel);
  }
  // 面板的「测试连通」只敲只读接口，不生成图：不花钱、几秒出结果。
  const probeChannel = channelProbe || createChannelProbe({ fetchImpl: fetch });
  return createServer({
    jobManager,
    channelStore: channels,
    channelTester: probeChannel,
    allowedOrigins,
    clientToken
  });
}

function start() {
  const port = Number(process.env.STUDIO_PORT || 32145);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid STUDIO_PORT');
  const clientToken = loadClientToken();
  const channels = createChannelStore();
  const server = createRuntime({ clientToken, channelStore: channels });
  server.listen(port, '127.0.0.1', async () => {
    process.stdout.write(`AI IMAGE STUDIO local service ready on 127.0.0.1:${port}\n`);
    const view = await channels.describe().catch(() => null);
    if (!view) {
      process.stdout.write('Routes: 无法读取渠道配置\n');
    } else {
      const line = ['editMasked', 'editWhole', 'expand', 'upscale']
        .map((operation) => operation + '→' + (ROUTE_LABELS[view.routes[operation]] || view.routes[operation]))
        .join('  ');
      process.stdout.write(`Routes: ${line}\n`);
      if (view.gemini.baseUrl) {
        process.stdout.write(`Gemini: ${view.gemini.baseUrl}  model=${view.gemini.model || '(未配置模型)'}${view.locked ? '  [env 锁定]' : ''}\n`);
      } else {
        process.stdout.write('Gemini: (未配置)\n');
      }
      process.stdout.write(`FLUX:   ${view.bfl.baseUrl}  model=${view.bfl.model || '(默认 flux-pro-1.1)'}\n`);
    }
    // Node 的 fetch 不读 HTTPS_PROXY（curl 读，Node 不读）。这两个渠道都在海外，
    // 用户却以为「系统代理开着就行」，于是连接失败时只会去改 Key 和模型名。
    // 启动时把这件事写在最前面，比事后从错误码反推便宜得多。
    const proxyEnv = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
    const proxyOn = process.env.NODE_USE_ENV_PROXY === '1' || process.argv.includes('--use-env-proxy');
    if (proxyEnv && !proxyOn) {
      process.stdout.write(`Proxy: 检测到 ${proxyEnv}，但 Node 默认不走它 —— 需要用 npm run start:proxy 启动，或开 TUN/全局模式\n`);
    }
    process.stdout.write(`Local connection code: ${clientToken}\n`);
  });
  server.on('error', (error) => {
    // 只写一句「could not start」用户根本不知道下一步做什么。端口占用是最常见的失败，
    // 单独给出可执行的提示，其余情况至少把错误码带出来。
    const code = error && error.code ? String(error.code) : 'UNKNOWN';
    const detail = code === 'EADDRINUSE' ? `端口 ${port} 已被占用（可能上一个本地服务还没退出）` : code;
    process.stderr.write(`AI IMAGE STUDIO local service could not start: ${detail}\n`);
    process.exitCode = 1;
  });
  return server;
}

if (require.main === module) start();

module.exports = { createRuntime, start, withRelayUsage };
