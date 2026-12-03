"""Run a Claude Agent SDK desktop task through Cua Driver native tools or MCP."""
# （上の docstring の訳）Claude Agent SDK を使い、Cua Driver のネイティブツールまたは MCP 経由で
# デスクトップ操作タスクを実行する。
# 【補足】このファイルの役割: Cua Driver（画面キャプチャ・クリック・キー入力などのデスクトップ操作を
# 提供するドライバ。CUA = Computer Use Agent）を Claude Agent SDK から使うサンプル。
# 2 つの経路（route）を選べる:
#   - native: 同一プロセスで Python SDK（cua_driver）を呼び、その一部を SDK 内蔵の MCP サーバー
#     （create_sdk_mcp_server）としてカスタムツール化する（native_tools.py の NativeDesktopTools を使う）。
#   - mcp: 外部プロセス `qwen-cua-driver mcp` を stdio の MCP サーバーとして起動し、全ツールを使わせる。
# 使い方は同じディレクトリの README.md を参照。TypeScript 版は claude_agent.ts。

from __future__ import annotations

import argparse
import asyncio
import os
import shutil
from pathlib import Path
from typing import Literal

from claude_agent_sdk import (
    ClaudeAgentOptions,
    ClaudeSDKClient,
    ResultMessage,
    create_sdk_mcp_server,
    tool,
)

from native_tools import NativeDesktopTools

# 【補足】Literal は「この 2 つの文字列のどちらか」という型（TS の文字列リテラルユニオン型に相当）。
Route = Literal["native", "mcp"]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", help="Trusted desktop task for Claude to perform")
    parser.add_argument(
        "--route",
        choices=("native", "mcp"),
        default="mcp",
        help="same-process SDK callbacks or the external-agent MCP boundary",
    )
    return parser.parse_args()


# 【補足】qwen-cua-driver 実行ファイルの場所を決める。環境変数 CUA_DRIVER_BIN を優先し、
# 無ければ PATH から探す。どちらも無ければ例外（mcp 経路でのみ使用）。
def driver_binary() -> str:
    configured = os.environ.get("CUA_DRIVER_BIN")
    if configured:
        return configured
    discovered = shutil.which("qwen-cua-driver")
    if discovered:
        return discovered
    raise RuntimeError("qwen-cua-driver is not on PATH; set CUA_DRIVER_BIN")


# 【補足】エージェントに渡すプロンプト文字列を組み立てる。ユーザーのタスクに加え、
# 安全上のルール（毎回の操作前に状態を観察し操作後に検証する、ミューテーション後のタイムアウトは
# 「結果不明」として扱い盲目的に再実行しない、購入・送信・削除などの不可逆操作は明示指示がない限りしない）
# を明記している。lifecycle の文言は経路によってセッションの扱いが違うことを説明する。
def prompt(task: str, route: Route) -> str:
    lifecycle = (
        "The MCP transport owns one implicit lifecycle session. Omit the session "
        "field for ordinary calls so the runtime creates and reuses it."
        if route == "mcp"
        else "The native SDK client owns one implicit lifecycle session; custom "
        "tools do not expose lifecycle."
    )
    return f"""Complete this trusted desktop task through Cua Driver:

{task}

Route: {route}. {lifecycle} Select an exact window or desktop target for every
action; session identity never selects capture modality or permission authority.
Use only the supplied Cua tools for desktop observation and interaction. Inspect
state before each action and verify state after it. A timeout after a mutation
means the outcome is unknown: observe before retrying and never blindly replay.
Do not purchase, send, delete, expose credentials, or perform another
irreversible action unless the task explicitly requests that exact action.
Return a concise result and mention any step you could not verify.
"""


