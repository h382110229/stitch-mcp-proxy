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

  test('query token is rejected by default and allowed only when ALLOW_QUERY_TOKEN=true', async () => {
    let forwardedUrl = '';
    globalThis.fetch = async (url) => {
      forwardedUrl = String(url);
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const req = new Request('https://example.test/mcp?gateway_token=test-gateway-token&foo=bar', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });

    const deniedRes = await worker.fetch(
      req.clone(),
      { GATEWAY_TOKEN: 'test-gateway-token' },
      MOCK_CTX
    );
    assert.equal(deniedRes.status, 403);
    assert.equal(forwardedUrl, '');

    const allowedRes = await worker.fetch(
      req,
      { GATEWAY_TOKEN: 'test-gateway-token', ALLOW_QUERY_TOKEN: 'true' },
      MOCK_CTX
    );
    assert.equal(allowedRes.status, 200);
    assert.equal(forwardedUrl, 'https://stitch.googleapis.com/mcp?foo=bar');
  });

  test('strips all cf-* headers plus x-forwarded-for and x-real-ip before forwarding', async () => {
    let forwardedHeaders = null;
    globalThis.fetch = async (_url, init) => {
      forwardedHeaders = headersToPlain(init.headers);
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const req = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'cf-worker': 'my-worker',
        'cf-ew-via': '15',
        'cf-connecting-ip': '1.2.3.4',
        'x-forwarded-for': '203.0.113.10',
        'x-real-ip': '203.0.113.10',
      },
      body: '{}',
    });

    const res = await worker.fetch(req, {}, MOCK_CTX);
    assert.equal(res.status, 200);
    assert.equal(forwardedHeaders['x-goog-api-key'], 'test-api-key');
    for (const key of Object.keys(forwardedHeaders)) {
      assert.equal(key.startsWith('cf-'), false, `unexpected cf-* header forwarded: ${key}`);
    }
    assert.equal(forwardedHeaders['x-forwarded-for'], undefined);
    assert.equal(forwardedHeaders['x-real-ip'], undefined);
  });

  test('enforces REQUEST_TIMEOUT_MS on response headers even with SSE Accept header', async () => {
    globalThis.fetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('mock fetch should have aborted'));
        }, 5000);
        init.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true }
        );
      });

    const timeoutReq = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: {
        'X-Goog-Api-Key': 'test-api-key',
        'Accept': 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });

    const timeoutRes = await worker.fetch(
      timeoutReq,
      { REQUEST_TIMEOUT_MS: '50' },
      MOCK_CTX
    );
    assert.equal(timeoutRes.status, 504);
    const timeoutBody = await timeoutRes.json();
    assert.equal(timeoutBody.error.status, 'GATEWAY_TIMEOUT');
    assert.match(timeoutBody.error.message, /50ms/);

    const sseBody = 'data: {"ok":true}\n\n';
    globalThis.fetch = async () =>
      new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });

    const sseRes = await worker.fetch(
      new Request('https://example.test/mcp', {
        method: 'POST',
        headers: {
          'X-Goog-Api-Key': 'test-api-key',
          'Accept': 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        body: '{}',
      }),
      { REQUEST_TIMEOUT_MS: '50' },
      MOCK_CTX
    );
    assert.equal(sseRes.status, 200);
    assert.equal(await sseRes.text(), sseBody);
  });

  test('error responses include request_id from cf-ray or generated fallback', async () => {
    const req403WithRay = new Request('https://example.test/mcp', {
      method: 'POST',
      headers: { 'cf-ray': 'ray-403-test' },
    });
    const res403WithRay = await worker.fetch(
      req403WithRay,
      { GATEWAY_TOKEN: 'secret' },
      MOCK_CTX
    );
    assert.equal(res403WithRay.status, 403);
    assert.equal((await res403WithRay.json()).error.request_id, 'ray-403-test');

    globalThis.fetch = async () => {
      throw new Error('network down');
    };
    const res502NoRay = await worker.fetch(
      new Request('https://example.test/mcp', { method: 'POST', body: '{}' }),
      {},
      MOCK_CTX
    );
    assert.equal(res502NoRay.status, 502);
    const body502 = await res502NoRay.json();
    assert.equal(typeof body502.error.request_id, 'string');
    assert.ok(body502.error.request_id.length > 0);

    globalThis.fetch = async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };
    const res504WithRay = await worker.fetch(
      new Request('https://example.test/mcp', {
        method: 'POST',
        headers: { 'cf-ray': 'ray-504-test' },
        body: '{}',
      }),
      {},
      MOCK_CTX
    );
    assert.equal(res504WithRay.status, 504);
    assert.equal((await res504WithRay.json()).error.request_id, 'ray-504-test');
  });

  test('ALLOWED_ORIGINS reflects matching Origin with Vary and omits non-matching Origin', async () => {
    const env = { ALLOWED_ORIGINS: 'https://allowed.example, https://other.example' };

    const allowedRes = await worker.fetch(
      new Request('https://example.test/mcp', {
        method: 'OPTIONS',
        headers: { Origin: 'https://allowed.example' },
      }),
      env,
      MOCK_CTX
    );
    assert.equal(allowedRes.status, 204);
    assert.equal(
      allowedRes.headers.get('access-control-allow-origin'),
      'https://allowed.example'
    );
    assert.equal(allowedRes.headers.get('vary'), 'Origin');

    const deniedRes = await worker.fetch(
      new Request('https://example.test/mcp', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      env,
      MOCK_CTX
    );
    assert.equal(deniedRes.status, 204);
    assert.equal(deniedRes.headers.get('access-control-allow-origin'), null);
    assert.equal(deniedRes.headers.get('vary'), 'Origin');
  });
});