from __future__ import annotations

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
SCRIPTS = REPO_ROOT / "packages/cua-driver/scripts"

# 【補足】このファイルの役割: ローカルインストーラー（_install-local-rust.sh と install-local.ps1）の
# 「移行時の警告」部分を、スクリプト本文の文字列検査で確認するテスト。
# ローカルビルドは `qwen-cua-driver-local` という別名で入るため、正式版 `qwen-cua-driver` が無いと
# 既存の MCP クライアント設定（'cua-driver'）はローカルビルドを使わない。インストーラーはその旨を警告し、
# 正式版のインストール方法と `mcp-config` の案内を出すべきで、勝手にシンボリックリンクで
# 正式版の名前に見せかけて（aliasing）はいけない、という仕様を守っているかを見る。
# index() の大小比較で「変数定義 → 警告の if 文」のように記述順序も検証している。


def test_unix_local_install_reports_missing_release_cli_without_aliasing_it() -> None:
    installer = (SCRIPTS / "_install-local-rust.sh").read_text()

    warning = installer.index('if [ ! -e "$RELEASE_BIN" ]; then')
    assert installer.index('RELEASE_BIN="$BIN_DIR/qwen-cua-driver"') < warning
    assert installer.index('INSTALLED_BIN="$BIN_DIR/qwen-cua-driver-local"') < warning
    assert (
        "Existing MCP clients configured for 'cua-driver' will not use this local build."
        in installer
    )
    assert "$INSTALLED_BIN mcp-config --client codex" in installer
    assert "raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/install.sh" in installer
    assert 'ln -sf "$INSTALLED_BIN" "$RELEASE_BIN"' not in installer
    assert 'ln -s "$INSTALLED_BIN" "$RELEASE_BIN"' not in installer


def test_windows_local_install_reports_missing_release_cli_without_aliasing_it() -> None:
    installer = (SCRIPTS / "install-local.ps1").read_text(encoding="utf-8-sig")

    warning = installer.index("if (-not (Test-Path -LiteralPath $releaseBinary -PathType Leaf))")
    assert (
        installer.index(
            "$releaseBinary = Join-Path $env:LOCALAPPDATA "
            '"Programs\\Qwen\\qwen-cua-driver\\bin\\qwen-cua-driver.exe"'
        )
        < warning
    )
    assert installer.index("$installedBinary = Join-Path $VisibleBinDir $BinaryName") < warning
    assert (
        "Existing MCP clients configured for 'cua-driver' will not use this local build."
        in installer
    )
    assert "$installedBinary mcp-config --client codex" in installer
    assert "raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/install.ps1" in installer
    assert "New-Item -ItemType SymbolicLink" not in installer[warning:]


# 【補足】移行警告は、共通のインストール後ヒント（{{BINARY}} を置換して表示する部分）の
# 後に出ることを確認する。順序が逆だと警告がヒントの中に埋もれて見落とされやすい【推測】。
def test_migration_warning_runs_after_shared_post_install_hints() -> None:
    unix = (SCRIPTS / "_install-local-rust.sh").read_text()
    windows = (SCRIPTS / "install-local.ps1").read_text(encoding="utf-8-sig")

    assert unix.index('sed "s|{{BINARY}}|$INSTALLED_BIN|g" "$HINTS_TXT"') < unix.index(
        'if [ ! -e "$RELEASE_BIN" ]; then'
    )
    assert windows.index("$hintsRaw -replace") < windows.index(
        "if (-not (Test-Path -LiteralPath $releaseBinary -PathType Leaf))"
    )
