from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, cast, get_args

import pytest
from qwen_code_sdk.errors import ValidationError
from qwen_code_sdk.types import PermissionMode, QueryOptions, TimeoutOptions
from qwen_code_sdk.validation import validate_query_options

# 【補足】このファイルの役割: QueryOptions の入力検証(src/qwen_code_sdk/validation.py
# の validate_query_options)と、辞書からの変換(QueryOptions.from_mapping /
# TimeoutOptions.from_mapping、 src/qwen_code_sdk/types.py)の単体テスト。 query() は
# CLI を起動する前にこの検証を行うので、ここで弾かれる値は CLI に到達しない。検証が重要
# な理由:
#  - オプションの多くは文字列化してそのまま CLI 引数になるため、不正値(True→"True" など)
#    がそのまま渡ると誤動作する
#  - extra_args で --yolo や --approval-mode などの予約フラグを渡され、SDK 側の権限設定
#    を迂回されるのを防ぐ(セキュリティ)
#  - コールバックの型(async か・引数の数)を早期に検出し、実行時になって分かりにくいエラ
#    ーになるのを避ける from_mapping 側の失敗は TypeError/ValueError、
#    validate_query_options 側の失敗は ValidationError になる点に注意。
VALID_UUID = "123e4567-e89b-12d3-a456-426614174000"


# 【補足】ここから数件はセッション指定の組み合わせ・形式の検証。resume と
# continue_session、session_id と resume は同時指定不可。
def test_rejects_resume_with_continue_session() -> None:
    with pytest.raises(ValidationError, match="resume together with continue_session"):
        validate_query_options(
            QueryOptions(
                resume=VALID_UUID,
                continue_session=True,
            )
        )


def test_rejects_session_id_with_resume() -> None:
    with pytest.raises(ValidationError, match="Cannot use session_id with resume"):
        validate_query_options(
            QueryOptions(
                session_id=VALID_UUID,
                resume="223e4567-e89b-12d3-a456-426614174000",
            )
        )


# 【補足】session_id / resume は UUID 形式でなければならない。
def test_rejects_invalid_session_id() -> None:
    with pytest.raises(ValidationError, match="Invalid session_id"):
        validate_query_options(QueryOptions(session_id="not-a-uuid"))


def test_rejects_invalid_resume() -> None:
    with pytest.raises(ValidationError, match="Invalid resume"):
        validate_query_options(QueryOptions(resume="not-a-uuid"))


@pytest.mark.parametrize(
    "value",
    [
        "{12345678-1234-4234-8234-123456781234}",
        "urn:uuid:12345678-1234-4234-8234-123456781234",
        "12345678123442348234123456781234",
    ],
)
def test_rejects_non_canonical_session_id(value: str) -> None:
    # uuid.UUID() accepts these spellings, but the value is passed to the CLI
    # verbatim as --session-id, so only the canonical 8-4-4-4-12 form works.
    # uuid.UUID() はこれらの表記を受け付けるが、値は --session-id としてそのまま CLI
    # に渡る。そのため利用できるのは正規の 8-4-4-4-12 形式だけである。
    with pytest.raises(ValidationError, match="canonical"):
        validate_query_options(QueryOptions(session_id=value))


@pytest.mark.parametrize(
    "value",
    [
        "{12345678-1234-4234-8234-123456781234}",
        "urn:uuid:12345678-1234-4234-8234-123456781234",
        "12345678123442348234123456781234",
    ],
)
def test_rejects_non_canonical_resume(value: str) -> None:
    with pytest.raises(ValidationError, match="canonical"):
        validate_query_options(QueryOptions(resume=value))


def test_accepts_canonical_session_id_in_either_case() -> None:
    # Case is not part of canonical form; an uppercase UUID is valid input.
    # 大文字・小文字は正規形式の条件に含まれず、大文字の UUID も有効な入力である。
    validate_query_options(QueryOptions(session_id=VALID_UUID))
    validate_query_options(QueryOptions(session_id=VALID_UUID.upper()))


@pytest.mark.parametrize(
    "mode",
    get_args(PermissionMode),
)
# 【補足】PermissionMode 型(Literal)に列挙された全ての権限モードが受理されることを確認す
# る(get_args で Literal の値一覧を取得)。
def test_accepts_valid_permission_modes(mode: str) -> None:
    validate_query_options(QueryOptions.from_mapping({"permission_mode": mode}))


