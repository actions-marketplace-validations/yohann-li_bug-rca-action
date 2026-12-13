#!/usr/local/bin/node
const { createInterface } = require('node:readline');
const { readFileSync, writeFileSync } = require('node:fs');
const WebSocket = require('/opt/rca/acpx/node_modules/ws');

// Codex ACP starts its configured executable with `app-server` and speaks
// JSONL. Connect each adapter to the one credentialed server for this run.
const capability = readFileSync(
  '/run/bug-rca-codex/app-server-token',
  'utf8',
).trim();
const socket = new WebSocket('ws://127.0.0.1:47302/', {
  headers: { authorization: `Bearer ${capability}` },
  handshakeTimeout: 10_000,
});
function bridgeError(error) {
  const response = /Unexpected server response: (\d{3})/.exec(
    error?.message ?? '',
  )?.[1];
  const code = /^[A-Z0-9_]+$/.test(error?.code ?? '')
    ? error.code
    : 'websocket';
  console.error(
    'Codex app-server bridge ' + (response ? `HTTP ${response}` : code),
  );
  process.exitCode = 1;
  process.stdin.destroy();
}
socket.on('error', bridgeError);

if (process.argv[2] === '--probe') {
  let confirmed = false;
  socket.once('open', () =>
    socket.send(
      JSON.stringify({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'bug-rca', version: '1' } },
      }),
    ),
  );
  socket.on('message', (message) => {
    const response = JSON.parse(message);
    if (response.id === 1 && response.result) {
      socket.send(JSON.stringify({ method: 'initialized' }));
      socket.send(
        JSON.stringify({
          id: 2,
          method: 'account/read',
          params: {
            refreshToken: process.argv[3] === 'refresh',
          },
        }),
      );
    } else if (
      response.id === 2 &&
      response.result?.account?.type === 'chatgpt'
    ) {
      confirmed = true;
      socket.close();
    } else if (response.error || response.id === 2) {
      bridgeError({ code: 'ACCOUNT_CHECK_FAILED' });
      socket.close();
    }
  });
  socket.on('close', () => {
    if (!confirmed) process.exitCode = 1;
  });
} else {
  bridge();
}

function bridge() {
  socket.on('close', () => process.stdin.destroy());
  socket.on('message', (message) => {
    const line = message.toString();
    const response = JSON.parse(line);
    const error =
      response.error ??
      response.params?.turn?.error ??
      (response.method === 'error' ? response.params?.error : undefined);
    if (
      error &&
      /refresh token (?:was|has expired|is invalid|could not)|refresh_token_(?:reused|expired|invalidated)|401 Unauthorized/i.test(
        error.message ?? '',
      )
    )
      writeFileSync('/run/bug-rca-codex/auth-rejected', '', { mode: 0o600 });
    process.stdout.write(line + '\n');
  });
  socket.once('open', () => {
    const input = createInterface({ input: process.stdin });
    input.on('line', (line) => {
      const request = JSON.parse(line);
      if (/^account\/(?:login|logout)\b/.test(request.method)) {
        process.stdout.write(
          JSON.stringify({
            id: request.id,
            error: {
              code: -32600,
              message: 'Use the Bug RCA setup wizard to reconnect Codex.',
            },
          }) + '\n',
        );
        return;
      }
      // The ACP adapter attaches a legacy sandbox policy on every turn. Retain
      // the server's named permission profile for the credentialed workspace.
      if (
        request.params &&
        /^(?:thread\/(?:start|resume|fork|settings\/update)|turn\/start)$/.test(
          request.method,
        )
      ) {
        delete request.params.sandbox;
        delete request.params.sandboxPolicy;
        delete request.params.permissions;
        delete request.params.permissionProfile;
        if (request.params.config) {
          delete request.params.config.sandbox_mode;
          delete request.params.config.default_permissions;
          delete request.params.config.permissions;
        }
      }
      socket.send(JSON.stringify(request));
    });
    input.once('close', () => socket.close());
  });
}
