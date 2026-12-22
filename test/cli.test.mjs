import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entryPoint = path.join(projectRoot, 'commandcode-session-proxy.mjs');

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, agent: false }, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
  });
}

test('CLI entry point starts, prints the loopback URL, and serves /__health', async () => {
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const mockPort = mock.address().port;

  const child = spawn(process.execPath, [entryPoint], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PROXY_PORT: '0',
      PROXY_TARGET: `http://127.0.0.1:${mockPort}`,
      PROXY_LOG_LEVEL: 'silent',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CLI did not print its URL in time. stdout=${stdout} stderr=${stderr}`)), 8000);
      const onData = () => {
        const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\/v1/);
        if (!match) return;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve(Number(match[1]));
      };
      child.stdout.on('data', onData);
      onData();
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early with code ${code}. stderr=${stderr}`));
      });
    });

    const health = await getJson(port, '/__health');
    assert.equal(health.status, 200);
    const payload = JSON.parse(health.text);
    assert.equal(payload.status, 'ok');
    assert.equal(payload.service, 'commandcode-copilot-session-proxy');
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      const exited = await Promise.race([
        once(child, 'exit').then(() => true),
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 4000);
          timer.unref?.();
        }),
      ]);
      if (!exited) child.kill('SIGKILL');
    }
    mock.closeAllConnections?.();
    await new Promise((resolve) => mock.close(resolve));
  }
});
