#!/usr/bin/env bash
# ==============================================================================
# Cloudflare Auth & Gateway Token Setup Script (Bash / POSIX)
# ==============================================================================

set -e

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$PROJECT_ROOT/.env"
ENV_EXAMPLE="$PROJECT_ROOT/.env.example"

echo "=========================================================="
echo " Cloudflare Auth & Worker Gateway Secret Setup Wizard"
echo "=========================================================="

# 1. Initialize .env if missing
if [ ! -f "$ENV_FILE" ]; then
    if [ -f "$ENV_EXAMPLE" ]; then
        cp "$ENV_EXAMPLE" "$ENV_FILE"
        echo "[+] Initialized .env from .env.example"
    else
        touch "$ENV_FILE"
    fi
fi

get_env_val() {
    local key="$1"
    grep "^${key}=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2- | tr -d '"' | tr -d "'" || echo ""
}

set_env_val() {
    local key="$1"
    local val="$2"
    if grep -q "^${key}=" "$ENV_FILE" 2>/dev/null; then
        # Replace existing
        sed -i.bak "s|^${key}=.*|${key}=${val}|" "$ENV_FILE" && rm -f "${ENV_FILE}.bak"
    else
        echo "${key}=${val}" >> "$ENV_FILE"
    fi
}

# 2. Check / Setup GATEWAY_TOKEN
CURRENT_TOKEN=$(get_env_val "GATEWAY_TOKEN")
echo -e "\n[1/3] Checking Worker Gateway Shield Token (GATEWAY_TOKEN)..."

if [ -n "$CURRENT_TOKEN" ]; then
    echo "    Current local token: $CURRENT_TOKEN"
    read -p "    Keep current token? (Y/n): " KEEP_TOKEN
    if [[ "$KEEP_TOKEN" =~ ^[Nn] ]]; then
        read -p "    Enter new GATEWAY_TOKEN (leave blank to auto-generate): " NEW_TOKEN
        if [ -z "$NEW_TOKEN" ]; then
            NEW_TOKEN="gtw_$(head -c 24 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 32)"
            echo "    [+] Generated: $NEW_TOKEN"
        fi
        set_env_val "GATEWAY_TOKEN" "$NEW_TOKEN"
        CURRENT_TOKEN="$NEW_TOKEN"
    fi
else
    read -p "    Enter GATEWAY_TOKEN (leave blank to auto-generate): " NEW_TOKEN
    if [ -z "$NEW_TOKEN" ]; then
        NEW_TOKEN="gtw_$(head -c 24 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 32)"
        echo "    [+] Generated: $NEW_TOKEN"
    fi
    set_env_val "GATEWAY_TOKEN" "$NEW_TOKEN"
    CURRENT_TOKEN="$NEW_TOKEN"
fi

if [ -n "$CURRENT_TOKEN" ]; then
    echo "    Attempting to upload secret to Cloudflare Worker..."
    if command -v npx >/dev/null 2>&1; then
        echo "$CURRENT_TOKEN" | npx wrangler secret put GATEWAY_TOKEN || echo "    [!] Could not upload via wrangler. Please ensure logged in."
    fi
fi

# 3. Cloudflare API Token & Account ID
echo -e "\n[2/3] Cloudflare Account Credentials (Optional for CI/CD)..."
read -p "    [Optional] Cloudflare API Token (press enter to skip): " CF_TOKEN
if [ -n "$CF_TOKEN" ]; then
    set_env_val "CLOUDFLARE_API_TOKEN" "$CF_TOKEN"
fi

read -p "    [Optional] Cloudflare Account ID (press enter to skip): " CF_ACCOUNT
if [ -n "$CF_ACCOUNT" ]; then
    set_env_val "CLOUDFLARE_ACCOUNT_ID" "$CF_ACCOUNT"
fi

# 4. Probe test
echo -e "\n[3/3] Testing endpoint probe..."
PROXY_URL=$(get_env_val "STITCH_PROXY_URL")
if [ -z "$PROXY_URL" ]; then
    PROXY_URL="https://stitch.your-domain.com/mcp"
fi
HEALTH_URL="${PROXY_URL%/mcp}/health"

curl -s "$HEALTH_URL" || echo "    [!] Health check request failed."

echo -e "\n=========================================================="
echo " Setup complete! Credentials saved safely in .env"
echo "=========================================================="
