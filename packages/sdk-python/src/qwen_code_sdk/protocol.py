"""Protocol message types and helpers for qwen stream-json."""

# 【補足】このファイルの役割:
# qwen CLI と SDK が stdin/stdout で交換する stream-json
# プロトコルのメッセージ型と、型判定関数を定義する。
# TypedDict は「決まったキーを持つ dict」の型注釈で、
# 実行時は普通の dict のまま(Java のクラスとは違い、
# インスタンス化やフィールド検証は行われない。型チェッカー mypy/pyright 用の情報)。
# NotRequired は「省略可能なキー」、Literal["x"] は「値が文字列 "x" に固定」を意味する。
# メッセージは大きく 2 種類:
#   1. SDKMessage: 会話の中身(user / assistant / system
#      / result / stream_event)。利用者に渡される。
#   2. ControlMessage: 制御用(control_request /
#      control_response / control_cancel_request)。
#      query.py の Query が内部で処理し、利用者には渡さない。
# TypeScript 版 SDK(packages/sdk-typescript)の型定義と対応している。

from __future__ import annotations

from typing import Any, Literal, TypeAlias, TypeGuard

from typing_extensions import NotRequired, TypedDict

from .types import PermissionMode, PermissionSuggestion


# 【補足】コンテンツブロックに付く付加情報(type と value の組)。
class Annotation(TypedDict):
    type: str
    value: str


# 【補足】LLM 呼び出しのトークン使用量。input/output
# は必須、キャッシュ関連と合計は省略され得る。
class Usage(TypedDict):
    input_tokens: int
    output_tokens: int
    cache_creation_input_tokens: NotRequired[int]
    cache_read_input_tokens: NotRequired[int]
    total_tokens: NotRequired[int]


# 【補足】result メッセージで使う拡張版の使用量。
# total=False なので追加キーはすべて省略可能。
class ExtendedUsage(Usage, total=False):
    server_tool_use: dict[str, int]
    service_tier: str
    cache_creation: dict[str, int]


# 【補足】権限チェックで実行を拒否されたツール呼び出しの
# 記録。result メッセージの permission_denials に並ぶ。
class CLIPermissionDenial(TypedDict):
    tool_name: str
    tool_use_id: str
    tool_input: Any


# 【補足】以下 4 つはメッセージ本文(content)を構成す
# るブロック型(Anthropic Messages API 形式に準拠)。
#   TextBlock: 通常のテキスト / ThinkingBlock: モデルの思考過程(reasoning)
#   ToolUseBlock: モデルからのツール呼び出し要求(id で ToolResultBlock と対応付ける)
#   ToolResultBlock: ツール実行結果(tool_use_id で対応する ToolUseBlock を指す)
class TextBlock(TypedDict):
    type: Literal["text"]
    text: str
    annotations: NotRequired[list[Annotation]]


class ThinkingBlock(TypedDict):
    type: Literal["thinking"]
    thinking: str
    signature: NotRequired[str]
    annotations: NotRequired[list[Annotation]]


class ToolUseBlock(TypedDict):
    type: Literal["tool_use"]
    id: str
    name: str
    input: Any
    annotations: NotRequired[list[Annotation]]


class ToolResultBlock(TypedDict):
    type: Literal["tool_result"]
    tool_use_id: str
    content: NotRequired[str | list[ContentBlock]]
    is_error: NotRequired[bool]
    annotations: NotRequired[list[Annotation]]


# 【補足】ユニオン型(A | B)。content の各要素は 4 種類
# のいずれかで、"type" キーの値で見分ける(判別共用体)。
ContentBlock: TypeAlias = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock


# 【補足】LLM API 形式のユーザー発話。content は文字列だけでもブロックのリストでもよい。
class APIUserMessage(TypedDict):
    role: Literal["user"]
    content: str | list[ContentBlock]


