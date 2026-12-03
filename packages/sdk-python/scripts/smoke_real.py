#!/usr/bin/env python3
"""Run real end-to-end smoke tests against qwen CLI using qwen_code_sdk.

This script is intentionally lightweight and avoids any test doubles.
It is useful for manual verification after changing SDK runtime behavior.
"""
# 日本語（上の docstring の訳）
# qwen_code_sdk を使って、実際の qwen CLI に対するエンドツーエンドのスモークテストを実行する。
# このスクリプトは意図的に軽量にしており、テストダブル（モック等）を一切使わない。
# SDK の実行時の挙動を変更した後に、手動で動作確認するのに役立つ。
#
# 【補足】このファイルの役割:
# 本物の qwen CLI と（設定済みの）LLM を使い、Python SDK の主要な 3 経路を順に確認する:
#   1. 非同期 query() で 1 ターンの問い合わせ（run_async_single）
#   2. 非同期 query() での制御要求（supported_commands / set_permission_mode / set_model）（run_async_controls）
#   3. 同期 query_sync() での問い合わせ（run_sync_with_timeout）
# 各段階で「指定のトークン文字列をそのまま返して」と頼み、応答にトークンが含まれるかで成否を判定する。
# 結果は JSON で標準出力に出し、終了コードは 0=全成功、1=失敗、2=事前チェック失敗（CLI 不在・Python 古い）。
# 実行例: python packages/sdk-python/scripts/smoke_real.py --qwen qwen --model <model>

from __future__ import annotations

import sys

# 【補足】SDK は Python 3.10 以上が必須。古い Python では後続の import（型構文など）自体が失敗するため、
# 他のモジュールを読み込む前にバージョンを確認し、他の失敗と同じ JSON 形式でエラーを出して終了コード 2 で終える。
if sys.version_info < (3, 10):  # noqa: UP036
    import json

    version = ".".join(str(part) for part in sys.version_info[:3])
    payload = {
        "ok": False,
        "stage": "startup",
        "error": f"Python >=3.10 is required, current version is {version}",
        "error_type": "RuntimeError",
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    raise SystemExit(2)

import argparse
import asyncio
import json
import subprocess
import threading
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from queue import Empty, Queue
from typing import Any, TypeVar

# 【補足】pip install していなくても、リポジトリ内の src/qwen_code_sdk をそのまま使えるよう
# sys.path の先頭に追加する（Java でいえばクラスパスにソースディレクトリを足すイメージ）。
# このため下の import は sys.path 変更の後に置く必要があり、E402（import 位置違反）を noqa で抑止している。
SDK_ROOT = Path(__file__).resolve().parents[1]
SRC_ROOT = SDK_ROOT / "src"
if str(SRC_ROOT) not in sys.path:
    sys.path.insert(0, str(SRC_ROOT))

from qwen_code_sdk import (  # noqa: E402
    SDKUserMessage,
    SyncQuery,
    is_sdk_assistant_message,
    is_sdk_result_message,
    is_sdk_system_message,
    query,
    query_sync,
)
from qwen_code_sdk.transport import prepare_spawn_info  # noqa: E402

T = TypeVar("T")


# 【補足】各チェックの結果を保持するデータクラス（Java の record に近い）。
# asdict() で dict に変換し、そのまま JSON 出力に使う。ok がそのチェックの合否。
@dataclass
class AsyncSingleResult:
    ok: bool
    assistant_text: str | None
    result_text: str | None
    session_id: str


@dataclass
class AsyncControlResult:
    ok: bool
    supported_commands_type: str
    saw_system_message: bool
    saw_result_message: bool
    session_id: str


@dataclass
class SyncResult:
    ok: bool
    saw_result_message: bool
    result_text: str | None
    session_id: str


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run real qwen_code_sdk smoke tests using qwen CLI",
    )
    parser.add_argument(
        "--qwen",
        default="qwen",
        help="Path or command for qwen executable (default: qwen)",
    )
    parser.add_argument(
        "--cwd",
        default=str(Path.cwd()),
        help="Working directory passed to SDK query options",
    )
    parser.add_argument(
        "--model",
        default=None,
        help="Optional model name. If set, script will call set_model(model).",
    )
    parser.add_argument(
        "--timeout-seconds",
        type=float,
        default=90.0,
        help="Timeout used for control/callback/stream-close options",
    )
    parser.add_argument(
        "--json-only",
        action="store_true",
        help="Print only JSON result (no progress logs)",
    )
    return parser.parse_args()


# 【補足】事前チェック（preflight）: `qwen --version` を実行し、CLI が起動できるか確認する。
# prepare_spawn_info は SDK 本体が CLI を起動するときと同じ解決ロジック
# （例: .js ファイルなら node 経由で起動する等）なので、本番と同じ起動方法で確かめられる。
def check_qwen_cli_available(qwen_cmd: str, timeout_seconds: float) -> str:
    spawn_info = prepare_spawn_info(qwen_cmd)
    completed = subprocess.run(
        [spawn_info.command, *spawn_info.args, "--version"],
        check=True,
        capture_output=True,
        text=True,
        timeout=timeout_seconds,
    )
    return completed.stdout.strip()


