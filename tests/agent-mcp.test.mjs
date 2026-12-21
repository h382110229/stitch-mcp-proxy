import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const BIN = path.resolve('bin/stitch-agent-mcp.mjs');

// Env vars that must never leak from the host into child processes.
const SENSITIVE_ENV_KEYS = [
  'STITCH_PROXY_URL',
  'STITCH_API_KEY',
  'GOOGLE_API_KEY',
  'GATEWAY_TOKEN',
];

// Base child env: inherit host env but strip any sensitive/test-impacting vars.
function baseChildEnv() {
  const env = { ...process.env };
  for (const key of SENSITIVE_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

// Small helper that collects a child process's stdout/stderr and exit code.
function runChild(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    const timedOut = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('child process timed out'));
    }, 10000);

    child.on('error', (err) => {
      clearTimeout(timedOut);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timedOut);
      resolve({ code, stdout, stderr });
    });
  });
}

// Starts a temporary mock HTTP server that records received requests and
// answers with the given handler. Returns { server, port, requests, close }.
function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        requests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        handler(req, res, requests);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        port,
        requests,
        close: () =>
          new Promise((resolveClose) => server.close(resolveClose)),
      });
    });
  });
}

function writeFile(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content);
}

// On Windows a child process that used `cwd` as its working directory can
// briefly hold a directory handle even after exit, so fs.rmSync may race with
// an EPERM. Retry a few times to make temp-dir cleanup robust.
function rmSyncByRetry(dir) {
  let lastErr;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      // Busy-wait briefly before the next retry.
      const syncWaitMs = Date.now() + 50;
      while (Date.now() < syncWaitMs) {
        /* noop */
      }
    }
  }
  throw lastErr;
}

