"""画面見本（mockup/index.html）を作る

本物の画面（public/ のデザインとプログラム）をそのまま組み込んで、サーバーなしで動く見本にします。
本物の画面を直したあとは、これを実行し直すと見本も新しくなります。

  py -3 mockup/make_mock.py

  template.html  見本のページのもと（操作バー・場面の切り替え・サーバーの代わり）
  mock-sync.js   見本の中の運営画面・表示画面で、サーバーとのやりとりの代わりをする
  index.html     できあがった見本（1つのファイルで動く。ダブルクリックで開ける）
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PUBLIC = HERE.parent / "public"
PLACEHOLDER = "/*@@CODE@@*/"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def as_script(name: str, source: str) -> str:
    """ES モジュールを、<script> の中にそのまま書ける形にする

    import {a, b} from './x.js';   →  const {a, b} = __mods.x;
    export function f / export const c  →  ただの宣言にして、最後に __mods.<name> にまとめる
    """
    exported = re.findall(r"^export (?:async )?(?:const|let|function) (\w+)", source, flags=re.M)
    body = re.sub(r"^export ((?:async )?(?:const|let|function) )", r"\1", source, flags=re.M)
    body = re.sub(
        r"import\s*\{(.*?)\}\s*from\s*'\./(\w+)\.js';",
        lambda m: f"const {{{m.group(1)}}} = __mods.{m.group(2)};",
        body,
        flags=re.S,
    )
    if re.search(r"^(import|export)\b", body, flags=re.M):
        sys.exit(f"{name}.js: 見本に入れられない import / export の書き方があります")
    return f"__mods.{name} = (() => {{\n'use strict';\n{body}\nreturn {{{', '.join(exported)}}};\n}})();\n"


def check_script(label: str, code: str) -> None:
    # <script> の中に書くので、</script があると途中で終わってしまう
    if "</script" in code.lower():
        sys.exit(f"{label}: プログラムの中に </script があるので、見本に入れられません")


def page(html_name: str, css_name: str, js_name: str) -> str:
    """見本の中に入れる1枚の画面（デザインとプログラムを中に入れた HTML）"""
    html = read(PUBLIC / html_name)
    title = re.search(r"<title>(.*?)</title>", html).group(1)
    links = "\n".join(re.findall(r'<link rel="preconnect"[^>]*>|<link href="https://fonts\.googleapis\.com[^>]*>', html))
    body = re.search(r"<body>(.*)</body>", html, flags=re.S).group(1)
    body = re.sub(r"\s*<script[^>]*></script>", "", body)
    code = "\n".join([
        "const __mods = {};",
        read(HERE / "mock-sync.js"),
        as_script("tournament", read(PUBLIC / "js" / "tournament.js")),
        as_script(js_name, read(PUBLIC / "js" / f"{js_name}.js")),
    ])
    check_script(f"{js_name}.js", code)
    return f"""<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title>
{links}
<style>
{read(PUBLIC / "css" / css_name)}
</style>
</head>
<body>{body}
<script>
{code}
</script>
</body>
</html>
"""


def main() -> None:
    pages = {
        "display": page("display.html", "display.css", "display"),
        "operator": page("operator.html", "operator.css", "operator"),
    }
    # 画面ごとの HTML は文字列として入れる。< を < にして、</script> などで途中で終わらないようにする
    data = json.dumps(pages, ensure_ascii=False).replace("<", "\\u003c")
    code = "\n".join([
        "const __mods = {};",
        as_script("tournament", read(PUBLIC / "js" / "tournament.js")),
        f"const PAGES = {data};",
    ])
    check_script("tournament.js", code)
    template = read(HERE / "template.html")
    if PLACEHOLDER not in template:
        sys.exit(f"template.html に {PLACEHOLDER} がありません")
    out = HERE / "index.html"
    out.write_text(template.replace(PLACEHOLDER, code), encoding="utf-8", newline="\n")
    print(f"{out.name} を作りました（{out.stat().st_size // 1024} KB）")


if __name__ == "__main__":
    main()