# 【補足】native 経路用: NativeDesktopTools の 4 操作（観察・クリック・文字入力・キー押下）を
# @tool デコレータで Claude 用ツールとして定義し、SDK 内蔵（同一プロセス）の MCP サーバー
# "cua_native" にまとめて返す。各ツールは操作後に再観察した結果（スクリーンショット）を返すので、
# モデルは毎回最新の画面を見て次の行動を決められる。
def native_server(runtime: NativeDesktopTools):
    @tool(
        "observe_desktop",
        "Capture the whole desktop. Use before every action and to verify its result.",
        {},
    )
    async def observe_desktop(_args):
        return await runtime.observe()

    @tool(
        "click_desktop",
        "Click an absolute desktop coordinate grounded in the latest screenshot.",
        {"x": float, "y": float},
    )
    async def click_desktop(args):
        return await runtime.click(args["x"], args["y"])

    @tool(
        "type_text",
        "Type text into the currently focused desktop control, then re-observe.",
        {"text": str},
    )
    async def type_text(args):
        return await runtime.type_text(args["text"])

    @tool(
        "press_key",
        "Press one named key in the desktop session, then re-observe.",
        {"key": str},
    )
    async def press_key(args):
        return await runtime.press_key(args["key"])

    return create_sdk_mcp_server(
        name="cua_native",
        version="1.0.0",
        tools=[observe_desktop, click_desktop, type_text, press_key],
    )


# 【補足】共通のエージェント実行部。ClaudeSDKClient を async with で開き（終了時に自動クローズ）、
# プロンプトを送ってストリームで届くメッセージを最後まで読み、最終結果（ResultMessage）を取り出す。
# 結果が無い・エラーの場合は RuntimeError、成功なら結果テキストを表示する。
async def run_agent(options: ClaudeAgentOptions, task_prompt: str) -> None:
    final_result: ResultMessage | None = None
    async with ClaudeSDKClient(options=options) as client:
        await client.query(task_prompt)
        async for message in client.receive_response():
            if isinstance(message, ResultMessage):
                final_result = message
    if final_result is None:
        raise RuntimeError("Claude Agent SDK returned no final result")
    if final_result.is_error:
        raise RuntimeError(final_result.result or ", ".join(final_result.errors or []))
    print(final_result.result or "Claude completed the task without a text result.")


# 【補足】native 経路。tools=[] で組み込みツール（ファイル操作など）を無効化し、strict_mcp_config で
# ここで渡した MCP サーバー以外を読み込ませない。allowed_tools で 4 ツールだけを許可し、
# permission_mode="dontAsk" で許可外のツールは確認を出さずに拒否させる。
# finally で必ずドライバを停止する（例外時もリソースを残さない）。
async def run_native(task: str) -> None:
    runtime = NativeDesktopTools()
    try:
        options = ClaudeAgentOptions(
            model=os.environ.get("CLAUDE_MODEL"),
            cwd=Path.cwd(),
            tools=[],
            mcp_servers={"cua_native": native_server(runtime)},
            strict_mcp_config=True,
            allowed_tools=[
                "mcp__cua_native__observe_desktop",
                "mcp__cua_native__click_desktop",
                "mcp__cua_native__type_text",
                "mcp__cua_native__press_key",
            ],
            permission_mode="dontAsk",
            max_turns=40,
        )
        await run_agent(options, prompt(task, "native"))
    finally:
        await runtime.close()


# 【補足】mcp 経路。`qwen-cua-driver mcp` を子プロセスとして起動し、標準入出力（stdio）で
# MCP 通信する。その他のオプションは native 経路と同じ考え方。
async def run_mcp(task: str) -> None:
    binary = driver_binary()
    options = ClaudeAgentOptions(
        model=os.environ.get("CLAUDE_MODEL"),
        cwd=Path.cwd(),
        tools=[],
        mcp_servers={
            "cua_driver": {
                "type": "stdio",
                "command": binary,
                "args": ["mcp"],
            }
        },
        strict_mcp_config=True,
        # Claude's MCP allowlist accepts the server name to enable all
        # tools from that server; wildcard tool-name globs are unsupported.
        # Claude の MCP 許可リスト（allowlist）はサーバー名を書くとそのサーバーの全ツールを許可する。
        # ツール名のワイルドカード（glob）指定には対応していない。
        allowed_tools=["mcp__cua_driver"],
        permission_mode="dontAsk",
        max_turns=40,
    )
    await run_agent(options, prompt(task, "mcp"))


async def main() -> None:
    args = parse_args()
    if args.route == "native":
        await run_native(args.task)
    else:
        await run_mcp(args.task)


if __name__ == "__main__":
    asyncio.run(main())