# 【補足】全チェック共通の SDK オプション。
# - permission_mode "yolo": ツール実行の確認を全て自動承認する（無人実行のため）。
# - max_session_turns 1: 1 ターンで終わらせ、エージェントが長く動き続けないようにする。
# - timeout: 制御要求・ツール許可コールバック・ストリーム終了待ちの各タイムアウト（秒）。
def build_options(args: argparse.Namespace) -> dict[str, Any]:
    return {
        "cwd": args.cwd,
        "path_to_qwen_executable": args.qwen,
        "permission_mode": "yolo",
        "max_session_turns": 1,
        "timeout": {
            "control_request": args.timeout_seconds,
            "can_use_tool": args.timeout_seconds,
            "stream_close": args.timeout_seconds,
        },
    }


# 【補足】アシスタントメッセージの content ブロック配列から、type == "text" のテキストだけを連結して返す。
# thinking や tool_use ブロックは無視する。
def extract_assistant_text(message: dict[str, Any]) -> str:
    content = message["message"].get("content", [])
    if not isinstance(content, list):
        return ""

    text_parts: list[str] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text":
            text_parts.append(str(block.get("text", "")))
    return "".join(text_parts)


# 【補足】チェック 1: 文字列プロンプトで非同期 query() を実行し、
# アシスタントの出力と最終 result の両方にトークンが含まれていれば成功。
# async for でメッセージを順に受け取り、finally で必ず close() して CLI プロセスを片付ける。
async def run_async_single(args: argparse.Namespace) -> AsyncSingleResult:
    token = "SDK_REAL_ASYNC_OK"
    options = build_options(args)
    q = query(
        f"Reply exactly with {token}",
        options,
    )

    assistant_text: str | None = None
    result_text: str | None = None
    try:
        async for message in q:
            if is_sdk_assistant_message(message):
                assistant_text = (assistant_text or "") + extract_assistant_text(
                    message
                )
            if is_sdk_result_message(message):
                result_text = str(message.get("result", ""))
    finally:
        await q.close()

    ok = token in (assistant_text or "") and token in (result_text or "")
    return AsyncSingleResult(
        ok=ok,
        assistant_text=assistant_text,
        result_text=result_text,
        session_id=q.get_session_id(),
    )


async def run_async_controls(args: argparse.Namespace) -> AsyncControlResult:
    token = "SDK_REAL_CONTROL_OK"
    options = build_options(args)
    # 【補足】プロンプトを流すタイミングを制御するためのイベント。
    # プロンプトを非同期イテレーター（ストリーミング入力モード）で渡すと、セッションを開いたまま
    # 制御要求を送れる。先に制御要求を試し、終わってから release_prompt.set() でプロンプトを流す。
    release_prompt = asyncio.Event()

    async def prompts() -> AsyncIterator[SDKUserMessage]:
        await release_prompt.wait()
        yield {
            "type": "user",
            "session_id": "00000000-0000-4000-8000-000000000001",
            "message": {
                "role": "user",
                "content": f"Reply exactly with {token}",
            },
            "parent_tool_use_id": None,
        }

    q = query(prompts(), options)

    supported: dict[str, Any] | None = None
    saw_system_message = False
    saw_result_message = False
    try:
        # 【補足】制御要求の往復確認。permission_mode は一度 plan にしてから yolo に戻し、
        # 切り替えが受理されること（例外にならないこと）だけを確認する。
        supported = await q.supported_commands()
        await q.set_permission_mode("plan")
        await q.set_permission_mode("yolo")
        if args.model:
            await q.set_model(args.model)

        release_prompt.set()
        async for message in q:
            if is_sdk_system_message(message):
                saw_system_message = True
            if is_sdk_result_message(message):
                saw_result_message = True
                break
    finally:
        await q.close()

    ok = isinstance(supported, dict) and saw_result_message
    return AsyncControlResult(
        ok=ok,
        supported_commands_type=type(supported).__name__,
        saw_system_message=saw_system_message,
        saw_result_message=saw_result_message,
        session_id=q.get_session_id(),
    )


# 【補足】各チェック（コルーチン）にタイムアウトを掛け、超過時はどの段階で止まったか分かる
# メッセージの TimeoutError に包み直す。T は TypeVar で、Java のジェネリクス <T> と同じ役割。
async def run_stage(stage: str, coro: Awaitable[T], timeout_seconds: float) -> T:
    try:
        return await asyncio.wait_for(coro, timeout=timeout_seconds)
    except TimeoutError as exc:
        message = f"{stage} timed out after {timeout_seconds} seconds"
        raise TimeoutError(message) from exc


