/**
 * Stitch MCP Cloudflare Worker Reverse Proxy (Hardened Version)
 * 
 * Proxies Google Stitch MCP tool requests to https://stitch.googleapis.com
 * Features:
 * - Transparent X-Goog-Api-Key forwarding (Zero Key Storage)
 * - Optional Gateway Access Token (GATEWAY_TOKEN) anti-abuse shield
 * - Full Streaming & Server-Sent Events (SSE) support with duplex: 'half'
 * - Complete CORS preflight handling
 * - Defensive error handling & timeout guard
 */

export interface Env {
  /**
   * Optional secret token to protect your worker from unauthorized public abuse.
   * If set in Cloudflare Worker environment variables, clients must supply
   * the 'X-Gateway-Token' header (or '?gateway_token=...' only when
   * ALLOW_QUERY_TOKEN === "true").
   * If unset or empty, requests are transparently forwarded without gateway auth.
   */
  GATEWAY_TOKEN?: string;
  /**
   * Set to "true" to allow passing the gateway token via '?gateway_token=...'.
   * Disabled by default to prevent tokens from leaking into Observability logs.
   */
  ALLOW_QUERY_TOKEN?: string;
  /**
   * Timeout in milliseconds for waiting on upstream response headers.
   * Defaults to 120000 (120s). Streaming SSE response bodies are not capped.
   */
  REQUEST_TIMEOUT_MS?: string;
  /**
   * Optional comma-separated CORS origin allowlist.
   * When unset, empty, or "*", responds with "Access-Control-Allow-Origin: *".
   */
  ALLOWED_ORIGINS?: string;
}

const UPSTREAM_ORIGIN = "https://stitch.googleapis.com";
const DEFAULT_REQUEST_TIMEOUT_MS = 120000; // 120s timeout for waiting on upstream response headers

const BASE_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, PATCH, HEAD",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH", "HEAD"]);

const textEncoder = new TextEncoder();

async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);
  const bufA = new Uint8Array(hashA);
  const bufB = new Uint8Array(hashB);

  const subtleWithTimingSafeEqual = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (
      x: ArrayBufferView | ArrayBuffer,
      y: ArrayBufferView | ArrayBuffer
    ) => boolean;
  };
  if (typeof subtleWithTimingSafeEqual.timingSafeEqual === "function") {
    return subtleWithTimingSafeEqual.timingSafeEqual(bufA, bufB);
  }

  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

function parseRequestTimeoutMs(raw?: string): number {
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }
  return Math.floor(parsed);
}

