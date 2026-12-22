import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { loadConfig } from '../src/config.mjs';
import { createProxyServer } from '../src/proxy.mjs';

const DERIVED_PATTERN = /^copilot-[0-9a-f]{32}$/;
const FALLBACK_PATTERN = /^copilot-fallback-[0-9a-f-]{36}$/;

let mockServer;
let proxyServer;
let mockPort;
let proxyPort;
let baseConfig;
const captured = [];
let mockHandler = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lastCaptured = () => captured[captured.length - 1];

function resetMock() {
  captured.length = 0;
  mockHandler = null;
}

function proxyRequest(path, { method = 'POST', headers = {}, body, chunked = false, port = proxyPort } = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const requestHeaders = { ...headers };
    if (payload && !chunked) requestHeaders['content-length'] = String(payload.length);
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers: requestHeaders, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const responseBody = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, body: responseBody, text: responseBody.toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (payload) {
      if (chunked) {
        const split = Math.max(1, Math.floor(payload.length / 2));
        req.write(payload.subarray(0, split));
        req.write(payload.subarray(split));
      } else {
        req.write(payload);
      }
    }
    req.end();
  });
}

before(async () => {
  mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const record = { method: req.method, url: req.url, headers: req.headers, rawHeaders: req.rawHeaders, body };
      captured.push(record);
      const handler = mockHandler;
      mockHandler = null;
      if (handler) {
        handler(req, res, body, record);
        return;
      }
      const payload = Buffer.from(
        JSON.stringify({ ok: true, path: req.url, session: req.headers['commandcode-session-id'] ?? null }),
      );
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': payload.length });
      res.end(payload);
    });
  });
  mockServer.listen(0, '127.0.0.1');
  await once(mockServer, 'listening');
  mockPort = mockServer.address().port;

  baseConfig = loadConfig({
    PROXY_PORT: '0',
    PROXY_TARGET: `http://127.0.0.1:${mockPort}`,
    PROXY_LOG_LEVEL: 'silent',
    PROXY_UPSTREAM_TIMEOUT_MS: '600',
    PROXY_MAX_BODY_BYTES: String(64 * 1024),
  });
  proxyServer = createProxyServer(baseConfig);
  proxyServer.listen(0, '127.0.0.1');
  await once(proxyServer, 'listening');
  proxyPort = proxyServer.address().port;
});

