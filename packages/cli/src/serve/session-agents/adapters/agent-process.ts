/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Process plumbing shared by the Claude and Codex adapters:
 * spawning a program CLI in its own process group, killing that group,
 * reading newline-delimited JSON with a line cap, and scrubbing the env.
 *
 * Mirrors the repo's precedents: `detached` on POSIX + `windowsHide`
 * (managed-runtime-session-worker.ts) and a negative-pid group kill with a
 * `taskkill /T /F` fallback on Windows (`killProcessGroup` in
 * commands/review/run.ts, copied here so the adapters do not load the review
 * command).
 *
 * 日本語
 * Claude / Codex アダプターが共有するプロセス周りの下回り処理:
 * プログラムの CLI を独立したプロセスグループで起動する、そのグループごと終了させる、
 * 1 行の長さ上限付きで改行区切り JSON（NDJSON / JSON Lines）を読む、環境変数を掃除する。
 *
 * リポジトリ内の先例に倣っている: POSIX では `detached` + `windowsHide`
 * （managed-runtime-session-worker.ts）、負の pid によるグループ kill と
 * Windows での `taskkill /T /F` フォールバック（commands/review/run.ts の
 * `killProcessGroup`。アダプターが review コマンドを読み込まずに済むようここへ複製した）。
 */

// 【補足】このファイルの役割: 外部エージェント CLI（claude / codex）を子プロセスとして
// 安全に扱うためのユーティリティ集。
// - 主な利用元: ./claude-cli.ts（createClaudeCliAdapter）と ./codex-app-server.ts
//   （createCodexAppServerAdapter）。どちらも spawnAgentProcess で起動し、
//   readJsonLines で stdout を 1 行ずつ JSON として解釈し、terminateAgentProcess で止める。
// - テスト: ./agent-process.test.ts（readJsonLines の行長上限など）。
// - 子プロセスを独立したプロセスグループにするのは、CLI がさらに孫プロセス
//   （node 本体、ツール実行のシェル等）を生む場合でもグループごとまとめて終了させるため。

import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/** The slice of `ChildProcess` the adapters use; tests pass a fake. （アダプターが使う `ChildProcess` の一部分。テストでは偽物を渡す。） */
// 【補足】Node の ChildProcess のうちアダプターが使う部分だけを抜き出したインターフェース。
// テストでは本物のプロセスを起動せず、この形を満たす偽物（fake）を渡せる
// （Java でいうインターフェースを切ってモックを差し込む設計に相当）。
export interface AgentProcess {
  readonly pid?: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  on(event: 'error', listener: (error: Error) => void): this;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
}

export interface AgentSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

// 【補足】プロセス起動関数の型。アダプターのオプションで差し替え可能にしており、
// テストでは偽の起動関数を注入する。既定の実装は下の spawnAgentProcess。
export type AgentSpawn = (
  command: string,
  args: readonly string[],
  options: AgentSpawnOptions,
) => AgentProcess;

/** Quotes one argument for `cmd.exe` (used only for `.cmd` / `.bat` shims). （`cmd.exe` 用に引数を 1 つクォートする。`.cmd` / `.bat` のシム起動時のみ使用。） */
// 【補足】空白や cmd.exe の特殊文字（" & | < > ^ % ! ( )）を含む場合だけ全体を
// ダブルクォートで囲み、内部の " は "" にエスケープする。
function quoteForCmd(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^%!()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Starts a program CLI with piped stdio in its own process group.
 *
 * On Windows an npm-installed CLI is a `.cmd` shim, which Node refuses to
 * spawn without a shell (CVE-2024-27980). Prompts never travel through argv
 * (Claude reads stdin, Codex reads JSON-RPC), so only flags and paths are
 * quoted here.
 * TODO(multi-agent): verify against real claude / codex CLI on Windows — the
 * `.cmd` shim path, `%` expansion in quoted args, and whether `taskkill /T`
 * reaches the node grandchild behind the shim.
 *
 * 日本語
 * プログラムの CLI を、標準入出力をパイプにして独立したプロセスグループで起動する。
 *
 * Windows では npm でインストールした CLI は `.cmd` のシム（shim: 本体を呼び出す小さな
 * ラッパー）であり、Node はシェル無しでの起動を拒否する（CVE-2024-27980 対策）。
 * プロンプトは argv を通らない（Claude は stdin から、Codex は JSON-RPC で受け取る）ので、
 * ここでクォートするのはフラグとパスだけである。
 * TODO(multi-agent): 実際の claude / codex CLI で Windows 上の動作を確認する —
 * `.cmd` シムの経路、クォートされた引数内の `%` 展開、`taskkill /T` がシムの背後にある
 * node の孫プロセスまで届くかどうか。
 *
 * 【補足】POSIX では `detached: true` により子が新しいプロセスグループのリーダーになる。
 * これにより killAgentProcessTree で `process.kill(-pid)`（負の pid = グループ全体）が使える。
 */
export const spawnAgentProcess: AgentSpawn = (command, args, options) => {
  const isWindowsShim =
    process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  if (isWindowsShim) {
    return nodeSpawn([command, ...args].map(quoteForCmd).join(' '), [], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: true,
      windowsHide: true,
    }) as AgentProcess;
  }
  return nodeSpawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  }) as AgentProcess;
};

