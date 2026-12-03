"""Tests for the cua-driver Python wrapper."""
# （上の docstring の訳）cua-driver の Python ラッパーのテスト。
# 【補足】このファイルの役割: src/cua_driver/wrapper.py のテスト（pytest）。wrapper.py は wheel に同梱された
# `qwen-cua-driver` 実行ファイルの場所を探し（get_binary_path）、引数・標準入出力・環境変数を引き継いで
# 子プロセスとして起動し、その終了コードを返す（run_cua_driver）。pip でインストールしたコマンドの入口になる。
# 前半 3 つは実際の実行ファイルが必要（無ければスキップ）、後半は subprocess.run をモックして引数の渡し方だけを検証する。

import importlib.util
import io
import os
import sys
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest


# 【補足】パッケージ全体（ネイティブライブラリを読み込む __init__.py）を import せずに、wrapper.py だけを
# ファイルパスから単独で読み込む。ネイティブライブラリが無い環境でもラッパーをテストできるようにするため。
def load_wrapper_module() -> Any:
    module_path = Path(__file__).resolve().parents[1] / "src/cua_driver/wrapper.py"
    spec = importlib.util.spec_from_file_location("cua_driver_wrapper", module_path)
    assert spec is not None
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def test_get_binary_path():
    """Test that get_binary_path returns a valid path."""
    # （上の docstring の訳）get_binary_path が有効なパスを返すことを確認する。
    get_binary_path = load_wrapper_module().get_binary_path

    # This will raise FileNotFoundError if binary doesn't exist
    # In CI, we need to build the package first for this to pass
    #
    # 日本語
    # 実行ファイルが存在しない場合、ここで FileNotFoundError が発生する。
    # CI では、このテストを通すために先にパッケージをビルドしておく必要がある。
    try:
        binary_path = get_binary_path()
        assert binary_path.exists()
        assert binary_path.name in ("qwen-cua-driver", "qwen-cua-driver.exe")
    except FileNotFoundError:
        # Expected in development without building
        # （上の行の訳）ビルドしていない開発環境では想定どおりの状況なのでスキップする。
        pytest.skip("Binary not bundled yet (run build_wheel.py first)")


def test_run_cua_driver_version(monkeypatch):
    """Test running cua-driver --version through the wrapper."""
    # （上の docstring の訳）ラッパー経由で cua-driver --version を実行できることを確認する。
    wrapper = load_wrapper_module()
    get_binary_path = wrapper.get_binary_path
    run_cua_driver = wrapper.run_cua_driver

    try:
        binary_path = get_binary_path()
    except FileNotFoundError:
        pytest.skip("Binary not bundled yet")

    # Run with --version
    # （上の行の訳）--version 付きで実行する。終了コード 0（正常終了）を期待。
    exit_code = run_cua_driver(["--version"])
    assert exit_code == 0


def test_wrapper_preserves_exit_code():
    """Test that the wrapper preserves the binary's exit code."""
    # （上の docstring の訳）ラッパーが実行ファイルの終了コードをそのまま返すことを確認する。
    wrapper = load_wrapper_module()
    get_binary_path = wrapper.get_binary_path
    run_cua_driver = wrapper.run_cua_driver

    try:
        binary_path = get_binary_path()
    except FileNotFoundError:
        pytest.skip("Binary not bundled yet")

    # Invalid command should return non-zero
    # （上の行の訳）不正なコマンドは 0 以外の終了コードを返すはず。
    exit_code = run_cua_driver(["--this-flag-does-not-exist"])
    assert exit_code != 0


