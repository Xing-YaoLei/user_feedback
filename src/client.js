import { DiscoveryError, ErrorCodes } from './errors.js';

/**
 * 订阅端组合发现客户端：一次 HTTP 调用取回可互相接替的端点组。
 *
 * `fetchImpl` 可注入（测试用可控适配器）；默认使用 Node 26 内置全局 fetch。
 *
 * @param {string} baseUrl 发现服务地址，如 `http://127.0.0.1:8787`
 * @param {unknown} request 组合请求（roles / separation 等）
 * @param {Object} [options]
 * @param {typeof fetch} [options.fetchImpl] 注入的 fetch 实现
 * @param {string} [options.path] 接口路径，默认 `/v1/combinations`
 * @param {Record<string, string>} [options.headers] 额外请求头
 * @param {AbortSignal} [options.signal] 取消信号
 * @returns {Promise<Record<string, any>>} 发现结果信封（ok:true 或 ok:false）
 */
export async function discoverCombination(baseUrl, request, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new DiscoveryError(
      ErrorCodes.CLIENT_HTTP_ERROR,
      '当前运行环境没有全局 fetch，请通过 options.fetchImpl 注入适配器',
    );
  }
  const pathname = options.path ?? '/v1/combinations';
  const url = new URL(pathname, baseUrl);

  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(options.headers ?? {}) },
    body: JSON.stringify(request),
    signal: options.signal,
  });

  const text = await response.text();
  /** @type {any} */
  let payload;
  try {
    payload = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    throw new DiscoveryError(
      ErrorCodes.CLIENT_HTTP_ERROR,
      `发现服务返回非 JSON 响应（HTTP ${response.status}）：${text.slice(0, 200)}`,
      { status: response.status, body: text.slice(0, 500) },
    );
  }

  if (!response.ok) {
    throw new DiscoveryError(
      ErrorCodes.CLIENT_HTTP_ERROR,
      payload?.error?.message ?? `发现服务请求失败：HTTP ${response.status}`,
      { status: response.status, payload },
    );
  }
  return payload;
}

/** `discoverCombination` 的语义别名：取一组可接替端点。 */
export const discoverGroup = discoverCombination;
