from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
from typing import Any

import pytest
from qwen_code_sdk import (
    ProcessExitError,
    SDKUserMessage,
    is_sdk_assistant_message,
    is_sdk_partial_assistant_message,
    is_sdk_result_message,
    is_sdk_system_message,
    is_sdk_user_message,
    query,
)

# 【補足】このファイルの役割: Python SDK の非同期 API query() を、conftest.py の
# fake_qwen_path (stream-json を話す偽の qwen CLI)に対して実際にサブプロセス起動して検証
# する統合テスト。単体テスト(tests/unit/)がモックで個々の部品を見るのに対し、ここでは
# 「プロセス起動 → initialize 制御要求 → ユーザーメッセージ送信 → 応答の受信 → close 」
# までの往復全体を確認する。偽 CLI はプロンプト内のキーワード("use tool" / "exit
# nonzero" など)でシナリオを切り替える。@pytest.mark.asyncio は pytest-asyncio プラグイ
# ンの印で、async def のテストをイベントループ上で実行する。
# 【補足】CONTINUED_SESSION_ID は偽 CLI が --continue 指定時に返す固定セッション
# ID(conftest.py と一致させる必要がある)。 VALID_UUID / RESUME_UUID は session_id /
# resume オプションに渡す UUID 形式の値(SDK が UUID 形式を検証するため)。
CONTINUED_SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
VALID_UUID = "123e4567-e89b-12d3-a456-426614174000"
RESUME_UUID = "223e4567-e89b-12d3-a456-426614174000"


# 【補足】query() が返す非同期イテレータ(async for で回せるオブジェクト、Java の Stream
# に近いが非同期)を最後まで読み切り、受け取ったメッセージをリストにして返す補助関数。
# CLI 側が result を返してストリームが閉じるまで待つ。
async def _collect_messages(result: Any) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    async for message in result:
        messages.append(message)
    return messages


# 【補足】predicate() が True になるまで 10ms 間隔でポーリングし、timeout 秒を超えたら失
# 敗させる補助関数。バックグラウンドタスクで受信中のメッセージが「ある状態に達した」こと
# を待つために使う。
async def _wait_for(predicate: Callable[[], bool], timeout: float = 2.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out waiting for expected SDK state")


# 【補足】偽 CLI が返す tool_result メッセージ(content 配列の先頭)の is_error フラグを取
# り出す。 True なら権限が拒否されたことを意味する。
def _tool_result_error_flag(message: dict[str, Any]) -> bool:
    content = message["message"]["content"]
    assert isinstance(content, list)
    return bool(content[0]["is_error"])


# 【補足】最も基本的な 1 ターンの問い合わせ: 文字列プロンプトを渡すと、偽 CLI のエコー応
# 答(assistant)と最終結果(result)がこの順で届くことを確認する。
@pytest.mark.asyncio
async def test_single_turn_query(fake_qwen_path: str) -> None:
    result = query(
        "hello world",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )
    messages = await _collect_messages(result)

    assistant = next(
        message for message in messages if is_sdk_assistant_message(message)
    )
    final = next(message for message in messages if is_sdk_result_message(message))

    assert assistant["message"]["content"][0]["text"] == "Echo: hello world"
    assert final["result"] == "done: hello world"
    await result.close()


# 【補足】include_partial_messages=True で CLI に --include-partial-messages が渡り、ス
# トリーミング途中の差分(stream_event / content_block_delta)が SDK 経由で利用者に届くこ
# とを確認する。
@pytest.mark.asyncio
async def test_include_partial_messages(fake_qwen_path: str) -> None:
    result = query(
        "stream partial",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "include_partial_messages": True,
        },
    )
    messages = await _collect_messages(result)

    partial = next(
        message for message in messages if is_sdk_partial_assistant_message(message)
    )
    assert partial["event"]["type"] == "content_block_delta"
    await result.close()


# 【補足】can_use_tool コールバックを指定しない場合、ツール実行の権限確認(can_use_tool
# 制御要求)は既定で拒否(deny)されることを確認する。安全側に倒す既定動作で、勝手にファイ
# ル書き込みなどが走らないことの保証。
@pytest.mark.asyncio
async def test_default_permission_callback_denies_tool_use(fake_qwen_path: str) -> None:
    result = query(
        "use tool now",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )
    messages = await _collect_messages(result)

    tool_result = next(
        message
        for message in messages
        if is_sdk_user_message(message)
        and isinstance(message["message"]["content"], list)
    )
    assert _tool_result_error_flag(tool_result) is True
    await result.close()


# 【補足】利用者が can_use_tool コールバックを渡した場合、ツール名・入力・提案
# (suggestions)が正しく渡され、{"behavior": "allow"} を返すとツール実行が許可される
# (tool_result の is_error が False)ことを確認する。
@pytest.mark.asyncio
async def test_permission_callback_can_allow_tool_use(fake_qwen_path: str) -> None:
    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        assert tool_name == "write_file"
        assert tool_input["path"] == "demo.txt"
        assert context["suggestions"][0]["type"] == "allow"
        return {"behavior": "allow", "updatedInput": tool_input}

    result = query(
        "create file with use tool",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "can_use_tool": can_use_tool,
        },
    )
    messages = await _collect_messages(result)

    tool_result = next(
        message
        for message in messages
        if is_sdk_user_message(message)
        and isinstance(message["message"]["content"], list)
    )
    assert _tool_result_error_flag(tool_result) is False
    await result.close()