def test_subprocess_args(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Test that subprocess is called with correct arguments."""
    # （上の docstring の訳）subprocess が正しい引数で呼ばれることを確認する。
    # 【補足】monkeypatch で get_binary_path と subprocess.run を差し替え、sys.stdin/stdout/stderr を
    # 実ファイルにすり替える。そのうえで、子プロセスに「実行ファイル＋引数」「親と同じ標準入出力」が渡され、
    # 環境変数 CUA_DRIVER_INSTALL_CHANNEL=python_package（どの経路でインストールされたかの識別子）が
    # 付与されることを確認する。call_args[0] は位置引数、call_args[1] はキーワード引数。
    wrapper = load_wrapper_module()
    mock_binary = Path("/fake/path/cua-driver")
    mock_run = Mock(return_value=Mock(returncode=0))
    monkeypatch.setattr(wrapper, "get_binary_path", Mock(return_value=mock_binary))
    monkeypatch.setattr(wrapper.subprocess, "run", mock_run)

    stdin_path = tmp_path / "stdin"
    stdin_path.write_text("")
    with (
        stdin_path.open() as stdin,
        (tmp_path / "stdout").open("w") as stdout,
        (tmp_path / "stderr").open("w") as stderr,
    ):
        monkeypatch.setattr(sys, "stdin", stdin)
        monkeypatch.setattr(sys, "stdout", stdout)
        monkeypatch.setattr(sys, "stderr", stderr)

        wrapper.run_cua_driver(["mcp", "--help"])

        mock_run.assert_called_once()
        call_args = mock_run.call_args
        assert call_args[0][0] == [str(mock_binary), "mcp", "--help"]
        assert call_args[1]["stdin"] is stdin
        assert call_args[1]["stdout"] is stdout
        assert call_args[1]["stderr"] is stderr
        assert call_args[1]["env"]["CUA_DRIVER_INSTALL_CHANNEL"] == "python_package"


@pytest.mark.parametrize("stream_name", ["stdin", "stdout", "stderr"])
def test_subprocess_falls_back_for_fileno_less_stdio(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, stream_name: str
) -> None:
    """A captured stream falls back without changing usable descriptors."""
    # （上の docstring の訳）キャプチャ済みのストリームはフォールバックし、使える記述子（descriptor）は変更しない。
    # 【補足】pytest のキャプチャや io.StringIO などは OS のファイル記述子（fileno）を持たないため、
    # そのまま subprocess に渡すとエラーになる。そうしたストリームだけ既定の扱いに切り替え、
    # 子プロセス（ここでは Python 自身に `-c pass` を実行させる）が正常終了することを確認する。
    # parametrize で stdin / stdout / stderr のそれぞれを StringIO にした 3 パターンを試す。
    wrapper = load_wrapper_module()
    monkeypatch.setattr(wrapper, "get_binary_path", Mock(return_value=Path(sys.executable)))

    stdin_path = tmp_path / "stdin"
    stdin_path.write_text("")
    with (
        stdin_path.open() as stdin,
        (tmp_path / "stdout").open("w") as stdout,
        (tmp_path / "stderr").open("w") as stderr,
    ):
        streams = {"stdin": stdin, "stdout": stdout, "stderr": stderr}
        streams[stream_name] = io.StringIO()
        for name, stream in streams.items():
            monkeypatch.setattr(sys, name, stream)

        exit_code = wrapper.run_cua_driver(["-c", "pass"])

        assert exit_code == 0


@pytest.mark.parametrize("descriptor", [None, -1, "1"])
def test_stdio_falls_back_for_invalid_fileno(descriptor: object) -> None:
    """A non-descriptor fileno result is not forwarded to subprocess."""
    # （上の docstring の訳）記述子として不正な fileno の結果（None・負数・文字列）は subprocess に渡さない。
    wrapper = load_wrapper_module()
    stream = Mock()
    stream.fileno.return_value = descriptor

    assert wrapper._stdio_with_fileno(stream) is None


def test_subprocess_preserves_exact_exit_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The stdio fallback does not change the child's exit-code contract."""
    # （上の docstring の訳）標準入出力のフォールバックは、子プロセスの終了コードの扱い（契約）を変えない。
    wrapper = load_wrapper_module()
    monkeypatch.setattr(
        wrapper, "get_binary_path", Mock(return_value=Path("/fake/path/cua-driver"))
    )
    monkeypatch.setattr(wrapper.subprocess, "run", Mock(return_value=Mock(returncode=42)))

    assert wrapper.run_cua_driver(["--version"]) == 42


def test_subprocess_preserves_explicit_install_channel(monkeypatch):
    """An update/install caller's bounded channel takes precedence."""
    # （上の docstring の訳）更新・インストール処理から呼ばれた場合は、呼び出し元が設定した値（許可された値の範囲内）を優先する。
    # 【補足】親プロセスで既に CUA_DRIVER_INSTALL_CHANNEL が設定されていれば上書きせず、
    # かつ親自身の os.environ も書き換えない（子プロセス用の環境変数はコピーして作る）ことを確認する。
    wrapper = load_wrapper_module()
    mock_get_binary = Mock(return_value=Path("/fake/path/cua-driver"))
    mock_run = Mock(return_value=Mock(returncode=0))
    monkeypatch.setattr(wrapper, "get_binary_path", mock_get_binary)
    monkeypatch.setattr(wrapper.subprocess, "run", mock_run)

    monkeypatch.setenv("CUA_DRIVER_INSTALL_CHANNEL", "update_apply")

    wrapper.run_cua_driver(["--version"])

    child_env = mock_run.call_args.kwargs["env"]
    assert child_env["CUA_DRIVER_INSTALL_CHANNEL"] == "update_apply"
    assert os.environ["CUA_DRIVER_INSTALL_CHANNEL"] == "update_apply"


def test_keyboard_interrupt_handling(monkeypatch):
    """Test that KeyboardInterrupt returns exit code 130."""
    # （上の docstring の訳）KeyboardInterrupt（Ctrl+C）で終了コード 130 を返すことを確認する。
    # 【補足】130 = 128 + SIGINT(2) で、シェルの慣習的な「Ctrl+C で中断された」終了コード。
    # スタックトレースを出さずにこのコードで終われば、呼び出し元のシェルやスクリプトが中断を正しく判別できる。
    wrapper = load_wrapper_module()

    mock_binary = Path("/fake/path/cua-driver")
    monkeypatch.setattr(wrapper, "get_binary_path", Mock(return_value=mock_binary))
    monkeypatch.setattr(wrapper.subprocess, "run", Mock(side_effect=KeyboardInterrupt()))

    exit_code = wrapper.run_cua_driver(["mcp"])
    assert exit_code == 130
