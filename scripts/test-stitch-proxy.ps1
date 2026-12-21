# Stitch MCP Proxy & Agent Diagnostic Test Tool

$ErrorActionPreference = "Continue"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $ProjectRoot ".env"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " Stitch MCP Proxy & Agent Connectivity Diagnostic" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

function Get-EnvValue([string]$key) {
    if (Test-Path $EnvFile) {
        $lines = Get-Content $EnvFile
        foreach ($line in $lines) {
            $trimmed = $line.Trim()
            if ($trimmed -and -not $trimmed.StartsWith("#")) {
                $idx = $trimmed.IndexOf("=")
                if ($idx -gt 0) {
                    $k = $trimmed.Substring(0, $idx).Trim()
                    $v = $trimmed.Substring($idx + 1).Trim().Trim('"').Trim("'")
                    if ($k -eq $key) { return $v }
                }
            }
        }
    }
    return ""
}

$ProxyUrl = Get-EnvValue "STITCH_PROXY_URL"
if (-not $ProxyUrl) { $ProxyUrl = $env:STITCH_PROXY_URL }
if (-not $ProxyUrl) {
    Write-Host "[ERROR] STITCH_PROXY_URL is not set. Please configure STITCH_PROXY_URL in .env or environment variables." -ForegroundColor Red
    exit 1
}
$ApiKey = Get-EnvValue "STITCH_API_KEY"
if (-not $ApiKey) { $ApiKey = $env:STITCH_API_KEY }
$GatewayToken = Get-EnvValue "GATEWAY_TOKEN"
if (-not $GatewayToken) { $GatewayToken = $env:GATEWAY_TOKEN }
$HealthUrl = $ProxyUrl.Replace("/mcp", "/health")

Write-Host "Target Configuration:" -ForegroundColor Gray
Write-Host "  - Endpoint: $ProxyUrl"
Write-Host "  - Gateway Token: $(if ($GatewayToken) { "[SET (len=$($GatewayToken.Length))]" } else { '(not set)' })"
Write-Host "  - Stitch API Key: $(if ($ApiKey) { "[SET (len=$($ApiKey.Length))]" } else { '(not set)' })`n"

# Test 1: Health Probe
Write-Host "1. Testing Edge Health Endpoint ($HealthUrl)..." -ForegroundColor Yellow
try {
    $health = Invoke-RestMethod -Uri $HealthUrl -Method Get -TimeoutSec 10
    Write-Host "  [PASS] Edge service is healthy!" -ForegroundColor Green
    Write-Host "         Service: $($health.service), Auth Shield: $($health.auth_shield_enabled)" -ForegroundColor Gray
} catch {
    Write-Host "  [FAIL] Health probe failed: $($_.Exception.Message)" -ForegroundColor Red
}

# Test 2: Gateway Shield Barrier (Should block unauthorized requests with 403)
Write-Host "`n2. Testing Gateway Anti-Abuse Shield..." -ForegroundColor Yellow
try {
    $blocked = $false
    try {
        $res = Invoke-WebRequest -Uri $ProxyUrl -Method Post -Body '{"jsonrpc":"2.0","method":"tools/list","id":1}' -ContentType "application/json" -TimeoutSec 10 -ErrorAction Stop
    } catch {
        if ($_.Exception.Response.StatusCode.value__ -eq 403) {
            $blocked = $true
        }
    }
    if ($blocked) {
        Write-Host "  [PASS] Gateway shield is active! Unauthorized request blocked (403 Forbidden)." -ForegroundColor Green
    } else {
        Write-Host "  [WARN] Request was not blocked with 403. Check GATEWAY_TOKEN config." -ForegroundColor Yellow
    }
} catch {
    Write-Host "  [!] Exception: $($_.Exception.Message)" -ForegroundColor Gray
}

# Test 3: Authorized Stitch MCP tools/list
Write-Host "`n3. Testing Authenticated Stitch MCP RPC (tools/list)..." -ForegroundColor Yellow
if (-not $ApiKey) {
    Write-Host "  [FAIL] STITCH_API_KEY not found in .env, skipping test." -ForegroundColor Red
} else {
    $headers = @{
        "Content-Type" = "application/json"
        "X-Goog-Api-Key" = $ApiKey
    }
    if ($GatewayToken) {
        $headers["X-Gateway-Token"] = $GatewayToken
    }
    $body = '{"jsonrpc":"2.0","method":"tools/list","params":{},"id":1}'
    try {
        $rpcRes = Invoke-RestMethod -Uri $ProxyUrl -Method Post -Headers $headers -Body $body -TimeoutSec 15
        $tools = $rpcRes.result.tools
        Write-Host "  [PASS] Google Stitch API connected successfully! ($($tools.Count) tools discovered):" -ForegroundColor Green
        foreach ($t in $tools) {
            $firstLine = ($t.description -split "\r?\n")[0]
            Write-Host "     * $($t.name): $firstLine" -ForegroundColor Cyan
        }
    } catch {
        Write-Host "  [FAIL] Stitch RPC failed: $($_.Exception.Message)" -ForegroundColor Red
    }
}

Write-Host "`n==========================================================" -ForegroundColor Cyan
Write-Host " Diagnostic complete! Agents can use bin/stitch-agent-mcp.mjs" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