after(async () => {
  if (proxyServer) {
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
  }
  if (mockServer) {
    mockServer.closeAllConnections?.();
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test('health endpoint responds and the route whitelist rejects unknown routes and methods locally', async () => {
  resetMock();
  const health = await proxyRequest('/__health', { method: 'GET' });
  assert.equal(health.status, 200);
  const payload = JSON.parse(health.text);
  assert.equal(payload.status, 'ok');
  assert.equal(payload.service, 'commandcode-copilot-session-proxy');
  assert.equal(payload.target, `http://127.0.0.1:${mockPort}`);

  const unknown = await proxyRequest('/v1/unknown', { method: 'GET' });
  assert.equal(unknown.status, 404);
  assert.equal(JSON.parse(unknown.text).error, 'not_found');

  const wrongMethod = await proxyRequest('/v1/chat/completions', { method: 'GET' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');

  const wrongModelsMethod = await proxyRequest('/v1/models', { method: 'POST', body: {} });
  assert.equal(wrongModelsMethod.status, 405);
  assert.equal(wrongModelsMethod.headers.allow, 'GET');

  assert.equal(captured.length, 0);
});

test('maps /v1 and already-prefixed /provider/v1 paths, forwards query string, and never injects a session on GET /models', async () => {
  resetMock();
  const first = await proxyRequest('/v1/models?limit=2', { method: 'GET' });
  assert.equal(first.status, 200);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].method, 'GET');
  assert.equal(captured[0].url, '/provider/v1/models?limit=2');
  assert.equal(captured[0].headers['commandcode-session-id'], undefined);
  assert.equal(lastCaptured().url, '/provider/v1/models?limit=2');

  const second = await proxyRequest('/provider/v1/models', { method: 'GET' });
  assert.equal(second.status, 200);
  assert.equal(lastCaptured().url, '/provider/v1/models');
  assert.equal(lastCaptured().headers['commandcode-session-id'], undefined);
});

test('Chat Completions: injects a stable derived session across turns and system prompt drift, preserving auth, headers and body bytes', async () => {
  resetMock();
  const systemA = 'Eres Copilot. Entorno: repo X.';
  const systemB = `${systemA} Modo: Agente. Herramientas: shell, read, edit.`;
  const turn1 = {
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: systemA },
      { role: 'user', content: 'explica el bug' },
    ],
  };
  const turn2 = {
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: systemB },
      { role: 'user', content: 'explica el bug' },
      { role: 'assistant', content: 'claro' },
      { role: 'user', content: 'ahora corrigelo' },
    ],
  };

  const response1 = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json', authorization: 'Bearer cc_test_key', 'x-extra': 'keep-me' },
    body: turn1,
  });
  const response2 = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: turn2,
  });
  assert.equal(response1.status, 200);
  assert.equal(response2.status, 200);
  assert.equal(captured.length, 2);

  const [first, second] = captured;
  const session1 = first.headers['commandcode-session-id'];
  const session2 = second.headers['commandcode-session-id'];
  assert.match(session1, DERIVED_PATTERN);
  assert.equal(session1, session2);
  assert.equal(first.url, '/provider/v1/chat/completions');
  assert.equal(first.headers.authorization, 'Bearer cc_test_key');
  assert.equal(first.headers['x-extra'], 'keep-me');
  assert.deepEqual(first.body, Buffer.from(JSON.stringify(turn1)));
  assert.deepEqual(second.body, Buffer.from(JSON.stringify(turn2)));
  assert.equal(first.headers['content-length'], String(first.body.length));
  assert.equal(first.headers['transfer-encoding'], undefined);
  assert.equal(first.headers['content-type'], 'application/json');

  const other = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'm', messages: [{ role: 'user', content: 'otra conversacion distinta' }] },
  });
  assert.equal(other.status, 200);
  assert.notEqual(lastCaptured().headers['commandcode-session-id'], session1);
});

test('honors every documented native session header without injecting CommandCode-Session-Id', async () => {
  resetMock();
  const body = { model: 'm', messages: [{ role: 'user', content: 'hola' }] };
  const cases = [
    ['CommandCode-Session-Id', 'native-uuid-1'],
    ['x-session-id', 'native-opencode'],
    ['session-id', 'native-codex'],
    ['session_id', 'native-underscore'],
    ['x-deepseek-harness-session-id', 'native-deepseek'],
    ['x-claude-code-session-id', 'native-claude'],
    ['x-session-affinity', 'native-affinity'],
    ['agent-session-id', 'native-goose'],
  ];
  for (const [header, value] of cases) {
    const response = await proxyRequest('/v1/chat/completions', {
      headers: { 'content-type': 'application/json', [header]: value },
      body,
    });
    assert.equal(response.status, 200);
    const record = lastCaptured();
    assert.equal(record.headers[header.toLowerCase()], value, `${header} should be forwarded untouched`);
    if (header.toLowerCase() === 'commandcode-session-id') {
      assert.equal(record.headers['commandcode-session-id'], value);
      const occurrences = [];
      for (let index = 0; index < record.rawHeaders.length; index += 2) {
        if (record.rawHeaders[index].toLowerCase() === 'commandcode-session-id') occurrences.push(record.rawHeaders[index + 1]);
      }
      assert.deepEqual(occurrences, [value]);
    } else {
      assert.equal(record.headers['commandcode-session-id'], undefined, `${header} must not trigger injection`);
    }
  }
});

