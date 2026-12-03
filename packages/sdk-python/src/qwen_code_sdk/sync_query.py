"""Synchronous wrapper around the async Query API."""

# 【補足】このファイルの役割:
# 非同期 API(query.py の Query)を、asyncio を知らなくても
# 使える同期(ブロッキング)API に包む SyncQuery を定義する。
# 利用者からは `qwen_code_sdk.query_sync()`(__init__.py)経由で使われる。
# 仕組み(2 スレッド構成):
#   - バックグラウンドスレッド: 専用のイベントループを
#     run_forever で回し、その上で Query を動かす。
#     _consume() が Query からメッセージを取り出して、
#     スレッド安全な queue.Queue に入れる。
#   - 呼び出し元スレッド: __next__ で queue.Queue.get()
#     によりブロッキングで 1 件ずつ受け取る。
#   - 制御メソッド(interrupt など)は run_coroutine_threadsafe
#     でループ側にコルーチンを投げ、結果を待つ。

from __future__ import annotations

import asyncio
import threading
import warnings
from collections.abc import AsyncIterable, AsyncIterator, Iterable, Mapping
from queue import Queue
from typing import Any, cast

from .protocol import SDKMessage, SDKUserMessage
from .query import Query, query
from .types import QueryOptions, QueryOptionsDict

# 【補足】_STOP: キューの終端を示す番兵。_SYNC_TIMEOUT_MARGIN: 同期待ちのタイムアウトを
# 制御リクエスト自体のタイムアウトより少し長くする余裕(秒)。
# 先に Query 側のタイムアウト例外が届くようにするため。
_STOP = object()
_SYNC_TIMEOUT_MARGIN = 5.0


