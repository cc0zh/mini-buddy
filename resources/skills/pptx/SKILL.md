---
name: pptx
description: 处理 PowerPoint PPTX 演示文稿：定位、逐页抽取正文与演讲者备注、安全修订流程及 OOXML 校验
---

# PowerPoint (PPTX) 演示文稿处理方法

`.pptx` 是 ZIP + XML（OOXML）压缩包，**不能**用纯文本 `file_read` 直接读取。请按 mini-buddy 现有能力与待集成的受控本机命令工具（拟名 `shell`，默认关闭且逐项人工审批）分流执行。

## 1. 先选择路径

| 场景 | 首选方法 | 依赖与限制 |
| --- | --- | --- |
| 查找授权目录中的演示文稿 | `glob(pattern="**/*.pptx")` 或 `file_list` | 内置只读工具，无需外部依赖 |
| 起草演示大纲/逐页文案 | 用 `file_write` 输出 `.md` 结构化大纲，待审批 | 内置能力，便于用户先审内容再排版 |
| 抽取现有 `.pptx` 每页文本、备注、表格 | 若 `shell` 已集成并获批，用 Python 标准库 `zipfile` + `xml.etree.ElementTree` 或 `python-pptx` | 不承诺预装 Python 或 `python-pptx` |
| 创建或修改 `.pptx` | 在 `shell` 获批且确认本机有 `python-pptx` 或 `pptxgenjs` 后执行 | 改写已有模板须另存新文件并保留母版/主题 |
| 幻灯片视觉审阅 | 需 `soffice` 转 PDF + `pdftoppm` 转 PNG，再由支持视觉的模型用 `file_read` 逐页检查 | 未安装时必须明确说明「未进行视觉渲染核对，仅完成文本与结构校验」 |

## 2. 依赖检查（仅在 `shell` 已集成且获批后）

```powershell
python -c "import importlib.util; print({'python_pptx': bool(importlib.util.find_spec('pptx'))})"
foreach ($cmd in @("soffice", "pdftoppm")) {
  if (Get-Command $cmd -ErrorAction SilentlyContinue) { "${cmd}: OK" } else { "${cmd}: MISSING" }
}
```
不得自动安装软件或跳过审批；依赖缺失时如实说明限制并提供 Markdown 大纲/分页文案替代方案。

## 3. 零第三方依赖的 PPTX 逐页抽取（Python 标准库）

`.pptx` 核心部件位于压缩包内的 `ppt/slides/slideN.xml`（页面正文）与 `ppt/notesSlides/notesSlideN.xml`（演讲者备注）。注意应按页号数值排序（`slide2.xml` 在 `slide10.xml` 之前）。

```python
import re, sys, zipfile, xml.etree.ElementTree as ET
from pathlib import Path

NS = {"a": "http://schemas.openxmlformats.org/drawingml/2006/main"}
def slide_num(name):
    m = re.search(r"(\d+)\.xml$", name)
    return int(m.group(1)) if m else 0

with zipfile.ZipFile(Path(sys.argv[1]), "r") as zf:
    slides = sorted((n for n in zf.namelist() if re.match(r"^ppt/slides/slide\d+\.xml$", n)), key=slide_num)
    print(f"Total slides: {len(slides)}")
    for s in slides:
        root = ET.fromstring(zf.read(s))
        texts = [t.text.strip() for t in root.findall(".//a:t", NS) if t.text and t.text.strip()]
        print(f"--- {s} ---")
        print("\n".join(texts))
    notes = sorted((n for n in zf.namelist() if re.match(r"^ppt/notesSlides/notesSlide\d+\.xml$", n)), key=slide_num)
    for n in notes:
        root = ET.fromstring(zf.read(n))
        texts = [t.text.strip() for t in root.findall(".//a:t", NS) if t.text and t.text.strip()]
        if texts:
            print(f"--- {n} ---")
            print("\n".join(texts))
```

## 4. 修改与交付校验清单

1. **备份与不破坏母版**：改写现有演示文稿时另存新文件，保留原有 `slideMasters`、`slideLayouts` 与 `theme`。
2. **结构校验**：确认 `[Content_Types].xml`、`ppt/presentation.xml` 及每页 `slideN.xml` 完整且 XML 可解析。
3. **内容校验**：逐页回读确认标题、要点、表格数据、页数与用户要求一致；每页控制信息密度，避免正文溢出。
4. **诚实标注限制**：若未通过 LibreOffice + 图像工具逐页渲染查看，明确告知「已完成文本与结构校验，未核对排版遮挡/字体回退/对齐效果」。