# 【補足】LLM API 形式のアシスタント応答。
# stop_reason は生成停止理由(end_turn、tool_use など)。
class APIAssistantMessage(TypedDict):
    role: Literal["assistant"]
    content: list[ContentBlock]
    id: NotRequired[str]
    type: NotRequired[Literal["message"]]
    model: NotRequired[str]
    stop_reason: NotRequired[str | None]
    usage: NotRequired[Usage]


# 【補足】SDK レベルのユーザーメッセージ。
# 利用者が CLI に送る入力(ストリーミング入力時)にも、
# CLI から返るツール結果メッセージにも使われる。parent_tool_use_id
# はサブエージェント内の発話なら親のツール呼び出し ID。
class SDKUserMessage(TypedDict):
    type: Literal["user"]
    session_id: str
    message: APIUserMessage
    parent_tool_use_id: str | None
    uuid: NotRequired[str]
    options: NotRequired[dict[str, Any]]


# 【補足】SDK レベルのアシスタントメッセージ。
# 1 回の LLM 応答が完成した時点で CLI から届く。
class SDKAssistantMessage(TypedDict):
    type: Literal["assistant"]
    uuid: str
    session_id: str
    message: APIAssistantMessage
    parent_tool_use_id: str | None


# 【補足】MCP(Model Context Protocol)サーバーの接続状態(名前と status)。
class MCPServerState(TypedDict):
    name: str
    status: str


# 【補足】system メッセージ。subtype で種類を区別し、代表例はセッション開始時の "init"
# (使用可能なツール一覧、MCP サーバー状態、
# モデル名、権限モードなどの環境情報を通知する)。
class SDKSystemMessage(TypedDict):
    type: Literal["system"]
    subtype: str
    uuid: str
    session_id: str
    data: NotRequired[Any]
    cwd: NotRequired[str]
    tools: NotRequired[list[str]]
    mcp_servers: NotRequired[list[MCPServerState]]
    model: NotRequired[str]
    permission_mode: NotRequired[str]
    slash_commands: NotRequired[list[str]]
    qwen_code_version: NotRequired[str]
    output_style: NotRequired[str]
    agents: NotRequired[list[str]]
    skills: NotRequired[list[str]]
    capabilities: NotRequired[dict[str, Any]]


# 【補足】result メッセージ(成功版)。
# 1 回のクエリ(ターン群)の終了を表し、最終回答 result、
# 所要時間、ターン数、トークン使用量を持つ。
# これを受け取ったら会話が一区切りついたと判断できる。
class SDKResultMessageSuccess(TypedDict):
    type: Literal["result"]
    subtype: Literal["success"]
    uuid: str
    session_id: str
    is_error: Literal[False]
    duration_ms: int
    duration_api_ms: int
    num_turns: int
    result: str
    usage: ExtendedUsage
    permission_denials: list[CLIPermissionDenial]


# 【補足】result メッセージ(エラー版)の error フィールドの中身。
class ResultErrorObject(TypedDict):
    message: str
    type: NotRequired[str]


# 【補足】result メッセージ(エラー版)。
# 最大ターン数到達(error_max_turns)または実行中のエラー
# (error_during_execution)で終わった場合。is_error が
# True に固定されるので、is_error で成功版と区別できる。
class SDKResultMessageError(TypedDict):
    type: Literal["result"]
    subtype: Literal["error_max_turns", "error_during_execution"]
    uuid: str
    session_id: str
    is_error: Literal[True]
    duration_ms: int
    duration_api_ms: int
    num_turns: int
    usage: ExtendedUsage
    permission_denials: list[CLIPermissionDenial]
    error: NotRequired[ResultErrorObject]


SDKResultMessage: TypeAlias = SDKResultMessageSuccess | SDKResultMessageError


# 【補足】以下はストリーミング中の部分イベント(include_partial_messages 有効時に届く)。
# message_start
#   → (content_block_start → content_block_delta... → content_block_stop)*
#   → message_stop
# の順で届き、delta を連結すると最終的な SDKAssistantMessage と同じ内容になる。
class MessageStartStreamEvent(TypedDict):
    type: Literal["message_start"]
    message: dict[str, Any]


