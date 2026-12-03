"""Process transport for qwen CLI stream-json protocol."""

# 【補足】このファイルの役割:
# qwen CLI を子プロセスとして起動し、stdin/stdout/stderr
# のパイプを管理する通信層(トランスポート)。
# query.py の Query から使われ、次を担当する:
#   - 実行コマンドの解決(prepare_spawn_info、Windows では _resolve_windows_command)
#   - QueryOptions から CLI 引数への変換(build_cli_arguments)
#   - stdin への書き込み(write/drain/end_input)、
#     stdout の JSON Lines 読み取り(read_messages)
#   - stderr の転送、終了コードの確認(ProcessExitError)、プロセス終了処理(close)
# プロトコルの意味(制御メッセージなど)には関与
# せず、バイト列と JSON の受け渡しに専念する。

from __future__ import annotations

import asyncio
import errno
import json
import ntpath
import os
import subprocess
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .errors import ProcessExitError
from .json_lines import parse_json_line
from .types import QueryOptions

# 【補足】stdout の 1 行あたりの最大バッファサイズ(4 MiB)。asyncio の既定(64 KiB)だと、
# 大きなツール結果などを含む長い JSON 行で readline() が失敗するため拡大している。
_PROCESS_STREAM_LIMIT = 4 * 1024 * 1024


# 【補足】Windows で、パス区切りを含まないコマンド
# 名(例: "qwen")を実行ファイルの絶対パスに解決する。
# asyncio.create_subprocess_exec は Windows で
# PATHEXT を考慮しないため、自前で探す必要がある。
# 1. 既にディレクトリ付きならそのまま返す。
# 2. 拡張子が .com/.exe/.bat/.cmd ならそのまま、
#    なければ PATHEXT のうちこの 4 種だけを候補にする
#    (拡張子なしの npm シェルスクリプトや、無関係な関連付けは対象外)。
# 3. 子プロセス用の env の PATH を順に探し、最初に見つか
#    ったファイルを返す。カレントディレクトリは PATH に
#    明示されていない限り探さない(意図しない実行ファイルを拾う危険を避けるため)。
def _resolve_windows_command(command: str, env: dict[str, str]) -> str:
    if ntpath.dirname(command):
        return command

    supported = {".COM", ".EXE", ".BAT", ".CMD"}
    suffix = ntpath.splitext(command)[1].upper()
    extensions = (
        [""]
        if suffix in supported
        else [
            extension
            for extension in env.get("PATHEXT", ".COM;.EXE;.BAT;.CMD").split(";")
            if extension.upper() in supported
        ]
    )
    for directory in env.get("PATH", "").split(";"):
        directory = directory.strip('"')
        if not directory:
            continue
        for extension in extensions:
            candidate = os.path.abspath(os.path.join(directory, command + extension))
            if os.path.isfile(candidate):
                return candidate
    raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), command)


# 【補足】起動するコマンドと、その前に付ける引数の組。
# frozen=True で不変(Java の record に近い)。
@dataclass(frozen=True)
class SpawnInfo:
    command: str
    args: list[str]


# 【補足】path_to_qwen_executable オプションから起動方法を決める。
#   - 未指定: PATH 上の "qwen" コマンド
#   - パス区切りを含まない名前(例: "qwen-dev"): コマンド名として PATH から探す
#   - .py ファイル: 現在の Python インタープリターで実行 / .js/.mjs/.cjs: node で実行
#   - その他のパス: 実行ファイルとして直接起動
def prepare_spawn_info(path_to_qwen_executable: str | None) -> SpawnInfo:
    if path_to_qwen_executable is None:
        return SpawnInfo(command="qwen", args=[])

    spec = path_to_qwen_executable
    if os.path.sep not in spec and (
        os.path.altsep is None or os.path.altsep not in spec
    ):
        return SpawnInfo(command=spec, args=[])

    path = Path(spec).expanduser().resolve()

    suffix = path.suffix.lower()
    if suffix == ".py":
        return SpawnInfo(command=sys.executable, args=[str(path)])
    if suffix in {".js", ".mjs", ".cjs"}:
        return SpawnInfo(command="node", args=[str(path)])

    return SpawnInfo(command=str(path), args=[])