/**
 * Signals the child's whole process group (POSIX) or tree (Windows).
 * Best effort: a group that is already gone throws, which is fine.
 *
 * 日本語
 * 子プロセスのプロセスグループ全体（POSIX）またはプロセスツリー（Windows）にシグナルを送る。
 * ベストエフォート: 既に存在しないグループは例外を投げるが、それで問題ない。
 *
 * 【補足】分岐:
 * 1. pid が無い（起動失敗など）→ child.kill() のみ試す。
 * 2. Windows → `taskkill /T /F` でツリーごと強制終了（シグナル種別は無視される）。
 * 3. POSIX → `process.kill(-pid)` でグループ全体へ送信。失敗したら子単体へ送る。
 */
export function killAgentProcessTree(
  child: AgentProcess,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill(signal);
    } catch {
      // Already dead.
      // 既に終了している。
    }
    return;
  }
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // Already dead, or taskkill unavailable.
      // 既に終了しているか、taskkill が使えない。
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already dead.
      // 既に終了している。
    }
  }
}

// 【補足】exitCode（正常/異常終了コード）か signalCode（シグナルで終了）のどちらかが
// 設定されていれば終了済みと判定する。
export function hasExited(child: AgentProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Resolves when the child has exited (immediately when it already has). （子プロセスが終了したら解決する Promise。既に終了済みなら即座に解決。） */
export function waitForExit(child: AgentProcess): Promise<void> {
  if (hasExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
  });
}

/**
 * Close stdin, SIGTERM the group, wait `graceMs`, then SIGKILL the group
 * (Multica's claude cancel sequence).
 *
 * 日本語
 * stdin を閉じ、グループに SIGTERM を送り、`graceMs` だけ待ち、それでも残っていれば
 * グループに SIGKILL を送る（Multica の claude キャンセル手順に倣う）。
 *
 * 【補足】Promise.race で「終了待ち」と「猶予タイマー」を競争させる。タイマーには
 * unref() を呼び、このタイマーだけが原因で Node のイベントループが終了できなくなるのを防ぐ。
 * `timer.unref?.()` のオプショナルチェーンは、unref を持たない環境（テストの偽タイマー等）でも
 * 例外にしないため。アダプターのキャンセル時（AbortSignal 発火時）や後始末から呼ばれる。
 */
export async function terminateAgentProcess(
  child: AgentProcess,
  graceMs: number,
): Promise<void> {
  try {
    child.stdin?.end();
  } catch {
    // Already closed.
    // 既に閉じている。
  }
  if (hasExited(child)) return;
  killAgentProcessTree(child, 'SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    waitForExit(child).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!exited) killAgentProcessTree(child, 'SIGKILL');
}

/** Raised by {@link readJsonLines} when one line exceeds the cap. （{@link readJsonLines} で 1 行が上限を超えたときに投げられる。） */
export class LineTooLongError extends Error {
  // 【補足】コンストラクター引数に `readonly` を付けると、同名の読み取り専用プロパティが
  // 自動で宣言・代入される（TypeScript のパラメータプロパティ構文）。
  constructor(readonly limit: number) {
    super(`A line from the agent program exceeded ${limit} bytes.`);
    this.name = 'LineTooLongError';
  }
}

/**
 * Default line cap. Codex serializes a whole resumed thread into one
 * response line, so this is generous; it exists so a runaway line cannot
 * take the daemon's memory with it.
 *
 * 日本語
 * 既定の 1 行あたりの上限バイト数。Codex は再開したスレッド全体を 1 行のレスポンスに
 * シリアライズするため、上限は大きめにしている。暴走した行がデーモンのメモリを
 * 食い尽くさないようにするために存在する。
 */
export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Splits `stream` into lines and hands each non-empty one to `onLine`.
 * Resolves on end / close; rejects with {@link LineTooLongError} when a line
 * passes `maxLineBytes` (the stream is then drained and discarded; the caller
 * decides what happens to the process).
 *
 * 日本語
 * `stream` を行に分割し、空でない行をそれぞれ `onLine` に渡す。
 * end / close で解決（resolve）する。1 行が `maxLineBytes` を超えたら
 * {@link LineTooLongError} で拒否（reject）する（その後ストリームは読み捨てられる。
 * プロセスをどうするかは呼び出し側が決める）。
 *
 * 【補足】処理の流れ:
 * 1. 'data' イベントで受け取ったチャンク（Buffer）から改行（0x0a）を探す。
 * 2. 改行までを pending（前回までの未完了部分）と連結して 1 行とし、onLine に渡す。
 * 3. 改行が見つからない残りは pending に貯め、次のチャンクを待つ。
 * 4. pending の合計が上限を超えたら fail() で打ち切る。
 * 5. ストリーム終端で pending に残りがあれば最後の 1 行として渡す。
 * 文字列ではなく Buffer のまま扱うのは、マルチバイト文字がチャンク境界で分断されても
 * 行単位で連結してから UTF-8 デコードすれば文字化けしないため。
 */
export function readJsonLines(
  stream: Readable,
  onLine: (line: string) => void,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let failed = false;
    const emit = (buffer: Buffer) => {
      const line = buffer.toString('utf8').trim();
      if (line) onLine(line);
    };
    const onData = (chunk: Buffer | string) => {
      if (failed) return;
      let data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      for (;;) {
        const newline = data.indexOf(0x0a);
        if (newline === -1) break;
        const head = data.subarray(0, newline);
        if (pendingBytes + head.length > maxLineBytes) {
          fail();
          return;
        }
        pending.push(head);
        const line = Buffer.concat(pending);
        pending = [];
        pendingBytes = 0;
        try {
          emit(line);
        } catch {
          // A handler bug must not stop the stream.
          // ハンドラーのバグでストリーム処理を止めてはならない。
        }
        data = data.subarray(newline + 1);
      }
      if (data.length > 0) {
        pendingBytes += data.length;
        if (pendingBytes > maxLineBytes) {
          fail();
          return;
        }
        pending.push(data);
      }
    };
    const fail = () => {
      failed = true;
      pending = [];
      stream.off('data', onData);
      // Keep draining so the writer is not blocked on a full pipe.
      // パイプが満杯で書き込み側（子プロセス）がブロックしないよう、読み捨てを続ける。
      stream.resume();
      reject(new LineTooLongError(maxLineBytes));
    };
    stream.on('data', onData);
    let ended = false;
    const finish = () => {
      if (failed || ended) return;
      ended = true;
      if (pendingBytes > 0) {
        try {
          emit(Buffer.concat(pending));
        } catch {
          // Ignore.
          // 無視する。
        }
      }
      resolve();
    };
    // 【補足】'end' と 'close' の両方が来る場合があるため、ended フラグで最終行の二重 emit を防ぐ。
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', (error) => {
      if (!failed) reject(error);
    });
  });
}

