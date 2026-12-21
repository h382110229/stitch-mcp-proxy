# GitHub Pre-Push Desensitization Scanner (Windows PowerShell)
# Scans tracked and untracked non-ignored files without echoing matched values.
# Private domains are loaded dynamically at runtime from local config/env.

$ProjectRoot = Split-Path -Parent $PSScriptRoot

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " Pre-Push Desensitization & Secret Scanner (PowerShell)" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

$PlaceholderDomains = @('your-domain.com', 'example.com', 'localhost', '127.0.0.1')

function Test-PlaceholderDomain([string]$domain) {
    $lower = $domain.ToLowerInvariant()
    foreach ($p in $PlaceholderDomains) {
        if ($lower -eq $p -or $lower.EndsWith(".$p")) {
            return $true
        }
    }
    return $false
}

function ConvertTo-Hostname([string]$raw) {
    $trimmed = $raw.Trim()
    if (-not $trimmed) { return '' }
    try {
        $candidate = if ($trimmed -match '^https?://') { $trimmed } else { "https://$trimmed" }
        return ([System.Uri]$candidate).Host.ToLowerInvariant()
    } catch {
        $stripped = ($trimmed -replace '^https?://', '') -split '[/?#:]'
        return $stripped[0].Trim().ToLowerInvariant()
    }
}

function Get-DynamicPrivateDomains {
    $domainSet = New-Object 'System.Collections.Generic.HashSet[string]'
    $addDomain = {
        param([string]$raw)
        $hostName = ConvertTo-Hostname $raw
        if ($hostName -and -not (Test-PlaceholderDomain $hostName)) {
            [void]$domainSet.Add($hostName)
        }
    }

    # 1. Environment variable SENSITIVE_DOMAINS (comma-separated)
    if ($env:SENSITIVE_DOMAINS) {
        foreach ($part in ($env:SENSITIVE_DOMAINS -split ',')) {
            & $addDomain $part
        }
    }

    # 2. Local .env STITCH_PROXY_URL hostname
    $envPath = Join-Path $ProjectRoot '.env'
    if (Test-Path -LiteralPath $envPath -PathType Leaf) {
        try {
            $envLines = Get-Content -LiteralPath $envPath -ErrorAction Stop
            foreach ($line in $envLines) {
                $trimmed = $line.Trim()
                if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
                $idx = $trimmed.IndexOf('=')
                if ($idx -gt 0) {
                    $key = $trimmed.Substring(0, $idx).Trim()
                    if ($key -eq 'STITCH_PROXY_URL') {
                        $val = $trimmed.Substring($idx + 1).Trim().Trim('"').Trim("'")
                        & $addDomain $val
                    }
                }
            }
        } catch {
            # Silently ignore unreadable local .env
        }
    }

    # 3. Local wrangler.local.jsonc "pattern" field values
    $wranglerLocalPath = Join-Path $ProjectRoot 'wrangler.local.jsonc'
    if (Test-Path -LiteralPath $wranglerLocalPath -PathType Leaf) {
        try {
            $rawJsonc = Get-Content -LiteralPath $wranglerLocalPath -Raw -ErrorAction Stop
            $matchesList = [regex]::Matches($rawJsonc, '"pattern"\s*:\s*"([^"]+)"')
            foreach ($m in $matchesList) {
                & $addDomain $m.Groups[1].Value
            }
        } catch {
            # Silently ignore unreadable wrangler.local.jsonc
        }
    }

    return @($domainSet)
}

$dynamicDomains = Get-DynamicPrivateDomains

$SensitivePatterns = @(
    @{ Name = 'Google Stitch API Key'; Regex = 'AQ\.[A-Za-z0-9_-]{40,}' },
    @{ Name = 'Cloudflare Gateway Token'; Regex = 'gtw_[A-Za-z0-9_-]{20,}' },
    @{ Name = 'Personal User Path'; Regex = '[A-Za-z]:[\\/]+Users[\\/]+(?!<|your-)[A-Za-z0-9._-]+' },
    @{ Name = 'Legacy Repo Path'; Regex = 'AIProject[/\\]stitch-mcp-proxy' }
)

