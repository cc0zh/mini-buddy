# Worker 资料检索、联网与文档处理用法

本文记录本次新增的四项 Worker 能力及边界；秘书（Secretary）仍保持零执行工具。

## 1. 文件定位与内容检索：`glob` / `grep`

- 自动随授权目录（只读或可写）开放给 Worker。
- **`glob`**：支持 `*`、`?`、`**`、`[abc]`/`[!abc]` 与有界 `{a,b}` 展开；无 `/` 时按文件名匹配任意嵌套层级；使用迭代匹配器，不调用系统 Shell、不生成动态正则。
- **`grep`**：默认字面量匹配（`regex=false`）；启用 `regex=true` 时拒绝回溯型危险模式（如嵌套量词、反向引用、环视）；支持 `glob` 过滤、`ignoreCase`、`contextLines`（0–5）、`maxMatches`、`maxMatchesPerFile`。
- **安全与反馈**：隐藏 `.git`/`.env`/`*.pem` 等敏感路径，拒绝越权符号链接与多硬链接文件，跳过二进制/非 UTF-8/超限文件并计数；多根同名相对路径自动附加 `disambiguatePath`；明确报告空结果、截断原因（`max_results` / `max_matches` / `max_output_bytes` / `timeout` 等）与不可读项。

## 2. 桌面版联网检索与网页读取：`web_search` / `web_fetch`

- 入口：桌面版「设置 → 工具与技能 → 公开联网检索与网页读取」。
- **默认关闭**；仅启用后对 Worker 开放。
- **域名白名单**：留空允许公开 HTTP(S)，填写后仅允许列表内域名及子域名；拒绝协议/路径/通配符/本机与内网域名。
- **搜索后端**：`auto` 默认使用免密钥公开 `bing-rss`，**绝不静默消耗**环境中的 `BRAVE_API_KEY` / `TAVILY_API_KEY`；显式选择 `brave`/`tavily` 时仅保存环境变量名（拒绝疑似密钥原文）。
- **边界与撤销**：逐跳复核重定向与 DNS 公网 IP，结果统一标注 `untrusted_external_web`；关闭联网时通过 live kill-switch 同步撤销进行中的跳转并在重启后移除工具。

## 3. 统一扩展 `file_read`（文本 / PDF / 图片）

- **文本**：完全保留原有 `startLine`/`endLine`、截断语义与 SHA-256 `version`（供 `file_patch` 校验）。
- **PDF（`.pdf`）**：内置纯 JS `unpdf`（懒加载）按页抽取正文，支持 `pages`（如 `"3"`、`"1-5"`、`"5-"`，单次最多 20 页 / 24 KB）与单页超限续读 `pageOffset`（0-based Unicode 码点偏移）；默认读 `1-10` 页并明确返回 `totalPages`、`partialPages`、`unreadRanges`、`nextPages` 与 `nextPageOffset`。扫描件/无文本页返回 `noTextDetected=true` 与明确说明（未内置 OCR）。损坏、加密、超限（默认 20 MB）或预算过小无法推进时明确报错。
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

> **受控本机命令依赖说明**：二进制 OOXML（`.docx`/`.xlsx`/`.pptx`）的深度创建/修订、表单填写、公式重算或页面视觉渲染，需依赖待集成的受控 `shell` 工具（默认关闭、逐项人工审批）以及本机已安装的 Python/LibreOffice/poppler 等工具。技能不会承诺上述软件预装，也不会自动安装用户软件；缺失时将明确告知限制。