# 【補足】SDK の PermissionMode と、CLI 本体(packages/core/src/config/approval-modes.
# json)の承認モード一覧が一致することを確認する契約テスト。CLI 側にモードが追加・削除さ
# れたとき SDK の更新漏れを検出する。
def test_permission_modes_match_core_contract() -> None:
    contract_path = (
        Path(__file__).parents[3] / "core" / "src" / "config" / "approval-modes.json"
    )
    expected = set(json.loads(contract_path.read_text(encoding="utf-8")))

    assert set(get_args(PermissionMode)) == expected


# 【補足】未知の権限モードは、受理可能な値の一覧を含む分かりやすいエラーメッセージで拒否
# されることを確認する。
def test_rejects_invalid_permission_mode() -> None:
    with pytest.raises(
        ValidationError,
        match=re.escape(
            "Invalid permission_mode: 'unsafe-mode'. "
            "Expected one of: default, plan, auto-edit, auto, yolo."
        ),
    ):
        validate_query_options(
            QueryOptions.from_mapping({"permission_mode": "unsafe-mode"})
        )


# 【補足】未知の認証方式(auth_type)は拒否されることを確認する。
def test_rejects_invalid_auth_type() -> None:
    with pytest.raises(ValidationError, match="Invalid auth_type"):
        validate_query_options(QueryOptions.from_mapping({"auth_type": "custom"}))


@pytest.mark.parametrize(
    "auth_type",
    ["openai", "openai-responses", "anthropic", "qwen-oauth", "gemini", "vertex-ai"],
)
def test_accepts_every_cli_auth_type(auth_type: str) -> None:
    # Pins the SDK's auth-type set against the CLI's --auth-type choices. An
    # auth type the CLI accepts but the SDK omits is rejected here with no
    # other signal, so enumerate the whole set rather than spot-checking one.
    # SDK が認める認証方式と CLI の --auth-type の選択肢が一致することを確かめる。
    # CLI が受け付ける方式を SDK が漏らすと、ここで拒否されるだけでほかに手掛かりがない
    # ため、1 例の抜き取りではなく全種類を列挙する。
    validate_query_options(QueryOptions.from_mapping({"auth_type": auth_type}))


# 【補足】ここから下はコールバック(can_use_tool / stderr)の形の検証。 from_mapping(辞書
# から生成)と validate_query_options(直接生成した QueryOptions の検証)の両経路で、
#  - 呼び出し可能でない値
#  - can_use_tool が async 関数でない(同期関数)
#  - 引数の数が違う(can_use_tool は 3 個、stderr は 1 個)を拒否することを確認する。
#    can_use_tool は SDK 内で await されるため、同期関数だと実行時に壊れてしまう。
def test_from_mapping_rejects_non_callable_can_use_tool() -> None:
    with pytest.raises(TypeError, match="can_use_tool must be callable"):
        QueryOptions.from_mapping({"can_use_tool": "bad"})


def test_from_mapping_rejects_non_callable_stderr() -> None:
    with pytest.raises(TypeError, match="stderr must be callable"):
        QueryOptions.from_mapping({"stderr": "bad"})


def test_validation_rejects_non_callable_can_use_tool() -> None:
    with pytest.raises(ValidationError, match="can_use_tool must be callable"):
        validate_query_options(QueryOptions(can_use_tool=cast(Any, "bad")))


def test_validation_rejects_non_callable_stderr() -> None:
    with pytest.raises(ValidationError, match="stderr must be callable"):
        validate_query_options(QueryOptions(stderr=cast(Any, "bad")))


def test_from_mapping_rejects_sync_can_use_tool() -> None:
    def can_use_tool(  # type: ignore[no-untyped-def]
        tool_name, tool_input, context
    ):
        return {"behavior": "deny", "message": "bad"}

    with pytest.raises(TypeError, match="can_use_tool must be an async callable"):
        QueryOptions.from_mapping({"can_use_tool": can_use_tool})


def test_validation_rejects_sync_can_use_tool() -> None:
    def can_use_tool(  # type: ignore[no-untyped-def]
        tool_name, tool_input, context
    ):
        return {"behavior": "deny", "message": "bad"}

    with pytest.raises(ValidationError, match="can_use_tool must be an async callable"):
        validate_query_options(QueryOptions(can_use_tool=cast(Any, can_use_tool)))


