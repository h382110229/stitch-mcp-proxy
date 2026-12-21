import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';

const originalFetch = globalThis.fetch;

const MOCK_CTX = {
  waitUntil() {},
  passThroughOnException() {},
};

function headersToPlain(headers) {
  const plain = {};
  for (const [key, value] of headers) {
    plain[key.toLowerCase()] = value;
  }
  return plain;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('worker proxy', () => {
  test('GET /health reports ok, service name, and auth_shield_enabled', async () => {
    const req = new Request('https://example.test/health', { method: 'GET' });
    const noToken = await worker.fetch(req, {}, MOCK_CTX);
    assert.equal(noToken.status, 200);
    const body = await noToken.json();
    assert.equal(body.service, 'stitch-mcp-proxy');
    assert.equal(body.status, 'ok');
    assert.equal(body.auth_shield_enabled, false);
    assert.equal(
      noToken.headers.get('access-control-allow-origin'),
      '*'
    );

    const withToken = await worker.fetch(
      req.clone(),
      { GATEWAY_TOKEN: 'test-gateway-token' },
      MOCK_CTX
    );
    assert.equal(withToken.status, 200);
    const withTokenBody = await withToken.json();
    assert.equal(withTokenBody.auth_shield_enabled, true);
    assert.equal(
      withToken.headers.get('access-control-allow-origin'),
      '*'
    );
  });

  test('OPTIONS /mcp returns 204 with full CORS preflight headers', async () => {
    const req = new Request('https://example.test/mcp', {
      method: 'OPTIONS',
      headers: {
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'x-goog-api-key',
        'Origin': 'https://example.com',
      },
    });
    const res = await worker.fetch(req, {}, MOCK_CTX);
    assert.equal(res.status, 204);
    for (const header of [
      'access-control-allow-origin',
      'access-control-allow-methods',
      'access-control-allow-headers',
      'access-control-expose-headers',
      'access-control-max-age',
    ]) {
      assert.ok(res.headers.has(header), `missing header ${header}`);
    }
  });

  test('disallowed HTTP method returns 405', async () => {
    const req = new Request('https://example.test/mcp', { method: 'PROPFIND' });
    const res = await worker.fetch(req, {}, MOCK_CTX);
    assert.equal(res.status, 405);
    const body = await res.json();
    assert.equal(body.error.status, 'METHOD_NOT_ALLOWED');
    assert.equal(body.error.code, 405);
  });

  test('missing or wrong gateway token returns 403', async () => {
    const env = { GATEWAY_TOKEN: 'test-gateway-token' };

    const missingReq = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: { 'X-Goog-Api-Key': 'test-api-key' },
    });
    const missingRes = await worker.fetch(missingReq, env, MOCK_CTX);
    assert.equal(missingRes.status, 403);
    const missingBody = await missingRes.json();
    assert.equal(missingBody.error.status, 'FORBIDDEN');

    const wrongReq = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'X-Gateway-Token': 'wrong-gateway-token',
      },
    });
    const wrongRes = await worker.fetch(wrongReq, env, MOCK_CTX);
    assert.equal(wrongRes.status, 403);
    const wrongBody = await wrongRes.json();
    assert.equal(wrongBody.error.status, 'FORBIDDEN');
  });

  test('POST /mcp forwards, strips internal headers, preserves API key & body, injects CORS', async () => {
    const received = new Promise((resolve, reject) => {
      globalThis.fetch = async (url, init) => {
        try {
          assert.equal(String(url), 'https://stitch.googleapis.com/mcp');
          const headers = headersToPlain(init.headers);
          assert.equal(headers['x-goog-api-key'], 'test-api-key');
          assert.equal(headers['x-gateway-token'], undefined);
          assert.equal(headers['cf-connecting-ip'], undefined);
          assert.equal(headers['cf-ipcountry'], undefined);
          assert.equal(headers['cf-ray'], undefined);
          assert.equal(headers['cf-visitor'], undefined);
          const bodyText = await new Response(init.body).text();
          assert.equal(bodyText, '{"method":"tools/list","id":1}');
          resolve();
        } catch (err) {
          reject(err);
        }
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          }
        );
      };
    });

    const req = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'X-Gateway-Token': 'test-gateway-token',
        'Content-Type': 'application/json',
        'cf-connecting-ip': '1.2.3.4',
        'cf-ipcountry': 'US',
        'cf-ray': 'deadbeef',
        'cf-visitor': '{"scheme":"https"}',
      },
      body: '{"method":"tools/list","id":1}',
    });

    const res = await worker.fetch(
      req,
      { GATEWAY_TOKEN: 'test-gateway-token' },
      MOCK_CTX
    );
    await received;

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');

    const body = await res.json();
    assert.deepEqual(body, {
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [] },
    });
  });

  test('SSE upstream response is passed through with streamed headers', async () => {
    const SSE_BODY = 'data: {"delta":"one"}\n\ndata: {"delta":"two"}\n\n';
    globalThis.fetch = async () =>
      new Response(SSE_BODY, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });

    const req = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
      },
      body: '{}',
    });

    const res = await worker.fetch(req, {}, MOCK_CTX);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-cache, no-transform');
    assert.equal(res.headers.get('Connection'), 'keep-alive');
    assert.equal(res.headers.get('X-Accel-Buffering'), 'no');

    const body = await res.text();
    assert.equal(body, SSE_BODY);
  });

  test('generic fetch error returns 502 BAD_GATEWAY', async () => {
    globalThis.fetch = async () => {
      throw new Error('network down');
    };

    const req = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });

    const res = await worker.fetch(req, {}, MOCK_CTX);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.status, 'BAD_GATEWAY');
    assert.equal(body.error.code, 502);
  });

  test('AbortError upstream returns 504 GATEWAY_TIMEOUT', async () => {
    globalThis.fetch = async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };

    const req = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });

    const res = await worker.fetch(req, {}, MOCK_CTX);
    assert.equal(res.status, 504);
    const body = await res.json();
    assert.equal(body.error.status, 'GATEWAY_TIMEOUT');
    assert.equal(body.error.code, 504);
  });
});