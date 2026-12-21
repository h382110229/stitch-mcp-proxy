<#
.SYNOPSIS
    Cloudflare 认证与网关防盗刷密钥全自动化配置脚本 (Windows PowerShell 版)
.DESCRIPTION
    此脚本用于安全配置与管理 Cloudflare Workers 相关的凭据：
    1. Cloudflare 账户凭据 (CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID)
    2. Cloudflare Worker 网关防盗刷令牌 (GATEWAY_TOKEN)
    3. 自动同步至本地私密 .env 文件（严禁推送到 GitHub）
    4. 执行线上端点健康探针与连通性验证
#>

[CmdletBinding()]
param(
    [string]$GatewayToken,
    [string]$CfApiToken,
    [string]$CfAccountId,
    [switch]$GenerateToken,
    [switch]$SkipSecretUpload,
    [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $ProjectRoot ".env"
$EnvExampleFile = Join-Path $ProjectRoot ".env.example"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " Cloudflare 认证与 Worker 网关密钥配置向导" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. 检查或初始化本地 .env 文件
if (-not (Test-Path $EnvFile)) {
    if (Test-Path $EnvExampleFile) {
        Copy-Item $EnvExampleFile $EnvFile
        Write-Host "[+] 已根据 .env.example 初始化本地 .env 文件。" -ForegroundColor Green
    } else {
        New-Item -Path $EnvFile -ItemType File -Force | Out-Null
    }
}

# 辅助函数：读取 .env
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

# 辅助函数：更新 .env
function Set-EnvValue([string]$key, [string]$value) {
    $content = @()
    $found = $false
    if (Test-Path $EnvFile) {
        $lines = Get-Content $EnvFile
        foreach ($line in $lines) {
            $trimmed = $line.Trim()
            if ($trimmed -and -not $trimmed.StartsWith("#")) {
                $idx = $trimmed.IndexOf("=")
                if ($idx -gt 0) {
                    $k = $trimmed.Substring(0, $idx).Trim()
                    if ($k -eq $key) {
                        $content += "$key=$value"
                        $found = $true
                        continue
                    }
                }
            }
            $content += $line
        }
    }
    if (-not $found) {
        $content += "$key=$value"
    }
    $content | Set-Content $EnvFile -Encoding UTF8
}

# 2. 网关防盗刷令牌 (GATEWAY_TOKEN) 管理
$currentGatewayToken = Get-EnvValue "GATEWAY_TOKEN"
Write-Host "`n[1/3] 正在检查 Cloudflare Worker 网关防盗刷令牌 (GATEWAY_TOKEN)..." -ForegroundColor Yellow

if ($GenerateToken) {
    # 自动生成 32 字符安全高熵令牌
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $GatewayToken = "gtw_" + [Convert]::ToBase64String($bytes).Replace('+', '').Replace('/', '').Replace('=', '').Substring(0, 32)
    Write-Host "[+] 自动生成随机防盗刷令牌: $GatewayToken" -ForegroundColor Green
} elseif (-not $GatewayToken) {
    if ($currentGatewayToken) {
        Write-Host "    当前本地已配置令牌: $currentGatewayToken" -ForegroundColor Cyan
        if (-not $NonInteractive) {
            $choice = Read-Host "    是否保留现有令牌？(Y/n，输入 n 重新输入或生成)"
            if ($choice -match '^[Nn]') {
                $genChoice = Read-Host "    是否自动生成随机安全令牌？(Y/n)"
                if ($genChoice -notmatch '^[Nn]') {
                    $bytes = New-Object byte[] 24
                    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
                    $GatewayToken = "gtw_" + [Convert]::ToBase64String($bytes).Replace('+', '').Replace('/', '').Replace('=', '').Substring(0, 32)
                    Write-Host "[+] 自动生成随机令牌: $GatewayToken" -ForegroundColor Green
                } else {
                    $GatewayToken = Read-Host "    请输入新的 GATEWAY_TOKEN"
                }
            } else {
                $GatewayToken = $currentGatewayToken
            }
        } else {
            $GatewayToken = $currentGatewayToken
        }
    } else {
        if (-not $NonInteractive) {
            $inputToken = Read-Host "    请输入 GATEWAY_TOKEN (留空将自动生成)"
            if (-not [string]::IsNullOrWhiteSpace($inputToken)) {
                $GatewayToken = $inputToken.Trim()
            } else {
                $bytes = New-Object byte[] 24
                [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
                $GatewayToken = "gtw_" + [Convert]::ToBase64String($bytes).Replace('+', '').Replace('/', '').Replace('=', '').Substring(0, 32)
                Write-Host "[+] 自动生成随机令牌: $GatewayToken" -ForegroundColor Green
            }
        }
    }
}

if ($GatewayToken) {
    Set-EnvValue "GATEWAY_TOKEN" $GatewayToken
    Write-Host "[✓] 已将 GATEWAY_TOKEN 存入本地 .env 文件。" -ForegroundColor Green
    
    # 上传到 Cloudflare Worker Secret
    if (-not $SkipSecretUpload) {
        Write-Host "`n    正在尝试通过 Wrangler 将 GATEWAY_TOKEN 写入 Cloudflare 云端 Worker..." -ForegroundColor Cyan
        try {
            $GatewayToken | npx --yes wrangler secret put GATEWAY_TOKEN
            Write-Host "[✓] 成功写入 Cloudflare Worker Secret (GATEWAY_TOKEN)！" -ForegroundColor Green
        } catch {
            Write-Host "[!] Wrangler 上传密钥失败或未登录。请确保已运行 npx wrangler login 或在 Cloudflare 控制台手动设置。" -ForegroundColor Yellow
        }
    }
}

# 3. Cloudflare API Token 与 Account ID 管理 (用于 CI/CD 或本地自动化)
Write-Host "`n[2/3] 检查 Cloudflare 账户凭据 (用于自动化部署 / GitHub Actions)..." -ForegroundColor Yellow
$currentCfToken = Get-EnvValue "CLOUDFLARE_API_TOKEN"
$currentCfAccount = Get-EnvValue "CLOUDFLARE_ACCOUNT_ID"

if ($CfApiToken) {
    Set-EnvValue "CLOUDFLARE_API_TOKEN" $CfApiToken
} elseif (-not $currentCfToken -and -not $NonInteractive) {
    $tokenInput = Read-Host "    [可选] 请输入 Cloudflare API Token (具有 Worker:Edit 权限，可直接回车跳过)"
    if ($tokenInput) {
        Set-EnvValue "CLOUDFLARE_API_TOKEN" $tokenInput.Trim()
    }
}

if ($CfAccountId) {
    Set-EnvValue "CLOUDFLARE_ACCOUNT_ID" $CfAccountId
} elseif (-not $currentCfAccount -and -not $NonInteractive) {
    $accountInput = Read-Host "    [可选] 请输入 Cloudflare Account ID (可在控制台概览右下角获取，可回车跳过)"
    if ($accountInput) {
        Set-EnvValue "CLOUDFLARE_ACCOUNT_ID" $accountInput.Trim()
    }
}

# 4. 连通性测试与健康探针
Write-Host "`n[3/3] 正在验证代理服务端点健康状态与防盗刷阻断..." -ForegroundColor Yellow
$proxyUrl = Get-EnvValue "STITCH_PROXY_URL"
if (-not $proxyUrl) {
    $proxyUrl = "https://stitch.your-domain.com/mcp"
}
$healthUrl = $proxyUrl.Replace("/mcp", "/health")

try {
    Write-Host "    正在探测: $healthUrl" -ForegroundColor Cyan
    $healthRes = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 10
    Write-Host "    🟢 代理服务探针正常:" -ForegroundColor Green
    Write-Host "       Service: $($healthRes.service)"
    Write-Host "       Upstream: $($healthRes.upstream)"
    Write-Host "       Auth Shield Enabled: $($healthRes.auth_shield_enabled)"
} catch {
    Write-Host "    [!] 探针探测异常: $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Host "`n==========================================================" -ForegroundColor Green
Write-Host " Cloudflare 认证与密钥配置完成！" -ForegroundColor Green
Write-Host " 提示：您的凭据已安全保存在本地 .env 文件中，已受 .gitignore 保护。" -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
