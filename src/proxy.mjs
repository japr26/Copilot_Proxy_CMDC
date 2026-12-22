import http from 'node:http';
import https from 'node:https';
import { SERVICE_NAME } from './config.mjs';
import { sanitizeResponsesPayload } from './compat.mjs';
import { SESSION_HEADER, resolveSession } from './session-id.mjs';

export const ALLOWED_ENDPOINTS = new Set(['/chat/completions', '/responses', '/messages', '/models', '/systemone']);
export const INFERENCE_ENDPOINTS = new Set(['/chat/completions', '/responses', '/messages']);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const LOG_LEVEL_RANK = { silent: 0, error: 1, info: 2, debug: 3 };

function makeLogger(level) {
  const rank = LOG_LEVEL_RANK[level] ?? 2;
  const write = (message) => {
    try {
      process.stderr.write(`[commandcode-proxy] ${message}\n`);
    } catch {
      // Logging must never break proxying.
    }
  };
  return {
    error: (message) => {
      if (rank >= 1) write(message);
    },
    info: (message) => {
      if (rank >= 2) write(message);
    },
    debug: (message) => {
      if (rank >= 3) write(message);
    },
  };
}

function shortSessionId(sessionId) {
  const text = String(sessionId || '');
  return text.length <= 20 ? text : `${text.slice(0, 16)}...`;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
      reject(Object.assign(new Error('Request body too large'), { code: 'BODY_TOO_LARGE' }));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        fail(Object.assign(new Error('Request body too large'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => fail(error));
    req.on('aborted', () => fail(Object.assign(new Error('Client aborted the request'), { code: 'CLIENT_ABORTED' })));
  });
}

function filterResponseHeaders(headers) {
  const filtered = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    filtered[name] = value;
  }
  return filtered;
}

function resolveEndpoint(pathname, basePath) {
  let rest = null;
  if (pathname.startsWith('/v1/')) {
    rest = pathname.slice(3);
  } else if (basePath !== '/v1' && pathname.startsWith(`${basePath}/`)) {
    rest = pathname.slice(basePath.length);
  }
  if (rest && ALLOWED_ENDPOINTS.has(rest)) return rest;
  return null;
}

