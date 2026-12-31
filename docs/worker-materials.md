# Worker 资料检索、联网与文档处理用法

本文记录本次新增的四项 Worker 能力及边界；秘书（Secretary）仍保持零执行工具。

## 1. 文件定位与内容检索：`glob` / `grep`

- 自动随授权目录（只读或可写）开放给 Worker。
- **`glob`**：支持 `*`、`?`、`**`、`[abc]`/`[!abc]` 与有界 `{a,b}` 展开；无 `/` 时按文件名匹配任意嵌套层级；使用迭代匹配器，不调用系统 Shell、不生成动态正则。
- **`grep`**：默认字面量匹配（`regex=false`）；启用 `regex=true` 时拒绝回溯型危险模式（如嵌套量词、反向引用、环视）；支持 `glob` 过滤、`ignoreCase`、`contextLines`（0–5）、`maxMatches`、`maxMatchesPerFile`。
- **安全与反馈**：共用 `walkAuthorizedEntries` 遍历器，隐藏 `.git`/`.env`/`*.pem` 等敏感路径，拒绝越权符号链接与多硬链接文件，多根同名自动附加 `disambiguatePath`；明确区分可靠无结果 `(no matches)`、未扫完整 `scanComplete=false` 与输出截断（首块超 `maxOutputBytes` 时正文与计数保持一致）。

## 2. 联网检索与网页读取：`web_search` / `web_fetch`（对齐 EnsoCode 0.3.15，已下线旧协议）

- **开关入口**：桌面版「设置 → 工具与技能 → 公开联网检索与网页读取」或 CLI `--enable-web`；**默认关闭**。
- **已移除旧接口（无向后兼容别名）**：已下线 `--search-provider`、`--search-api-key-env`、`--allow-domain`、`bing-rss`、`brave`、`tavily`、`maxResults` 及对应桌面端搜索供应方/密钥环境变量配置项。旧配置若含 `webSearchProvider` / `webSearchApiKeyEnv`，加载时会保留 `webAllowedDomains` 限制并安全回到 `webEnabled: false`，需用户阅读新说明后重新启用。
- **`web_search({ query })`**：仅接收 `query`。优先复用当前会话模型原生搜索（`anthropic-messages`、`openai-responses`、`openai-codex-responses`、`google-generative-ai`，以及精确 `hostname === "api.x.ai"` 的 `openai-completions`；普通兼容网关不假定支持）。无可用原生通道或失败时回退至第三方免密钥 **Exa MCP**（`https://mcp.exa.ai/mcp?tools=web_search_exa`），回退请求**仅发送 `query`**（不含模型密钥、本地文件、其他会话消息或私有配置）。
  - 永久不支持（HTTP `400/404/405/422/501` 或 200 无来源）记入当前会话 `unsupported` 集合，后续直接跳过原生；临时错误（`429/5xx`/网络/超时）降级但不拉黑；取消或宿主撤权时立即终止，绝不再发回退请求；Exa HTTP 200 限流/无解析结果按失败处理。
- **`web_fetch({ url, offset? })`**：抓取公开 HTTP(S) 网页为 Markdown（HTML，支持 `<meta charset>` 与 `Content-Type` 编码、保留绝对链接与代码块/表格/列表；`<article>`/`<main>` 短正文 `< 200` 字退回 `body`，无 `<article>` 页面剥离 `<nav>`/`<aside>`/`<footer>` 噪声）或纯文本（JSON/XML/text），单页 `50,000` 字符、上限 `5 MB` / `30 s` / `5` 跳重定向，经 `prepareArguments` 归一 `url`/`offset` 并以 `additionalProperties: false` 拒绝旧参数。支持 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`（直连固定已校验公网 IP，HTTPS 代理走 `CONNECT` 隧道且不泄露代理凭据；代理无法绕过私网校验）。
  - *离线沙箱说明*：`linkedom`、`@mozilla/readability`、`turndown` 在无外网沙箱下无法安装（`ETIMEDOUT`），当前使用零外部依赖的洁净室 `src/tools/web-html.ts` 实现；后续在有网环境可按需替换。
- **宿主政策分层**：桌面版 `webEnabled` 总开关与可选 `webAllowedDomains` 白名单独立于工具协议（拒绝本机/内网 IP 及 `.localhost`/`.local`/`.internal`/`.home.arpa`），关网时通过 live kill-switch 同步撤权。

## 3. 统一扩展 `file_read`（文本 / PDF / 图片）

- **文本**：完全保留原有 `startLine`/`endLine`、截断语义与 SHA-256 `version`（供 `file_patch` 校验）。
- **PDF（`.pdf`）**：内置纯 JS `unpdf`（懒加载）搭配 `pdfjs-dist` 标准 **Apache-2.0** 离线 CMap 资源（`cmaps/` 共 169 个文件、约 1.11 MB，构建时复制至 `dist/desktop/resources/pdf-cmaps/` 随包离线分发，不联网、不复制私有字体），可直接提取非嵌入 Type0/CID 编码中文 PDF（如 `STSong-Light` / `UniGB-UCS2-H`）。支持 `pages` 与单页超限续读 `pageOffset`（0-based Unicode 码点偏移）；若遇到本地 CMap 确实缺失的字体编码，会明确返回 `decodeFailed=true` 与 `missingCmaps`，不再误报为扫描件/空白页。
- **图片（`.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`）**：按魔数识别真实格式并解析宽高（上限 5 MB、单边 8192 px、总像素 2500 万）。
  - 仅当模型声明支持视觉（桌面版「设置 → 模型与连接 → 模型支持图片输入」或 CLI `--supports-vision`，默认关闭）时，以真实 Pi `image` 内容块传递，**不把 base64 塞进文本提示**。
  - 纯文本模型自动安全降级为元数据与提示，不发送图片像素或 base64。
  - 历史轮次工具结果中的图片在构造请求视图时自动替换为文本占位符（SQLite 原记录不变），避免旧图拖爆上下文；预算估算对每张图按保守固定值计。

## 4. 文档处理 Skills（按需 `skill_read`）

内置四项只读方法（`resources/skills/{pdf,docx,xlsx,pptx}/SKILL.md`），系统提示仅列出名称与一行摘要，按需读取正文：

- `pdf`：长文先定位、分页读取、扫描件降级、表单与交付校验。
- `docx`：OOXML 结构读取与修订规范、批注/修订保护、结构校验。
- `xlsx`：公式优先原则、动态公式校验、CSV 直读与重算限制说明。
- `pptx`：逐页抽取正文与备注（按数值排序）、母版保留与结构校验。

> **受控本机命令依赖说明**：二进制 OOXML（`.docx`/`.xlsx`/`.pptx`）的深度创建/修订、表单填写、公式重算或页面视觉渲染，需依赖受控 `shell` 工具（默认关闭、逐项人工审批）以及本机已安装的 Python/LibreOffice/poppler 等工具。技能不会承诺上述软件预装，也不会自动安装用户软件；缺失时将明确告知限制。
