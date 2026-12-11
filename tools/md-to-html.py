"""把 docs/OVERVIEW.md 转成排版好的单文件 HTML（可打印 / 可转 PDF）。

只处理本文档用到的 Markdown 子集：
  标题 #~####、段落、无序/有序列表、管道表格、代码块、引用、分隔线、
  行内 **粗体** / `代码` / [链接](url)
"""
import html
import re
import sys
from pathlib import Path

SRC = Path(r"D:\AutoED\docs\OVERVIEW.md")
OUT = Path(r"D:\AutoED\docs\OVERVIEW.html")

CSS = """
:root {
  --bg:#ffffff; --fg:#1b2330; --muted:#5b6b82; --line:#e3e8ef;
  --accent:#3b5bdb; --code-bg:#f6f8fb; --th-bg:#f2f5fa;
}
* { box-sizing: border-box; }
body {
  margin:0; background:var(--bg); color:var(--fg);
  font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
  font-size:15px; line-height:1.75;
}
.page { max-width: 900px; margin: 0 auto; padding: 56px 40px 80px; }
h1 { font-size:32px; line-height:1.3; margin:0 0 6px; letter-spacing:-.5px; }
h1 + blockquote { margin-top:18px; }
h2 {
  font-size:23px; margin:52px 0 14px; padding-bottom:8px;
  border-bottom:1px solid var(--line); letter-spacing:-.2px;
}
h3 { font-size:17px; margin:32px 0 10px; }
h4 { font-size:15px; margin:24px 0 8px; color:var(--muted); }
p { margin:12px 0; }
a { color:var(--accent); text-decoration:none; }
a:hover { text-decoration:underline; }
blockquote {
  margin:18px 0; padding:12px 18px; color:var(--muted);
  background:#f8fafc; border-left:3px solid var(--accent); border-radius:0 6px 6px 0;
}
blockquote p { margin:4px 0; }
hr { border:none; border-top:1px solid var(--line); margin:40px 0; }
ul, ol { padding-left:22px; margin:12px 0; }
li { margin:5px 0; }
code {
  font-family:Consolas,"Cascadia Mono",monospace; font-size:.88em;
  background:var(--code-bg); padding:2px 6px; border-radius:4px;
  border:1px solid var(--line);
}
pre {
  background:var(--code-bg); border:1px solid var(--line); border-radius:8px;
  padding:14px 16px; overflow-x:auto; margin:16px 0;
}
pre code { background:none; border:none; padding:0; font-size:12.5px; line-height:1.65; }
table {
  border-collapse:collapse; width:100%; margin:18px 0; font-size:13.5px;
}
th, td { border:1px solid var(--line); padding:9px 12px; text-align:left; vertical-align:top; }
th { background:var(--th-bg); font-weight:600; }
tr:nth-child(even) td { background:#fbfcfe; }
.cover {
  border-bottom:1px solid var(--line); padding-bottom:26px; margin-bottom:34px;
}
.cover .meta { color:var(--muted); font-size:13px; margin-top:14px; }
.tag {
  display:inline-block; font-size:12px; padding:2px 10px; border-radius:999px;
  background:#eef2ff; color:var(--accent); border:1px solid #d5ddfb; margin-right:6px;
}
@media print {
  body { font-size:11.5pt; }
  .page { padding:0; max-width:none; }
  h2 { page-break-after:avoid; }
  pre, table, blockquote { page-break-inside:avoid; }
  a { color:var(--fg); }
}
"""