# 【補足】CLI から SDK が知らない subtype の control_request が来たとき、SDK がハングせ
# ずエラー応答を返すことを確認する。偽 CLI はエラー応答を受け取った場合だけ
# "unknown-control: ..." の結果を返す(それ以外なら終了コード 3 で落ちる)。
@pytest.mark.asyncio
async def test_unknown_control_requests_are_rejected(fake_qwen_path: str) -> None:
    result = query(
        "request unknown control",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )
    messages = await _collect_messages(result)

    final = next(message for message in messages if is_sdk_result_message(message))
    assert final["result"] == "unknown-control: request unknown control"
    await result.close()


# 【補足】会話中の動的な制御 API(supported_commands / mcp_server_status / set_model /
# set_permission_mode)を検証する。手順:
#  1. プロンプトを非同期ジェネレータで渡し、1 ターン目を送った後は release_input イベン
#     トが立つまで入力を閉じない(入力ストリームが開いている間はセッションが生きているの
#     で、途中で制御要求を送れる)。
#  2. 受信は consume() をバックグラウンドタスク(asyncio.create_task)で回し、1 ターン目
#     の result が届くまで待つ。
#  3. 制御 API を呼び、応答と、モデル/権限モード変更後に再送される system メッセージの内
#     容を確認する。
@pytest.mark.asyncio
async def test_dynamic_controls_and_status(fake_qwen_path: str) -> None:
    release_input = asyncio.Event()

    async def prompts() -> AsyncIterator[SDKUserMessage]:
        yield {
            "type": "user",
            "session_id": VALID_UUID,
            "message": {
                "role": "user",
                "content": "first turn",
            },
            "parent_tool_use_id": None,
        }
        await release_input.wait()

    result = query(
        prompts(),
        {
            "path_to_qwen_executable": fake_qwen_path,
            "session_id": VALID_UUID,
        },
    )

    messages: list[dict[str, Any]] = []

    async def consume() -> list[dict[str, Any]]:
        async for message in result:
            messages.append(message)
        return messages

    collector = asyncio.create_task(consume())
    await _wait_for(lambda: any(is_sdk_result_message(message) for message in messages))

    assert await result.supported_commands() == {
        "commands": [
            "initialize",
            "interrupt",
            "set_model",
            "set_permission_mode",
        ]
    }
    assert await result.mcp_server_status() == {"servers": []}

    await result.set_model("new-model")
    await result.set_permission_mode("plan")
    release_input.set()
    await collector

    system_messages = [
        message for message in messages if is_sdk_system_message(message)
    ]
    assert any(message["model"] == "new-model" for message in system_messages)
    assert any(message["permission_mode"] == "plan" for message in system_messages)
    await result.close()


# 【補足】セッション指定の 3 方式を確認する:
# - session_id: 指定した ID がそのまま使われ、全メッセージの session_id が一致する
# - resume: 既存セッション ID を再開(CLI に --resume が渡る)
# - continue_session: 直近セッションの継続(CLI に --continue が渡り、偽 CLI は固定 ID を
#   返す) get_session_id() が CLI から届いた ID を反映していることも併せて確認している。
@pytest.mark.asyncio
async def test_session_id_resume_and_continue(fake_qwen_path: str) -> None:
    explicit = query(
        "hello explicit",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "session_id": VALID_UUID,
        },
    )
    explicit_messages = await _collect_messages(explicit)
    assert explicit.get_session_id() == VALID_UUID
    assert all(message["session_id"] == VALID_UUID for message in explicit_messages)
    await explicit.close()

    resumed = query(
        "hello resume",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "resume": RESUME_UUID,
        },
    )
    resumed_messages = await _collect_messages(resumed)
    assert resumed.get_session_id() == RESUME_UUID
    assert all(message["session_id"] == RESUME_UUID for message in resumed_messages)
    await resumed.close()

    continued = query(
        "hello continue",
        {
            "path_to_qwen_executable": fake_qwen_path,
            "continue_session": True,
        },
    )
    continued_messages = await _collect_messages(continued)
    assert continued.get_session_id() == CONTINUED_SESSION_ID
    assert any(
        message["session_id"] == CONTINUED_SESSION_ID for message in continued_messages
    )
    await continued.close()


# 【補足】CLI プロセスが非 0 の終了コードで落ちたとき、メッセージ読み取り側に
# ProcessExitError(終了コード 9 を含む)が伝わることを確認する。これが無いと利用者は CLI
# のクラッシュに気付けず、ストリームが単に終わったように見えてしまう。
@pytest.mark.asyncio
async def test_non_zero_process_exit_is_propagated(fake_qwen_path: str) -> None:
    result = query(
        "please exit nonzero",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )

    with pytest.raises(ProcessExitError, match="code 9"):
        await _collect_messages(result)

    await result.close()


# 【補足】async with query(...) as result: の形(非同期コンテキストマネージャ。Java の
# try-with-resources に相当)で使えて、ブロックを抜けると自動で close され、is_closed()
# が True になることを確認する。
@pytest.mark.asyncio
async def test_async_context_manager(fake_qwen_path: str) -> None:
    async with query(
        "hello context",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    ) as result:
        messages = await _collect_messages(result)

    assert result.is_closed()
    final = next(m for m in messages if is_sdk_result_message(m))
    assert final["result"] == "done: hello context"