test('replaces invalid CommandCode-Session-Id values such as "null" with a valid derived session', async () => {
  resetMock();
  const response = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json', 'CommandCode-Session-Id': 'null' },
    body: { model: 'm', messages: [{ role: 'user', content: 'hola' }] },
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.match(record.headers['commandcode-session-id'], DERIVED_PATTERN);
  const occurrences = [];
  for (let index = 0; index < record.rawHeaders.length; index += 2) {
    if (record.rawHeaders[index].toLowerCase() === 'commandcode-session-id') occurrences.push(record.rawHeaders[index + 1]);
  }
  assert.equal(occurrences.length, 1);
  assert.notEqual(occurrences[0], 'null');
});

test('uses a valid body session hint (prompt_cache_key) as CommandCode-Session-Id', async () => {
  resetMock();
  const response = await proxyRequest('/v1/responses', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'gpt-6.3-astra', input: 'hola', prompt_cache_key: 'copilot-conv-1234' },
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.equal(record.headers['commandcode-session-id'], 'copilot-conv-1234');
  assert.equal(record.url, '/provider/v1/responses');
});

test('Responses API: derives a stable session when input grows and instructions change', async () => {
  resetMock();
  const developer = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Eres Copilot.' }] };
  const user1 = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'explica el bug' }] };
  const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'claro' }] };
  const user2 = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ahora corrigelo' }] };

  const response1 = await proxyRequest('/v1/responses', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'gpt-6.3-astra', instructions: 'Modo Ask', input: [developer, user1] },
  });
  const response2 = await proxyRequest('/v1/responses', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'gpt-6.3-astra', instructions: 'Modo Agente con herramientas', input: [developer, user1, assistant, user2] },
  });
  assert.equal(response1.status, 200);
  assert.equal(response2.status, 200);
  const [first, second] = captured;
  assert.match(first.headers['commandcode-session-id'], DERIVED_PATTERN);
  assert.equal(first.headers['commandcode-session-id'], second.headers['commandcode-session-id']);
  assert.equal(first.url, '/provider/v1/responses');
  assert.equal(second.url, '/provider/v1/responses');
});

test('Messages API: derives a stable session across system prompt changes and Anthropic content blocks', async () => {
  resetMock();
  const response1 = await proxyRequest('/v1/messages', {
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'claude-sonnet-4-6',
      system: 'Proyecto A: reglas alpha',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hola' }],
    },
  });
  const response2 = await proxyRequest('/v1/messages', {
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'claude-sonnet-4-6',
      system: 'Proyecto B: reglas beta distintas',
      max_tokens: 10,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hola' }] },
        { role: 'assistant', content: 'respuesta' },
        { role: 'user', content: 'sigue' },
      ],
    },
  });
  assert.equal(response1.status, 200);
  assert.equal(response2.status, 200);
  const [first, second] = captured;
  assert.match(first.headers['commandcode-session-id'], DERIVED_PATTERN);
  assert.equal(first.headers['commandcode-session-id'], second.headers['commandcode-session-id']);
  assert.equal(first.url, '/provider/v1/messages');
});

test('accepts chunked request bodies and forwards the complete body with a single content-length', async () => {
  resetMock();
  const payload = { model: 'm', messages: [{ role: 'user', content: `hola chunked ${'x'.repeat(4096)}` }] };
  const response = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: payload,
    chunked: true,
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.deepEqual(record.body, Buffer.from(JSON.stringify(payload)));
  assert.equal(record.headers['transfer-encoding'], undefined);
  assert.equal(record.headers['content-length'], String(record.body.length));
  assert.match(record.headers['commandcode-session-id'], DERIVED_PATTERN);
});

test('streams SSE chunks incrementally instead of buffering the full response', async () => {
  resetMock();
  mockHandler = (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    let index = 0;
    const interval = setInterval(() => {
      index += 1;
      res.write(`data: chunk-${index}\n\n`);
      if (index === 4) {
        clearInterval(interval);
        res.end('data: [DONE]\n\n');
      }
    }, 60);
    res.on('close', () => clearInterval(interval));
  };

  const started = Date.now();
  const arrivals = [];
  const result = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        agent: false,
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => {
          arrivals.push(Date.now() - started);
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, endedAt: Date.now() - started }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'stream please' }] }));
  });
  assert.equal(result.status, 200);
  assert.match(result.headers['content-type'], /text\/event-stream/);
  assert.ok(arrivals.length >= 3, `expected incremental arrivals, got ${arrivals.length}`);
  assert.ok(arrivals[0] < result.endedAt - 100, `first chunk ${arrivals[0]}ms vs end ${result.endedAt}ms`);
  assert.match(result.text, /chunk-1/);
  assert.match(result.text, /chunk-4/);
  assert.match(result.text, /\[DONE\]/);
});

