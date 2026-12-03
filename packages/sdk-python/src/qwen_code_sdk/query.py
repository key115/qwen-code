"""Async Query implementation for qwen_code_sdk."""

# 【補足】このファイルの役割:
# Python SDK の中核。非同期(asyncio)版のクエリ API
# である query() 関数と Query クラスを実装する。
# Query は qwen CLI 子プロセス(transport.py の ProcessTransport)
# と JSON Lines で通信し、次の 3 つを並行に動かす:
#   1. ルーター(_message_router): CLI の stdout
#      を読み、会話メッセージは利用者向けキューへ、
#      制御メッセージ(control_request / control_response
#      / control_cancel_request)は内部処理へ振り分ける。
#   2. 初期化(_initialize): 起動直後に "initialize" 制御
#      リクエストを送り、MCP サーバーやエージェント設定を渡す。
#   3. 入力(_send_single_turn_prompt / stream_input):
#      初期化完了を待ってからユーザー入力を CLI の stdin に書く。
# 利用者は `async for message in query(...)` で
# SDKMessage を受け取る(__anext__ がキューから取り出す)。
# 同期版の sync_query.py の SyncQuery もこの Query を内部で使う。

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import AsyncIterable, Mapping, MutableMapping
from dataclasses import dataclass, replace
from types import TracebackType
from typing import Any, Literal, cast
from uuid import uuid4

from .errors import AbortError, ControlRequestTimeoutError
from .json_lines import serialize_json_line
from .protocol import (
    CLIControlRequest,
    CLIControlResponse,
    SDKMessage,
    SDKUserMessage,
    is_control_cancel,
    is_control_request,
    is_control_response,
    is_sdk_assistant_message,
    is_sdk_partial_assistant_message,
    is_sdk_result_message,
    is_sdk_system_message,
    is_sdk_user_message,
)
from .transport import ProcessTransport
from .types import (
    CanUseToolContext,
    Effort,
    EffortOverride,
    EffortStatus,
    PermissionDenyResult,
    QueryOptions,
    QueryOptionsDict,
)
from .validation import validate_query_options

# 【補足】メッセージキューの終端を示す番兵(sentinel)
# オブジェクト。これを取り出したら反復を終了する。
# object() はどの値とも `is` で一致しない一意の
# 値になるため、通常のメッセージと区別できる。
_DONE = object()


# 【補足】CLI から返った effort_status(推論の努力レベル
# effort の適用状況)を検証しつつ EffortStatus に変換する。
# 形式が想定外(dict でない、applied が bool でない)
# なら None を返し、呼び出し側で既定値に置き換える。
def _parse_effort_status(value: Any) -> EffortStatus | None:
    if not isinstance(value, dict) or not isinstance(value.get("applied"), bool):
        return None
    status: EffortStatus = {
        "applied": value["applied"],
        "override": cast(EffortOverride | None, value.get("override")),
    }
    reason = value.get("reason")
    if isinstance(reason, str):
        status["reason"] = reason
    return status


# 【補足】SDK → CLI に送信し、応答待ちの制御リクエスト 1 件分の状態。
# future: 応答が届いたら結果(または例外)がセット
# される(Java の CompletableFuture に相当)。
# cancel_event: 取り消し・タイムアウトを知らせるフラグ。
# timeout_handle: タイムアウト用タイマー(応答時に cancel する)。
@dataclass
class _PendingControlRequest:
    future: asyncio.Future[dict[str, Any] | None]
    cancel_event: asyncio.Event
    timeout_handle: asyncio.TimerHandle


# 【補足】CLI → SDK に届いた制御リクエスト(主に can_use_tool
# の権限問い合わせ)を処理中のタスクと、その取り消しフラグ。
@dataclass
class _IncomingControlRequest:
    task: asyncio.Task[None]
    cancel_event: asyncio.Event