# 【補足】同期版クエリ。通常のイテレーター(for 文)か
# つコンテキストマネージャー(with 文)として使える。
# コンストラクタの時点でループスレッドを起動し、Query
# を生成する(CLI 子プロセス自体は最初の反復時に起動)。
class SyncQuery:
    def __init__(
        self,
        prompt: str | Iterable[SDKUserMessage] | AsyncIterable[SDKUserMessage],
        options: QueryOptions | QueryOptionsDict | Mapping[str, Any] | None = None,
    ) -> None:
        self._queue: Queue[SDKMessage | Exception | object] = Queue()
        # 【補足】スレッド間の状態フラグ(threading.Event はスレッド安全)。
        # _ready: Query 生成完了 / _shutdown: close 開始済み /
        # _stop_sent: _STOP をキューに投入済み(二重投入防止)。
        self._ready = threading.Event()
        self._shutdown = threading.Event()
        self._stop_sent = threading.Event()
        self._exhausted = False
        self._query: Query | None = None
        self._consumer_task: asyncio.Task[None] | None = None

        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(
            target=self._run_loop,
            name="qwen-sdk-sync-loop",
            daemon=True,
        )
        self._thread.start()

        # 【補足】同期のイテラブル(list やジェネレーター)が渡さ
        # れたら、Query が受け付ける非同期イテラブルに変換する。
        if isinstance(prompt, str) or isinstance(prompt, AsyncIterable):
            source_prompt: str | AsyncIterable[SDKUserMessage] = prompt
        else:
            source_prompt = _iterable_to_async(prompt)

        # 【補足】ループスレッド上で _bootstrap を実行し、
        # 完了(または例外)までここでブロックする。
        # オプション検証エラーなどで失敗したらループ
        # を止めてから例外を呼び出し元に伝える。
        future = asyncio.run_coroutine_threadsafe(
            self._bootstrap(source_prompt, options),
            self._loop,
        )
        try:
            future.result()
        except Exception:
            self._stop_loop()
            raise

    # 【補足】バックグラウンドスレッドの本体。このスレッド
    # 専用のイベントループを stop されるまで回し続ける。
    def _run_loop(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._loop.run_forever()

    # 【補足】ループスレッド上で Query を生成し、
    # メッセージを取り出す _consume タスクを開始する。
    async def _bootstrap(
        self,
        prompt: str | AsyncIterable[SDKUserMessage],
        options: QueryOptions | QueryOptionsDict | Mapping[str, Any] | None,
    ) -> None:
        self._query = query(prompt=prompt, options=options)
        self._ready.set()
        self._consumer_task = asyncio.create_task(self._consume())

    # 【補足】Query の全メッセージをスレッド安全なキューへ転送
    # する。例外もキューに入れて呼び出し元スレッドで送出させ、
    # 最後に必ず _STOP を入れて反復を終わらせる
    # (finally なので異常時も確実に実行される)。
    async def _consume(self) -> None:
        assert self._query is not None
        try:
            async for message in self._query:
                self._queue.put(message)
        except Exception as exc:
            self._queue.put(exc)
        finally:
            if not self._stop_sent.is_set():
                self._stop_sent.set()
                self._queue.put(_STOP)

    # 【補足】Query の生成完了を最大 30 秒待ってから返す。生成できていなければ例外。
    def _require_query(self) -> Query:
        self._ready.wait(timeout=30)
        if self._query is None:
            raise RuntimeError("SyncQuery failed to initialize")
        return self._query

    def __iter__(self) -> SyncQuery:
        return self

    # 【補足】for 文の 1 回分。キューから 1 件ブロッキング
    # で取り出し、_STOP なら反復終了、例外なら送出する。
    def __next__(self) -> SDKMessage:
        if self._exhausted:
            raise StopIteration
        item = self._queue.get()

        if item is _STOP:
            self._exhausted = True
            raise StopIteration

        if isinstance(item, Exception):
            raise item

        return cast(SDKMessage, item)

    def __enter__(self) -> SyncQuery:
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()

    # 【補足】以下の制御メソッドは、Query の同名メソッドを
    # ループスレッドで実行し、結果をタイムアウト付きで待つ同期ラッパー。
    def interrupt(self) -> None:
        q = self._require_query()
        asyncio.run_coroutine_threadsafe(q.interrupt(), self._loop).result(
            timeout=q.control_request_timeout + _SYNC_TIMEOUT_MARGIN
        )

    def set_model(self, model: str) -> None:
        q = self._require_query()
        asyncio.run_coroutine_threadsafe(q.set_model(model), self._loop).result(
            timeout=q.control_request_timeout + _SYNC_TIMEOUT_MARGIN
        )

    def set_permission_mode(self, mode: str) -> None:
        q = self._require_query()
        asyncio.run_coroutine_threadsafe(
            q.set_permission_mode(mode),
            self._loop,
        ).result(timeout=q.control_request_timeout + _SYNC_TIMEOUT_MARGIN)

    def supported_commands(self) -> Any:
        q = self._require_query()
        return asyncio.run_coroutine_threadsafe(
            q.supported_commands(),
            self._loop,
        ).result(timeout=q.control_request_timeout + _SYNC_TIMEOUT_MARGIN)

    def mcp_server_status(self) -> Any:
        q = self._require_query()
        return asyncio.run_coroutine_threadsafe(
            q.mcp_server_status(),
            self._loop,
        ).result(timeout=q.control_request_timeout + _SYNC_TIMEOUT_MARGIN)

    def get_session_id(self) -> str:
        q = self._require_query()
        return q.get_session_id()

    def is_closed(self) -> bool:
        q = self._require_query()
        return q.is_closed()

    # 【補足】終了処理(冪等)。1. Query を close → 2.
    # _consume の終了を待つ → 3. 念のため _STOP を投入
    # → 4. イベントループとスレッドを停止する。各段階は失敗し
    # ても次へ進み、ハングしないようタイムアウトを設けている。
    def close(self) -> None:
        if self._shutdown.is_set():
            return

        self._shutdown.set()

        q = self._query
        if q is not None:
            try:
                asyncio.run_coroutine_threadsafe(q.close(), self._loop).result(
                    timeout=30
                )
            except Exception:
                pass

        # Wait for _consume() to put _STOP before stopping the loop,
        # otherwise consumers blocked on queue.get() will deadlock.
        # ループを止める前に _consume() が _STOP をキューに入れるのを待つ。
        # 先に止めると queue.get() を待っている処理が再開できなくなる。
        if self._consumer_task is not None:
            try:
                asyncio.run_coroutine_threadsafe(
                    self._await_consumer(), self._loop
                ).result(timeout=5)
            except Exception:
                pass

        if not self._stop_sent.is_set():
            self._stop_sent.set()
            self._queue.put(_STOP)
        self._stop_loop()

    # 【補足】_consume タスクの終了を最大 5 秒待つ(ループスレッド上で実行される)。
    async def _await_consumer(self) -> None:
        if self._consumer_task is not None:
            try:
                await asyncio.wait_for(self._consumer_task, timeout=5.0)
            except Exception:
                pass

    # 【補足】ループ停止をスレッド安全に依頼し(call_soon_threadsafe)、
    # スレッドの終了を待ってループを閉じる。
    def _stop_loop(self) -> None:
        if self._loop.is_running():
            self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=5)
        if not self._loop.is_closed():
            self._loop.close()

    # 【補足】ガベージコレクション時の保険(Java の finalize に近い)。
    # close し忘れていれば ResourceWarning を出して close する。
    # __init__ の途中で失敗して属性が未設定の場合の AttributeError は無視する。
    def __del__(self) -> None:
        try:
            if not self._shutdown.is_set():
                warnings.warn(
                    "SyncQuery was not closed. "
                    "Use 'with SyncQuery(...) as q:' or call q.close() explicitly.",
                    ResourceWarning,
                    stacklevel=1,
                )
                try:
                    self.close()
                except Exception:
                    pass
        except AttributeError:
            pass


# 【補足】同期イテラブルを非同期ジェネレーターに変換
# するアダプター(要素を順にそのまま yield するだけ)。
async def _iterable_to_async(
    messages: Iterable[SDKUserMessage],
) -> AsyncIterator[SDKUserMessage]:
    for message in messages:
        yield message
