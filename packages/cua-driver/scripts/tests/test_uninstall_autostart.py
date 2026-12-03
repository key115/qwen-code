from __future__ import annotations

import os
from pathlib import Path
import subprocess

import pytest


# 【補足】このファイルの役割: scripts/uninstall.sh が、自動起動設定（macOS の LaunchAgent plist、
# Linux の systemd ユーザーサービス）を、現行名 `qwen-cua-driver` と旧名 `qwen-cua-driver-rs` の
# 両方について停止・削除することを検証する pytest。launchctl / systemctl / tccutil / sudo は
# 呼び出し内容を calls.log に記録するだけの偽コマンドに差し替え、どのコマンドが呼ばれたかで判定する。

REPO_ROOT = Path(__file__).resolve().parents[4]
UNINSTALL = REPO_ROOT / "packages/cua-driver/scripts/uninstall.sh"


def _write_executable(path: Path, body: str) -> None:
    path.write_text(f"#!/bin/sh\n{body}", encoding="utf-8")
    path.chmod(0o755)


# 【補足】サンドボックス環境を作り (HOME, 呼び出し記録ファイル, 環境変数) を返す。
# uname は指定の OS 名（Darwin / Linux）を返す偽物にし、OS ごとの分岐を Linux 上でも試せるようにする。
def _sandbox(tmp_path: Path, os_name: str) -> tuple[Path, Path, dict[str, str]]:
    home = tmp_path / "home"
    fake_bin = tmp_path / "bin"
    calls = tmp_path / "calls.log"
    home.mkdir()
    fake_bin.mkdir()

    _write_executable(fake_bin / "uname", f"printf '%s\\n' '{os_name}'\n")
    for command in ("launchctl", "systemctl", "tccutil", "sudo"):
        _write_executable(
            fake_bin / command,
            f"printf '%s:%s\\n' '{command}' \"$*\" >> '{calls}'\n",
        )

    # The uninstaller contains intentional recursive removal for real install
    # directories. Tests must never be able to reach those paths on a
    # developer machine, so the shim removes regular files/symlinks only when
    # they are below the sandbox HOME and records every outside request as a
    # no-op.
    #
    # 日本語
    # アンインストーラーは、実際のインストール先ディレクトリを意図的に再帰削除する処理を含む。
    # テストが開発者のマシン上のそれらのパスに絶対に到達できないよう、この偽 rm（shim）は
    # サンドボックスの HOME 配下にある通常ファイル／シンボリックリンクだけを削除し、
    # それ以外への要求はすべて何もせず（no-op）記録だけする。
    # 【補足】HOME 配下でもディレクトリ（リンクでないもの）の削除要求が来たら exit 97 で止め、記録する。
    _write_executable(
        fake_bin / "rm",
        f"""for argument in "$@"; do
    case "$argument" in
        -*) ;;
        '{home}'/*)
            if [ -d "$argument" ] && [ ! -L "$argument" ]; then
                printf 'rm-refused-directory:%s\\n' "$argument" >> '{calls}'
                exit 97
            fi
            /bin/rm -f -- "$argument"
            ;;
        *) printf 'rm-outside-noop:%s\\n' "$argument" >> '{calls}' ;;
    esac
done
""",
    )

    env = os.environ.copy()
    env.update(
        {
            "HOME": str(home),
            "PATH": f"{fake_bin}:/usr/bin:/bin",
        }
    )
    env.pop("CUA_DRIVER_HOME", None)
    env.pop("CUA_DRIVER_RS_HOME", None)
    return home, calls, env


# 【補足】uninstall.sh を実行し、終了コード 0 であることを確認して結果を返す。
def _run_uninstall(env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        ["/bin/bash", str(UNINSTALL)],
        cwd=REPO_ROOT,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    return result


# 【補足】OS ごとに、現行名と旧名の自動起動ファイルを置いてからアンインストールし、
# ファイルが消えたことと、期待どおりのサービス停止コマンド（launchctl unload / systemctl stop・disable・
# daemon-reload）が呼ばれたことを確認する。旧名も扱うのは、旧バージョンからの移行ユーザーに
# 自動起動設定が残り、削除済みのバイナリを起動しようとし続けるのを防ぐため。
@pytest.mark.parametrize(
    ("os_name", "relative_paths", "expected_calls"),
    [
        (
            "Darwin",
            [
                "Library/LaunchAgents/com.qwencode.qwen-cua-driver.plist",
                "Library/LaunchAgents/com.qwencode.qwen-cua-driver-rs.plist",
            ],
            [
                "launchctl:unload {home}/Library/LaunchAgents/com.qwencode.qwen-cua-driver.plist",
                "launchctl:unload {home}/Library/LaunchAgents/com.qwencode.qwen-cua-driver-rs.plist",
            ],
        ),
        (
            "Linux",
            [
                ".config/systemd/user/qwen-cua-driver.service",
                ".config/systemd/user/qwen-cua-driver-rs.service",
            ],
            [
                "systemctl:--user stop qwen-cua-driver.service",
                "systemctl:--user disable qwen-cua-driver.service",
                "systemctl:--user stop qwen-cua-driver-rs.service",
                "systemctl:--user disable qwen-cua-driver-rs.service",
                "systemctl:--user daemon-reload",
            ],
        ),
    ],
)
def test_uninstall_removes_current_and_legacy_autostart(
    tmp_path: Path,
    os_name: str,
    relative_paths: list[str],
    expected_calls: list[str],
) -> None:
    home, calls, env = _sandbox(tmp_path, os_name)
    targets = [home / relative_path for relative_path in relative_paths]
    for target in targets:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("fixture\n", encoding="utf-8")

    _run_uninstall(env)

    assert all(not target.exists() for target in targets)
    call_lines = calls.read_text(encoding="utf-8").splitlines()
    for expected_call in expected_calls:
        assert expected_call.format(home=home) in call_lines


# 【補足】現行名の自動起動ファイルが「Rust 版がインストールされている印（マーカー）」として扱われることを確認する。
# マーカーがあるとアンインストーラーは Rust 版の後始末（スキルへのシンボリックリンク
# ~/.agents/skills/cua-driver の削除など）も行うはず、という仕様の検証。
@pytest.mark.parametrize(
    ("os_name", "current_autostart_path"),
    [
        ("Darwin", "Library/LaunchAgents/com.qwencode.qwen-cua-driver.plist"),
        ("Linux", ".config/systemd/user/qwen-cua-driver.service"),
    ],
)
def test_current_autostart_file_is_a_rust_install_marker(
    tmp_path: Path,
    os_name: str,
    current_autostart_path: str,
) -> None:
    home, _calls, env = _sandbox(tmp_path, os_name)
    autostart_file = home / current_autostart_path
    autostart_file.parent.mkdir(parents=True, exist_ok=True)
    autostart_file.write_text("fixture\n", encoding="utf-8")

    skill_link = home / ".agents/skills/cua-driver"
    skill_link.parent.mkdir(parents=True)
    skill_link.symlink_to(home / ".cua-driver/skills/cua-driver")

    _run_uninstall(env)

    assert not autostart_file.exists()
    assert not skill_link.is_symlink()
