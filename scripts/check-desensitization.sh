#!/usr/bin/env bash
# ==============================================================================
# Pre-Push Desensitization & Secret Scanner (Bash / POSIX)
# Scans tracked and untracked non-ignored files without echoing matched values.
# Private domains are loaded dynamically at runtime from local config/env.
# ==============================================================================

set -u

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "=========================================================="
echo " Pre-Push Desensitization & Secret Scanner (Bash)"
echo "=========================================================="

LEAK_COUNT=0
SCANNED_COUNT=0
UNTRACKED_SCANNED_COUNT=0
SCAN_SOURCE="git"

SKIP_REGEX='(^|/)package-lock\.json$|(^|/)node_modules/|(^|/)\.git/|(^|/)\.wrangler/|\.local\.|(^|/)docs/local-|(^|/)check-desensitization\.(mjs|ps1|sh)$'

declare -a RULE_NAMES=(
    "Google Stitch API Key"
    "Cloudflare Gateway Token"
    "Personal User Path"
    "Legacy Repo Path"
)
declare -a RULE_REGEXES=(
    'AQ\.[A-Za-z0-9_-]{40,}'
    'gtw_[A-Za-z0-9_-]{20,}'
    '[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+'
    'AIProject[/\\]stitch-mcp-proxy'
)
declare -a RULE_ICASE=(
    0
    0
    1
    1
)

declare -a DYNAMIC_DOMAINS=()

is_placeholder_domain() {
    local d
    d=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
    case "$d" in
        your-domain.com|*.your-domain.com|example.com|*.example.com|localhost|*.localhost|127.0.0.1)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

