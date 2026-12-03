from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any, cast

import pytest
from qwen_code_sdk.errors import AbortError, ControlRequestTimeoutError
from qwen_code_sdk.json_lines import parse_json_line
from qwen_code_sdk.query import Query
from qwen_code_sdk.types import QueryOptions, TimeoutOptions

# 【補足】このファイルの役割: Python SDK の中核クラス Query(src/qwen_code_sdk/query.py)
# の単体テスト。 Query は CLI サブプロセスとの通信路(Transport)の上で、
#  - 制御プロトコル(control_request / control_response / control_cancel_request)の送受信
#    と request_id による対応付け
#  - 受信メッセージの振り分け(_message_router)と、利用者向け非同期イテレータへの受け渡し
#  - 権限確認コールバック(can_use_tool)の呼び出しとタイムアウト・キャンセル
#  - セッション ID の決定(resume / fork_session)を担う。ここでは本物の CLI を起動せず、
#    メモリ上のキューで動く FakeTransport を差し込んで、 CLI 側の振る舞い(応答・要求)を
#    テストから push して再現する。この FakeTransport / _wait_for_request / VALID_UUID
#    は test_initialization_cancellation.py からも import される。
# 【補足】_EOF はストリーム終端を表す番兵(sentinel)オブジェクト。read_messages()がこれを
# 受け取るとループを抜ける。
VALID_UUID = "123e4567-e89b-12d3-a456-426614174000"
_EOF = object()


# 【補足】本物の ProcessTransport(src/qwen_code_sdk/transport.py、CLI を子プロセスとして
# 起動)の代わりに使う偽物。
#  - write(): SDK→CLI に送られた NDJSON 1 行を解析して writes に記録する(テストは
#    writes を見て送信内容を検証)
#  - push(): CLI→SDK 方向のメッセージをキューに積む(CLI からの応答・要求を模擬)
#  - read_messages(): キューから取り出して非同期ジェネレータとして返す。close() で _EOF
#    が積まれて終わる Python はダックタイピング(同じメソッドを持っていれば型として通る)
#    なので、Transport を継承していなくても差し込める。ただし型チェッカー向けに呼び出し
#    側で "# type: ignore[arg-type]" を付けている。
class FakeTransport:
    def __init__(self) -> None:
        self.writes: list[dict[str, Any]] = []
        self.exit_error: Exception | None = None
        self.closed = False
        self.close_calls = 0
        self.input_closed = False
        self._queue: asyncio.Queue[dict[str, Any] | object] = asyncio.Queue()

    async def start(self) -> None:
        return None

    def write(self, data: str) -> None:
        self.writes.append(parse_json_line(data))

    async def drain(self) -> None:
        return None

    def end_input(self) -> None:
        self.input_closed = True

    async def read_messages(self):  # type: ignore[no-untyped-def]
        while True:
            item = await self._queue.get()
            if item is _EOF:
                break
            yield item

    async def close(self) -> None:
        self.closed = True
        self.close_calls += 1
        self.input_closed = True
        self._queue.put_nowait(_EOF)

    def push(self, payload: dict[str, Any]) -> None:
        self._queue.put_nowait(payload)


