"""Focused tests for the macOS Lume release-certification runner.

These exercise the runner's shell helpers directly by sourcing each script in
library-only mode (``CUA_E2E_RUNNER_LIB_ONLY=1``), so status matching, build
namespace selection, option validation, retry bookkeeping, and daemon
restoration are covered without a macOS GUI session.
"""
# 日本語（上の docstring の訳）
# macOS Lume（Apple Silicon 上の macOS 仮想マシン実行基盤）でリリース認定の E2E テストを回すランナーの、
# 対象を絞ったテスト。各スクリプトをライブラリ専用モード（``CUA_E2E_RUNNER_LIB_ONLY=1``）で source し、
# ランナーのシェル補助関数を直接呼ぶ。これにより、状態出力の照合、ビルド名前空間の選択、オプション検証、
# 再試行の記録、デーモンの復元を、macOS の GUI セッション無しで検証できる。
#
# 【補足】このファイルの役割: 対象は packages/cua-driver/tests/runners/macos-lume/run-all.sh（全体の取りまとめ、
# 再試行、デーモン管理）と run-rust-e2e.sh（Rust 製 E2E マトリクスの実行と失敗記録）、および
# E2E 用のフィクスチャアプリ（Electron / Tauri）のビルドスクリプト。
# 用語: 「セル（cell）」は E2E マトリクスの 1 マス（例: macos-electron-drag-px-foreground =
# macOS × Electron アプリ × ドラッグ操作 × ピクセル座標指定 × 前面モード）、「ハーネス（harness）」は
# 対象アプリの種類、「レーン（lane）」はまとめて実行するテスト群の単位。
# デーモンは cua-driver のバックグラウンド常駐プロセスで、通常は standard（承認あり）権限モードで
# 自動起動している。E2E 中だけ unrestricted（承認不要）モードに切り替え、終了時に必ず元へ戻す必要がある。

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[4]
RUN_ALL = REPO_ROOT / "packages/cua-driver/tests/runners/macos-lume/run-all.sh"
RUN_RUST_E2E = REPO_ROOT / "packages/cua-driver/tests/runners/macos-lume/run-rust-e2e.sh"
ELECTRON_BUILD = (
    REPO_ROOT / "packages/cua-driver/tests/fixtures/apps/cross-platform/electron/build.sh"
)
ELECTRON_LOCK = (
    REPO_ROOT
    / "packages/cua-driver/tests/fixtures/apps/cross-platform/electron/package-lock.json"
)
TAURI_BUILD = REPO_ROOT / "packages/cua-driver/tests/fixtures/apps/cross-platform/tauri/build.sh"

# 【補足】JSON を扱うシェル関数は jq コマンドを使うため、jq が無い環境ではそれらのテストをスキップする。
requires_jq = pytest.mark.skipif(shutil.which("jq") is None, reason="jq is required")