class ContentBlockStartEvent(TypedDict):
    type: Literal["content_block_start"]
    index: int
    content_block: ContentBlock


class ContentBlockDeltaEvent(TypedDict):
    type: Literal["content_block_delta"]
    index: int
    delta: dict[str, Any]


class ContentBlockStopEvent(TypedDict):
    type: Literal["content_block_stop"]
    index: int


class MessageStopStreamEvent(TypedDict):
    type: Literal["message_stop"]


StreamEvent: TypeAlias = (
    MessageStartStreamEvent
    | ContentBlockStartEvent
    | ContentBlockDeltaEvent
    | ContentBlockStopEvent
    | MessageStopStreamEvent
)


# 【補足】上記ストリームイベントを包む SDK メッセージ
# (type="stream_event")。逐次表示(タイプライター風)に使う。
class SDKPartialAssistantMessage(TypedDict):
    type: Literal["stream_event"]
    uuid: str
    session_id: str
    event: StreamEvent
    parent_tool_use_id: str | None


# 【補足】以下は control_request の request 部分(ペイロード)。subtype で種類を区別する。
# 送信方向に注意:
#   - SDK → CLI: interrupt(中断)、initialize(初期化
#     ハンドシェイク)、set_permission_mode、set_model、
#     mcp_server_status、supported_commands、get_context_usage、set_effort、
#     get_available_models、get_usage_info
#   - CLI → SDK: can_use_tool(ツール実行の許可を SDK
#     利用者の can_use_tool コールバックに問い合わせる)
class CLIControlInterruptRequest(TypedDict):
    subtype: Literal["interrupt"]


class CLIControlPermissionRequest(TypedDict):
    subtype: Literal["can_use_tool"]
    tool_name: str
    tool_use_id: str
    input: Any
    permission_suggestions: list[PermissionSuggestion] | None
    blocked_path: str | None


class CLIControlInitializeRequest(TypedDict):
    subtype: Literal["initialize"]
    hooks: NotRequired[Any]
    mcpServers: NotRequired[dict[str, dict[str, Any]]]
    effort: NotRequired[str]


class CLIControlSetPermissionModeRequest(TypedDict):
    subtype: Literal["set_permission_mode"]
    mode: PermissionMode


class CLIControlSetModelRequest(TypedDict):
    subtype: Literal["set_model"]
    model: str


class CLIControlMcpStatusRequest(TypedDict):
    subtype: Literal["mcp_server_status"]


class CLIControlSupportedCommandsRequest(TypedDict):
    subtype: Literal["supported_commands"]


class CLIControlGetContextUsageRequest(TypedDict):
    subtype: Literal["get_context_usage"]
    show_details: NotRequired[bool]


class CLIControlSetEffortRequest(TypedDict):
    subtype: Literal["set_effort"]
    effort: str


class CLIControlGetAvailableModelsRequest(TypedDict):
    subtype: Literal["get_available_models"]


class CLIControlGetUsageInfoRequest(TypedDict):
    subtype: Literal["get_usage_info"]
    range: NotRequired[Literal["today", "week", "month", "all"]]


# 【補足】既知のペイロード型のユニオン。末尾の dict[str,
# Any] は未知の subtype も受け入れるための逃げ道。
ControlRequestPayload: TypeAlias = (
    CLIControlInterruptRequest
    | CLIControlPermissionRequest
    | CLIControlInitializeRequest
    | CLIControlSetPermissionModeRequest
    | CLIControlSetModelRequest
    | CLIControlMcpStatusRequest
    | CLIControlSupportedCommandsRequest
    | CLIControlGetContextUsageRequest
    | CLIControlSetEffortRequest
    | CLIControlGetAvailableModelsRequest
    | CLIControlGetUsageInfoRequest
    | dict[str, Any]
)