# 【補足】条件が True になるまで 10ms 間隔でポーリングする補助関数(既定 1 秒でタイムアウ
# トし AssertionError)。
async def _wait_for(predicate: Callable[[], bool], timeout: float = 1.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out waiting for test condition")


# 【補足】SDK が指定 subtype の control_request を送信するまで待ち、その要求(request_id
# を含む)を返す。テストはこの request_id を使って、CLI 側の応答(control_response)を
# push する。
async def _wait_for_request(
    transport: FakeTransport,
    subtype: str,
    timeout: float = 1.0,
) -> dict[str, Any]:
    await _wait_for(
        lambda: any(
            payload.get("type") == "control_request"
            and payload.get("request", {}).get("subtype") == subtype
            for payload in transport.writes
        ),
        timeout=timeout,
    )
    for payload in transport.writes:
        if (
            payload.get("type") == "control_request"
            and payload.get("request", {}).get("subtype") == subtype
        ):
            return payload
    raise AssertionError(f"missing control request: {subtype}")


# 【補足】CLI から送った要求(request_id)に対して、SDK が control_response を書き戻すまで
# 待ってそれを返す。
async def _wait_for_control_response(
    transport: FakeTransport,
    request_id: str,
    timeout: float = 1.0,
) -> dict[str, Any]:
    await _wait_for(
        lambda: any(
            payload.get("type") == "control_response"
            and payload.get("response", {}).get("request_id") == request_id
            for payload in transport.writes
        ),
        timeout=timeout,
    )
    for payload in transport.writes:
        if (
            payload.get("type") == "control_response"
            and payload.get("response", {}).get("request_id") == request_id
        ):
            return payload
    raise AssertionError(f"missing control response: {request_id}")


# 【補足】多くのテストの共通前処理。タイムアウトを 0.05 秒に短縮した Query を開始し、
#  1. SDK が送る initialize 要求を待つ
#  2. それに成功応答を push して初期化を完了させる
#  3. プロンプト "hello" が user メッセージとして送信されるまで待つところまで進めた状態
#     の Query を返す。
async def _start_query(transport: FakeTransport) -> Query:
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            timeout=TimeoutOptions(
                can_use_tool=0.05,
                control_request=0.05,
                stream_close=0.05,
            )
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()

    init_request = await _wait_for_request(transport, "initialize")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {},
            },
        }
    )
    await _wait_for(
        lambda: any(payload.get("type") == "user" for payload in transport.writes)
    )
    return query


# 【補足】CLI から未知の subtype の control_request が来たら、SDK がエラーの
# control_response を返すことを確認する。応答しないと CLI 側がその要求の応答を待ち続けて
# しまうため。
@pytest.mark.asyncio
async def test_unknown_control_request_returns_error_response() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    transport.push(
        {
            "type": "control_request",
            "request_id": "unknown-1",
            "request": {
                "subtype": "something_new",
            },
        }
    )

    response = await _wait_for_control_response(transport, "unknown-1")

    assert response["response"]["subtype"] == "error"
    assert "Unknown control request subtype" in response["response"]["error"]
    await query.close()


# 【補足】SDK→CLI の制御要求に CLI が応答しない場合、設定したタイムアウト(0.05 秒)で
# ControlRequestTimeoutError(エラーメッセージに subtype 名を含む)になることを確認する。
@pytest.mark.asyncio
async def test_control_request_times_out() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    with pytest.raises(ControlRequestTimeoutError, match="supported_commands"):
        await query.supported_commands()

    await query.close()


# 【補足】SDK が送った制御要求を CLI が control_cancel_request で取り消したら、待ってい
# た呼び出し元に AbortError が伝わることを確認する。
@pytest.mark.asyncio
async def test_control_request_cancel_propagates_abort_error() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    task = asyncio.create_task(query.supported_commands())
    request = await _wait_for_request(transport, "supported_commands")
    transport.push(
        {
            "type": "control_cancel_request",
            "request_id": request["request_id"],
        }
    )

    with pytest.raises(AbortError, match="Control request cancelled"):
        await task

    await query.close()