# 【補足】1 回の qwen CLI セッションを表すクラス。
# 非同期イテレーター(__aiter__/__anext__)かつ
# 非同期コンテキストマネージャー(__aenter__/__aexit__、
# `async with` で使うと終了時に close() される)。
# CLI の起動は遅延実行で、最初に反復するか制御メソッド
# (interrupt など)を呼んだときに _ensure_started() で行う。
class Query:
    def __init__(
        self,
        transport: ProcessTransport,
        options: QueryOptions,
        prompt: str | AsyncIterable[SDKUserMessage],
        session_id: str,
    ) -> None:
        self._transport = transport
        self._options = options
        self._prompt = prompt
        self._single_turn = isinstance(prompt, str)
        self._session_id = session_id
        # 【補足】resume / session_id 指定時(fork しない
        # 場合)はセッション ID が確定しているので固定する。
        # それ以外(continue や fork)は CLI が実際に使った ID を最初
        # のメッセージから拾って更新する(_maybe_update_session_id)。
        self._session_id_locked = bool(
            (options.resume or options.session_id) and not options.fork_session
        )

        # 【補足】利用者に渡すメッセージのキュー。SDKMessage
        # のほか、エラー時は Exception、終端時は _DONE が入る。
        self._message_queue: asyncio.Queue[SDKMessage | Exception | object] = (
            asyncio.Queue()
        )
        self._closed = False
        self._started = False
        self._start_lock = asyncio.Lock()
        self._cancel_event = asyncio.Event()

        self._router_task: asyncio.Task[None] | None = None
        self._input_task: asyncio.Task[None] | None = None
        self._initialize_task: asyncio.Task[None] | None = None
        # 【補足】最初の result メッセージ受信を知らせるイベント。
        # ストリーミング入力の終了判定(stream_input)で使う。
        self._first_result_event = asyncio.Event()
        self._terminal_event_sent = False
        self._exhausted = False

        # 【補足】request_id → 状態。送信済みで応答待ちのもの
        # (pending)と、CLI から届いて処理中のもの(incoming)。
        self._pending_control_requests: dict[str, _PendingControlRequest] = {}
        self._incoming_control_requests: dict[str, _IncomingControlRequest] = {}
        self._initial_effort_status: EffortStatus | None = None

    # 【補足】CLI 子プロセスを(まだなら)起動し、
    # ルーター・初期化・入力の 3 タスクを開始する。
    # ロックの外と中で 2 回状態を確認するダブルチェックロッキング
    # により、並行に呼ばれても起動は 1 回だけになる。
    async def _ensure_started(self) -> None:
        if self._closed:
            raise RuntimeError("Query is closed")
        if self._started:
            return

        async with self._start_lock:
            if self._closed:
                raise RuntimeError("Query is closed")
            if self._started:
                return
            await self._transport.start()
            self._router_task = asyncio.create_task(self._message_router())
            self._initialize_task = asyncio.create_task(self._initialize())

            if self._single_turn:
                self._input_task = asyncio.create_task(self._send_single_turn_prompt())
            else:
                self._input_task = asyncio.create_task(
                    self.stream_input(self._prompt)  # type: ignore[arg-type]
                )
            self._started = True

    # 【補足】初期化ハンドシェイク。"initialize" 制御リクエスト
    # で MCP サーバー・サブエージェント・effort を CLI に渡し、
    # 応答の effort_status を保存する(initial_effort_status
    # プロパティで参照可能)。失敗したらクエリ全体をエラー終了させる。
    async def _initialize(self) -> None:
        try:
            payload: dict[str, Any] = {"hooks": None}
            if self._options.mcp_servers:
                payload["mcpServers"] = self._options.mcp_servers
            if self._options.agents:
                payload["agents"] = self._options.agents
            if self._options.effort:
                payload["effort"] = self._options.effort
            response = await self._send_control_request("initialize", payload)
            self._initial_effort_status = _parse_effort_status(
                response.get("effort_status") if response else None
            )
        except Exception as exc:
            await self._finish_with_error(exc)

    # 【補足】prompt が文字列の場合(単発の質問)、初期化完了
    # を待ってから 1 件の user メッセージとして CLI に送る。
    async def _send_single_turn_prompt(self) -> None:
        try:
            assert isinstance(self._prompt, str)
            await self._wait_initialized()
            if self._closed:
                return
            message: SDKUserMessage = {
                "type": "user",
                "session_id": self._session_id,
                "message": {
                    "role": "user",
                    "content": self._prompt,
                },
                "parent_tool_use_id": None,
            }

            await self._write_payload(message)
        except Exception as exc:
            await self._finish_with_error(exc)
            raise

    async def _wait_initialized(self) -> None:
        if self._initialize_task is None:
            return
        # A caller's cancellation must not cancel the shared handshake.
        # 一つの呼び出し元が待機を中断しても、共有のハンドシェイクは続ける。
        await asyncio.shield(self._initialize_task)

    # 【補足】CLI の stdout を最後まで読み続けるバックグラウンドタスク。
    # 読み終わったら、CLI が異常終了していればエラーで、
    # 正常なら _DONE で利用者側の反復を終わらせる。
    async def _message_router(self) -> None:
        try:
            async for message in self._transport.read_messages():
                await self._route_message(message)
                if self._closed:
                    break

            if self._closed:
                return

            if self._transport.exit_error is not None:
                await self._finish_with_error(self._transport.exit_error)
                return

            await self._finish()
        except Exception as exc:  # pragma: no cover - critical propagation path
            # (上の行末コメントの訳)テスト網羅率の計測対象外とする。
            # エラーを利用者へ伝えるための重要な経路。
            await self._finish_with_error(exc)

    # 【補足】1 メッセージを種類ごとに振り分ける:
    #   - control_request(CLI からの問い合わせ)→ 別タスクで処理して応答を返す
    #   - control_response(SDK が送った要求への応答)→ 待っている Future を完了させる
    #   - control_cancel_request → 該当する要求を取り消す
    #   - result → 1 ターン終了。単発モードなら stdin
    #     を閉じて CLI に終了を促し、利用者に渡す
    #   - その他の会話メッセージ → 利用者向けキューに入れる(未知の type は黙って捨てる)
    async def _route_message(self, message: Any) -> None:
        self._maybe_update_session_id(message)

        if is_control_request(message):
            self._start_incoming_control_request(message)
            return

        if is_control_response(message):
            self._handle_control_response(message)
            return

        if is_control_cancel(message):
            self._handle_control_cancel_request(message)
            return

        if is_sdk_result_message(message):
            self._first_result_event.set()
            if self._single_turn:
                self._transport.end_input()
            await self._message_queue.put(message)
            return

        if (
            is_sdk_system_message(message)
            or is_sdk_assistant_message(message)
            or is_sdk_user_message(message)
            or is_sdk_partial_assistant_message(message)
        ):
            await self._message_queue.put(message)
            return

    # 【補足】セッション ID が未確定なら、CLI から最初に届
    # いた session_id 付きメッセージの値を採用して固定する。
    def _maybe_update_session_id(self, message: Any) -> None:
        if self._session_id_locked or not isinstance(message, Mapping):
            return

        session_id = message.get("session_id")
        if isinstance(session_id, str) and session_id:
            self._session_id = session_id
            self._session_id_locked = True

    # 【補足】CLI からの制御リクエストを別タスクで処理する。
    # ルーターがここで待つと、利用者の can_use_tool
    # コールバックが終わるまで他のメッセージを読め
    # なくなるため、create_task で切り離している。
    def _start_incoming_control_request(self, request: CLIControlRequest) -> None:
        request_id = request["request_id"]
        cancel_event = asyncio.Event()

        async def runner() -> None:
            try:
                await self._handle_control_request(request, cancel_event)
            except asyncio.CancelledError:
                pass
            except Exception as exc:  # pragma: no cover - fatal background path
                # (上の行末コメントの訳)テスト網羅率の計測対象外とする。
                # バックグラウンド処理での致命的エラーの経路。
                await self._finish_with_error(exc)
            finally:
                self._incoming_control_requests.pop(request_id, None)

        task = asyncio.create_task(runner())
        self._incoming_control_requests[request_id] = _IncomingControlRequest(
            task=task,
            cancel_event=cancel_event,
        )

    # 【補足】CLI からの制御リクエストを処理して control_response
    # を返す。現状対応しているのは can_use_tool のみ。
    # 処理中に取り消された(cancel_event がセットされた)場合は、応答を送らずに終わる。
    async def _handle_control_request(
        self,
        request: CLIControlRequest,
        cancel_event: asyncio.Event,
    ) -> None:
        request_id = request["request_id"]
        payload = request["request"]
        subtype = payload.get("subtype")

        try:
            if subtype == "can_use_tool":
                response = await self._handle_permission_request(
                    cast(MutableMapping[str, Any], payload),
                    cancel_event,
                )
            elif subtype == "mcp_message":
                raise RuntimeError("mcp_message is unsupported in python sdk v1")
            else:
                raise RuntimeError(f"Unknown control request subtype: {subtype}")

            if cancel_event.is_set():
                return

            await self._send_control_response(
                request_id, success=True, response=response
            )
        except Exception as exc:
            if cancel_event.is_set():
                return
            await self._send_control_response(
                request_id,
                success=False,
                response=str(exc),
            )

    # 【補足】ツール実行の許可問い合わせ(can_use_tool)を処理する。
    # 1. 利用者が can_use_tool コールバックを設定して
    #    いなければ常に拒否(deny)。安全側に倒す設計。
    # 2. コールバックをタイムアウト付きで呼ぶ。タイムアウト・
    #    例外・予期しないキャンセルもすべて deny に変換する。
    # 3. allow なら updatedInput(利用者が書き換えたツール引数、省略時は元の引数)を返す。
    #    deny なら message と、指定があれば interrupt(ターン自体を中断するか)を返す。
    async def _handle_permission_request(
        self,
        payload: MutableMapping[str, Any],
        cancel_event: asyncio.Event,
    ) -> dict[str, Any]:
        tool_name = str(payload.get("tool_name", ""))
        tool_input = payload.get("input")
        if not isinstance(tool_input, dict):
            tool_input = {}

        if self._options.can_use_tool is None:
            return {"behavior": "deny", "message": "Denied"}

        context: CanUseToolContext = {
            "cancel_event": cancel_event,
            "suggestions": payload.get("permission_suggestions"),
            "blocked_path": payload.get("blocked_path"),
        }

        try:
            result = await asyncio.wait_for(
                self._options.can_use_tool(tool_name, tool_input, context),
                timeout=self._options.timeout.can_use_tool,
            )
        except asyncio.TimeoutError:
            return {
                "behavior": "deny",
                "message": "Permission request timed out",
            }
        except asyncio.CancelledError:
            if cancel_event.is_set():
                raise
            return {
                "behavior": "deny",
                "message": "Permission check failed: callback cancelled",
            }
        except Exception as exc:
            return {
                "behavior": "deny",
                "message": f"Permission check failed: {exc}",
            }

        behavior = result.get("behavior")
        if behavior == "allow":
            return {
                "behavior": "allow",
                "updatedInput": result.get("updatedInput", tool_input),
            }

        deny_result = cast(PermissionDenyResult, result)
        return {
            "behavior": "deny",
            "message": deny_result.get("message", "Denied"),
            **(
                {"interrupt": deny_result["interrupt"]}
                if "interrupt" in deny_result
                else {}
            ),
        }

    # 【補足】SDK が送った制御リクエストへの応答を受け、
    # request_id で待ち状態を探して Future を完了させる。
    # 既にタイムアウト済みなどで見つからなければ無視する。
    # エラー応答は RuntimeError として待機側に送出される。
    def _handle_control_response(self, response: CLIControlResponse) -> None:
        payload = response["response"]
        request_id = payload["request_id"]

        pending = self._pending_control_requests.pop(request_id, None)
        if pending is None:
            return

        pending.timeout_handle.cancel()

        if payload["subtype"] == "success":
            if not pending.future.done():
                pending.future.set_result(payload.get("response"))
        else:
            error = payload.get("error", "Unknown control error")
            if isinstance(error, dict):
                error_message = str(error.get("message", "Unknown control error"))
            else:
                error_message = str(error)
            if not pending.future.done():
                pending.future.set_exception(RuntimeError(error_message))

    # 【補足】CLI からの取り消し通知。送信側(pending)なら AbortError で待機を解除し、
    # 受信側(incoming、権限問い合わせ処理中)なら取
    # り消しフラグを立ててタスクをキャンセルする。
    def _handle_control_cancel_request(self, message: Mapping[str, Any]) -> None:
        request_id = message.get("request_id")
        if not isinstance(request_id, str):
            return

        pending = self._pending_control_requests.pop(request_id, None)
        if pending is not None:
            pending.timeout_handle.cancel()
            pending.cancel_event.set()
            if not pending.future.done():
                pending.future.set_exception(AbortError("Control request cancelled"))

        incoming = self._incoming_control_requests.get(request_id)
        if incoming is None:
            return

        incoming.cancel_event.set()
        incoming.task.cancel()

    # 【補足】SDK → CLI の制御リクエストを送り、
    # 応答を待って返す(JSON Lines 上で RPC を実現する仕組み)。
    # 1. initialize 以外は、初期化ハンドシェイクの完了
    #    を待つ(CLI の準備前に要求を送らないため)。
    # 2. 一意な request_id(UUID)と Future を作り、
    #    タイムアウトタイマーを仕掛けて pending に登録する。
    # 3. stdin に書き込み、Future を await。応答は _handle_control_response が、
    #    タイムアウトは on_timeout が、取り消しは
    #    _handle_control_cancel_request が Future を完了させる。
    async def _send_control_request(
        self,
        subtype: str,
        data: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        if self._closed:
            raise RuntimeError("Query is closed")

        if subtype != "initialize":
            await self._wait_initialized()
            if self._closed:
                raise RuntimeError("Query is closed")

        request_id = str(uuid4())

        loop = asyncio.get_running_loop()
        future: asyncio.Future[dict[str, Any] | None] = loop.create_future()
        cancel_event = asyncio.Event()

        def on_timeout() -> None:
            pending = self._pending_control_requests.pop(request_id, None)
            if pending is None:
                return
            pending.cancel_event.set()
            if not pending.future.done():
                pending.future.set_exception(
                    ControlRequestTimeoutError(f"Control request timeout: {subtype}")
                )

        timeout_handle = loop.call_later(
            self._options.timeout.control_request,
            on_timeout,
        )

        self._pending_control_requests[request_id] = _PendingControlRequest(
            future=future,
            cancel_event=cancel_event,
            timeout_handle=timeout_handle,
        )

        request_payload: dict[str, Any] = {"subtype": subtype}
        if data:
            request_payload.update(data)

        payload: CLIControlRequest = {
            "type": "control_request",
            "request_id": request_id,
            "request": request_payload,
        }

        await self._write_payload(payload)
        return await future

    # 【補足】CLI からの制御リクエストへの応答(成功 / エラー)を組み立てて送信する。
    async def _send_control_response(
        self,
        request_id: str,
        *,
        success: bool,
        response: Any,
    ) -> None:
        payload: CLIControlResponse
        if success:
            payload = {
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": request_id,
                    "response": response,
                },
            }
        else:
            payload = {
                "type": "control_response",
                "response": {
                    "subtype": "error",
                    "request_id": request_id,
                    "error": str(response),
                },
            }

        await self._write_payload(payload)

    # 【補足】1 メッセージを JSON Lines として stdin に書き、
    # drain() で書き込みバッファが掃けるのを待つ(背圧制御)。
    async def _write_payload(self, payload: Any) -> None:
        self._transport.write(serialize_json_line(payload))
        await self._transport.drain()

    # 【補足】prompt が非同期イテラブルの場合(ストリーミング入力、複数ターンの対話)に、
    # 利用者が yield する user メッセージを順に CLI へ送る。
    # 入力が尽きたら、最初の result が届く(または
    # stream_close 秒経つ)まで待ってから stdin を閉じる。
    # すぐ閉じると、CLI が応答を返す前に入力終了とみなして処理を打ち切る恐れがあるため。
    async def stream_input(self, messages: AsyncIterable[SDKUserMessage]) -> None:
        try:
            if self._closed:
                raise RuntimeError("Query is closed")

            await self._wait_initialized()
            if self._closed:
                return

            async for message in messages:
                if self._cancel_event.is_set() or self._closed:
                    break
                await self._write_payload(message)

            if not self._single_turn:
                try:
                    await asyncio.wait_for(
                        self._first_result_event.wait(),
                        timeout=self._options.timeout.stream_close,
                    )
                except asyncio.TimeoutError:
                    pass

                self._transport.end_input()
        except Exception as exc:
            await self._finish_with_error(exc)
            raise

    # 【補足】以下は利用者向けの制御 API。いずれも CLI
    # を(必要なら)起動してから制御リクエストを送る。
    #   interrupt: 実行中のターンを中断 / set_permission_mode:
    #   権限モード変更 / set_model: モデル切り替え
    #   supported_commands: 利用可能なスラッシュコマンド
    #   一覧 / mcp_server_status: MCP サーバー状態
    async def interrupt(self) -> None:
        await self._ensure_started()
        await self._send_control_request("interrupt")

    async def set_permission_mode(self, mode: str) -> None:
        await self._ensure_started()
        await self._send_control_request("set_permission_mode", {"mode": mode})

    async def set_model(self, model: str) -> None:
        await self._ensure_started()
        await self._send_control_request("set_model", {"model": model})

    async def supported_commands(self) -> dict[str, Any] | None:
        await self._ensure_started()
        return await self._send_control_request("supported_commands")

    async def mcp_server_status(self) -> dict[str, Any] | None:
        await self._ensure_started()
        return await self._send_control_request("mcp_server_status")

    # 【補足】effort(推論の努力レベル)を変更し、
    # 適用されたかどうかだけを bool で返す簡易版。
    # 詳細(理由など)が必要なら set_effort_status を使う。
    async def set_effort(self, effort: Effort) -> bool:
        return (await self.set_effort_status(effort))["applied"]

    async def set_effort_status(self, effort: Effort) -> EffortStatus:
        await self._ensure_started()
        response = await self._send_control_request("set_effort", {"effort": effort})
        return _parse_effort_status(response) or {
            "applied": False,
            "override": None,
        }

    # 【補足】@property はメソッドを属性のように読めるようにする
    # (Java の getter に相当、`q.initial_effort_status` で参照)。
    @property
    def initial_effort_status(self) -> EffortStatus | None:
        return self._initial_effort_status

    # 【補足】利用可能なモデル一覧、コンテキストウィンドウ
    # 使用量、利用状況(期間指定可)を CLI に問い合わせる。
    async def get_available_models(self) -> dict[str, Any] | None:
        await self._ensure_started()
        return await self._send_control_request("get_available_models")

    async def get_context_usage(
        self, show_details: bool = False
    ) -> dict[str, Any] | None:
        await self._ensure_started()
        return await self._send_control_request(
            "get_context_usage", {"show_details": show_details}
        )

    async def get_usage_info(
        self,
        time_range: Literal["today", "week", "month", "all"] | None = None,
    ) -> dict[str, Any] | None:
        await self._ensure_started()
        data: dict[str, Any] = {}
        if time_range is not None:
            data["range"] = time_range
        return await self._send_control_request("get_usage_info", data)

    @property
    def control_request_timeout(self) -> float:
        return self._options.timeout.control_request

    def get_session_id(self) -> str:
        return self._session_id

    def is_closed(self) -> bool:
        return self._closed

    # 【補足】終了時に、応答待ちの制御リクエストをすべて指定
    # エラーで失敗させる(待機側が永久に止まらないように)。
    def _fail_pending_control_requests(self, error: Exception) -> None:
        for request_id, pending in list(self._pending_control_requests.items()):
            pending.timeout_handle.cancel()
            pending.cancel_event.set()
            if not pending.future.done():
                pending.future.set_exception(error)
            self._pending_control_requests.pop(request_id, None)

    # 【補足】処理中の CLI 由来の制御リクエストをすべてキャンセルし、終了を待つ。
    # 自分自身(このメソッドを呼んでいるタスク)を
    # キャンセル・待機するとデッドロックするので除外する。
    async def _cancel_incoming_control_requests(self) -> None:
        current_task = asyncio.current_task()
        tasks: list[asyncio.Task[None]] = []

        for incoming in list(self._incoming_control_requests.values()):
            incoming.cancel_event.set()
            if incoming.task is current_task:
                continue
            incoming.task.cancel()
            tasks.append(incoming.task)

        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    # 【補足】クエリを終了する。複数回呼んでも安全(冪等)。順序:
    # 1. 閉じた状態にしてキャンセルを通知 → 2. 制御リクエストの待ち・処理を打ち切る
    # 3. CLI 子プロセスを終了(transport.close)→ 4. 入力
    #    タスクをキャンセル、ルータータスクの終了を待つ
    # 5. キューに _DONE を入れ、利用者側の反復を終わらせる
    async def close(self) -> None:
        if self._closed:
            return

        self._closed = True
        self._cancel_event.set()

        error = RuntimeError("Query is closed")
        self._fail_pending_control_requests(error)
        await self._cancel_incoming_control_requests()

        await self._transport.close()

        if self._input_task is not None:
            self._input_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._input_task

        if self._router_task is not None:
            with contextlib.suppress(Exception):
                await self._router_task

        await self._finish()

    # 【補足】正常終了の通知(_DONE をキューに入れる)。
    # _terminal_event_sent により 1 回だけ行う。
    async def _finish(self) -> None:
        if self._terminal_event_sent:
            return
        self._terminal_event_sent = True
        await self._message_queue.put(_DONE)

    # 【補足】異常終了の処理。後片付けをしてから、例外 → _DONE の順にキューへ入れる。
    # 利用者は次の __anext__ でこの例外を受け取り、
    # その後の呼び出しでは StopAsyncIteration になる。
    async def _finish_with_error(self, exc: Exception) -> None:
        if self._terminal_event_sent:
            return
        self._closed = True
        self._terminal_event_sent = True
        self._cancel_event.set()
        self._fail_pending_control_requests(exc)
        await self._cancel_incoming_control_requests()
        await self._transport.close()
        await self._message_queue.put(exc)
        await self._message_queue.put(_DONE)

    def __aiter__(self) -> Query:
        return self

    # 【補足】`async for` の 1 回分。キューから 1 件取り出し、
    # _DONE なら反復終了、例外なら送出、それ以外はメッセージを返す。
    # 一度終端に達したら _exhausted により以降は即座
    # に StopAsyncIteration(キューで待ち続けない)。
    async def __anext__(self) -> SDKMessage:
        if self._exhausted:
            raise StopAsyncIteration
        await self._ensure_started()
        item = await self._message_queue.get()

        if item is _DONE:
            self._exhausted = True
            raise StopAsyncIteration

        if isinstance(item, Exception):
            raise item

        return cast(SDKMessage, item)

    async def __aenter__(self) -> Query:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        await self.close()


