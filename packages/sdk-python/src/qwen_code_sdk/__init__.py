"""qwen_code_sdk package exports."""

# 【補足】このファイルの役割:
# Python SDK パッケージ qwen_code_sdk の公開窓口
# (Java でいう公開 API をまとめたファサード)。
# 利用者は `from qwen_code_sdk import query, query_sync,
# QueryOptions` のようにここから import する。
# 実体は各モジュールにある:
#   query.py(非同期 API: query()/Query)、sync_query.py(同期 API: SyncQuery)、
#   transport.py(qwen CLI の子プロセス起動と stdin/stdout
#   通信)、protocol.py(メッセージ型と判定関数)、
#   types.py(オプション・権限の型)、validation.py(オプション検証)、errors.py(例外階層)。
# SDK は qwen CLI を子プロセスとして起動し、
# stream-json(JSON Lines)でやり取りする薄いラッパー。

from __future__ import annotations

from collections.abc import AsyncIterable, Iterable, Mapping
from typing import Any

from .errors import (
    AbortError,
    ControlRequestTimeoutError,
    ProcessExitError,
    QwenSDKError,
    ValidationError,
)
from .protocol import (
    APIAssistantMessage,
    APIUserMessage,
    ContentBlock,
    SDKAssistantMessage,
    SDKMessage,
    SDKPartialAssistantMessage,
    SDKResultMessage,
    SDKSystemMessage,
    SDKUserMessage,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    Usage,
    is_control_cancel,
    is_control_request,
    is_control_response,
    is_sdk_assistant_message,
    is_sdk_partial_assistant_message,
    is_sdk_result_message,
    is_sdk_system_message,
    is_sdk_user_message,
)
from .query import Query, query
from .sync_query import SyncQuery
from .types import (
    AuthType,
    CanUseTool,
    CanUseToolContext,
    Effort,
    EffortOverride,
    EffortStatus,
    PermissionAllowResult,
    PermissionDenyResult,
    PermissionMode,
    PermissionResult,
    PermissionSuggestion,
    QueryOptions,
    QueryOptionsDict,
    TimeoutOptions,
    TimeoutOptionsDict,
)


# 【補足】同期(ブロッキング)版の query。asyncio
# を使わない通常のスクリプトから使うための入口で、
# 内部では SyncQuery が専用スレッドでイベントループを回し、
# 非同期の Query を包んでいる(sync_query.py 参照)。
# 戻り値の SyncQuery は `for message in query_sync(...)`
# のように通常のイテレーターとして使える。
def query_sync(
    prompt: str | Iterable[SDKUserMessage] | AsyncIterable[SDKUserMessage],
    options: QueryOptions | QueryOptionsDict | Mapping[str, Any] | None = None,
) -> SyncQuery:
    return SyncQuery(prompt=prompt, options=options)


# 【補足】__all__ は `from qwen_code_sdk import *` で公開される名前の一覧。
# Java の public 修飾子のような強制力はないが、
# 「公開 API はこれ」という宣言として機能する。
__all__ = [
    "APIAssistantMessage",
    "APIUserMessage",
    "AbortError",
    "AuthType",
    "CanUseTool",
    "CanUseToolContext",
    "ContentBlock",
    "ControlRequestTimeoutError",
    "Effort",
    "EffortOverride",
    "EffortStatus",
    "PermissionAllowResult",
    "PermissionDenyResult",
    "PermissionMode",
    "PermissionResult",
    "PermissionSuggestion",
    "ProcessExitError",
    "Query",
    "QueryOptions",
    "QueryOptionsDict",
    "QwenSDKError",
    "SDKAssistantMessage",
    "SDKMessage",
    "SDKPartialAssistantMessage",
    "SDKResultMessage",
    "SDKSystemMessage",
    "SDKUserMessage",
    "SyncQuery",
    "TextBlock",
    "ThinkingBlock",
    "TimeoutOptions",
    "TimeoutOptionsDict",
    "ToolResultBlock",
    "ToolUseBlock",
    "Usage",
    "ValidationError",
    "is_control_cancel",
    "is_control_request",
    "is_control_response",
    "is_sdk_assistant_message",
    "is_sdk_partial_assistant_message",
    "is_sdk_result_message",
    "is_sdk_system_message",
    "is_sdk_user_message",
    "query",
    "query_sync",
]