# 【補足】CLI から来た can_use_tool 要求の処理中(コールバックが待機中)にその要求がキャン
# セルされても、メッセージルーター(受信ループ)が止まらず、並行して送った別の制御要求
# (supported_commands)の応答を受け取れることを確認する。検証ポイント:
#  - コールバックに渡される cancel_event は要求ごとの専用イベントで、Query 全体の
#    _cancel_event とは別物
#  - control_cancel_request を受けると cancel_event がセットされ、コールバックが中断を検
#    知できる
#  - キャンセル済みの要求(incoming-1)には control_response を返さないもしルーターがコー
#    ルバックの完了を同期的に待つ実装だと、ここでデッドロックしてしまう。
@pytest.mark.asyncio
async def test_incoming_control_request_cancel_does_not_block_router() -> None:
    transport = FakeTransport()
    started = asyncio.Event()
    cancelled = asyncio.Event()
    captured_cancel_events: list[asyncio.Event] = []

    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        assert tool_name == "write_file"
        assert tool_input["path"] == "demo.txt"
        cancel_event = cast(asyncio.Event, context["cancel_event"])
        captured_cancel_events.append(cancel_event)
        started.set()
        try:
            await cancel_event.wait()
            cancelled.set()
            return {"behavior": "deny", "message": "Cancelled"}
        except asyncio.CancelledError:
            if cancel_event.is_set():
                cancelled.set()
            raise

    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            can_use_tool=can_use_tool,
            timeout=TimeoutOptions(
                can_use_tool=1.0,
                control_request=0.2,
                stream_close=0.05,
            ),
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()

    init_request = await _wait_for_request(transport, "initialize")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {},
            },
        }
    )
    await _wait_for(
        lambda: any(payload.get("type") == "user" for payload in transport.writes)
    )

    transport.push(
        {
            "type": "control_request",
            "request_id": "incoming-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "write_file",
                "tool_use_id": "tool-1",
                "input": {"path": "demo.txt", "content": "hello"},
                "permission_suggestions": [],
                "blocked_path": None,
            },
        }
    )

    await _wait_for(lambda: started.is_set())
    assert captured_cancel_events[0] is not query._cancel_event

    supported_commands_task = asyncio.create_task(query.supported_commands())
    supported_request = await _wait_for_request(transport, "supported_commands")

    transport.push(
        {
            "type": "control_cancel_request",
            "request_id": "incoming-1",
        }
    )
    await _wait_for(lambda: cancelled.is_set())

    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": supported_request["request_id"],
                "response": {"commands": ["supported_commands"]},
            },
        }
    )

    assert await supported_commands_task == {"commands": ["supported_commands"]}
    assert all(
        not (
            payload.get("type") == "control_response"
            and payload.get("response", {}).get("request_id") == "incoming-1"
        )
        for payload in transport.writes
    )
    await query.close()


# 【補足】can_use_tool 要求に含まれる blocked_path(アクセスがブロックされたパス)や
# suggestions、cancel_event がコールバックの context 引数に正しく渡され、コールバックの
# 戻り値(deny とメッセージ)がそのまま成功応答として CLI に返ることを確認する。
@pytest.mark.asyncio
async def test_permission_request_passes_blocked_path_to_callback() -> None:
    transport = FakeTransport()
    captured_context: dict[str, Any] | None = None

    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        nonlocal captured_context
        assert tool_name == "write_file"
        assert tool_input["path"] == "demo.txt"
        captured_context = context
        return {"behavior": "deny", "message": "blocked"}

    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            can_use_tool=can_use_tool,
            timeout=TimeoutOptions(
                can_use_tool=1.0,
                control_request=0.2,
                stream_close=0.05,
            ),
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()

    init_request = await _wait_for_request(transport, "initialize")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {},
            },
        }
    )
    await _wait_for(
        lambda: any(payload.get("type") == "user" for payload in transport.writes)
    )

    transport.push(
        {
            "type": "control_request",
            "request_id": "incoming-2",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "write_file",
                "tool_use_id": "tool-2",
                "input": {"path": "demo.txt", "content": "hello"},
                "permission_suggestions": [],
                "blocked_path": "/tmp/demo.txt",
            },
        }
    )

    response = await _wait_for_control_response(transport, "incoming-2")

    assert captured_context is not None
    assert isinstance(captured_context["cancel_event"], asyncio.Event)
    assert captured_context["suggestions"] == []
    assert captured_context["blocked_path"] == "/tmp/demo.txt"
    assert response["response"]["subtype"] == "success"
    assert response["response"]["response"] == {
        "behavior": "deny",
        "message": "blocked",
    }
    await query.close()