def test_from_mapping_rejects_can_use_tool_with_wrong_arity() -> None:
    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
    ) -> dict[str, str]:
        return {"behavior": "deny"}

    with pytest.raises(
        TypeError, match="can_use_tool must accept exactly 3 positional arguments"
    ):
        QueryOptions.from_mapping({"can_use_tool": can_use_tool})


def test_validation_rejects_can_use_tool_with_wrong_arity() -> None:
    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
    ) -> dict[str, str]:
        return {"behavior": "deny"}

    with pytest.raises(
        ValidationError,
        match="can_use_tool must accept exactly 3 positional arguments",
    ):
        validate_query_options(QueryOptions(can_use_tool=cast(Any, can_use_tool)))


def test_from_mapping_rejects_stderr_with_wrong_arity() -> None:
    def stderr() -> None:
        return None

    with pytest.raises(
        TypeError, match="stderr must accept exactly 1 positional argument"
    ):
        QueryOptions.from_mapping({"stderr": stderr})


def test_validation_rejects_stderr_with_wrong_arity() -> None:
    def stderr() -> None:
        return None

    with pytest.raises(
        ValidationError, match="stderr must accept exactly 1 positional argument"
    ):
        validate_query_options(QueryOptions(stderr=cast(Any, stderr)))


# 【補足】max_session_turns は -1(無制限)以上の整数のみ。負値・小数・bool を拒否する。
# Python では bool が int のサブクラスなので、isinstance(True, int) が True になる点に注
# 意(明示的に除外が必要)。
def test_rejects_invalid_max_session_turns() -> None:
    with pytest.raises(ValidationError, match="max_session_turns"):
        validate_query_options(QueryOptions(max_session_turns=-2))


def test_rejects_fractional_max_session_turns() -> None:
    with pytest.raises(ValidationError, match="max_session_turns"):
        validate_query_options(QueryOptions(max_session_turns=cast(Any, 0.5)))


@pytest.mark.parametrize("value", [True, False])
def test_rejects_bool_max_session_turns(value: bool) -> None:
    with pytest.raises(ValidationError, match="max_session_turns"):
        validate_query_options(QueryOptions(max_session_turns=cast(Any, value)))


# 【補足】空白だけの実行ファイルパスは拒否する。
def test_rejects_empty_qwen_executable_path() -> None:
    with pytest.raises(
        ValidationError, match="path_to_qwen_executable cannot be empty"
    ):
        validate_query_options(QueryOptions(path_to_qwen_executable="   "))


# 【補足】タイムアウト値(秒)は正の数値のみ。文字列は TypeError、負値は ValueError、bool
# は TypeError になる。
def test_timeout_rejects_non_numeric_value() -> None:
    with pytest.raises(TypeError, match=r"timeout\.can_use_tool must be a positive"):
        TimeoutOptions.from_mapping({"can_use_tool": "fast"})


def test_timeout_rejects_negative_value() -> None:
    pattern = r"timeout\.control_request must be a positive"
    with pytest.raises(ValueError, match=pattern):
        TimeoutOptions.from_mapping({"control_request": -1})


def test_timeout_rejects_boolean_value() -> None:
    with pytest.raises(TypeError, match=r"timeout\.stream_close must be a positive"):
        TimeoutOptions.from_mapping({"stream_close": True})


# 【補足】max_tool_calls(-1 または非負整数)と max_subagent_depth(1 以上の整数)の範囲・型
# の検証。
def test_rejects_invalid_max_tool_calls() -> None:
    with pytest.raises(ValidationError, match="max_tool_calls"):
        validate_query_options(QueryOptions(max_tool_calls=-2))


def test_rejects_invalid_max_subagent_depth() -> None:
    with pytest.raises(ValidationError, match="max_subagent_depth"):
        validate_query_options(QueryOptions(max_subagent_depth=0))


@pytest.mark.parametrize("value", [True, False, 0.5])
def test_rejects_non_integer_max_tool_calls(value: object) -> None:
    # The error message promises "-1 or a non-negative integer", and the value
    # is stringified straight onto the CLI, so `True` would become
    # `--max-tool-calls True`.
    # エラーメッセージが受理可能とするのは「-1 または非負の整数」で、値は文字列化して
    # そのまま CLI に渡る。そのため True なら --max-tool-calls True になってしまう。
    with pytest.raises(ValidationError, match="max_tool_calls"):
        validate_query_options(QueryOptions(max_tool_calls=cast(Any, value)))


