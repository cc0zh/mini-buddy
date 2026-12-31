---
name: xlsx
description: 处理 Excel XLSX/CSV 表格：定位、读取工作表与公式、公式优先原则、数据核对与 OOXML 结构校验
---

# Excel (XLSX / CSV) 表格处理方法

`.xlsx` 是 ZIP + XML（OOXML）压缩包，**不能**用纯文本 `file_read` 直接读取；`.csv` / `.tsv` 若为 UTF-8 文本，可直接用 `file_read` / `grep` 读取并获得 `version` 哈希。

## 1. 先选择路径

| 场景 | 首选方法 | 依赖与限制 |
| --- | --- | --- |
| 查找授权目录中的表格 | `glob(pattern="**/*.{xlsx,xlsm,csv,tsv}")` | 内置只读工具，无需外部依赖 |
| 读取/搜索 UTF-8 CSV/TSV | `file_read` + `grep` + `calculate` | 内置能力，可直接用 `file_patch` 局部修改 |
| 读取 `.xlsx` 工作表、单元格、公式 | 若 `shell` 已集成并获批，优先用 Python `openpyxl` 或标准库 `zipfile` + `xml.etree.ElementTree` | 不承诺预装 Python/`openpyxl`/`pandas` |
| 创建或修改 `.xlsx` | 坚持「公式优先」，另存新文件并回读校验 | 无 `openpyxl` 时须如实说明，可输出 UTF-8 CSV 草稿 |
| 公式重算与缓存值更新 | 需 LibreOffice（`soffice --headless --convert-to xlsx`）重算 | 未安装时须明确说明「公式已写入但未经过重算引擎求值」 |

## 2. 依赖检查（仅在 `shell` 已集成且获批后）

```powershell
python -c "import importlib.util; print({m: bool(importlib.util.find_spec(m)) for m in ('openpyxl','pandas')})"
if (Get-Command soffice -ErrorAction SilentlyContinue) { "soffice: OK" } else { "soffice: MISSING" }
```
切勿自动安装依赖；缺失时说明当前可用能力与局限。

## 3. 核心规范：公式优先

1. **汇总、占比、同比/环比、跨表引用一律写入 `=` 动态公式**（如 `=SUM(B2:B10)`），不得只写死算好的静态结果。
2. 仅原始输入/假设值写为常量；若用户明确要求静态快照，才允许仅存数值并说明。
3. 修改已有表格时，保留原表结构、工作表名称、数字格式、公式引用与备注，不要破坏未涉及列。
4. 涉及金额/汇总复核时，使用 `calculate` 工具交叉验证关键数字，避免心算误差。

## 4. 零第三方依赖的 XLSX 结构与内容核查（Python 标准库）

```python
import sys, zipfile, xml.etree.ElementTree as ET
from pathlib import Path

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}

def read_cell_value(cell, shared):
    t = cell.attrib.get("t", "")
    f = cell.find("m:f", NS)
    v = cell.find("m:v", NS)
    if t == "s" and v is not None and v.text is not None:
        idx = int(v.text)
        val = shared[idx] if 0 <= idx < len(shared) else f"<invalid shared index {idx}>"
    elif t == "inlineStr":
        is_node = cell.find("m:is", NS)
        val = "".join(n.text or "" for n in is_node.findall(".//m:t", NS)) if is_node is not None else ""
    elif t == "b" and v is not None:
        val = "TRUE" if v.text == "1" else "FALSE"
    elif v is not None and v.text is not None:
        val = v.text
    else:
        val = ""
    if f is not None and f.text:
        return f"{val} [={f.text}]" if val != "" else f"={f.text}"
    return val

with zipfile.ZipFile(Path(sys.argv[1]), "r") as zf:
    wb = ET.fromstring(zf.read("xl/workbook.xml"))
    sheets = [s.attrib.get("name") for s in wb.findall(".//m:sheets/m:sheet", NS)]
    shared = []
    if "xl/sharedStrings.xml" in zf.namelist():
        ss = ET.fromstring(zf.read("xl/sharedStrings.xml"))
        shared = ["".join(t.text or "" for t in si.findall(".//m:t", NS)) for si in ss.findall("m:si", NS)]
    print("Sheets:", sheets)
    for name in sorted(n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")):
        ws = ET.fromstring(zf.read(name))
        formulas = []
        preview_rows = []
        rows = 0
        for row in ws.findall(".//m:sheetData/m:row", NS):
            rows += 1
            cells = []
            for c in row.findall("m:c", NS):
                ref = c.attrib.get("r", "")
                val = read_cell_value(c, shared)
                cells.append(f"{ref}={val}")
                f = c.find("m:f", NS)
                if f is not None and f.text:
                    formulas.append((ref, f.text))
            if len(preview_rows) < 10:
                preview_rows.append(" | ".join(cells))
        print(f"{name}: rows={rows} formulas={len(formulas)} sample={formulas[:5]}")
        for line in preview_rows:
            print(f"  {line}")
```

## 5. 交付校验清单

1. ZIP 与 XML 完整：包含 `[Content_Types].xml`、`xl/workbook.xml` 及各工作表 XML，均能正常解析。
2. 检查公式数量与引用错误：统计公式数，确认无 `#REF!`、`#DIV/0!`、`#VALUE!`、`#NAME?`、`#N/A`、`#NUM!`。
3. 行列总数与抽样核对：核对总行数未意外丢失，使用 `calculate` 验证至少一列汇总公式的预期值。
4. 诚实标注重算状态：若本机无 LibreOffice，明确提醒用户「公式已正确写入，打开 Excel 后会自动计算显示值；当前环境未做 headless 重算」。