# 【補足】コールバック自身が CancelledError を投げた場合でも、SDK が例外で落ちずに
# 「deny(Permission check failed: callback cancelled)」を CLI へ返すことを確認する。安全
# 側(拒否)に倒す設計。
@pytest.mark.asyncio
async def test_permission_request_cancelled_callback_returns_deny() -> None:
    transport = FakeTransport()

    async def can_use_tool(
        tool_name: str,
        tool_input: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        assert tool_name == "write_file"
        assert tool_input["path"] == "demo.txt"
        assert isinstance(context["cancel_event"], asyncio.Event)
        raise asyncio.CancelledError()

    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            can_use_tool=can_use_tool,
            timeout=TimeoutOptions(
                can_use_tool=1.0,
                control_request=0.2,
                stream_close=0.05,
            ),
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()

    init_request = await _wait_for_request(transport, "initialize")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {},
            },
        }
    )
    await _wait_for(
        lambda: any(payload.get("type") == "user" for payload in transport.writes)
    )

    transport.push(
        {
            "type": "control_request",
            "request_id": "incoming-3",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "write_file",
                "tool_use_id": "tool-3",
                "input": {"path": "demo.txt", "content": "hello"},
                "permission_suggestions": [],
                "blocked_path": None,
            },
        }
    )

    response = await _wait_for_control_response(transport, "incoming-3")

    assert response["response"]["subtype"] == "success"
    assert response["response"]["response"] == {
        "behavior": "deny",
        "message": "Permission check failed: callback cancelled",
    }
    await query.close()


# 【補足】致命的エラーで Query を終了させる内部処理 _finish_with_error() が、応答待ちの
# 制御要求をそのエラーで失敗させ、 Query とトランスポートを閉じることを確認する。待機者
# が永久に待ち続けないための保証。
@pytest.mark.asyncio
async def test_finish_with_error_closes_transport_and_fails_pending_requests() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    supported_commands_task = asyncio.create_task(query.supported_commands())
    await _wait_for_request(transport, "supported_commands")

    await query._finish_with_error(RuntimeError("boom"))

    with pytest.raises(RuntimeError, match="boom"):
        await supported_commands_task

    assert query.is_closed() is True
    assert transport.closed is True


# 【補足】close() 後に制御 API を呼ぶと「Query is closed」の RuntimeError になることを確
# 認する。
@pytest.mark.asyncio
async def test_ensure_started_raises_after_close() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    await query.close()

    with pytest.raises(RuntimeError, match="Query is closed"):
        await query.supported_commands()


# 【補足】非同期イテレータを読み切った後に __anext__() を再度呼んでも、ブロックせず即座
# に StopAsyncIteration になることを確認する。
@pytest.mark.asyncio
async def test_anext_after_exhaustion_raises_stop_async_iteration() -> None:
    """After the async iterator is exhausted, subsequent __anext__ calls must
    raise StopAsyncIteration immediately instead of blocking."""
    # 非同期イテレータを読み切った後の __anext__ 呼び出しは、ブロックせず直ちに
    # StopAsyncIteration を送出しなければならない。
    transport = FakeTransport()
    query = await _start_query(transport)

    # Deliver one assistant message, then a result to end the turn.
    # アシスタントメッセージを 1 件届け、続けて結果を送ってターンを終了する。
    transport.push(
        {
            "type": "assistant",
            "session_id": VALID_UUID,
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "hi"}],
            },
        }
    )
    transport.push(
        {
            "type": "result",
            "session_id": VALID_UUID,
            "result": "done",
            "is_error": False,
            "duration_ms": 10,
            "duration_api_ms": 5,
            "num_turns": 1,
        }
    )
    # Signal end of transport stream so the router finishes naturally.
    # トランスポートのストリーム終了を通知し、ルーターが自然に処理を終えられるようにする
    # 。
    await transport.close()

    # Consume all messages until exhaustion.
    # メッセージが尽きるまですべて読み取る。
    messages: list[Any] = []
    with pytest.raises(StopAsyncIteration):
        while True:
            messages.append(await query.__anext__())

    assert len(messages) >= 1

    # The iterator is now exhausted — a second call must raise immediately.
    # イテレーターはすでに終端に達しているため、2
    # 回目の呼び出しは直ちに例外を送出する必要が
    # ある。
    with pytest.raises(StopAsyncIteration):
        await query.__anext__()