def _write_executable(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!/bin/sh\n{body}", encoding="utf-8")
    path.chmod(0o755)


# 【補足】docstring の訳: ``script`` をライブラリ専用モードで source し、それに対して ``snippet`` を実行する。
# `bash -c 本文 名前 引数...` の形で実行するので、args は本文中の "$@" として参照できる。
# check=False なので終了コードの判定は各テスト側で行う。
def _run(
    script: Path,
    snippet: str,
    env: dict[str, str] | None = None,
    args: list[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Source ``script`` in library-only mode and run ``snippet`` against it."""
    merged = os.environ.copy()
    merged["CUA_E2E_RUNNER_LIB_ONLY"] = "1"
    merged.update(env or {})
    body = f'source "{script}"\n{snippet}\n'
    return subprocess.run(
        ["bash", "-c", body, "runner-test", *(args or [])],
        capture_output=True,
        text=True,
        env=merged,
        check=False,
    )


# The runner derives the installed daemon path from HOME on purpose, so tests
# rebind it after sourcing instead of adding an environment seam to the runner.
# ランナーはインストール済みデーモンのパスを意図的に HOME から導出している。そのためテストでは、
# ランナーに環境変数による差し替え口（seam）を追加する代わりに、source した後で変数を上書きする。
INSTALLED_BIN_PRELUDE = 'INSTALLED_BIN="$TEST_INSTALLED_BIN"\n'


# 【補足】`key=value` 形式の行を辞書に変換する。シェル側で printf した結果を Python で検証するために使う。
def _fields(output: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in output.splitlines():
        if "=" in line:
            key, _, value = line.partition("=")
            fields[key] = value
    return fields


# --------------------------------------------------------------------------
# Syntax
# 構文チェック
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "script",
    [RUN_ALL, RUN_RUST_E2E, ELECTRON_BUILD, TAURI_BUILD],
    ids=lambda path: f"{path.parent.name}/{path.name}",
)
# 【補足】`bash -n`（実行せず構文だけ解析）で、各スクリプトに構文エラーが無いことを確認する。
def test_runner_scripts_have_valid_bash_syntax(script: Path) -> None:
    assert subprocess.run(["bash", "-n", str(script)], check=False).returncode == 0


# 【補足】ライブラリ専用モードの環境変数を付けたまま「source ではなく直接実行」した場合、
# 何もせず終了コード 2 で止まる（fail closed＝安全側に倒す）ことを確認する。
# 誤って本番の E2E を半端な状態で走らせないため。
@pytest.mark.parametrize("script", [RUN_ALL, RUN_RUST_E2E], ids=lambda path: path.name)
def test_library_only_mode_fails_closed_when_script_is_executed(script: Path) -> None:
    completed = subprocess.run(
        ["bash", str(script)],
        capture_output=True,
        text=True,
        env={**os.environ, "CUA_E2E_RUNNER_LIB_ONLY": "1"},
        check=False,
    )
    assert completed.returncode == 2
    assert "valid only when this script is sourced" in completed.stderr


# --------------------------------------------------------------------------
# Status matching cannot break the producer's stdout
# 状態出力の照合が、出力元（producer）の stdout を壊してはならない
# --------------------------------------------------------------------------


# 【補足】docstring の訳: モードを報告した後も stdout へ書き続ける CLI（の偽物）。
# 本物のドライバー CLI は書き込み途中で stdout が閉じられると panic する。そのため出力元を途中で打ち切る
# 状態チェック（例: `| grep -q` は一致した時点でパイプを閉じる）は、``pipefail`` 下では「一致」を「失敗」に変えてしまう。
# 【補足】20000 行のノイズを出し、書き込み失敗時は exit 101 で終わる。
def _noisy_status_bin(tmp_path: Path) -> Path:
    """A CLI that reports the mode and then keeps writing to stdout.

    The real driver CLI panics when its stdout closes mid-write, so a status
    check that short-circuits the producer turns a match into a failure under
    ``pipefail``.
    """
    fake = tmp_path / "fake-bin/cua-driver-local"
    _write_executable(
        fake,
        """printf 'permission mode: unrestricted\n'
i=0
while [ "$i" -lt 20000 ]; do
    printf 'status noise line %s\n' "$i" || exit 101
    i=$((i + 1))
done
exit 0
""",
    )
    return fake


# 【補足】前提の確認: `status | grep -Fq` と書くと、pipefail 下では一致していても失敗になることを実証する。
# 下のテストが「なぜ出力をいったん取り込んでから照合するのか」の根拠になる。
def test_short_circuiting_the_producer_would_fail_under_pipefail(tmp_path: Path) -> None:
    fake = _noisy_status_bin(tmp_path)
    completed = subprocess.run(
        [
            "bash",
            "-c",
            'set -o pipefail; "$1" status | grep -Fq "permission mode: unrestricted"',
            "pipe-test",
            str(fake),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode != 0, "expected the closed-pipe producer to fail"


# 【補足】ランナーの daemon_reports_permission_mode は出力を全部取り込んでから照合するので、
# 騒がしい CLI でも正しく「一致」と判定できることを確認する。
def test_status_match_captures_output_before_matching(tmp_path: Path) -> None:
    fake = _noisy_status_bin(tmp_path)
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE
        + 'if daemon_reports_permission_mode unrestricted; then echo "matched=yes"; '
        'else echo "matched=no"; fi',
        env={
            "TEST_INSTALLED_BIN": str(fake),
            "CUA_E2E_MACOS_DAEMON_SOCKET": str(tmp_path / "driver.sock"),
        },
    )
    assert completed.returncode == 0, completed.stderr
    assert "matched=yes" in completed.stdout


# 【補足】モードが違う場合（standard）と、文字列は一致しても CLI 自体が失敗（exit 3）した場合は
# どちらも「不一致」と判定することを確認する。
def test_status_match_rejects_the_wrong_mode_and_a_failing_cli(tmp_path: Path) -> None:
    standard = tmp_path / "fake-bin/standard"
    _write_executable(standard, "printf 'permission mode: standard\n'\n")
    broken = tmp_path / "fake-bin/broken"
    _write_executable(broken, "printf 'permission mode: unrestricted\n'\nexit 3\n")

    for binary, expected in ((standard, "matched=no"), (broken, "matched=no")):
        completed = _run(
            RUN_ALL,
            INSTALLED_BIN_PRELUDE
            + 'if daemon_reports_permission_mode unrestricted; then echo "matched=yes"; '
            'else echo "matched=no"; fi',
            env={"TEST_INSTALLED_BIN": str(binary)},
        )
        assert completed.returncode == 0, completed.stderr
        assert expected in completed.stdout


# 【補足】再発防止の静的検査: スクリプト内に `| grep ... -q` の書き方が残っていないこと。
@pytest.mark.parametrize("script", [RUN_ALL, RUN_RUST_E2E], ids=lambda path: path.name)
def test_no_permission_mode_check_pipes_into_grep(script: Path) -> None:
    text = script.read_text(encoding="utf-8")
    assert re.search(r"\|\s*grep\s+[^\n]*-q", text) is None


# --------------------------------------------------------------------------
# Build namespace selection
# ビルド名前空間（Cargo の出力先ディレクトリ）の選択
# --------------------------------------------------------------------------

# 【補足】ソースのコミット SHA を模した 40 桁の値。出力先は <ルート>/<SHA>/<run id> の形で分けられる。
# 別のコミットや別の実行のビルド成果物が混ざって、古いバイナリでテストしてしまうのを防ぐため。
SHA_A = "1111111111111111111111111111111111111111"
SHA_B = "2222222222222222222222222222222222222222"


# 【補足】SHA と run id の組ごとに別々のディレクトリになることを確認する。
def test_target_dir_is_owned_by_source_sha_and_run(tmp_path: Path) -> None:
    env = {"CUA_E2E_CARGO_TARGET_ROOT": str(tmp_path / "cargo-target")}
    first = _run(RUN_ALL, f'resolve_cargo_target_dir "{SHA_A}" "run-1"', env=env)
    second = _run(RUN_ALL, f'resolve_cargo_target_dir "{SHA_A}" "run-2"', env=env)
    other = _run(RUN_ALL, f'resolve_cargo_target_dir "{SHA_B}" "run-1"', env=env)
    assert first.returncode == 0, first.stderr
    assert first.stdout != second.stdout
    assert first.stdout.strip() == str(tmp_path / "cargo-target" / SHA_A / "run-1")
    assert second.stdout.strip() == str(tmp_path / "cargo-target" / SHA_A / "run-2")
    assert other.stdout.strip() == str(tmp_path / "cargo-target" / SHA_B / "run-1")


# 【補足】出力先は絶対パスで、リポジトリ（ワークスペース）の外であること。
def test_target_dir_never_lands_in_the_workspace(tmp_path: Path) -> None:
    completed = _run(
        RUN_ALL,
        f'resolve_cargo_target_dir "{SHA_A}" "run-1"',
        env={"CUA_E2E_CARGO_TARGET_ROOT": str(tmp_path / "cargo-target")},
    )
    resolved = Path(completed.stdout.strip())
    assert resolved.is_absolute()
    assert REPO_ROOT not in resolved.parents


# 【補足】同じ SHA で連続実行しても、run id が違えば別ディレクトリになること。
def test_consecutive_same_sha_runs_get_distinct_namespaces(tmp_path: Path) -> None:
    env = {"CUA_E2E_CARGO_TARGET_ROOT": str(tmp_path / "cargo-target")}
    first = _run(RUN_ALL, f'resolve_cargo_target_dir "{SHA_A}" "run-1"', env=env)
    second = _run(RUN_ALL, f'resolve_cargo_target_dir "{SHA_A}" "run-2"', env=env)
    assert first.returncode == 0, first.stderr
    assert second.returncode == 0, second.stderr
    assert first.stdout != second.stdout


# 【補足】以下 3 つは入力検証: 相対パスのルート、`../` を含む run id（パストラバーサル）、
# SHA 形式でない名前空間は、いずれも終了コード 2 で拒否されること。
def test_relative_target_root_is_refused() -> None:
    completed = _run(
        RUN_ALL,
        f'resolve_cargo_target_dir "{SHA_A}" "run-1"',
        env={"CUA_E2E_CARGO_TARGET_ROOT": "relative/target"},
    )
    assert completed.returncode == 2
    assert "absolute path" in completed.stderr


def test_unsafe_run_id_is_refused(tmp_path: Path) -> None:
    completed = _run(
        RUN_ALL,
        f'resolve_cargo_target_dir "{SHA_A}" "../shared"',
        env={"CUA_E2E_CARGO_TARGET_ROOT": str(tmp_path / "cargo-target")},
    )
    assert completed.returncode == 2
    assert "unsafe run id" in completed.stderr


def test_non_sha_build_namespace_is_refused(tmp_path: Path) -> None:
    completed = _run(
        RUN_ALL,
        'resolve_cargo_target_dir "not-a-sha" "run-1"',
        env={"CUA_E2E_CARGO_TARGET_ROOT": str(tmp_path / "cargo-target")},
    )
    assert completed.returncode == 2
    assert "build namespace" in completed.stderr


# 【補足】新しい実行の前に、前回の成果物（results.jsonl など）を履歴ディレクトリ <history>/<run id> へ退避し、
# 成果物ディレクトリを空にすること。前回の結果が今回の結果に混ざると、合否判定を誤るため。
def test_previous_artifact_run_is_preserved_without_mixing_results(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "macos"
    history_root = tmp_path / "macos-history"
    artifact_dir.mkdir()
    (artifact_dir / "results.jsonl").write_text('{"cell_id":"old"}\n', encoding="utf-8")
    completed = _run(
        RUN_ALL,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'ARTIFACT_HISTORY_ROOT="$TEST_HISTORY_ROOT"\n'
        'preserve_previous_artifacts "run-2"\n',
        env={
            "TEST_ARTIFACT_DIR": str(artifact_dir),
            "TEST_HISTORY_ROOT": str(history_root),
        },
    )
    assert completed.returncode == 0, completed.stderr
    assert artifact_dir.is_dir()
    assert not any(artifact_dir.iterdir())
    assert (history_root / "run-2/results.jsonl").read_text(encoding="utf-8") == (
        '{"cell_id":"old"}\n'
    )


# 【補足】退避先の履歴が既に存在する場合は上書きせず終了コード 2 で止まり、現在の成果物も動かさないこと。
def test_artifact_history_is_never_overwritten(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "macos"
    history_root = tmp_path / "macos-history"
    artifact_dir.mkdir()
    (artifact_dir / "results.jsonl").write_text("{}\n", encoding="utf-8")
    (history_root / "run-2").mkdir(parents=True)
    completed = _run(
        RUN_ALL,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'ARTIFACT_HISTORY_ROOT="$TEST_HISTORY_ROOT"\n'
        'preserve_previous_artifacts "run-2"\n',
        env={
            "TEST_ARTIFACT_DIR": str(artifact_dir),
            "TEST_HISTORY_ROOT": str(history_root),
        },
    )
    assert completed.returncode == 2
    assert "refusing to overwrite" in completed.stderr
    assert (artifact_dir / "results.jsonl").is_file()


# 【補足】run-rust-e2e.sh がテスト対象バイナリを読む場所: CARGO_TARGET_DIR 未設定なら rust/target、
# 絶対パスならそこ、相対パスなら拒否。また、テストで使うドライバーのパスがその出力先から組み立てられていること。
def test_run_rust_e2e_reads_binaries_from_the_configured_target_dir(tmp_path: Path) -> None:
    rust_root = REPO_ROOT / "packages/cua-driver/rust"
    default = _run(RUN_RUST_E2E, "resolved_build_target_dir", env={"CARGO_TARGET_DIR": ""})
    absolute = _run(
        RUN_RUST_E2E, "resolved_build_target_dir", env={"CARGO_TARGET_DIR": str(tmp_path / "t")}
    )
    relative = _run(RUN_RUST_E2E, "resolved_build_target_dir", env={"CARGO_TARGET_DIR": "nested"})
    assert default.stdout.strip() == str(rust_root / "target")
    assert absolute.stdout.strip() == str(tmp_path / "t")
    assert relative.returncode == 2
    assert "must be absolute" in relative.stderr
    assert 'CUA_TEST_DRIVER_BIN="${BUILD_TARGET_DIR}/release/qwen-cua-driver"' in RUN_RUST_E2E.read_text(
        encoding="utf-8"
    )


# 【補足】フィクスチャアプリのビルドも実行ごとの状態を使うこと。Tauri は CARGO_TARGET_DIR に従い、
# Electron はロックファイルに基づく `npm ci` でクリーンに依存を入れる（CUA_E2E_FRESH_FIXTURE_STATE=1 のとき）。
def test_fixture_builds_use_fresh_run_owned_state() -> None:
    tauri = TAURI_BUILD.read_text(encoding="utf-8")
    electron = ELECTRON_BUILD.read_text(encoding="utf-8")
    assert ELECTRON_LOCK.is_file()
    assert 'tauriTargetDir="${CARGO_TARGET_DIR:-' in tauri
    assert 'srcBin="$tauriTargetDir/release/' in tauri
    assert 'CUA_E2E_FRESH_FIXTURE_STATE:-0}" == 1' in electron
    assert "npm ci --silent" in electron


# --------------------------------------------------------------------------
# Option validation
# コマンドラインオプションの検証
# --------------------------------------------------------------------------

# 【補足】parse_arguments を実行し、その結果のグローバル変数を key=value で出力するシェル断片。
# status は戻り値（0=正常、2=不正なオプション、3=--help で実行せず終了）。
REPORT_OPTIONS = (
    "status=0\n"
    'parse_arguments "$@" || status=$?\n'
    'printf "status=%s\\n" "$status"\n'
    'printf "cell=%s\\n" "$RETRY_CELL"\n'
    'printf "harness=%s\\n" "$RETRY_HARNESS"\n'
    'printf "attempts=%s\\n" "$RETRY_ATTEMPTS"\n'
    'printf "only=%s\\n" "$RETRY_ONLY"\n'
    'printf "standalone=%s\\n" "$RUN_STANDALONE_BROWSER"\n'
    'printf "nobuild=%s\\n" "$NO_BUILD"\n'
)


# 【補足】run-all.sh に args を渡してオプション解析だけを行い、結果を辞書で返す。
def _parse(args: list[str]) -> dict[str, str]:
    completed = _run(RUN_ALL, REPORT_OPTIONS, args=args)
    assert completed.returncode == 0, completed.stderr
    return _fields(completed.stdout)


# 【補足】引数なしなら、再試行指定なしの全マトリクス実行になること。
def test_default_invocation_runs_the_full_matrix() -> None:
    fields = _parse([])
    assert fields["status"] == "0"
    assert fields["cell"] == ""
    assert fields["only"] == "0"
    assert fields["standalone"] == "0"
    assert fields["nobuild"] == "0"


# 【補足】再試行用オプション一式（対象セル・ハーネス・試行回数・再試行のみ実行）が受理されること。
def test_full_retry_selection_is_accepted() -> None:
    fields = _parse(
        [
            "--retry-cell",
            "macos-electron-drag-px-foreground",
            "--retry-harness",
            "electron",
            "--retry-attempts",
            "3",
            "--retry-only",
        ]
    )
    assert fields["status"] == "0"
    assert fields["cell"] == "macos-electron-drag-px-foreground"
    assert fields["harness"] == "electron"
    assert fields["attempts"] == "3"
    assert fields["only"] == "1"


# 【補足】`--retry-cell=値` 形式も受け付け、試行回数の既定値は 1 であること。
def test_retry_attempts_default_to_one() -> None:
    fields = _parse(["--retry-cell=macos-electron-drag-px-foreground"])
    assert fields["status"] == "0"
    assert fields["attempts"] == "1"


# 【補足】不正な組み合わせはすべて status=2 で拒否されること。主な観点:
# セル無しで他の再試行オプションだけ指定、複数セル（再試行は 1 セル限定）、パストラバーサル、
# 試行回数の範囲外（0 や 4。上限は 3）や数値以外、不正なハーネス名、値の欠落、
# 再試行のみモードと --standalone-browser の併用、未知のオプション。
@pytest.mark.parametrize(
    "args",
    [
        pytest.param(["--retry-harness", "electron"], id="harness-without-cell"),
        pytest.param(["--retry-attempts", "2"], id="attempts-without-cell"),
        pytest.param(["--retry-only"], id="retry-only-without-cell"),
        pytest.param(["--retry-cell", "a,b"], id="cell-list"),
        pytest.param(["--retry-cell", "../escape"], id="cell-path-traversal"),
        pytest.param(["--retry-cell", "cell", "--retry-attempts", "0"], id="zero-attempts"),
        pytest.param(["--retry-cell", "cell", "--retry-attempts", "4"], id="too-many-attempts"),
        pytest.param(
            ["--retry-cell", "cell", "--retry-attempts", "two"], id="non-numeric-attempts"
        ),
        pytest.param(["--retry-cell", "cell", "--retry-harness", "Electron!"], id="bad-harness"),
        pytest.param(["--retry-cell"], id="missing-cell-value"),
        pytest.param(["--retry-cell", "--retry-only"], id="flag-as-cell-value"),
        pytest.param(
            ["--retry-cell", "cell", "--retry-only", "--standalone-browser"],
            id="retry-only-with-standalone-browser",
        ),
        pytest.param(["--unknown"], id="unknown-argument"),
    ],
)
def test_invalid_options_are_refused(args: list[str]) -> None:
    fields = _parse(args)
    assert fields["status"] == "2"


# 【補足】--help は使い方を表示し、status=3（実行せずに終了）を返すこと。
def test_help_exits_without_running() -> None:
    completed = _run(RUN_ALL, REPORT_OPTIONS, args=["--help"])
    fields = _fields(completed.stdout)
    assert fields["status"] == "3"
    assert "--retry-cell" in completed.stdout


# 【補足】全マトリクス実行時は、親環境から引き継いだ絞り込み用の環境変数（セル・ハーネス・レーン）を
# 空にしてから run-rust-e2e.sh を呼ぶこと。残っていると「全部通った」と思っても一部しか実行していない、
# という誤った合格になる。偽の run-rust-e2e.sh が受け取った値をファイルに書き出して確認する。
def test_full_matrix_clears_inherited_retry_filters(tmp_path: Path) -> None:
    fake_repo = tmp_path / "repo"
    output = tmp_path / "filters.txt"
    _write_executable(
        fake_repo / "packages/cua-driver/tests/runners/macos-lume/run-rust-e2e.sh",
        """printf 'cell=%s\nharness=%s\nlane=%s\n' \\
    "${CUA_E2E_CELL_FILTER:-}" "${CUA_E2E_HARNESS_FILTER:-}" \\
    "${CUA_E2E_INTERNAL_LANE:-}" > "$CUA_TEST_FILTER_OUTPUT"
""",
    )
    completed = _run(
        RUN_ALL,
        'REPO_ROOT="$TEST_FAKE_REPO"\nrun_full_matrix\n',
        env={
            "TEST_FAKE_REPO": str(fake_repo),
            "CUA_TEST_FILTER_OUTPUT": str(output),
            "CUA_E2E_CELL_FILTER": "stale-cell",
            "CUA_E2E_HARNESS_FILTER": "electron",
            "CUA_E2E_INTERNAL_LANE": "shared",
        },
    )
    assert completed.returncode == 0, completed.stderr
    assert output.read_text(encoding="utf-8") == "cell=\nharness=\nlane=\n"


# --------------------------------------------------------------------------
# Retry bookkeeping
# 再試行の記録管理
# --------------------------------------------------------------------------


# 【補足】results.jsonl（1 行 1 JSON のセル結果）の 1 行分を作るヘルパー。
def _result_row(cell_id: str, status: str, harness: str = "electron") -> dict[str, object]:
    return {
        "schema": "cua-driver/e2e-result@v1",
        "cell_id": cell_id,
        "harness": harness,
        "test_status": status,
    }


def _write_results(path: Path, rows: list[dict[str, object]]) -> None:
    path.write_text("".join(f"{json.dumps(row)}\n" for row in rows), encoding="utf-8")


# 【補足】failures.json（失敗の機械可読な記録）を書くヘルパー。既定は「shared-app-matrix レーンで
# セル失敗が 1 件だけ」で、overrides で個別の項目を上書きして各種の失敗状況を作る。
def _write_failures(path: Path, **overrides: object) -> None:
    record: dict[str, object] = {
        "schema": "cua-driver/e2e-failures@v1",
        "suite": "all",
        "filters": {"cell": "", "harness": ""},
        "failure_count": 1,
        "preflight_failed": False,
        "report_failed": False,
        "lanes": ["shared-app-matrix"],
        "video_failures": [],
    }
    record.update(overrides)
    path.write_text(json.dumps(record), encoding="utf-8")


# 【補足】retry_selection_is_eligible（「指定セルだけの再試行で済ませてよいか」の判定）を呼び、
# 戻り値と、初回失敗として記録されたセル・レーンを出力するシェル断片。
CHECK_ELIGIBILITY = (
    "RETRY_CELL=\"$RETRY_CELL_UNDER_TEST\"\n"
    "RETRY_HARNESS=\"$RETRY_HARNESS_UNDER_TEST\"\n"
    "status=0\n"
    'retry_selection_is_eligible "$RESULTS" "$FAILURES" || status=$?\n'
    'printf "status=%s\\n" "$status"\n'
    'printf "cells=%s\\n" "${RETRY_INITIAL_CELLS[*]:-}"\n'
    'printf "lanes=%s\\n" "$RETRY_INITIAL_LANES_JSON"\n'
)


# 【補足】結果ファイルと失敗記録を書き、再試行の適格性判定を実行して結果（stderr 含む）を返す。
def _eligibility(
    tmp_path: Path,
    rows: list[dict[str, object]],
    cell: str = "macos-electron-drag-px-foreground",
    harness: str = "",
    failures: dict[str, object] | None = None,
    write_failures: bool = True,
) -> dict[str, str]:
    results = tmp_path / "results.jsonl"
    failures_file = tmp_path / "failures.json"
    _write_results(results, rows)
    if write_failures:
        _write_failures(failures_file, **(failures or {}))
    completed = _run(
        RUN_ALL,
        CHECK_ELIGIBILITY,
        env={
            "RESULTS": str(results),
            "FAILURES": str(failures_file),
            "RETRY_CELL_UNDER_TEST": cell,
            "RETRY_HARNESS_UNDER_TEST": harness,
        },
    )
    assert completed.returncode == 0, completed.stderr
    fields = _fields(completed.stdout)
    fields["stderr"] = completed.stderr
    return fields


# 【補足】失敗が指定セル 1 件だけで、ハーネスも一致するなら再試行してよい（status=0）。
@requires_jq
def test_single_cell_failure_is_retryable(tmp_path: Path) -> None:
    fields = _eligibility(
        tmp_path,
        [
            _result_row("macos-electron-click-ax-background", "pass"),
            _result_row("macos-electron-drag-px-foreground", "fail"),
        ],
        harness="electron",
    )
    assert fields["status"] == "0"
    assert fields["cells"] == "macos-electron-drag-px-foreground"
    assert fields["lanes"] == '["shared-app-matrix"]'


# 【補足】以下は再試行不可（status=1）の例。複数セルの失敗は、たまたまの不安定さではない可能性が高い。
@requires_jq
def test_two_failing_cells_are_not_retryable(tmp_path: Path) -> None:
    fields = _eligibility(
        tmp_path,
        [
            _result_row("macos-electron-drag-px-foreground", "fail"),
            _result_row("macos-tauri-scroll-px-background", "fail"),
        ],
    )
    assert fields["status"] == "1"
    assert "are not exactly" in fields["stderr"]


# 【補足】失敗したのが指定とは別のセルなら再試行不可。
@requires_jq
def test_a_different_failing_cell_is_not_retryable(tmp_path: Path) -> None:
    fields = _eligibility(tmp_path, [_result_row("macos-tauri-drag-px-foreground", "fail")])
    assert fields["status"] == "1"


# 【補足】skip も失敗扱い（実行されなかったセルを合格とみなさない）。
@requires_jq
def test_a_skipped_cell_counts_as_a_failure(tmp_path: Path) -> None:
    fields = _eligibility(
        tmp_path,
        [
            _result_row("macos-electron-drag-px-foreground", "fail"),
            _result_row("macos-electron-click-ax-background", "skip"),
        ],
    )
    assert fields["status"] == "1"


# 【補足】指定ハーネスと、結果に記録されたハーネスが違えば再試行不可。
@requires_jq
def test_harness_mismatch_is_not_retryable(tmp_path: Path) -> None:
    fields = _eligibility(
        tmp_path,
        [_result_row("macos-electron-drag-px-foreground", "fail", harness="wkwebview")],
        harness="electron",
    )
    assert fields["status"] == "1"
    assert "belongs to harness" in fields["stderr"]


# 【補足】セル以外の失敗（事前チェック失敗、レポート検証失敗、録画の不備、余分な失敗シグナル、
# 複数レーンやセル単位で再試行できないレーンでの失敗、レーン不明）は、どれも再試行不可であること。
# セルの再試行で緑にしても、これらの問題は解消されないため。
@requires_jq
@pytest.mark.parametrize(
    ("failures", "expected"),
    [
        pytest.param({"preflight_failed": True}, "preflight", id="preflight"),
        pytest.param(
            {"report_failed": True, "failure_count": 2},
            "report validation",
            id="report-validation",
        ),
        pytest.param({"video_failures": ["orphan:recordings/x"]}, "video", id="video"),
        pytest.param({"failure_count": 2}, "failure signals", id="extra-failure-signal"),
        pytest.param(
            {"lanes": ["shared-app-matrix", "capture-contract"]}, "lanes failed", id="two-lanes"
        ),
        pytest.param({"lanes": ["capture-contract"]}, "not retryable", id="non-retryable-lane"),
        pytest.param(
            {"lanes": ["embedded-browser-routes"]}, "not retryable", id="embedded-browser-lane"
        ),
        pytest.param({"lanes": []}, "lanes failed", id="no-lane"),
    ],
)
def test_non_cell_failures_are_never_retryable(
    tmp_path: Path, failures: dict[str, object], expected: str
) -> None:
    fields = _eligibility(
        tmp_path, [_result_row("macos-electron-drag-px-foreground", "fail")], failures=failures
    )
    assert fields["status"] == "1"
    assert expected in fields["stderr"]


# 【補足】失敗記録（failures.json）や結果（results.jsonl）が無い場合は、判断材料が無いので再試行不可。
@requires_jq
def test_missing_failure_record_blocks_the_retry(tmp_path: Path) -> None:
    fields = _eligibility(
        tmp_path,
        [_result_row("macos-electron-drag-px-foreground", "fail")],
        write_failures=False,
    )
    assert fields["status"] == "1"
    assert "machine-readable failure record" in fields["stderr"]


@requires_jq
def test_missing_results_block_the_retry(tmp_path: Path) -> None:
    completed = _run(
        RUN_ALL,
        CHECK_ELIGIBILITY,
        env={
            "RESULTS": str(tmp_path / "absent.jsonl"),
            "FAILURES": str(tmp_path / "absent.json"),
            "RETRY_CELL_UNDER_TEST": "macos-electron-drag-px-foreground",
            "RETRY_HARNESS_UNDER_TEST": "",
        },
    )
    assert _fields(completed.stdout)["status"] == "1"
    assert "no typed result rows" in completed.stderr


# 【補足】各試行の終了コード（RETRY_EXIT_CODES）から試行記録の JSON 配列を作る。最終試行以外の証拠は
# attempts/retry-N に退避され、最後の試行は成果物ディレクトリ直下（"."）を指すこと。空配列も扱えること。
@requires_jq
def test_retry_attempt_records_keep_every_attempt(tmp_path: Path) -> None:
    completed = _run(RUN_ALL, "RETRY_EXIT_CODES=(1 1 0)\nretry_attempts_json")
    assert completed.returncode == 0, completed.stderr
    attempts = json.loads(completed.stdout)
    assert [attempt["status"] for attempt in attempts] == ["fail", "fail", "pass"]
    assert [attempt["evidence"] for attempt in attempts] == [
        "attempts/retry-1",
        "attempts/retry-2",
        ".",
    ]
    empty = _run(RUN_ALL, "RETRY_EXIT_CODES=()\nretry_attempts_json")
    assert json.loads(empty.stdout) == []


# 【補足】再試行後の結果は、指定セルちょうど 1 行でなければならない。余分なセルが混ざれば不合格（status=1）。
@requires_jq
def test_retry_result_must_be_exactly_one_selected_cell(tmp_path: Path) -> None:
    results = tmp_path / "results.jsonl"
    selected = "macos-electron-drag-px-foreground"
    _write_results(results, [_result_row(selected, "pass")])
    completed = _run(
        RUN_ALL,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'RETRY_CELL="$TEST_RETRY_CELL"\n'
        "status=0\nretry_result_is_exact || status=$?\n"
        'printf "status=%s\\n" "$status"\n',
        env={"TEST_ARTIFACT_DIR": str(tmp_path), "TEST_RETRY_CELL": selected},
    )
    assert _fields(completed.stdout)["status"] == "0"

    _write_results(
        results,
        [
            _result_row(selected, "pass"),
            _result_row(f"{selected}-extra", "pass"),
        ],
    )
    completed = _run(
        RUN_ALL,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'RETRY_CELL="$TEST_RETRY_CELL"\n'
        "status=0\nretry_result_is_exact || status=$?\n"
        'printf "status=%s\\n" "$status"\n',
        env={"TEST_ARTIFACT_DIR": str(tmp_path), "TEST_RETRY_CELL": selected},
    )
    assert _fields(completed.stdout)["status"] == "1"


# 【補足】retry-record.json に、初回の全マトリクス失敗の情報と各再試行の結果が残り、summary.md にも
# 「再試行の経緯（Retry provenance）」が追記されることを確認する。再試行で緑になった事実を隠さないため。
@requires_jq
def test_retry_record_keeps_the_initial_failure(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    (artifact_dir / "summary.md").write_text("# macOS E2E\n\nall green\n", encoding="utf-8")
    initial = json.dumps(
        {
            "status": "fail",
            "exit_code": 1,
            "failing_cells": ["macos-electron-drag-px-foreground"],
            "lanes": ["shared-app-matrix"],
            "evidence": "attempts/attempt-1-full-matrix",
        }
    )
    completed = _run(
        RUN_ALL,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'RETRY_CELL="macos-electron-drag-px-foreground"\n'
        'RETRY_HARNESS="electron"\n'
        "RETRY_ATTEMPTS=2\n"
        "RETRY_EXIT_CODES=(1 0)\n"
        'write_retry_record pass-after-retry "$INITIAL_JSON"\n',
        env={"TEST_ARTIFACT_DIR": str(artifact_dir), "INITIAL_JSON": initial},
    )
    assert completed.returncode == 0, completed.stderr

    record = json.loads((artifact_dir / "retry-record.json").read_text(encoding="utf-8"))
    assert record["schema"] == "cua-driver/e2e-retry-record@v1"
    assert record["mode"] == "after-full-matrix"
    assert record["final_status"] == "pass-after-retry"
    assert record["selection"] == {
        "cell_id": "macos-electron-drag-px-foreground",
        "harness": "electron",
        "internal_lane": "shared",
        "allowed_attempts": 2,
    }
    assert record["initial_attempt"]["status"] == "fail"
    assert record["initial_attempt"]["failing_cells"] == ["macos-electron-drag-px-foreground"]
    assert [attempt["status"] for attempt in record["retry_attempts"]] == ["fail", "pass"]

    summary = (artifact_dir / "summary.md").read_text(encoding="utf-8")
    assert "all green" in summary
    assert "Retry provenance" in summary
    assert "Initial full matrix: FAILED on `macos-electron-drag-px-foreground`" in summary
    assert "#1 fail" in summary and "#2 pass" in summary


# 【補足】再試行のみモードでは初回の試行が無い（null）ことを記録し、summary に「今回は全マトリクスを
# 実行していない」と明記すること。
@requires_jq
def test_retry_only_record_states_that_no_full_matrix_ran(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    completed = _run(
        RUN_ALL,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'RETRY_CELL="macos-electron-drag-px-foreground"\n'
        "RETRY_ONLY=1\n"
        "RETRY_ATTEMPTS=1\n"
        "RETRY_EXIT_CODES=(1)\n"
        "write_retry_record fail-retry-only null\n",
        env={"TEST_ARTIFACT_DIR": str(artifact_dir)},
    )
    assert completed.returncode == 0, completed.stderr
    record = json.loads((artifact_dir / "retry-record.json").read_text(encoding="utf-8"))
    assert record["mode"] == "retry-only"
    assert record["initial_attempt"] is None
    assert record["final_status"] == "fail-retry-only"
    summary = (artifact_dir / "summary.md").read_text(encoding="utf-8")
    assert "not run in this invocation" in summary


# 【補足】次の試行の前に、今回の証拠（録画・結果・ログ等）を attempts/<名前> に保存すること。
# 録画ディレクトリは移動し、その他のファイルはコピー（ルートにも残る）になる。
def test_archiving_evidence_preserves_the_previous_attempt(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    (artifact_dir / "recordings/cell-a").mkdir(parents=True)
    (artifact_dir / "recordings/cell-a/recording.mp4").write_text("mp4", encoding="utf-8")
    (artifact_dir / "results.jsonl").write_text("{}\n", encoding="utf-8")
    (artifact_dir / "cases.jsonl").write_text("{}\n", encoding="utf-8")
    (artifact_dir / "summary.md").write_text("summary\n", encoding="utf-8")
    (artifact_dir / "shared-app-matrix.log").write_text("log\n", encoding="utf-8")
    (artifact_dir / "failures.json").write_text("{}\n", encoding="utf-8")

    completed = _run(
        RUN_ALL,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        "archive_attempt_evidence attempt-1-full-matrix\n"
        'printf "path=%s\\n" "$ATTEMPT_EVIDENCE_PATH"\n',
        env={"TEST_ARTIFACT_DIR": str(artifact_dir)},
    )
    assert completed.returncode == 0, completed.stderr
    assert _fields(completed.stdout)["path"] == "attempts/attempt-1-full-matrix"

    archived = artifact_dir / "attempts/attempt-1-full-matrix"
    assert (archived / "recordings/cell-a/recording.mp4").read_text(encoding="utf-8") == "mp4"
    copied = (
        "results.jsonl",
        "cases.jsonl",
        "summary.md",
        "shared-app-matrix.log",
        "failures.json",
    )
    for name in copied:
        assert (archived / name).exists(), name
        # Copies keep the root readable; nothing is deleted to make room.
        # コピーなのでルート側も読めるまま。場所を空けるために何かを削除することはない。
        assert (artifact_dir / name).exists(), name
    # Only the recordings directory moves, so the next attempt starts empty.
    # 移動するのは録画ディレクトリだけなので、次の試行は空の状態から始まる。
    assert not (artifact_dir / "recordings").exists()


# --------------------------------------------------------------------------
# Daemon ownership and restoration
# デーモンの確保（所有）と元の状態への復元
# --------------------------------------------------------------------------


# 【補足】docstring の訳: ランナーが何をしたかを記録する、偽のドライバー CLI・launchctl・open。
# 現在の権限モードを mode ファイルで表し、各偽コマンドがそれを読み書きする:
#   cua-driver-local status → mode を表示 / stop → 記録して stopped にする
#   launchctl load → CUA_TEST_LOAD_MODE（既定 standard）に / print → GUI 不在なら exit 125
#   open（デーモンの起動）→ CUA_TEST_START_MODE（既定 unrestricted）に
# デーモン起動待ちは 1 回だけにしてテストを速くする。戻り値は (呼び出し記録ファイル, 環境変数)。
def _daemon_fakes(tmp_path: Path, initial_mode: str = "standard") -> tuple[Path, dict[str, str]]:
    """Fake driver CLI, launchctl, and open that record what the runner did."""
    fake_bin = tmp_path / "fake-bin"
    mode_file = tmp_path / "mode"
    mode_file.write_text(f"{initial_mode}\n", encoding="utf-8")
    calls = tmp_path / "calls.txt"

    _write_executable(
        fake_bin / "cua-driver-local",
        """case "${1:-}" in
    status) printf 'permission mode: %s\n' "$(cat "$CUA_TEST_MODE_FILE")" ;;
    stop) printf 'stop\n' >> "$CUA_TEST_CALLS"; printf 'stopped\n' > "$CUA_TEST_MODE_FILE" ;;
    *) printf 'unsupported %s\n' "${1:-}" >&2; exit 2 ;;
