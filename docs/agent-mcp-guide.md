# Stitch MCP Agent 对接与工具使用完整指南

本项目为 **Google Stitch MCP** 提供了轻量、安全、低延迟的高性能反向代理网关与 Agent 适配器，支持任意兼容 Model Context Protocol (MCP) 的 AI Agent（包括 Antigravity、Claude Desktop、Cursor、VS Code Cline/Roo Code、Windsurf 等）直接调用 Google 官方 Stitch 智能 UI 生成与代码构建服务。

---

## 🚀 两种 Agent 对接方式对比

| 对接方式 | 推荐场景 | 核心优势 |
|---|---|---|
| **方式 1：本地轻量适配器（推荐）**<br>`node bin/stitch-agent-mcp.mjs` | 本地日常开发、多 Agent 协作、避免配置暴露密钥 | **密钥零泄漏**：自动从本地私密 `.env` 加载凭据，Agent 配置文件中无需明文填写 API Key，推代码绝无泄漏风险。 |
| **方式 2：官方 `mcp-remote` 直连**<br>`npx -y mcp-remote <URL> --header ...` | 单次临时调试或纯远程环境 | 直接通过 CLI 传参连接远程网关端点。 |

---

## 🛠️ 方式 1：通过内置适配器对接（推荐，零密钥暴露）

### 优势
在 Agent 的配置文件中，只需指向 `bin/stitch-agent-mcp.mjs`，凭据保留在根目录受 `.gitignore` 保护的 `.env` 中：
```env
STITCH_PROXY_URL=https://stitch.your-domain.com/mcp
STITCH_API_KEY=YOUR_GOOGLE_STITCH_API_KEY
GATEWAY_TOKEN=YOUR_GATEWAY_TOKEN
```

### 1. Google Antigravity / Gemini CLI
配置文件路径：
- Windows: `%USERPROFILE%\.gemini\config\mcp_config.json`
- macOS/Linux: `~/.gemini/config/mcp_config.json`

```json
{
  "mcpServers": {
    "StitchMCP": {
      "command": "node",
      "args": [
        "<path-to-repo>/bin/stitch-agent-mcp.mjs"
      ]
    }
  }
}
```

### 2. Claude Desktop (官方客户端)
配置文件路径：
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "stitch": {
      "command": "node",
      "args": [
        "<path-to-repo>/bin/stitch-agent-mcp.mjs"
      ]
    }
  }
}
```

### 3. Cursor (AI 编辑器)
可在 `~/.cursor/mcp.json` 中配置，或在 **Cursor Settings ➔ Features ➔ MCP ➔ Add New MCP Server**：
- **Name**: `stitch`
- **Type**: `command`
- **Command**: `node <path-to-repo>/bin/stitch-agent-mcp.mjs`

```json
{
  "mcpServers": {
    "stitch": {
      "command": "node",
      "args": [
        "<path-to-repo>/bin/stitch-agent-mcp.mjs"
      ]
    }
  }
}
```

### 4. VS Code 插件 (Cline / Roo Code)
配置文件路径：
- Cline: `%APPDATA%\Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json`
- Roo Code: `%APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\settings\cline_mcp_settings.json`

```json
{
  "mcpServers": {
    "stitch": {
      "command": "node",
      "args": [
        "<path-to-repo>/bin/stitch-agent-mcp.mjs"
      ],
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

### 5. Windsurf / Codeium Cascade
配置文件路径：
- `~/.codeium/windsurf/mcp_config.json`

```json
{
  "mcpServers": {
    "stitch": {
      "command": "node",
      "args": [
        "<path-to-repo>/bin/stitch-agent-mcp.mjs"
      ]
    }
  }
}
```

---

## 🌐 方式 2：通过 `mcp-remote` 直连配置模板

若需要直接通过 `mcp-remote` 命令行启动，配置示例如下（请将占位符替换为您实际的域名与 Key）：

```json
{
  "mcpServers": {
    "stitch": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://stitch.your-domain.com/mcp",
        "--header",
        "X-Goog-Api-Key: YOUR_GOOGLE_STITCH_API_KEY",
        "--header",
        "X-Gateway-Token: YOUR_GATEWAY_TOKEN"
      ]
    }
  }
}
```

---

## 🧰 Google Stitch MCP 提供的 15 个核心工具矩阵

当 Agent 成功接入 Stitch MCP 后，可自动识别并调用以下 15 个 Google 官方工具：

| 工具名称 | 功能描述 | 典型输入参数 |
|---|---|---|
| `create_project` | 创建新的 Stitch UI 项目容器 | `title`: 项目名称 |
| `get_project` | 获取指定 Stitch 项目的元数据与状态 | `name`: 项目资源路径 |
| `list_projects` | 列出当前用户所有 Stitch 项目 | 默认无参 |
| `delete_project` | 删除指定 Stitch 项目 | `name`: 项目资源路径 |
| `list_screens` | 列出项目下生成的所有 UI 界面 / 屏幕 | `parent`: 项目资源路径 |
| `get_screen` | 获取单个 UI 界面的代码与渲染图元 | `name`: 界面资源路径 |
| `generate_screen_from_text` | **核心**：根据自然语言 Prompt 生成全套 UI 界面与前端代码 | `parent`, `prompt` |
| `edit_screens` | **核心**：根据自然语言 Prompt 迭代修改现有界面组件 | `parent`, `prompt`, `screen_ids` |
| `generate_variants` | 根据已有页面生成多种不同视觉风格与版式变体 | `parent`, `prompt`, `screen_id` |
| `create_design_system` | 为项目创建视觉规范与设计系统 (Design System) | `parent`, 品牌色彩、间距、排版规范 |
| `upload_design_md` | 上传现有的 `DESIGN.md` 设计规范文件 | `parent`, `content` |
| `create_design_system_from_design_md` | 直接从 `DESIGN.md` 解析并生成项目设计系统 | `parent` |
| `update_design_system` | 调整更新项目设计系统全局风格 | `name`, 更新参数 |
| `list_design_systems` | 列出项目下的所有设计系统 | `parent` |
| `apply_design_system` | 将设计规范全局批量应用到目标界面集合 | `parent`, `design_system_id`, `screen_ids` |

---

## 💡 Agent 交互示范提示词 (Prompting Guide)

配置完成后，您可以在 Agent 对话窗口中直接下达自然语言指令体验 Stitch 的 UI 设计能力：

### 示例 1：创建项目并生成现代电商控制台
> *"使用 Stitch MCP 创建一个名为 'E-Commerce Dashboard' 的项目，并为我生成一个深色主题的现代分析仪表盘页面，包含销售趋势图表、最新订单列表和 KPI 指标卡片。"*

### 示例 2：基于已有界面进行微调迭代
> *"在刚才生成的仪表盘页面中，将顶部导航栏改为玻璃拟态（Glassmorphism）质感，并在订单列表右侧增加导出 CSV 的操作按钮。"*

### 示例 3：为应用生成统一设计系统
> *"为我的应用创建一个 Tailwind 风格的现代化设计系统，主色调为深靛蓝（#4F46E5），强调色为珊瑚粉（#F43F5E），圆角为 12px，并将其应用到现有的全部屏幕中。"*

---

## 🩺 快速连通性自检命令

在终端中执行以下命令，可一键验证当前 Agent 适配器与线上端点的连接情况：

```bash
# 验证适配器与 Google 源站连接，并输出可用工具列表
node bin/stitch-agent-mcp.mjs --verify

# 或运行全面诊断脚本
npm run test:proxy
```
