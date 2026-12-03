"""Narrow agent-tool adapter over the same-process Cua Driver Python SDK."""
# （上の docstring の訳）同一プロセスの Cua Driver Python SDK の上に被せる、範囲を絞ったエージェント用ツールアダプター。
# 【補足】このファイルの役割: CuaDriver の多数の機能のうち「デスクトップ観察・クリック・文字入力・キー押下」
# の 4 つだけを、エージェントのツール結果形式（{"content": [...], "isError": bool}。MCP の
# CallToolResult と同じ形）で返すラッパー。claude_agent.py の native 経路（native_server()）から使われる。
# 設計上のポイント:
#   - 操作系（click / type_text / press_key）は必ず操作後に画面を再観察して返す（_mutate_then_observe）。
#   - 操作がエラーやタイムアウトでも例外にせず、「結果不明。観察で確認するまで再試行するな」という
#     注意文を観察結果の先頭に付けて返す。二重送信などの事故を防ぐため。
#   - すべての SDK 呼び出しに timeout 秒の上限を付ける（_bounded）。
# TypeScript 版は native-tools.ts。

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import TypeVar

from cua_driver import (
    ActionTarget,
    ClickButton,
    ClickInput,
    CuaDriver,
    GetDesktopStateInput,
    PressKeyInput,
    ToolResult,
    TypeTextInput,
)

# 【補足】ToolContent はツール結果 1 要素（テキストまたは画像）の型別名。T はジェネリクスの型変数
# （Java の <T> に相当）で、_bounded() が受け取った Awaitable の結果型をそのまま返すために使う。
ToolContent = dict[str, object]
T = TypeVar("T")


class NativeDesktopTools:
    """Own one in-process runtime with one implicit lifecycle session."""

    # 【補足】（上の docstring の訳）プロセス内ランタイムを 1 つ所有し、暗黙のライフサイクルセッションを 1 つ持つ。
    # session=None で呼ぶと、ランタイムが暗黙のセッションを作成・再利用する。
    def __init__(self, timeout: float = 30.0) -> None:
        self.driver = CuaDriver.create()
        self.timeout = timeout

    async def close(self) -> None:
        await self.driver.shutdown()

    # 【補足】デスクトップ全体の状態（スクリーンショット画像＋テキスト）を取得し、ツール結果形式に変換する。
    async def observe(self) -> dict[str, object]:
        result = await self._bounded(
            self.driver.get_desktop_state(
                GetDesktopStateInput(
                    session=None,
                    screenshot_out_file=None,
                )
            )
        )
        return self._content(result)

    # 【補足】以下 3 メソッドは、プライマリディスプレイ全体を対象（ActionTarget.DESKTOP）にした操作。
    # lambda で「操作を開始する関数」を渡し、実行・エラー処理・再観察は _mutate_then_observe に任せる。
    async def click(self, x: float, y: float) -> dict[str, object]:
        return await self._mutate_then_observe(
            lambda: self.driver.click(
                ClickInput(
                    x=x,
                    y=y,
                    target=ActionTarget.DESKTOP(display_id="primary"),
                    scope=None,
                    session=None,
                    button=ClickButton.LEFT,
                    count=1,
                )
            )
        )

    async def type_text(self, text: str) -> dict[str, object]:
        return await self._mutate_then_observe(
            lambda: self.driver.type_text(
                TypeTextInput(
                    text=text,
                    target=ActionTarget.DESKTOP(display_id="primary"),
                    scope=None,
                    session=None,
                )
            )
        )

    async def press_key(self, key: str) -> dict[str, object]:
        return await self._mutate_then_observe(
            lambda: self.driver.press_key(
                PressKeyInput(
                    key=key,
                    modifiers=None,
                    target=ActionTarget.DESKTOP(display_id="primary"),
                    scope=None,
                    session=None,
                )
            )
        )

    # 【補足】状態を変える操作（mutation）の共通処理:
    #   1. 操作をタイムアウト付きで実行する。
    #   2. 結果がエラー、または例外（タイムアウト含む）なら「結果不明」の注意文を用意する。
    #      例外を投げ直さないのは、操作が実際には反映済みかもしれず、エージェントに再試行を促すと
    #      二重実行になりうるため。
    #   3. 必ず画面を再観察し、注意文があればその content の先頭に挿入して返す。
    async def _mutate_then_observe(
        self,
        operation: Callable[[], Awaitable[ToolResult]],
    ) -> dict[str, object]:
        unknown_detail: str | None = None
        try:
            result = await self._bounded(operation())
            if result.is_error:
                unknown_detail = (
                    f"Action reported an error and its outcome may be unknown "
                    f"({result.text}). A fresh observation follows. Do not retry "
                    "until the observation proves the action did not land."
                )
        except Exception as error:
            unknown_detail = (
                f"Action outcome is unknown ({error}). A fresh observation follows. "
                "Do not retry until the observation proves the action did not land."
            )

        observation = await self.observe()
        if unknown_detail:
            observation["content"] = [
                {"type": "text", "text": unknown_detail},
                *observation["content"],
            ]
        return observation

    # 【補足】asyncio.wait_for で時間上限を付ける。超過すると TimeoutError になる。
    async def _bounded(self, operation: Awaitable[T]) -> T:
        return await asyncio.wait_for(operation, self.timeout)

    # 【補足】SDK の ToolResult を {"content": [text, image...], "isError": ...} に変換する。
    # 画像は base64 文字列と MIME タイプで表す（MCP の image content 形式）。
    @staticmethod
    def _content(result: ToolResult) -> dict[str, object]:
        content: list[ToolContent] = [{"type": "text", "text": result.text}]
        content.extend(
            {
                "type": "image",
                "data": image.data_base64,
                "mimeType": image.mime_type,
            }
            for image in result.images
        )
        return {"content": content, "isError": result.is_error}
