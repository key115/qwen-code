"""Perceive, act, and externally verify with the same-process Python SDK."""
# （上の docstring の訳）同一プロセスの Python SDK で、知覚（perceive）→ 操作（act）→ 外部からの検証（verify）を行う。
# 【補足】このファイルの役割: LLM を使わずに Cua Driver Python SDK を直接呼ぶ最小サンプル。
# fixture_server.py（入力欄が 1 つだけのテスト用 Web ページ）と組み合わせて使う。手順:
#   1. フィクスチャの /reset を呼んで状態を初期化し、一意なトークン（例: cua-1a2b3c4d5e）を作る。
#   2. デスクトップをキャプチャ（知覚）。
#   3. トークンを文字入力し、ENTER を押す（操作）。
#   4. フィクスチャの /state をポーリングし、送信値がトークンと一致するか確認（外部検証）。
#   5. 操作後にもう一度キャプチャする。
# ポイント: ドライバの応答がエラーやタイムアウトでも、すぐ再実行せず外部の状態で成否を判断する。
# TypeScript 版は native_driver.ts。

from __future__ import annotations

import argparse
import asyncio
import json
from urllib.request import Request, urlopen
from uuid import uuid4

from cua_driver import (
    ActionTarget,
    CuaDriver,
    GetDesktopStateInput,
    PressKeyInput,
    TypeTextInput,
)


# 【補足】フィクスチャサーバーへ HTTP リクエストを送り、JSON 応答を辞書で返す（204 No Content なら空辞書）。
# 同期（ブロッキング）関数なので、非同期コードからは asyncio.to_thread で別スレッド実行する。
def fixture_request(url: str, path: str, *, method: str = "GET") -> dict[str, str | None]:
    with urlopen(Request(f"{url.rstrip('/')}{path}", method=method), timeout=2) as response:
        if response.status == 204:
            return {}
        return json.loads(response.read())


# 【補足】締め切り時刻まで 0.1 秒間隔で /state を確認し、submitted がトークンと一致したら戻る。
# 時間内に一致しなければ TimeoutError。ドライバの応答ではなく独立した外部状態で成功を判定するための関数。
async def wait_for_submission(url: str, token: str, timeout: float) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        state = await asyncio.to_thread(fixture_request, url, "/state")
        if state.get("submitted") == token:
            return
        await asyncio.sleep(0.1)
    raise TimeoutError("the fixture did not observe the submitted value")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", default="http://127.0.0.1:8765")
    parser.add_argument("--timeout", type=float, default=10.0)
    return parser.parse_args()


async def main() -> None:
    args = parse_args()
    token = f"cua-{uuid4().hex[:10]}"
    await asyncio.to_thread(fixture_request, args.fixture, "/reset", method="POST")

    driver = CuaDriver.create()
    mutation_outcome_unknown = False
    try:
        before = await asyncio.wait_for(
            driver.get_desktop_state(GetDesktopStateInput(session=None, screenshot_out_file=None)),
            args.timeout,
        )
        if before.is_error or not before.images:
            raise RuntimeError(before.text or "desktop capture returned no image")
        print(f"perceived desktop: {before.images[0].mime_type}")

        try:
            typed = await asyncio.wait_for(
                driver.type_text(
                    TypeTextInput(
                        text=token,
                        target=ActionTarget.DESKTOP(display_id="primary"),
                        scope=None,
                        session=None,
                    )
                ),
                args.timeout,
            )
            if typed.is_error:
                raise RuntimeError(typed.text)
            submitted = await asyncio.wait_for(
                driver.press_key(
                    PressKeyInput(
                        key="ENTER",
                        modifiers=None,
                        target=ActionTarget.DESKTOP(display_id="primary"),
                        scope=None,
                        session=None,
                    )
                ),
                args.timeout,
            )
            if submitted.is_error:
                raise RuntimeError(submitted.text)
        except (TimeoutError, ConnectionError, RuntimeError):
            # 【補足】ここで失敗扱いにはせず「結果不明」の印だけ付けて先へ進む。
            # 入力やキー押下が実際には画面に届いている可能性があるため、下の外部検証で判断する。
            mutation_outcome_unknown = True

        # Never blindly replay a mutation after a timeout or disconnect. Query
        # the independent fixture first; it may have consumed the action.
        # タイムアウトや切断の後に、状態を変える操作を盲目的に再実行してはならない。まず独立した
        # フィクスチャに問い合わせる。操作はすでに受け付けられているかもしれない。
        await wait_for_submission(args.fixture, token, args.timeout)
        after = await asyncio.wait_for(
            driver.get_desktop_state(GetDesktopStateInput(session=None, screenshot_out_file=None)),
            args.timeout,
        )
        if after.is_error or not after.images:
            raise RuntimeError(after.text or "post-action capture returned no image")
        print(f"verified submitted value: {token}")
        if mutation_outcome_unknown:
            print("the driver response was uncertain; the external postcondition resolved it")
    finally:
        await driver.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
