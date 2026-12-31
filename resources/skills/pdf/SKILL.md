---
name: pdf
description: 定位、分页读取、核查和生成 PDF 文档，覆盖长文先定位、扫描件降级、表格/图表视觉核对及交付校验
---

# PDF 读取与处理方法

本技能只使用 mini-buddy 实际提供的能力，并按需配合待集成的受控本机命令工具（拟名 `shell`，默认关闭，启用后每条命令须人工审批）。

## 1. 先选择路径

| 场景 | 首选方法 | 依赖与限制 |
| --- | --- | --- |
| 查找授权目录中的 PDF | `glob(pattern="**/*.pdf")` 或 `file_list` | 内置只读工具，无需外部依赖 |
| 读取数字版 PDF 正文 | `file_read(path, pages="1-10")` | 内置 `unpdf` 按页抽取，无需 Python/poppler；单次最多 20 页、24 KB |
| 超过 20 页定位特定数据 | 先读首页/目录页（如 `pages="1-3"`），再按目标页码分段读 | 避免盲目逐页全读耗尽上下文 |
| 扫描件/纯图片 PDF | `file_read` 会返回 `noTextDetected=true` 与提示 | 当前未内置 OCR；不要猜测图片文字，如实告知用户并提供外部 OCR 建议 |
| 图表或复杂跨页财务表 | 若模型支持视觉且已有渲染 PNG，用 `file_read` 读单页图片 | 若无 `pdftoppm`/`pypdfium2` 或模型未开启视觉，须明确标注无法视觉核对 |
| 合并、拆分、表单填写、生成 PDF | 需用户开启并批准受控 `shell`（若已集成）并确认本机依赖 | 不承诺预装 Python/pypdf/LibreOffice/poppler，缺失时说明限制 |

## 2. 内置读取规范（`file_read`）

1. **先读小窗口**：未传 `pages` 时默认读取 `1-10` 页并标明 `totalPages`、`unreadPages` 与 `nextPages`。
2. **单页超限续读**：若单页文本超过字节预算，工具会返回 `partialPages`、`nextPages` 与 `nextPageOffset`（0-based Unicode 码点偏移）；必须传回 `pages` 与 `pageOffset=nextPageOffset` 继续读完当前页，不要跳过当前页下半部分。
3. **显式记录覆盖范围**：汇报结论时必须标明「已读取页码」与「未读取页码/未读偏移」，禁止假定未读页没有例外或补充条款。
4. **语法与边界**：`pages` 支持单页 `"3"`、区间 `"1-5"`、开放区间 `"5-"`；单次超过 20 页会被拒绝。
5. **错误与降级**：
   - `INVALID_PDF`：文件为空、损坏或缺少 `%PDF-` 文件头。
   - `PDF_ENCRYPTED`：已加密或需密码，无法直接读取。
   - `FILE_TOO_LARGE`：超过文件大小上限（默认 20 MB）。
   - `noTextDetected=true`：空白页或扫描件，未提取到可用文本。

## 3. 需要本地脚本处理时（仅在 `shell` 已集成且获批后）

**前置检查（禁止自动安装软件）**：
```powershell
foreach ($cmd in @("python", "python3", "pdfinfo", "pdftotext", "pdftoppm", "soffice")) {
  if (Get-Command $cmd -ErrorAction SilentlyContinue) { "${cmd}: OK" } else { "${cmd}: MISSING" }
}
```
若缺失所需工具，停止脚本步骤并明确告知用户「缺少 `<工具名>`，当前仅能完成内置正文抽取或给出方案」。

**常见处理与校验**：
- **生成/修订脚本**：用 `file_write`（仅新建）或 `file_patch`（带 `expectedVersion`）把可复查脚本写入用户授权的可写目录，等待用户批准后再执行。
- **JSON 参数序列化**：中文/全角标点参数统一用 UTF-8 与 `ensure_ascii=False` 写入 JSON，避免编码损坏。
- **表单填写（若已确认安装 `pypdf>=4`）**：使用 `PdfWriter(clone_from=src)` + `update_page_form_field_values(...)` + `set_need_appearances_writer(True)`，写后重新用 `file_read` 或 `pypdf` 读回校验字段值。
- **交付验收**：
  1. 用 `file_read` 逐段回读生成 PDF 的正文、页数和关键数字（配合 `calculate` 复核合计数）。
  2. 若本机有 `pdfinfo`/`pdfimages`，核查纸张尺寸与图片数量（切勿用 `2>$null` 或 `2>/dev/null` 吞掉错误输出）。
  3. 明确区分「已核验正文」「仅基于元数据/未读页」「因缺少渲染/OCR 工具未视觉复核」。
