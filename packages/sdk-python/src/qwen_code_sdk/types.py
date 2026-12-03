"""Public type definitions for qwen_code_sdk."""

# 【補足】このファイルの役割:
# SDK の公開型(オプション、権限、effort など)を定義する。
#   - QueryOptions(dataclass)/ QueryOptionsDict(TypedDict):
#     query() に渡す設定。どちらの形でも渡せる。
#   - 権限関連(PermissionResult、CanUseTool など):
#     ツール実行の許可を判断する利用者コールバックの型。
#   - TimeoutOptions: 各種待ち時間の上限。
# QueryOptions.from_mapping() は dict 形式の設定を型を確認しなが
# ら QueryOptions に変換する(query.py の query() から呼ばれる)。
# 値の範囲や組み合わせの妥当性チェックは validation.py
# が担当し、ここでは「型が正しいか」だけを見る。

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, MutableMapping
from dataclasses import dataclass
from inspect import Parameter, Signature, iscoroutinefunction, signature
from typing import (
    Any,
    Literal,
    TypeAlias,
    TypedDict,
    cast,
)

from typing_extensions import NotRequired

# 【補足】Literal 型の別名で、取り得る文字列値を列挙
# している(Java の enum に近いが、実体はただの str)。
# PermissionMode: ツール実行の承認モード(default=都度確認、
# plan=計画のみ、auto-edit=編集は自動承認、yolo=すべて自動承認 など)。
# AuthType: 認証方式・LLM プロバイダーの種類(CLI
# の --auth-type の選択肢と一致させる必要がある)。
# Effort: 推論の努力レベル(思考の深さ)。
PermissionMode: TypeAlias = Literal["default", "plan", "auto-edit", "auto", "yolo"]
AuthType: TypeAlias = Literal[
    "openai",
    "openai-responses",
    "anthropic",
    "qwen-oauth",
    "gemini",
    "vertex-ai",
]
Effort: TypeAlias = Literal["low", "medium", "high", "xhigh", "max"]


# 【補足】effort が実際にはどの設定項目で上書き・反映され
# たか(source: 設定の場所、field: 具体的なパラメータ名)。
class EffortOverride(TypedDict):
    source: Literal["extra_body", "samplingParams"]
    field: Literal["enable_thinking", "reasoning_effort", "thinking_budget"]


# 【補足】effort の適用結果。applied=False のとき、
# reason に適用できなかった理由が入ることがある。
class EffortStatus(TypedDict):
    applied: bool
    override: EffortOverride | None
    reason: NotRequired[str]


# 【補足】CLI が権限問い合わせに添えてくる「選択肢
# の提案」(許可 / 拒否 / 引数を変更して許可)。
class PermissionSuggestion(TypedDict):
    type: Literal["allow", "deny", "modify"]
    label: str
    description: NotRequired[str]
    modifiedInput: NotRequired[Any]


# 【補足】can_use_tool コールバックの戻り値(許可)。
# updatedInput を返すとツール引数を書き換えて実行させられる。
class PermissionAllowResult(TypedDict):
    behavior: Literal["allow"]
    updatedInput: NotRequired[dict[str, Any]]


# 【補足】can_use_tool コールバックの戻り値(拒否)。
# message は拒否理由としてモデルに伝わる。
# interrupt=True なら、そのツールを拒否するだけでなく現在のターン自体を中断する。
class PermissionDenyResult(TypedDict):
    behavior: Literal["deny"]
    message: NotRequired[str]
    interrupt: NotRequired[bool]


PermissionResult: TypeAlias = PermissionAllowResult | PermissionDenyResult


# 【補足】can_use_tool コールバックの第 3 引数。cancel_event(asyncio.Event)
# は CLI 側で問い合わせが取り消されたときにセットされる。
# blocked_path は、ワークスペース外のパスへのアクセスなどで問題になったパス。
class CanUseToolContext(TypedDict):
    cancel_event: Any
    suggestions: list[PermissionSuggestion] | None
    blocked_path: str | None


# 【補足】権限判定コールバックの型: async def
# can_use_tool(tool_name, tool_input, context) -> PermissionResult
# Callable[[引数の型...], 戻り値の型] は Java の関数型インターフェースに相当する型注釈。
CanUseTool: TypeAlias = Callable[
    [str, dict[str, Any], CanUseToolContext],
    Awaitable[PermissionResult],
]