@pytest.mark.parametrize("value", [True, False, 2.5])
def test_rejects_non_integer_max_subagent_depth(value: object) -> None:
    with pytest.raises(ValidationError, match="max_subagent_depth"):
        validate_query_options(QueryOptions(max_subagent_depth=cast(Any, value)))


def test_accepts_valid_integer_limits() -> None:
    # The in-range integers these options are documented to take must survive.
    # 各オプションが受け付けると文書で定めた範囲内の整数は、
    # すべて有効なままでなければなら
    # ない。
    validate_query_options(
        QueryOptions(max_tool_calls=-1, max_session_turns=-1, max_subagent_depth=1)
    )
    validate_query_options(
        QueryOptions(max_tool_calls=0, max_session_turns=0, max_subagent_depth=100)
    )


# 【補足】サブエージェント定義(agents)に必須フィールド(name / description /
# systemPrompt)が欠けていれば拒否する。
def test_rejects_agents_missing_required_fields() -> None:
    with pytest.raises(ValidationError, match="missing required field"):
        validate_query_options(QueryOptions(agents=[{"name": "test"}]))


# 【補足】extra_args(CLI に追加で渡す任意引数)に、SDK が自分で管理する予約フラグを含める
# ことは禁止。
def test_rejects_extra_args_with_reserved_flags() -> None:
    with pytest.raises(ValidationError, match="reserved flag"):
        validate_query_options(QueryOptions(extra_args=["--input-format"]))


@pytest.mark.parametrize(
    "flag",
    [
        "--model",
        "-m",
        "--auth-type",
        "--approval-mode",
        "--insecure",
        "--yolo",
        "-y",
        "--allowed-tools",
        "--exclude-tools",
        "--resume",
        "-r",
        "--continue",
        "-c",
        "--session-id",
        "--proxy",
        "--channel",
        "--output-format",
        "-o",
        "--openai-base-url",
        "--openai-api-key",
        "--mcp-config",
        "--prompt",
        "-p",
        "--prompt-interactive",
        "-i",
        "--add-dir",
        "--input-file",
        "--extensions",
        "-e",
        "--sandbox",
        "-s",
        "--no-sandbox",
        "--no-insecure",
        "--no-safe-mode",
        "--sandbox-image",
        "--fork-session",
        "--max-tool-calls",
        "--max-subagent-depth",
        "--max-session-turns",
        "--system-prompt",
        "--append-system-prompt",
        "--include-directories",
        "--allowed-mcp-server-names",
        "--disabled-slash-commands",
        "--include-partial-messages",
        "--chat-recording",
        "--openai-logging",
        "--openai-logging-dir",
        "--json-schema",
        "--json-fd",
        "--json-file",
    ],
)
# 【補足】予約フラグの一覧全体(短縮形 -m 等や --no-xxx 形式も含む)が拒否されることを確認
# する。例えば --yolo や --approval-mode を通すと、SDK の権限確認(can_use_tool)を迂回し
# てツールが無条件に実行されうる。
def test_rejects_extra_args_with_security_sensitive_flags(flag: str) -> None:
    with pytest.raises(ValidationError, match="reserved flag"):
        validate_query_options(QueryOptions(extra_args=[flag]))


@pytest.mark.parametrize(
    "flag",
    [
        "--model=qwen-max",
        "--auth-type=openai",
        "--approval-mode=yolo",
        "--insecure=true",
        "--yolo=true",
        "--proxy=http://localhost:8080",
    ],
)
# 【補足】"--flag=value" の形でも予約フラグは拒否される(=で値をくっつけた書き方による抜
# け道を塞ぐ)。
def test_rejects_extra_args_with_flag_value_syntax(flag: str) -> None:
    with pytest.raises(ValidationError, match="reserved flag"):
        validate_query_options(QueryOptions(extra_args=[flag]))


# 【補足】予約されていないフラグは通す(CLI の新しいオプションを SDK 更新なしで使えるよう
# にするため)。
def test_accepts_extra_args_with_non_reserved_flags() -> None:
    validate_query_options(QueryOptions(extra_args=["--some-unknown-flag", "--value"]))


# 【補足】フォールバックモデルは最大 3 個まで。
def test_rejects_fallback_model_exceeding_max() -> None:
    with pytest.raises(ValidationError, match="fallback_model supports a maximum of 3"):
        validate_query_options(QueryOptions(fallback_model=["a", "b", "c", "d"]))