test('client disconnecting mid-stream cancels the upstream request instead of letting it finish', async () => {
  resetMock();
  let upstreamFinished = false;
  let upstreamClosedAt = null;
  const started = Date.now();
  mockHandler = (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let index = 0;
    const interval = setInterval(() => {
      index += 1;
      if (res.destroyed || res.writableEnded) {
        clearInterval(interval);
        return;
      }
      res.write(`data: ${index}\n\n`);
      if (index >= 20) {
        clearInterval(interval);
        upstreamFinished = true;
        res.end();
      }
    }, 50);
    res.on('close', () => {
      clearInterval(interval);
      upstreamClosedAt = Date.now() - started;
    });
  };

  await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        agent: false,
      },
      (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
        res.on('error', () => {});
      },
    );
    req.on('error', () => {});
    req.end(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'cancel this generation' }] }));
  });

  await sleep(1200);
  assert.equal(upstreamFinished, false, 'upstream should have been cancelled, not run all 20 chunks to completion');
  assert.ok(upstreamClosedAt !== null && upstreamClosedAt < 800, `upstream closed at ${upstreamClosedAt}ms`);
  const health = await proxyRequest('/__health', { method: 'GET' });
  assert.equal(health.status, 200);
});

test('upstream aborting mid-stream terminates the client response (no hang) and keeps the proxy alive', async () => {
  resetMock();
  mockHandler = (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    setTimeout(() => {
      try {
        res.socket?.destroy();
      } catch {
        // Socket may already be closed by the proxy.
      }
    }, 100);
  };

  const started = Date.now();
  const outcome = await new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        agent: false,
      },
      (res) => {
        let data = '';
        let settle;
        const done = (value) => {
          if (settle) return;
          settle = true;
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => done({ kind: 'timeout', at: Date.now() - started, data }), 2500);
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => done({ kind: 'end', at: Date.now() - started, data }));
        res.on('aborted', () => done({ kind: 'aborted', at: Date.now() - started, data }));
        res.on('error', (error) => done({ kind: 'error', code: error.code, at: Date.now() - started, data }));
      },
    );
    req.on('error', (error) => resolve({ kind: 'req-error', code: error.code, at: Date.now() - started }));
    req.end(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'upstream aborts' }] }));
  });
  assert.notEqual(outcome.kind, 'timeout', `client hung after upstream abort: ${JSON.stringify(outcome)}`);
  assert.ok(outcome.at < 1500, `took ${outcome.at}ms`);
  assert.match(outcome.data ?? '', /data: first/);
  const health = await proxyRequest('/__health', { method: 'GET' });
  assert.equal(health.status, 200);
});

test('passes gzip-compressed upstream responses through intact', async () => {
  resetMock();
  const original = Buffer.from(JSON.stringify({ ok: true, payload: 'x'.repeat(500), session: 'ignored' }));
  const compressed = zlib.gzipSync(original);
  mockHandler = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': compressed.length });
    res.end(compressed);
  };
  const response = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'm', messages: [{ role: 'user', content: 'gzip please' }] },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-encoding'], 'gzip');
  assert.equal(Number(response.headers['content-length']), compressed.length);
  assert.deepEqual(zlib.gunzipSync(response.body), original);
});

test('does not inject a session on non-inference endpoints such as /systemone', async () => {
  resetMock();
  const response = await proxyRequest('/v1/systemone', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'typesafe/jev', state: 'test', questions: {} },
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.equal(record.url, '/provider/v1/systemone');
  assert.equal(record.headers['commandcode-session-id'], undefined);
});