# (docstring の訳) タイムアウト設定。値はすべて秒単位。
# 【補足】total=False なのですべて省略可能。
# 省略時は TimeoutOptions の既定値(60 秒)が使われる。
class TimeoutOptionsDict(TypedDict, total=False):
    """Timeout configuration. All values are in seconds."""

    can_use_tool: float
    control_request: float
    stream_close: float


# 【補足】タイムアウト設定の実体(不変)。
#   can_use_tool: 権限判定コールバックの待ち時間(超えると deny 扱い)
#   control_request: SDK → CLI の制御リクエストの
#   応答待ち(超えると ControlRequestTimeoutError)
#   stream_close: ストリーミング入力終了後、
#   最初の result を待ってから stdin を閉じるまでの上限
@dataclass(frozen=True)
class TimeoutOptions:
    can_use_tool: float = 60.0
    control_request: float = 60.0
    stream_close: float = 60.0

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any] | None) -> TimeoutOptions:
        if value is None:
            return cls()

        # 【補足】正の数値かを確認して float に変換する。bool
        # は Python では int のサブクラスなので明示的に除外する。
        def _read(name: str, default: float) -> float:
            raw = value.get(name, default)
            if isinstance(raw, bool) or not isinstance(raw, (int, float)):
                raise TypeError(f"timeout.{name} must be a positive number")
            if raw <= 0:
                raise ValueError(f"timeout.{name} must be a positive number")
            return float(raw)

        return cls(
            can_use_tool=_read("can_use_tool", 60.0),
            control_request=_read("control_request", 60.0),
            stream_close=_read("stream_close", 60.0),
        )


# 【補足】QueryOptions の dict 版の型。`query("...",
# {"cwd": "/path", "model": "qwen3"})` のように
# 辞書で渡すときに型チェッカーが補完・検査できる
# ようにする。キーと意味は QueryOptions と同じ。
class QueryOptionsDict(TypedDict, total=False):
    cwd: str
    model: str
    path_to_qwen_executable: str
    permission_mode: PermissionMode
    can_use_tool: CanUseTool
    env: dict[str, str]
    system_prompt: str
    append_system_prompt: str
    debug: bool
    max_session_turns: int
    core_tools: list[str]
    exclude_tools: list[str]
    allowed_tools: list[str]
    auth_type: AuthType
    include_partial_messages: bool
    resume: str
    continue_session: bool
    session_id: str
    timeout: TimeoutOptionsDict
    mcp_servers: dict[str, dict[str, Any]]
    stderr: Callable[[str], None]
    fork_session: bool
    max_tool_calls: int
    max_subagent_depth: int
    agents: list[dict[str, Any]]
    include_directories: list[str]
    extra_args: list[str]
    extensions: list[str]
    allowed_mcp_server_names: list[str]
    fallback_model: list[str]
    proxy: str
    sandbox: bool
    safe_mode: bool
    insecure: bool
    worktree: bool
    disabled_slash_commands: list[str]
    effort: Effort