def test_rejects_empty_proxy() -> None:
    with pytest.raises(ValidationError, match="proxy cannot be empty"):
        validate_query_options(QueryOptions(proxy="   "))


# 【補足】fork_session は「既存セッションを分岐する」機能なので、分岐元を示す resume が
# 必須。
def test_rejects_fork_session_without_resume() -> None:
    with pytest.raises(ValidationError, match="fork_session requires resume"):
        validate_query_options(QueryOptions(fork_session=True))


def test_accepts_fork_session_with_resume() -> None:
    validate_query_options(
        QueryOptions(
            fork_session=True,
            resume="123e4567-e89b-12d3-a456-426614174000",
        )
    )


# 【補足】effort(推論の思考量)は low / medium / high / xhigh / max のいずれか。
def test_rejects_invalid_effort() -> None:
    with pytest.raises(ValidationError, match="Invalid effort"):
        validate_query_options(QueryOptions(effort="invalid"))  # type: ignore[arg-type]


def test_accepts_valid_effort() -> None:
    for effort in ("low", "medium", "high", "xhigh", "max"):
        validate_query_options(QueryOptions(effort=effort))  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "field_name",
    [
        "include_directories",
        "extensions",
        "allowed_mcp_server_names",
        "disabled_slash_commands",
        "fallback_model",
    ],
)
# 【補足】リスト型オプションは CLI へカンマ区切りの 1 引数として渡すため、要素自体にカン
# マが含まれると区切りと区別できず別の値に化けてしまう。それを拒否することを確認する。
def test_rejects_comma_in_list_fields(field_name: str) -> None:
    with pytest.raises(ValidationError, match="cannot contain commas"):
        validate_query_options(QueryOptions(**{field_name: ["valid", "invalid,comma"]}))


# 【補足】from_mapping が辞書のキーを QueryOptions の各フィールドへ正しく写すことを確認
# する(agents の systemPrompt はキャメルケースのまま保持)。
def test_from_mapping_parses_all_new_fields() -> None:
    opts = QueryOptions.from_mapping(
        {
            "fork_session": True,
            "resume": VALID_UUID,
            "max_tool_calls": 50,
            "max_subagent_depth": 3,
            "include_directories": ["/dir1", "/dir2"],
            "extra_args": ["--verbose"],
            "extensions": ["ext1"],
            "allowed_mcp_server_names": ["server1"],
            "fallback_model": ["model-a", "model-b"],
            "proxy": "http://proxy:8080",
            "sandbox": True,
            "safe_mode": True,
            "insecure": True,
            "worktree": True,
            "disabled_slash_commands": ["/cmd1"],
            "agents": [{"name": "a", "description": "b", "systemPrompt": "c"}],
        }
    )
    assert opts.fork_session is True
    assert opts.resume == VALID_UUID
    assert opts.max_tool_calls == 50
    assert opts.max_subagent_depth == 3
    assert opts.include_directories == ["/dir1", "/dir2"]
    assert opts.extra_args == ["--verbose"]
    assert opts.extensions == ["ext1"]
    assert opts.allowed_mcp_server_names == ["server1"]
    assert opts.fallback_model == ["model-a", "model-b"]
    assert opts.proxy == "http://proxy:8080"
    assert opts.sandbox is True
    assert opts.safe_mode is True
    assert opts.insecure is True
    assert opts.worktree is True
    assert opts.disabled_slash_commands == ["/cmd1"]
    assert opts.agents == [{"name": "a", "description": "b", "systemPrompt": "c"}]


# 【補足】空の辞書から生成したときの既定値: bool 系は False、それ以外は None(=CLI 引数を
# 付けない)であることを確認する。
def test_from_mapping_defaults_new_fields_to_none() -> None:
    opts = QueryOptions.from_mapping({})
    assert opts.fork_session is False
    assert opts.max_tool_calls is None
    assert opts.max_subagent_depth is None
    assert opts.include_directories is None
    assert opts.extra_args is None
    assert opts.extensions is None
    assert opts.allowed_mcp_server_names is None
    assert opts.fallback_model is None
    assert opts.proxy is None
    assert opts.sandbox is False
    assert opts.safe_mode is False
    assert opts.insecure is False
    assert opts.worktree is False
    assert opts.disabled_slash_commands is None
    assert opts.agents is None
