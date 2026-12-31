---
name: docx
description: 处理 Word DOCX 文档：定位、结构与正文读取、安全修订流程、OOXML 校验及缺失依赖时的降级说明
---

# Word (DOCX) 文档处理方法

`.docx` 是符合 ECMA-376 的 ZIP + XML（OOXML）压缩包，**不能**用纯文本 `file_read` 直接读取。请按 mini-buddy 现有能力与待集成的受控本机命令工具（拟名 `shell`，默认关闭且逐项人工审批）分流执行。

## 1. 先选择路径

| 场景 | 首选方法 | 依赖与限制 |
| --- | --- | --- |
| 查找授权目录中的 DOCX | `glob(pattern="**/*.docx")` 或 `file_list` | 内置只读工具，无需外部依赖 |
| 起草可审阅的报告/纪要草稿 | 先用 `file_write` 输出 `.md` 到可写目录，待批准 | 内置能力，保留版本与审批 |
| 读取/核查现有 `.docx` 正文、标题、表格、批注 | 若 `shell` 已集成并获批，用 Python 标准库 `zipfile` + `xml.etree.ElementTree` 或 `python-docx` 抽取 | 不承诺预装 Python 或 `python-docx`；无 `shell` 时如实说明限制 |
| 创建、修改或套模板生成 `.docx` | 在 `shell` 获批且确认本机有 `python-docx` / `pandoc` / LibreOffice 后执行脚本 | 切勿破坏原有样式、页眉页脚与修订记录 |
| 版面渲染与视觉核对 | 需 `soffice` 转 PDF + `pdftoppm` 转 PNG，再用 `file_read` 单页看图 | 未安装时必须标注「仅完成结构/文本校验，未做版面视觉核对」 |

## 2. 依赖检查（仅在 `shell` 已集成且获批后）

```powershell
foreach ($cmd in @("python", "python3", "pandoc", "soffice", "pdftoppm")) {
  if (Get-Command $cmd -ErrorAction SilentlyContinue) { "${cmd}: OK" } else { "${cmd}: MISSING" }
}
```
不得自动联网安装或提权安装软件。如缺失 `python-docx`、`pandoc` 或 LibreOffice，直接向用户说明缺失项及可替代的 Markdown 草稿交付方案。

## 3. 零第三方依赖的 DOCX 读取与修订（Python 标准库）

`.docx` 核心部件位于压缩包内的 `word/document.xml`（正文）、`word/header*.xml` / `word/footer*.xml`（页眉页脚）、`word/comments.xml`（批注）。

**安全只读抽取示例**：
```python
import sys, zipfile, xml.etree.ElementTree as ET
from pathlib import Path

NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
with zipfile.ZipFile(Path(sys.argv[1]), "r") as zf:
    root = ET.fromstring(zf.read("word/document.xml"))
    for p in root.findall(".//w:body/w:p", NS):
        txt = "".join(t.text or "" for t in p.findall(".//w:t", NS))
        if txt.strip():
            print(txt)
    for tbl in root.findall(".//w:body/w:tbl", NS):
        print("[TABLE]")
        for tr in tbl.findall("w:tr", NS):
            cells = ["".join(t.text or "" for t in tc.findall(".//w:t", NS)).strip() for tc in tr.findall("w:tc", NS)]
            print(" | ".join(cells))
```

**修改既有 DOCX 原则**：
1. 始终**先备份原件或另存新文件名**（不覆盖原文件），修改前先记录原件关键段落与表格行数。
2. 简单文字替换：若目标文字可能被 Word 拆分成多个 `<w:r>/<w:t>` run，必须按段落检查，不能盲目字符串替换整个 XML。
3. 正式排版与模板：若已安装 `python-docx`，使用 `Document(src)` 保留原有 `styles`/`sections`/`headers`/`footers`，写回后重新打开验证。
4. 禁止对 DOCX 丢弃批注或修订标记（`<w:ins>` / `<w:del>`）；遇修订模式文档应先向用户确认「保留修订」还是「接受修订」。

## 4. 交付校验清单

1. ZIP 完整性与必选条目校验：确认包含 `[Content_Types].xml`、`_rels/.rels`、`word/document.xml`，且所有 XML 可被 `ET.fromstring` 正常解析。
2. 内容回读：对比修改前后段落、表格、页眉/页脚与关键数字（配合 `calculate` 核对）。
3. 诚实标注边界：若未通过 LibreOffice + 视觉模型逐页查看，明确说明「已完成 OOXML 结构与正文核对，版面分页/换行未渲染目视」。
