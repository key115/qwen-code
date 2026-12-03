from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

# 【補足】このファイルの役割: cua-driver の「ローカルビルドをインストールする」シェルスクリプト群の pytest テスト。
# 対象は scripts/install-local.sh（入口のディスパッチャー）→ scripts/_install-local-rust.sh（Linux/macOS の実処理）、
# および Windows 用の install-local.ps1。cargo・uname・systemctl・pkill を偽物のシェルスクリプト（fake-bin）に
# 差し替えて PATH の先頭に置くことで、実際の Rust ビルドやサービス操作をせずにスクリプトの分岐だけを検証する。
# HOME やインストール先も tmp_path（pytest が用意する一時ディレクトリ）に向けるので、開発者の環境を汚さない。

# 【補足】テスト対象スクリプトとスキルパック（AI エージェント向け説明書 SKILL.md など）のパス。
# parents[1] は tests/ の 1 つ上 = scripts/ ディレクトリ。
INSTALL_LOCAL = Path(__file__).resolve().parents[1] / "_install-local-rust.sh"
LOCAL_SIGNING = INSTALL_LOCAL.with_name("_local-signing.sh")
DISPATCHER = INSTALL_LOCAL.with_name("install-local.sh")
WINDOWS_INSTALL_LOCAL = INSTALL_LOCAL.with_name("install-local.ps1")
SKILL_PACK = INSTALL_LOCAL.parents[1] / "rust/Skills/cua-driver"


# 【補足】インストーラーが正式名のスキルパック（rust/Skills/cua-driver）をコピーし、旧名
# `cua-driver-rs` を参照していないことを、スクリプト本文の文字列検査で確かめる。
# あわせてスキルパックに各 OS 向けの説明ファイルがそろっていることも確認する。
def test_local_installers_stage_the_canonical_skill_pack() -> None:
    windows = WINDOWS_INSTALL_LOCAL.read_text(encoding="utf-8")

    assert 'Join-Path $RepoRoot "Skills\\cua-driver"' in windows
    assert 'Join-Path $VersionedDir "Skills\\cua-driver"' in windows
    assert "Skills\\cua-driver-rs" not in windows
    assert "Skills/cua-driver-rs" not in INSTALL_LOCAL.read_text(encoding="utf-8")
    assert {path.name for path in SKILL_PACK.iterdir()} >= {
        "SKILL.md",
        "BROWSER.md",
        "MACOS.md",
        "WINDOWS.md",
        "LINUX.md",
    }


