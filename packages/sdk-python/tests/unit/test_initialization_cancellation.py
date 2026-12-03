from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import pytest
from qwen_code_sdk import Query, QueryOptions, SDKUserMessage, TimeoutOptions
from test_query_core import VALID_UUID, FakeTransport, _wait_for_request


# 【補足】このファイルの役割: Query(src/qwen_code_sdk/query.py)の初期化ハンドシェイク待
# ちとキャンセル(asyncio の CancelledError)の相互作用を検証する単体テスト。 Query は開始
# 時に "initialize" 制御要求を CLI に送り、その応答が来るまで他の制御 API 呼び出しやユー
# ザー入力の送信を待たせる(_wait_initialized() で asyncio.shield により共有タスクを待つ)
# 。ここでは「1 つの待機者をキャンセルしても、共有の初期化や他の呼び出し・入力送信が巻き
# 添えで止まらないこと」と「クエリが閉じられたら待機者がぶら下がったまま残らないこと」を
# 確認する。 FakeTransport / VALID_UUID / _wait_for_request は test_query_core.py で定義
# されたテスト用部品を再利用している。
#
# 【補足】initialize 要求にだけは自動応答せず保留し(テスト側が任意のタイミングで応答を
# push する)、それ以外の制御要求には即座に {"answered": <subtype>} で成功応答する偽トラ
# ンスポート。初期化が「まだ終わっていない」状態を意図的に作るためのもの。
class DelayedInitializeTransport(FakeTransport):
    """Hold initialization and answer later controls without a CLI process."""

    # CLI プロセスなしで、初期化だけを保留し、後続の制御要求には応答するトランスポート。

    def write(self, data: str) -> None:
        super().write(data)
        request = self.writes[-1]
        if request.get("type") != "control_request":
            return
        subtype = request["request"]["subtype"]
        if subtype != "initialize":
            self.push(
                {
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": request["request_id"],
                        "response": {"answered": subtype},
                    },
                }
            )


# 【補足】テスト対象の Query を組み立てる。prompt_kind が "single" なら文字列プロンプト
# (単発ターン)、 "stream" なら非同期ジェネレータ(ストリーム入力)で生成し、両方の入力経路
# で同じ性質が成り立つかを検証する。制御要求のタイムアウトは 2 秒に短縮している。
def make_query(transport: FakeTransport, prompt_kind: str) -> Query:
    async def input_messages() -> AsyncIterator[SDKUserMessage]:
        yield {
            "type": "user",
            "session_id": VALID_UUID,
            "message": {"role": "user", "content": "independent prompt"},
            "parent_tool_use_id": None,
        }

    return Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(timeout=TimeoutOptions(control_request=2.0)),
        prompt="independent prompt" if prompt_kind == "single" else input_messages(),
        session_id=VALID_UUID,
    )


# 【補足】初期化待ちの最中に一方の呼び出し(first = supported_commands)をキャンセルして
# も、
#  - 独立した別の呼び出し(mcp_server_status)は初期化完了後に正常に応答を得る
#  - 後から呼んだ get_available_models も動く
#  - ユーザー入力はちょうど 1 回だけ送信される(キャンセルで消えたり二重送信されたりしな
#    い)
#  - クエリもトランスポートも閉じられないことを確認する。parametrize で prompt_kind と
#    cancel_waiter の 4 通りを実行する。 asyncio.shield が無いと、1 つ目の待機者のキャン
#    セルが共有の初期化タスクまで伝播し、全体が壊れてしまう。
@pytest.mark.asyncio
@pytest.mark.parametrize("prompt_kind", ["single", "stream"])
@pytest.mark.parametrize("cancel_waiter", [False, True])
async def test_cancelling_one_waiter_preserves_other_callers_and_input(
    prompt_kind: str, cancel_waiter: bool
) -> None:
    transport = DelayedInitializeTransport()
    result = make_query(transport, prompt_kind)
    first = asyncio.create_task(result.supported_commands())
    calls = [first]
    try:
        init = await _wait_for_request(transport, "initialize")
        independent = asyncio.create_task(result.mcp_server_status())
        calls.append(independent)
        await asyncio.sleep(0)
        assert not first.done() and not independent.done()
        if cancel_waiter:
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first

        transport.push(
            {
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": init["request_id"],
                    "response": {},
                },
            }
        )
        _, pending = await asyncio.wait(calls, timeout=1.0)
        assert not pending
        assert not independent.cancelled()
        assert independent.result() == {"answered": "mcp_server_status"}
        if not cancel_waiter:
            assert first.result() == {"answered": "supported_commands"}
        assert await result.get_available_models() == {
            "answered": "get_available_models"
        }
        assert sum(message.get("type") == "user" for message in transport.writes) == 1
        assert not result.is_closed() and not transport.closed
    finally:
        for call in calls:
            if not call.done():
                call.cancel()
        await asyncio.gather(*calls, return_exceptions=True)
        await result.close()


# 【補足】初期化待ちの最中にクエリが終了した場合(close() を呼ぶ / initialize がエラー応
# 答で拒否される)、
#  - 初期化を待っていた呼び出しはキャンセルまたは RuntimeError で終わる(永久に待ち続けな
#    い)
#  - 入力送信タスク(_input_task)も止まり、ユーザー入力は送られない(writes は initialize
#    の 1 件だけ)
#  - Query とトランスポートが閉じ、初期化タスクも完了していることを確認する。ハングする
#    と asyncio.wait(timeout=0.2) で pending が残りテストが失敗する。
@pytest.mark.asyncio
@pytest.mark.parametrize("prompt_kind", ["single", "stream"])
@pytest.mark.parametrize("termination", ["close", "initialization_error"])
async def test_initialization_waiters_stop_when_the_query_closes(
    prompt_kind: str, termination: str
) -> None:
    transport = DelayedInitializeTransport()
    result = make_query(transport, prompt_kind)
    call: asyncio.Task[Any] = asyncio.create_task(result.supported_commands())
    try:
        init = await _wait_for_request(transport, "initialize")
        if termination == "close":
            await result.close()
        else:
            transport.push(
                {
                    "type": "control_response",
                    "response": {
                        "subtype": "error",
                        "request_id": init["request_id"],
                        "error": "initialization rejected",
                    },
                }
            )
        assert result._input_task is not None
        _, pending = await asyncio.wait([call, result._input_task], timeout=0.2)
        assert not pending
        assert call.cancelled() or isinstance(call.exception(), RuntimeError)
        assert result._input_task.cancelled() or result._input_task.exception() is None
        assert result.is_closed() and transport.closed
        assert len(transport.writes) == 1
        assert result._initialize_task is not None and result._initialize_task.done()
    finally:
        if not call.done():
            call.cancel()
        await asyncio.gather(call, return_exceptions=True)
        await result.close()