# 【補足】チェック 3 の本体: 同期 API query_sync() で問い合わせ、result にトークンが含まれれば成功。
# on_query は作成直後の SyncQuery を呼び出し元に渡すフックで、タイムアウト時に外から close() するために使う。
def run_sync(
    args: argparse.Namespace,
    on_query: Callable[[SyncQuery], None] | None = None,
) -> SyncResult:
    token = "SDK_REAL_SYNC_OK"
    options = build_options(args)
    q = query_sync(
        f"Reply exactly with {token}",
        options,
    )
    if on_query is not None:
        on_query(q)

    saw_result_message = False
    result_text: str | None = None
    try:
        for message in q:
            if is_sdk_result_message(message):
                saw_result_message = True
                result_text = str(message.get("result", ""))
                break
    finally:
        q.close()

    ok = saw_result_message and token in (result_text or "")
    return SyncResult(
        ok=ok,
        saw_result_message=saw_result_message,
        result_text=result_text,
        session_id=q.get_session_id(),
    )


# 【補足】同期 API には asyncio.wait_for が使えないので、別スレッドで run_sync を動かし、
# Queue（容量 1）で結果または例外を受け取ることでタイムアウトを実現する。
# 時間切れなら保持しておいた SyncQuery を close() して CLI を止め、TimeoutError を投げる。
# スレッドは daemon=True なので、万一止まらなくてもスクリプト終了を妨げない。
def run_sync_with_timeout(args: argparse.Namespace) -> SyncResult:
    result_queue: Queue[SyncResult | BaseException] = Queue(maxsize=1)
    query_holder: dict[str, SyncQuery] = {}

    def remember_query(q: SyncQuery) -> None:
        query_holder["query"] = q

    def worker() -> None:
        try:
            result_queue.put(run_sync(args, on_query=remember_query))
        except BaseException as exc:
            result_queue.put(exc)

    thread = threading.Thread(
        target=worker,
        name="qwen-sdk-real-smoke-sync",
        daemon=True,
    )
    thread.start()

    try:
        item = result_queue.get(timeout=args.timeout_seconds)
    except Empty as exc:
        q = query_holder.get("query")
        if q is not None:
            q.close()
        raise TimeoutError(
            f"sync check timed out after {args.timeout_seconds} seconds"
        ) from exc

    thread.join(timeout=1.0)
    if isinstance(item, BaseException):
        raise item
    return item


# 【補足】失敗時に出力する JSON を組み立てる。stage で失敗段階を示し、
# completed にはそれまでに成功したチェックの結果を含めて、どこまで進んだか分かるようにする。
def build_failure_payload(
    *,
    stage: str,
    exc: BaseException,
    qwen_version: str | None = None,
    completed: dict[str, Any] | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "ok": False,
        "stage": stage,
        "error": str(exc),
        "error_type": type(exc).__name__,
    }
    if qwen_version is not None:
        payload["qwen_version"] = qwen_version
    if completed:
        payload["completed"] = completed
    return payload


# 【補足】エントリーポイント。事前チェック → 3 つのチェックを順番に実行し、結果を JSON で出力して
# 終了コードを返す。stage 変数は例外発生時に「どの段階で失敗したか」を記録するために逐次更新している。
async def main() -> int:
    args = parse_args()

    try:
        qwen_version = check_qwen_cli_available(args.qwen, args.timeout_seconds)
    except (subprocess.CalledProcessError, OSError, subprocess.TimeoutExpired) as exc:
        payload = build_failure_payload(stage="preflight", exc=exc)
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 2

    stage = "async single-turn check"
    completed: dict[str, Any] = {}
    try:
        if not args.json_only:
            print(f"[smoke] qwen version: {qwen_version}")
            print(f"[smoke] running {stage}...")
        async_single = await run_stage(
            stage,
            run_async_single(args),
            args.timeout_seconds,
        )
        completed["async_single"] = asdict(async_single)

        stage = "async control check"
        if not args.json_only:
            print(f"[smoke] running {stage}...")
        async_controls = await run_stage(
            stage,
            run_async_controls(args),
            args.timeout_seconds,
        )
        completed["async_controls"] = asdict(async_controls)

        stage = "sync check"
        if not args.json_only:
            print(f"[smoke] running {stage}...")
        sync_result = run_sync_with_timeout(args)
        completed["sync"] = asdict(sync_result)
    except Exception as exc:
        payload = build_failure_payload(
            stage=stage,
            exc=exc,
            qwen_version=qwen_version,
            completed=completed,
        )
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1

    all_ok = async_single.ok and async_controls.ok and sync_result.ok
    payload = {
        "ok": all_ok,
        "qwen_version": qwen_version,
        "async_single": asdict(async_single),
        "async_controls": asdict(async_controls),
        "sync": asdict(sync_result),
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
