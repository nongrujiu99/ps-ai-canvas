'use strict';

const { createServer } = require('./server');
const { createJobManager } = require('./jobs');
const { createOpenAiCompatProvider } = require('./providers/openai-compat');
const { createVertexProvider, isVertexChannel } = require('./providers/vertex');
const { createBflProvider } = require('./providers/bfl');
const { createChannelStore, ROUTE_LABELS } = require('./channel-store');
const { createChannelProbe } = require('./channel-probe');
const { loadClientToken } = require('./client-token');

// 渠道解析放在「每次任务」而不是「进程启动」，这样面板里换渠道立刻生效，不用重启服务。
//
// 渠道是按**操作**分配的，不是全局一个：
//   选区编辑 / 整图重绘 → Gemini
//   扩图               → FLUX（BFL）
//   文生图             → 用户在面板里选
//
// Gemini 走 OpenAI 兼容协议，地址填 Vertex 时自动切到 :generateContent 那套。
//
//   STUDIO_PROVIDER=openai
//   STUDIO_BASE_URL=https://api.example.com/v1
//   STUDIO_API_KEY=sk-xxx
//   STUDIO_MODEL=gpt-image-1
//   STUDIO_SIZES=1536x1024,1024x1024     （可选，覆盖尺寸档位）
//   STUDIO_MAX_PIXELS=4194304            （可选，覆盖送图上限）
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
      if (channel.kind === 'bfl') {
        return providerFactory ? providerFactory(channel) : createBflProvider({ requestTimeoutMs, ...channel });
      }
      // Vertex 是另一套协议（:generateContent + x-goog-api-key），不能交给
      // OpenAI 兼容适配器——那样会拿 Bearer 去敲 /images/edits，必然 401。
      if (isVertexChannel(channel)) {
        return providerFactory ? providerFactory(channel) : createVertexProvider({ requestTimeoutMs, ...channel });
      }
      return providerFactory ? providerFactory(channel) : createOpenAiCompatProvider({ requestTimeoutMs, ...channel });
    },
  });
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
      const line = ['editMasked', 'editWhole', 'expand', 'generate']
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

module.exports = { createRuntime, start };
