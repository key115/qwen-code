from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess


# 【補足】このファイルの役割: scripts/uninstall-local.sh / uninstall-local.ps1（ローカルビルド版の
# アンインストーラー）のテスト。ローカル版（qwen-cua-driver-local、~/.qwen-cua-driver-local）と
# リリース版（qwen-cua-driver、~/.cua-driver）は同じマシンに共存できるため、
# 「ローカル版の所有物だけを消し、リリース版のものには一切触れない」ことが最重要の仕様になる。

REPO_ROOT = Path(__file__).resolve().parents[4]
UNINSTALL_LOCAL = REPO_ROOT / "packages/cua-driver/scripts/uninstall-local.sh"
SCRIPTS = REPO_ROOT / "packages/cua-driver/scripts"


def _executable(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!/bin/sh\n{body}", encoding="utf-8")
    path.chmod(0o755)


# 【補足】ローカル版とリリース版の両方を模したファイル群（CLI リンク・スキルリンク・systemd ユニット・
# キャッシュ・テレメトリのロックファイル・~/.claude.json の MCP 設定）を用意してアンインストールし、
# ローカル版の分だけが消え、リリース版の分と MCP 設定 "release" は残ることを確認する。
# --force は確認プロンプトを省略、--keep-tcc は macOS のプライバシー権限（TCC）のリセットを省略する指定。
def test_unix_local_uninstall_removes_owned_links_and_preserves_release(tmp_path: Path) -> None:
    home = tmp_path / "home"
    fake_bin = tmp_path / "fake-bin"
    local_home = home / ".qwen-cua-driver-local"
    release_home = home / ".cua-driver"
    local_bin = home / ".local/bin"
    local_cache = home / ".cache/qwen-cua-driver-local"
    release_cache = home / ".cache/qwen-cua-driver"
    for path in (fake_bin, local_home, release_home, local_bin, local_cache, release_cache):
        path.mkdir(parents=True, exist_ok=True)

    local_marker = local_home / "packages/current/qwen-cua-driver-local"
    local_marker.parent.mkdir(parents=True)
    local_marker.write_text("local\n", encoding="utf-8")
    for runtime_file in (
        ".telemetry_identity.lock",
        ".telemetry_lifecycle.lock",
        ".telemetry_retry_after",
    ):
        (local_home / runtime_file).write_text("local runtime state\n", encoding="utf-8")

    _executable(fake_bin / "uname", "printf 'Linux\\n'")
    _executable(fake_bin / "pkill", "exit 0")
    _executable(fake_bin / "systemctl", "exit 0")

    local_cli = local_bin / "qwen-cua-driver-local"
    local_cli.symlink_to(local_home / "packages/current/qwen-cua-driver-local")
    release_cli = local_bin / "qwen-cua-driver"
    release_cli.symlink_to(release_home / "packages/current/qwen-cua-driver")

    local_skill = home / ".agents/skills/cua-driver"
    local_skill.parent.mkdir(parents=True)
    local_skill.symlink_to(local_home / "skills/cua-driver")

    local_unit = home / ".config/systemd/user/qwen-cua-driver-local.service"
    release_unit = home / ".config/systemd/user/qwen-cua-driver.service"
    local_unit.parent.mkdir(parents=True)
    local_unit.write_text("local\n", encoding="utf-8")
    release_unit.write_text("release\n", encoding="utf-8")

    claude_json = home / ".claude.json"
    claude_json.write_text(
        json.dumps(
            {
                "mcpServers": {
                    "local": {"command": str(local_cli), "args": ["mcp"]},
                    "release": {"command": str(release_cli), "args": ["mcp"]},
                }
            }
        ),
        encoding="utf-8",
    )

    env = os.environ.copy()
    env.update(
        {
            "HOME": str(home),
            "PATH": f"{fake_bin}:/usr/bin:/bin",
            "CUA_DRIVER_LOCAL_HOME": str(local_home),
            "CUA_DRIVER_LOCAL_INSTALL_DIR": str(local_bin),
        }
    )
    result = subprocess.run(
        ["/bin/bash", str(UNINSTALL_LOCAL), "--force", "--keep-tcc"],
        cwd=REPO_ROOT,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr

    assert not local_cli.exists() and not local_cli.is_symlink()
    assert not local_skill.exists() and not local_skill.is_symlink()
    assert not local_home.exists()
    assert not local_cache.exists()
    assert not local_unit.exists()

    assert release_cli.is_symlink()
    assert release_home.exists()
    assert release_cache.exists()
    assert release_unit.exists()
    remaining = json.loads(claude_json.read_text(encoding="utf-8"))["mcpServers"]
    assert set(remaining) == {"release"}


# 【補足】スキルのリンク ~/.agents/skills/cua-driver は両版で同じパスを使う。リンク先がリリース版の
# ディレクトリなら、ローカル版のアンインストールでは消さないことを確認する。
def test_unix_local_uninstall_keeps_shared_skill_link_owned_by_release(tmp_path: Path) -> None:
    home = tmp_path / "home"
    fake_bin = tmp_path / "fake-bin"
    release_skill_target = home / ".cua-driver/skills/cua-driver"
    release_skill_target.mkdir(parents=True)
    skill_link = home / ".agents/skills/cua-driver"
    skill_link.parent.mkdir(parents=True)
    skill_link.symlink_to(release_skill_target)
    _executable(fake_bin / "uname", "printf 'Linux\\n'")
    _executable(fake_bin / "pkill", "exit 0")

    env = os.environ.copy()
    env.update({"HOME": str(home), "PATH": f"{fake_bin}:/usr/bin:/bin"})
    result = subprocess.run(
        ["/bin/bash", str(UNINSTALL_LOCAL), "--force", "--keep-tcc"],
        cwd=REPO_ROOT,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert skill_link.is_symlink()
    assert skill_link.resolve() == release_skill_target


# 【補足】Unix 版と Windows 版のスクリプト本文に、ローカル版固有の名前（.app、サービス名、ディレクトリ名）、
# リンク先がローカル版かを確かめる関数、ホームディレクトリの目印（マーカー）、--validate-only オプション、
# テレメトリのロックファイル名がそろっていることを文字列検査で確認する。ホームディレクトリを無条件に
# 再帰削除するコードが無いことも見ている（目印で確認してから消す設計のため）。
def test_local_uninstall_contract_is_explicit_on_both_platforms() -> None:
    unix = (SCRIPTS / "uninstall-local.sh").read_text()
    windows = (SCRIPTS / "uninstall-local.ps1").read_text(encoding="utf-8-sig")

    for token in (
        "/Applications/QwenCuaDriverLocal.app",
        "com.qwencode.cua-driver.local",
        ".qwen-cua-driver-local",
        "qwen-cua-driver-local.service",
        "com.qwencode.qwen-cua-driver-local.plist",
    ):
        assert token in unix
    for token in (
        "qwen-cua-driver-local-serve",
        "qwen-cua-driver-uia-local",
        ".qwen-cua-driver-local",
        "Programs\\Qwen\\qwen-cua-driver-local\\bin",
    ):
        assert token in windows
    assert "Test-LocalLinkTarget" in windows
    assert "is_local_target" in unix
    assert "LOCAL_HOME_MARKER" in unix
    assert "$LocalHomeMarker" in windows
    assert "Remove-Item -LiteralPath $HomeDir -Force -Recurse" not in windows
    assert 'rm -rf "$HOME_DIR"' not in unix
    assert "--validate-only" in unix
    assert "$ValidateOnly" in windows
    for token in (
        ".telemetry_identity.lock",
        ".telemetry_lifecycle.lock",
        ".telemetry_retry_after",
    ):
        assert token in unix
        assert token in windows


# 【補足】CUA_DRIVER_LOCAL_HOME でリリース版のホーム（~/.cua-driver）を指定された場合、
# 誤ってリリース版を消さないよう、--validate-only の段階で終了コード 2 で拒否することを確認する。
def test_unix_local_uninstall_rejects_release_home_override(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    env = os.environ.copy()
    env.update(
        {
            "HOME": str(home),
            "CUA_DRIVER_LOCAL_HOME": str(home / ".cua-driver"),
        }
    )
    result = subprocess.run(
        ["/bin/bash", str(UNINSTALL_LOCAL), "--validate-only"],
        cwd=REPO_ROOT,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 2
    assert "release-owned local home" in result.stderr


# 【補足】逆方向の確認: リリース版のアンインストーラー（uninstall.sh / uninstall.ps1）が
# ローカル版の名前を一切参照しない（＝ローカル版を消さない）こと。
def test_release_uninstallers_do_not_target_local_identity() -> None:
    for name in ("uninstall.sh", "uninstall.ps1"):
        script = (SCRIPTS / name).read_text(encoding="utf-8-sig")
        assert "QwenCuaDriverLocal" not in script
        assert ".qwen-cua-driver-local" not in script
        assert '"qwen-cua-driver-local-serve"' not in script