# 【補足】クエリの全設定。dataclass は Java の POJO(フィールド
# + コンストラクタ + equals 等の自動生成)に相当する。
# 多くの項目は transport.py の build_cli_arguments() で CLI 引数に変換される。主な項目:
#   cwd: CLI の作業ディレクトリ / path_to_qwen_executable:
#   起動する CLI / env: 追加環境変数
#   permission_mode, can_use_tool: ツール実行の承認方法 / core_tools,
#   exclude_tools, allowed_tools: ツールの有効化・除外・自動許可
#   resume, continue_session, session_id,
#   fork_session: セッションの再開・継続・指定・分岐
#   mcp_servers, agents, effort: initialize 制御
#   リクエストで CLI に渡す設定(CLI 引数ではない)
#   timeout: 各種タイムアウト / stderr, debug: CLI
#   の stderr の扱い / extra_args: 任意の追加 CLI 引数
@dataclass
class QueryOptions:
    cwd: str | None = None
    model: str | None = None
    path_to_qwen_executable: str | None = None
    permission_mode: PermissionMode | None = None
    can_use_tool: CanUseTool | None = None
    env: dict[str, str] | None = None
    system_prompt: str | None = None
    append_system_prompt: str | None = None
    debug: bool = False
    max_session_turns: int | None = None
    core_tools: list[str] | None = None
    exclude_tools: list[str] | None = None
    allowed_tools: list[str] | None = None
    auth_type: AuthType | None = None
    include_partial_messages: bool = False
    resume: str | None = None
    continue_session: bool = False
    session_id: str | None = None
    # 【補足】TimeoutOptions は frozen(不変)なので、
    # 既定値として全インスタンスで共有しても安全。
    timeout: TimeoutOptions = TimeoutOptions()
    mcp_servers: dict[str, dict[str, Any]] | None = None
    stderr: Callable[[str], None] | None = None
    fork_session: bool = False
    max_tool_calls: int | None = None
    max_subagent_depth: int | None = None
    agents: list[dict[str, Any]] | None = None
    include_directories: list[str] | None = None
    extra_args: list[str] | None = None
    extensions: list[str] | None = None
    allowed_mcp_server_names: list[str] | None = None
    fallback_model: list[str] | None = None
    proxy: str | None = None
    sandbox: bool = False
    safe_mode: bool = False
    insecure: bool = False
    worktree: bool = False
    disabled_slash_commands: list[str] | None = None
    effort: Effort | None = None

    # 【補足】dict 形式の設定から QueryOptions を作るファクトリメソッド
    # (@classmethod は Java の static ファクトリに近い)。
    # 各キーを _as_optional_* ヘルパーで型確認し、
    # 型が違えば TypeError を送出する。未知のキーは無視される。
    @classmethod
    def from_mapping(cls, value: Mapping[str, Any] | None) -> QueryOptions:
        if value is None:
            return cls()

        data: MutableMapping[str, Any] = dict(value)
        timeout = TimeoutOptions.from_mapping(data.get("timeout"))

        return cls(
            cwd=_as_optional_str(data, "cwd"),
            model=_as_optional_str(data, "model"),
            path_to_qwen_executable=_as_optional_str(data, "path_to_qwen_executable"),
            permission_mode=cast(
                PermissionMode | None,
                _as_optional_str(data, "permission_mode"),
            ),
            can_use_tool=cast(
                CanUseTool | None,
                _as_optional_callable(data, "can_use_tool"),
            ),
            env=_as_optional_str_dict(data, "env"),
            system_prompt=_as_optional_str(data, "system_prompt"),
            append_system_prompt=_as_optional_str(data, "append_system_prompt"),
            debug=_as_optional_bool(data, "debug") or False,
            max_session_turns=_as_optional_int(data, "max_session_turns"),
            core_tools=_as_optional_str_list(data, "core_tools"),
            exclude_tools=_as_optional_str_list(data, "exclude_tools"),
            allowed_tools=_as_optional_str_list(data, "allowed_tools"),
            auth_type=cast(
                AuthType | None,
                _as_optional_str(data, "auth_type"),
            ),
            include_partial_messages=_as_optional_bool(data, "include_partial_messages")
            or False,
            resume=_as_optional_str(data, "resume"),
            continue_session=_as_optional_bool(data, "continue_session") or False,
            session_id=_as_optional_str(data, "session_id"),
            timeout=timeout,
            mcp_servers=_as_optional_nested_dict(data, "mcp_servers"),
            stderr=cast(
                Callable[[str], None] | None,
                _as_optional_callable(data, "stderr"),
            ),
            fork_session=_as_optional_bool(data, "fork_session") or False,
            max_tool_calls=_as_optional_int(data, "max_tool_calls"),
            max_subagent_depth=_as_optional_int(data, "max_subagent_depth"),
            agents=_as_optional_list_of_dicts(data, "agents"),
            include_directories=_as_optional_str_list(data, "include_directories"),
            extra_args=_as_optional_str_list(data, "extra_args"),
            extensions=_as_optional_str_list(data, "extensions"),
            allowed_mcp_server_names=_as_optional_str_list(
                data, "allowed_mcp_server_names"
            ),
            fallback_model=_as_optional_str_list(data, "fallback_model"),
            proxy=_as_optional_str(data, "proxy"),
            sandbox=_as_optional_bool(data, "sandbox") or False,
            safe_mode=_as_optional_bool(data, "safe_mode") or False,
            insecure=_as_optional_bool(data, "insecure") or False,
            worktree=_as_optional_bool(data, "worktree") or False,
            disabled_slash_commands=_as_optional_str_list(
                data, "disabled_slash_commands"
            ),
            effort=cast(
                Effort | None,
                _as_optional_str(data, "effort"),
            ),
        )


# 【補足】以下の _as_optional_* は「キーが無い /
# None なら None、あれば型を確認して返す」ヘルパー群。
# int 判定で bool を除外しているのは、True/False が int として通ってしまうのを防ぐため。
def _as_optional_str(data: Mapping[str, Any], key: str) -> str | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise TypeError(f"{key} must be a string")
    return raw


