"""Subprocess wrapper for cua-driver binary with stdio passthrough."""

# 【補足】このファイルの役割: Python パッケージ（pip でインストールする cua-driver）に同梱された
# Rust 製ネイティブバイナリ qwen-cua-driver を、子プロセス（subprocess）として起動する薄いラッパー。
# - モジュール docstring の訳: 「cua-driver バイナリを、標準入出力をそのまま引き継いで起動するラッパー」。
# - 主な呼び出し元: cua_driver/__main__.py（`python -m cua_driver ...`）と __init__.py の公開 API
#   （get_binary_path / run_cua_driver）。README では run_cua_driver(["mcp"]) で MCP サーバーとして起動する例がある。
# - 実際の処理（デスクトップ操作、MCP、同意確認など）はすべて Rust バイナリ側が担い、
#   この Python 側は「バイナリの場所を探す」「環境変数を 1 つ足す」「stdio を渡して終了コードを返す」だけを行う。
import os
import subprocess
import sys
from pathlib import Path
from typing import IO, Any, Optional


def _stdio_with_fileno(stream: Optional[IO[Any]]) -> Optional[IO[Any]]:
    """Keep a Python stream only when subprocess can use its descriptor."""
    # 日本語訳: subprocess が実際にファイルディスクリプタ（fd）を使える場合だけ、その Python ストリームを残す。
    # 【補足】subprocess.run(stdin=...) に渡すストリームは本物の OS レベル fd を持っている必要がある。
    # Jupyter や pytest のキャプチャ、IDE の埋め込みコンソールなどでは sys.stdout が fileno() を
    # 持たない（例外になる）、あるいは閉じた fd を返すことがある。そのまま渡すと subprocess が失敗するため、
    # 使えない場合は None を返す。None を渡すと「親プロセスの fd をそのまま継承する」既定動作になる。
    # os.fstat() は fd が本当に開いているかを確かめるための呼び出し（戻り値は使わない）。
    if stream is None:
        return None
    try:
        descriptor = stream.fileno()
        if not isinstance(descriptor, int) or descriptor < 0:
            return None
        os.fstat(descriptor)
    except (AttributeError, OSError, OverflowError, TypeError, ValueError):
        return None
    return stream


def get_binary_path() -> Path:
    """Get the path to the bundled cua-driver binary.

    Returns:
        Path to the cua-driver executable.

    Raises:
        FileNotFoundError: If the binary is not found in the package.
    """
    # 日本語訳（docstring）: 同梱された cua-driver バイナリのパスを取得する。
    #   戻り値: cua-driver 実行ファイルへのパス。
    #   例外: パッケージ内にバイナリが見つからない場合は FileNotFoundError。
    # Binary is bundled in the package at: cua_driver/bin/qwen-cua-driver[.exe]
    # 日本語訳: バイナリはパッケージ内の cua_driver/bin/qwen-cua-driver[.exe] に同梱されている。
    # 【補足】Path(__file__).parent はこの wrapper.py があるディレクトリ（= cua_driver パッケージ）。
    # Windows のみ実行ファイル名に .exe が付く。プラットフォーム別の wheel を作るビルド時に配置される【推測】。
    package_dir = Path(__file__).parent

    if sys.platform == "win32":
        binary_name = "qwen-cua-driver.exe"
    else:
        binary_name = "qwen-cua-driver"

    binary_path = package_dir / "bin" / binary_name

    if not binary_path.exists():
        raise FileNotFoundError(
            f"cua-driver binary not found at {binary_path}. "
            f"This package may not have been built correctly for {sys.platform}."
        )

    # Ensure binary is executable on Unix
    # 日本語訳: Unix 系ではバイナリに実行権限を付けておく。
    # 【補足】wheel の展開時に実行ビット（x 権限）が失われることがあるため、毎回 0o755（rwxr-xr-x）に設定し直す。
    # これがないと「Permission denied」で起動できない場合がある。
    if sys.platform != "win32":
        os.chmod(binary_path, 0o755)

    return binary_path


def run_cua_driver(args: Optional[list[str]] = None) -> int:
    """Execute cua-driver binary with stdio passthrough.

    Args:
        args: Command-line arguments to pass to cua-driver.
              If None, uses sys.argv[1:].

    Returns:
        Exit code from the cua-driver process.
    """
    # 日本語訳（docstring）: 標準入出力をそのまま引き継いで cua-driver バイナリを実行する。
    #   引数 args: cua-driver に渡すコマンドライン引数。None の場合は sys.argv[1:]（自分自身に渡された引数）を使う。
    #   戻り値: cua-driver プロセスの終了コード。
    # 【補足】処理の流れ:
    #   1. 引数が無ければ Python 側が受け取った CLI 引数をそのまま転送する
    #   2. get_binary_path() でバイナリを特定する。これは try の外なので、バイナリが無い場合の
    #      FileNotFoundError は終了コード 1 に変換されず、呼び出し元へそのまま伝わる点に注意
    #   3. 環境変数に「Python パッケージ経由のインストール」であることを示す印を足す
    #   4. stdio を継承して同期実行し、終了コードを返す
    if args is None:
        args = sys.argv[1:]

    binary_path = get_binary_path()

    # Let the binary's consent-aware first-run registration distinguish a
    # bundled Python installation from an installer-script installation. Do
    # not overwrite an explicit bounded channel inherited from `update` or a
    # test harness. The Rust binary owns validation, consent, identity, and
    # per-version deduplication.
    # 日本語訳: 初回起動時の登録処理（ユーザー同意を前提とした処理）がバイナリ側にあり、そこで
    # 「同梱 Python パッケージとしてのインストール」と「インストーラースクリプトによるインストール」を
    # 区別できるようにする。ただし `update` コマンドやテストハーネスから明示的に渡された
    # チャネル値（許可された値の範囲内のもの）は上書きしない。値の検証、同意確認、識別子の管理、
    # バージョンごとの重複排除はすべて Rust バイナリ側の責務。
    # 【補足】setdefault は「キーが未設定のときだけ値を入れる」ので、既存の CUA_DRIVER_INSTALL_CHANNEL は尊重される。
    # os.environ.copy() で複製してから変更するため、この Python プロセス自身の環境変数は変わらない。
    child_env = os.environ.copy()
    child_env.setdefault("CUA_DRIVER_INSTALL_CHANNEL", "python_package")

    try:
        # Run with direct stdio inheritance - no buffering, no capturing
        # 日本語訳: 標準入出力を直接継承して実行する（バッファリングもキャプチャもしない）。
        # 【補足】capture_output を使わないので、MCP サーバーとして起動した場合も JSON-RPC のやり取りが
        # 親（例えば MCP クライアント）とバイナリの間で直接流れる。subprocess.run は子プロセス終了まで待つ同期呼び出し。
        result = subprocess.run(
            [str(binary_path), *args],
            stdin=_stdio_with_fileno(sys.stdin),
            stdout=_stdio_with_fileno(sys.stdout),
            stderr=_stdio_with_fileno(sys.stderr),
            env=child_env,
        )
        return result.returncode
    except KeyboardInterrupt:
        # Standard SIGINT exit code
        # 日本語訳: SIGINT（Ctrl+C）による終了時の標準的な終了コード（128 + シグナル番号 2 = 130）。
        # 【補足】Ctrl+C は子プロセスにも届くので、子の終了は子に任せ、Python 側はトレースバックを出さずに 130 を返す。
        return 130
    except Exception as e:
        print(f"Error executing cua-driver: {e}", file=sys.stderr)
        return 1