normalize_domain() {
    local raw="$1"
    raw=$(printf '%s' "$raw" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")
    raw=$(printf '%s' "$raw" | sed -E 's#^https?://##' | cut -d'/' -f1 | cut -d'?' -f1 | cut -d'#' -f1 | cut -d':' -f1)
    printf '%s' "$raw" | tr '[:upper:]' '[:lower:]'
}

escape_ere() {
    printf '%s' "$1" | sed -e 's/[.[\*^$()+?{|}\\]/\\&/g'
}

add_dynamic_domain() {
    local host
    host=$(normalize_domain "$1")
    [ -z "$host" ] && return 0
    if is_placeholder_domain "$host"; then
        return 0
    fi
    for existing in "${DYNAMIC_DOMAINS[@]+"${DYNAMIC_DOMAINS[@]}"}"; do
        if [ "$existing" = "$host" ]; then
            return 0
        fi
    done
    DYNAMIC_DOMAINS+=("$host")
}

# 1. Environment variable SENSITIVE_DOMAINS (comma-separated)
if [ -n "${SENSITIVE_DOMAINS:-}" ]; then
    IFS=',' read -ra ENV_DOMAINS <<< "$SENSITIVE_DOMAINS"
    for item in "${ENV_DOMAINS[@]}"; do
        add_dynamic_domain "$item"
    done
fi

# 2. Local .env STITCH_PROXY_URL hostname
if [ -f "$PROJECT_ROOT/.env" ]; then
    ENV_PROXY_URL=$(grep -E '^[[:space:]]*STITCH_PROXY_URL[[:space:]]*=' "$PROJECT_ROOT/.env" 2>/dev/null | tail -n 1 | cut -d'=' -f2- || true)
    if [ -n "$ENV_PROXY_URL" ]; then
        add_dynamic_domain "$ENV_PROXY_URL"
    fi
fi

# 3. Local wrangler.local.jsonc "pattern" field values
if [ -f "$PROJECT_ROOT/wrangler.local.jsonc" ]; then
    while IFS= read -r pat_val; do
        [ -n "$pat_val" ] && add_dynamic_domain "$pat_val"
    done < <(grep -oE '"pattern"[[:space:]]*:[[:space:]]*"[^"]+"' "$PROJECT_ROOT/wrangler.local.jsonc" 2>/dev/null | sed -E 's/^"pattern"[[:space:]]*:[[:space:]]*"([^"]+)"$/\1/' || true)
fi

for domain in "${DYNAMIC_DOMAINS[@]+"${DYNAMIC_DOMAINS[@]}"}"; do
    RULE_NAMES+=("Private Domain")
    RULE_REGEXES+=("$(escape_ere "$domain")")
    RULE_ICASE+=(1)
done

echo "Loaded ${#DYNAMIC_DOMAINS[@]} dynamic private domain rule(s)."

if command -v git >/dev/null 2>&1 && git -C "$PROJECT_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    FILES=$(git -C "$PROJECT_ROOT" ls-files --cached --others --exclude-standard | sort -u)
    UNTRACKED_FILES=$(git -C "$PROJECT_ROOT" ls-files --others --exclude-standard)
else
    SCAN_SOURCE="filesystem"
    echo "Note: git ls-files not available, scanning directory files..."
    FILES=$(find "$PROJECT_ROOT" -type f \
        ! -path '*/.git/*' \
        ! -path '*/node_modules/*' \
        ! -path '*/.wrangler/*' \
        ! -name '*.local.*' \
        \( ! -name '.env' ! -name '.env.*' -o -name '.env.example' \) \
        | sed "s|^$PROJECT_ROOT/||")
    UNTRACKED_FILES=""
fi

while IFS= read -r FILE; do
    [ -z "$FILE" ] && continue
    NORMALIZED="${FILE//\\//}"

    if [[ "$NORMALIZED" =~ $SKIP_REGEX ]]; then
        continue
    fi

    FULL_PATH="$PROJECT_ROOT/$FILE"
    [ ! -f "$FULL_PATH" ] && continue

    SCANNED_COUNT=$((SCANNED_COUNT + 1))
    if [ -n "$UNTRACKED_FILES" ] && printf '%s\n' "$UNTRACKED_FILES" | grep -Fxq "$FILE"; then
        UNTRACKED_SCANNED_COUNT=$((UNTRACKED_SCANNED_COUNT + 1))
    fi

    for idx in "${!RULE_NAMES[@]}"; do
        name="${RULE_NAMES[$idx]}"
        regex="${RULE_REGEXES[$idx]}"
        icase="${RULE_ICASE[$idx]}"

        if [ "$icase" -eq 1 ]; then
            MATCH_LINES=$(grep -niE "$regex" "$FULL_PATH" 2>/dev/null | cut -d':' -f1 || true)
        else
            MATCH_LINES=$(grep -nE "$regex" "$FULL_PATH" 2>/dev/null | cut -d':' -f1 || true)
        fi

        if [ -n "$MATCH_LINES" ]; then
            while IFS= read -r line_no; do
                [ -z "$line_no" ] && continue
                echo "  [ALERT] ${NORMALIZED}:${line_no} — ${name}"
                LEAK_COUNT=$((LEAK_COUNT + 1))
            done <<< "$MATCH_LINES"
        fi
    done
done <<< "$FILES"

if [ "$SCAN_SOURCE" = "git" ]; then
    echo "Scanned ${SCANNED_COUNT} file(s) (${UNTRACKED_SCANNED_COUNT} untracked non-ignored)."
else
    echo "Scanned ${SCANNED_COUNT} file(s) (filesystem fallback)."
fi

echo ""
if [ "$LEAK_COUNT" -eq 0 ]; then
    echo "=========================================================="
    echo " [PASS] Clean! No sensitive patterns found."
    echo " Repository is safe to commit and push to GitHub."
    echo "=========================================================="
    exit 0
else
    echo "=========================================================="
    echo " [FAIL] Found $LEAK_COUNT sensitive match(es)!"
    echo " DO NOT push to GitHub! Mask credentials before pushing."
    echo "=========================================================="
    exit 1
fi
