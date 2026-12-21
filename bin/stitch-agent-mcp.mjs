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
  --verify, -v         Test connection with Stitch MCP proxy and list tools, then exit
  --help, -h           Show this help message

Environment Variables:
  STITCH_PROXY_URL     Worker MCP endpoint (e.g. https://your-domain.com/mcp)
  STITCH_API_KEY       Google Stitch API Key (X-Goog-Api-Key)
  GATEWAY_TOKEN        Cloudflare Worker Gateway Shield Token (X-Gateway-Token)
`);
  process.exit(0);
}

const proxyUrl = getArg('--url', '-u') || process.env.STITCH_PROXY_URL || '';
const apiKey = getArg('--key', '-k') || process.env.STITCH_API_KEY || process.env.GOOGLE_API_KEY || '';
const gatewayToken = getArg('--token', '-t') || process.env.GATEWAY_TOKEN || '';

// 3. Verification mode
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

    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
      };
      if (gatewayToken) {
        headers['X-Gateway-Token'] = gatewayToken;
      }

      const res = await fetch(proxyUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'tools/list',
          params: {},
          id: 1,
        }),
      });

      if (!res.ok) {
        const text = await res.text();
        console.error(`[Stitch MCP] Error: Upstream returned HTTP ${res.status}: ${text}`);
        process.exit(1);
      }

      const data = await res.json();
      const tools = data.result?.tools || [];
      console.error(`[Stitch MCP] Verification Successful! Connected to proxy.`);
      console.error(`[Stitch MCP] Found ${tools.length} available Stitch MCP tools:`);
      for (const tool of tools) {
        console.error(`  - ${tool.name}: ${tool.description?.split('\n')[0] || ''}`);
      }
      process.exit(0);
    } catch (err) {
      console.error('[Stitch MCP] Verification Failed:', err.message);
      process.exit(1);
    }
  }
  verify();
} else {
  // 4. Stdio MCP Protocol Server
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

  const defaultHeaders = {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': apiKey,
  };
  if (gatewayToken) {
    defaultHeaders['X-Gateway-Token'] = gatewayToken;
  }

  // Create readline interface for reading JSON-RPC messages from Agent stdio
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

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

    // Forward JSON-RPC request to Cloudflare Worker MCP upstream
    try {
      const res = await fetch(proxyUrl, {
        method: 'POST',
        headers: defaultHeaders,
        body: JSON.stringify(rpcMessage),
      });

      // JSON-RPC 2.0 notifications (no `id`) must never receive a response on stdout
      if (isNotification) {
        if (!res.ok) {
          const errorText = await res.text();
          console.error(`[Stitch MCP] Notification upstream HTTP ${res.status}: ${errorText}`);
        }
        return;
      }

      if (!res.ok) {
        const errorText = await res.text();
        const errorResponse = {
          jsonrpc: '2.0',
          id: rpcMessage.id ?? null,
          error: {
            code: -32603,
            message: `Upstream HTTP ${res.status}: ${errorText}`,
          },
        };
        process.stdout.write(JSON.stringify(errorResponse) + '\n');
        return;
      }

      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/event-stream')) {
        // SSE Stream response
        const text = await res.text();
        for (const sseLine of text.split('\n')) {
          if (sseLine.startsWith('data:')) {
            const dataPayload = sseLine.slice(5).trim();
            if (dataPayload) {
              process.stdout.write(dataPayload + '\n');
            }
          }
        }
      } else {
        // Standard JSON response
        const text = await res.text();
        if (text.trim()) {
          const responseData = JSON.parse(text);
          process.stdout.write(JSON.stringify(responseData) + '\n');
        }
      }
    } catch (err) {
      console.error('[Stitch MCP] Forwarding error:', err.message);
      if (isNotification) return;
      const errorResponse = {
        jsonrpc: '2.0',
        id: rpcMessage.id ?? null,
        error: {
          code: -32000,
          message: `Stitch MCP bridge failed to contact proxy: ${err.message}`,
        },
      };
      process.stdout.write(JSON.stringify(errorResponse) + '\n');
    }
  });

  process.stdin.on('end', () => {
    process.exit(0);
  });
}