describe('stitch-agent-mcp binary', () => {
  test('--help exits 0 and prints usage text', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
    try {
      const { code, stdout } = await runChild(['--help'], {
        cwd,
        env: baseChildEnv(),
      });
      assert.equal(code, 0);
      assert.match(stdout, /Stitch MCP Agent Runner/);
      assert.match(stdout, /--verify/);
    } finally {
      rmSyncByRetry(cwd);
    }
  });

  test('missing STITCH_PROXY_URL exits 1 and mentions it on stderr', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
    try {
      // Comment-only .env so loadEnv() stops after cwd/.env and loads nothing,
      // preventing a fallback to the real projectRoot/.env file.
      writeFile(cwd, '.env', '# empty test env\n');
      const { code, stderr } = await runChild(['--verify'], {
        cwd,
        env: baseChildEnv(),
      });
      assert.equal(code, 1);
      assert.match(stderr, /STITCH_PROXY_URL/);
    } finally {
      rmSyncByRetry(cwd);
    }
  });

  describe('--verify mode', () => {
    test('success case forwards api key and gateway token headers, exits 0', async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
      try {
        const mock = await startMockServer((req, res) => {
          res.setHeader('Content-Type', 'application/json; charset=UTF-8');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { tools: [{ name: 'stitch', description: 'stitch tools' }] },
            })
          );
        });

        try {
          const url = `http://127.0.0.1:${mock.port}/mcp`;
          const { code } = await runChild(
            ['--verify', '--url', url, '--key', 'test-api-key', '--token', 'test-gateway-token'],
            { cwd, env: baseChildEnv() }
          );
          assert.equal(code, 0);
          assert.equal(mock.requests.length, 1);
          assert.equal(
            mock.requests[0].headers['x-goog-api-key'],
            'test-api-key'
          );
          assert.equal(
            mock.requests[0].headers['x-gateway-token'],
            'test-gateway-token'
          );
        } finally {
          await mock.close();
        }
      } finally {
        rmSyncByRetry(cwd);
      }
    });

    test('upstream 403 exits 1', async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
      try {
        const mock = await startMockServer((req, res) => {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json; charset=UTF-8');
          res.end(JSON.stringify({ error: { status: 'FORBIDDEN' } }));
        });

        try {
          const url = `http://127.0.0.1:${mock.port}/mcp`;
          const { code } = await runChild(
            ['--verify', '--url', url, '--key', 'test-api-key', '--token', 'test-gateway-token'],
            { cwd, env: baseChildEnv() }
          );
          assert.equal(code, 1);
        } finally {
          await mock.close();
        }
      } finally {
        rmSyncByRetry(cwd);
      }
    });
  });

  test('.env auto-loading works without CLI flags', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
    try {
      const mock = await startMockServer((req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { tools: [] },
          })
        );
      });

      try {
        writeFile(
          cwd,
          '.env',
          [
            `STITCH_PROXY_URL=http://127.0.0.1:${mock.port}/mcp`,
            'STITCH_API_KEY=test-api-key',
            'GATEWAY_TOKEN=test-gateway-token',
            '',
          ].join('\n')
        );
        const { code } = await runChild(['--verify'], {
          cwd,
          env: baseChildEnv(),
        });
        assert.equal(code, 0);
        assert.equal(mock.requests.length, 1);
        assert.equal(
          mock.requests[0].headers['x-goog-api-key'],
          'test-api-key'
        );
        assert.equal(
          mock.requests[0].headers['x-gateway-token'],
          'test-gateway-token'
        );
      } finally {
        await mock.close();
      }
    } finally {
      rmSyncByRetry(cwd);
    }
  });

  describe('stdio JSON-RPC forwarding', () => {
    // Spawn the stdio bridge in batch mode (NOT active), returning handles to
    // drive stdin and observe stdout. We keep stdin open throughout so we can
    // write a request, wait for the full response line on stdout, and only then
    // close stdin — this avoids the existing EOF race where closing stdin too
    // early makes runStdioMcp() call process.exit(0) before the response flush.
    function spawnStdioBridge(cwd, env, url) {
      const child = spawn(
        process.execPath,
        [BIN, '--url', url, '--key', 'test-api-key', '--token', 'test-gateway-token'],
        { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }
      );

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      const lines = [];
      // Detects complete \n-terminated lines, buffering against partial chunks.
      let stdoutBuffer = '';
      child.stdout.on('data', (d) => {
        stdoutBuffer += d;
        let nl;
        while ((nl = stdoutBuffer.indexOf('\n')) !== -1) {
          const line = stdoutBuffer.slice(0, nl).trim();
          stdoutBuffer = stdoutBuffer.slice(nl + 1);
          if (line) lines.push(line);
        }
      });

      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d;
      });

      const closed = new Promise((resolveClose, rejectClose) => {
        child.on('error', rejectClose);
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          rejectClose(new Error('stdio bridge timed out'));
        }, 10000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolveClose(code);
        });
      });

      return { child, lines, get stderr() { return stderr; }, closed };
    }

    // Parses JSON-RPC objects out of collected stdout lines.
    function findJsonRpc(lines) {
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj && obj.jsonrpc) return obj;
        } catch {
          // ignore non-JSON lines
        }
      }
      return undefined;
    }

    test('request with id forwards and echoes matching JSON-RPC response', async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
      try {
        const mock = await startMockServer((req, res) => {
          res.setHeader('Content-Type', 'application/json; charset=UTF-8');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 7,
              result: { content: 'ok' },
            })
          );
        });

        try {
          const url = `http://127.0.0.1:${mock.port}/mcp`;
          const bridge = spawnStdioBridge(cwd, baseChildEnv(), url);

          // Write the request line but KEEP stdin open.
          bridge.child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} }) + '\n'
          );

          // Wait until the full response line appears on stdout.
          await waitFor(() => findJsonRpc(bridge.lines) !== undefined);

          // Now safely close stdin so the bridge exits cleanly.
          bridge.child.stdin.end();

          const code = await bridge.closed;
          assert.equal(code, 0);
          assert.equal(mock.requests.length, 1);

          const parsed = findJsonRpc(bridge.lines);
          assert.ok(parsed, 'expected a JSON-RPC response line on stdout');
          assert.equal(parsed.id, 7);
          assert.deepEqual(parsed.result, { content: 'ok' });
        } finally {
          await mock.close();
        }
      } finally {
        rmSyncByRetry(cwd);
      }
    });

    test('notification (no id) is forwarded but produces no stdout output', async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
      try {
        const mock = await startMockServer((req, res) => {
          res.setHeader('Content-Type', 'application/json; charset=UTF-8');
          res.end(JSON.stringify({ jsonrpc: '2.0' }));
        });

        try {
          const url = `http://127.0.0.1:${mock.port}/mcp`;
          const bridge = spawnStdioBridge(cwd, baseChildEnv(), url);

          bridge.child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }) + '\n'
          );

          // Wait until the mock server receives the notification.
          await waitFor(() => mock.requests.length === 1);

          // Give stdout a brief moment; a notification must never write a line.
          await new Promise((r) => setTimeout(r, 150));

          // Close stdin and wait for clean exit.
          bridge.child.stdin.end();
          const code = await bridge.closed;
          assert.equal(code, 0);
          assert.equal(bridge.lines.length, 0);
        } finally {
          await mock.close();
        }
      } finally {
        rmSyncByRetry(cwd);
      }
    });

    test('upstream 500 returns JSON-RPC error with code -32603', async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-mcp-test-'));
      try {
        const mock = await startMockServer((req, res) => {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=UTF-8');
          res.end(JSON.stringify({ error: 'server exploded' }));
        });

        try {
          const url = `http://127.0.0.1:${mock.port}/mcp`;
          const bridge = spawnStdioBridge(cwd, baseChildEnv(), url);

          // Write the request line but KEEP stdin open.
          bridge.child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }) + '\n'
          );

          // Wait until the full JSON-RPC error line appears on stdout, then close.
          await waitFor(() => findJsonRpc(bridge.lines) !== undefined);
          bridge.child.stdin.end();

          const code = await bridge.closed;
          assert.equal(code, 0);

          const parsed = findJsonRpc(bridge.lines);
          assert.ok(parsed, 'expected a JSON-RPC error line on stdout');
          assert.equal(parsed.id, 3);
          assert.equal(parsed.error.code, -32603);
        } finally {
          await mock.close();
        }
      } finally {
        rmSyncByRetry(cwd);
      }
    });
  });
});

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}