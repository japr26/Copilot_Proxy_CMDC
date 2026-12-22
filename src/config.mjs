export const PROXY_VERSION = '2.0.2';
export const SERVICE_NAME = 'commandcode-copilot-session-proxy';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8787;
export const DEFAULT_TARGET = 'https://api.commandcode.ai';
export const DEFAULT_BASE_PATH = '/provider/v1';
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024; // Command Code's documented request limit
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 180_000;
export const DEFAULT_LOG_LEVEL = 'info';

const LOG_LEVELS = new Set(['silent', 'error', 'info', 'debug']);

function parseInteger(rawValue, fallback, { name, min, max }) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') return fallback;
  const text = String(rawValue).trim();
  if (!/^\d+$/.test(text)) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseBoolean(rawValue, fallback, name) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') return fallback;
  const value = String(rawValue).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} must be one of: 1, true, yes, on, 0, false, no, off`);
}

function isLoopbackHostname(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function normalizeBasePath(rawPath) {
  let basePath = (rawPath || DEFAULT_BASE_PATH).trim();
  if (!basePath.startsWith('/')) basePath = `/${basePath}`;
  while (basePath.length > 1 && basePath.endsWith('/')) basePath = basePath.slice(0, -1);
  if (basePath.includes('..') || /\s/.test(basePath)) {
    throw new Error('PROXY_TARGET_BASE_PATH must be a clean absolute path without whitespace');
  }
  return basePath;
}

export function loadConfig(env = process.env) {
  const host = (env.PROXY_HOST || DEFAULT_HOST).trim() || DEFAULT_HOST;
  const port = parseInteger(env.PROXY_PORT, DEFAULT_PORT, { name: 'PROXY_PORT', min: 0, max: 65535 });
  const maxBodyBytes = parseInteger(env.PROXY_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, {
    name: 'PROXY_MAX_BODY_BYTES',
    min: 1,
    max: 1024 * 1024 * 1024,
  });
  const upstreamTimeoutMs = parseInteger(env.PROXY_UPSTREAM_TIMEOUT_MS, DEFAULT_UPSTREAM_TIMEOUT_MS, {
    name: 'PROXY_UPSTREAM_TIMEOUT_MS',
    min: 1,
    max: 3_600_000,
  });
  const logLevel = (env.PROXY_LOG_LEVEL || DEFAULT_LOG_LEVEL).trim().toLowerCase();
  if (!LOG_LEVELS.has(logLevel)) {
    throw new Error(`PROXY_LOG_LEVEL must be one of: ${[...LOG_LEVELS].join(', ')}`);
  }

  let targetUrl;
  try {
    targetUrl = new URL((env.PROXY_TARGET || DEFAULT_TARGET).trim());
  } catch {
    throw new Error('PROXY_TARGET must be a valid absolute URL');
  }
  if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
    throw new Error('PROXY_TARGET must use https:// (http:// is only accepted for loopback test targets)');
  }
  if (targetUrl.protocol === 'http:' && !isLoopbackHostname(targetUrl.hostname)) {
    throw new Error('PROXY_TARGET must use https:// (http:// is only accepted for loopback test targets)');
  }
  if (targetUrl.username || targetUrl.password) {
    throw new Error('PROXY_TARGET must not include credentials');
  }
  if (targetUrl.search || targetUrl.hash || (targetUrl.pathname && targetUrl.pathname !== '/')) {
    throw new Error('PROXY_TARGET must be an origin only; use PROXY_TARGET_BASE_PATH for the path');
  }

  return {
    host,
    port,
    targetOrigin: targetUrl.origin,
    targetHostname: targetUrl.hostname,
    targetPort: targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80'),
    targetProtocol: targetUrl.protocol,
    targetHostHeader: targetUrl.host,
    basePath: normalizeBasePath(env.PROXY_TARGET_BASE_PATH),
    maxBodyBytes,
    upstreamTimeoutMs,
    sessionSalt: env.PROXY_SESSION_SALT || '',
    useBodyHints: parseBoolean(env.PROXY_USE_BODY_HINTS, true, 'PROXY_USE_BODY_HINTS'),
    responsesCompat: parseBoolean(env.PROXY_RESPONSES_COMPAT, true, 'PROXY_RESPONSES_COMPAT'),
    logLevel,
    version: PROXY_VERSION,
  };
}
