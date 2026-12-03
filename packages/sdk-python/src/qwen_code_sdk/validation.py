"""Validation helpers for query options."""

# 【補足】このファイルの役割:
# QueryOptions の値の妥当性(取り得る値、範囲、
# オプション同士の組み合わせ)を CLI 起動前に検証する。
# query.py の query() から validate_query_options()
# が呼ばれ、問題があれば ValidationError を送出する。
# CLI に渡してから失敗させるより、SDK 側で早く分かりやすいエラーを出すことが目的。
# 型そのものの確認は types.py の QueryOptions.from_mapping() が担当する。

from __future__ import annotations

from collections.abc import Callable
from typing import get_args
from uuid import RFC_4122, UUID

from .errors import ValidationError
from .types import (
    AuthType,
    Effort,
    PermissionMode,
    QueryOptions,
    _validate_can_use_tool_callable,
    _validate_stderr_callable,
)

# 【補足】get_args() で Literal 型に列挙された値を取り出
# して集合にする(型定義と検証用の値を二重管理しないため)。
_VALID_PERMISSION_MODES = set(get_args(PermissionMode))
_VALID_AUTH_TYPES = set(get_args(AuthType))
_VALID_EFFORTS = set(get_args(Effort))


# 【補足】extra_args に指定できない CLI フラグの一覧。
# SDK が自身で設定するフラグ(入出力形式、セッション指定など)や、
# SDK の動作と矛盾するフラグ(--prompt や対話モードなど)を
# extra_args で上書きされるとプロトコルが壊れるため禁止する。
# 短縮形(-m、-r など)や否定形(--no-sandbox など)も含めて列挙している。
_RESERVED_CLI_FLAGS = frozenset(
    {
        "--input-format",
        "--output-format",
        "-o",
        "--channel",
        "--model",
        "-m",
        "--auth-type",
        "--fallback-model",
        "--approval-mode",
        "--yolo",
        "-y",
        "--insecure",
        "--no-insecure",
        "--core-tools",
        "--exclude-tools",
        "--allowed-tools",
        "--max-tool-calls",
        "--max-subagent-depth",
        "--resume",
        "-r",
        "--continue",
        "-c",
        "--session-id",
        "--fork-session",
        "--max-session-turns",
        "--system-prompt",
        "--append-system-prompt",
        "--include-directories",
        "--add-dir",
        "--allowed-mcp-server-names",
        "--extensions",
        "-e",
        "--proxy",
        "--sandbox",
        "--no-sandbox",
        "-s",
        "--sandbox-image",
        "--sandbox-session-id",
        "--safe-mode",
        "--no-safe-mode",
        "--worktree",
        "--disabled-slash-commands",
        "--include-partial-messages",
        "--chat-recording",
        "--openai-logging",
        "--openai-logging-dir",
        "--openai-base-url",
        "--openai-api-key",
        "--mcp-config",
        "--prompt",
        "-p",
        "--prompt-interactive",
        "-i",
        "--json-schema",
        "--json-fd",
        "--json-file",
        "--input-file",
    }
)