test('malformed JSON on an inference endpoint is forwarded unchanged with a valid fallback session', async () => {
  resetMock();
  const response = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.equal(record.body.toString('utf8'), '{not json');
  assert.match(record.headers['commandcode-session-id'], FALLBACK_PATTERN);
});

test('strips hop-by-hop request headers, including headers named in Connection, before forwarding', async () => {
  resetMock();
  const response = await proxyRequest('/v1/chat/completions', {
    headers: {
      'content-type': 'application/json',
      connection: 'close, x-remove-me',
      'x-remove-me': 'drop-me',
      'keep-alive': 'timeout=5',
      'proxy-authorization': 'Basic abc',
      'x-keep-me': 'still-here',
    },
    body: { model: 'm', messages: [{ role: 'user', content: 'headers' }] },
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.equal(record.headers['x-remove-me'], undefined);
  assert.equal(record.headers['proxy-authorization'], undefined);
  assert.equal(record.headers['keep-alive'], undefined);
  assert.equal(record.headers['transfer-encoding'], undefined);
  assert.equal(record.headers['x-keep-me'], 'still-here');
  assert.equal(record.headers['content-length'], String(record.body.length));
});

test('rejects oversized request bodies with 413 without contacting the upstream', async () => {
  resetMock();
  const bigBody = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'a'.repeat(70 * 1024) }] });
  const withLength = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: bigBody,
  });
  assert.equal(withLength.status, 413);
  assert.equal(JSON.parse(withLength.text).error, 'request_too_large');
  assert.equal(captured.length, 0);

  const chunked = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: bigBody,
    chunked: true,
  });
  assert.equal(chunked.status, 413);
  assert.equal(JSON.parse(chunked.text).error, 'request_too_large');
  assert.equal(captured.length, 0);

  const health = await proxyRequest('/__health', { method: 'GET' });
  assert.equal(health.status, 200);
});

test('maps upstream connection failures to a 502 JSON error', async () => {
  resetMock();
  mockHandler = (req) => {
    req.socket.destroy();
  };
  const response = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'm', messages: [{ role: 'user', content: 'fail upstream' }] },
  });
  assert.equal(response.status, 502);
  const payload = JSON.parse(response.text);
  assert.equal(payload.error, 'proxy_upstream_error');
  assert.ok(payload.detail.length > 0);
});

test('maps an upstream headers timeout to a 504 JSON error', async () => {
  resetMock();
  mockHandler = (req, res) => {
    const timer = setTimeout(() => {
      try {
        res.socket?.destroy();
      } catch {
        // Socket may already be closed.
      }
    }, 1300);
    timer.unref?.();
  };
  const started = Date.now();
  const response = await proxyRequest('/v1/chat/completions', {
    headers: { 'content-type': 'application/json' },
    body: { model: 'm', messages: [{ role: 'user', content: 'slow upstream' }] },
  });
  const elapsed = Date.now() - started;
  assert.equal(response.status, 504);
  assert.equal(JSON.parse(response.text).error, 'upstream_timeout');
  assert.ok(elapsed >= 500 && elapsed < 1300, `elapsed ${elapsed}ms`);
  assert.equal(captured.length, 1);
});