foreach ($domain in $dynamicDomains) {
    $SensitivePatterns += @{ Name = 'Private Domain'; Regex = [regex]::Escape($domain) }
}

Write-Host "Loaded $($dynamicDomains.Count) dynamic private domain rule(s)." -ForegroundColor Gray

$SkipRegex = '(^|/)package-lock\.json$|(^|/)node_modules/|(^|/)\.git/|(^|/)\.wrangler/|\.local\.|(^|/)docs/local-|(^|/)check-desensitization\.(mjs|ps1|sh)$'

$files = @()
$untrackedSet = New-Object 'System.Collections.Generic.HashSet[string]'
$scanSource = 'git'

try {
    $gitAll = git -C $ProjectRoot ls-files --cached --others --exclude-standard 2>$null
    if ($LASTEXITCODE -eq 0 -and $gitAll) {
        $files = $gitAll -split "`r?`n" | Where-Object { $_ -ne '' } | Select-Object -Unique
    }
    $gitUntracked = git -C $ProjectRoot ls-files --others --exclude-standard 2>$null
    if ($LASTEXITCODE -eq 0 -and $gitUntracked) {
        foreach ($u in ($gitUntracked -split "`r?`n" | Where-Object { $_ -ne '' })) {
            [void]$untrackedSet.Add($u)
        }
    }
} catch {
    $scanSource = 'filesystem'
}

if ($files.Count -eq 0) {
    $scanSource = 'filesystem'
    Write-Host "Note: git ls-files not available, scanning directory files..." -ForegroundColor Gray
    $files = Get-ChildItem -Path $ProjectRoot -Recurse -File |
        Where-Object {
            $_.FullName -notmatch 'node_modules|\.git|\.wrangler|\.local\.' -and
            (($_.Name -ne '.env' -and -not $_.Name.StartsWith('.env.')) -or $_.Name -eq '.env.example')
        } |
        ForEach-Object { $_.FullName.Substring($ProjectRoot.Length + 1).Replace('\', '/') }
}

$scannedCount = 0
$scannedUntrackedCount = 0
$leakCount = 0

foreach ($file in $files) {
    $normalized = $file.Replace('\', '/')
    if ($normalized -match $SkipRegex) {
        continue
    }

    $fullPath = Join-Path $ProjectRoot $file
    if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) { continue }

    try {
        $lines = Get-Content -LiteralPath $fullPath -ErrorAction Stop
    } catch {
        continue
    }

    $scannedCount++
    if ($untrackedSet.Contains($file)) {
        $scannedUntrackedCount++
    }

    for ($i = 0; $i -lt $lines.Count; $i++) {
        $line = $lines[$i]
        foreach ($pat in $SensitivePatterns) {
            if ($line -match $pat.Regex) {
                Write-Host "  [ALERT] ${normalized}:$($i + 1) — $($pat.Name)" -ForegroundColor Red
                $leakCount++
            }
        }
    }
}

if ($scanSource -eq 'git') {
    Write-Host "Scanned $scannedCount file(s) ($scannedUntrackedCount untracked non-ignored)." -ForegroundColor Gray
} else {
    Write-Host "Scanned $scannedCount file(s) (filesystem fallback)." -ForegroundColor Gray
}

Write-Host ""
if ($leakCount -eq 0) {
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host " [PASS] Clean! No sensitive patterns found." -ForegroundColor Green
    Write-Host " Repository is safe to commit and push to GitHub." -ForegroundColor Green
    Write-Host "==========================================================" -ForegroundColor Green
    exit 0
} else {
    Write-Host "==========================================================" -ForegroundColor Red
    Write-Host " [FAIL] Found $leakCount sensitive match(es)!" -ForegroundColor Red
    Write-Host " DO NOT push to GitHub! Mask credentials before pushing." -ForegroundColor Red
    Write-Host "==========================================================" -ForegroundColor Red
    exit 1
}
