#!/usr/bin/env node
/**
 * Stitch MCP Agent Runner / Adapter
 *
 * Provides a zero-dependency Model Context Protocol (MCP) stdio bridge
 * for AI Agents (Antigravity, Cursor, Claude Desktop, VS Code Cline/Roo, Windsurf).
 *
 * Automatically loads credentials from local `.env` file or environment variables:
 * - STITCH_PROXY_URL (e.g. https://stitch.your-domain.com/mcp)
 * - STITCH_API_KEY   (Google Stitch API Key: X-Goog-Api-Key)
 * - GATEWAY_TOKEN    (Cloudflare Gateway Shield Token: X-Gateway-Token)
 *
 * Zero plaintext key leakage in agent configuration JSONs!
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const DEFAULT_TIMEOUT_MS = 120000;

// 1. Simple zero-dependency .env loader
function loadEnv() {
  const envPaths = [
    path.join(process.cwd(), '.env'),
    path.join(projectRoot, '.env'),
    path.join(projectRoot, '.env.local')
  ];

  for (const envPath of envPaths) {
    if (fs.existsSync(envPath)) {
      try {
        const content = fs.readFileSync(envPath, 'utf8');
        for (const line of content.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0) {
            const key = trimmed.slice(0, eqIdx).trim();
            let val = trimmed.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1);
            }
            if (!process.env[key]) {
              process.env[key] = val;
            }
          }
        }
        break;
      } catch (err) {
        console.error(`[Stitch MCP] Warning: Failed to parse ${envPath}:`, err.message);
      }
    }
  }
}

loadEnv();

// 2. Parse CLI arguments
const args = process.argv.slice(2);
function getArg(flag, shortFlag) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag || args[i] === shortFlag) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flag}=`)) {
      return args[i].slice(flag.length + 1);
    }
  }
  return null;
}

function parseTimeoutMs(rawValue) {
  const value = Number(rawValue);
  if (!rawValue || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return value;
}

const hasFlag = (flag) => args.includes(flag);

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`
Stitch MCP Agent Runner
Usage:
  node bin/stitch-agent-mcp.mjs [options]

Options:
  --url, -u <url>      Stitch MCP proxy URL (default: STITCH_PROXY_URL from .env)
  --key, -k <key>      Google Stitch API Key (default: STITCH_API_KEY from .env)
  --token, -t <token>  Cloudflare Gateway Token (default: GATEWAY_TOKEN from .env)
  --timeout <ms>       Request timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})
  --verify, -v         Test connection with Stitch MCP proxy and list tools, then exit
  --help, -h           Show this help message

Environment Variables:
  STITCH_PROXY_URL     Worker MCP endpoint (e.g. https://your-domain.com/mcp)
  STITCH_API_KEY       Google Stitch API Key (X-Goog-Api-Key)
  GATEWAY_TOKEN        Cloudflare Worker Gateway Shield Token (X-Gateway-Token)
  STITCH_TIMEOUT_MS    Request timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})
`);
  process.exit(0);
}

const proxyUrl = getArg('--url', '-u') || process.env.STITCH_PROXY_URL || '';
const apiKey = getArg('--key', '-k') || process.env.STITCH_API_KEY || process.env.GOOGLE_API_KEY || '';
const gatewayToken = getArg('--token', '-t') || process.env.GATEWAY_TOKEN || '';

// Timeout resolution: CLI flag takes precedence over env var, both fall back to default.
const timeoutFlagValue = getArg('--timeout', null);
const timeoutMs = timeoutFlagValue !== null
  ? parseTimeoutMs(timeoutFlagValue)
  : parseTimeoutMs(process.env.STITCH_TIMEOUT_MS);

// 3. Shared MCP HTTP client (used by both --verify and stdio modes)
function createMcpClient({ url, apiKey: key, gatewayToken: token, timeoutMs: timeout }) {
  let sessionId = null;

  function buildHeaders() {
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'X-Goog-Api-Key': key,
    };
    if (token) {
      headers['X-Gateway-Token'] = token;
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    return headers;
  }

  async function postMcpMessage(body, { onSseData, onJsonText } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    let responseText = '';
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      // Remember Mcp-Session-Id from upstream response headers (case-insensitive)
      // as soon as headers arrive so concurrent/subsequent requests see it.
      const returnedSessionId = res.headers.get('mcp-session-id');
      if (returnedSessionId) {
        sessionId = returnedSessionId;
      }

      const text = await consumeSseStream(res, { onSseData, onJsonText });
      responseText = text ?? '';
    } catch (err) {
      if (controller.signal.aborted) {
        const timeoutError = new Error(`Request timed out after ${timeout}ms`);
        timeoutError.isTimeout = true;
        throw timeoutError;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    return { res, text: responseText };
  }

  return { postMcpMessage };
}

// Streams the response body: SSE via true getReader() streaming, JSON via text.
async function consumeSseStream(res, { onSseData, onJsonText } = {}) {
  const contentType = res.headers.get('content-type') || '';

  if (contentType.includes('text/event-stream')) {
    if (!res.ok) {
      return await res.text();
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Normalize \r\n to \n, then process complete lines only.
        buffer = buffer.replace(/\r\n/g, '\n');
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (payload) {
              onSseData?.(payload);
            }
          }
        }
      }
      // Flush any bytes still buffered in the decoder.
      buffer += decoder.decode();
      // Handle any remaining buffered line(s) after the stream ends.
      if (buffer) {
        const remaining = buffer.replace(/\r\n/g, '\n');
        for (const remLine of remaining.split('\n')) {
          if (remLine.startsWith('data:')) {
            const payload = remLine.slice(5).trim();
            if (payload) {
              onSseData?.(payload);
            }
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // reader may already be closed
      }
    }
    return;
  }

  // Non-SSE (JSON) response. Error bodies are drained but not delivered as
  // valid payloads — callers handle non-ok status themselves. The raw text is
  // returned so callers can log it on non-ok status.
  const text = await res.text();
  if (res.ok && text.trim()) {
    onJsonText?.(text);
  }
  return text;
}

// 4. Verification mode
if (hasFlag('--verify') || hasFlag('-v')) {
  async function verify() {
    if (!proxyUrl) {
      console.error('[Stitch MCP] Error: STITCH_PROXY_URL is not set. Please configure STITCH_PROXY_URL in .env or pass --url.');
      process.exit(1);
    }
    console.error(`[Stitch MCP] Verifying connection to ${proxyUrl}...`);
    if (!apiKey) {
      console.error('[Stitch MCP] Error: STITCH_API_KEY is not set. Please provide it in .env or via --key');
      process.exit(1);
    }

    const client = createMcpClient({ url: proxyUrl, apiKey, gatewayToken, timeoutMs });

    try {
      const payloads = [];
      const { res, text } = await client.postMcpMessage(
        {
          jsonrpc: '2.0',
          method: 'tools/list',
          params: {},
          id: 1,
        },
        {
          onSseData: (payload) => {
            try {
              payloads.push(JSON.parse(payload));
            } catch {
              // skip invalid/non-JSON SSE frames safely
            }
          },
          onJsonText: (text) => {
            try {
              payloads.push(JSON.parse(text));
            } catch {
              // skip invalid/non-JSON bodies safely
            }
          },
        }
      );

      if (!res.ok) {
        console.error(`[Stitch MCP] Error: Upstream returned HTTP ${res.status}: ${text}`);
        process.exit(1);
      }

      const toolsPayload =
        payloads.find((p) => p?.result?.tools) ||
        payloads.find((p) => p?.result) ||
        payloads[0];
      const tools = toolsPayload?.result?.tools || [];
      console.error(`[Stitch MCP] Verification Successful! Connected to proxy.`);
      console.error(`[Stitch MCP] Found ${tools.length} available Stitch MCP tools:`);
      for (const tool of tools) {
        console.error(`  - ${tool.name}: ${tool.description?.split('\n')[0] || ''}`);
      }
      process.exit(0);
    } catch (err) {
      if (err?.isTimeout) {
        console.error(`[Stitch MCP] Verification Failed: ${err.message}`);
      } else {
        console.error('[Stitch MCP] Verification Failed:', err.message);
      }
      process.exit(1);
    }
  }
  verify();
} else {
  // 5. Stdio MCP Protocol Server
  runStdioMcp();
}

function runStdioMcp() {
  if (!proxyUrl) {
    console.error('[Stitch MCP] ERROR: STITCH_PROXY_URL is missing!');
    console.error('[Stitch MCP] Please configure STITCH_PROXY_URL in your .env file or pass --url.');
    console.error('[Stitch MCP] Exiting with error.');
    process.exit(1);
  }
  if (!apiKey) {
    console.error('[Stitch MCP] ERROR: STITCH_API_KEY is missing!');
    console.error('[Stitch MCP] Please configure your .env file or pass --key.');
    console.error('[Stitch MCP] Exiting with error.');
    process.exit(1);
  }

  const client = createMcpClient({ url: proxyUrl, apiKey, gatewayToken, timeoutMs });

  // Create readline interface for reading JSON-RPC messages from Agent stdio
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  // EOF race fix: wait for all in-flight forwards to settle before exiting.
  let inFlight = 0;
  let stdinEnded = false;
  function maybeExit() {
    if (stdinEnded && inFlight === 0) process.exit(0);
  }

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let rpcMessage;
    try {
      rpcMessage = JSON.parse(trimmed);
    } catch (err) {
      console.error('[Stitch MCP] JSON Parse Error on stdin:', err.message);
      return;
    }

    const isNotification = rpcMessage.id === undefined;

    inFlight++;
    try {
      // Forward JSON-RPC message to Cloudflare Worker MCP upstream via the
      // shared client (also captures Mcp-Session-Id from responses).
      const { res, text: errorText } = await client.postMcpMessage(rpcMessage, {
        onSseData: (payload) => {
          // SSE frames are written immediately, but only for requests with an id.
          if (!isNotification) {
            process.stdout.write(payload + '\n');
          }
        },
        onJsonText: (text) => {
          if (isNotification) return;
          try {
            const responseData = JSON.parse(text);
            process.stdout.write(JSON.stringify(responseData) + '\n');
          } catch (err) {
            console.error('[Stitch MCP] JSON Parse Error on upstream response:', err.message);
          }
        },
      });

      if (!res.ok) {
        if (isNotification) {
          console.error(`[Stitch MCP] Notification upstream HTTP ${res.status}: ${errorText}`);
        } else {
          const errorResponse = {
            jsonrpc: '2.0',
            id: rpcMessage.id ?? null,
            error: {
              code: -32603,
              message: `Upstream HTTP ${res.status}: ${errorText}`,
            },
          };
          process.stdout.write(JSON.stringify(errorResponse) + '\n');
        }
      }
    } catch (err) {
      if (err?.isTimeout) {
        console.error(`[Stitch MCP] Request timed out after ${timeoutMs}ms`);
      } else {
        console.error('[Stitch MCP] Forwarding error:', err.message);
      }
      if (isNotification) return;
      const errorResponse = {
        jsonrpc: '2.0',
        id: rpcMessage.id ?? null,
        error: {
          code: -32000,
          message: err?.isTimeout
            ? `Stitch MCP bridge request timed out after ${timeoutMs}ms`
            : `Stitch MCP bridge failed to contact proxy: ${err.message}`,
        },
      };
      process.stdout.write(JSON.stringify(errorResponse) + '\n');
    } finally {
      inFlight--;
      maybeExit();
    }
  });

  rl.on('close', () => {
    stdinEnded = true;
    maybeExit();
  });
}
