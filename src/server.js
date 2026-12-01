import http from 'node:http';
import { resolveCombination } from './select.js';
import { createDiscoveryService } from './service.js';
import { DiscoveryError, ErrorCodes } from './errors.js';
import { clockToIso } from './catalog-store.js';

const DISCOVERY_PATHS = new Set([
  '/v1/combinations',
  '/discover/combination',
  '/discover/combinations',
  '/api/combinations',
  '/combinations',
]);

/**
 * 读取请求体并限制大小（1 MiB），防止异常大负载。
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limitBytes]
 * @returns {Promise<string>}
 */
function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new DiscoveryError(ErrorCodes.HTTP_BAD_REQUEST, `请求体超过 ${limitBytes} 字节限制`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * 创建零依赖的组合发现 HTTP 服务。
 *
 * 路由：
 * - `GET  /health`            健康检查
 * - `POST /v1/combinations`   组合发现；请求体即组合请求，
 *                             也接受 `{ request, catalog }` 以内联目录做无状态解析
 * - `GET  /v1/catalog`       当前目录快照（适配器视角）
 *
 * 域内阻塞（ok:false）仍返回 HTTP 200——查询本身成功，阻塞是业务答案；
 * 只有请求/数据错误返回 4xx，服务内部错误返回 500。
 *
 * @param {Object} [options]
 * @param {ReturnType<typeof createDiscoveryService>} [options.service]
 * @param {unknown} [options.catalog] 未提供 service 时使用的静态目录
 * @param {() => Date|number|string} [options.clock]
 * @param {(message: string) => void} [options.logger]
 */
export function createDiscoveryServer(options = {}) {
  const service = options.service ?? createDiscoveryService({ catalog: options.catalog, clock: options.clock });
  const clock = options.clock ?? (() => new Date());
  const logger = options.logger ?? (() => {});

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
        sendJson(res, 200, {
          ok: true,
          service: 'code-230-combination-discovery',
          schemaVersion: 'code-230.combination-discovery/v1',
          time: clockToIso(clock),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/catalog') {
        sendJson(res, 200, { ok: true, catalog: service.getCatalog() });
        return;
      }

      if (method === 'POST' && DISCOVERY_PATHS.has(pathname)) {
        const rawBody = await readBody(req);
        /** @type {any} */
        let body;
        try {
          body = rawBody.trim().length === 0 ? {} : JSON.parse(rawBody);
        } catch {
          throw new DiscoveryError(ErrorCodes.HTTP_BAD_REQUEST, '请求体不是合法 JSON');
        }

        // 支持两种载荷：裸请求，或 { request, catalog } 包装。
        const request = body && typeof body === 'object' && 'request' in body ? body.request : body;
        const result =
          body && typeof body === 'object' && 'catalog' in body && body.catalog !== undefined
            ? resolveCombination(body.catalog, request)
            : service.resolve(request);

        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/v1/catalog/updates') {
        const rawBody = await readBody(req);
        /** @type {any} */
        let body;
        try {
          body = JSON.parse(rawBody);
        } catch {
          throw new DiscoveryError(ErrorCodes.HTTP_BAD_REQUEST, '目录更新请求体不是合法 JSON');
        }
        const snapshot = service.updateCatalog(body.catalog ?? body.entries ?? body, {
          version: body.version,
          updatedAt: body.updatedAt,
        });
        sendJson(res, 200, { ok: true, catalog: snapshot });
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: { code: 'NOT_FOUND', message: `未找到路由：${method} ${pathname}` },
      });
    } catch (error) {
      const discoveryError = /** @type {DiscoveryError} */ (error);
      if (discoveryError instanceof DiscoveryError) {
        const status =
          discoveryError.code === ErrorCodes.FILE_NOT_FOUND || discoveryError.code === ErrorCodes.CATALOG_VERSION_NOT_FOUND
            ? 404
            : 400;
        sendJson(res, status, {
          ok: false,
          error: { code: discoveryError.code, message: discoveryError.message, details: discoveryError.details ?? {} },
        });
        return;
      }
      logger(`[discovery-server] 未处理错误：${/** @type {Error} */ (error).stack ?? error}`);
      sendJson(res, 500, {
        ok: false,
        error: { code: ErrorCodes.HTTP_INTERNAL, message: `服务内部错误：${/** @type {Error} */ (error).message}` },
      });
    }
  });

  /**
   * @param {number} [port]
   * @param {string} [host]
   * @returns {Promise<{ host: string, port: number, url: string }>}
   */
  function start(port = 0, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('无法获取监听地址'));
          return;
        }
        resolve({ host, port: address.port, url: `http://${host}:${address.port}` });
      });
    });
  }

  /**
   * 关闭服务：停止接受新连接，关闭空闲 keep-alive 连接，
   * 并在兜底超时后强制关闭残留连接，保证进程可及时退出（资源回收）。
   * @returns {Promise<void>}
   */
  function stop() {
    return new Promise((resolve, reject) => {
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 500);
      forceTimer.unref?.();
      server.close((error) => {
        clearTimeout(forceTimer);
        if (error) reject(error);
        else resolve(undefined);
      });
      // 立即关闭空闲连接，使 server.close 的回调不必等待 keep-alive 超时。
      server.closeIdleConnections?.();
    });
  }

  return { server, start, stop };
}
