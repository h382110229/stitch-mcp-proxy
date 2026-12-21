#!/usr/bin/env node
/**
 * Pre-Push Desensitization & Secret Scanner (Cross-Platform Node.js)
 *
 * Zero-dependency scanner covering tracked AND untracked non-ignored files.
 * Private domains are loaded dynamically at runtime from local config/env
 * without hardcoding any private domain or personal username in source.
 * Never echoes matched secret values — reports only file path, line number, and rule name.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const PLACEHOLDER_DOMAINS = ['your-domain.com', 'example.com', 'localhost', '127.0.0.1'];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPlaceholderDomain(domain) {
  const lower = domain.toLowerCase();
  return PLACEHOLDER_DOMAINS.some(
    (placeholder) => lower === placeholder || lower.endsWith(`.${placeholder}`)
  );
}

function normalizeDomain(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    return new URL(withProto).hostname.toLowerCase();
  } catch {
    const stripped = trimmed
      .replace(/^https?:\/\//i, '')
      .split(/[/?#:]/)[0]
      .trim()
      .toLowerCase();
    return stripped;
  }
}

function loadDynamicPrivateDomains() {
  const domains = new Set();
  const addDomain = (raw) => {
    const host = normalizeDomain(raw);
    if (host && !isPlaceholderDomain(host)) {
      domains.add(host);
    }
  };

  // 1. Environment variable SENSITIVE_DOMAINS (comma-separated)
  if (process.env.SENSITIVE_DOMAINS) {
    for (const part of process.env.SENSITIVE_DOMAINS.split(',')) {
      addDomain(part);
    }
  }

  // 2. Local .env STITCH_PROXY_URL hostname
  const envPath = path.join(projectRoot, '.env');
  if (fs.existsSync(envPath)) {
    try {
      const content = fs.readFileSync(envPath, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const key = trimmed.slice(0, eqIdx).trim();
          if (key === 'STITCH_PROXY_URL') {
            let val = trimmed.slice(eqIdx + 1).trim();
            if (
              (val.startsWith('"') && val.endsWith('"')) ||
              (val.startsWith("'") && val.endsWith("'"))
            ) {
              val = val.slice(1, -1);
            }
            addDomain(val);
          }
        }
      }
    } catch {
      // Silently ignore unreadable local .env
    }
  }

  // 3. Local wrangler.local.jsonc "pattern" field values
  const wranglerLocalPath = path.join(projectRoot, 'wrangler.local.jsonc');
  if (fs.existsSync(wranglerLocalPath)) {
    try {
      const content = fs.readFileSync(wranglerLocalPath, 'utf8');
      const patternRegex = /"pattern"\s*:\s*"([^"]+)"/g;
      let match;
      while ((match = patternRegex.exec(content)) !== null) {
        addDomain(match[1]);
      }
    } catch {
      // Silently ignore unreadable wrangler.local.jsonc
    }
  }

  return Array.from(domains);
}

const STATIC_RULES = [
  { name: 'Google Stitch API Key', regex: /AQ\.[A-Za-z0-9_-]{40,}/ },
  { name: 'Cloudflare Gateway Token', regex: /gtw_[A-Za-z0-9_-]{20,}/ },
  { name: 'Personal User Path', regex: /[A-Za-z]:[\\/]+Users[\\/]+(?!<|your-)[A-Za-z0-9._-]+/i },
  { name: 'Legacy Repo Path', regex: /AIProject[/\\]stitch-mcp-proxy/i },
];

const SKIP_PATTERNS = [
  /(?:^|\/)package-lock\.json$/,
  /(?:^|\/)node_modules\//,
  /(?:^|\/)\.git\//,
  /(?:^|\/)\.wrangler\//,
  /\.local\./,
  /(?:^|\/)docs\/local-/,
  /(?:^|\/)check-desensitization\.(?:mjs|ps1|sh)$/,
];

function shouldSkip(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  return SKIP_PATTERNS.some((re) => re.test(normalized));
}

function listFilesViaGit() {
  const rawAll = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard'],
    { cwd: projectRoot, encoding: 'utf8' }
  );
  const rawUntracked = execFileSync(
    'git',
    ['ls-files', '--others', '--exclude-standard'],
    { cwd: projectRoot, encoding: 'utf8' }
  );

  const allFiles = Array.from(
    new Set(rawAll.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))
  );
  const untrackedSet = new Set(
    rawUntracked.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  );
  return { files: allFiles, untrackedSet, source: 'git' };
}

function walkDirectory(dir, baseDir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (['node_modules', '.git', '.wrangler'].includes(entry.name)) continue;
      walkDirectory(fullPath, baseDir, acc);
    } else if (entry.isFile()) {
      if ((entry.name === '.env' || entry.name.startsWith('.env.')) && entry.name !== '.env.example') {
        continue;
      }
      acc.push(relPath);
    }
  }
  return acc;
}

function main() {
  console.log('==========================================================');
  console.log(' Pre-Push Desensitization & Secret Scanner (Node.js)');
  console.log('==========================================================');

  const dynamicDomains = loadDynamicPrivateDomains();
  const sensitiveRules = [
    ...STATIC_RULES,
    ...dynamicDomains.map((domain) => ({
      name: 'Private Domain',
      regex: new RegExp(escapeRegex(domain), 'i'),
    })),
  ];
  console.log(`Loaded ${dynamicDomains.length} dynamic private domain rule(s).`);

  let files = [];
  let untrackedSet = new Set();
  let source = 'git';

  try {
    ({ files, untrackedSet, source } = listFilesViaGit());
  } catch {
    source = 'filesystem';
    console.log('Note: git ls-files unavailable, falling back to directory scan...');
    files = walkDirectory(projectRoot, projectRoot);
  }

  let scannedCount = 0;
  let scannedUntrackedCount = 0;
  let leakCount = 0;

  for (const file of files) {
    const normalized = file.replace(/\\/g, '/');
    if (shouldSkip(normalized)) continue;

    const fullPath = path.join(projectRoot, file);
    if (!fs.existsSync(fullPath)) continue;

    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    let content;
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    scannedCount++;
    if (untrackedSet.has(file)) {
      scannedUntrackedCount++;
    }

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of sensitiveRules) {
        if (rule.regex.test(line)) {
          console.log(`  [ALERT] ${normalized}:${i + 1} — ${rule.name}`);
          leakCount++;
        }
      }
    }
  }

  if (source === 'git') {
    console.log(`Scanned ${scannedCount} file(s) (${scannedUntrackedCount} untracked non-ignored).`);
  } else {
    console.log(`Scanned ${scannedCount} file(s) (filesystem fallback).`);
  }
  console.log('');

  if (leakCount === 0) {
    console.log('==========================================================');
    console.log(' [PASS] Clean! No sensitive patterns found.');
    console.log(' Repository is safe to commit and push to GitHub.');
    console.log('==========================================================');
    process.exit(0);
  } else {
    console.log('==========================================================');
    console.log(` [FAIL] Found ${leakCount} sensitive match(es)!`);
    console.log(' DO NOT push to GitHub! Mask credentials before pushing.');
    console.log('==========================================================');
    process.exit(1);
  }
}

main();
