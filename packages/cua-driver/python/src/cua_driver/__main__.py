"""CLI entry point for cua-driver Python wrapper.

This module is invoked when running:
    python -m cua_driver [args...]
or via the installed script:
    cua-driver [args...]
"""

# （上の docstring の訳）cua-driver Python ラッパーの CLI エントリーポイント。
# このモジュールは `python -m cua_driver [args...]` での実行時、またはインストールされたスクリプト
# 経由での実行時に呼ばれる。
# 【補足】中身は wrapper.py の run_cua_driver() で同梱バイナリ qwen-cua-driver をサブプロセス起動し、
# その終了コードで Python プロセスを終了するだけ（引数や標準入出力はそのまま中継）。
# 【注意: 実装との差異】docstring ではインストール済みスクリプト名を `cua-driver` としているが、
# pyproject.toml の [project.scripts] で登録されている名前は `qwen-cua-driver`。
import sys
from .wrapper import run_cua_driver


# 【補足】（下の docstring の訳）cua-driver CLI のメインエントリーポイント。
def main() -> None:
    """Main entry point for the cua-driver CLI."""
    exit_code = run_cua_driver()
    sys.exit(exit_code)


if __name__ == "__main__":
    main()
