#!/usr/bin/env bash
# ==============================================================================
# Stitch MCP Proxy Diagnostic Test Tool (Bash / POSIX)
# ==============================================================================

set -e

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$PROJECT_ROOT/.env"

echo "=========================================================="
echo " Stitch MCP Proxy & Agent Connectivity Diagnostic"
echo "=========================================================="

get_env_val() {
    local key="$1"
    grep "^${key}=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2- | tr -d '"' | tr -d "'" || echo ""
}

PROXY_URL=$(get_env_val "STITCH_PROXY_URL")
if [ -z "$PROXY_URL" ]; then
    PROXY_URL="${STITCH_PROXY_URL:-}"
fi
if [ -z "$PROXY_URL" ]; then
    echo "[ERROR] STITCH_PROXY_URL is not set. Please configure STITCH_PROXY_URL in .env or environment variables." >&2
    exit 1
fi
API_KEY=$(get_env_val "STITCH_API_KEY")
if [ -z "$API_KEY" ]; then
    API_KEY="${STITCH_API_KEY:-}"
fi
GATEWAY_TOKEN=$(get_env_val "GATEWAY_TOKEN")
if [ -z "$GATEWAY_TOKEN" ]; then
    GATEWAY_TOKEN="${GATEWAY_TOKEN:-}"
fi
HEALTH_URL="${PROXY_URL%/mcp}/health"

echo "Target Configuration:"
echo "  - Endpoint: $PROXY_URL"
if [ -n "$GATEWAY_TOKEN" ]; then
    echo "  - Gateway Token: [SET (len=${#GATEWAY_TOKEN})]"
else
    echo "  - Gateway Token: (not set)"
fi
if [ -n "$API_KEY" ]; then
    echo "  - Stitch API Key: [SET (len=${#API_KEY})]"
else
    echo "  - Stitch API Key: (not set)"
fi
echo ""

# 1. Health probe
echo "1. Testing Edge Health Endpoint ($HEALTH_URL)..."
HEALTH_RES=$(curl -s -w "\nHTTP_STATUS:%{http_code}" "$HEALTH_URL" || true)
HTTP_STATUS=$(echo "$HEALTH_RES" | grep "HTTP_STATUS" | cut -d':' -f2)
if [ "$HTTP_STATUS" = "200" ]; then
    echo "  [PASS] Edge service is healthy (HTTP 200)!"
else
    echo "  [FAIL] Health probe returned HTTP $HTTP_STATUS"
fi

# 2. Gateway shield test (Should block with 403)
echo -e "\n2. Testing Gateway Anti-Abuse Shield..."
SHIELD_RES=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$PROXY_URL" \
    -H "Content-Type: application/json" \
    -d '{"jsonrpc":"2.0","method":"tools/list","id":1}' || true)

if [ "$SHIELD_RES" = "403" ]; then
    echo "  [PASS] Gateway shield is active! Unauthorized request blocked (403 Forbidden)."
else
    echo "  [WARN] Request returned HTTP $SHIELD_RES instead of 403."
fi

# 3. Authenticated test
echo -e "\n3. Testing Authenticated Stitch MCP RPC (tools/list)..."
if [ -z "$API_KEY" ]; then
    echo "  [FAIL] STITCH_API_KEY missing in .env"
else
    AUTH_RES=$(curl -s -X POST "$PROXY_URL" \
        -H "Content-Type: application/json" \
        -H "X-Goog-Api-Key: $API_KEY" \
        -H "X-Gateway-Token: $GATEWAY_TOKEN" \
        -d '{"jsonrpc":"2.0","method":"tools/list","params":{},"id":1}' || true)
    
    if echo "$AUTH_RES" | grep -q '"tools"'; then
        echo "  [PASS] Google Stitch API connected successfully! Tools received."
    else
        echo "  [FAIL] Response: $AUTH_RES"
    fi
fi

echo -e "\n=========================================================="
echo " Diagnostic complete! Agents can use bin/stitch-agent-mcp.mjs"
echo "=========================================================="