# 【補足】initialize がタイムアウトして失敗した場合、エラーは利用者のイテレーション
# (__anext__)に伝わり、かつ asyncio の「Task exception was never retrieved」警告(例外が
# 誰にも回収されないタスクがあると出る)が出ないことを確認する。 recwarn は pytest が発生
# した警告を記録するフィクスチャ。
@pytest.mark.asyncio
async def test_initialize_failure_no_unhandled_task_exception(
    recwarn: pytest.WarningsChecker,
) -> None:
    """When _initialize fails, no 'Task exception was never retrieved' warning
    should appear — _finish_with_error already surfaces the error."""
    # _initialize が失敗しても「Task exception was never retrieved
    # 」警告は出てはならない。
    # エラーは _finish_with_error がすでに利用者側へ伝えているため。
    transport = FakeTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            timeout=TimeoutOptions(
                can_use_tool=0.05,
                control_request=0.05,
                stream_close=0.05,
            )
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()

    # Let the initialize request time out — this triggers _finish_with_error
    # inside _initialize.
    # initialize の要求をタイムアウトさせ、_initialize 内の _finish_with_error
    # を発動させる。
    init_request = await _wait_for_request(transport, "initialize")
    assert init_request is not None  # init was sent
    # 初期化の要求が送信された。

    # Don't respond to initialize — let the control-request timeout fire.
    # The error propagates through _message_queue.
    # initialize に応答せず、制御要求をタイムアウトさせる。エラーは _message_queue
    # 経由で伝わる。
    with pytest.raises(ControlRequestTimeoutError):
        await query.__anext__()

    await query.close()

    # Give the event loop a moment to report any unhandled task exceptions.
    # 未処理のタスク例外があれば報告できるよう、イベントループに少し時間を与える。
    await asyncio.sleep(0.1)

    # No "Task exception was never retrieved" warnings should have appeared.
    # "Task exception was never retrieved" という警告が出ていないことを確認する。
    task_warnings = [w for w in recwarn.list if "never retrieved" in str(w.message)]
    assert task_warnings == []


# 【補足】set_effort("high") が effort 付きの set_effort 制御要求を送り、応答の
# applied(実際に適用されたか)を bool で返すことを確認する。 effort は推論の思考量
# (thinking budget 等)の段階指定。
@pytest.mark.asyncio
async def test_set_effort_sends_control_request() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    task = asyncio.create_task(query.set_effort("high"))
    request = await _wait_for_request(transport, "set_effort")

    assert request["request"]["effort"] == "high"

    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request["request_id"],
                "response": {
                    "subtype": "set_effort",
                    "effort": "high",
                    "applied": True,
                    "override": {
                        "source": "extra_body",
                        "field": "thinking_budget",
                    },
                },
            },
        }
    )

    result = await task
    assert result is True
    await query.close()


# 【補足】set_effort_status() は bool ではなく詳細(applied と、他の設定に上書きされた場
# 合の override 情報)を返すことを確認する。例: extra_body の thinking_budget が明示され
# ていると effort は適用されない(applied=False)。
@pytest.mark.asyncio
async def test_set_effort_status_returns_override() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    task = asyncio.create_task(query.set_effort_status("max"))
    request = await _wait_for_request(transport, "set_effort")
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request["request_id"],
                "response": {
                    "subtype": "set_effort",
                    "effort": "max",
                    "applied": False,
                    "override": {
                        "source": "extra_body",
                        "field": "thinking_budget",
                    },
                },
            },
        }
    )

    assert await task == {
        "applied": False,
        "override": {
            "source": "extra_body",
            "field": "thinking_budget",
        },
    }
    await query.close()


