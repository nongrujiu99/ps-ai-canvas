'use strict';

// 中转站（New API / One API）单次真实消耗查询。
//
// 只读 GET {origin}/api/usage/token/，对比出图前后 data.total_used 的差值，
// 按 New API 标准 500,000 quota = 1 USD 换算当次消耗；不读取、不返回账户或令牌剩余额度。
// 任何网络失败、超时、401/404 或非标准响应一律静默返回 null，绝不影响出图流程。

const QUOTA_PER_USD = 500000;
const DEFAULT_TIMEOUT_MS = 2500;
const GOOGLE_HOST_RE = /(^|\.)(generativelanguage|aiplatform)\.googleapis\.com$/i;

function rootOrigin(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function isRelayBillingCandidate(channel) {
  if (!channel || channel.kind === 'bfl' || !channel.apiKey) return false;
  const origin = rootOrigin(channel.baseUrl);
  if (!origin) return false;
  try {
    const host = new URL(origin).hostname;
    if (GOOGLE_HOST_RE.test(host)) return false;
  } catch {
    return false;
  }
  return true;
}

async function fetchTokenUsed(channel, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!isRelayBillingCandidate(channel) || typeof fetchImpl !== 'function') return null;
  const origin = rootOrigin(channel.baseUrl);
  const url = origin + '/api/usage/token/';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    if (controller && timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + channel.apiKey },
      signal: controller ? controller.signal : undefined
    });
    if (!res || !res.ok) return null;
    const payload = await res.json();
    const used = payload && payload.code === true && payload.data
      ? Number(payload.data.total_used)
      : NaN;
    if (!Number.isFinite(used) || used < 0) return null;
    return used;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function deltaUsd(beforeUsed, afterUsed) {
  if (typeof beforeUsed !== 'number' || typeof afterUsed !== 'number') return null;
  if (!Number.isFinite(beforeUsed) || !Number.isFinite(afterUsed)) return null;
  const diff = afterUsed - beforeUsed;
  if (!(diff > 0)) return null;
  return diff / QUOTA_PER_USD;
}

// 2026-12-20 根据 ai.comfly.org 导出账单（137 条真实消费）与 /api/pricing 校准的固定单价（USD/张）。
// 仅在 /api/usage/token/ 因异步延迟未即时入账时作为兜底，确保零延迟报出当次准确花费。
const COMFLY_HOST_RE = /(^|\.)ai\.comfly\.org$/i;
function comflyUnitUsd(baseUrl, model, tier) {
  const origin = rootOrigin(baseUrl);
  if (!origin) return null;
  try {
    if (!COMFLY_HOST_RE.test(new URL(origin).hostname)) return null;
  } catch {
    return null;
  }
  const m = String(model || '').toLowerCase().trim();
  const t = String(tier || '').toLowerCase().trim();
  const is4k = t === '4k' || m.endsWith('-4k');
  if (m.indexOf('gemini-nano-banana-3') === 0) return is4k ? 0.15 : 0.10;
  if (m.indexOf('gemini-3.1-flash-image') === 0) return is4k ? 0.137 : 0.10;
  if (m.indexOf('gemini-3-pro-image') === 0) return is4k ? 0.275 : 0.20;
  if (m.indexOf('gpt-image-2.6') === 0) return 0.10;
  if (m.indexOf('gpt-image-2.5') === 0) return 0.15;
  if (m.indexOf('gpt-image-2') === 0) return 0.06;
  return null;
}

module.exports = {
  QUOTA_PER_USD,
  isRelayBillingCandidate,
  fetchTokenUsed,
  deltaUsd,
  comflyUnitUsd
};
