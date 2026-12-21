# 凭据管理、Cloudflare 认证与安全脱敏规范指南

本文档全面阐述本项目涉及的核心凭据机制、Cloudflare 认证脚本用法以及提交 GitHub 前的脱敏安全规范。

---

## 🔑 核心凭据矩阵概览

| 凭据名称 | 所属服务 | 携带方式 | 说明与安全级别 |
|---|---|---|---|
| **Google Stitch API Key** | Google Cloud / Stitch API | 请求头 `X-Goog-Api-Key` | 🔴 **高危机密**。调用 Google Stitch 官方生成服务的通行证。Worker 仅透明透传，不持久化存储。 |
| **网关防护盾 Token (`GATEWAY_TOKEN`)** | Cloudflare Worker 边缘 | 请求头 `X-Gateway-Token` | 🟡 **重要私密**。由您自定义的安全令牌，用于在 Cloudflare 边缘拦截未授权公网扫描与盗刷。 |
| **Cloudflare API Token** | Cloudflare 平台 | 环境变量 `CLOUDFLARE_API_TOKEN` | 🟡 **运维凭据**。用于自动化部署 Worker（具有 Worker 脚本编辑权限）及 GitHub Actions CI/CD。 |
| **Cloudflare Account ID** | Cloudflare 账户 | 环境变量 `CLOUDFLARE_ACCOUNT_ID` | 🟢 **账户标识**。您的 Cloudflare 账户全局唯一 32 位十六进制标识。 |

---

## 🛠️ 一键自动化脚本：Cloudflare 认证与密钥管理

本项目提供了开箱即用的自动化管理脚本，无论在 Windows 还是 Linux/macOS 均可一键完成配置：

### 1. 运行配置向导
- **Windows (PowerShell)**:
  ```powershell
  # 交互式向导（自动生成安全 Token、更新 .env 并上传 Worker Secret）
  powershell -ExecutionPolicy Bypass -File scripts/setup-cloudflare-auth.ps1

  # 或直接指定参数非交互式执行：
  powershell -ExecutionPolicy Bypass -File scripts/setup-cloudflare-auth.ps1 -GenerateToken
  ```
- **Linux / macOS (Bash)**:
  ```bash
  chmod +x scripts/setup-cloudflare-auth.sh
  ./scripts/setup-cloudflare-auth.sh
  ```

### 2. 脚本自动化处理流程
1. **自动生成高熵随机防盗刷令牌**：采用强加密算法生成 `gtw_<32-chars>` 安全令牌。
2. **安全同步本地 `.env`**：自动将最新凭据更新入根目录 `.env` 文件。
3. **云端密钥自动写入**：自动调用 `npx wrangler secret put GATEWAY_TOKEN` 将密钥同步到 Cloudflare 边缘。
4. **即时健康与阻断自检**：自动对边缘网关 `/health` 探针发起验证，确保防护盾状态处于激活态（`auth_shield_enabled: true`）。

---

## 📚 Google Stitch API Key 获取与轮换指南

### 1. 获取 Stitch API Key
1. 访问 [Google Cloud Console](https://console.cloud.google.com/) 或 Google Stitch 开发者内测平台。
2. 进入 **APIs & Services (API 与服务)** ➔ **Credentials (凭据)**。
3. 点击 **+ CREATE CREDENTIALS (创建凭据)** ➔ 选择 **API key**。
4. 在 API 限制（API restrictions）中，可将范围限制在 `Stitch API` 或关联的 Gemini / 生成式 AI 套件中。
5. 复制生成的 Key（格式通常为 `AQ.Ab8...` 或 `AIzaSy...`）。

### 2. 本地配置 Stitch Key
只需将其写入项目根目录下的 `.env` 文件中即可：
```env
STITCH_API_KEY=YOUR_ACTUAL_STITCH_API_KEY_HERE
```
随后运行 `node bin/stitch-agent-mcp.mjs --verify` 即可立刻确认 Key 的有效性。

---

## 🛡️ GitHub 上传脱敏与防泄密安全规范 (重要)

在将本项目克隆、修改或推送到 GitHub 公开仓库时，**必须严格遵循以下脱敏准则**：

### 1. 严格受 Git 忽略的文件清单
本项目已在 [`.gitignore`](../.gitignore) 中做好了严格的防御拦截规则，以下文件**永远不会**也不会被推送到 GitHub：

```gitignore
# 真实凭据环境文件
.env
.env.*
!.env.example

# 本地私密文档与凭据配置
docs/local-*
docs/*.local.*
docs/*.local.md
docs/private/
*.local.*
*.local.md
*.local.jsonc
mcp_config*.json
```

### 2. 真实密钥 vs 脱敏占位符对照表

| 凭据项 | 本地私有文件中的真实值示例 | 上传到 GitHub / 公共文档中的脱敏占位符 |
|---|---|---|
| **Stitch API Key** | `AQ.<your-stitch-api-key>` | `YOUR_GOOGLE_STITCH_API_KEY` |
| **网关防护盾 Token** | `gtw_<your-gateway-token>` | `YOUR_GATEWAY_TOKEN` |
| **反代自定义域名** | `stitch.your-domain.com` | `stitch.your-domain.com` |
| **Cloudflare Token** | `9abcdef0123456789...` | `YOUR_CLOUDFLARE_API_TOKEN` |

### 3. 推送前一键脱敏安全扫描器
在执行 `git commit` 或 `git push` 前，请务必运行项目内置的脱敏安全扫描脚本：

- **Windows (PowerShell)**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/check-desensitization.ps1
  # 或通过 npm 运行：
  npm run scan:security
  ```
- **Linux / macOS (Bash)**:
  ```bash
  ./scripts/check-desensitization.sh
  ```

若扫描器检测到任何未被脱敏的真实 Key、Token 或私有域名引用，会立即抛出警告并返回退出码 1，阻断不安全推送，100% 确保您的代码库安全合规。