function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const headers: Record<string, string> = { ...BASE_CORS_HEADERS };
  const rawAllowed = env.ALLOWED_ORIGINS?.trim();

  if (!rawAllowed || rawAllowed === "*") {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }

  const allowedList = rawAllowed
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (allowedList.length === 0 || allowedList.includes("*")) {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }

  headers["Vary"] = "Origin";
  const requestOrigin = request.headers.get("Origin");
  if (requestOrigin && allowedList.includes(requestOrigin)) {
    headers["Access-Control-Allow-Origin"] = requestOrigin;
  }

  return headers;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const incomingUrl = new URL(request.url);
    const requestId = request.headers.get("cf-ray") || crypto.randomUUID();
    const corsHeaders = buildCorsHeaders(request, env);

    // 1. Method Validation
    if (!ALLOWED_METHODS.has(request.method)) {
      return new Response(
        JSON.stringify({
          error: {
            code: 405,
            status: "METHOD_NOT_ALLOWED",
            message: `Method ${request.method} is not allowed.`,
            request_id: requestId,
          },
        }),
        {
          status: 405,
          headers: {
            "Content-Type": "application/json; charset=UTF-8",
            ...corsHeaders,
          },
        }
      );
    }

    // 2. Handle CORS Preflight (OPTIONS)
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    // 3. Gateway Health Check & Info Route
    if (
      incomingUrl.pathname === "/health" ||
      (incomingUrl.pathname === "/" &&
        request.method === "GET" &&
        !request.headers.get("X-Goog-Api-Key") &&
        !incomingUrl.search)
    ) {
      return new Response(
        JSON.stringify(
          {
            service: "stitch-mcp-proxy",
            status: "ok",
            upstream: UPSTREAM_ORIGIN,
            endpoints: ["/mcp", "/*"],
            mode: "transparent-forwarding",
            auth_shield_enabled: Boolean(env.GATEWAY_TOKEN),
            timestamp: new Date().toISOString(),
          },
          null,
          2
        ),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=UTF-8",
            ...corsHeaders,
          },
        }
      );
    }

    // 4. Gateway Anti-Abuse Token Verification (If configured)
    if (env.GATEWAY_TOKEN && env.GATEWAY_TOKEN.trim().length > 0) {
      const headerToken = request.headers.get("X-Gateway-Token");
      const queryToken =
        env.ALLOW_QUERY_TOKEN === "true"
          ? incomingUrl.searchParams.get("gateway_token")
          : null;
      const clientToken = headerToken || queryToken;

      const isAuthorized =
        typeof clientToken === "string" &&
        clientToken.length > 0 &&
        (await timingSafeEqualStrings(clientToken, env.GATEWAY_TOKEN));

      if (!isAuthorized) {
        return new Response(
          JSON.stringify(
            {
              error: {
                code: 403,
                status: "FORBIDDEN",
                message: "Unauthorized gateway access. Missing or invalid X-Gateway-Token.",
                request_id: requestId,
              },
            },
            null,
            2
          ),
          {
            status: 403,
            headers: {
              "Content-Type": "application/json; charset=UTF-8",
              ...corsHeaders,
            },
          }
        );
      }
    }

    // 5. Construct Target Upstream URL (Preserves path and query parameters)
    const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, UPSTREAM_ORIGIN);

    // Clean internal gateway query token before forwarding upstream if present
    if (targetUrl.searchParams.has("gateway_token")) {
      targetUrl.searchParams.delete("gateway_token");
    }

    // 6. Clone and rewrite Request Headers
    const headers = new Headers(request.headers);
    headers.set("Host", "stitch.googleapis.com");

    // Remove Cloudflare internal edge headers, client IP headers, and private gateway token
    for (const key of Array.from(headers.keys())) {
      if (key.toLowerCase().startsWith("cf-")) {
        headers.delete(key);
      }
    }
    headers.delete("x-gateway-token");
    headers.delete("x-forwarded-for");
    headers.delete("x-real-ip");

    // 7. Timeout & Abort Control (applies only while waiting for upstream response headers)
    const timeoutMs = parseRequestTimeoutMs(env.REQUEST_TIMEOUT_MS);
    const abortController = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      abortController.abort("Upstream request timed out");
    }, timeoutMs);

    // 8. Build Fetch Options with zero-buffering Streaming Body
    const fetchOptions: RequestInit = {
      method: request.method,
      headers,
      redirect: "follow",
      signal: abortController.signal,
    };

    if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
      fetchOptions.body = request.body;
      // @ts-expect-error duplex is a valid modern FetchInit property in Workers
      fetchOptions.duplex = "half";
    }

    try {
      // 9. Forward request to upstream Google Stitch API
      const upstreamResponse = await fetch(targetUrl.toString(), fetchOptions);

      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }

      // 10. Clone and adapt Response Headers
      const responseHeaders = new Headers(upstreamResponse.headers);

      // Inject CORS headers (remove upstream allow-origin when not allowed by allowlist)
      responseHeaders.delete("Access-Control-Allow-Origin");
      for (const [key, value] of Object.entries(corsHeaders)) {
        responseHeaders.set(key, value);
      }

      // Optimize for SSE (Server-Sent Events) and chunked streaming
      const contentType = responseHeaders.get("content-type") || "";
      if (contentType.includes("text/event-stream")) {
        responseHeaders.set("Cache-Control", "no-cache, no-transform");
        responseHeaders.set("Connection", "keep-alive");
        responseHeaders.set("X-Accel-Buffering", "no");
      }

      // 11. Stream Response Body directly (zero buffering)
      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      });
    } catch (error: unknown) {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }

      const isTimeout =
        abortController.signal.aborted ||
        (error instanceof Error &&
          (error.name === "AbortError" || error.message.includes("timed out"))) ||
        (typeof error === "string" && error.includes("timed out"));

      const statusCode = isTimeout ? 504 : 502;
      const statusText = isTimeout ? "GATEWAY_TIMEOUT" : "BAD_GATEWAY";
      const userMessage = isTimeout
        ? `Request to upstream Stitch API timed out after ${timeoutMs}ms.`
        : "Failed to establish connection with upstream Stitch API service.";

      return new Response(
        JSON.stringify(
          {
            error: {
              code: statusCode,
              status: statusText,
              message: userMessage,
              request_id: requestId,
              timestamp: new Date().toISOString(),
            },
          },
          null,
          2
        ),
        {
          status: statusCode,
          headers: {
            "Content-Type": "application/json; charset=UTF-8",
            ...corsHeaders,
          },
        }
      );
    }
  },
};
