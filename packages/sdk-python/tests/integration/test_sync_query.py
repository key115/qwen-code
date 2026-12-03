from __future__ import annotations

import threading
import time

import pytest
import qwen_code_sdk.sync_query as sync_query_module
from qwen_code_sdk import is_sdk_result_message, query_sync
from qwen_code_sdk.sync_query import SyncQuery


# 【補足】このファイルの役割: 同期版 API query_sync()(src/qwen_code_sdk/sync_query.py
# の SyncQuery)の統合テスト。 SyncQuery は内部で専用スレッド "qwen-sdk-sync-loop" 上に
# asyncio イベントループを立て、非同期版 query() をそのスレッドで動かして結果を通常のイ
# テレータ(for 文で回せる)として返す。async/await を使わない利用者向けの薄いラッパー。
# fake_qwen_path は conftest.py が用意する偽の qwen CLI(stream-json を話すスクリプト)。
#
# 【補足】同期 API で 1 ターン問い合わせ: 制御 API(supported_commands)が同期呼び出しで使
# えること、 list(result) でメッセージを最後まで取れること、close() を 2 回呼んでも例外
# にならない(冪等)ことを確認する。
def test_sync_query_single_turn(fake_qwen_path: str) -> None:
    result = query_sync(
        "hello sync",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    )

    commands = result.supported_commands()
    messages = list(result)

    assert commands["commands"][0] == "initialize"
    assert any(
        is_sdk_result_message(message) and message["result"] == "done: hello sync"
        for message in messages
    )

    result.close()
    result.close()


# 【補足】SyncQuery の初期化中(内部で query() を呼ぶ段階)に例外が起きた場合、例外がその
# まま呼び出し元へ伝わり、かつ立ち上げたイベントループ用スレッドが後片付けされる(スレッ
# ドがリークしない)ことを確認する。 monkeypatch で sync_query モジュール内の query を必
# ず例外を投げる関数に差し替えて失敗を再現している。スレッドの終了は非同期に起きるので、
# 最大 1 秒ポーリングしてから「テスト前と同じスレッド集合」に戻ったかを比較する。
def test_sync_query_bootstrap_failure_cleans_up_loop_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def raising_query(*args: object, **kwargs: object) -> object:
        raise RuntimeError("bootstrap failed")

    monkeypatch.setattr(sync_query_module, "query", raising_query)

    baseline_threads = {
        thread.ident
        for thread in threading.enumerate()
        if thread.name == "qwen-sdk-sync-loop"
    }

    with pytest.raises(RuntimeError, match="bootstrap failed"):
        SyncQuery("hello")

    deadline = time.time() + 1.0
    while time.time() < deadline:
        active_threads = {
            thread.ident
            for thread in threading.enumerate()
            if thread.name == "qwen-sdk-sync-loop"
        }
        if active_threads == baseline_threads:
            break
        time.sleep(0.01)

    active_threads = {
        thread.ident
        for thread in threading.enumerate()
        if thread.name == "qwen-sdk-sync-loop"
    }
    assert active_threads == baseline_threads


# 【補足】with query_sync(...) as result: の形で使え、ブロックを抜けると自動で close さ
# れる(is_closed() が True)ことを確認する。
def test_sync_query_context_manager(fake_qwen_path: str) -> None:
    with query_sync(
        "hello context",
        {
            "path_to_qwen_executable": fake_qwen_path,
        },
    ) as result:
        messages = list(result)
        assert any(
            is_sdk_result_message(m) and m["result"] == "done: hello context"
            for m in messages
        )

    assert result.is_closed()