esac
exit 0
""",
    )
    _write_executable(
        fake_bin / "launchctl",
        """printf 'launchctl %s\n' "$*" >> "$CUA_TEST_CALLS"
if [ "${1:-}" = print ] && [ "${CUA_TEST_GUI_UNAVAILABLE:-0}" = 1 ]; then
    exit 125
fi
if [ "${1:-}" = load ]; then
    printf '%s\n' "${CUA_TEST_LOAD_MODE:-standard}" > "$CUA_TEST_MODE_FILE"
fi
exit 0
""",
    )
    _write_executable(
        fake_bin / "open",
        """printf 'open %s\n' "$*" >> "$CUA_TEST_CALLS"
printf '%s\n' "${CUA_TEST_START_MODE:-unrestricted}" > "$CUA_TEST_MODE_FILE"
exit 0
""",
    )
    env = {
        "PATH": f"{fake_bin}:{os.environ['PATH']}",
        "TEST_INSTALLED_BIN": str(fake_bin / "cua-driver-local"),
        "CUA_TEST_MODE_FILE": str(mode_file),
        "CUA_TEST_CALLS": str(calls),
        "CUA_E2E_DAEMON_WAIT_ATTEMPTS": "1",
    }
    return calls, env


# 【補足】標準デーモンを launchctl unload で止め、unrestricted モードで起動し直してモードを確認すること。
# さらに「後で標準デーモンを戻す必要がある」印（RESTORE_STANDARD_DAEMON=1）を立てること。
def test_ensure_unrestricted_daemon_starts_and_verifies_the_mode(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    calls, env = _daemon_fakes(tmp_path)
    env["TEST_ARTIFACT_DIR"] = str(artifact_dir)
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE + 'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        "status=0\n"
        "ensure_unrestricted_daemon || status=$?\n"
        "stop_unrestricted_watchdog\n"
        'printf "status=%s\\n" "$status"\n'
        'printf "restore=%s\\n" "$RESTORE_STANDARD_DAEMON"\n',
        env=env,
    )
    assert completed.returncode == 0, completed.stderr
    fields = _fields(completed.stdout)
    assert fields["status"] == "0"
    assert fields["restore"] == "1"
    recorded = calls.read_text(encoding="utf-8")
    assert "launchctl unload" in recorded
    assert "--permission-mode unrestricted" in recorded
    assert "--dangerously-bypass-approvals" in recorded


# 【補足】起動しても unrestricted にならない場合は、失敗として報告すること（誤ったモードで E2E を走らせない）。
def test_ensure_unrestricted_daemon_fails_when_the_mode_never_appears(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    _calls, env = _daemon_fakes(tmp_path)
    env["TEST_ARTIFACT_DIR"] = str(artifact_dir)
    env["CUA_TEST_START_MODE"] = "standard"
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE + 'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        "status=0\n"
        "ensure_unrestricted_daemon || status=$?\n"
        "stop_unrestricted_watchdog\n"
        'printf "status=%s\\n" "$status"\n',
        env=env,
    )
    assert _fields(completed.stdout)["status"] == "1"
    assert "could not start its unrestricted worker daemon" in completed.stderr


# 【補足】docstring の訳: 再試行は、ワーカーがたまたまどのモードにあるかを引き継いではならない。
# 再試行前にデーモンを unrestricted で確保し直し、その後で絞り込み付きのマトリクスを実行する順序を確認する。
def test_a_targeted_retry_reclaims_the_daemon_before_running(tmp_path: Path) -> None:
    """A retry must not inherit whatever mode the worker happens to be in."""
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    calls, env = _daemon_fakes(tmp_path)
    env["TEST_ARTIFACT_DIR"] = str(artifact_dir)
    # A stub matrix keeps this test on the daemon and filter contract.
    # マトリクス実行をスタブにして、このテストの関心をデーモンと絞り込み条件の約束事だけに保つ。
    fake_repo = tmp_path / "fake-repo"
    _write_executable(
        fake_repo / "packages/cua-driver/tests/runners/macos-lume/run-rust-e2e.sh",
        """printf 'matrix lane=%s cell=%s harness=%s args=[%s]\n' \\
    "$CUA_E2E_INTERNAL_LANE" "$CUA_E2E_CELL_FILTER" "$CUA_E2E_HARNESS_FILTER" "$*" \\
    >> "$CUA_TEST_CALLS"
