# Stitch MCP 反向代理网关工程全生命周期架构与复盘总结

> **文档性质**：内部研发、运维与安全审计复盘报告  
> **保密级别**：本地私有（已配置 `.gitignore` 阻断提交）  
> **更新时间**：2026-10-14  

---

## 一、 项目背景与原始痛点

### 1. 业务痛点分析
在基于 Google Stitch MCP 进行智能 UI 设计与前端代码生成时，由于本地直连 `https://stitch.googleapis.com` 受到网络环境阻断，原有方案主要依赖于本地科学上网代理（监听 `127.0.0.1:10808`），并在客户端通过环境变量强行注入：
```json
"env": {
  "NODE_OPTIONS": "--use-env-proxy",
  "HTTP_PROXY": "http://127.0.0.1:10808",
  "HTTPS_PROXY": "http://127.0.0.1:10808"
}
```
**该传统模式存在以下严重缺陷**：
1. **连接极不稳定**：本地代理软件节点频繁波动、断流、端口占用冲突，导致 MCP 任务执行到一半抛出握手失败；
2. **长连接脆弱**：MCP 远程协议基于 Server-Sent Events (SSE) 及长轮询，本地代理的 TCP 连接保持能力弱，易导致流式传输中断；
3. **环境污染**：强行注入 `NODE_OPTIONS` 和全局代理，对本机其他 Node.js 任务与子进程造成干扰。

### 2. 改造目标
构建专属于个人域名的全球 Anycast 边缘中转网关，以 Cloudflare Worker 作为中继：
- 全路径通配透传到 Google 源站；
- 彻底拔除本地客户端的代理依赖（清空 `env`）；
- 具备高并发、高可用、双向无缓冲流式传输能力；
- 具备健全的防盗刷与安全防御屏障。

---

## 二、 架构演进与技术决策

### 1. 方案 A：零密钥存储透明转发
- **设计考量**：在网关设计之初，评估了两种认证方案：
  - *方案 B（网关注入）*：Worker 环境变量保存 `X-Goog-Api-Key`，客户端不传 Key。缺点是一旦 Worker 泄露或多用户使用，全局密钥存在被盗用风险。
  - *方案 A（透明透传，最终采纳）*：Worker 作为纯净管道，客户端在 Header 中携带自己的 `X-Goog-Api-Key`，Worker 零感知透传。
- **收益**：Worker 代码可完全开源，Worker 云端不需要存储任何 Google 敏感凭据，彻底杜绝了数据与密钥落地的风险。

### 2. 零整包缓冲与流式传输（Streaming）优化
- **痛点**：若使用常规 `await request.json()` 或 `await response.text()`，大尺寸屏幕设计文件或持续事件流会强行驻留 Worker 内存，不仅增加数百毫秒延迟，还会因内存超限触发 128MB 熔断。
- **架构解法**：
  - 引入现代 Fetch 标准的 `duplex: 'half'`；
  - 请求流（`request.body`）直通上游；
  - 响应流（`upstreamResponse.body`）直传下游；
  - 针对 `text/event-stream` 自动注入 `Cache-Control: no-cache, no-transform` 与 `X-Accel-Buffering: no`，保证 SSE 事件毫秒级直达客户端。

### 3. 多级子域名 SSL 证书差异与解决经验
- **踩坑现象**：
  在绑定三级自定义域名（如 `stitch.cf-worker.your-domain.com`）时，DNS 虽瞬间解析成功，但 HTTPS 访问出现 `SSL handshake failure`。
- **根因分析**：
  Cloudflare 免费版 Universal SSL 只自动覆盖主域（`your-domain.com`）与所有一级通配子域（`*.your-domain.com`）。对于三级域名，Cloudflare 需单独调用 CA 机构订购独立的主机名证书，这一全网签发和分发流程通常需要 **5 ~ 15 分钟**。
- **解决机制**：
  部署时先提供受 Universal SSL 秒级保护的一级域名 `stitch.your-domain.com` 作为双保险通道；待 Cloudflare 云端边缘证书完成签发（10分钟后），平稳收敛为唯一指定的子域名，并自动清理多余域名，确保了控制台与域名的极致整洁。

---

## 三、 代码审计与安全加固总结

| 审计发现项 | 潜在隐患级别 | 加固治理措施 | 验证状态 |
|---|---|---|---|
| **公网域名扫描与盗刷** | 🟡 中度风险 | 引入 `GATEWAY_TOKEN` 防护盾机制。激活后，非授权请求在边缘被抛出 403 Forbidden 强行阻断。 | 🟢 线上实测生效，未带 Token 100% 拦截 |
| **僵死连接资源消耗** | 🟡 轻度风险 | 为普通 RPC 请求挂载 60 秒 `AbortController` 超时控制器；对 SSE 长连接智能豁免。 | 🟢 已上线 |
| **错误信息暴露** | 🟡 轻度风险 | 捕获 502/504 异常，剥离内部调用栈与网络拓扑细节，统一返回标准化脱敏 JSON。 | 🟢 已上线 |
| **畸形 HTTP Method** | 🟢 低度风险 | 增加合法 Method 白名单收敛，异常动词抛出 405 Method Not Allowed。 | 🟢 已上线 |
| **私密文档防泄露** | 🟢 重要合规 | 将 `*.local.md`、`docs/local-*`、`.env` 写入 `.gitignore`，开源文档全部泛化脱敏。 | 🟢 Git 树保持 Clean，远程零泄露 |

---

## 四、 核心参数与全平台对接成果

- **线上服务状态**：🟢 稳定运行（Cloudflare Worker 托管）
- **自定义专享域名**：`https://stitch.your-domain.com`
- **激活的网关防盗刷令牌**：`gtw_<your-gateway-token>`
- **Google API Key**：`AQ.<your-stitch-api-key>`
- **覆盖的 Agent 矩阵**：
  1. Google Antigravity / Gemini CLI（`config/mcp_config.json` 与 `antigravity-ide/mcp_config.json` 均已更新激活）
  2. Claude Desktop（配置模板已就绪）
  3. Cursor（配置模板已就绪）
  4. VS Code (Cline / Roo Code)（配置模板已就绪）
  5. Windsurf / Continue / 原生 HTTP (SSE) 客户端（配置模板已就绪）

---

## 五、 后续运维指南

1. **如需修改防盗刷密码**：
   在终端运行 `npx wrangler secret put GATEWAY_TOKEN` 即可更新，随后同步替换本地客户端的 `X-Gateway-Token` Header。
2. **如需查看实时请求日志**：
   在终端运行 `npx wrangler tail` 即可实时查看来自世界各地的 MCP 调用日志与耗时。
3. **GitHub CI/CD 自动部署**：
   在 GitHub 仓库添加 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID` 密钥后，推送至 `main` 分支即可自动触发构建与发布。
