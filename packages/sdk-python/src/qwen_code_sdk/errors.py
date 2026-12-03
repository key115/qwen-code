"""Error types for qwen_code_sdk."""

# 【補足】このファイルの役割:
# SDK が送出する例外の階層を定義する。すべて QwenSDKError を継承するので、
# 利用者は `except QwenSDKError:` で SDK 由来のエラーをまと
# めて捕捉できる(Java の独自例外の基底クラスと同じ考え方)。
# 主な送出元: ValidationError は validation.py、
# ControlRequestTimeoutError / AbortError は query.py、
# ProcessExitError は transport.py(CLI 子プロセスの異常終了時)。

from __future__ import annotations


# (docstring の訳) SDK のすべての失敗に共通する基底例外。
class QwenSDKError(Exception):
    """Base error for all SDK failures."""


# (docstring の訳) クエリオプション(QueryOptions)が不正なとき
# に送出される。CLI を起動する前に検出される。
class ValidationError(QwenSDKError):
    """Raised when query options are invalid."""


# (docstring の訳) 呼び出し側(abort 操作)またはトランスポート(子プロセス
# との通信路)によって処理が中断されたときに送出される。
class AbortError(QwenSDKError):
    """Raised when an operation is aborted by caller or transport."""


# (docstring の訳) qwen CLI が 0 以外の終了コード、
# またはシグナルで終了したときに送出される。
# 【補足】exit_code に終了コードを保持する
# (シグナル終了などで取得できない場合は None)。
class ProcessExitError(QwenSDKError):
    """Raised when qwen CLI exits with non-zero status or signal."""

    def __init__(self, message: str, exit_code: int | None = None) -> None:
        super().__init__(message)
        self.exit_code = exit_code


# (docstring の訳) 制御リクエスト(control request: initialize
# や権限モード変更など、CLI への管理用要求)が
# 応答待ちでタイムアウトしたときに送出される。
# タイムアウト値は TimeoutOptions で設定する。
class ControlRequestTimeoutError(QwenSDKError):
    """Raised when a control request times out waiting for response."""