# 【補足】get_available_models() が対応する制御要求を送り、CLI の応答をそのまま返すこと
# を確認する。
@pytest.mark.asyncio
async def test_get_available_models_sends_control_request() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    task = asyncio.create_task(query.get_available_models())
    request = await _wait_for_request(transport, "get_available_models")

    assert request["request"]["subtype"] == "get_available_models"

    models = [{"id": "qwen-max", "label": "Qwen Max"}]
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request["request_id"],
                "response": {"subtype": "get_available_models", "models": models},
            },
        }
    )

    result = await task
    assert result == {"subtype": "get_available_models", "models": models}
    await query.close()


# 【補足】get_context_usage(show_details=True) が show_details 付きの要求を送り、コンテ
# キストウィンドウ使用量の応答を返すことを確認する。
@pytest.mark.asyncio
async def test_get_context_usage_sends_control_request() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    task = asyncio.create_task(query.get_context_usage(show_details=True))
    request = await _wait_for_request(transport, "get_context_usage")

    assert request["request"]["show_details"] is True

    context_data = {"used_tokens": 1000, "total_tokens": 200000}
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request["request_id"],
                "response": context_data,
            },
        }
    )

    result = await task
    assert result == context_data
    await query.close()


# 【補足】get_usage_info(time_range="week") が要求では "range" キーに変換して送られる
# (Python 側の引数名とプロトコル上のキー名が異なる)ことと、応答がそのまま返ることを確認
# する。
@pytest.mark.asyncio
async def test_get_usage_info_sends_control_request() -> None:
    transport = FakeTransport()
    query = await _start_query(transport)

    task = asyncio.create_task(query.get_usage_info(time_range="week"))
    request = await _wait_for_request(transport, "get_usage_info")

    assert request["request"]["range"] == "week"

    usage_data = {"range": "week", "summary": {"totalTokens": 50000}}
    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": request["request_id"],
                "response": usage_data,
            },
        }
    )

    result = await task
    assert result == usage_data
    await query.close()


# 【補足】QueryOptions の effort が initialize 要求に含まれ、initialize 応答の
# effort_status が initial_effort_status プロパティとして(effort キーを除いた形で)参照で
# きることを確認する。
@pytest.mark.asyncio
async def test_initialize_sends_effort() -> None:
    transport = FakeTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            effort="high",
            timeout=TimeoutOptions(
                can_use_tool=0.05,
                control_request=0.05,
                stream_close=0.05,
            ),
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )
    await query._ensure_started()

    init_request = await _wait_for_request(transport, "initialize")
    assert init_request["request"]["effort"] == "high"

    transport.push(
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": init_request["request_id"],
                "response": {
                    "effort_status": {
                        "effort": "high",
                        "applied": False,
                        "override": {
                            "source": "samplingParams",
                            "field": "enable_thinking",
                        },
                        "reason": "samplingParams.enable_thinking takes precedence",
                    }
                },
            },
        }
    )
    await query._initialize_task
    assert query.initial_effort_status == {
        "applied": False,
        "override": {
            "source": "samplingParams",
            "field": "enable_thinking",
        },
        "reason": "samplingParams.enable_thinking takes precedence",
    }
    await query.close()


# 【補足】async with query as q: の形で使え、__aenter__ が自分自身を返し、ブロックを抜け
# ると close されることを確認する。
@pytest.mark.asyncio
async def test_async_context_manager_closes_on_exit() -> None:
    transport = FakeTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(
            timeout=TimeoutOptions(
                can_use_tool=0.05,
                control_request=0.05,
                stream_close=0.05,
            )
        ),
        prompt="hello",
        session_id=VALID_UUID,
    )

    async with query as q:
        assert q is query
        assert not q.is_closed()

    assert query.is_closed() is True