# 【補足】SDK の主要な入口関数(非同期版)。
# Query を生成して返すだけで、CLI はまだ起動しない。
# 1. options を QueryOptions に正規化(dataclass ならコピー、
#    dict なら from_mapping で変換)し、検証する。
# 2. セッション ID を決める:
#    - fork_session: 指定 ID か新規 UUID(元セッションから分岐した新セッション)
#    - resume / session_id 指定: その ID
#    - continue_session(直前のセッションを続ける): ID
#      不明のまま "" で始め、CLI からの応答で確定する
#    - どれもなし: 新規 UUID を生成し、options にも設定して CLI に --session-id で渡す
# 3. ProcessTransport(CLI 子プロセスの管理)を作り、Query に渡す。
def query(
    prompt: str | AsyncIterable[SDKUserMessage],
    options: QueryOptions | QueryOptionsDict | Mapping[str, Any] | None = None,
) -> Query:
    if isinstance(options, QueryOptions):
        parsed_options = replace(options)
    else:
        parsed_options = QueryOptions.from_mapping(options)

    validate_query_options(parsed_options)

    session_id: str | None
    if parsed_options.fork_session:
        session_id = parsed_options.session_id or str(uuid4())
    else:
        session_id = parsed_options.resume or parsed_options.session_id
        if session_id is None and not parsed_options.continue_session:
            session_id = str(uuid4())
        if parsed_options.resume is None and not parsed_options.continue_session:
            parsed_options = replace(parsed_options, session_id=session_id)

    transport = ProcessTransport(parsed_options)
    return Query(transport, parsed_options, prompt, session_id or "")
