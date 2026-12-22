import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BASE_PATH,
  DEFAULT_HOST,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_PORT,
  DEFAULT_TARGET,
  loadConfig,
  normalizeBasePath,
} from '../src/config.mjs';

test('loadConfig returns safe loopback defaults', () => {
  const config = loadConfig({});
  assert.equal(config.host, DEFAULT_HOST);
  assert.equal(config.port, DEFAULT_PORT);
  assert.equal(config.targetOrigin, DEFAULT_TARGET);
  assert.equal(config.basePath, DEFAULT_BASE_PATH);
  assert.equal(config.maxBodyBytes, DEFAULT_MAX_BODY_BYTES);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.useBodyHints, true);
  assert.equal(config.responsesCompat, true);
  assert.equal(config.targetProtocol, 'https:');
});

test('loadConfig parses environment overrides and normalizes base path', () => {
  const config = loadConfig({
    PROXY_HOST: '127.0.0.1',
    PROXY_PORT: '0',
    PROXY_TARGET: 'http://127.0.0.1:9999/',
    PROXY_TARGET_BASE_PATH: 'provider/v1/',
    PROXY_MAX_BODY_BYTES: '1024',
    PROXY_UPSTREAM_TIMEOUT_MS: '250',
    PROXY_LOG_LEVEL: 'SILENT',
    PROXY_SESSION_SALT: 'pepper',
    PROXY_USE_BODY_HINTS: 'off',
    PROXY_RESPONSES_COMPAT: '0',
  });
  assert.equal(config.port, 0);
  assert.equal(config.targetOrigin, 'http://127.0.0.1:9999');
  assert.equal(config.basePath, '/provider/v1');
  assert.equal(config.maxBodyBytes, 1024);
  assert.equal(config.upstreamTimeoutMs, 250);
  assert.equal(config.logLevel, 'silent');
  assert.equal(config.sessionSalt, 'pepper');
  assert.equal(config.useBodyHints, false);
  assert.equal(config.responsesCompat, false);
  assert.equal(normalizeBasePath('/'), '/');
});

test('loadConfig rejects insecure non-loopback targets and malformed configuration', () => {
  assert.throws(() => loadConfig({ PROXY_TARGET: 'http://api.commandcode.ai' }), /must use https/);
  assert.throws(() => loadConfig({ PROXY_TARGET: 'http://example.com' }), /must use https/);
  assert.throws(() => loadConfig({ PROXY_TARGET: 'ftp://api.commandcode.ai' }), /https/);
  assert.throws(() => loadConfig({ PROXY_TARGET: 'not-a-url' }), /valid absolute URL/);
  assert.throws(() => loadConfig({ PROXY_TARGET: 'https://user:pass@api.commandcode.ai' }), /credentials/);
  assert.throws(() => loadConfig({ PROXY_TARGET: 'https://api.commandcode.ai/provider/v1' }), /origin only/);
  assert.throws(() => loadConfig({ PROXY_PORT: 'abc' }), /PROXY_PORT/);
  assert.throws(() => loadConfig({ PROXY_PORT: '70000' }), /PROXY_PORT/);
  assert.throws(() => loadConfig({ PROXY_MAX_BODY_BYTES: '0' }), /PROXY_MAX_BODY_BYTES/);
  assert.throws(() => loadConfig({ PROXY_LOG_LEVEL: 'verbose' }), /PROXY_LOG_LEVEL/);
  assert.throws(() => loadConfig({ PROXY_USE_BODY_HINTS: 'maybe' }), /PROXY_USE_BODY_HINTS/);
  assert.throws(() => loadConfig({ PROXY_RESPONSES_COMPAT: 'maybe' }), /PROXY_RESPONSES_COMPAT/);
  assert.throws(() => normalizeBasePath('/a/../b'), /clean absolute path/);
});