def inline(text: str) -> str:
    """行内标记：先转义，再处理代码/粗体/链接，避免嵌套冲突"""
    out = []
    # 用占位符保护行内代码
    holders = {}

    def hold(m):
        key = f"\x00{len(holders)}\x00"
        holders[key] = f"<code>{html.escape(m.group(1))}</code>"
        return key

    text = re.sub(r"`([^`]+)`", hold, text)
    text = html.escape(text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', text)
    for k, v in holders.items():
        text = text.replace(k, v)
    return text



def anchor(text: str) -> str:
    """生成与目录链接一致的锚点：1. 为什么需要它 -> 1-为什么需要它"""
    s = text.strip().lower()
    s = s.replace(". ", "-").replace(" ", "-")
    s = re.sub(r"[^\w\u4e00-\u9fff\-]", "", s)
    return s

def convert(md: str) -> str:
    lines = md.replace("\r\n", "\n").split("\n")
    out = []
    i = 0
    n = len(lines)
    in_list = None  # 'ul' | 'ol'

    def close_list():
        nonlocal in_list
        if in_list:
            out.append(f"</{in_list}>")
            in_list = None

    while i < n:
        line = lines[i]

        # 代码块
        if line.startswith("```"):
            close_list()
            i += 1
            buf = []
            while i < n and not lines[i].startswith("```"):
                buf.append(lines[i])
                i += 1
            i += 1
            out.append("<pre><code>" + html.escape("\n".join(buf)) + "</code></pre>")
            continue

        # 表格
        if line.startswith("|") and i + 1 < n and re.match(r"^\|[\s:|-]+\|$", lines[i + 1].strip()):
            close_list()
            header = [c.strip() for c in line.strip().strip("|").split("|")]
            i += 2
            rows = []
            while i < n and lines[i].startswith("|"):
                rows.append([c.strip() for c in lines[i].strip().strip("|").split("|")])
                i += 1
            out.append("<table><thead><tr>")
            for h in header:
                out.append(f"<th>{inline(h)}</th>")
            out.append("</tr></thead><tbody>")
            for r in rows:
                out.append("<tr>")
                for c in r:
                    out.append(f"<td>{inline(c)}</td>")
                out.append("</tr>")
            out.append("</tbody></table>")
            continue

        # 分隔线
        if line.strip() in ("---", "***"):
            close_list()
            out.append("<hr />")
            i += 1
            continue

        # 标题
        m = re.match(r"^(#{1,4})\s+(.*)$", line)
        if m:
            close_list()
            level = len(m.group(1))
            text = m.group(2)
            if level == 1:
                out.append('<div class="cover">')
                out.append(f"<h1>{inline(text)}</h1>")
            else:
                out.append(f'<h{level} id="{anchor(text)}">{inline(text)}</h{level}>')
            i += 1
            continue

        # 引用
        if line.startswith(">"):
            close_list()
            buf = []
            while i < n and lines[i].startswith(">"):
                buf.append(lines[i].lstrip("> ").rstrip())
                i += 1
            out.append("<blockquote>")
            for b in buf:
                out.append(f"<p>{inline(b)}</p>" if b else "")
            out.append("</blockquote>")
            continue

        # 列表
        m = re.match(r"^(\s*)[-*]\s+(.*)$", line)
        m2 = re.match(r"^(\s*)\d+\.\s+(.*)$", line)
        if m or m2:
            want = "ul" if m else "ol"
            if in_list != want:
                close_list()
                out.append(f"<{want}>")
                in_list = want
            out.append(f"<li>{inline((m or m2).group(2))}</li>")
            i += 1
            continue

        # 空行
        if not line.strip():
            close_list()
            i += 1
            continue

        # 普通段落
        close_list()
        out.append(f"<p>{inline(line.strip())}</p>")
        i += 1

    close_list()

    # 收尾：封面 div 在遇到第一个 h2 前闭合
    body = "\n".join(out)
    body = body.replace("</h1>", "</h1>", 1)
    # 在第一处 <h2> 之前补 meta 并闭合 cover
    idx = body.find("<h2")
    if idx > 0:
        meta = (
            '<div class="meta">'
            '<span class="tag">Windows 10/11 x64</span>'
            '<span class="tag">MIT</span>'
            '<span class="tag">中文 / English / 日本語 / 한국어 / Русский / Français</span>'
            "</div></div>"
        )
        body = body[:idx] + meta + "\n" + body[idx:]
    return body


def main():
    md = SRC.read_text(encoding="utf-8")
    body = convert(md)
    doc = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>模型环境控制器 · 技术总览</title>
<style>{CSS}</style>
</head>
<body>
<div class="page">
{body}
</div>
</body>
</html>
"""
    OUT.write_text(doc, encoding="utf-8")
    print("已生成", OUT, len(doc), "字节")


if __name__ == "__main__":
    main()