export function createProxyServer(config) {
  const log = makeLogger(config.logLevel);
  const startedAt = Date.now();
  const transport = config.targetProtocol === 'https:' ? https : http;
  const agent = new transport.Agent({ keepAlive: true });
  const targetHostname = config.targetHostname;
  const targetPort = config.targetPort;
  const targetHostHeader = config.targetHostHeader;
  // Service config may be provided by tests directly; fill defaults defensively.
  const maxBodyBytes = config.maxBodyBytes;
  const upstreamTimeoutMs = config.upstreamTimeoutMs;
  const sessionSalt = config.sessionSalt || '';
  const useBodyHints = config.useBodyHints !== false;
  const responsesCompat = config.responsesCompat !== false;
  const basePath = config.basePath;

  async function handle(req, res) {
    const started = Date.now();
    let logLabel = 'n/a';
    let compatNote = '';
    let logged = false;
    const logOnce = () => {
      if (logged) return;
      logged = true;
      log.info(
        `${req.method} ${req.url} -> ${res.statusCode} ${Date.now() - started}ms session=${logLabel}${compatNote}${res.writableFinished ? '' : ' aborted'}`,
      );
    };
    res.on('finish', logOnce);
    res.on('close', logOnce);

    const rawUrl = req.url || '/';
    if (!rawUrl.startsWith('/')) {
      sendJson(res, 400, { error: 'bad_request', detail: 'Request target must be an origin-form path' });
      return;
    }
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const search = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);

    if (pathname === '/__health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
        return;
      }
      logLabel = 'health';
      sendJson(res, 200, {
        status: 'ok',
        service: SERVICE_NAME,
        version: config.version,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        target: config.targetOrigin,
        basePath,
      });
      return;
    }

    const endpoint = resolveEndpoint(pathname, basePath);
    if (!endpoint) {
      sendJson(res, 404, { error: 'not_found', detail: `Unsupported path: ${pathname}` });
      return;
    }

    const isInference = req.method === 'POST' && INFERENCE_ENDPOINTS.has(endpoint);
    if (endpoint === '/models') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
        return;
      }
    } else if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      return;
    }

    let body;
    try {
      body = await readBody(req, maxBodyBytes);
    } catch (error) {
      if (error.code === 'CLIENT_ABORTED' || req.aborted || res.destroyed) return;
      if (error.code === 'BODY_TOO_LARGE') {
        logLabel = 'body-too-large';
        sendJson(
          res,
          413,
          { error: 'request_too_large', detail: `Request body exceeds the ${maxBodyBytes} byte limit` },
          { Connection: 'close' },
        );
        req.resume();
        return;
      }
      throw error;
    }

    let parsedBody = null;
    if (isInference && body.length > 0) {
      try {
        parsedBody = JSON.parse(body.toString('utf8'));
      } catch {
        parsedBody = null;
      }
    }

    if (isInference && endpoint === '/responses' && parsedBody && responsesCompat) {
      const sanitized = sanitizeResponsesPayload(parsedBody);
      if (sanitized) {
        body = Buffer.from(JSON.stringify(sanitized.body));
        parsedBody = sanitized.body;
        compatNote = ` sanitized=${sanitized.removed.join('+')}`;
      }
    }

    const resolution = resolveSession({
      headers: req.headers,
      parsedBody,
      endpoint,
      isInference,
      salt: sessionSalt,
      useBodyHints,
    });
    logLabel = resolution.inject
      ? `${resolution.source}:${shortSessionId(resolution.sessionId)}`
      : `${resolution.source}${resolution.headerName ? `(${resolution.headerName})` : ''}`;

    const connectionTokens = new Set(
      String(req.headers.connection || '')
        .split(',')
        .map((token) => token.trim().toLowerCase())
        .filter(Boolean),
    );
    const outgoingHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lowerName = name.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lowerName) || connectionTokens.has(lowerName)) continue;
      if (lowerName === 'host' || lowerName === 'content-length') continue;
      outgoingHeaders[lowerName] = value;
    }
    if (resolution.inject) {
      for (const name of Object.keys(outgoingHeaders)) {
        if (name.toLowerCase() === SESSION_HEADER.toLowerCase()) delete outgoingHeaders[name];
      }
      outgoingHeaders[SESSION_HEADER] = resolution.sessionId;
    }
    outgoingHeaders.host = targetHostHeader;
    if (body.length > 0 || req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      outgoingHeaders['content-length'] = String(body.length);
    }

    const forwardPath = `${basePath === '/' ? '' : basePath}${endpoint}${search}`;
    const options = {
      protocol: config.targetProtocol,
      hostname: targetHostname,
      port: targetPort,
      method: req.method,
      path: forwardPath,
      headers: outgoingHeaders,
      agent,
    };

    let userClosed = false;
    let timedOut = false;
    let headersTimer = null;
    let proxyReq = null;

    const onUpstreamFailure = () => {
      if (!res.writableEnded) res.destroy();
    };

    proxyReq = transport.request(options, (proxyRes) => {
      if (headersTimer) clearTimeout(headersTimer);
      proxyRes.on('error', onUpstreamFailure);
      proxyRes.on('aborted', onUpstreamFailure);
      if (userClosed || res.destroyed || res.writableEnded) {
        proxyRes.destroy();
        return;
      }
      res.writeHead(proxyRes.statusCode || 502, filterResponseHeaders(proxyRes.headers));
      proxyRes.pipe(res);
    });

    headersTimer = setTimeout(() => {
      timedOut = true;
      proxyReq.destroy(
        Object.assign(new Error(`Upstream did not send response headers within ${upstreamTimeoutMs} ms`), {
          code: 'ETIMEDOUT',
        }),
      );
    }, upstreamTimeoutMs);
    if (typeof headersTimer.unref === 'function') headersTimer.unref();

    proxyReq.on('error', (error) => {
      if (headersTimer) clearTimeout(headersTimer);
      if (userClosed || res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = timedOut ? 504 : 502;
      sendJson(res, status, {
        error: timedOut ? 'upstream_timeout' : 'proxy_upstream_error',
        detail: error.message,
      });
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        userClosed = true;
        if (headersTimer) clearTimeout(headersTimer);
        proxyReq.destroy();
      }
    });

    if (body.length > 0) proxyReq.write(body);
    proxyReq.end();
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    handle(req, res).catch((error) => {
      log.error(`Unhandled proxy error: ${error?.stack || error}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'proxy_internal_error' });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });

  server.on('close', () => {
    agent.destroy();
  });

  return server;
}