# 【補足】オプション全体を検証する。主なチェック:
# 1. permission_mode / auth_type / effort が定義済みの値か。
# 2. can_use_tool / stderr コールバックの形(async か、引数の数)。
# 3. セッション指定の組み合わせ: resume と
#    continue_session は排他。session_id は(fork しない限り)
#    resume/continue と併用不可。fork_session は resume
#    か continue_session が前提。ID は正規形式の UUID。
# 4. 数値の範囲: max_session_turns / max_tool_calls
#    は -1(無制限)以上、max_subagent_depth は 1〜100。
# 5. agents の必須フィールド、mcp_servers の形、extra_args の予約フラグ。
# 6. カンマ区切りで CLI に渡すリスト項目にカンマが含ま
#    れないこと(含まれると分割されて意味が変わるため)。
# 7. fallback_model は最大 3 件、proxy や実行ファイルパスは空文字不可。
def validate_query_options(options: QueryOptions) -> None:
    if (
        options.permission_mode
        and options.permission_mode not in _VALID_PERMISSION_MODES
    ):
        raise ValidationError(
            f"Invalid permission_mode: {options.permission_mode!r}. "
            f"Expected one of: {', '.join(get_args(PermissionMode))}."
        )

    if options.auth_type and options.auth_type not in _VALID_AUTH_TYPES:
        raise ValidationError(
            f"Invalid auth_type: {options.auth_type!r}. "
            f"Expected one of: {', '.join(get_args(AuthType))}."
        )

    if options.effort and options.effort not in _VALID_EFFORTS:
        raise ValidationError(
            f"Invalid effort: {options.effort!r}. "
            f"Expected one of: {', '.join(get_args(Effort))}."
        )

    _validate_optional_callable(options.can_use_tool, _validate_can_use_tool_callable)
    _validate_optional_callable(options.stderr, _validate_stderr_callable)

    if options.resume and options.continue_session:
        raise ValidationError(
            "Cannot use resume together with continue_session. "
            "Use continue_session for latest session "
            "or resume for a specific session ID."
        )

    if (
        options.session_id
        and (options.resume or options.continue_session)
        and not options.fork_session
    ):
        raise ValidationError(
            "Cannot use session_id with resume or continue_session. "
            "session_id starts a new session, "
            "resume/continue_session restore existing sessions."
        )

    if options.session_id:
        validate_session_id(options.session_id, "session_id")

    if options.resume:
        validate_session_id(options.resume, "resume")

    if options.fork_session and not (options.resume or options.continue_session):
        raise ValidationError(
            "fork_session requires resume or continue_session to be set"
        )

    if options.max_session_turns is not None and (
        not _is_int(options.max_session_turns) or options.max_session_turns < -1
    ):
        raise ValidationError("max_session_turns must be -1 or a non-negative integer")

    if (
        options.path_to_qwen_executable is not None
        and not options.path_to_qwen_executable.strip()
    ):
        raise ValidationError("path_to_qwen_executable cannot be empty")

    if options.max_tool_calls is not None and (
        not _is_int(options.max_tool_calls) or options.max_tool_calls < -1
    ):
        raise ValidationError("max_tool_calls must be -1 or a non-negative integer")

    if options.max_subagent_depth is not None and (
        not _is_int(options.max_subagent_depth)
        or not (1 <= options.max_subagent_depth <= 100)
    ):
        raise ValidationError("max_subagent_depth must be an integer between 1 and 100")

    if options.agents:
        for i, agent in enumerate(options.agents):
            for field in ("name", "description", "systemPrompt"):
                if not agent.get(field):
                    raise ValidationError(
                        f"agents[{i}] is missing required field: {field}"
                    )

    if options.mcp_servers:
        for name, config in options.mcp_servers.items():
            if not isinstance(config, dict):
                raise ValidationError(f"mcp_servers['{name}'] must be a mapping")

    if options.extra_args:
        for arg in options.extra_args:
            if not arg:
                raise ValidationError("extra_args items cannot be empty")
            # 【補足】"--model=qwen3" のような = 付き指定もフラグ名部分だけで判定する。
            flag = arg.split("=", 1)[0]
            if flag in _RESERVED_CLI_FLAGS:
                raise ValidationError(
                    f"extra_args cannot contain reserved flag: {flag}"
                )

    for field_name in (
        "include_directories",
        "extensions",
        "allowed_mcp_server_names",
        "disabled_slash_commands",
    ):
        field_value = getattr(options, field_name, None)
        if field_value:
            for item in field_value:
                if "," in str(item):
                    raise ValidationError(f"{field_name} items cannot contain commas")

    if options.fallback_model:
        for item in options.fallback_model:
            if "," in item:
                raise ValidationError("fallback_model items cannot contain commas")

    if options.fallback_model and len(options.fallback_model) > 3:
        raise ValidationError(
            "fallback_model supports a maximum of 3 models. "
            f"Got {len(options.fallback_model)}."
        )

    if options.proxy is not None and not options.proxy.strip():
        raise ValidationError("proxy cannot be empty")


def _is_int(value: object) -> bool:
    """True for a real integer.

    ``bool`` subclasses ``int``, so ``isinstance(True, int)`` is True and a
    bare isinstance check would let ``max_tool_calls=True`` through as 1.
    """
    # 本物の整数なら True を返す。
    # bool は int のサブクラスなので isinstance(True, int) は True になり、単純な
    # isinstance チェックだと max_tool_calls=True が 1 として通ってしまう。
    return isinstance(value, int) and not isinstance(value, bool)


# 【補足】値が None でなければ、指定の検査関数(types.py
# の _validate_*_callable)を ValidationError 指定で呼ぶ。
# from_mapping 経由では TypeError、dataclass
# を直接渡した場合はここで ValidationError になる。
def _validate_optional_callable(
    value: object,
    validator: Callable[[object, type[ValidationError]], None],
) -> None:
    if value is None:
        return
    validator(value, ValidationError)


# 【補足】セッション ID(session_id / resume)が RFC 4122
# 形式の UUID で、かつ正規の 8-4-4-4-12 表記かを検証する。
def validate_session_id(value: str, param_name: str) -> None:
    try:
        parsed = UUID(value)
    except ValueError as exc:
        raise ValidationError(
            f"Invalid {param_name}: {value!r}. Must be a valid UUID."
        ) from exc

    if parsed.variant != RFC_4122:
        raise ValidationError(
            f"Invalid {param_name}: {value!r}. UUID variant must be RFC 4122."
        )

    # UUID() also accepts braced, urn:uuid: and dash-less spellings, but the
    # value is forwarded to the CLI verbatim as --session-id/--resume, so
    # anything but the canonical 8-4-4-4-12 form produces a malformed id
    # downstream. Case is not part of canonical form: UUID() lowercases, and
    # an all-uppercase spelling is still valid input.
    # UUID() は中括弧付き、urn:uuid: 付き、ハイフンなしの表記も受け付ける。
    # 入力値は --session-id または --resume で CLI にそのまま渡すため、
    # 8-4-4-4-12 桁の形式にそろえる必要がある。UUID() の結果は小文字になるが、
    # 入力の大文字・小文字は区別せず、すべて大文字でも受け付ける。
    if str(parsed) != value.lower():
        raise ValidationError(
            f"Invalid {param_name}: {value!r}. Must be a UUID in canonical "
            f"8-4-4-4-12 form (got the equivalent of {str(parsed)!r})."
        )