test('drops VS Code tool_search_call and tool_search_output items from /responses input and recalculates Content-Length', async () => {
  resetMock();
  const input = [
    { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'system prompt' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'puedes ver la conexion?' }] },
    { type: 'function_call', name: 'view', arguments: '{"path":"file.txt"}', call_id: 'call_view_1' },
    { type: 'tool_search_call', execution: 'client', call_id: 'call_search_1', status: 'completed', arguments: { query: 'mssql' } },
    { type: 'function_call_output', call_id: 'call_view_1', output: 'contenido del archivo' },
    { type: 'tool_search_output', execution: 'client', call_id: 'call_search_1', status: 'completed', tools: [] },
  ];
  const payload = {
    model: 'deepseek/deepseek-v4.1-flash',
    stream: true,
    include: ['reasoning.encrypted_content'],
    reasoning: { effort: 'high' },
    max_output_tokens: 128000,
    tools: [{ type: 'function', name: 'view', parameters: { type: 'object', properties: {} } }],
    input,
  };
  const raw = JSON.stringify(payload);
  const response = await proxyRequest('/v1/responses', {
    headers: { 'content-type': 'application/json' },
    body: raw,
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.equal(record.url, '/provider/v1/responses');
  assert.equal(record.headers['content-length'], String(record.body.length));
  assert.equal(record.body.length, Buffer.byteLength(record.body));
  assert.ok(record.body.length < Buffer.byteLength(raw), 'sanitized body should be smaller than the original');
  assert.notEqual(record.headers['content-length'], String(Buffer.byteLength(raw)));

  const forwarded = JSON.parse(record.body.toString('utf8'));
  assert.deepEqual(
    forwarded.input.map((item) => item.type),
    ['message', 'message', 'function_call', 'function_call_output'],
  );
  assert.equal(forwarded.input.some((item) => item.type.startsWith('tool_search')), false);
  assert.deepEqual(forwarded.input[0], input[0]);
  assert.deepEqual(forwarded.input[1], input[1]);
  assert.deepEqual(forwarded.input[2], input[2]);
  assert.deepEqual(forwarded.input[3], input[4]);
  assert.equal(forwarded.model, 'deepseek/deepseek-v4.1-flash');
  assert.equal(forwarded.stream, true);
  assert.deepEqual(forwarded.reasoning, { effort: 'high' });
  assert.deepEqual(forwarded.include, ['reasoning.encrypted_content']);
  assert.equal(forwarded.max_output_tokens, 128000);
  assert.deepEqual(forwarded.tools, payload.tools);

  assert.match(record.headers['commandcode-session-id'], DERIVED_PATTERN);
  const expected = `copilot-${crypto.createHash('sha256').update('commandcode-copilot-session-proxy:v2|responses|usr:puedes ver la conexion?').digest('hex').slice(0, 32)}`;
  assert.equal(record.headers['commandcode-session-id'], expected);
});

test('forwards /responses body byte-for-byte when no unsupported input item is present', async () => {
  resetMock();
  const raw = JSON.stringify({
    model: 'm',
    stream: true,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hola' }] },
      { type: 'function_call', name: 'view', call_id: 'c1', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ],
  });
  const response = await proxyRequest('/v1/responses', {
    headers: { 'content-type': 'application/json' },
    body: raw,
  });
  assert.equal(response.status, 200);
  const record = lastCaptured();
  assert.equal(record.body.toString('utf8'), raw);
  assert.equal(record.headers['content-length'], String(Buffer.byteLength(raw)));
});

test('PROXY_RESPONSES_COMPAT=0 disables sanitization and preserves the original /responses body', async () => {
  resetMock();
  const compatOffConfig = { ...baseConfig, responsesCompat: false };
  const compatOffServer = createProxyServer(compatOffConfig);
  compatOffServer.listen(0, '127.0.0.1');
  await once(compatOffServer, 'listening');
  const compatOffPort = compatOffServer.address().port;
  try {
    const raw = JSON.stringify({
      model: 'm',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hola' }] },
        { type: 'tool_search_call', call_id: 'c1', arguments: {} },
        { type: 'tool_search_output', call_id: 'c1', tools: [] },
      ],
    });
    const response = await proxyRequest('/v1/responses', {
      port: compatOffPort,
      headers: { 'content-type': 'application/json' },
      body: raw,
    });
    assert.equal(response.status, 200);
    const record = lastCaptured();
    assert.equal(record.body.toString('utf8'), raw);
    assert.equal(record.headers['content-length'], String(Buffer.byteLength(raw)));
    assert.equal(JSON.parse(record.body.toString('utf8')).input.length, 3);
  } finally {
    compatOffServer.closeAllConnections?.();
    await new Promise((resolve) => compatOffServer.close(resolve));
  }
});