# 【補足】CLI 子プロセス 1 つを管理するクラス。
# start() で起動し、close() で確実に終了させる。
class ProcessTransport:
    def __init__(self, options: QueryOptions):
        self._options = options
        self._process: asyncio.subprocess.Process | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._closed = False
        self._input_closed = False
        self._exit_error: Exception | None = None

    @property
    def exit_error(self) -> Exception | None:
        return self._exit_error

    @property
    def is_closed(self) -> bool:
        return self._closed

    # 【補足】CLI 子プロセスを起動する(2 回目以降は何もしない)。
    # - 環境変数は現在の環境に options.env を上書きしたもの。Windows
    #   では大文字小文字を区別しないため、キーを大文字にそろえる。
    # - stderr は debug または stderr コールバック指定時
    #   のみパイプで受け取り、それ以外は捨てる(DEVNULL)。
    #   読まないパイプを開いたままにすると、
    #   バッファが詰まって CLI が停止する恐れがあるため。
    async def start(self) -> None:
        if self._closed:
            raise RuntimeError("Transport is closed")
        if self._process is not None:
            return

        spawn_info = prepare_spawn_info(self._options.path_to_qwen_executable)
        env = {**os.environ, **(self._options.env or {})}
        command = spawn_info.command
        if sys.platform == "win32":
            env = {key.upper(): value for key, value in os.environ.items()}
            env.update(
                {key.upper(): value for key, value in (self._options.env or {}).items()}
            )
            command = _resolve_windows_command(command, env)
        args = [*spawn_info.args, *build_cli_arguments(self._options)]
        stderr_target = (
            asyncio.subprocess.PIPE
            if self._options.debug or self._options.stderr is not None
            else subprocess.DEVNULL
        )

        self._process = await asyncio.create_subprocess_exec(
            command,
            *args,
            cwd=self._options.cwd,
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=stderr_target,
            limit=_PROCESS_STREAM_LIMIT,
        )

        if self._options.debug or self._options.stderr is not None:
            self._stderr_task = asyncio.create_task(self._forward_stderr())

    # 【補足】CLI の stderr を 1 行ずつ読み、利用者の stderr
    # コールバック(または debug 時は標準エラー)へ転送する。
    # コールバックが例外を出しても読み取りを止め
    # ないよう、その場合は標準エラーに出力する。
    async def _forward_stderr(self) -> None:
        if self._process is None or self._process.stderr is None:
            return

        while True:
            chunk = await self._process.stderr.readline()
            if not chunk:
                return
            text = chunk.decode("utf-8", errors="replace").rstrip("\n")
            try:
                if self._options.stderr is not None:
                    self._options.stderr(text)
                elif self._options.debug:
                    print(text, file=sys.stderr)
            except Exception:
                print(text, file=sys.stderr)

    # 【補足】stdin にデータを書き込む(バッファに
    # 積むだけ。実際の送出待ちは drain() で行う)。
    def write(self, data: str) -> None:
        if self._closed:
            raise RuntimeError("Transport is closed")
        if self._process is None or self._process.stdin is None:
            raise RuntimeError("Transport is not started")
        if self._input_closed:
            raise RuntimeError("Transport input is already closed")

        self._process.stdin.write(data.encode("utf-8"))

    async def drain(self) -> None:
        if self._process is None or self._process.stdin is None:
            return
        await self._process.stdin.drain()

    # 【補足】stdin を閉じて CLI に入力終了(EOF)を
    # 伝える。CLI は残りの処理を終えると終了する。
    def end_input(self) -> None:
        if self._closed or self._input_closed:
            return
        if self._process is None or self._process.stdin is None:
            return
        self._process.stdin.close()
        self._input_closed = True

    # 【補足】stdout を 1 行ずつ読み、JSON として解釈
    # できた行だけを yield する非同期ジェネレーター。
    # 空行や JSON でない行(CLI が出すデバッグ出力など)は読み
    # 飛ばす。EOF になったら終了処理(_finalize_exit)を行う。
    async def read_messages(self) -> AsyncIterator[Any]:
        if self._process is None or self._process.stdout is None:
            raise RuntimeError("Transport is not started")

        while True:
            line = await self._process.stdout.readline()
            if not line:
                break

            raw = line.decode("utf-8", errors="replace").strip()
            if not raw:
                continue
            try:
                yield parse_json_line(raw)
            except json.JSONDecodeError:
                continue

        await self._finalize_exit()

    async def wait_for_exit(self) -> None:
        if self._process is None:
            return
        await self._finalize_exit()

    # 【補足】プロセスの終了を待って終了コードを確認し、
    # 0 以外なら exit_error に ProcessExitError を記録する
    # (query.py の _message_router がこれを見て利用者にエラー
    # を伝える)。stderr 転送タスクの完了も最大 5 秒待つ。
    async def _finalize_exit(self) -> None:
        if self._process is None:
            return

        return_code = self._process.returncode
        if return_code is None:
            return_code = await self._process.wait()

        if return_code != 0 and self._exit_error is None:
            self._exit_error = ProcessExitError(
                f"CLI process exited with code {return_code}",
                exit_code=return_code,
            )

        if self._stderr_task is not None:
            stderr_task = self._stderr_task
            self._stderr_task = None
            try:
                await asyncio.wait_for(stderr_task, timeout=5.0)
            except asyncio.TimeoutError:
                pass

    # 【補足】子プロセスを確実に終了させる(冪等)。手順:
    # 1. stdin を閉じる。
    # 2. まだ動いていれば、Windows では taskkill /T /F でプロセスツリーごと強制終了する
    #    (.cmd 経由の起動では中継プロセスの下に実際の
    #    CLI がいるため、親だけ止めると CLI が残る)。
    # 3. それ以外(または taskkill 失敗時)は terminate(SIGTERM)し、
    #    5 秒待っても終わらなければ kill(SIGKILL)。
    # 4. 終了コードを確認し、最後に stderr 転送タスクを必ずキャンセルする(finally)。
    async def close(self) -> None:
        if self._closed:
            return

        self._closed = True

        if self._process is None:
            return

        if self._process.stdin is not None and not self._input_closed:
            self._process.stdin.close()
            self._input_closed = True

        try:
            if self._process.returncode is None:
                tree_killed = False
                if sys.platform == "win32":
                    # Kill the shim and its CLI before the parent PID disappears.
                    # 親 PID が消える前に、起動用の中継プロセスと配下の CLI を終了する。
                    taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows"))
                    taskkill = taskkill / "System32" / "taskkill.exe"
                    try:
                        result = await asyncio.to_thread(
                            subprocess.run,
                            [str(taskkill), "/PID", str(self._process.pid), "/T", "/F"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=5.0,
                            creationflags=subprocess.CREATE_NO_WINDOW,
                        )
                        tree_killed = result.returncode == 0
                    except (OSError, subprocess.TimeoutExpired):
                        pass
                if not tree_killed and self._process.returncode is None:
                    self._process.terminate()
                try:
                    await asyncio.wait_for(self._process.wait(), timeout=5.0)
                except asyncio.TimeoutError:
                    if self._process.returncode is None:
                        self._process.kill()
                    await asyncio.wait_for(self._process.wait(), timeout=5.0)

            await self._finalize_exit()
        finally:
            if self._stderr_task is not None:
                self._stderr_task.cancel()
                try:
                    await self._stderr_task
                except asyncio.CancelledError:
                    pass
                self._stderr_task = None


# 【補足】QueryOptions を qwen CLI のコマンドライン引数に変換する。
# 固定で stream-json の入出力形式と --channel=SDK(SDK
# 経由の利用であることを CLI に伝える)を付け、
# 指定されたオプションだけを対応するフラグに変換する。
# リスト型はカンマ区切りの 1 引数にまとめる。
# セッション指定は resume > continue > session_id の優先順で 1 つだけ渡す。
# extra_args は最後にそのまま追加され、SDK が直接対応
# していない CLI フラグを渡すための逃げ道になる。
def build_cli_arguments(options: QueryOptions) -> list[str]:
    args: list[str] = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--channel=SDK",
    ]

    if options.model:
        args.extend(["--model", options.model])

    if options.system_prompt:
        args.extend(["--system-prompt", options.system_prompt])

    if options.append_system_prompt:
        args.extend(["--append-system-prompt", options.append_system_prompt])

    # 【補足】SDK の permission_mode は CLI では --approval-mode という名前になる。
    if options.permission_mode:
        args.extend(["--approval-mode", options.permission_mode])

    if options.max_session_turns is not None:
        args.extend(["--max-session-turns", str(options.max_session_turns)])

    if options.core_tools:
        args.extend(["--core-tools", ",".join(options.core_tools)])

    if options.exclude_tools:
        args.extend(["--exclude-tools", ",".join(options.exclude_tools)])

    if options.allowed_tools:
        args.extend(["--allowed-tools", ",".join(options.allowed_tools)])

    if options.auth_type:
        args.extend(["--auth-type", options.auth_type])

    if options.include_partial_messages:
        args.append("--include-partial-messages")

    if options.resume:
        args.extend(["--resume", options.resume])
    elif options.continue_session:
        args.append("--continue")
    elif options.session_id:
        args.extend(["--session-id", options.session_id])

    if options.fork_session:
        args.append("--fork-session")

    if options.max_tool_calls is not None:
        args.extend(["--max-tool-calls", str(options.max_tool_calls)])

    if options.max_subagent_depth is not None:
        args.extend(["--max-subagent-depth", str(options.max_subagent_depth)])

    if options.include_directories:
        args.extend(["--include-directories", ",".join(options.include_directories)])

    if options.extensions:
        args.extend(["--extensions", ",".join(options.extensions)])

    if options.allowed_mcp_server_names:
        args.extend(
            [
                "--allowed-mcp-server-names",
                ",".join(options.allowed_mcp_server_names),
            ]
        )

    if options.fallback_model:
        args.extend(["--fallback-model", ",".join(options.fallback_model)])

    if options.proxy:
        args.extend(["--proxy", options.proxy])

    if options.sandbox:
        args.append("--sandbox=true")

    if options.safe_mode:
        args.append("--safe-mode")

    if options.insecure:
        args.append("--insecure")

    if options.worktree:
        args.append("--worktree")

    if options.disabled_slash_commands:
        args.extend(
            [
                "--disabled-slash-commands",
                ",".join(options.disabled_slash_commands),
            ]
        )

    if options.extra_args:
        args.extend(options.extra_args)

    return args