/** Keeps the last `limit` characters written to it (stderr diagnostics). （書き込まれた内容の末尾 `limit` 文字だけを保持する。stderr の診断用。） */
// 【補足】子プロセスの stderr を全部保持するとメモリを圧迫するため、失敗時のエラーメッセージに
// 添える末尾部分だけを残すリングバッファ的な用途。
export class TailBuffer {
  private text = '';
  constructor(private readonly limit = 8_192) {}
  append(chunk: Buffer | string): void {
    this.text = (this.text + chunk.toString()).slice(-this.limit);
  }
  toString(): string {
    return this.text;
  }
}

/**
 * Inherited Claude Code runtime markers that make a child think it is nested
 * in, or resuming, the parent's session (Multica `isFilteredChildEnvKey`).
 * The user-facing `CLAUDE_CODE_*` configuration namespace is kept.
 *
 * 日本語
 * 継承された Claude Code の実行時マーカー。これがあると子プロセスは自分が親のセッションに
 * ネストしている、あるいは親のセッションを再開していると思い込む
 * （Multica の `isFilteredChildEnvKey` に相当）。
 * ユーザー向けの `CLAUDE_CODE_*` 設定名前空間は残す。
 */
const SCRUBBED_ENV_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SSE_PORT',
]);

// 【補足】子プロセスに渡す環境変数を作る。親（このデーモン）の env から
// 上記マーカーと `CLAUDECODE_*`、ラン単位の QWEN_SESSION_SEND_TOKEN を除き、
// 最後に extra（アダプターが付け足す変数）で上書きする。
// デーモン自体が Claude Code の中から起動された場合でも、子の claude が誤動作しないようにするため。
export function scrubAgentEnv(
  env: NodeJS.ProcessEnv,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SCRUBBED_ENV_KEYS.has(key) || key.startsWith('CLAUDECODE_')) continue;
    // The session_send token is per run; never inherit one.
    // session_send のトークンはラン（実行）ごとに発行されるので、決して継承しない。
    if (key === 'QWEN_SESSION_SEND_TOKEN') continue;
    out[key] = value;
  }
  return { ...out, ...(extra ?? {}) };
}

/** JSON.stringify that never throws, bounded to `max` characters. （例外を投げない JSON.stringify。結果は `max` 文字までに切り詰める。） */
// 【補足】ツール呼び出しの引数や結果を UI 表示用に短くプレビューする用途。循環参照や
// BigInt などで JSON.stringify が例外を投げても undefined を返すだけにする。
export function previewJson(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text === undefined) return undefined;
    return text.length > max ? `${text.slice(0, max)}…` : text;
  } catch {
    return undefined;
  }
}