# 【補足】同期版 SyncQuery でも、読み切った後の next() がキュー待ちでブロックせず即
# StopIteration になることを確認する。 object.__new__ で __init__ を呼ばずにインスタンス
# を作り(スレッドを起動しない)、内部キューだけ手で用意している。
def test_sync_next_after_exhaustion_raises_stop_iteration() -> None:
    """After the sync iterator is exhausted, subsequent __next__ calls must
    raise StopIteration immediately instead of blocking on queue.get()."""
    # 同期イテレータを読み切った後の __next__ 呼び出しは、queue.get() で待たずに
    # 直ちに StopIteration を送出しなければならない。
    from queue import Queue

    from qwen_code_sdk.sync_query import _STOP, SyncQuery

    # Build a minimal SyncQuery without spawning the real event-loop thread.
    # 実際のイベントループのスレッドを起動せず、最小限の SyncQuery を組み立てる。
    sq = object.__new__(SyncQuery)
    sq._queue = Queue()
    sq._exhausted = False

    # Put one message then the sentinel.
    # メッセージを 1 件入れ、その後に終端を示す値を入れる。
    msg_payload = {
        "type": "assistant",
        "message": {"role": "assistant", "content": []},
    }
    sq._queue.put(msg_payload)
    sq._queue.put(_STOP)

    # First call returns the message.
    # 1 回目の呼び出しはメッセージを返す。
    msg = next(sq)
    assert msg["type"] == "assistant"

    # Second call should exhaust.
    # 2 回目の呼び出しで終端に達する。
    with pytest.raises(StopIteration):
        next(sq)

    # Third call must raise immediately, not block.
    # 3 回目の呼び出しは待機せず、直ちに例外を送出する必要がある。
    with pytest.raises(StopIteration):
        next(sq)


# 【補足】fork_session=True + resume の場合、元セッションを分岐して新しいセッション
# ID(UUID 形式)が採番されることを確認する。
def test_fork_session_generates_new_session_id() -> None:
    """fork_session=True should produce a session ID different from resume."""
    # fork_session=True では、resume で指定した ID とは異なるセッション ID
    # が生成されるべき。
    from qwen_code_sdk.query import query as query_factory

    resume_id = VALID_UUID
    q = query_factory(
        prompt="hello",
        options=QueryOptions(fork_session=True, resume=resume_id),
    )

    assert q.get_session_id() != resume_id
    import re

    assert re.match(
        r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
        q.get_session_id(),
    )


# 【補足】fork_session=True で session_id も明示した場合は、その ID が分岐先として使われ
# ることを確認する。
def test_fork_session_uses_explicit_session_id() -> None:
    """fork_session=True with session_id should use the explicit ID."""
    # fork_session=True かつ session_id 指定時は、明示した ID を使うべき。
    from qwen_code_sdk.query import query as query_factory

    resume_id = VALID_UUID
    fork_id = "234e5678-e89b-12d3-a456-426614174001"
    q = query_factory(
        prompt="hello",
        options=QueryOptions(
            fork_session=True,
            resume=resume_id,
            session_id=fork_id,
        ),
    )

    assert q.get_session_id() == fork_id
    assert q.get_session_id() != resume_id


# 【補足】_session_id_locked は「SDK が決めたセッション ID を CLI からの報告で上書きさせ
# ない」フラグ。 fork 時は CLI 側が実際の ID を確定させるため、ロックしない(False)ことを
# 確認する。
def test_fork_session_unlocks_session_id() -> None:
    """fork_session=True should not lock the session ID, allowing CLI to correct it."""
    # fork_session=True ではセッション ID をロックせず、CLI 側が正しい ID
    # に訂正できるようにするべき。
    transport = FakeTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(fork_session=True, resume=VALID_UUID),
        prompt="hello",
        session_id="234e5678-e89b-12d3-a456-426614174001",
    )

    assert query._session_id_locked is False


# 【補足】fork を伴わない resume では、再開するセッション ID が確定しているのでロックさ
# れる(True)ことを確認する。
def test_resume_locks_session_id() -> None:
    """resume without fork_session should lock the session ID."""
    # fork_session なしの resume ではセッション ID をロックするべき。
    transport = FakeTransport()
    query = Query(
        transport=transport,  # type: ignore[arg-type]
        options=QueryOptions(resume=VALID_UUID),
        prompt="hello",
        session_id=VALID_UUID,
    )

    assert query._session_id_locked is True