# 【補足】`#!/bin/sh` 付きの実行可能スクリプトを作るヘルパー。偽コマンド（cargo など）の作成に使う。
def _write_executable(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!/bin/sh\n{body}", encoding="utf-8")
    path.chmod(0o755)


# 【補足】CARGO_TARGET_DIR（Cargo のビルド成果物の出力先）を独自の場所にしたとき、
# インストーラーが既定の rust/target/release にある古いバイナリ（stale）ではなく、
# 指定先で新しくビルドされたバイナリを取り込むことを検証する。絶対パスと相対パス
# （rust/ からの相対）の 2 通りを parametrize で試す。偽 cargo は期待した CARGO_TARGET_DIR で
# 呼ばれなければ失敗するので、スクリプトが相対パスを正しく解決しているかも同時に確認できる。
@pytest.mark.parametrize("relative_target", [False, True], ids=["absolute", "relative"])
def test_installer_stages_binary_from_custom_cargo_target(
    tmp_path: Path, relative_target: bool
) -> None:
    fixture_root = tmp_path / "cua-driver"
    scripts_dir = fixture_root / "scripts"
    rust_dir = fixture_root / "rust"
    scripts_dir.mkdir(parents=True)
    rust_dir.mkdir()
    shutil.copy2(INSTALL_LOCAL, scripts_dir / INSTALL_LOCAL.name)
    shutil.copy2(LOCAL_SIGNING, scripts_dir / LOCAL_SIGNING.name)

    stale_binary = rust_dir / "target/release/qwen-cua-driver"
    _write_executable(stale_binary, "printf 'stale workspace target\\n'")

    custom_target = (
        rust_dir / "relative custom target" if relative_target else tmp_path / "custom target"
    )
    cargo_target_dir = (
        str(custom_target.relative_to(rust_dir)) if relative_target else str(custom_target)
    )
    fake_bin = tmp_path / "fake-bin"
    _write_executable(
        fake_bin / "cargo",
        """set -eu
test "${1:-}" = build
test "$CARGO_TARGET_DIR" = "$EXPECTED_CARGO_TARGET_DIR"
mkdir -p "$CARGO_TARGET_DIR/release"
printf 'fresh custom target\n' > "$CARGO_TARGET_DIR/release/qwen-cua-driver"
printf 'fresh cursor theme compiler\n' > "$CARGO_TARGET_DIR/release/cua-cursor-theme"
chmod +x "$CARGO_TARGET_DIR/release/qwen-cua-driver"
chmod +x "$CARGO_TARGET_DIR/release/cua-cursor-theme"
""",
    )
    _write_executable(
        fake_bin / "uname",
        """case "${1:-}" in
    -s) printf 'Linux\n' ;;
    -m) printf 'x86_64\n' ;;
    *) exit 2 ;;
esac
""",
    )
    _write_executable(fake_bin / "systemctl", "exit 0")
    _write_executable(fake_bin / "pkill", "exit 0")

    local_home = tmp_path / "local-home"
    user_home = tmp_path / "home"
    install_bin = tmp_path / "install-bin"
    env = os.environ.copy()
    env.pop("SUDO_USER", None)
    env.update(
        {
            "HOME": str(user_home),
            "PATH": f"{fake_bin}:/usr/bin:/bin",
            "CARGO_TARGET_DIR": cargo_target_dir,
            "EXPECTED_CARGO_TARGET_DIR": str(custom_target),
            "CUA_DRIVER_SOURCE_SHA": "a" * 40,
            "CUA_DRIVER_LOCAL_HOME": str(local_home),
            "CUA_DRIVER_LOCAL_INSTALL_DIR": str(install_bin),
        }
    )

    result = subprocess.run(
        ["/bin/bash", str(scripts_dir / INSTALL_LOCAL.name), "--release"],
        cwd=fixture_root,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert (custom_target / "release/qwen-cua-driver").read_text() == "fresh custom target\n"
    assert (
        custom_target / "release/cua-cursor-theme"
    ).read_text() == "fresh cursor theme compiler\n"
    assert (install_bin / "qwen-cua-driver-local").read_text() == "fresh custom target\n"
    assert (
        local_home / "packages/current/cua-cursor-theme"
    ).read_text() == "fresh cursor theme compiler\n"


# 【補足】以降のテストで共通に使う Linux 向けフィクスチャ。docstring の訳:
# 最小限の Linux 用 install-local フィクスチャを用意し、(scripts_dir, fake_bin, env) を返す。
# 偽 cargo は debug ビルドを想定して target/debug に "fresh driver" を書き出す。
# 環境変数から CARGO_TARGET_DIR などを取り除き、外部の設定がテスト結果に混ざらないようにしている。
def _linux_fixture(tmp_path: Path) -> tuple[Path, Path, dict[str, str]]:
    """Stage a minimal Linux install-local fixture: (scripts_dir, fake_bin, env)."""
    fixture_root = tmp_path / "cua-driver"
    scripts_dir = fixture_root / "scripts"
    rust_dir = fixture_root / "rust"
    scripts_dir.mkdir(parents=True)
    rust_dir.mkdir()
    for script in (INSTALL_LOCAL, LOCAL_SIGNING, DISPATCHER):
        shutil.copy2(script, scripts_dir / script.name)

    fake_bin = tmp_path / "fake-bin"
    _write_executable(
        fake_bin / "cargo",
        """set -eu
mkdir -p "$CARGO_TARGET_DIR/debug"
printf 'fresh driver\n' > "$CARGO_TARGET_DIR/debug/qwen-cua-driver"
printf 'fresh cursor theme compiler\n' > "$CARGO_TARGET_DIR/debug/cua-cursor-theme"
chmod +x "$CARGO_TARGET_DIR/debug/qwen-cua-driver"
chmod +x "$CARGO_TARGET_DIR/debug/cua-cursor-theme"
""",
    )
    _write_executable(
        fake_bin / "uname",
        """case "${1:-}" in
    -s) printf 'Linux\n' ;;
    -m) printf 'x86_64\n' ;;
    *) exit 2 ;;
esac
""",
    )
    _write_executable(fake_bin / "systemctl", "exit 0")
    _write_executable(fake_bin / "pkill", "exit 0")

    env = os.environ.copy()
    env.pop("SUDO_USER", None)
    env.pop("CARGO_TARGET_DIR", None)
    env.pop("CUA_DRIVER_LOCAL_INSTALL_DIR", None)
    env.update(
        {
            "HOME": str(tmp_path / "home"),
            "PATH": f"{fake_bin}:/usr/bin:/bin",
            "CUA_DRIVER_SOURCE_SHA": "a" * 40,
            "CUA_DRIVER_LOCAL_HOME": str(tmp_path / "local-home"),
        }
    )
    return scripts_dir, fake_bin, env


# 【補足】docstring の訳: --bin-dir は install-local.sh で文書化され、そのまま転送される。
# 補助スクリプトは 2 通りの書き方（`--bin-dir X` と `--bin-dir=X`）を受け付け、
# 環境変数による既定値（CUA_DRIVER_LOCAL_INSTALL_DIR）よりもフラグを優先しなければならない。
# 環境変数側のディレクトリが作られていないことで「優先された」ことを確認している。
@pytest.mark.parametrize(
    "flag_form",
    [["--bin-dir", "{bin}"], ["--bin-dir={bin}"]],
    ids=["separate", "equals"],
)
def test_dispatcher_forwards_bin_dir_override(tmp_path: Path, flag_form: list[str]) -> None:
    """--bin-dir is documented by install-local.sh and forwarded verbatim; the
    helper must accept both spellings and honor them over the env default."""
    scripts_dir, _, env = _linux_fixture(tmp_path)
    flag_bin = tmp_path / "flag-bin"
    env["CUA_DRIVER_LOCAL_INSTALL_DIR"] = str(tmp_path / "env-bin")
    args = [arg.format(bin=flag_bin) for arg in flag_form]

    result = subprocess.run(
        ["/bin/bash", str(scripts_dir / DISPATCHER.name), *args],
        cwd=scripts_dir.parent,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert (flag_bin / "qwen-cua-driver-local").read_text() == "fresh driver\n"
    assert not (tmp_path / "env-bin").exists()


# 【補足】docstring の訳: 相対パスの bin ディレクトリは Cargo ワークスペース内に作られてしまい
# （シンボリックリンクはそこへ cd した後に作られるため）、uninstall-local.sh で削除できなくなる。
# そのため終了コード 2 と "absolute path" を含むエラーで拒否されることを確認する。
def test_relative_bin_dir_is_rejected(tmp_path: Path) -> None:
    """A relative bin dir would land inside the Cargo workspace (the symlink is
    created after cd'ing there) and uninstall-local.sh could never remove it."""
    scripts_dir, _, env = _linux_fixture(tmp_path)

    result = subprocess.run(
        ["/bin/bash", str(scripts_dir / DISPATCHER.name), "--bin-dir", "relative/bin"],
        cwd=scripts_dir.parent,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 2, result.stdout + result.stderr
    assert "absolute path" in result.stderr


# 【補足】docstring の訳: 配置処理はバージョン付きバイナリを「書き込み」ではなく「リネーム」で置き換えること。
# バージョンタグはビルド構成ごとに固定なので、再ビルドのたびに同じパスが対象になる。以前の
# qwen-cua-driver-local がそのパスから実行中のままだと、上書き型の `cp` は ETXTBSY（"Text file busy"）で
# 失敗し、インストールが途中で止まる。実際に実行中のプログラムでこれを再現する。
# 【補足】実行中バイナリの代わりに /bin/sleep をコピーして 60 秒動かしておく。Linux では実行中ファイルへの
# 書き込みが禁止されるがリネーム（mv）による置き換えは許されるため、この差でスクリプトの実装方法を検証できる。
@pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="ETXTBSY on a running binary is Linux-specific"
)
def test_reinstall_over_a_running_driver(tmp_path: Path) -> None:
    """Staging must replace the versioned binary by rename, not write through it.

    The version tag is stable per build config, so every rebuild targets the
    same path. If a previous qwen-cua-driver-local is still executing out of it, a
    write-in-place `cp` fails with ETXTBSY ("Text file busy") and the install
    dies mid-stage. Reproduce that with a real running executable.
    """
    scripts_dir, _, env = _linux_fixture(tmp_path)
    versioned = (
        tmp_path / "local-home/packages/releases/0.0.0-local-debug-x86_64-unknown-linux-gnu"
    )
    versioned.mkdir(parents=True)
    busy = versioned / "qwen-cua-driver-local"
    shutil.copy2("/bin/sleep", busy)

    running = subprocess.Popen([str(busy), "60"])
    try:
        result = subprocess.run(
            ["/bin/bash", str(scripts_dir / DISPATCHER.name)],
            cwd=scripts_dir.parent,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
    finally:
        running.terminate()
        running.wait(timeout=10)

    assert result.returncode == 0, result.stdout + result.stderr
    assert "Text file busy" not in result.stderr
    assert busy.read_text() == "fresh driver\n"
    # The rename must not leave the temp file behind.
    # リネーム後に一時ファイル（*.stage.*）が残っていてはならない。
    assert not list(versioned.glob("*.stage.*"))


# 【補足】`--bin-dir` に値を付け忘れた場合、終了コード 2 と分かりやすいエラーで止まることを確認する。
def test_bin_dir_without_value_is_rejected(tmp_path: Path) -> None:
    scripts_dir, _, env = _linux_fixture(tmp_path)

    result = subprocess.run(
        ["/bin/bash", str(scripts_dir / DISPATCHER.name), "--bin-dir"],
        cwd=scripts_dir.parent,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 2, result.stdout + result.stderr
    assert "--bin-dir requires a value" in result.stderr
