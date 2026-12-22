#!/usr/bin/env node
import { PROXY_VERSION, loadConfig } from './src/config.mjs';
import { createProxyServer } from './src/proxy.mjs';

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(`[commandcode-proxy] Invalid configuration: ${error.message}`);
  process.exit(1);
}

const server = createProxyServer(config);

server.on('error', (error) => {
  console.error(`[commandcode-proxy] Server error: ${error.message}`);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : config.port;
  const displayHost = config.host.includes(':') ? `[${config.host}]` : config.host;
  console.log(
    `[CommandCode Proxy] v${PROXY_VERSION} escuchando en http://${displayHost}:${port}/v1 -> ${config.targetOrigin}${config.basePath}`,
  );
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => process.exit(0));
  const forceExit = setTimeout(() => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    process.exit(0);
  }, 2000);
  forceExit.unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