printf '{"cell_id":"%s","test_status":"pass"}\n' "$CUA_E2E_CELL_FILTER" \\
    > "$CUA_TEST_RESULTS_FILE"
exit 0
""",
    )
    env["TEST_FAKE_REPO"] = str(fake_repo)
    env["CUA_TEST_RESULTS_FILE"] = str(artifact_dir / "results.jsonl")
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE + 'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'REPO_ROOT="$TEST_FAKE_REPO"\n'
        'RETRY_CELL="macos-electron-drag-px-foreground"\n'
        'RETRY_HARNESS="electron"\n'
        "RETRY_ATTEMPTS=1\n"
        "status=0\n"
        "run_retry_sequence || status=$?\n"
        "stop_unrestricted_watchdog\n"
        'printf "status=%s\\n" "$status"\n',
        env=env,
    )
    assert completed.returncode == 0, completed.stderr
    assert _fields(completed.stdout)["status"] == "0"
    recorded = calls.read_text(encoding="utf-8")
    assert "--permission-mode unrestricted" in recorded
    assert (
        "matrix lane=shared cell=macos-electron-drag-px-foreground harness=electron args=[]"
        in recorded
    )
    # The daemon is claimed and verified before the retry runs.
    # 再試行の実行前にデーモンが確保され、モードが確認されていること。
    assert recorded.index("--permission-mode unrestricted") < recorded.index("matrix lane=")


# 【補足】失敗し続ける場合、指定回数（3 回）だけ試して止まり、各回の終了コードを記録すること。
def test_a_persistent_failure_exhausts_the_bounded_attempts(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    calls, env = _daemon_fakes(tmp_path)
    env["TEST_ARTIFACT_DIR"] = str(artifact_dir)
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE + 'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        'RETRY_CELL="macos-electron-drag-px-foreground"\n'
        "RETRY_ATTEMPTS=3\n"
        'run_retry_matrix() { printf "attempt\\n" >> "$CUA_TEST_CALLS"; return 1; }\n'
        "status=0\n"
        "run_retry_sequence || status=$?\n"
        "stop_unrestricted_watchdog\n"
        'printf "status=%s\\n" "$status"\n'
        'printf "codes=%s\\n" "${RETRY_EXIT_CODES[*]}"\n',
        env=env,
    )
    fields = _fields(completed.stdout)
    assert fields["status"] == "1", completed.stderr
    assert fields["codes"] == "1 1 1"
    assert calls.read_text(encoding="utf-8").count("attempt\n") == 3


# 【補足】デーモンの起動失敗も 1 回の試行として数えること。試行回数 2 でも、起動失敗の時点で打ち切る（codes は "1" のみ）。
def test_retry_records_a_daemon_start_failure_as_an_attempt() -> None:
    completed = _run(
        RUN_ALL,
        'RETRY_CELL="macos-electron-drag-px-foreground"\n'
        "RETRY_ATTEMPTS=2\n"
        "ensure_unrestricted_daemon() { return 1; }\n"
        "status=0\n"
        "run_retry_sequence || status=$?\n"
        'printf "status=%s\\n" "$status"\n'
        'printf "codes=%s\\n" "${RETRY_EXIT_CODES[*]}"\n',
    )
    fields = _fields(completed.stdout)
    assert fields["status"] == "1"
    assert fields["codes"] == "1"


# 【補足】監視役（watchdog）は、状態確認が 1 回失敗しただけではデーモンを再起動しないこと。
# 2 回目の確認で unrestricted に戻っていれば何もしない（一時的な失敗でテスト中のデーモンを止めないため）。
def test_watchdog_does_not_restart_after_one_transient_probe_failure(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    calls, env = _daemon_fakes(tmp_path, initial_mode="unrestricted")
    probe_count = tmp_path / "probe-count"
    probe_count.write_text("0\n", encoding="utf-8")
    env["CUA_TEST_PROBE_COUNT"] = str(probe_count)
    env["TEST_ARTIFACT_DIR"] = str(artifact_dir)
    _write_executable(
        Path(env["TEST_INSTALLED_BIN"]),
        """case "${1:-}" in
    status)
        count=$(cat "$CUA_TEST_PROBE_COUNT")
        count=$((count + 1))
        printf '%s\n' "$count" > "$CUA_TEST_PROBE_COUNT"
        if [ "$count" -eq 1 ]; then exit 3; fi
        printf 'permission mode: unrestricted\n'
        ;;
    stop) printf 'stop\n' >> "$CUA_TEST_CALLS" ;;