# 【補足】制御リクエスト本体。request_id で対応する
# control_response と結び付ける(RPC の相関 ID)。
class CLIControlRequest(TypedDict):
    type: Literal["control_request"]
    request_id: str
    request: ControlRequestPayload


# 【補足】制御リクエストへの応答(成功 / エラー)。どちらも request_id で元の要求を指す。
class ControlResponseSuccess(TypedDict):
    subtype: Literal["success"]
    request_id: str
    response: Any


class ControlResponseError(TypedDict):
    subtype: Literal["error"]
    request_id: str
    error: str | dict[str, Any]


# 【補足】制御応答メッセージ本体(type="control_response")。
class CLIControlResponse(TypedDict):
    type: Literal["control_response"]
    response: ControlResponseSuccess | ControlResponseError


# 【補足】処理中の制御リクエストの取り消し通知(例:
# 権限問い合わせ中に CLI 側で不要になった場合)。
class ControlCancelRequest(TypedDict):
    type: Literal["control_cancel_request"]
    request_id: NotRequired[str]


# 【補足】利用者が Query から受け取るメッセージ全体の型。
SDKMessage: TypeAlias = (
    SDKUserMessage
    | SDKAssistantMessage
    | SDKSystemMessage
    | SDKResultMessage
    | SDKPartialAssistantMessage
)


# 【補足】内部で処理される制御系メッセージ全体の型。
ControlMessage: TypeAlias = (
    CLIControlRequest | CLIControlResponse | ControlCancelRequest
)


# 【補足】以下の is_* 関数は型ガード(TypeGuard)。
# 戻り値が True のとき、型チェッカーは msg を
# 指定の TypedDict として扱う(Java の instanceof によるスマートキャストに近い)。
# 実行時は dict かどうかと、"type" の値・必須キーの有無だけを確認する軽量な判定。
# 利用例: `if is_sdk_assistant_message(msg): print(msg["message"]["content"])`
# query.py の _message_router() でも、制御メッセージとそれ以外の振り分けに使われる。
def is_sdk_user_message(msg: Any) -> TypeGuard[SDKUserMessage]:
    return isinstance(msg, dict) and msg.get("type") == "user" and "message" in msg


def is_sdk_assistant_message(msg: Any) -> TypeGuard[SDKAssistantMessage]:
    return (
        isinstance(msg, dict)
        and msg.get("type") == "assistant"
        and "session_id" in msg
        and "message" in msg
    )


def is_sdk_system_message(msg: Any) -> TypeGuard[SDKSystemMessage]:
    return (
        isinstance(msg, dict)
        and msg.get("type") == "system"
        and "subtype" in msg
        and "session_id" in msg
    )


def is_sdk_result_message(msg: Any) -> TypeGuard[SDKResultMessage]:
    return (
        isinstance(msg, dict)
        and msg.get("type") == "result"
        and "subtype" in msg
        and "session_id" in msg
    )


def is_sdk_partial_assistant_message(msg: Any) -> TypeGuard[SDKPartialAssistantMessage]:
    return (
        isinstance(msg, dict)
        and msg.get("type") == "stream_event"
        and "session_id" in msg
        and "event" in msg
    )


def is_control_request(msg: Any) -> TypeGuard[CLIControlRequest]:
    return (
        isinstance(msg, dict)
        and msg.get("type") == "control_request"
        and "request_id" in msg
        and "request" in msg
    )


def is_control_response(msg: Any) -> TypeGuard[CLIControlResponse]:
    return (
        isinstance(msg, dict)
        and msg.get("type") == "control_response"
        and "response" in msg
    )


def is_control_cancel(msg: Any) -> TypeGuard[ControlCancelRequest]:
    return (
        isinstance(msg, dict)
        and msg.get("type") == "control_cancel_request"
        and "request_id" in msg
    )