def _as_optional_int(data: Mapping[str, Any], key: str) -> int | None:
    raw = data.get(key)
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise TypeError(f"{key} must be an integer")
    return int(raw)


def _as_optional_bool(data: Mapping[str, Any], key: str) -> bool | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, bool):
        raise TypeError(f"{key} must be a boolean")
    return raw


# 【補足】呼び出し可能オブジェクトかを確認し、
# can_use_tool / stderr については引数の形まで検査する。
def _as_optional_callable(
    data: Mapping[str, Any], key: str
) -> Callable[..., Any] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not callable(raw):
        raise TypeError(f"{key} must be callable")
    if key == "can_use_tool":
        _validate_can_use_tool_callable(raw, error_type=TypeError)
    elif key == "stderr":
        _validate_stderr_callable(raw, error_type=TypeError)
    return cast(Callable[..., Any], raw)


# 【補足】can_use_tool が async 関数で、位置引数 3 つで呼べるかを検査する。
# signature が取得できない(C 実装の関数など)場合は
# 検査を諦めて通す。validation.py からも呼ばれる。
def _validate_can_use_tool_callable(value: object, error_type: type[Exception]) -> None:
    if not callable(value):
        raise error_type("can_use_tool must be callable")

    if not iscoroutinefunction(value):
        raise error_type("can_use_tool must be an async callable")

    try:
        sig = signature(value)
    except (TypeError, ValueError):
        return

    if not _supports_argument_count(sig, 3):
        raise error_type("can_use_tool must accept exactly 3 positional arguments")


# 【補足】stderr コールバックが位置引数 1
# つ(出力された 1 行の文字列)で呼べるかを検査する。
def _validate_stderr_callable(value: object, error_type: type[Exception]) -> None:
    if not callable(value):
        raise error_type("stderr must be callable")

    try:
        sig = signature(value)
    except (TypeError, ValueError):
        return

    if not _supports_argument_count(sig, 1):
        raise error_type("stderr must accept exactly 1 positional argument")


# 【補足】関数シグネチャが、ちょうど count 個の位置引数で呼び出せるかを判定する。
# 1. 既定値のない必須の位置引数が count より多ければ不可。
# 2. *args(可変長位置引数)があれば何個でも受けられるので可。
# 3. それ以外は、位置引数の総数(既定値付き含む)が count 以上なら可。
# 例: def f(a, b, c=None) は count=3 でも 2 でも可、def f(a) は count=3 で不可。
def _supports_argument_count(sig: Signature, count: int) -> bool:
    params = list(sig.parameters.values())
    positional_params = [
        param
        for param in params
        if param.kind
        in (
            Parameter.POSITIONAL_ONLY,
            Parameter.POSITIONAL_OR_KEYWORD,
        )
    ]
    required_positional = [
        param for param in positional_params if param.default is Parameter.empty
    ]
    has_var_positional = any(param.kind is Parameter.VAR_POSITIONAL for param in params)

    if len(required_positional) > count:
        return False
    if has_var_positional:
        return True
    return len(positional_params) >= count


def _as_optional_str_dict(data: Mapping[str, Any], key: str) -> dict[str, str] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise TypeError(f"{key} must be a mapping of string to string")

    parsed: dict[str, str] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise TypeError(f"{key} must be a mapping of string to string")
        parsed[k] = v
    return parsed


def _as_optional_str_list(data: Mapping[str, Any], key: str) -> list[str] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise TypeError(f"{key} must be a list of strings")
    if any(not isinstance(item, str) for item in raw):
        raise TypeError(f"{key} must be a list of strings")
    return list(raw)


# 【補足】mcp_servers 用。「文字列 → dict」の
# マッピングかを確認し、内側も dict にコピーする。
def _as_optional_nested_dict(
    data: Mapping[str, Any], key: str
) -> dict[str, dict[str, Any]] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise TypeError(f"{key} must be a mapping")

    parsed: dict[str, dict[str, Any]] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, Mapping):
            raise TypeError(f"{key} must be a mapping of string to mapping")
        parsed[k] = dict(v)
    return parsed


# 【補足】agents 用。dict のリストかを確認し、各要素を dict にコピーして返す。
def _as_optional_list_of_dicts(
    data: Mapping[str, Any], key: str
) -> list[dict[str, Any]] | None:
    raw = data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise TypeError(f"{key} must be a list of mappings")
    if any(not isinstance(item, Mapping) for item in raw):
        raise TypeError(f"{key} must be a list of mappings")
    return [dict(item) for item in raw]