esac
exit 0
""",
    )
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE
        + 'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        "watchdog_check_once\n",
        env=env,
    )
    assert completed.returncode == 0, completed.stderr
    assert not calls.exists() or "stop" not in calls.read_text(encoding="utf-8")
    assert probe_count.read_text(encoding="utf-8").strip() == "2"


# 【補足】終了時の trap（シェルの終了フック。Java の finally に近い）が、成功でも失敗でも標準デーモンを
# 復元（stop → launchctl load）し、かつ本来の終了コードを変えないこと。
@pytest.mark.parametrize("body_status", [0, 7], ids=["success", "failure"])
def test_the_trap_restores_the_standard_daemon_and_keeps_the_status(
    tmp_path: Path, body_status: int
) -> None:
    calls, env = _daemon_fakes(tmp_path, initial_mode="unrestricted")
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE + "RESTORE_STANDARD_DAEMON=1\n"
        "install_daemon_restore_traps\n"
        'exit "$TEST_BODY_STATUS"\n',
        env={**env, "TEST_BODY_STATUS": str(body_status)},
    )
    assert completed.returncode == body_status, completed.stderr
    recorded = calls.read_text(encoding="utf-8")
    assert "stop" in recorded
    assert "launchctl load" in recorded


# 【補足】SIGTERM で中断されても復元し、シグナル由来の終了コード 143（128+15）を保つこと。
def test_sigterm_restores_standard_daemon_and_preserves_signal_status(tmp_path: Path) -> None:
    calls, env = _daemon_fakes(tmp_path, initial_mode="unrestricted")
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE
        + "RESTORE_STANDARD_DAEMON=1\n"
        "install_daemon_restore_traps\n"
        "kill -TERM $$\n",
        env=env,
    )
    assert completed.returncode == 143, completed.stderr
    recorded = calls.read_text(encoding="utf-8")
    assert "stop" in recorded
    assert "launchctl load" in recorded


# 【補足】SIGHUP（ログアウトなどで端末が切れた）で GUI セッションが無い場合は、launchctl load をせず、
# 「次回 GUI ログイン時まで復元を延期した」旨の印ファイルを残すこと。終了コードは 129（128+1）。
def test_sighup_defers_standard_daemon_until_the_next_gui_login(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    plist = tmp_path / "com.qwencode.qwen-cua-driver-local.plist"
    plist.write_text("launch agent", encoding="utf-8")
    calls, env = _daemon_fakes(tmp_path, initial_mode="unrestricted")
    env.update(
        {
            "CUA_TEST_GUI_UNAVAILABLE": "1",
            "TEST_ARTIFACT_DIR": str(artifact_dir),
            "TEST_LOCAL_PLIST": str(plist),
        }
    )
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE
        + 'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\n'
        + 'LOCAL_PLIST="$TEST_LOCAL_PLIST"\n'
        + "RESTORE_STANDARD_DAEMON=1\n"
        + "install_daemon_restore_traps\n"
        + "kill -HUP $$\n",
        env=env,
    )
    assert completed.returncode == 129, completed.stderr
    recorded = calls.read_text(encoding="utf-8")
    assert "launchctl print" in recorded
    assert "launchctl load" not in recorded
    marker = artifact_dir / "standard-daemon-restore-deferred.txt"
    assert marker.read_text(encoding="utf-8") == (
        "status=deferred-until-next-gui-login\nexit_status=129\n"
    )


# 【補足】復元後も unrestricted のまま（復元失敗）なら、テスト自体が成功でも全体を失敗（1）にすること。
# 承認不要モードのデーモンが残るのは安全上問題なので見逃さない。
def test_a_failed_restoration_fails_an_otherwise_green_run(tmp_path: Path) -> None:
    _calls, env = _daemon_fakes(tmp_path, initial_mode="unrestricted")
    env["CUA_TEST_LOAD_MODE"] = "unrestricted"
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE
        + "RESTORE_STANDARD_DAEMON=1\ninstall_daemon_restore_traps\nexit 0\n",
        env=env,
    )
    assert completed.returncode == 1
    assert "could not restore its standard autostart daemon" in completed.stderr


# 【補足】デーモンを確保していない（RESTORE_STANDARD_DAEMON=0）なら、trap は何も触らないこと。
def test_the_trap_leaves_an_unclaimed_daemon_alone(tmp_path: Path) -> None:
    calls, env = _daemon_fakes(tmp_path)
    completed = _run(
        RUN_ALL,
        INSTALLED_BIN_PRELUDE
        + "RESTORE_STANDARD_DAEMON=0\ninstall_daemon_restore_traps\nexit 4\n",
        env=env,
    )
    assert completed.returncode == 4
    assert not calls.exists() or "launchctl load" not in calls.read_text(encoding="utf-8")


# --------------------------------------------------------------------------
# Machine-readable failure record produced by the matrix runner
# マトリクス実行側（run-rust-e2e.sh）が作る、機械可読な失敗記録
# --------------------------------------------------------------------------


# 【補足】失敗記録に、絞り込み条件・失敗レーン・録画の不備・事前チェック／レポート検証の失敗が別々の項目として
# 記録され、failure_count がそれらの合計（レーン 1 + 録画 1 + 手動加算 1 = 3）になることを確認する。
# run-all.sh 側の再試行判定は、この項目分けを頼りに「セル単独の失敗か」を判断する。
@requires_jq
def test_failure_record_separates_cells_lanes_videos_and_preflight(tmp_path: Path) -> None:
    record_file = tmp_path / "failures.json"
    completed = _run(
        RUN_RUST_E2E,
        'SUITE=shared\nCUA_E2E_CELL_FILTER="macos-electron-drag-px-foreground"\n'
        'CUA_E2E_HARNESS_FILTER="electron"\n'
        "note_lane_failure shared-app-matrix\n"
        "note_video_failure orphan:recordings/x/recording.mp4\n"
        "REPORT_FAILED=1\n"
        "FAILURE_COUNT=$((FAILURE_COUNT + 1))\n"
        'write_failure_record "$RECORD_FILE"\n',
        env={"RECORD_FILE": str(record_file)},
    )
    assert completed.returncode == 0, completed.stderr
    record = json.loads(record_file.read_text(encoding="utf-8"))
    assert record["schema"] == "cua-driver/e2e-failures@v1"
    assert record["suite"] == "shared"
    assert record["filters"] == {
        "cell": "macos-electron-drag-px-foreground",
        "harness": "electron",
    }
    assert record["lanes"] == ["shared-app-matrix"]
    assert record["video_failures"] == ["orphan:recordings/x/recording.mp4"]
    assert record["preflight_failed"] is False
    assert record["report_failed"] is True
    assert record["failure_count"] == 3


# 【補足】全部成功でも空の失敗記録を必ず書くこと（記録が無い＝不明、と区別するため）。
@requires_jq
def test_a_green_run_writes_an_empty_failure_record(tmp_path: Path) -> None:
    record_file = tmp_path / "failures.json"
    completed = _run(
        RUN_RUST_E2E,
        'write_failure_record "$RECORD_FILE"',
        env={"RECORD_FILE": str(record_file)},
    )
    assert completed.returncode == 0, completed.stderr
    record = json.loads(record_file.read_text(encoding="utf-8"))
    assert record["failure_count"] == 0
    assert record["lanes"] == []
    assert record["video_failures"] == []
    assert record["preflight_failed"] is False
    assert record["report_failed"] is False


# 【補足】run_test でレーンを実行すると、失敗したレーンだけが FAILED_LANES に入り、
# 成功・失敗どちらのレーンもログファイルが残ることを確認する。
def test_lane_bookkeeping_records_only_failing_lanes(tmp_path: Path) -> None:
    artifact_dir = tmp_path / "artifacts"
    artifact_dir.mkdir()
    completed = _run(
        RUN_RUST_E2E,
        'ARTIFACT_DIR="$TEST_ARTIFACT_DIR"\nRUST_ROOT="$TEST_ARTIFACT_DIR"\n'
        "run_test green true\n"
        "run_test red false\n"
        'printf "count=%s\\n" "$FAILURE_COUNT"\n'
        'printf "lanes=%s\\n" "${FAILED_LANES[*]}"\n',
        env={"TEST_ARTIFACT_DIR": str(artifact_dir)},
    )
    assert completed.returncode == 0, completed.stderr
    fields = _fields(completed.stdout)
    assert fields["count"] == "1"
    assert fields["lanes"] == "red"
    assert (artifact_dir / "green.log").exists()
    assert (artifact_dir / "red.log").exists()
