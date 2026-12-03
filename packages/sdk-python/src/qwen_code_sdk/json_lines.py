"""JSON lines utilities."""

# 【補足】このファイルの役割:
# JSON Lines(1 行に 1 つの JSON オブジェクト、
# 改行区切り)形式の読み書きを行う小さなヘルパー。
# SDK と qwen CLI は stdin/stdout をこの形式でやり取りする(stream-json プロトコル)。
# serialize_json_line は query.py の書き込み処理、
# parse_json_line は transport.py の読み取りループから呼ばれる。

from __future__ import annotations

import json
from typing import Any


# 【補足】Python オブジェクトを 1 行の JSON 文字列に変換し、末尾に改行を付ける。
# - ensure_ascii=False: 日本語などを \uXXXX にエスケープせずそのまま出す。
# - separators=(",", ":"): 余分な空白を省いてコンパクトにする。
# 改行が区切り文字なので、文字列中の改行を \n
# にエスケープする json.dumps の性質に依存している。
def serialize_json_line(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"


# 【補足】CLI の stdout から読んだ 1 行を Python オブジェクト(通常は dict)に戻す。
# 不正な JSON なら json.JSONDecodeError が送出
# されるので、呼び出し側(transport.py)で扱う。
def parse_json_line(line: str) -> Any:
    return json.loads(line)
