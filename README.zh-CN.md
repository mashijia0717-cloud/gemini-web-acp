# Gemini 网页版（ACP 执行引擎）

基于 [`magpie-community/plugins`](https://github.com/magpie-community/plugins) 的 `gemini-web` 直连协议，将 Gemini 网页版（`gemini.google.com`）作为 Cindy 原生模型供应商与 ACP 执行引擎接入模型列表。

## 特性

- **直连 `StreamGenerate` 原生 1M 多轮流式请求**：无需浏览器扩展或页面 DOM 操控，使用 Gemini 网页端原生多轮会话（`cid`/`rid`/`rcid`，支持 **1M 上下文窗口**）实时流式输出思考过程与正文。
- **动态读取账号模型与思考深度（`otAQ7b`）**：登录后自动读取账号真实可用的全部模型（如 **4 Carbon**、**4 Neon**、**4 Hydrogen**、**Auto** 等），并为支持思考等级的机型自动接入 Cindy 原生思考深度滑杆（`low` / `medium` / `high`）。
- **完整多步 Agent 工具闭环**：
  - 内置本机工作区工具：`Read`（支持目录清单与超长单行分段读取）、`Write`、`Edit`（兼容 CRLF 与失配行号提示）、`LS`、`Glob`、`Grep`（单行压缩文件自动居中截取匹配片段）、`Bash`，单轮最高支持 40 步自主工具循环。
  - 全量接入 Cindy HTTP MCP 服务（`cindy_browser`、`cindy_ssh`、`cindy_computer`、`cindy_memory`、`cindy_helper`、`cindy_docs`、`cindy_orca`、`cindy` 等），并严格遵循远程工作区、好友分享与 `hostToolsOnly` 隔离规范（`cindy_exec`）。
  - 内置高容错 `<tool_call>` 解析器（3 阶段 JSON 修复兼容代码换行与正则转义、工具后防幻觉截断、畸形 JSON 自动重试与误拒自愈）。
  - 支持 Cindy 原生权限档（`default` / `acceptEdits` / `auto` / `plan`）、每轮权限闸、运行中插话（`_session/steering`）以及拖入/内嵌文件附件。
- **多账号与 Cookie 自动续期**：可在「设置 → 模型供应商 → Gemini 网页版」或插件设置页使用「独立 Chrome 登录」「粘贴 Gemini Cookie」或「访客模式」，并自动通过 `RotateCookies` 与无头 Chrome 续期。

## 致谢与协议

协议层参考并改编自 `@magpie-community/opencode-gemini-web-auth`（MIT）。本项目以 [MIT License](LICENSE) 开源。
