/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルコマンド（または任意の実行ファイル）を子プロセスとして起動し、
// 出力の取得・デコード・端末描画・中断（kill）・バックグラウンド昇格（promote）までを一手に担う中核サービス。
// 実行方式は 2 系統ある:
//   1. PTY（疑似端末。node-pty 系ライブラリ）: 色付き出力や対話的プログラムに対応し、出力を
//      ヘッドレス端末（@xterm/headless）に書き込んで画面スナップショット（AnsiOutput）として配信する。
//   2. child_process（パイプ）: PTY が使えない場合や PTY を使わない呼び出しのフォールバック。
// 主な呼び出し元: packages/core/src/tools/shell.ts（Shell ツール）の ShellExecutionService.execute()、
// packages/core/src/tools/autofix-pr.ts の executeLaunch()、packages/core/src/sandbox/*、
// packages/cli/src/ui/AppContainer.tsx（PTY のリサイズ）、packages/cli/src/ui/components/ShellInputPrompt.tsx
// （PTY への入力・スクロール）など。
// 関連: utils/getPty.ts（PTY 実装の選択）、utils/terminalSerializer.ts（端末内容の直列化）、
// services/conpty-host.ts（Windows ConPTY の後始末）。

import stripAnsi from 'strip-ansi';
import { isUtf8 } from 'node:buffer';
import type { PtyImplementation } from '../utils/getPty.js';
import { getPty } from '../utils/getPty.js';
import { spawn as cpSpawn, spawnSync } from 'node:child_process';
import { TextDecoder } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import type { IPty } from '@lydell/node-pty';
import type { Terminal } from '@xterm/headless';
import { getCachedEncodingForBuffer } from '../utils/systemEncoding.js';
import { isBinary } from '../utils/textUtils.js';
import { getShellConfiguration, type ShellType } from '../utils/shell-utils.js';
import {
  loadXtermHeadless,
  type XtermHeadlessModule,
} from '../utils/load-xterm-headless.js';
import {
  serializeTerminalToObject,
  serializeTerminalToText,
  type AnsiOutput,
} from '../utils/terminalSerializer.js';
import { normalizePathEnvForWindows } from '../utils/windowsPath.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { formatMemoryUsage } from '../utils/formatters.js';
import { getShellContextEnvVars } from './shellContextEnv.js';
import { noteConPtyHostReleased, releaseConPtyHost } from './conpty-host.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getShellPagerEnv } from '../utils/shell-pager-env.js';

const debugLogger = createDebugLogger('SHELL_EXECUTION');

// 【補足】メモリに保持する出力の既定上限（64 MiB）と、設定で指定できる上限の天井（256 MiB）。
// SIGKILL_TIMEOUT_MS は SIGTERM 送信後、強制終了（SIGKILL）へ切り替えるまでの猶予。
const DEFAULT_MAX_BUFFERED_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_BUFFERED_OUTPUT_BYTES_CEILING = 256 * 1024 * 1024;
const SIGKILL_TIMEOUT_MS = 200;
/**
 * Post-exit settle fence: trailing stdio flows until 'close', but inherited
 * pipes held by descendants can defer 'close' indefinitely (PR #12067).
 * Settle on 'close' or the applicable bound after exit, whichever comes first:
 * POST_EXIT_STREAM_DRAIN_MS gives streamStdout/rawCapture callers 1000ms for
 * trailing writes; POST_EXIT_BUFFERED_DRAIN_MS limits buffered callers to
 * 200ms so a foreground `cmd &` does not add a long delay.
 *
 * 日本語
 * プロセス終了後の確定（settle）待ちの上限: 残りの標準入出力は 'close' まで流れてくるが、
 * 子孫プロセスが継承したパイプを握り続けると 'close' が無期限に遅れうる（PR #12067）。
 * そこで 'close' か、終了（exit）後の所定時間のどちらか早い方で確定させる:
 * POST_EXIT_STREAM_DRAIN_MS は streamStdout / rawCapture を使う呼び出し側に末尾書き込みのため 1000ms を与え、
 * POST_EXIT_BUFFERED_DRAIN_MS はバッファ型の呼び出し側を 200ms に制限して、フォアグラウンドの
 * `cmd &`（バックグラウンドジョブを残すコマンド）で長い遅延が生じないようにする。
 */
const POST_EXIT_STREAM_DRAIN_MS = 1000;
// Foreground commands need the same pipe drain without a long delay for `cmd &`.
// フォアグラウンドコマンドにも同じパイプの吸い出しが必要だが、`cmd &` で長く待たされないようにする。
const POST_EXIT_BUFFERED_DRAIN_MS = 200;
// Live PTY rendering only needs a short scrollback for interactive tailing.
// The full transcript is preserved separately in raw output and final replay.
//
// 日本語
// PTY のライブ描画は対話的に末尾を追うだけなので、短いスクロールバックで足りる。
// 全文は生出力（raw output）と最終リプレイで別途保持される。
const MAX_LIVE_TERMINAL_SCROLLBACK_LINES = 200;
/**
 * Bound on how long the background-promote drain waits for in-flight
 * processingChain callbacks to finish writing into the headless terminal
 * before snapshotting it. Kept separate from SIGKILL_TIMEOUT_MS so that
 * tuning kill escalation doesn't silently change drain behavior; same
 * 200ms default today, but the two have unrelated reasons-to-change.
 *
 * 日本語
 * バックグラウンド昇格（promote）時に、ヘッドレス端末のスナップショットを取る前に、
 * 処理中の processingChain コールバックが端末への書き込みを終えるのを待つ上限時間。
 * SIGKILL_TIMEOUT_MS とは分けてあり、kill の段階的強化を調整しても吸い出しの挙動が
 * 知らぬ間に変わらないようにしている。現在はどちらも 200ms だが、変更理由は互いに無関係。
 */
const PROMOTE_DRAIN_TIMEOUT_MS = 200;

/**
 * Read the `kind` discriminator off `abortSignal.reason` defensively:
 *   - Reject non-object reasons (DOMException, strings, numbers).
 *   - Read the `kind` property as an OWN property only — without
 *     `hasOwnProperty`, a polluted `Object.prototype.kind = 'background'`
 *     would force the kill path through the promote branch on any plain
 *     `abortController.abort({})`. Lifecycle/safety branches deserve the
 *     extra check.
 *   - Wrap the property read in try/catch — an own getter or a `Proxy`
 *     trap may throw during inspection. A throw here would propagate up
 *     past the abort handler (which is dispatched async and not awaited
 *     by AbortSignal), leaving the shell process alive instead of being
 *     killed on cancel. We swallow the throw and fall back to 'cancel'.
 *   - Whitelist the value against the known union — anything else (typos,
 *     future-untyped variants) defaults to `'cancel'` so the historical
 *     kill behavior is preserved as the safe fallback.
 *
 * Exported for direct unit testing of all eight cases (null /
 * undefined / non-object / `{}` no own kind / prototype-only kind /
 * unknown kind / throwing-accessor / Proxy trap, plus the two
 * happy-path inputs) — the integration tests only exercise the three
 * happy-path scenarios.
 *
 * 日本語
 * `abortSignal.reason` から判別子 `kind` を防御的に読み取る:
 *   - オブジェクト以外の reason（DOMException、文字列、数値）は受け付けない。
 *   - `kind` は自身のプロパティ（own property）としてのみ読む。`hasOwnProperty` を使わないと、
 *     汚染された `Object.prototype.kind = 'background'` によって、ただの
 *     `abortController.abort({})` でも kill 処理が promote 分岐に流れてしまう。
 *     ライフサイクル／安全性に関わる分岐なので追加の確認に値する。
 *   - プロパティ読み取りを try/catch で囲む。自身の getter や `Proxy` のトラップが検査中に例外を
 *     投げる可能性がある。ここで例外が出ると abort ハンドラ（非同期に呼ばれ AbortSignal は await しない）
 *     より外へ伝播し、キャンセル時に kill されるべきシェルプロセスが生き残ってしまう。
 *     そのため例外は握りつぶして 'cancel' にフォールバックする。
 *   - 値を既知のユニオンのホワイトリストと照合する。それ以外（タイプミス、将来の型なし変種）は
 *     `'cancel'` に既定し、従来の kill 挙動を安全なフォールバックとして維持する。
 *
 * 8 つのケース（null / undefined / 非オブジェクト / 自身の kind が無い `{}` / プロトタイプのみの kind /
 * 未知の kind / 例外を投げるアクセサ / Proxy トラップ、および 2 つの正常系入力）を直接単体テストする
 * ために export している。結合テストは 3 つの正常系シナリオしか通らない。
 */
export function getShellAbortReasonKind(
  reason: unknown,
): ShellAbortReason['kind'] {
  if (reason !== null && typeof reason === 'object') {
    try {
      // Both `hasOwnProperty.call` AND the `kind` read are inside the
      // try: `hasOwnProperty.call` triggers the `[[GetOwnProperty]]`
      // Proxy trap (`getOwnPropertyDescriptor` handler), so a Proxy
      // whose `getOwnPropertyDescriptor` throws — separate from a
      // throwing `get` trap — would otherwise propagate past the
      // helper.
      //
      // 日本語
      // `hasOwnProperty.call` と `kind` の読み取りの両方を try の中に置く:
      // `hasOwnProperty.call` は `[[GetOwnProperty]]` の Proxy トラップ（`getOwnPropertyDescriptor`
      // ハンドラ）を起動するため、`get` トラップとは別に `getOwnPropertyDescriptor` が例外を投げる
      // Proxy だと、そうしなければ例外がこのヘルパーの外へ伝播してしまう。
      if (Object.prototype.hasOwnProperty.call(reason, 'kind')) {
        const kind = (reason as { kind?: unknown }).kind;
        // INVARIANT — three points must be kept in sync when extending
        // `ShellAbortReason`:
        //   (1) the discriminated union below (`type ShellAbortReason`),
        //   (2) the value-equality whitelist on this line, and
        //   (3) the `case` arms in both abort-handler switches (the
        //       `default: { const _exhaustive: never = kind; ... }`
        //       statically forces #3 when #1 grows, but #2 has no
        //       compile-time tie to the union; if you forget to extend
        //       it the new variant silently degrades to 'cancel' here
        //       and the `case` you added in #3 is never reached).
        //
        // 日本語
        // 不変条件 — `ShellAbortReason` を拡張するときは 3 箇所を同期させること:
        //   (1) 下の判別可能ユニオン（`type ShellAbortReason`）
        //   (2) この行の値比較によるホワイトリスト
        //   (3) 2 つの abort ハンドラの switch 内の `case` 節
        //       （`default: { const _exhaustive: never = kind; ... }` により (1) が増えると (3) は
        //       静的に強制されるが、(2) はユニオンとコンパイル時の結びつきが無い。拡張し忘れると
        //       新しい変種はここで黙って 'cancel' に落ち、(3) に追加した `case` には到達しない）。
        if (kind === 'background' || kind === 'cancel') return kind;
      }
    } catch {
      // Throwing accessor / Proxy trap (either `get` or
      // `getOwnPropertyDescriptor`) — fall back to safe kill below.
      // 例外を投げるアクセサ／Proxy トラップ（`get` か `getOwnPropertyDescriptor`）の場合 —
      // 下の安全な kill にフォールバックする。
    }
  }
  return 'cancel';
}

/**
 * On Windows, prefix the command with a statement that forces UTF-8 output
 * encoding so that non-ASCII characters are emitted as UTF-8 regardless of
 * the system codepage.
 *
 * - PowerShell: uses `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;`
 * - cmd.exe: uses `{SystemRoot}\System32\chcp.com 65001 >nul 2>nul &`
 *
 * 日本語
 * Windows では、システムのコードページに関係なく非 ASCII 文字が UTF-8 で出力されるよう、
 * 出力エンコーディングを UTF-8 に強制する文をコマンドの前に付ける。
 *
 * - PowerShell: `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;` を使う
 * - cmd.exe: `{SystemRoot}\System32\chcp.com 65001 >nul 2>nul &` を使う
 * 【補足】chcp.com をフルパスで指定するのは、PATH 上の偽の chcp を実行させないため（多層防御）。
 */
const CHCP = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\chcp.com`;

// 【補足】`const _exhaustive: never = shell` は網羅性チェックのイディオム。ShellType に新しい値が
// 追加されて case が足りないと、ここでコンパイルエラーになる（Java の sealed + switch 式の網羅検査に近い）。
function applyUtf8Prefix(command: string, shell: ShellType): string {
  if (os.platform() !== 'win32') return command;
  switch (shell) {
    case 'powershell':
      return (
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' + command
      );
    case 'cmd':
      // Resolved at module-load time (defense-in-depth, matches WINDOWS_TASKKILL pattern, see #5873)
      // モジュール読み込み時に解決済み（多層防御。WINDOWS_TASKKILL と同じパターン、#5873 参照）
      return `${CHCP} 65001 >nul 2>nul & ${command}`;
    case 'bash':
      return command;
    default: {
      const _exhaustive: never = shell;
      return _exhaustive;
    }
  }
}

/**
 * Discriminated reason attached to the AbortSignal that drives execute().
 * Default behavior (no reason set, or `{ kind: 'cancel' }`) is the historical
 * tree-kill on abort. `{ kind: 'background' }` is a takeover signal: the
 * caller has accepted ownership of the child process and wants execute() to
 * relinquish it without killing — used by the foreground-shell → background
 * promote path so the in-flight child keeps running.
 *
 * Callers MUST attach their own listeners (data / exit / error) to the live
 * child *before* calling `abortController.abort({ kind: 'background', ... })`,
 * since execute() drops the child from its active set on background-abort and
 * will no longer route events to its own handlers' downstream consumers.
 *
 * 日本語
 * execute() を制御する AbortSignal に付ける判別可能な理由（reason）。
 * 既定の挙動（reason 無し、または `{ kind: 'cancel' }`）は従来どおり中断時にプロセスツリーを kill する。
 * `{ kind: 'background' }` は引き継ぎシグナルで、呼び出し側が子プロセスの所有権を受け取り、
 * execute() には kill せずに手放してほしいことを表す。フォアグラウンドのシェルをバックグラウンドへ
 * 昇格（promote）する経路で使われ、実行中の子プロセスはそのまま動き続ける。
 *
 * 呼び出し側は `abortController.abort({ kind: 'background', ... })` を呼ぶ *前に*、生きている
 * 子プロセスへ自前のリスナー（data / exit / error）を付けなければならない（MUST）。execute() は
 * background 中断時に子プロセスを自身の管理集合から外し、以後は自分のハンドラの下流にイベントを流さないため。
 * 【補足】`A | B` はユニオン型。`kind` の値で型が絞り込まれる「判別可能ユニオン」（discriminated union）。
 */
export type ShellAbortReason =
  | { kind: 'cancel' }
  | {
      kind: 'background';
      shellId?: string;
      /** Moved so that a message from the user could reach the model. （ユーザーのメッセージをモデルに届けるために移動された場合に true） */
      forUserMessage?: boolean;
      /** Called once the promoted process is registered and can be stopped. （昇格したプロセスが登録され停止可能になった時点で 1 回呼ばれる） */
      onRegistered?: (shellId: string) => void;
    };

/**
 * Returns true only for a real process-signal termination.
 * node-pty reports signal 0 for a clean exit; the service normalizes that
 * value to null at its boundary, while this predicate remains defensive for
 * legacy or mocked result objects.
 *
 * 日本語
 * 実際にプロセスがシグナルで終了した場合にのみ true を返す。
 * node-pty は正常終了時に signal 0 を報告する。サービスは境界でその値を null に正規化するが、
 * 旧形式やモックの結果オブジェクトに備えて、この判定関数は防御的に 0 も除外する。
 */
export function isSignalTermination(
  signal: number | NodeJS.Signals | null,
): boolean {
  return signal !== null && signal !== 0;
}

// 【補足】シェル文字列ではなく、実行ファイルと引数を直接指定して起動するための記述子。
// executeLaunch() で使う（シェルを経由しないので引数のクォートやインジェクションを気にしなくてよい）。
// stdin は子プロセスへ書き込む入力、inheritStdin は親の標準入力を継承するかどうか。
export interface ProcessLaunch {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  stdin?: string | Buffer;
  inheritStdin?: boolean;
}

// 【補足】起動する実行ファイルと引数を決める。
//   - ProcessLaunch: 指定どおりの実行ファイル・引数（shell は undefined）。
//   - 文字列: getShellConfiguration() でプラットフォームのシェル（bash -c / cmd /c / powershell 等）を選び、
//     コマンド文字列を最後の引数として渡す（Windows では UTF-8 出力の前置きを付ける）。
function launchCommand(input: string | ProcessLaunch) {
  if (typeof input !== 'string') {
    return {
      executable: input.executable,
      args: [...input.args],
      shell: undefined,
    };
  }
  const { executable, argsPrefix, shell } = getShellConfiguration();
  return {
    executable,
    args: [...argsPrefix, applyUtf8Prefix(input, shell)],
    shell,
  };
}

/** A structured result from a shell command execution. （シェルコマンド実行の構造化された結果） */
export interface ShellExecutionResult {
  /**
   * Buffered raw output captured for callers that need bytes instead of the
   * decoded display string. This buffer is bounded by maxBufferedOutputBytes,
   * so it may contain only the retained prefix when the capture limit is
   * exceeded.
   *
   * 日本語
   * デコード済みの表示用文字列ではなくバイト列を必要とする呼び出し側のために取得した生出力。
   * maxBufferedOutputBytes で上限が掛かるため、上限超過時は保持された先頭部分だけになる場合がある。
   */
  rawOutput: Buffer;
  /** The combined, decoded output as a string. （stdout/stderr を合わせてデコードした出力文字列） */
  output: string;
  /**
   * The process exit code. Child-process signal termination reports null;
   * PTY signal termination may still carry a numeric exit code.
   *
   * 日本語
   * プロセスの終了コード。child_process でシグナル終了した場合は null。
   * PTY でシグナル終了した場合は数値の終了コードを持つことがある。
   */
  exitCode: number | null;
  /**
   * The non-zero signal that terminated the process, if any. A node-pty
   * clean-exit signal of 0 is normalized to null at the service boundary.
   *
   * 日本語
   * プロセスを終了させた 0 以外のシグナル（あれば）。node-pty の正常終了時の signal 0 は
   * サービスの境界で null に正規化される。
   */
  signal: number | null;
  /**
   * An error object if the process failed to spawn. Also set when a spawned
   * process was terminated by a pty resource limit (bounded hold / write
   * queue): then exitCode and signal stay null and no native exit is
   * fabricated.
   *
   * 日本語
   * プロセスの起動（spawn）に失敗した場合のエラー。起動済みのプロセスが PTY のリソース上限
   * （保持量の上限／書き込みキュー）によって終了させられた場合にも設定される。その場合 exitCode と
   * signal は null のままで、実際には無かったネイティブの終了情報を捏造しない。
   */
  error: Error | null;
  /** A boolean indicating if the command was aborted by the user. （ユーザーによって中断されたかどうか） */
  aborted: boolean;
  /**
   * True iff execute() returned because of a background-promote abort
   * (`signal.reason.kind === 'background'`) — the child process is still
   * alive and the caller has taken over its lifecycle. Callers receiving
   * `promoted: true` must NOT treat exitCode/signal as terminal — the
   * underlying process has not exited.
   *
   * Note on the result shape: when `promoted: true`, `aborted` is set to
   * `false` even though the AbortSignal fired. The contract is that
   * `aborted` answers "should the caller emit a cancel/timeout
   * message?" — and a promoted shell is neither cancelled nor timed
   * out (the child kept running, ownership simply transferred). This
   * lets existing `if (result.aborted)` branches stay unchanged; new
   * promote handling lives in a separate `if (result.promoted)` arm.
   * Settled in #3831 design question 7 / @tanzhenxin's PR-1 review note.
   *
   * 日本語
   * execute() がバックグラウンド昇格の中断（`signal.reason.kind === 'background'`）によって
   * 戻った場合にのみ true。子プロセスはまだ生きており、呼び出し側がそのライフサイクルを引き継いでいる。
   * `promoted: true` を受け取った呼び出し側は exitCode / signal を終了状態として扱ってはならない
   * （MUST NOT）— 実際のプロセスはまだ終了していない。
   *
   * 結果の形についての注記: `promoted: true` のとき、AbortSignal は発火しているが `aborted` は
   * `false` になる。`aborted` は「呼び出し側がキャンセル／タイムアウトのメッセージを出すべきか」に
   * 答えるという約束であり、昇格したシェルはキャンセルでもタイムアウトでもない（子プロセスは動き続け、
   * 所有権が移っただけ）。これにより既存の `if (result.aborted)` 分岐は変更不要で、昇格の処理は
   * 別の `if (result.promoted)` 分岐に置ける。#3831 の設計課題 7 と PR-1 のレビュー指摘で決定済み。
   */
  promoted?: boolean;
  /** The process ID of the spawned shell. （起動したシェルのプロセス ID） */
  pid: number | undefined;
  /** The method used to execute the shell command. （シェルコマンドの実行に使った方式） */
  executionMethod:
    | 'lydell-node-pty'
    | 'node-pty'
    | 'qwen-bun-pty'
    | 'child_process'
    | 'none';
  /**
   * True when output was discarded at the maxBufferedOutputBytes bound, so
   * `output` is a retained prefix rather than the whole stream.
   *
   * 日本語
   * maxBufferedOutputBytes の上限で出力が破棄された場合に true。このとき `output` は
   * ストリーム全体ではなく保持された先頭部分になる。
   */
  outputCaptureLimitExceeded?: boolean;
  /**
   * The process exited, but its stdout was still open
   * when the post-exit drain ran out — something it started in the
   * background still holds it, and what that prints is not in the result.
   * A held stderr alone does not set it.
   *
   * 日本語
   * プロセスは終了したが、終了後の吸い出し待ちが時間切れになった時点で stdout がまだ開いていた。
   * つまりそのプロセスがバックグラウンドで起動した何かがまだ stdout を握っており、それが出力する内容は
   * 結果に含まれない。stderr だけが握られている場合は設定されない。
   */
  stdoutHeldAfterExit?: boolean;
}

/** A handle for an ongoing shell execution. （実行中のシェルコマンドのハンドル） */
export interface ShellExecutionHandle {
  /** The process ID of the spawned shell. （起動したシェルのプロセス ID） */
  pid: number | undefined;
  /** A promise that resolves with the complete execution result. （実行完了時に最終結果で解決される Promise） */
  result: Promise<ShellExecutionResult>;
}

// 【補足】起動前の時点で既に中断シグナルが発火していた場合に返す、何も実行していない結果のハンドル。
function createPreSpawnAbortedHandle(): ShellExecutionHandle {
  return {
    pid: undefined,
    result: Promise.resolve({
      rawOutput: Buffer.alloc(0),
      output: '',
      exitCode: null,
      signal: null,
      error: null,
      aborted: true,
      pid: undefined,
      executionMethod: 'none',
    }),
  };
}

// 【補足】実行時の表示・出力設定。terminalWidth/Height はヘッドレス端末・PTY のサイズ、pager は
// PAGER 環境変数に使うページャ、showColor は ANSI 色を残すか、defaultFg/Bg は既定の前景色・背景色。
export interface ShellExecutionConfig {
  /** Emit buffered output snapshots while a non-PTY command is running. （PTY を使わないコマンドの実行中に、バッファ済み出力のスナップショットを送出する） */
  streamBufferedOutput?: boolean;
  terminalWidth?: number;
  terminalHeight?: number;
  pager?: string;
  showColor?: boolean;
  defaultFg?: string;
  defaultBg?: string;
  /**
   * Upper bound for foreground output retained in memory for the final
   * ShellExecutionResult. The process stream is still drained after this
   * limit, but additional bytes are discarded instead of decoded into one
   * giant JavaScript string.
   *
   * 日本語
   * 最終的な ShellExecutionResult のためにメモリへ保持するフォアグラウンド出力の上限。
   * この上限を超えてもプロセスのストリームは読み続けるが、超過分のバイトは 1 つの巨大な
   * JavaScript 文字列へデコードせずに破棄する。
   */
  maxBufferedOutputBytes?: number;
  // Used for testing
  // テスト用
  disableDynamicLineTrimming?: boolean;
}

// 【補足】設定値を正の整数に丸め、天井（256 MiB）で頭打ちにする。未指定・不正値・0 以下なら既定の 64 MiB。
function getMaxBufferedOutputBytes(config: ShellExecutionConfig): number {
  const configured = config.maxBufferedOutputBytes;
  const floored =
    typeof configured === 'number' && Number.isFinite(configured)
      ? Math.floor(configured)
      : 0;
  return floored > 0
    ? Math.min(floored, MAX_BUFFERED_OUTPUT_BYTES_CEILING)
    : DEFAULT_MAX_BUFFERED_OUTPUT_BYTES;
}

// 【補足】バイト列を文字列にデコードする。エンコーディングは utils/systemEncoding.ts の
// getCachedEncodingForBuffer() で決める（有効な UTF-8 なら utf-8、そうでなければ CP932 などシステムの
// 既定コードページ、または chardet による推定）。キャッシュされるのはシステムのエンコーディングの取得結果のみ。
function decodeBufferedOutput(finalBuffer: Buffer): string {
  const fallbackEncoding = getCachedEncodingForBuffer(finalBuffer);
  return new TextDecoder(fallbackEncoding).decode(finalBuffer);
}

// 【補足】リングバッファ（末尾だけ保持するバッファ）のプレビューをデコードする。先頭が UTF-8 の
// 継続バイト（0b10xxxxxx）なら最大 3 バイト読み飛ばして文字境界に揃える。
function decodePreviewTail(buffer: Buffer): string {
  let start = 0;
  while (start < buffer.length && start < 3 && (buffer[start] & 0xc0) === 0x80)
    start++;
  const aligned = buffer.subarray(start);
  // A ring can start inside a UTF-8 character; keep legacy bytes unless the
  // remainder contains a valid multibyte UTF-8 sequence.
  // リングは UTF-8 文字の途中から始まりうる。残りが有効なマルチバイト UTF-8 列を含む場合を除き、
  // （UTF-8 以外の）従来エンコーディングのバイトとして元のまま扱う。
  return decodeBufferedOutput(
    start > 0 && isUtf8(aligned) && aligned.some((byte) => byte >= 0xc2)
      ? aligned
      : buffer,
  );
}

// 【補足】出力が保持上限を超えた場合、末尾に「上限を超えたので先頭だけ保持した」旨の通知を付ける。
// LLM やユーザーが出力が途中で切れていることに気付けるようにするため。
function appendOutputCaptureLimitNotice(
  output: string,
  didExceedLimit: boolean,
  totalBytesReceived: number,
  maxBufferedOutputBytes: number,
): string {
  if (!didExceedLimit) {
    return output;
  }

  const notice =
    `[Output exceeded the maximum captured size of ` +
    `${formatMemoryUsage(maxBufferedOutputBytes)}; captured the first ` +
    `${formatMemoryUsage(maxBufferedOutputBytes)} of ` +
    `${formatMemoryUsage(totalBytesReceived)} and discarded the rest to ` +
    `avoid constructing an oversized JavaScript string.]`;

  return output ? `${output}\n\n${notice}` : notice;
}

/**
 * Optional caller-side handlers for the *post-promote* lifetime of a
 * background-promoted child process. PR-2 (#3894) detached every
 * service-side listener at promote time and froze `result.output` at
 * the snapshot; without these hooks the still-running child's bytes
 * are lost and the registry entry stays `'running'` until `task_stop`
 * / session-end cleanup. PR-2.5 (#3831 follow-up) wires shell.ts to
 * pass these so promoted shells behave like regular background shells:
 * bytes append to `bg_xxx.output` and the entry transitions to
 * `'completed'` / `'failed'` on natural child exit.
 *
 * Backwards compat: if `postPromote` is unset on the options bag the
 * service preserves the caller-visible half of the PR-2 detach-everything
 * contract — no data listener is re-attached and no callback the caller did
 * not provide fires. The settle listener that reaps and releases the conout
 * worker is still attached internally (see #11303).
 *
 * 日本語
 * バックグラウンドへ昇格した子プロセスの *昇格後* の生存期間に使う、呼び出し側の任意のハンドラ。
 * PR-2（#3894）は昇格時にサービス側のリスナーをすべて外し、`result.output` をスナップショット時点で
 * 固定していた。これらのフックが無いと、動き続ける子プロセスのバイト列は失われ、レジストリの
 * エントリは `task_stop` かセッション終了時の後始末まで `'running'` のままになる。
 * PR-2.5（#3831 の追随対応）で shell.ts がこれらを渡すようにし、昇格したシェルが通常の
 * バックグラウンドシェルと同様に振る舞うようにした: バイト列は `bg_xxx.output` に追記され、
 * 子プロセスが自然終了するとエントリは `'completed'` / `'failed'` に遷移する。
 *
 * 後方互換: オプションに `postPromote` が無ければ、サービスは PR-2 の「すべて外す」契約のうち
 * 呼び出し側から見える部分を維持する — data リスナーは付け直さず、呼び出し側が渡していない
 * コールバックも呼ばない。ただし、プロセスを回収し conout ワーカーを解放する settle リスナーは
 * 内部的に引き続き付ける（#11303 参照）。
 */
export interface ShellPostPromoteHandlers {
  /**
   * Fired for each output chunk the still-running child produces
   * AFTER `result.promoted` resolves. Same `ShellOutputEvent` shape
   * the foreground stream uses so callers can reuse rendering logic;
   * `binary_detected` / `binary_progress` are NOT re-emitted (those
   * decisions were made pre-promote against the same byte stream).
   *
   * 日本語
   * `result.promoted` が解決した *後* に、動き続ける子プロセスが出力するチャンクごとに呼ばれる。
   * フォアグラウンドのストリームと同じ `ShellOutputEvent` の形なので、呼び出し側は描画処理を再利用できる。
   * `binary_detected` / `binary_progress` は再送出しない（それらの判定は昇格前に同じバイト列に
   * 対して済んでいる）。
   */
  onData?: (event: ShellOutputEvent) => void;
  /**
   * Fired exactly once when the post-promote child settles — natural
   * child-process exit (`exitCode` set, `signal: null`), natural PTY
   * exit (`exitCode` set, clean-exit signal normalized to `null`), signal kill (which may carry
   * `exitCode: 0` with a non-zero signal on PTY, or `exitCode: null`
   * with a string signal from `child_process`), or spawn-side error
   * (`error` set). NOT
   * fired for the promote-time resolve itself (that's the
   * `result.promoted` Promise resolution). Callers wire this to the
   * registry's `complete` / `fail` transitions.
   *
   * 日本語
   * 昇格後の子プロセスが確定（settle）したときにちょうど 1 回呼ばれる — child_process の自然終了
   * （`exitCode` あり、`signal: null`）、PTY の自然終了（`exitCode` あり、正常終了のシグナルは `null` に
   * 正規化）、シグナルによる kill（PTY では非 0 のシグナルと `exitCode: 0` を伴うことがあり、
   * `child_process` では文字列のシグナルと `exitCode: null`）、または起動側のエラー（`error` あり）。
   * 昇格時の resolve 自体（それは `result.promoted` の Promise の解決）では呼ばれない。
   * 呼び出し側はこれをレジストリの `complete` / `fail` 遷移につなぐ。
   */
  onSettle?: (info: ShellPostPromoteSettleInfo) => void;
}

export interface ShellPostPromoteSettleInfo {
  exitCode: number | null;
  signal: number | NodeJS.Signals | null;
  error?: Error;
  /** `Date.now()` at the moment the service observed the exit/error. （サービスが終了／エラーを観測した時点の `Date.now()`） */
  endTime: number;
}

/**
 * Options bag for `ShellExecutionService.execute()`. Kept as an
 * interface (rather than the prior inline shape) so future additions
 * land without breaking signatures.
 *
 * 日本語
 * `ShellExecutionService.execute()` のオプションをまとめたオブジェクト。（以前のインライン型ではなく）
 * インターフェースとして定義し、将来の追加でシグネチャを壊さないようにしている。
 * 【補足】streamStdout は stdout をデコード済みの文字列チャンクとして逐次 'data' イベントで流すモード
 * （ターミナル描画を介さない）。rawCapture は生バイトをファイル等に書き出す受け口。
 */
export interface ShellExecuteOptions {
  streamStdout?: boolean;
  /** Stream byte-exact child output without text decoding or binary sniffing. （テキストのデコードやバイナリ判定をせず、子プロセスの出力をバイト単位でそのまま流す） */
  streamRawOutput?: boolean;
  rawCapture?: ShellRawCaptureSink;
  /**
   * Post-promote callback hooks. See {@link ShellPostPromoteHandlers}.
   * Optional; omit to preserve the caller-visible PR-2 detach-everything
   * contract (the settle listener still attaches internally).
   *
   * 日本語
   * 昇格後のコールバックフック。{@link ShellPostPromoteHandlers} を参照。
   * 任意。省略すると、呼び出し側から見える PR-2 の「すべて外す」契約が維持される
   * （settle リスナーは内部的には引き続き付く）。
   */
  postPromote?: ShellPostPromoteHandlers;
}

// 【補足】生出力の書き出し先インターフェース（例: packages/core/src/managed-runtime/local-shell-result-capture.ts）。
// write はチャンクごとに await され（背圧）、finish は各ストリームの完了（complete=false なら途中打ち切り）を通知する。
// setStarted は起動した PID、setProcessResult は最終結果を受け取る。
export interface ShellRawCaptureSink {
  write(stream: 'stdout' | 'stderr', chunk: Buffer): Promise<void>;
  finish(stream: 'stdout' | 'stderr', complete: boolean): Promise<void>;
  setStarted(pid: number): void;
  setProcessResult(result: ShellExecutionResult): void;
}

/**
 * Describes a structured event emitted during shell command execution.
 *
 * 日本語
 * シェルコマンド実行中に送出される構造化イベント。
 * 【補足】type で判別するユニオン型。'data' の chunk は、PTY では画面全体のスナップショット（AnsiOutput:
 * 行ごとの色付きトークン配列）、パイプでは文字列になる。UI（packages/cli の ShellInputPrompt 等）や
 * Shell ツールがこれを受け取って表示を更新する。
 */
export type ShellOutputEvent =
  | {
      /** The event contains a byte-exact output chunk. （バイト単位で正確な出力チャンクを含むイベント） */
      type: 'raw_data';
      chunk: Buffer;
      stream: 'stdout' | 'stderr';
    }
  | {
      /** The event contains a chunk of output data. （出力データのチャンクを含むイベント） */
      type: 'data';
      /** The decoded string chunk. （デコード済みのチャンク） */
      chunk: string | AnsiOutput;
      stream?: 'stdout' | 'stderr';
    }
  | {
      /** Signals that the output stream has been identified as binary. （出力ストリームがバイナリと判定されたことを知らせる） */
      type: 'binary_detected';
    }
  | {
      /** Provides progress updates for a binary stream. （バイナリストリームの進捗を知らせる） */
      type: 'binary_progress';
      /** The total number of bytes received so far. （これまでに受信した総バイト数） */
      bytesReceived: number;
    };

// 【補足】実行中の PTY 1 つ分の情報。PTY プロセスと、その出力を描画するヘッドレス端末の組。
interface ActivePty {
  ptyProcess: IPty;
  headlessTerminal: Terminal;
}

const getErrnoCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
};

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// 【補足】PTY のプロセス終了時に読み取り側でよく発生する EIO / EAGAIN を「想定内のエラー」と判定する。
// これらは異常ではないので、エラーとして扱わず無視するために使う。
const isExpectedPtyReadExitError = (error: unknown): boolean => {
  const code = getErrnoCode(error);
  if (code === 'EIO' || code === 'EAGAIN') {
    return true;
  }

  const message = getErrorMessage(error);
  return message.includes('read EIO') || message.includes('EAGAIN');
};

// 【補足】PTY が既に終了した直後にリサイズ（resizePty）やスクロール（scrollPty）を行った場合の競合（ESRCH: プロセス無し、
// EBADF: 不正なファイルディスクリプタ）を「想定内」と判定する。
const isExpectedPtyExitRaceError = (error: unknown): boolean => {
  const code = getErrnoCode(error);
  if (code === 'ESRCH' || code === 'EBADF') {
    return true;
  }

  const message = getErrorMessage(error);
  return (
    message.includes('ioctl(2) failed, EBADF') ||
    message.includes('Cannot resize a pty that has already exited')
  );
};

// 【補足】PTY の生出力全体を、新しいヘッドレス端末（スクロールバック 10000 行）に書き込み直して
// プレーンテキストに直列化する。ライブ表示用端末はスクロールバックが短い（200 行）ため、最終結果の
// 全文はこの「リプレイ」で得る。カーソル移動や上書き（プログレスバー等）も端末として解釈された結果になる。
const replayTerminalOutput = async (
  output: string,
  cols: number,
  rows: number,
  Terminal: XtermHeadlessModule['Terminal'],
): Promise<string> => {
  const replayTerminal = new Terminal({
    allowProposedApi: true,
    cols,
    rows,
    scrollback: 10000,
    convertEol: true,
    // This headless terminal only captures output, so suppress parser diagnostics.
    // このヘッドレス端末は出力の取得専用なので、パーサの診断メッセージは抑止する。
    logLevel: 'off',
  });

  try {
    await new Promise<void>((resolve) => {
      replayTerminal.write(output, () => resolve());
    });
    return serializeTerminalToText(replayTerminal);
  } finally {
    replayTerminal.dispose();
  }
};

// 【補足】以下は AnsiOutput（行 → 書式付きトークン配列）を扱う小さなヘルパー群:
//   - getLastNonEmptyAnsiLineIndex / trimTrailingEmptyAnsiLines: 末尾の空行を除く。
//   - areAnsiOutputsEqual: 前回送出したスナップショットと同一かを比較し、変化が無ければ再送しないために使う。
//   - createPlainAnsiLine / serializePlainViewportToAnsiOutput: 色なし表示（showColor=false）用に、
//     端末の表示領域を書式なしの行に変換する（折り返された行を 1 行に戻すオプション付き）。
const getLastNonEmptyAnsiLineIndex = (output: AnsiOutput): number => {
  for (let i = output.length - 1; i >= 0; i--) {
    const line = output[i];
    if (
      line
        .map((segment) => segment.text)
        .join('')
        .trim().length > 0
    ) {
      return i;
    }
  }

  return -1;
};

const trimTrailingEmptyAnsiLines = (output: AnsiOutput): AnsiOutput =>
  output.slice(0, getLastNonEmptyAnsiLineIndex(output) + 1);

const areAnsiOutputsEqual = (
  left: AnsiOutput | null,
  right: AnsiOutput,
): boolean => {
  if (!left || left.length !== right.length) {
    return false;
  }

  return left.every((leftLine, lineIndex) => {
    const rightLine = right[lineIndex];
    if (leftLine.length !== rightLine.length) {
      return false;
    }

    return leftLine.every((leftToken, tokenIndex) => {
      const rightToken = rightLine[tokenIndex];
      return (
        leftToken.text === rightToken.text &&
        leftToken.bold === rightToken.bold &&
        leftToken.italic === rightToken.italic &&
        leftToken.underline === rightToken.underline &&
        leftToken.dim === rightToken.dim &&
        leftToken.inverse === rightToken.inverse &&
        leftToken.fg === rightToken.fg &&
        leftToken.bg === rightToken.bg
      );
    });
  });
};

const createPlainAnsiLine = (text: string) => [
  {
    text,
    bold: false,
    italic: false,
    underline: false,
    dim: false,
    inverse: false,
    fg: '',
    bg: '',
  },
];

const serializePlainViewportToAnsiOutput = (
  terminal: Terminal,
  unwrapWrappedLines = false,
): AnsiOutput => {
  const buffer = terminal.buffer.active;
  const lines: AnsiOutput = [];

  for (let y = 0; y < terminal.rows; y++) {
    const line = buffer.getLine(buffer.viewportY + y);
    const lineContent = line ? line.translateToString(true) : '';

    if (unwrapWrappedLines && line?.isWrapped && lines.length > 0) {
      lines[lines.length - 1][0].text += lineContent;
    } else {
      lines.push(createPlainAnsiLine(lineContent));
    }
  }

  return lines;
};

// 【補足】プロセス終了時（process 'exit'）の後始末をプラットフォーム別に切り替える戦略（Strategy パターン）。
// Windows は taskkill、POSIX はプロセスグループへの SIGKILL を使う。
interface ProcessCleanupStrategy {
  killPty(pid: number, pty: ActivePty): void;
  killChildProcesses(pids: Set<number>): void;
}

/**
 * Kills a PTY shell process on Windows via taskkill. Under ConPTY,
 * `ptyProcess.kill()` only tears down the pseudo-console host, not the
 * pwsh/powershell/cmd process (microsoft/node-pty#333), so idle shells pile up
 * until OOM (#5873).
 *
 * `tree` sets the blast radius:
 *  - `true` (`/t`): also kill descendants. Use for cancellation and app-exit
 *    cleanup, where the user has abandoned the whole command.
 *  - `false`: kill only the shell pid. Use for the normal-completion reap: the
 *    leak is the idle shell itself, and a command that finished may have
 *    intentionally detached a child (e.g. `Start-Process`) that should outlive
 *    the shell — `/t` would take that child down too.
 *
 * A failed *launch* of taskkill (System32 off PATH, EMFILE, EACCES) is reported
 * via an async 'error' event, not a throw, so the try/catch below cannot see
 * it. Without a listener that 'error' would bubble up as an unhandled
 * EventEmitter error and crash the CLI from this cleanup path; the 'error' and
 * 'exit' listeners below log the failure via debugLogger without re-throwing.
 * Callers that need the kill to actually land must provide their own fallback —
 * see performCancelKill. See #5873.
 *
 * 日本語
 * Windows で PTY のシェルプロセスを taskkill で kill する。ConPTY 環境では `ptyProcess.kill()` は
 * 疑似コンソールのホストを壊すだけで pwsh / powershell / cmd プロセス自体は終了しない
 * （microsoft/node-pty#333）ため、アイドルなシェルが溜まってメモリ不足（OOM）に至る（#5873）。
 *
 * `tree` は影響範囲を決める:
 *  - `true`（`/t`）: 子孫プロセスも kill する。ユーザーがコマンド全体を放棄したキャンセル時や
 *    アプリ終了時の後始末で使う。
 *  - `false`: シェルの pid だけを kill する。正常完了後の回収で使う。漏れているのはアイドルな
 *    シェルそのものであり、完了したコマンドが意図的に切り離した子プロセス（例: `Start-Process`）は
 *    シェルより長生きすべきなので、`/t` だとその子まで巻き込んでしまう。
 *
 * taskkill の *起動* 失敗（System32 が PATH に無い、EMFILE、EACCES）は throw ではなく非同期の
 * 'error' イベントで通知されるため、下の try/catch では捕捉できない。リスナーが無いとその 'error' は
 * 未処理の EventEmitter エラーとして浮上し、この後始末経路から CLI をクラッシュさせる。下の 'error' と
 * 'exit' リスナーは再 throw せずに debugLogger で失敗を記録する。kill が確実に効く必要がある呼び出し側は
 * 自前のフォールバックを用意すること — performCancelKill を参照。#5873 参照。
 */
// Resolve taskkill by absolute System32 path, never the bare name. On Windows
// child_process spawn resolves a bare command through the executable search
// path AND the current directory, so a taskkill.exe/.bat planted in the
// workspace or on PATH could run from these cleanup paths with the CLI's
// environment — arbitrary code execution out of a benign teardown. See #5873.
//
// 日本語
// taskkill は裸の名前ではなく、必ず System32 の絶対パスで解決する。Windows の child_process の spawn は
// 裸のコマンドを実行ファイル検索パス *と* カレントディレクトリから解決するため、ワークスペースや PATH 上に
// 仕込まれた taskkill.exe / .bat が CLI の環境変数のままこれらの後始末経路から実行されうる —
// 無害な後片付けからの任意コード実行になる。#5873 参照。
const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
const WINDOWS_TASKKILL_OPTIONS = { windowsHide: true } as const;

const windowsKillPid = (pid: number, tree: boolean): void => {
  try {
    // Flags-first, matching windowsStrategy.killPty / killChildProcesses so
    // every taskkill invocation greps the same way (taskkill is order-agnostic).
    // windowsStrategy.killPty / killChildProcesses と同じくフラグを先に並べ、すべての taskkill 呼び出しを
    // 同じ形で grep できるようにする（taskkill 自体は引数の順序を問わない）。
    const args = tree
      ? ['/f', '/t', '/pid', pid.toString()]
      : ['/f', '/pid', pid.toString()];
    const killer = cpSpawn(WINDOWS_TASKKILL, args, WINDOWS_TASKKILL_OPTIONS);
    // Log (don't crash on) a failed launch: silently swallowing it would let
    // the #5873 pwsh leak quietly return with no diagnostic trail under
    // enterprise lockdown / EMFILE / antivirus interception.
    // 起動失敗はクラッシュさせずにログに残す。黙って握りつぶすと、企業のロックダウン環境・EMFILE・
    // ウイルス対策ソフトの介入などの下で #5873 の pwsh リークが診断の痕跡なしに静かに再発しうる。
    killer.on('error', (e) => {
      debugLogger.warn(
        `windowsKillPid: taskkill failed to launch for pid ${pid}: ${e.message}`,
      );
    });
    // Also observe a launch that succeeds but exits non-zero (e.g. access
    // denied after launch) — otherwise a reap / post-promote taskkill could
    // still fail silently. These callers run at runtime (not the process
    // 'exit' handler), so the async debug write flushes. Logging only; the
    // shell-only/tree-kill behavior is unchanged.
    // 起動には成功したが 0 以外で終了した場合（例: 起動後のアクセス拒否）も観測する — そうしないと
    // 回収や昇格後の taskkill が依然として黙って失敗しうる。これらの呼び出し元は実行時に動く（process の
    // 'exit' ハンドラではない）ので、非同期のデバッグ書き込みもフラッシュされる。ログのみで、
    // シェル単体／ツリー kill の挙動は変わらない。
    killer.on('exit', (code, signal) => {
      if (code !== 0 || signal) {
        debugLogger.warn(
          `windowsKillPid: taskkill exited non-zero for pid ${pid}: ${signal ? `signal ${signal}` : `exit ${code}`}`,
        );
      }
    });
  } catch (e) {
    debugLogger.warn(
      `windowsKillPid: taskkill spawn threw for pid ${pid}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
};

const windowsStrategy: ProcessCleanupStrategy = {
  killPty: (pid, pty) => {
    // Sync because this runs from the process 'exit' cleanup() handler, where
    // an async spawn would not get a chance to run before the process dies.
    // Mirrors the sibling killChildProcesses taskkill below.
    // process の 'exit' 時の cleanup() ハンドラから呼ばれるため同期実行にする。非同期の spawn では
    // プロセスが終了する前に実行される機会が無い。下の killChildProcesses の taskkill と同じ方針。
    try {
      // No diagnostic logging here: killPty runs only from the process 'exit'
      // handler, where debugLogger's async fs.appendFile would never flush
      // before the process dies (and a sync stderr write would be exit-time
      // noise). The unconditional ptyProcess.kill() below is the mitigation;
      // the runtime reap paths (windowsKillPid), which DO flush, keep logging.
      //
      // 日本語
      // ここでは診断ログを出さない: killPty は process の 'exit' ハンドラからしか呼ばれず、そこでは
      // debugLogger の非同期 fs.appendFile はプロセス終了前にフラッシュされない（同期の stderr 書き込みは
      // 終了時のノイズになる）。下の無条件の ptyProcess.kill() が緩和策であり、フラッシュされる実行時の
      // 回収経路（windowsKillPid）では引き続きログを出す。
      spawnSync(
        WINDOWS_TASKKILL,
        ['/f', '/t', '/pid', pid.toString()],
        WINDOWS_TASKKILL_OPTIONS,
      );
    } catch {
      // ignore
      // 無視する
    }
    // Always also tear down the ConPTY host (the pre-#5873 behavior): taskkill
    // owns the pwsh tree, this owns the pseudo-console host. Doing both
    // unconditionally avoids depending on taskkill's launch/exit status — it
    // may fail to launch, or exit non-zero on access-denied or an already-gone
    // pid — and matches performCancelKill. Harmless once the process is dead.
    //
    // 日本語
    // 常に ConPTY ホストも破棄する（#5873 以前の挙動）: taskkill は pwsh のプロセスツリーを、こちらは
    // 疑似コンソールのホストを担当する。両方を無条件に行うことで taskkill の起動／終了状態に依存しない
    // （起動に失敗することも、アクセス拒否や既に存在しない pid で 0 以外で終了することもある）。
    // performCancelKill とも一致する。プロセスが既に死んでいても無害。
    try {
      pty.ptyProcess.kill();
    } catch {
      // already gone
      // 既に終了している
    }
    noteConPtyHostReleased(pty.ptyProcess);
  },
  killChildProcesses: (pids) => {
    if (pids.size > 0) {
      try {
        const args = ['/f', '/t'];
        for (const pid of pids) {
          args.push('/pid', pid.toString());
        }
        // No logging — like killPty, this runs only from the 'exit' handler
        // where an async debug write can't flush before the process dies.
        // ログは出さない — killPty と同様、これは 'exit' ハンドラからのみ呼ばれ、そこでは非同期の
        // デバッグ書き込みはプロセス終了前にフラッシュできない。
        spawnSync(WINDOWS_TASKKILL, args, WINDOWS_TASKKILL_OPTIONS);
      } catch {
        // ignore
        // 無視する
      }
    }
  },
};

// 【補足】POSIX では `process.kill(-pid, ...)` のように負の PID を指定すると、そのプロセスグループ全体
// （シェルと、シェルが起動した子孫）にシグナルが送られる。子プロセスは detached で起動され
// 自身がグループリーダーになっているため、これでツリーごと終了できる。
const posixStrategy: ProcessCleanupStrategy = {
  killPty: (pid, _pty) => {
    process.kill(-pid, 'SIGKILL');
  },
  killChildProcesses: (pids) => {
    for (const pid of pids) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // ignore
        // 無視する
      }
    }
  },
};

const getCleanupStrategy = () =>
  os.platform() === 'win32' ? windowsStrategy : posixStrategy;

/**
 * A centralized service for executing shell commands with robust process
 * management, cross-platform compatibility, and streaming output capabilities.
 *
 * 日本語
 * 堅牢なプロセス管理、クロスプラットフォーム互換性、出力のストリーミング機能を備えた、
 * シェルコマンド実行のための集中サービス。
 */

// 【補足】すべて static メンバーのクラス（インスタンス化しないユーティリティ的なサービス）。
// activePtys は実行中の PTY（PID → ActivePty）、activeChildProcesses は実行中の child_process の PID 集合で、
// プロセス終了時の cleanup() や writeToPty() / resizePty() などの操作対象の検索に使う。
export class ShellExecutionService {
  private static activePtys = new Map<number, ActivePty>();
  private static activeChildProcesses = new Set<number>();

  // 【補足】CLI 終了時に、まだ動いているすべての PTY と子プロセスを強制終了し、端末を破棄する。
  // これが無いと CLI 終了後も子プロセス（ビルドやサーバーなど）が孤児として残る。
  static cleanup() {
    const strategy = getCleanupStrategy();
    // Cleanup PTYs
    // PTY の後始末
    for (const [pid, pty] of this.activePtys) {
      try {
        strategy.killPty(pid, pty);
      } catch {
        // ignore
        // 無視する
      }
      try {
        pty.headlessTerminal.dispose();
      } catch {
        // ignore
        // 無視する
      }
    }

    // Cleanup child processes
    // 子プロセスの後始末
    strategy.killChildProcesses(this.activeChildProcesses);
  }

  // 【補足】static 初期化ブロック（Java の static {} と同じ）。クラス定義の評価時に 1 回だけ実行され、
  // process の 'exit' イベントに cleanup() を登録する。
  static {
    process.on('exit', () => {
      ShellExecutionService.cleanup();
    });
  }

  /**
   * Executes a shell command using `node-pty`, capturing all output and lifecycle events.
   *
   * @param commandToExecute The exact command string to run.
   * @param cwd The working directory to execute the command in.
   * @param onOutputEvent A callback for streaming structured events about the execution, including data chunks and status updates.
   * @param abortSignal An AbortSignal to terminate the process and its children.
   * @returns An object containing the process ID (pid) and a promise that
   *          resolves with the complete execution result.
   *
   * 日本語
   * `node-pty` を使ってシェルコマンドを実行し、すべての出力とライフサイクルイベントを取得する。
   * （【補足】shouldUseNodePty が false、または PTY が使えない場合は child_process にフォールバックする。）
   * - commandToExecute: 実行するコマンド文字列そのもの。
   * - cwd: コマンドを実行する作業ディレクトリ。
   * - onOutputEvent: データチャンクや状態更新など、実行に関する構造化イベントを逐次受け取るコールバック。
   * - abortSignal: プロセスとその子孫を終了させるための中断シグナル（AbortSignal）。reason に
   *   `{ kind: 'background' }` を付けると kill せずにバックグラウンドへ昇格させる。
   * - 戻り値: プロセス ID（pid）と、実行完了時に最終結果で解決される Promise を含むオブジェクト。
   * 【補足】主な呼び出し元: packages/core/src/tools/shell.ts（Shell ツールの実行）。
   */
  static async execute(
    commandToExecute: string,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shouldUseNodePty: boolean,
    shellExecutionConfig: ShellExecutionConfig,
    options: ShellExecuteOptions = {},
  ): Promise<ShellExecutionHandle> {
    return this.executeInternal(
      commandToExecute,
      cwd,
      onOutputEvent,
      abortSignal,
      shouldUseNodePty,
      shellExecutionConfig,
      options,
    );
  }

  // 【補足】シェル文字列ではなく ProcessLaunch（実行ファイル＋引数＋環境変数）を直接起動する版の execute()。
  // 主な呼び出し元: packages/core/src/tools/autofix-pr.ts、packages/core/src/sandbox/* など。
  static async executeLaunch(
    launch: ProcessLaunch,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shouldUseNodePty: boolean,
    shellExecutionConfig: ShellExecutionConfig,
    options: ShellExecuteOptions = {},
  ): Promise<ShellExecutionHandle> {
    // 【補足】呼び出し側が後で launch を書き換えても影響しないよう、引数・環境変数・stdin を複製する
    // （防御的コピー）。続いて起動前の検証を行う:
    //   - 実行ファイルと cwd は絶対パスであること（PATH 検索による別プログラムの実行を防ぐ）。
    //   - 引数・環境変数に NUL 文字が無く、環境変数名が空や '=' を含まないこと。
    //   - stdin は「パイプで渡す」と「継承する」の同時指定不可、PTY 実行では stdin 指定不可。
    //   - PTY 実行では TERM の明示と、（Windows 以外では）PWD と cwd の一致を要求する。
    const snapshot: ProcessLaunch = {
      executable: launch.executable,
      args: [...launch.args],
      cwd: launch.cwd,
      env: { ...launch.env },
      stdin: Buffer.isBuffer(launch.stdin)
        ? Buffer.from(launch.stdin)
        : launch.stdin,
      inheritStdin: launch.inheritStdin,
    };
    if (
      !path.isAbsolute(snapshot.executable) ||
      !path.isAbsolute(snapshot.cwd)
    ) {
      throw new Error('Process executable and cwd must be absolute.');
    }
    if (
      [
        snapshot.executable,
        snapshot.cwd,
        ...snapshot.args,
        ...Object.values(snapshot.env),
      ].some((value) => value.includes('\0')) ||
      Object.keys(snapshot.env).some(
        (key) => !key || key.includes('=') || key.includes('\0'),
      )
    ) {
      throw new Error('Invalid process launch argument or environment.');
    }
    if (snapshot.stdin !== undefined && snapshot.inheritStdin) {
      throw new Error('Process stdin cannot be both piped and inherited.');
    }
    if (
      shouldUseNodePty &&
      (snapshot.stdin !== undefined || snapshot.inheritStdin)
    ) {
      throw new Error('Process stdin requires pipe execution.');
    }
    if (shouldUseNodePty && !snapshot.env['TERM']) {
      throw new Error(
        'PTY launch requires an explicit TERM environment value.',
      );
    }
    if (
      shouldUseNodePty &&
      os.platform() !== 'win32' &&
      snapshot.env['PWD'] !== snapshot.cwd
    ) {
      throw new Error('PTY launch requires PWD to match cwd.');
    }
    return this.executeInternal(
      snapshot,
      snapshot.cwd,
      onOutputEvent,
      abortSignal,
      shouldUseNodePty,
      shellExecutionConfig,
      options,
    );
  }

  // 【補足】execute() / executeLaunch() 共通の内部実装。実行方式の選択を行う:
  //   1. 既に中断済みなら何も起動せずに「中断済み」ハンドルを返す。
  //   2. PTY を使う場合、getPty()（PTY ライブラリの動的読み込み）と中断を Promise.race で競わせ、
  //      読み込み中に中断されたら起動しない。読み込みに成功すればヘッドレス端末（xterm）も読み込んで
  //      executeWithPty() に進む。途中で例外が出たら child_process にフォールバックする。
  //   3. それ以外は childProcessFallback()（パイプでの実行）。
  private static async executeInternal(
    commandToExecute: string | ProcessLaunch,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shouldUseNodePty: boolean,
    shellExecutionConfig: ShellExecutionConfig,
    options: ShellExecuteOptions,
  ): Promise<ShellExecutionHandle> {
    if (abortSignal.aborted) {
      return createPreSpawnAbortedHandle();
    }

    if (shouldUseNodePty) {
      // 【補足】`'resolved' as const` は文字列をリテラル型として固定する指定。これにより
      // ptyOutcome.kind で分岐したとき TypeScript が value / error の有無を正しく絞り込める。
      let removeAbortListener: (() => void) | undefined;
      const ptyResult = Promise.resolve(getPty()).then(
        (value) => ({ kind: 'resolved' as const, value }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      );
      const aborted = new Promise<{ kind: 'aborted' }>((resolve) => {
        const onAbort = () => resolve({ kind: 'aborted' });
        abortSignal.addEventListener('abort', onAbort, { once: true });
        removeAbortListener = () =>
          abortSignal.removeEventListener('abort', onAbort);
        if (abortSignal.aborted) onAbort();
      });
      const ptyOutcome = await Promise.race([ptyResult, aborted]);
      removeAbortListener?.();

      if (ptyOutcome.kind === 'aborted') {
        return createPreSpawnAbortedHandle();
      }
      if (ptyOutcome.kind === 'rejected') {
        throw ptyOutcome.error;
      }
      if (abortSignal.aborted) {
        return createPreSpawnAbortedHandle();
      }

      const ptyInfo = ptyOutcome.value;
      if (ptyInfo) {
        try {
          const { Terminal } = await loadXtermHeadless();
          if (abortSignal.aborted) {
            return createPreSpawnAbortedHandle();
          }
          return this.executeWithPty(
            commandToExecute,
            cwd,
            onOutputEvent,
            abortSignal,
            shellExecutionConfig,
            ptyInfo,
            Terminal,
            options.postPromote,
          );
        } catch (_e) {
          // Fallback to child_process
          // child_process にフォールバックする
        }
      }
    }

    if (abortSignal.aborted) return createPreSpawnAbortedHandle();
    return this.childProcessFallback(
      commandToExecute,
      cwd,
      onOutputEvent,
      abortSignal,
      options.streamStdout ?? false,
      options.streamRawOutput ?? false,
      getMaxBufferedOutputBytes(shellExecutionConfig),
      shellExecutionConfig.pager,
      options.postPromote,
      shellExecutionConfig.streamBufferedOutput,
      options.rawCapture,
    );
  }

  // 【補足】PTY を使わず child_process.spawn（stdout/stderr をパイプで受け取る）で実行する経路。
  // 処理の概要:
  //   1. シェル（または指定の実行ファイル）を起動する。POSIX では detached: true で新しいプロセスグループに
  //      して、中断時にグループごと kill できるようにする。環境変数は秘密情報を除去した process.env に
  //      QWEN_CODE=1・TERM・ページャ設定・シェルコンテキスト変数を足したもの。
  //   2. 出力チャンクを受け取るたびに、先頭 4 KiB でバイナリ判定し、エンコーディングを推定してデコードする。
  //      保持量は maxBufferedOutputBytes まで（超過分は捨てる。rawCapture がある場合は先頭＋末尾のプレビュー）。
  //   3. 'exit' を受けたら即確定せず、パイプの残りを吸い出すために 'close' か一定時間（drain fence）を待つ。
  //   4. 中断シグナルでは kind に応じて、kill（cancel）か、リスナーを外して所有権を手放す（background 昇格）。
  //   5. 最終的に ShellExecutionResult を resolve する（Promise は reject しない設計）。
  private static childProcessFallback(
    commandToExecute: string | ProcessLaunch,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    streamStdout: boolean,
    streamRawOutput: boolean,
    maxBufferedOutputBytes: number,
    pager: string | undefined,
    postPromote?: ShellPostPromoteHandlers,
    streamBufferedOutput = false,
    rawCapture?: ShellRawCaptureSink,
  ): ShellExecutionHandle {
    try {
      const isWindows = os.platform() === 'win32';
      const launch =
        typeof commandToExecute === 'string' ? undefined : commandToExecute;
      const {
        executable,
        args: shellArgs,
        shell,
      } = launchCommand(commandToExecute);

      // Note: CodeQL flags this as js/shell-command-injection-from-environment.
      // This is intentional - CLI tool executes user-provided shell commands.
      //
      // windowsVerbatimArguments must only be true for cmd.exe: it skips
      // Node's MSVC CRT escaping, which cmd.exe doesn't understand. For
      // PowerShell (.NET), we need the default escaping so that args
      // round-trip correctly through CommandLineToArgvW.
      //
      // 日本語
      // 注: CodeQL はこれを js/shell-command-injection-from-environment として指摘する。
      // これは意図的なもの — CLI ツールはユーザーが与えたシェルコマンドを実行する。
      //
      // windowsVerbatimArguments は cmd.exe の場合にのみ true にしなければならない: これは Node の
      // MSVC CRT 方式のエスケープを省略するもので、cmd.exe はそのエスケープを理解しない。
      // PowerShell（.NET）では、引数が CommandLineToArgvW を通して正しく往復するよう既定のエスケープが必要。
      const child = cpSpawn(executable, shellArgs, {
        cwd,
        stdio: [
          launch?.inheritStdin
            ? 'inherit'
            : launch?.stdin === undefined
              ? 'ignore'
              : 'pipe',
          'pipe',
          'pipe',
        ],
        windowsVerbatimArguments: isWindows && shell === 'cmd',
        detached: !isWindows,
        windowsHide: isWindows,
        env: launch
          ? { ...launch.env }
          : {
              ...normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
              QWEN_CODE: '1',
              TERM: 'xterm-256color',
              ...getShellPagerEnv(pager, {
                includeGitPager: false,
                platform: os.platform(),
              }),
              ...getShellContextEnvVars(),
            },
      });

      const result = new Promise<ShellExecutionResult>((resolve) => {
        let stdoutDecoder: TextDecoder | null = null;
        let stderrDecoder: TextDecoder | null = null;

        let stdout = '';
        let stderr = '';
        let stdoutPreview = '';
        let stderrPreview = '';
        const outputChunks: Buffer[] = [];
        const sniffChunks: Buffer[] = [];
        let error: Error | null = null;
        // A transport-level stdin failure (EPIPE: the child closed stdin
        // early) is not a spawn failure, so it must not occupy the result's
        // `error` slot when the process's own exit status is known — the
        // sandbox finalizer reads that slot as a veto on receipt
        // confirmation and as the evidence-retention trigger (PR #12067
        // review). Promoted into `error` at settle only when the process
        // left no exit information at all.
        //
        // 日本語
        // 伝送レベルの stdin 失敗（EPIPE: 子プロセスが stdin を早期に閉じた）は起動失敗ではないので、
        // プロセス自身の終了状態が分かっている場合に結果の `error` 欄を占有してはならない —
        // サンドボックスの終了処理はその欄を「受領確認の拒否」および「証跡保持のトリガー」として読む
        // （PR #12067 のレビュー）。プロセスが終了情報を何も残さなかった場合にのみ、確定時に `error` へ昇格させる。
        let stdinError: Error | null = null;
        let exited = false;
        // Single-fire guard for handleExit: with the post-exit drain
        // fence, 'exit', 'close', the drain timer and 'error' can all race
        // to settle the same execution.
        // handleExit を 1 回だけ実行するためのガード: 終了後の吸い出し待ちがあるため、'exit'・'close'・
        // 吸い出しタイマー・'error' のすべてが同じ実行を確定させようと競合しうる。
        let settled = false;
        // Drain fence state: the recorded 'exit' info and the
        // bound timer. Settlement happens on 'close' or timer expiry,
        // whichever comes first: POST_EXIT_STREAM_DRAIN_MS for streamStdout/
        // rawCapture, POST_EXIT_BUFFERED_DRAIN_MS for buffered callers.
        //
        // 日本語
        // 吸い出し待ち（drain fence）の状態: 記録した 'exit' 情報と上限タイマー。確定は 'close' か
        // タイマー満了のどちらか早い方で行う: streamStdout / rawCapture では POST_EXIT_STREAM_DRAIN_MS、
        // バッファ型の呼び出し側では POST_EXIT_BUFFERED_DRAIN_MS。
        // 【補足】pendingCaptureWrites は rawCapture への書き込み待ち数。書き込み中はタイマーを一時停止
        // （pauseDrain）し、残り時間を保持して再開（resumeDrain）する。出力の保存が遅いだけで
        // 吸い出し時間を使い切らないようにするため。
        let recordedExit: {
          code: number | null;
          signal: NodeJS.Signals | null;
        } | null = null;
        let drainTimer: NodeJS.Timeout | null = null;
        let remainingDrainMs =
          streamStdout || rawCapture
            ? POST_EXIT_STREAM_DRAIN_MS
            : POST_EXIT_BUFFERED_DRAIN_MS;
        let drainStartedAt = 0;
        let stdoutHeld = false;
        let pendingCaptureWrites = 0;
        let stdoutEnded = false;
        let stderrEnded = false;
        let stdoutWrite: Promise<void> = Promise.resolve();
        let stderrWrite: Promise<void> = Promise.resolve();

        const pauseDrain = () => {
          if (!drainTimer) return;
          clearTimeout(drainTimer);
          drainTimer = null;
          remainingDrainMs -= performance.now() - drainStartedAt;
        };
        const resumeDrain = () => {
          if (!recordedExit || drainTimer || settled || pendingCaptureWrites) {
            return;
          }
          if (remainingDrainMs <= 0) {
            stdoutHeld = !stdoutEnded;
            void handleExit(recordedExit.code, recordedExit.signal);
            return;
          }
          drainStartedAt = performance.now();
          drainTimer = setTimeout(() => {
            drainTimer = null;
            stdoutHeld = !stdoutEnded;
            const recorded = recordedExit;
            if (recorded) void handleExit(recorded.code, recorded.signal);
          }, remainingDrainMs);
          drainTimer.unref?.();
        };

        // 【補足】出力の保持に関する状態:
        //   - isStreamingRawContent: テキストとして逐次配信中か（バイナリと判定されると false）。
        //   - sniffChunks / MAX_SNIFF_SIZE: バイナリ判定に使う先頭 4 KiB。
        //   - capturedOutputBytes / totalOutputBytes: 保持済みバイト数と受信総バイト数。
        //   - previewHeadBytes / previewTail: rawCapture 時は全文がファイルに保存されるので、メモリには
        //     先頭半分＋末尾半分（リングバッファ）だけをプレビューとして保持する。
        //   - stderrTail: rawCapture 時、stderr の末尾（最大 8 KiB）を別に保持し、エラー内容を確実に残す。
        //   - createTail(): 固定容量のリングバッファ。add で追記（古いものから上書き）、read で時系列順に取り出す。
        let isStreamingRawContent = true;
        const MAX_SNIFF_SIZE = 4096;
        let sniffedBytes = 0;
        let capturedOutputBytes = 0;
        let totalOutputBytes = 0;
        let outputCaptureLimitExceeded = false;
        let outputCaptureLimitWarningEmitted = false;
        const previewHeadBytes = rawCapture
          ? Math.floor(maxBufferedOutputBytes / 2)
          : maxBufferedOutputBytes;
        const stderrTailBytes = rawCapture
          ? Math.min(8192, Math.floor(maxBufferedOutputBytes / 8))
          : 0;
        const createTail = (capacity: number) => {
          const bytes = Buffer.alloc(capacity);
          let length = 0;
          let position = 0;
          return {
            add(data: Buffer) {
              if (bytes.length === 0) return;
              if (data.length >= bytes.length) {
                data.copy(bytes, 0, data.length - bytes.length);
                length = bytes.length;
                position = 0;
                return;
              }
              const first = Math.min(data.length, bytes.length - position);
              data.copy(bytes, position, 0, first);
              data.copy(bytes, 0, first);
              position = (position + data.length) % bytes.length;
              length = Math.min(bytes.length, length + data.length);
            },
            read(): Buffer {
              if (length === 0) return Buffer.alloc(0);
              if (length < bytes.length) return bytes.subarray(0, length);
              return Buffer.concat([
                bytes.subarray(position),
                bytes.subarray(0, position),
              ]);
            },
          };
        };
        let previewTail = rawCapture
          ? createTail(maxBufferedOutputBytes - previewHeadBytes)
          : null;
        let stderrTail: ReturnType<typeof createTail> | null = null;
        const retainedTail = () => previewTail?.read() ?? Buffer.alloc(0);
        const completePreviewBytes = () =>
          maxBufferedOutputBytes - (stderrTail ? stderrTailBytes : 0);

        const markOutputCaptureLimitExceeded = () => {
          if (rawCapture && totalOutputBytes <= completePreviewBytes()) return;
          outputCaptureLimitExceeded = true;
          if (outputCaptureLimitWarningEmitted) {
            return;
          }
          outputCaptureLimitWarningEmitted = true;
          debugLogger.warn(
            `Shell output ${rawCapture ? 'preview' : 'capture'} exceeded ` +
              `${rawCapture ? completePreviewBytes() : maxBufferedOutputBytes} bytes. Total bytes: ` +
              `${totalOutputBytes}. ${rawCapture ? 'Truncating the preview.' : 'Discarding excess.'}`,
          );
        };

        // 【補足】受信チャンクのうち保持上限（previewHeadBytes）内に収まる部分だけを outputChunks に保存し、
        // 保存した部分を返す（何も保存できなければ null）。超過したら上限超過フラグを立てる。
        const captureOutputData = (data: Buffer): Buffer | null => {
          if (capturedOutputBytes >= previewHeadBytes) {
            markOutputCaptureLimitExceeded();
            return null;
          }

          const remainingBytes = previewHeadBytes - capturedOutputBytes;
          const captured =
            data.length > remainingBytes
              ? data.subarray(0, remainingBytes)
              : data;

          if (captured.length > 0) {
            outputChunks.push(captured);
            capturedOutputBytes += captured.length;
          }

          if (captured.length < data.length) {
            markOutputCaptureLimitExceeded();
          }

          return captured.length > 0 ? captured : null;
        };

        // 【補足】stdout/stderr のチャンク 1 つを処理する中心関数。順に:
        //   1. 総バイト数を加算し、rawCapture 時は初回の stderr でプレビュー用リングバッファを分割する。
        //   2. 上限内の部分を保持する。streamRawOutput なら生バイトをそのまま 'raw_data' で送って終わり。
        //   3. 初回にエンコーディングを推定してデコーダを作る（失敗したら UTF-8）。
        //   4. 先頭 4 KiB でバイナリ判定し、バイナリなら以後のテキスト処理を止める。
        //   5. streamStdout ならデコードしたチャンクをすぐ送出。そうでなければ文字列に蓄積し、
        //      streamBufferedOutput 指定時は直近 65536 文字（stdout/stderr 結合・ANSI 除去後）のスナップショットを送出する。
        const handleOutput = (data: Buffer, stream: 'stdout' | 'stderr') => {
          totalOutputBytes += data.length;
          if (stream === 'stderr' && stderrTailBytes > 0 && !stderrTail) {
            const previous = retainedTail();
            previewTail = createTail(
              maxBufferedOutputBytes - previewHeadBytes - stderrTailBytes,
            );
            previewTail.add(previous);
            stderrTail = createTail(stderrTailBytes);
          }
          previewTail?.add(data);
          if (stream === 'stderr') stderrTail?.add(data);
          const capturedData = captureOutputData(data);
          if (streamRawOutput) {
            onOutputEvent({
              type: 'raw_data',
              chunk: Buffer.from(data),
              stream,
            });
            return;
          }

          if (!stdoutDecoder || !stderrDecoder) {
            const encoding = getCachedEncodingForBuffer(data);
            try {
              stdoutDecoder = new TextDecoder(encoding);
              stderrDecoder = new TextDecoder(encoding);
            } catch {
              stdoutDecoder = new TextDecoder('utf-8');
              stderrDecoder = new TextDecoder('utf-8');
            }
          }

          // Binary sniff applies in both modes — even streaming consumers
          // (e.g. background shell output file) shouldn't pile up text-decoded
          // garbage when the command actually emits binary (`cat /bin/ls`,
          // image dumps, etc.). Track sniffed bytes by running sum so the
          // accumulator is truly byte-bounded — the previous version recomputed
          // sniffedBytes from `slice(0, 20)` on every call, which never grew
          // past the first 20 chunks' total and let the chunk array leak on
          // line-sized streams.
          //
          // 日本語
          // バイナリ判定は両モードで行う — ストリーミングの受け手（例: バックグラウンドシェルの出力ファイル）
          // であっても、コマンドが実際にはバイナリを出している場合（`cat /bin/ls`、画像のダンプ等）に、
          // テキストとしてデコードしたゴミを溜め込むべきではない。判定済みバイト数は累積和で追跡し、
          // 蓄積量を本当にバイト数で制限する — 以前の版は毎回 `slice(0, 20)` から sniffedBytes を再計算して
          // いたため、最初の 20 チャンクの合計以上に増えず、行単位の小さなチャンクが続くストリームでは
          // チャンク配列が際限なく増え（リークし）ていた。
          if (isStreamingRawContent && sniffedBytes < MAX_SNIFF_SIZE) {
            const sniffSlice = data.subarray(
              0,
              Math.min(data.length, MAX_SNIFF_SIZE - sniffedBytes),
            );
            if (sniffSlice.length > 0) {
              sniffChunks.push(sniffSlice);
              sniffedBytes += sniffSlice.length;
            }
            const sniffBuffer = Buffer.concat(sniffChunks);
            if (isBinary(sniffBuffer)) {
              isStreamingRawContent = false;
              if (streamStdout) {
                // Tell the streaming consumer to stop writing text chunks;
                // drop the sniff accumulator now so it can be GC'd.
                // ストリーミングの受け手にテキストチャンクの書き込みをやめるよう伝え、
                // 判定用の蓄積をここで捨てて GC（ガベージコレクション）で回収できるようにする。
                onOutputEvent({ type: 'binary_detected' });
                sniffChunks.length = 0;
              }
            } else if (streamStdout && sniffedBytes >= MAX_SNIFF_SIZE) {
              // Sniff passed in streaming mode — text confirmed, drop the
              // accumulator. Subsequent chunks fall through to the streaming
              // emit path below without ever touching outputChunks.
              // ストリーミングモードで判定を通過 — テキストと確定したので蓄積を捨てる。以後のチャンクは
              // outputChunks に触れずに下のストリーミング送出経路へ進む。
              sniffChunks.length = 0;
            }
          }

          if (!isStreamingRawContent) {
            // Binary mode: drop further data. Foreground emits the
            // binary_detected event from handleExit (existing behavior);
            // background already emitted it above.
            // バイナリモード: 以後のデータは捨てる。フォアグラウンドでは handleExit から
            // binary_detected イベントを送出し（従来の挙動）、ストリーミング側は上で送出済み。
            return;
          }

          const decoder = stream === 'stdout' ? stdoutDecoder : stderrDecoder;
          if (streamStdout) {
            // Streaming text mode: push through immediately, no string
            // accumulation. (Up to ~4KB may already have been emitted
            // before binary detection trips — bounded, acceptable.)
            // ストリーミングのテキストモード: 文字列を蓄積せず即座に送出する。（バイナリ判定が働く前に
            // 最大 約 4KB が既に送出されている可能性があるが、上限があるので許容する。）
            // 【補足】decode の { stream: true } は、チャンク境界で分断されたマルチバイト文字を
            // 次の呼び出しまで保留させる指定。
            const decodedChunk = decoder.decode(data, { stream: true });
            onOutputEvent({ type: 'data', chunk: decodedChunk, stream });
            return;
          }

          if (!capturedData) {
            return;
          }

          const decodedChunk = decoder.decode(capturedData, { stream: true });

          // Buffered text mode: accumulate for the final cleaned-blob emit.
          // バッファ型テキストモード: 最後に整形済みの全文を 1 回で送出するために蓄積する。
          if (stream === 'stdout') {
            stdout += decodedChunk;
          } else {
            stderr += decodedChunk;
          }
          if (streamBufferedOutput) {
            if (stream === 'stdout') {
              stdoutPreview = (
                stdoutPreview + decodedChunk.slice(-65536)
              ).slice(-65536);
            } else {
              stderrPreview = (
                stderrPreview + decodedChunk.slice(-65536)
              ).slice(-65536);
            }
            const separator = stdoutPreview.endsWith('\n') ? '' : '\n';
            const snapshot =
              stdoutPreview +
              (stderrPreview
                ? (stdoutPreview ? separator : '') + stderrPreview
                : '');
            onOutputEvent({
              type: 'data',
              chunk: stripAnsi(snapshot).slice(-65536),
            });
          }
        };

        // 【補足】child_process 経路の確定処理（1 回だけ実行）。
        //   1. 吸い出しタイマーを止め、rawCapture があれば保留中の書き込み完了を待って finish を通知する。
        //   2. cleanup() でデコーダの残りを吐き出し、生出力バッファを確定する。
        //   3. stdout と stderr を結合し、ANSI エスケープを除去して表示用出力を作る。rawCapture で
        //      プレビューに収まらない場合は「先頭 … 中略 … 末尾 ＋ 直近の stderr」の形にする。
        //   4. バッファ型ならここで最終出力を 'data' で 1 回送出し（バイナリなら binary_detected）、
        //      ShellExecutionResult で resolve する。シグナル名は os.constants.signals で番号に変換する。
        const handleExit = async (
          code: number | null,
          signal: NodeJS.Signals | null,
        ) => {
          if (settled) return;
          settled = true;
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = null;
          }
          if (rawCapture) {
            await Promise.all([stdoutWrite, stderrWrite]);
            const finished = await Promise.allSettled([
              rawCapture.finish('stdout', stdoutEnded),
              rawCapture.finish('stderr', stderrEnded),
            ]);
            for (const result of finished) {
              if (result.status === 'rejected') {
                debugLogger.warn(
                  'Shell raw capture finish failed',
                  result.reason,
                );
              }
            }
          }
          const { finalBuffer } = cleanup();
          // Ensure we don't add an extra newline if stdout already ends with one.
          // stdout が既に改行で終わっている場合に余分な改行を足さないようにする。
          const separator = stdout.endsWith('\n') ? '' : '\n';
          const combinedOutput =
            stdout + (stderr ? (stdout ? separator : '') + stderr : '');

          const finalStrippedOutput = stripAnsi(combinedOutput).trim();
          const stderrPreview = stderrTail?.read() ?? Buffer.alloc(0);
          const tailPreview = retainedTail();
          const tailText = rawCapture
            ? stripAnsi(decodePreviewTail(tailPreview)).trim()
            : '';
          const stderrText = stderrPreview.length
            ? stripAnsi(decodePreviewTail(stderrPreview)).trim()
            : '';
          const boundedOutput =
            rawCapture &&
            isStreamingRawContent &&
            totalOutputBytes > previewHeadBytes
              ? totalOutputBytes <= completePreviewBytes()
                ? stripAnsi(
                    decodeBufferedOutput(
                      Buffer.concat([
                        finalBuffer,
                        tailPreview.subarray(
                          -(totalOutputBytes - capturedOutputBytes),
                        ),
                      ]),
                    ),
                  ).trim()
                : `${finalStrippedOutput}\n\n[Middle output omitted from this preview; complete bytes are retained in the managed capture.]\n${tailText}${stderrText ? `\n\n[Recent stderr]\n${stderrText}` : ''}`
              : appendOutputCaptureLimitNotice(
                  finalStrippedOutput,
                  outputCaptureLimitExceeded,
                  totalOutputBytes,
                  maxBufferedOutputBytes,
                );

          if (isStreamingRawContent) {
            // In streaming mode chunks were already emitted as they arrived;
            // re-emitting the final blob would duplicate everything.
            // ストリーミングモードではチャンクは到着時に送出済みなので、最終的な全文を再送出すると
            // すべてが重複してしまう。
            if (!streamStdout && boundedOutput) {
              onOutputEvent({ type: 'data', chunk: boundedOutput });
            }
          } else {
            onOutputEvent({ type: 'binary_detected' });
          }

          resolve({
            rawOutput: finalBuffer,
            output: boundedOutput,
            outputCaptureLimitExceeded,
            exitCode: code,
            signal: signal ? os.constants.signals[signal] : null,
            error:
              error ?? (code === null && signal === null ? stdinError : null),
            aborted: abortSignal.aborted,
            pid: undefined,
            executionMethod: 'child_process',
            ...(stdoutHeld ? { stdoutHeldAfterExit: true } : {}),
          });
        };

        // Named handler refs so the background-promote branch below can
        // detach them all and hand ownership of the child cleanly to the
        // caller. Anonymous arrows here would leak: the still-running child
        // would keep firing into our handlers (using a finalized decoder →
        // TypeError, or duplicating events the caller now also receives).
        //
        // 日本語
        // ハンドラを名前付きの参照にしておくのは、下のバックグラウンド昇格の分岐でそれらをすべて外し、
        // 子プロセスの所有権をきれいに呼び出し側へ渡せるようにするため。ここで無名のアロー関数を使うと
        // リークする: 動き続ける子プロセスがこちらのハンドラを呼び続け（確定済みのデコーダを使って TypeError に
        // なるか、呼び出し側も受け取っているイベントを重複させる）。
        // 【補足】captureData は rawCapture がある場合、パイプを pause してから書き込みを await し、
        // 完了後に handleOutput と resume を行う（背圧: 保存が追いつかない間は子プロセスの出力を止める）。
        const captureData = (data: Buffer, stream: 'stdout' | 'stderr') => {
          if (!rawCapture) {
            handleOutput(data, stream);
            return;
          }
          const pipe = stream === 'stdout' ? child.stdout : child.stderr;
          pipe?.pause();
          pendingCaptureWrites++;
          pauseDrain();
          const written = Promise.resolve()
            .then(() => rawCapture.write(stream, data))
            .catch((cause: unknown) => {
              debugLogger.warn('Shell raw capture write failed', cause);
            })
            .then(() => {
              handleOutput(data, stream);
              pendingCaptureWrites--;
              if (!settled) pipe?.resume();
              resumeDrain();
            });
          if (stream === 'stdout') stdoutWrite = written;
          else stderrWrite = written;
        };
        const stdoutHandler = (data: Buffer) => captureData(data, 'stdout');
        const stderrHandler = (data: Buffer) => captureData(data, 'stderr');
        const stdoutEndHandler = () => {
          stdoutEnded = true;
        };
        const stderrEndHandler = () => {
          stderrEnded = true;
        };
        const errorHandler = (err: Error) => {
          error = err;
          void handleExit(1, null);
        };
        const exitHandler = (
          code: number | null,
          signal: NodeJS.Signals | null,
        ) => {
          if (child.pid) {
            this.activeChildProcesses.delete(child.pid);
          }
          // 'exit' can precede the final data events even for buffered output.
          // Wait for 'close', with a bound for descendants holding the pipes.
          // バッファ型の出力であっても 'exit' は最後の data イベントより先に来ることがある。
          // 'close' を待つが、子孫プロセスがパイプを握っている場合に備えて上限を設ける。
          if (recordedExit) return;
          recordedExit = { code, signal };
          exited = true;
          resumeDrain();
        };

        // 'close' carries the same (code, signal) as 'exit'; the recorded
        // exit info wins because it is the authoritative child termination
        // (a spawn-error 'close' can carry null/null).
        // 'close' は 'exit' と同じ (code, signal) を運ぶが、記録済みの exit 情報を優先する。それが子プロセス
        // 終了の正式な情報だからである（起動エラー時の 'close' は null/null を運ぶことがある）。
        const closeHandler = (
          code: number | null,
          signal: NodeJS.Signals | null,
        ) => {
          const recorded = recordedExit ?? { code, signal };
          void handleExit(recorded.code, recorded.signal);
        };

        child.stdout?.on('data', stdoutHandler);
        child.stderr?.on('data', stderrHandler);
        // The drain reports a stdout still held, not a held stderr.
        // 吸い出し待ちが報告するのは握られたままの stdout であって、stderr ではない。
        child.stdout?.on('end', stdoutEndHandler);
        child.stderr?.on('end', stderrEndHandler);
        child.on('error', errorHandler);

        const detachServiceListeners = () => {
          child.stdout?.off('data', stdoutHandler);
          child.stderr?.off('data', stderrHandler);
          child.stdout?.off('end', stdoutEndHandler);
          child.stderr?.off('end', stderrEndHandler);
          child.off('error', errorHandler);
          child.off('exit', exitHandler);
          child.off('close', closeHandler);
        };

        // 【補足】バックグラウンド昇格（abort の reason.kind === 'background'）の処理。子プロセスは kill せず、
        // こちらのリスナーを外し、管理集合から除き、その時点までの出力をスナップショットとして
        // `promoted: true` で resolve する。以後の出力・終了は postPromote ハンドラ（あれば）に流す。
        const performBackgroundPromote = (): void => {
          if (!child.pid || exited) return;
          // Race guard: the child may have already exited but the 'exit'
          // event hasn't reached our handler yet (Node delivers
          // child_process events on the next microtask). Promoting in
          // that window would detach our exit listener, leak the
          // already-terminal exit code, and report `promoted: true` to
          // the caller for a process that's already dead — they'd hold
          // an inert pid expecting to take over. Check exitCode /
          // signalCode before detaching: if either is non-null the
          // child is gone, so leave the listeners alone and let the
          // pending exit handler fire normally with the real exit info.
          //
          // 日本語
          // 競合ガード: 子プロセスは既に終了しているが、'exit' イベントがまだこちらのハンドラに届いていない
          // 可能性がある（Node は child_process のイベントを次のマイクロタスクで配送する）。その隙間で昇格すると
          // exit リスナーを外してしまい、既に確定した終了コードを取りこぼし、既に死んでいるプロセスについて
          // 呼び出し側に `promoted: true` を報告してしまう — 呼び出し側は引き継ぐつもりで動かない pid を
          // 抱えることになる。外す前に exitCode / signalCode を確認し、どちらかが null でなければ子プロセスは
          // もう居ないので、リスナーはそのままにして、保留中の exit ハンドラに実際の終了情報で通常どおり処理させる。
          if (child.exitCode !== null || child.signalCode !== null) {
            debugLogger.debug(
              `Background-promote requested for pid ${child.pid} but child ` +
                `is already terminal (exitCode=${child.exitCode}, ` +
                `signalCode=${child.signalCode}); falling through to the ` +
                `normal exit-handled resolution.`,
            );
            return;
          }
          // Detach our listeners (so post-promote output doesn't leak
          // into the foreground onOutputEvent or the now-finalized text
          // decoder), drop the child from our active set (so cleanup()
          // won't kill it later), flush our text buffers into a snapshot,
          // and resolve immediately with `promoted: true` so the awaiting
          // caller unblocks. The caller has attached its own listeners
          // by this point and now owns the child.
          //
          // INVARIANT: this snapshot path reads from `stdout` / `stderr`
          // string accumulators (populated by handleOutput's buffered-text
          // branch). Under `streamStdout: true`, output is forwarded
          // through `onOutputEvent` and NOT accumulated into stdout/stderr,
          // so the promoted snapshot would be silently empty. PR-1's only
          // caller (foreground shell.ts) uses streamStdout: false, so
          // there's no live combination today; if a future caller pairs
          // `streamStdout: true` with `{ kind: 'background' }`, log so the
          // empty-snapshot is observable rather than mysterious. The
          // caller still has rawOutput as a fallback.
          //
          // 日本語
          // こちらのリスナーを外し（昇格後の出力がフォアグラウンドの onOutputEvent や確定済みのテキスト
          // デコーダに漏れないように）、子プロセスを管理集合から除き（後で cleanup() が kill しないように）、
          // テキストバッファをスナップショットとして吐き出し、`promoted: true` で即座に resolve して、
          // 待っている呼び出し側のブロックを解く。この時点で呼び出し側は自前のリスナーを付け終えており、
          // 子プロセスを所有している。
          //
          // 不変条件: このスナップショット経路は `stdout` / `stderr` の文字列蓄積（handleOutput の
          // バッファ型テキスト分岐で埋まる）から読む。`streamStdout: true` では出力は `onOutputEvent` で
          // 転送されて stdout/stderr には蓄積されないため、昇格時のスナップショットは黙って空になる。
          // PR-1 の唯一の呼び出し元（フォアグラウンドの shell.ts）は streamStdout: false を使うので現状この
          // 組み合わせは存在しない。将来の呼び出し側が `streamStdout: true` と `{ kind: 'background' }` を
          // 組み合わせた場合に、空のスナップショットが謎にならず観測できるようログを出す。呼び出し側には
          // フォールバックとして rawOutput が残っている。
          if (streamStdout) {
            debugLogger.warn(
              'Background-promote on a streamStdout=true child_process: ' +
                'snapshot accumulators were never populated (output went ' +
                'through onOutputEvent), so result.output will be empty. ' +
                'Caller should fall back to rawOutput, or assemble its ' +
                'own snapshot from the data events it received.',
            );
          }
          this.activeChildProcesses.delete(child.pid);
          detachServiceListeners();
          const {
            stdout: snapStdout,
            stderr: snapStderr,
            finalBuffer,
          } = cleanup();
          const separator = snapStdout.endsWith('\n') ? '' : '\n';
          const combined =
            snapStdout +
            (snapStderr ? (snapStdout ? separator : '') + snapStderr : '');
          const boundedOutput = appendOutputCaptureLimitNotice(
            stripAnsi(combined).trim(),
            outputCaptureLimitExceeded,
            totalOutputBytes,
            maxBufferedOutputBytes,
          );
          // PR-2.5: re-attach post-promote listeners that forward to the
          // caller's handlers. Attach AFTER `detachServiceListeners()`
          // so we don't double-up on stdout/stderr 'data' events with
          // the foreground listeners that just got removed; attach
          // BEFORE `resolve()` so a sub-millisecond data burst right
          // after promote still lands on the caller. The new listeners
          // are direct stdout/stderr listeners (not service-managed) —
          // ownership is the caller's from this point. We also attach
          // a fresh exit listener (the foreground exitHandler is also
          // detached by detachServiceListeners) so the caller can
          // settle the registry entry on natural child exit. When
          // postPromote is undefined we fall back to the PR-2 detach-
          // everything contract: no listeners re-attach.
          //
          // 日本語
          // PR-2.5: 呼び出し側のハンドラへ転送する昇格後のリスナーを付け直す。`detachServiceListeners()` の *後* に
          // 付けることで、外したばかりのフォアグラウンドのリスナーと stdout/stderr の 'data' イベントを二重に
          // 受けないようにし、`resolve()` の *前* に付けることで、昇格直後の 1 ミリ秒未満のデータの噴出も
          // 呼び出し側に届くようにする。新しいリスナーは stdout/stderr に直接付けるもので（サービス管理下ではない）、
          // この時点から所有権は呼び出し側にある。さらに新しい exit リスナーも付ける（フォアグラウンドの exitHandler も
          // detachServiceListeners で外されているため）。これにより子プロセスの自然終了時に呼び出し側がレジストリの
          // エントリを確定できる。postPromote が undefined の場合は PR-2 の「すべて外す」契約に戻り、何も付け直さない。
          // PR-2.5 wave-4: preserve the detected encoding
          // from the foreground decoders so a non-UTF-8 child (e.g.
          // GBK on a Chinese Windows shell) doesn't snapshot correctly
          // and then mojibake the post-promote tail. The foreground
          // `stdoutDecoder` / `stderrDecoder` are initialized in
          // `handleOutput` from `getCachedEncodingForBuffer(data)` on
          // the first chunk; if they're still null at promote time
          // (no bytes yet), fall back to `'utf-8'`. Capture the
          // detected encoding rather than the decoder instance — the
          // foreground decoder has already seen pre-promote bytes
          // (its multibyte state machine is at an arbitrary midpoint)
          // and may have accumulated continuation-byte state that the
          // post-promote stream shouldn't inherit; new instances with
          // the same `encoding` start fresh.
          //
          // 日本語
          // PR-2.5 wave-4: フォアグラウンドのデコーダで検出したエンコーディングを引き継ぐ。そうしないと
          // UTF-8 以外の子プロセス（例: 中国語版 Windows のシェルの GBK）で、スナップショットは正しく取れても
          // 昇格後の続きが文字化けする。フォアグラウンドの `stdoutDecoder` / `stderrDecoder` は最初のチャンクで
          // `handleOutput` が `getCachedEncodingForBuffer(data)` から初期化する。昇格時点でまだ null（まだ 1 バイトも
          // 来ていない）なら `'utf-8'` にフォールバックする。デコーダのインスタンスではなく検出したエンコーディング名を
          // 引き継ぐ — フォアグラウンドのデコーダは昇格前のバイトを見ており（マルチバイトの状態機械が任意の途中状態に
          // ある）、昇格後のストリームが引き継ぐべきでない継続バイトの状態を溜めている可能性があるため。同じ
          // `encoding` の新しいインスタンスはまっさらな状態から始まる。
          const detectedEncoding = stdoutDecoder?.encoding ?? 'utf-8';
          // SEPARATE decoders for stdout and stderr. A single shared
          // decoder corrupts interleaved multibyte UTF-8 (the streaming
          // state machine assumes one byte source); independent
          // decoders preserve each stream's continuation-byte context.
          // Both decoders are flushed (with `stream: false`) once the
          // child has fully closed so any trailing multibyte bytes
          // surface instead of being silently dropped.
          //
          // PR-2.5 wave-4: allocate decoders whenever
          // `onData` is set (not gated on close-handler installation),
          // because the close handler now ALWAYS installs when any
          // postPromote handler is present (T6 + T7) and needs to
          // flush these decoders if onData is set, regardless of
          // whether onSettle is set.
          //
          // 日本語
          // stdout と stderr で *別々の* デコーダを使う。1 つのデコーダを共有すると、交互に届くマルチバイトの UTF-8 が
          // 壊れる（ストリーミングの状態機械はバイトの供給元が 1 つであることを前提にしている）。独立したデコーダなら
          // 各ストリームの継続バイトの文脈が保たれる。子プロセスが完全に close した時点で両方のデコーダを
          // （`stream: false` で）フラッシュし、末尾のマルチバイトのバイトが黙って捨てられず表に出るようにする。
          //
          // PR-2.5 wave-4: `onData` が設定されていれば（close ハンドラを付けるかどうかに関係なく）デコーダを確保する。
          // close ハンドラは今や postPromote のハンドラが 1 つでもあれば *常に* 付けられ（T6 + T7）、onSettle の有無に
          // かかわらず onData があればこれらのデコーダをフラッシュする必要があるため。
          const safeDecoder = (encoding: string): TextDecoder => {
            try {
              return new TextDecoder(encoding, { fatal: false });
            } catch {
              // Defensive: if the detected encoding string is somehow
              // not supported by Node's ICU (extremely rare on modern
              // Node), fall back to utf-8 rather than throwing inside
              // the promote handoff path.
              // 防御的措置: 検出したエンコーディング名が Node の ICU で何らかの理由でサポートされていない場合
              // （最近の Node では極めてまれ）、昇格の引き渡し処理の中で例外を投げるのではなく utf-8 にフォールバックする。
              return new TextDecoder('utf-8', { fatal: false });
            }
          };
          const postPromoteStdoutDecoder = postPromote?.onData
            ? safeDecoder(detectedEncoding)
            : null;
          const postPromoteStderrDecoder = postPromote?.onData
            ? safeDecoder(detectedEncoding)
            : null;
          let postPromoteStdoutHandler: ((chunk: Buffer) => void) | null = null;
          let postPromoteStderrHandler: ((chunk: Buffer) => void) | null = null;
          if (postPromote?.onData) {
            const onPostData = postPromote.onData;
            const safeData = (decoder: TextDecoder) => (chunk: Buffer) => {
              try {
                onPostData({
                  type: 'data',
                  chunk: decoder.decode(chunk, { stream: true }),
                });
              } catch (cbErr) {
                debugLogger.warn(
                  `postPromote.onData threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
                );
              }
            };
            try {
              if (postPromoteStdoutDecoder) {
                postPromoteStdoutHandler = safeData(postPromoteStdoutDecoder);
                child.stdout?.on('data', postPromoteStdoutHandler);
              }
              if (postPromoteStderrDecoder) {
                postPromoteStderrHandler = safeData(postPromoteStderrDecoder);
                child.stderr?.on('data', postPromoteStderrHandler);
              }
            } catch (e) {
              debugLogger.warn(
                `re-attaching post-promote data listeners threw: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          } else if (postPromote) {
            // PR-2.5 wave-4: caller asked for `onSettle`
            // (or any other future postPromote handler) without
            // `onData`. The foreground stdout/stderr listeners were
            // detached above; without ANY data listener the Readable
            // streams stay paused (on Windows they may already be
            // flowing — `resume()` is a no-op in that case), the OS
            // pipe buffer fills (~64KB on Linux), and
            // `child.stdout.write` in the child blocks —
            // potentially forever. `'close'` then never fires and
            // `onSettle` is never called. `.resume()` puts the stream
            // back in flowing mode (data arrives + is dropped) so the
            // child can drain its pipes and exit normally.
            //
            // 日本語
            // PR-2.5 wave-4: 呼び出し側が `onData` なしで `onSettle`（または将来の他の postPromote ハンドラ）を要求した場合。
            // フォアグラウンドの stdout/stderr リスナーは上で外されている。data リスナーが *1 つも* 無いと Readable
            // ストリームは一時停止したままになり（Windows では既に流れている場合があり、その場合 `resume()` は何もしない）、
            // OS のパイプバッファ（Linux で約 64KB）が満杯になって、子プロセス内の `child.stdout.write` がブロックする —
            // 場合によっては永久に。すると `'close'` が発火せず `onSettle` も呼ばれない。`.resume()` でストリームを
            // 流れるモードに戻し（データは届いて捨てられる）、子プロセスがパイプを吐き出して正常終了できるようにする。
            try {
              child.stdout?.resume();
              child.stderr?.resume();
            } catch (e) {
              debugLogger.warn(
                `post-promote stdout/stderr resume() threw: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          }
          // PR-2.5 wave-4: single-fire latch shared by
          // 'close' and 'error' (both branches funnel through here).
          // Without it the child_process path could fire onSettle
          // twice — once from `error`, then again from the `close`
          // that immediately follows — violating the exactly-once
          // settle contract and racing the caller's `transitionRegistry`.
          //
          // PR-2.5 wave-4: the helper also performs the
          // decoder flush so any caller with `onData` set gets the
          // trailing multibyte bytes surfaced — independent of
          // whether `onSettle` is also set.
          //
          // 日本語
          // PR-2.5 wave-4: 'close' と 'error' の両方が共有する 1 回限りのラッチ（どちらの分岐もここを通る）。
          // これが無いと child_process 経路では onSettle が 2 回呼ばれうる — `error` から 1 回、その直後の `close` から
          // もう 1 回 — これは「ちょうど 1 回」の settle 契約に反し、呼び出し側の `transitionRegistry` と競合する。
          //
          // PR-2.5 wave-4: このヘルパーはデコーダのフラッシュも行うので、`onData` を設定した呼び出し側には
          // `onSettle` の有無にかかわらず末尾のマルチバイトのバイトが届く。
          let postPromoteSettleFired = false;
          const flushPostPromoteDecoders = (): void => {
            if (!postPromote?.onData) return;
            try {
              if (postPromoteStdoutDecoder) {
                const trailing = postPromoteStdoutDecoder.decode();
                if (trailing) {
                  postPromote.onData({
                    type: 'data',
                    chunk: trailing,
                  });
                }
              }
              if (postPromoteStderrDecoder) {
                const trailing = postPromoteStderrDecoder.decode();
                if (trailing) {
                  postPromote.onData({
                    type: 'data',
                    chunk: trailing,
                  });
                }
              }
            } catch (flushErr) {
              debugLogger.warn(
                `post-promote decoder flush threw: ${flushErr instanceof Error ? flushErr.message : String(flushErr)}`,
              );
            }
          };
          const firePostSettle = (info: ShellPostPromoteSettleInfo): void => {
            if (postPromoteSettleFired) return;
            postPromoteSettleFired = true;
            flushPostPromoteDecoders();
            if (postPromoteStdoutHandler) {
              child.stdout?.off('data', postPromoteStdoutHandler);
              postPromoteStdoutHandler = null;
            }
            if (postPromoteStderrHandler) {
              child.stderr?.off('data', postPromoteStderrHandler);
              postPromoteStderrHandler = null;
            }
            if (!postPromote?.onSettle) return;
            try {
              postPromote.onSettle(info);
            } catch (cbErr) {
              debugLogger.warn(
                `postPromote.onSettle threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
              );
            }
          };
          // PR-2.5 wave-4: install 'close' and
          // 'error' listeners whenever ANY postPromote handler is
          // present, not just when `onSettle` is set. Two reasons:
          //
          //  1. T6: `onData`-only callers still had the foreground
          //     `errorHandler` detached; without a replacement
          //     listener a post-promote `'error'` would crash Node
          //     via the unhandled-error default. Even with no
          //     onSettle to route into, the listener prevents the
          //     crash (and triggers decoder flush on close).
          //
          //  2. T3 / T7: `onData`-only callers need the close handler
          //     to flush trailing decoder bytes; an `onSettle`-only
          //     caller needs `'close'` to fire onSettle — both share
          //     the same close hook now.
          //
          // 日本語
          // PR-2.5 wave-4: `onSettle` があるときだけでなく、postPromote のハンドラが *何か 1 つでも* あれば
          // 'close' と 'error' のリスナーを付ける。理由は 2 つ:
          //
          //  1. T6: `onData` だけの呼び出し側でも、フォアグラウンドの `errorHandler` は外されている。代わりの
          //     リスナーが無いと、昇格後の `'error'` は未処理エラーの既定動作で Node をクラッシュさせる。
          //     振り向ける onSettle が無くても、リスナーがあればクラッシュを防げる（close 時のデコーダのフラッシュも起きる）。
          //
          //  2. T3 / T7: `onData` だけの呼び出し側は末尾のデコーダのバイトをフラッシュするために close ハンドラが必要で、
          //     `onSettle` だけの呼び出し側は onSettle を呼ぶために `'close'` が必要 — 今は両者が同じ close フックを共有する。
          if (postPromote) {
            try {
              child.once(
                'close',
                (
                  exitCode: number | null,
                  signalCode: NodeJS.Signals | null,
                ) => {
                  // Listen on 'close' (all stdio fully drained) NOT
                  // 'exit' (which can fire while stdout/stderr still
                  // have buffered bytes pending). Without this, late
                  // chunks emitted between 'exit' and 'close' land in
                  // the caller's onData AFTER onSettle already closed
                  // the output stream and transitioned the registry —
                  // they'd be dropped silently and `/tasks` would
                  // show a truncated log.
                  // 'exit'（stdout/stderr にまだバッファされたバイトが残っている間に発火しうる）ではなく、
                  // 'close'（すべての標準入出力が吐き出し済み）を待つ。そうしないと、'exit' と 'close' の間に出た遅れたチャンクが、
                  // onSettle が出力ストリームを閉じてレジストリを遷移させた *後* に呼び出し側の onData に届き、
                  // 黙って捨てられて `/tasks` には途中で切れたログが表示されてしまう。
                  firePostSettle({
                    exitCode,
                    signal: signalCode,
                    endTime: Date.now(),
                  });
                },
              );
              child.once('error', (err: Error) => {
                firePostSettle({
                  exitCode: null,
                  signal: null,
                  error: err,
                  endTime: Date.now(),
                });
              });
            } catch (e) {
              debugLogger.warn(
                `re-attaching post-promote exit/error listeners threw: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          }
          resolve({
            rawOutput: finalBuffer,
            output: boundedOutput,
            exitCode: null,
            signal: null,
            error: null,
            // `aborted: false` (despite the abort signal having fired) is
            // intentional — this is the result-shape decision settled in
            // #3831 design question 7 (raised by @tanzhenxin in the PR-1
            // review). The flag answers "should the caller emit cancel /
            // timeout copy?" not "did the abort signal fire?" — and a
            // promoted shell did NOT cancel (the child kept running), so
            // existing `if (result.aborted)` branches in callers (e.g.
            // `tools/shell.ts`) fall through naturally to the success-shape
            // arm where we then check `result.promoted`. Without this,
            // every consumer would have to remember to check `promoted`
            // before `aborted` to avoid emitting "cancelled" copy for a
            // process that's still running.
            //
            // 日本語
            // （abort シグナルが発火しているにもかかわらず）`aborted: false` にしているのは意図的 — これは #3831 の
            // 設計課題 7（PR-1 のレビューで提起）で決まった結果の形である。このフラグは「呼び出し側がキャンセル／
            // タイムアウトの文言を出すべきか」に答えるもので、「abort シグナルが発火したか」ではない — 昇格したシェルは
            // キャンセルされていない（子プロセスは動き続けている）ので、呼び出し側（例: `tools/shell.ts`）の既存の
            // `if (result.aborted)` 分岐は自然に成功側の分岐へ流れ、そこで `result.promoted` を確認する。こうしないと、
            // まだ動いているプロセスに「キャンセルされました」と出さないよう、すべての利用側が `aborted` より先に
            // `promoted` を確認することを覚えておかなければならなくなる。
            aborted: false,
            promoted: true,
            outputCaptureLimitExceeded,
            pid: child.pid,
            executionMethod: 'child_process',
          });
        };

        // 【補足】キャンセル時の kill 処理（child_process 経路）。Windows は taskkill /t でプロセスツリーごと、
        // POSIX はプロセスグループに SIGTERM → SIGKILL_TIMEOUT_MS 待って → まだ生きていれば SIGKILL の 2 段階。
        const performCancelKill = async (): Promise<void> => {
          if (!child.pid || exited) return;
          if (isWindows) {
            const killer = cpSpawn(
              WINDOWS_TASKKILL,
              ['/f', '/t', '/pid', child.pid.toString()],
              WINDOWS_TASKKILL_OPTIONS,
            );
            // taskkill can fail two ways, and either would otherwise hang the
            // cancel (the abort waits for a child exit that never comes), so
            // fall back to killing the child directly in both:
            //  - a failed *launch* surfaces as an async 'error' event, not a
            //    throw (swallowing it also avoids crashing the CLI on an
            //    unhandled EventEmitter error);
            //  - a successful launch that *exits non-zero* (e.g. access-denied
            //    on an elevated child) means taskkill ran but did not kill the
            //    tree, and no 'error' fires.
            // Mirrors the POSIX branch's child.kill below and the PTY cancel's
            // ptyProcess.kill fallback. See #5873.
            //
            // 日本語
            // taskkill は 2 通りの失敗をしうる。どちらもそのままだとキャンセルが固まる（abort は来ない子プロセスの
            // 終了を待ち続ける）ので、どちらの場合も子プロセスを直接 kill するフォールバックを行う:
            //  - *起動* の失敗は throw ではなく非同期の 'error' イベントで現れる（それを捕捉することで、未処理の
            //    EventEmitter エラーで CLI がクラッシュするのも防ぐ）。
            //  - 起動には成功したが *0 以外で終了* した場合（例: 昇格された権限の子プロセスでのアクセス拒否）、
            //    taskkill は動いたがツリーを kill できておらず、'error' は発火しない。
            // 下の POSIX 分岐の child.kill や、PTY のキャンセル時の ptyProcess.kill フォールバックと同じ方針。#5873 参照。
            const killChildFallback = (why: string) => {
              debugLogger.warn(
                `performCancelKill (child_process): taskkill ${why} for pid ${child.pid}; falling back to child.kill`,
              );
              if (!exited) {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // already gone
                  // 既に終了している
                }
              }
            };
            killer.on('error', (e) =>
              killChildFallback(`failed to launch (${e.message})`),
            );
            killer.on('exit', (code) => {
              if (code !== 0) killChildFallback(`exited ${code}`);
            });
          } else {
            try {
              process.kill(-child.pid, 'SIGTERM');
              await new Promise((res) => setTimeout(res, SIGKILL_TIMEOUT_MS));
              if (!exited) {
                process.kill(-child.pid, 'SIGKILL');
              }
            } catch (_e) {
              if (!exited) child.kill('SIGKILL');
            }
          }
        };

        const abortHandler = async () => {
          // Default reason (none set) is treated as cancel — historical
          // behavior. Switch on `kind` so any future ShellAbortReason
          // variant fails the type-check at the `never` default rather
          // than silently falling through to the kill path. (Earlier
          // if-else form would have silently killed the process for
          // e.g. a future `{ kind: 'suspend' }` — review feedback.)
          //
          // 日本語
          // 既定の reason（未設定）はキャンセルとして扱う — 従来の挙動。`kind` で switch することで、将来
          // ShellAbortReason に変種が増えたときに黙って kill 経路に落ちるのではなく、`never` の default で型検査が
          // 失敗するようにしている。（以前の if-else 形式では、例えば将来の `{ kind: 'suspend' }` でも黙って
          // プロセスを kill していた — レビューでの指摘。）
          const kind = getShellAbortReasonKind(abortSignal.reason);
          switch (kind) {
            case 'background':
              performBackgroundPromote();
              return;
            case 'cancel':
              await performCancelKill();
              return;
            default: {
              // Unreachable at runtime: getShellAbortReasonKind whitelists
              // the return to the union members, so this branch only
              // exists to force a TS error if the `ShellAbortReason` union
              // ever gains a new variant — that error directs the
              // developer to (1) extend the helper's whitelist and
              // (2) add a `case` here. Without this exhaustiveness check
              // the helper's whitelist and the switch could drift apart
              // silently when the union grows.
              //
              // 日本語
              // 実行時には到達しない: getShellAbortReasonKind は戻り値をユニオンのメンバーにホワイトリストで限定するので、
              // この分岐は `ShellAbortReason` ユニオンに新しい変種が増えたときに TS エラーを強制するためだけに存在する —
              // そのエラーが開発者に (1) ヘルパーのホワイトリストの拡張と (2) ここへの `case` の追加を促す。この網羅性
              // チェックが無いと、ユニオンが増えたときにヘルパーのホワイトリストと switch が黙ってずれていく。
              const _exhaustive: never = kind;
              await performCancelKill();
              return _exhaustive;
            }
          }
        };

        abortSignal.addEventListener('abort', abortHandler, { once: true });

        if (child.pid) {
          this.activeChildProcesses.add(child.pid);
        }

        child.on('exit', exitHandler);
        child.once('close', closeHandler);
        if (launch?.stdin !== undefined && child.stdin) {
          child.stdin.on('error', (err: Error) => {
            stdinError = err;
            debugLogger.warn(
              `stdin transport error for pid ${child.pid}: ${err.message}`,
            );
          });
          child.stdin.end(launch.stdin);
        }

        // 【補足】child_process 経路の後始末（handleExit と昇格の両方から呼ばれる）。abort リスナーを外し、
        // デコーダに残った途中のバイトを吐き出して文字列に足し、保持した生出力チャンクを 1 つの Buffer に結合して返す。
        // `function` 宣言はホイスティングされるので、上の handleExit からこの後ろの定義を呼べる。
        function cleanup() {
          exited = true;
          abortSignal.removeEventListener('abort', abortHandler);
          if (stdoutDecoder) {
            const remaining = stdoutDecoder.decode();
            // In streaming binary mode the consumer was already told via
            // binary_detected and every later chunk is dropped; flushing
            // the decoder remainder as a data event would append mojibake
            // (e.g. U+FFFD) past that signal (PR #12067 review).
            // ストリーミングのバイナリモードでは、受け手には既に binary_detected で伝えてあり、以後のチャンクは
            // すべて捨てられている。デコーダの残りを data イベントとして吐き出すと、その合図の後ろに文字化け
            // （例: U+FFFD）が追加されてしまう（PR #12067 のレビュー）。
            if (remaining) {
              if (streamStdout) {
                if (isStreamingRawContent)
                  onOutputEvent({
                    type: 'data',
                    chunk: remaining,
                    stream: 'stdout',
                  });
              } else stdout += remaining;
            }
          }
          if (stderrDecoder) {
            const remaining = stderrDecoder.decode();
            if (remaining) {
              if (streamStdout) {
                if (isStreamingRawContent)
                  onOutputEvent({
                    type: 'data',
                    chunk: remaining,
                    stream: 'stderr',
                  });
              } else stderr += remaining;
            }
          }

          const finalBuffer = Buffer.concat(outputChunks);

          return { stdout, stderr, finalBuffer };
        }
      });

      return { pid: child.pid, result };
    } catch (e) {
      const error = e as Error;
      return {
        pid: undefined,
        result: Promise.resolve({
          error,
          rawOutput: Buffer.from(''),
          output: '',
          exitCode: 1,
          signal: null,
          aborted: false,
          pid: undefined,
          executionMethod: 'none',
        }),
      };
    }
  }

  // 【補足】PTY（疑似端末）で実行する経路。処理の概要:
  //   1. ptyInfo.module.spawn でシェルを PTY 上に起動する（Windows では同梱の ConPTY DLL を使う）。
  //   2. 出力バイトはまず生のまま保持し（上限まで）、processingChain（Promise の連鎖）で順番に
  //      ヘッドレス端末（xterm）へ書き込む。端末の内容は最大 100ms 間隔（スロットル）で AnsiOutput に
  //      直列化し、前回と変化があれば 'data' イベントで送出する。
  //   3. 終了時は書き込み待ちを済ませ、生出力全体を大きなスクロールバックの端末でリプレイして最終テキストを得る。
  //   4. 中断時は cancel なら kill（Windows は taskkill、POSIX はプロセスグループへのシグナル）、
  //      background ならリスナーを外して所有権を手放す。
  //   5. PTY の起動自体に失敗した場合は child_process 経路にフォールバックする（二重実行の恐れが無い場合のみ）。
  private static executeWithPty(
    commandToExecute: string | ProcessLaunch,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shellExecutionConfig: ShellExecutionConfig,
    ptyInfo: PtyImplementation,
    Terminal: XtermHeadlessModule['Terminal'],
    postPromote?: ShellPostPromoteHandlers,
  ): ShellExecutionHandle {
    if (!ptyInfo) {
      // This should not happen, but as a safeguard...
      // 本来起こらないが、安全策として...
      throw new Error('PTY implementation not found');
    }
    const useBundledConpty = os.platform() === 'win32';
    // Records whether pty.spawn returned. The catch at the end of this method
    // needs it to tell a spawn-phase failure — no child exists yet, so handing
    // the command to the child_process fallback cannot run it twice — from
    // anything raised after the PTY is live.
    // pty.spawn が戻ったかどうかを記録する。このメソッド末尾の catch は、起動段階の失敗（子プロセスがまだ
    // 存在しないので、コマンドを child_process のフォールバックに渡しても二重実行にならない）と、
    // PTY が動き出した後に発生した例外とを区別するためにこれを必要とする。
    let ptySpawned = false;
    try {
      const cols = shellExecutionConfig.terminalWidth ?? 80;
      const rows = shellExecutionConfig.terminalHeight ?? 30;
      const launch =
        typeof commandToExecute === 'string' ? undefined : commandToExecute;
      const {
        executable,
        args: launchArgs,
        shell,
      } = launchCommand(commandToExecute);

      // On Windows with cmd.exe, pass args as a single string instead of
      // an array. node-pty's argsToCommandLine re-quotes array elements
      // that contain spaces, which mangles user-provided quoted arguments
      // for cmd.exe (e.g., `type "hello world"` becomes
      // `"type \"hello world\""`).
      //
      // For PowerShell, keep the array form: argsToCommandLine escapes for
      // CommandLineToArgvW round-tripping, which .NET correctly parses.
      // The string form breaks quoted paths ending in \ (e.g., "C:\Temp\")
      // because CommandLineToArgvW treats \" as an escaped quote.
      //
      // 日本語
      // Windows の cmd.exe では、引数を配列ではなく 1 つの文字列として渡す。node-pty の argsToCommandLine は
      // 空白を含む配列要素を再クォートするため、cmd.exe 向けにユーザーがクォートした引数が壊れる
      // （例: `type "hello world"` が `"type \"hello world\""` になる）。
      //
      // PowerShell では配列形式のままにする: argsToCommandLine は CommandLineToArgvW で往復できるように
      // エスケープし、.NET はそれを正しく解釈する。文字列形式だと \ で終わるクォート付きパス（例: "C:\Temp\"）が
      // 壊れる。CommandLineToArgvW は \" をエスケープされた引用符として扱うため。
      const args: string[] | string =
        os.platform() === 'win32' && shell === 'cmd'
          ? launchArgs.join(' ')
          : launchArgs;

      const ptyProcess = ptyInfo.module.spawn(executable, args, {
        cwd,
        name: launch?.env['TERM'] ?? 'xterm',
        cols,
        rows,
        env: launch
          ? { ...launch.env }
          : {
              ...normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
              QWEN_CODE: '1',
              TERM: 'xterm-256color',
              ...getShellPagerEnv(shellExecutionConfig.pager, {
                includeGitPager: true,
                platform: os.platform(),
              }),
              ...getShellContextEnvVars(),
            },
        handleFlowControl: true,
        // Windows: with the inbox ConPTY backend a natural shell exit orphans
        // the `conhost.exe --headless` that backend spawned — the native exit
        // watcher erases the pty baton before JS can reach ClosePseudoConsole
        // (microsoft/node-pty#965), so hosts accumulate until the CLI exits.
        // The bundled backend calls ConptyReleasePseudoConsole after spawn,
        // releasing the reference that otherwise keeps its host alive after
        // the last client exits. Windows verification must count both
        // `conhost.exe` and `OpenConsole.exe` (or all attributable children),
        // because the bundled backend normally launches `OpenConsole.exe`. Off
        // Windows the option is inert: `useConptyDll` appears nowhere in the
        // POSIX prebuilds.
        //
        // 日本語
        // Windows: 標準搭載（inbox）の ConPTY バックエンドでは、シェルが自然終了すると、そのバックエンドが
        // 起動した `conhost.exe --headless` が孤児になる — JS が ClosePseudoConsole に到達する前にネイティブの
        // 終了監視が pty のバトンを消してしまう（microsoft/node-pty#965）ため、CLI が終了するまでホストが溜まり続ける。
        // 同梱（bundled）のバックエンドは spawn 後に ConptyReleasePseudoConsole を呼び、最後のクライアントが
        // 終了した後もホストを生かし続けてしまう参照を解放する。Windows で検証する際は `conhost.exe` と
        // `OpenConsole.exe` の両方（または紐づくすべての子プロセス）を数えること。同梱バックエンドは通常
        // `OpenConsole.exe` を起動するため。Windows 以外ではこのオプションは無効: `useConptyDll` は
        // POSIX 向けのビルド済みバイナリのどこにも現れない。
        useConptyDll: useBundledConpty,
      });
      ptySpawned = true;

      const result = new Promise<ShellExecutionResult>((resolve) => {
        const headlessTerminal = new Terminal({
          allowProposedApi: true,
          cols,
          rows,
          scrollback: MAX_LIVE_TERMINAL_SCROLLBACK_LINES,
          // This headless terminal only captures output, so suppress parser diagnostics.
          // このヘッドレス端末は出力の取得専用なので、パーサの診断メッセージは抑止する。
          logLevel: 'off',
        });
        headlessTerminal.scrollToTop();

        // Bundled ConPTY (useBundledConpty above) answers no terminal queries
        // itself, so a shell that probes the terminal — PowerShell's DA query
        // at startup — stalls for its full ~2s timeout unless the emulated
        // terminal's auto-generated reply is written back (measured 3.22s →
        // 0.23s per command). Scoped to Windows to keep the POSIX path
        // byte-identical; the hook dies with headlessTerminal.dispose() in
        // both the foreground and background-promote cleanups.
        //
        // 日本語
        // 同梱 ConPTY（上の useBundledConpty）は端末への問い合わせに自分では応答しない。そのため端末を
        // 問い合わせるシェル — 起動時の PowerShell の DA（Device Attributes）問い合わせ — は、エミュレートした端末が
        // 自動生成する応答を書き戻さない限り、約 2 秒のタイムアウトいっぱいまで止まる（実測でコマンドあたり
        // 3.22 秒 → 0.23 秒）。POSIX 経路をバイト単位で同一に保つため Windows に限定している。このフックは
        // フォアグラウンドとバックグラウンド昇格の両方の後始末で headlessTerminal.dispose() とともに消える。
        const queryResponseDisposable = useBundledConpty
          ? headlessTerminal.onData((data) => {
              try {
                ptyProcess.write(data);
              } catch (e) {
                // A reply racing shell exit finds a dead PTY — drop it.
                // シェルの終了と競合した応答は死んだ PTY に当たる — 捨てる。
                debugLogger.warn(
                  `writing terminal query reply to PTY threw: ${e instanceof Error ? e.message : String(e)}`,
                );
              }
            })
          : null;

        this.activePtys.set(ptyProcess.pid, { ptyProcess, headlessTerminal });

        let processingChain = Promise.resolve();
        let decoder: TextDecoder | null = null;
        let outputComparison: AnsiOutput | null = null;
        const outputChunks: Buffer[] = [];
        const sniffChunks: Buffer[] = [];
        let exited = false;
        // Set the moment performCancelKill actually proceeds (a cancel reached
        // us before the shell exited). The finalizer reads THIS, not a late
        // abortSignal.aborted check, to decide tree-kill vs shell-pid-only — an
        // abort that arrives after a normal exit must not retro-flag the reap.
        // performCancelKill が実際に処理を進めた瞬間（シェルの終了前にキャンセルが届いた）に設定される。
        // 終了処理はツリーごと kill するかシェルの pid だけにするかを、遅れて確認する abortSignal.aborted ではなく
        // *これ* を見て決める — 正常終了の後に届いた abort が、遡って回収処理に印を付けてはならない。
        let cancelKillDispatched = false;

        let isStreamingRawContent = true;
        const MAX_SNIFF_SIZE = 4096;
        let sniffedBytes = 0;
        let totalBytesReceived = 0;
        const maxBufferedOutputBytes =
          getMaxBufferedOutputBytes(shellExecutionConfig);
        let capturedOutputBytes = 0;
        let outputCaptureLimitExceeded = false;
        let outputCaptureLimitWarningEmitted = false;
        let isWriting = false;
        let hasStartedOutput = false;
        let renderTimeout: NodeJS.Timeout | null = null;
        // Set to true by the background-promote branch so any in-flight
        // processingChain callback or pending render short-circuits instead
        // of emitting onOutputEvent / writing to the (now caller-owned)
        // headlessTerminal. The PTY data disposable is also disposed in the
        // same branch so no NEW work is enqueued — this guard handles the
        // already-scheduled chain items.
        //
        // 日本語
        // バックグラウンド昇格の分岐で true にされ、処理中の processingChain のコールバックや保留中の描画が、
        // onOutputEvent の送出や（今や呼び出し側が所有する）headlessTerminal への書き込みをせずに即座に抜けるようにする。
        // 同じ分岐で PTY の data の disposable も破棄されるので新しい処理はキューに入らない — このガードは
        // 既にスケジュール済みの連鎖の項目を扱う。
        let listenersDetached = false;

        const RENDER_THROTTLE_MS = 100;

        const markOutputCaptureLimitExceeded = () => {
          outputCaptureLimitExceeded = true;
          if (outputCaptureLimitWarningEmitted) {
            return;
          }
          outputCaptureLimitWarningEmitted = true;
          debugLogger.warn(
            `Shell output capture exceeded maxBufferedOutputBytes ` +
              `(${maxBufferedOutputBytes} bytes). Total bytes: ` +
              `${totalBytesReceived}. Discarding excess.`,
          );
        };

        // 【補足】ヘッドレス端末の現在の画面を AnsiOutput に直列化して送出する。
        //   - まだ空白しか出力されていなければ送らない（コマンド開始直後の空表示を避ける）。
        //   - showColor なら色付きトークン、そうでなければ書式なしの行に変換する。
        //   - 比較用には折り返し行を結合した版を作り、端末幅の違いによる見かけ上の変化で再送しないようにする。
        //   - 末尾の空行を除き、前回送出分と異なる場合だけ 'data' イベントを送る。
        const renderFn = () => {
          if (!isStreamingRawContent || listenersDetached) {
            return;
          }

          if (!shellExecutionConfig.disableDynamicLineTrimming) {
            if (!hasStartedOutput) {
              const bufferText = serializeTerminalToText(headlessTerminal);
              if (bufferText.trim().length === 0) {
                return;
              }
              hasStartedOutput = true;
            }
          }

          let newOutput: AnsiOutput;
          let newOutputComparison: AnsiOutput;
          if (shellExecutionConfig.showColor) {
            newOutput = serializeTerminalToObject(headlessTerminal);
            newOutputComparison = serializeTerminalToObject(
              headlessTerminal,
              0,
              { unwrapWrappedLines: true },
            );
          } else {
            newOutput = serializePlainViewportToAnsiOutput(headlessTerminal);
            newOutputComparison = serializePlainViewportToAnsiOutput(
              headlessTerminal,
              true,
            );
          }

          const trimmedOutput = trimTrailingEmptyAnsiLines(newOutput);
          const trimmedOutputComparison =
            trimTrailingEmptyAnsiLines(newOutputComparison);

          const finalOutput = shellExecutionConfig.disableDynamicLineTrimming
            ? newOutput
            : trimmedOutput;
          const finalOutputComparison =
            shellExecutionConfig.disableDynamicLineTrimming
              ? newOutputComparison
              : trimmedOutputComparison;

          if (!areAnsiOutputsEqual(outputComparison, finalOutputComparison)) {
            outputComparison = finalOutputComparison;
            onOutputEvent({
              type: 'data',
              chunk: finalOutput,
            });
          }
        };

        // Throttle: render immediately on first call, then at most
        // once per RENDER_THROTTLE_MS during continuous output.
        // A trailing render is scheduled to ensure the final state
        // is always displayed.
        // スロットル: 最初の呼び出しでは即座に描画し、出力が続いている間は RENDER_THROTTLE_MS ごとに
        // 最大 1 回だけ描画する。最終状態が必ず表示されるよう、末尾の描画を予約する。
        let pendingTrailingRender = false;

        const render = (finalRender = false) => {
          if (finalRender) {
            if (renderTimeout) {
              clearTimeout(renderTimeout);
              renderTimeout = null;
            }
            renderFn();
            return;
          }

          if (!renderTimeout) {
            // No active throttle — render now and start throttle window
            // スロットル期間外 — 今すぐ描画し、スロットル期間を開始する
            renderFn();
            renderTimeout = setTimeout(() => {
              renderTimeout = null;
              if (pendingTrailingRender) {
                pendingTrailingRender = false;
                render();
              }
            }, RENDER_THROTTLE_MS);
          } else {
            // Throttled — mark that we need a trailing render
            // スロットル中 — 末尾の描画が必要であることを記録する
            pendingTrailingRender = true;
          }
        };

        headlessTerminal.onScroll(() => {
          if (!isWriting) {
            render();
          }
        });

        const ensureDecoder = (data: Buffer) => {
          if (decoder) {
            return;
          }

          const encoding = getCachedEncodingForBuffer(data);
          try {
            decoder = new TextDecoder(encoding);
          } catch {
            decoder = new TextDecoder('utf-8');
          }
        };

        const captureOutputData = (data: Buffer): void => {
          if (capturedOutputBytes >= maxBufferedOutputBytes) {
            markOutputCaptureLimitExceeded();
            return;
          }

          const remainingBytes = maxBufferedOutputBytes - capturedOutputBytes;
          const captured =
            data.length > remainingBytes
              ? data.subarray(0, remainingBytes)
              : data;

          if (captured.length > 0) {
            outputChunks.push(captured);
            capturedOutputBytes += captured.length;
          }

          if (captured.length < data.length) {
            markOutputCaptureLimitExceeded();
          }
        };

        const handleOutput = (data: Buffer) => {
          // Capture raw output immediately. Rendering the headless terminal is
          // slower than appending a Buffer, and rapid PTY output can otherwise
          // overrun the render queue before finalize() races on exit.
          // 生出力はすぐに保持する。ヘッドレス端末の描画は Buffer の追記より遅く、PTY の高速な出力だと、
          // 終了時に finalize() が競合する前に描画キューがあふれてしまう可能性があるため。
          // 【補足】端末への書き込みは processingChain に連結して 1 つずつ順番に実行する（xterm の write は
          // 非同期で、コールバックで完了が通知される）。
          ensureDecoder(data);
          totalBytesReceived += data.length;
          captureOutputData(data);
          const bytesReceived = totalBytesReceived;

          processingChain = processingChain.then(
            () =>
              new Promise<void>((resolve) => {
                if (isStreamingRawContent && sniffedBytes < MAX_SNIFF_SIZE) {
                  const sniffSlice = data.subarray(
                    0,
                    Math.min(data.length, MAX_SNIFF_SIZE - sniffedBytes),
                  );
                  if (sniffSlice.length > 0) {
                    sniffChunks.push(sniffSlice);
                    sniffedBytes += sniffSlice.length;
                  }
                  const sniffBuffer = Buffer.concat(sniffChunks);

                  if (isBinary(sniffBuffer)) {
                    isStreamingRawContent = false;
                    if (!listenersDetached) {
                      onOutputEvent({ type: 'binary_detected' });
                    }
                  }
                }

                if (isStreamingRawContent) {
                  const decodedChunk = decoder!.decode(data, { stream: true });
                  isWriting = true;
                  // Allow in-flight writes to LAND in the headlessTerminal
                  // even after a background promote — the snapshot we'll
                  // serialize next reads from this buffer. The render()
                  // callback (and renderFn) is already guarded by
                  // listenersDetached, so no onOutputEvent fires.
                  // バックグラウンド昇格の後でも、処理中の書き込みは headlessTerminal に *反映* させる — 次に直列化する
                  // スナップショットはこのバッファから読むため。render() コールバック（と renderFn）は既に
                  // listenersDetached でガードされているので、onOutputEvent は発火しない。
                  headlessTerminal.write(decodedChunk, () => {
                    render();
                    isWriting = false;
                    resolve();
                  });
                } else {
                  if (!listenersDetached) {
                    onOutputEvent({
                      type: 'binary_progress',
                      bytesReceived,
                    });
                  }
                  resolve();
                }
              }),
          );
          // Observe rejection in the same turn, before exit needs to drain it.
          // 終了処理が連鎖を吐き出す必要が生じる前に、同じターンのうちに reject を観測（catch）しておく。
          // 【補足】catch を付けておかないと未処理の Promise reject（unhandled rejection）になりうる。
          processingChain = processingChain.catch((error) => {
            try {
              debugLogger.warn(
                `PTY output processing failed: ${getErrorMessage(error)}`,
              );
            } catch {
              // Diagnostics must not reject the drain again.
              // 診断処理が吐き出し待ちを再び reject させてはならない。
            }
          });
        };

        // Capture the IDisposables that node-pty returns so the
        // background-promote branch below can hand the live PTY to the
        // caller cleanly. Without dispose(), post-promote PTY data would
        // continue calling our handleOutput → render → onOutputEvent (the
        // foreground caller's downstream consumer that no longer owns this
        // child) and post-promote PTY errors would `throw err` → process
        // crash.
        //
        // 日本語
        // node-pty が返す IDisposable を保持しておき、下のバックグラウンド昇格の分岐で動いている PTY を
        // 呼び出し側へきれいに引き渡せるようにする。dispose() しないと、昇格後の PTY データが引き続き
        // handleOutput → render → onOutputEvent（もはやこの子プロセスを所有していないフォアグラウンドの呼び出し側の
        // 下流）を呼び出し、昇格後の PTY エラーは `throw err` → プロセスのクラッシュにつながる。
        const dataDisposable = ptyProcess.onData((data: string) => {
          const bufferData = Buffer.from(data, 'utf-8');
          handleOutput(bufferData);
        });

        // Handle PTY errors - EIO is expected when the PTY process exits
        // due to race conditions between the exit event and read operations.
        // This is a normal behavior on macOS/Linux and should not crash the app.
        // See: https://github.com/microsoft/node-pty/issues/178
        // PTY のエラー処理 — PTY プロセスが終了するとき、exit イベントと読み取り処理の競合により EIO が
        // 発生するのは想定内。macOS / Linux では正常な挙動であり、アプリをクラッシュさせるべきではない。
        const ptyErrorHandler = (err: NodeJS.ErrnoException) => {
          if (isExpectedPtyReadExitError(err)) {
            // EIO is expected when the PTY process exits - ignore it
            // PTY プロセス終了時の EIO は想定内 — 無視する
            return;
          }

          // The qwen-bun-pty backend terminates a command itself when its
          // bounded write queue is exhausted and reports a stable structured
          // reason. Converge the execution on that error — a visible failure
          // carrying no fabricated exit code — instead of the crash path
          // below; the backend has already killed
          // the child and closed the master fd, so no onExit will follow.
          //
          // 日本語
          // qwen-bun-pty バックエンドは、上限付きの書き込みキューが尽きると自らコマンドを終了させ、安定した
          // 構造化された理由を報告する。下のクラッシュ経路ではなく、そのエラーで実行を確定させる — 捏造した
          // 終了コードを持たない、目に見える失敗として。バックエンドは既に子プロセスを kill しマスター fd を
          // 閉じているので、この後 onExit は来ない。
          const limitCode = getErrnoCode(err);
          if (limitCode === 'QWEN_PTY_WRITE_LIMIT') {
            settleResult(null, null, err);
            return;
          }

          // Surface unexpected PTY errors to preserve existing crash behavior.
          // 想定外の PTY エラーは表に出し、従来のクラッシュ挙動を維持する。
          throw err;
        };
        ptyProcess.on('error', ptyErrorHandler);

        // 【補足】フォアグラウンド実行の終了時に PTY 関連のリソース（data/exit リスナー、error リスナー、
        // 問い合わせ応答フック、ヘッドレス端末）を破棄する。各破棄は個別に try/catch し、1 つが失敗しても
        // 残りを必ず実行する。最後に Windows のシェル残存対策と ConPTY ワーカーの解放を行い、管理集合から外す。
        const disposeForegroundPtyResources = () => {
          listenersDetached = true;
          if (renderTimeout) {
            clearTimeout(renderTimeout);
            renderTimeout = null;
          }
          try {
            dataDisposable.dispose();
          } catch (e) {
            debugLogger.warn(
              `dataDisposable.dispose() threw during PTY cleanup: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          try {
            exitDisposable.dispose();
          } catch (e) {
            debugLogger.warn(
              `exitDisposable.dispose() threw during PTY cleanup: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          try {
            ptyProcess.removeListener('error', ptyErrorHandler);
          } catch (e) {
            debugLogger.warn(
              `ptyProcess.removeListener('error') threw during PTY cleanup: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          try {
            queryResponseDisposable?.dispose();
          } catch (e) {
            debugLogger.warn(
              `queryResponseDisposable.dispose() threw during PTY cleanup: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          try {
            headlessTerminal.dispose();
          } catch (e) {
            debugLogger.warn(
              `headlessTerminal.dispose() threw during PTY cleanup: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          // Windows: node-pty (ConPTY) fires onExit when it believes the shell
          // exited, but the pwsh/powershell/cmd process can linger
          // (microsoft/node-pty#333). We delete from activePtys just below, so
          // the process-exit cleanup() can never reap it — do it here. The
          // isPtyActive guard skips the taskkill when the shell exited cleanly
          // (the healthy case).
          //
          // Blast radius depends on why we're exiting. On a *cancel* the user
          // abandoned the whole command, so tree-kill: performCancelKill's own
          // taskkill /t may still be in flight or have failed to launch, and a
          // shell-only reap here could otherwise race it down to killing just
          // the shell while its descendant tree survives. On cancel this can
          // therefore fire taskkill a second time (performCancelKill fired the
          // first) — deliberate, not a redundancy to "optimize away": the
          // isPtyActive guard means it only runs while the shell is genuinely
          // still alive, so it is a no-op once the tree is dead and a real
          // retry when performCancelKill's taskkill never launched. On a
          // *normal completion* kill only the shell pid, so a child the command
          // intentionally detached (e.g. Start-Process) outlives it. We use
          // cancelKillDispatched (set inside performCancelKill, before the shell
          // exited), NOT a late abortSignal.aborted check — an abort that lands
          // after a normal exit, during the async finalize window, must not
          // retro-flag this reap into a tree-kill of detached children.
          // Background-promote never reaches this finalizer (it disposes
          // exitDisposable and reaps on its own settle path), so a backgrounded
          // process is never reaped here. See #5873.
          //
          // 日本語
          // Windows: node-pty（ConPTY）はシェルが終了したと判断すると onExit を発火するが、pwsh / powershell / cmd の
          // プロセスが残り続けることがある（microsoft/node-pty#333）。すぐ下で activePtys から削除するので、
          // プロセス終了時の cleanup() では回収できない — ここで回収する。シェルが正常に終了した場合（健全なケース）は
          // isPtyActive ガードで taskkill を省略する。
          //
          // 影響範囲は終了理由によって変わる。*キャンセル* ではユーザーがコマンド全体を放棄したので、ツリーごと kill する:
          // performCancelKill 自身の taskkill /t がまだ実行中だったり起動に失敗したりしている可能性があり、ここで
          // シェルだけを回収すると、それと競合してシェルだけが kill され子孫ツリーが生き残りうる。そのためキャンセル時は
          // taskkill が 2 回目に発火することがある（1 回目は performCancelKill）— これは意図的で、「最適化で消す」べき
          // 冗長さではない: isPtyActive ガードにより、シェルが本当にまだ生きている間しか実行されないので、ツリーが
          // 死んでいれば何もせず、performCancelKill の taskkill が起動しなかった場合には本当の再試行になる。
          // *正常完了* ではシェルの pid だけを kill し、コマンドが意図的に切り離した子プロセス（例: Start-Process）は
          // 生き残らせる。判定には遅れて確認する abortSignal.aborted ではなく cancelKillDispatched（シェル終了前に
          // performCancelKill 内で設定される）を使う — 正常終了の後、非同期の終了処理の間に届いた abort が、遡って
          // この回収を切り離された子孫まで巻き込むツリー kill に変えてはならない。バックグラウンド昇格はこの終了処理に
          // 到達しない（exitDisposable を破棄し、自身の settle 経路で回収する）ので、バックグラウンド化したプロセスが
          // ここで回収されることはない。#5873 参照。
          if (
            os.platform() === 'win32' &&
            ShellExecutionService.isPtyActive(ptyProcess.pid)
          ) {
            windowsKillPid(ptyProcess.pid, cancelKillDispatched);
          }
          // The taskkill above owns the shell; this releases node-pty's conout
          // worker thread, which nothing else frees once we delete from
          // activePtys below. It is NOT under the isPtyActive guard: the
          // healthy path — shell exited cleanly, so no taskkill — is exactly
          // the one that leaks it, once per tool call (#11303).
          //
          // Bundled ConPTY already released its host reference after spawn,
          // but node-pty skips worker cleanup on this natural-exit path.
          // releaseConPtyHost disposes that worker without signalling the pid.
          //
          // 日本語
          // 上の taskkill はシェルを担当する。こちらは node-pty の conout ワーカースレッドを解放するもので、下で
          // activePtys から削除した後は他に誰も解放しない。これは isPtyActive ガードの下には *置かない*: 健全な経路
          // （シェルが正常終了したので taskkill しない）こそがツール呼び出しごとに 1 つずつリークさせる経路だから（#11303）。
          //
          // 同梱 ConPTY は spawn 後に既にホストの参照を解放しているが、node-pty はこの自然終了の経路では
          // ワーカーの後始末を省略する。releaseConPtyHost は pid にシグナルを送らずにそのワーカーを破棄する。
          releaseConPtyHost(ptyProcess);
          this.activePtys.delete(ptyProcess.pid);
        };

        // Resolves the execution exactly once — with the real native exit
        // status on the natural path, or with a structured resource-failure
        // error and NO exit code when the PTY backend terminated the command
        // itself (the exit code is never fabricated).
        // 実行結果を厳密に 1 回だけ resolve する — 自然な経路では実際のネイティブの終了状態で、PTY バックエンドが
        // 自らコマンドを終了させた場合は構造化されたリソース失敗エラーと終了コード *なし* で（終了コードは決して捏造しない）。
        // 【補足】最終出力は、保持した生出力をエンコーディングを推定し直してデコードし、大きなスクロールバックの
        // 端末でリプレイして得る（バイナリなら現在の端末内容）。失敗した場合は単純なデコード結果を使う。
        let settled = false;
        const finalizeResult = async (
          exitCode: number | null,
          signal: number | null,
          failureError: Error | null,
        ) => {
          if (settled) return;
          settled = true;
          const finalBuffer = Buffer.concat(outputChunks);
          let fullOutput = '';

          try {
            try {
              render(true);
            } catch (e) {
              debugLogger.warn(
                `Final PTY render threw during cleanup: ${e instanceof Error ? e.message : String(e)}`,
              );
            }

            try {
              if (isStreamingRawContent) {
                // Re-decode the captured buffer with proper encoding detection.
                // The streaming decoder used the first-chunk heuristic which
                // can misdetect when early output is ASCII-only but later
                // output is in a different encoding (e.g. GBK).
                // 取得済みのバッファを、改めてエンコーディングを検出してデコードし直す。ストリーミング用デコーダは
                // 最初のチャンクによる推定を使っており、序盤の出力が ASCII のみで後の出力が別のエンコーディング
                // （例: GBK）の場合に誤検出しうるため。
                const finalEncoding = getCachedEncodingForBuffer(finalBuffer);
                const decodedOutput = new TextDecoder(finalEncoding).decode(
                  finalBuffer,
                );
                fullOutput = await replayTerminalOutput(
                  decodedOutput,
                  cols,
                  rows,
                  Terminal,
                );
              } else {
                fullOutput = serializeTerminalToText(headlessTerminal);
              }
            } catch {
              try {
                fullOutput = decodeBufferedOutput(finalBuffer);
              } catch {
                // Ignore fallback rendering errors and resolve with empty text.
                // フォールバックの描画エラーは無視し、空文字列で resolve する。
              }
            }
            fullOutput = appendOutputCaptureLimitNotice(
              fullOutput,
              outputCaptureLimitExceeded,
              totalBytesReceived,
              maxBufferedOutputBytes,
            );

            resolve({
              rawOutput: finalBuffer,
              output: fullOutput,
              outputCaptureLimitExceeded,
              exitCode,
              signal,
              error: failureError,
              aborted: abortSignal.aborted,
              pid: ptyProcess.pid,
              executionMethod: ptyInfo?.name ?? 'node-pty',
            });
          } finally {
            disposeForegroundPtyResources();
          }
        };

        // Give any last onData callbacks a chance to run before finalizing.
        // onExit can arrive slightly before late PTY data is processed.
        // 確定させる前に、最後の onData コールバックが実行される機会を与える。
        // onExit は、遅れて届いた PTY データが処理されるより少し前に来ることがある。
        // 【補足】processingChain の完了を待ち、setImmediate を 2 回挟んで追加の書き込みも吐き出す。ただし
        // 全体で SIGKILL_TIMEOUT_MS（200ms）を上限とし（Promise.race）、その後 finalizeResult を呼ぶ。
        let settling = false;
        const settleResult = (
          exitCode: number | null,
          signal: number | null,
          failureError: Error | null,
        ) => {
          if (settling) return;
          settling = true;
          exited = true;
          abortSignal.removeEventListener('abort', abortHandler);
          const flushChain = () => processingChain.then(() => {});
          const deadline = new Promise<void>((res) =>
            setTimeout(res, SIGKILL_TIMEOUT_MS),
          );
          const drain = () =>
            new Promise<void>((res) => setImmediate(res)).then(flushChain);

          void Promise.race([
            flushChain()
              .then(drain)
              .then(drain)
              .catch(() => undefined),
            deadline,
          ]).then(() => {
            void finalizeResult(exitCode, signal, failureError);
          });
        };

        // 【補足】node-pty は正常終了で signal 0 を報告するので、ここで null に正規化する（isSignalTermination 参照）。
        const exitDisposable = ptyProcess.onExit(
          ({ exitCode, signal }: { exitCode: number; signal?: number }) => {
            settleResult(
              exitCode,
              signal === 0 ? null : (signal ?? null),
              null,
            );
          },
        );

        const performBackgroundPromote = async (): Promise<void> => {
          if (!ptyProcess.pid || exited) return;
          // Race guard mirroring the child_process path: the PTY may
          // have already exited but `exitDisposable` (our onExit
          // handler) has not yet run — node-pty delivers the exit
          // event asynchronously after the PTY's native SIGCHLD. The
          // IPty interface doesn't expose an `exitCode` field we can
          // read directly, so use `process.kill(pid, 0)` as a
          // best-effort liveness check (it throws ESRCH if the pid
          // is gone, EPERM if it's not ours / not reusable). If the
          // PTY is gone, fall through and let the pending onExit
          // callback resolve normally with the real exit status.
          //
          // 日本語
          // child_process 経路と同様の競合ガード: PTY は既に終了しているが、`exitDisposable`（こちらの onExit
          // ハンドラ）がまだ実行されていない可能性がある — node-pty は PTY のネイティブな SIGCHLD の後で非同期に
          // exit イベントを配送する。IPty インターフェースは直接読める `exitCode` を公開していないので、
          // `process.kill(pid, 0)` を最善努力の生存確認に使う（pid が無ければ ESRCH、自分のものでない／再利用不可なら
          // EPERM を投げる）。PTY が居なければ処理を素通りさせ、保留中の onExit コールバックに実際の終了状態で
          // 通常どおり resolve させる。
          if (!ShellExecutionService.isPtyActive(ptyProcess.pid)) {
            debugLogger.debug(
              `Background-promote requested for PTY pid ${ptyProcess.pid} ` +
                `but the process is no longer alive (process.kill(pid, 0) ` +
                `failed); falling through to normal exit-handled resolution.`,
            );
            return;
          }
          // Skip kill, dispose all our foreground listeners on the live
          // PTY (so post-promote data/exit/error don't leak into our
          // foreground onOutputEvent or crash via the error handler's
          // `throw err`), set the listenersDetached guard so any already-
          // enqueued processingChain callback's onOutputEvent emits are
          // suppressed (in-flight writes still LAND in headlessTerminal
          // so the snapshot below reflects them), drain pending chain
          // work, drop the PTY from the active set (so cleanup() won't
          // kill it later), serialize the terminal as the snapshot, and
          // resolve immediately with `promoted: true` so the awaiting
          // caller unblocks. The caller has attached its own listeners
          // by this point and owns the PTY's lifecycle.
          //
          // PR-2.5: if `postPromote.onData` / `postPromote.onSettle` were
          // provided, ATTACH NEW listeners after disposing the
          // foreground ones — bytes from the still-running child route
          // to the caller (typically shell.ts's append-to-bg_xxx.output
          // path), and the eventual natural-exit transitions the
          // registry entry to `'completed'` / `'failed'` instead of
          // leaving it stuck on `'running'`. When postPromote is
          // undefined the caller-visible half of the PR-2 detach-everything
          // contract is preserved (no data listener, no caller callback); the
          // settle listener still attaches internally to reap and release.
          //
          // 日本語
          // kill はせず、動いている PTY に付けたフォアグラウンドのリスナーをすべて破棄し（昇格後の data / exit / error が
          // フォアグラウンドの onOutputEvent に漏れたり、エラーハンドラの `throw err` でクラッシュしたりしないように）、
          // listenersDetached ガードを立てて、キュー済みの processingChain コールバックによる onOutputEvent の送出を
          // 抑止し（処理中の書き込みは headlessTerminal に反映されるので、下のスナップショットにも含まれる）、
          // 保留中の連鎖処理を吐き出し、PTY を管理集合から除き（後で cleanup() が kill しないように）、端末を
          // スナップショットとして直列化して、`promoted: true` で即座に resolve し、待っている呼び出し側のブロックを解く。
          // この時点で呼び出し側は自前のリスナーを付け終えており、PTY のライフサイクルを所有している。
          //
          // PR-2.5: `postPromote.onData` / `postPromote.onSettle` が渡されていれば、フォアグラウンドのリスナーを
          // 破棄した後に新しいリスナーを付ける — 動き続ける子プロセスのバイト列は呼び出し側（通常は shell.ts の
          // bg_xxx.output への追記経路）へ流れ、最終的な自然終了でレジストリのエントリは `'running'` のまま
          // 止まらずに `'completed'` / `'failed'` へ遷移する。postPromote が undefined なら、PR-2 の「すべて外す」契約の
          // 呼び出し側から見える部分が維持される（data リスナーも呼び出し側のコールバックも無し）。ただし回収と解放の
          // ための settle リスナーは内部的に引き続き付く。
          exited = true;
          listenersDetached = true;
          abortSignal.removeEventListener('abort', abortHandler);
          // Each dispose() in its own try/catch — node-pty's IDisposable
          // contract doesn't guarantee no-throw, and we must run all
          // teardown steps even if one throws (otherwise activePtys.delete
          // / drain / resolve could be skipped and the caller would hang).
          // 各 dispose() はそれぞれ個別の try/catch で囲む — node-pty の IDisposable の契約は例外を投げないことを
          // 保証しておらず、1 つが投げてもすべての後始末の手順を実行しなければならない（そうしないと
          // activePtys.delete / 吐き出し / resolve が飛ばされ、呼び出し側が固まりうる）。
          try {
            dataDisposable.dispose();
          } catch (e) {
            debugLogger.warn(
              `dataDisposable.dispose() threw during background-promote: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          try {
            exitDisposable.dispose();
          } catch (e) {
            debugLogger.warn(
              `exitDisposable.dispose() threw during background-promote: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          try {
            // @lydell/node-pty's IPty exposes `removeListener` (Node's
            // EventEmitter API), not the modern `off` alias. Calling
            // `off` here used to throw TypeError at runtime — caught
            // and logged but the handler stayed registered, so a
            // post-promote PTY error would still run our foreground
            // handler's `throw err` and break the handoff contract.
            // @lydell/node-pty の IPty が公開しているのは（Node の EventEmitter API の）`removeListener` であって、
            // 新しい別名の `off` ではない。以前はここで `off` を呼んで実行時に TypeError が発生していた — 捕捉されて
            // ログには出たがハンドラは登録されたままで、昇格後の PTY エラーが依然としてフォアグラウンドのハンドラの
            // `throw err` を実行し、引き渡しの契約を破っていた。
            ptyProcess.removeListener('error', ptyErrorHandler);
          } catch (e) {
            debugLogger.warn(
              `ptyProcess.removeListener('error') threw during background-promote: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          if (renderTimeout) {
            clearTimeout(renderTimeout);
            renderTimeout = null;
          }
          this.activePtys.delete(ptyProcess.pid);

          // PR-2.5: re-attach minimal listeners that forward to the
          // caller's post-promote handlers. Attach BEFORE the drain so
          // late bytes the PTY emits during the drain window flow to
          // the caller instead of falling on the floor — strictly an
          // improvement; without this they'd be dropped on the way to
          // the snapshot anyway.
          //
          // PR-2.5 wave-3: capture the IDisposable
          // returned by `onData` / `onExit` and the listener function
          // we register on `'error'`, then dispose them all when
          // settle fires. node-pty's `ptyProcess` outlives the
          // post-promote handlers (the child can sit dead for
          // milliseconds before the caller's `cancelChild` finalizes
          // it), and node's EventEmitter holds refs to listener
          // closures (which in turn hold refs to `onPostData` /
          // `onPostSettle` / `promoteArtifacts`). Disposing the
          // listeners on settle releases those refs so they can be
          // GC'd without waiting for the underlying PTY to be
          // collected.
          //
          // Guard so `onSettle` fires AT MOST ONCE. Both `onExit` and
          // the post-promote `error` listener below funnel through
          // this latch — a PTY error during the read-exit race could
          // otherwise fire onSettle twice (once for the error, once
          // for the immediately-following exit) and the caller's
          // `transitionRegistry` would race itself.
          //
          // 日本語
          // PR-2.5: 呼び出し側の昇格後ハンドラへ転送する最小限のリスナーを付け直す。吐き出し（drain）の *前* に付けることで、
          // 吐き出し待ちの間に PTY が出力した遅れたバイトが捨てられずに呼び出し側へ流れる — 純粋な改善であり、
          // これが無くてもそれらはどのみちスナップショットへ向かう途中で捨てられていた。
          //
          // PR-2.5 wave-3: `onData` / `onExit` が返す IDisposable と、`'error'` に登録するリスナー関数を保持し、
          // settle の発火時にすべて破棄する。node-pty の `ptyProcess` は昇格後ハンドラより長生きし（呼び出し側の
          // `cancelChild` が確定させるまで子プロセスは数ミリ秒死んだまま残りうる）、Node の EventEmitter はリスナーの
          // クロージャへの参照を保持する（そのクロージャは `onPostData` / `onPostSettle` / `promoteArtifacts` を参照する）。
          // settle 時にリスナーを破棄すれば、それらの参照が解放され、元の PTY の回収を待たずに GC できる。
          //
          // `onSettle` が *最大 1 回* しか発火しないようにするガード。`onExit` と下の昇格後の `error` リスナーの両方が
          // このラッチを通る — そうしないと、読み取りと終了の競合中の PTY エラーで onSettle が 2 回（エラーで 1 回、
          // 直後の終了でもう 1 回）発火し、呼び出し側の `transitionRegistry` が自分自身と競合してしまう。
          let postPromoteSettleFired = false;
          let postPromoteDataDisposable: { dispose: () => void } | null = null;
          let postPromoteExitDisposable: { dispose: () => void } | null = null;
          let postPromoteErrorListener:
            | ((err: NodeJS.ErrnoException) => void)
            | null = null;
          const disposePostPromoteListeners = () => {
            if (postPromoteDataDisposable) {
              try {
                postPromoteDataDisposable.dispose();
              } catch (e) {
                debugLogger.warn(
                  `disposing post-promote data listener threw: ${e instanceof Error ? e.message : String(e)}`,
                );
              }
              postPromoteDataDisposable = null;
            }
            if (postPromoteExitDisposable) {
              try {
                postPromoteExitDisposable.dispose();
              } catch (e) {
                debugLogger.warn(
                  `disposing post-promote exit listener threw: ${e instanceof Error ? e.message : String(e)}`,
                );
              }
              postPromoteExitDisposable = null;
            }
            if (postPromoteErrorListener) {
              try {
                ptyProcess.removeListener('error', postPromoteErrorListener);
              } catch (e) {
                debugLogger.warn(
                  `removing post-promote error listener threw: ${e instanceof Error ? e.message : String(e)}`,
                );
              }
              postPromoteErrorListener = null;
            }
          };
          const firePostSettle = (info: ShellPostPromoteSettleInfo) => {
            if (postPromoteSettleFired) return;
            postPromoteSettleFired = true;
            // Dispose BEFORE invoking the caller — even if the caller
            // throws, the listeners are gone (and idempotent if we
            // come back through the error path).
            // Known limitation: node-pty may have queued onData
            // callbacks not yet delivered when onExit fires; disposing
            // the data listener here means those trailing bytes (<4KB)
            // are lost. Bounded and low severity — a setImmediate
            // delay could recover them but would complicate the
            // single-fire latch.
            //
            // 日本語
            // 呼び出し側を呼ぶ *前* に破棄する — 呼び出し側が例外を投げてもリスナーは消えている（エラー経路から
            // 再度来ても冪等）。
            // 既知の制限: onExit が発火した時点で、node-pty がまだ配送していない onData コールバックをキューに
            // 持っている可能性がある。ここで data リスナーを破棄すると、その末尾のバイト（4KB 未満）は失われる。
            // 量に上限があり重大度は低い — setImmediate で遅らせれば回収できるが、1 回限りのラッチが複雑になる。
            disposePostPromoteListeners();
            // Windows: a promoted shell can leave its ConPTY pwsh/powershell/cmd
            // process behind after it settles (microsoft/node-pty#333) — the
            // same #5873 leak as the foreground path, but the background
            // lifecycle never reaches disposeForegroundPtyResources. Reap it
            // here, shell-pid-only: the command has finished (natural exit or
            // error), so a child it intentionally detached should outlive it.
            // (Runs before the onSettle early-return so it fires even without an
            // onSettle handler.) See #5873.
            //
            // 日本語
            // Windows: 昇格したシェルは settle した後に ConPTY の pwsh / powershell / cmd プロセスを残すことがある
            // （microsoft/node-pty#333）— フォアグラウンド経路と同じ #5873 のリークだが、バックグラウンドのライフサイクルは
            // disposeForegroundPtyResources に到達しない。ここでシェルの pid だけを回収する: コマンドは終了済み（自然終了か
            // エラー）なので、意図的に切り離した子プロセスは生き残るべき。（onSettle が無くても発火するよう、onSettle の
            // 早期 return より前で実行する。）#5873 参照。
            if (
              os.platform() === 'win32' &&
              ShellExecutionService.isPtyActive(ptyProcess.pid)
            ) {
              windowsKillPid(ptyProcess.pid, false);
            }
            // ...and release node-pty's conout worker. The promote branch
            // already dropped this pid from activePtys, so the process-exit
            // cleanup() cannot reach it either — without this a backgrounded
            // command leaks the worker exactly like the foreground path did
            // (#11303). Bundled ConPTY handles the host lifecycle separately;
            // releaseConPtyHost is still required for the worker.
            //
            // 日本語
            // ……そして node-pty の conout ワーカーを解放する。昇格の分岐で既にこの pid を activePtys から外しているので、
            // プロセス終了時の cleanup() もここには届かない — これが無いと、バックグラウンド化したコマンドは
            // フォアグラウンド経路と全く同じようにワーカーをリークする（#11303）。同梱 ConPTY はホストのライフサイクルを
            // 別途扱うが、ワーカーのためには releaseConPtyHost が依然として必要。
            releaseConPtyHost(ptyProcess);
            if (!postPromote?.onSettle) return;
            try {
              postPromote.onSettle(info);
            } catch (cbErr) {
              debugLogger.warn(
                `postPromote.onSettle threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
              );
            }
          };
          if (postPromote?.onData) {
            const onPostData = postPromote.onData;
            try {
              postPromoteDataDisposable = ptyProcess.onData((data: string) => {
                try {
                  onPostData({ type: 'data', chunk: data });
                } catch (cbErr) {
                  // Caller's handler threw — don't let it crash the
                  // child's data loop. Log + drop.
                  // 呼び出し側のハンドラが例外を投げた — それで子プロセスのデータループをクラッシュさせない。ログに残して捨てる。
                  debugLogger.warn(
                    `postPromote.onData threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
                  );
                }
              });
            } catch (e) {
              debugLogger.warn(
                `re-attaching post-promote data listener threw: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          }
          // The settle path is attached UNCONDITIONALLY, unlike the onData
          // forwarding above. `firePostSettle` is the only thing that reaps a
          // promoted shell and releases its conout worker (#11303), and
          // the promote branch already dropped this pid from `activePtys`, so
          // with no listener a promote that passes no `postPromote` leaks the
          // worker for the life of the CLI and nothing left can reach them.
          //
          // Routing the no-`postPromote` promote through `firePostSettle` also
          // gives it the #5873 settle-time reap: `windowsKillPid(pid, false)`
          // (`taskkill /f /pid`) runs whenever `isPtyActive(pid)` is still
          // true, a taskkill the caller did not explicitly ask for. That is the
          // same recycle race the cancel path documents; it is pre-existing in
          // kind, and narrower than it looks. Most shipped `execute()` call
          // sites omit `postPromote`, but none of them can reach this code:
          // `performBackgroundPromote` is only entered from a
          // `{ kind: 'background' }` abort (see the abortHandler switch below),
          // and that abort's sole producer is the shell tool's Ctrl+B handler
          // firing the `promoteAbortController` it created on the foreground
          // `execute()` path (tools/shell.ts) — the one call site that also
          // passes `postPromote`. So a no-`postPromote` promote is reachable
          // only from that user-initiated foreground-to-background handoff,
          // where the settle-time reap is the intended ownership transfer
          // rather than a surprise taskkill.
          //
          // Only the *forwarding* to caller handlers stays gated:
          // `firePostSettle` early-returns on `!postPromote?.onSettle` after
          // the reap and the release, so no caller callback fires and no data
          // listener is attached when the caller did not opt in. Attaching the
          // 'error' listener unconditionally is load-bearing for a different
          // reason than the text above: node-pty routes `on('error')` to the
          // conout socket, whose own handler throws once it sees fewer than two
          // 'error' listeners (`listeners('error').length < 2`), and the
          // foreground handler was removed at promote — so without this
          // listener a post-promote socket error escapes as an
          // uncaughtException and takes the CLI down.
          //
          // 日本語
          // settle の経路は、上の onData の転送とは違って *無条件に* 付ける。昇格したシェルを回収して conout ワーカーを
          // 解放するのは `firePostSettle` だけであり（#11303）、昇格の分岐で既にこの pid を `activePtys` から外しているので、
          // リスナーが無いと `postPromote` を渡さない昇格は CLI が動いている間ずっとワーカーをリークし、もはや誰も
          // それに到達できない。
          //
          // `postPromote` 無しの昇格を `firePostSettle` に通すと、#5873 の settle 時の回収も適用される:
          // `isPtyActive(pid)` がまだ true であれば `windowsKillPid(pid, false)`（`taskkill /f /pid`）が実行される —
          // 呼び出し側が明示的には求めていない taskkill である。これはキャンセル経路で説明しているのと同じ pid 再利用の
          // 競合であり、種類としては既存のもので、見た目より範囲は狭い。出荷済みの `execute()` 呼び出し箇所の多くは
          // `postPromote` を省略しているが、どれもこのコードには到達できない: `performBackgroundPromote` に入るのは
          // `{ kind: 'background' }` の abort（下の abortHandler の switch 参照）からのみであり、その abort を生むのは
          // シェルツールの Ctrl+B ハンドラが、フォアグラウンドの `execute()` 経路（tools/shell.ts）で自ら作った
          // `promoteAbortController` を発火させる場合だけ — そこは `postPromote` も渡す唯一の呼び出し箇所である。
          // したがって `postPromote` 無しの昇格は、ユーザーが始めたフォアグラウンドからバックグラウンドへの引き渡しから
          // しか到達できず、そこでの settle 時の回収は予期せぬ taskkill ではなく意図された所有権の移転である。
          //
          // ゲートされたまま残るのは呼び出し側ハンドラへの *転送* だけ: `firePostSettle` は回収と解放の後に
          // `!postPromote?.onSettle` で早期 return するので、呼び出し側がオプトインしていなければ呼び出し側の
          // コールバックは発火せず data リスナーも付かない。'error' リスナーを無条件に付けることは、上の説明とは別の
          // 理由で不可欠である: node-pty は `on('error')` を conout ソケットへ回し、そのソケット自身のハンドラは
          // 'error' リスナーが 2 つ未満（`listeners('error').length < 2`）だと例外を投げる。そしてフォアグラウンドの
          // ハンドラは昇格時に外されている — そのため、このリスナーが無いと昇格後のソケットエラーが
          // uncaughtException として漏れ出し、CLI を落とす。
          try {
            postPromoteExitDisposable = ptyProcess.onExit(
              ({ exitCode, signal }: { exitCode: number; signal?: number }) => {
                firePostSettle({
                  exitCode,
                  signal: signal === 0 ? null : (signal ?? null),
                  endTime: Date.now(),
                });
              },
            );
          } catch (e) {
            debugLogger.warn(
              `re-attaching post-promote exit listener threw: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          try {
            postPromoteErrorListener = (err: NodeJS.ErrnoException) => {
              if (isExpectedPtyReadExitError(err)) {
                return;
              }
              firePostSettle({
                error: err,
                exitCode: null,
                signal: null,
                endTime: Date.now(),
              });
            };
            ptyProcess.on('error', postPromoteErrorListener);
          } catch (e) {
            debugLogger.warn(
              `re-attaching post-promote error listener threw: ${e instanceof Error ? e.message : String(e)}`,
            );
          }

          // Drain in-flight chain work (already-enqueued
          // headlessTerminal.write callbacks) so the snapshot reflects
          // the last batch of bytes the PTY emitted before promote.
          // Bounded by PROMOTE_DRAIN_TIMEOUT_MS so the caller's await
          // never blocks indefinitely if a write callback is stuck.
          // The drain side may reject (a prior chain item threw); swallow
          // via .catch — abort handlers run via addEventListener which
          // doesn't await our return, so a leaked rejection here would
          // become unhandled and the caller would hang waiting on resolve.
          // Race result is observed (not just discarded) so we can warn
          // when the timeout side won — without that the snapshot may be
          // truncated with no diagnostic trail.
          //
          // 日本語
          // 処理中の連鎖（キュー済みの headlessTerminal.write のコールバック）を吐き出し、昇格前に PTY が出力した
          // 最後のバイト群がスナップショットに反映されるようにする。PROMOTE_DRAIN_TIMEOUT_MS で上限を設け、
          // 書き込みコールバックが固まっても呼び出し側の await が無期限にブロックしないようにする。
          // 吐き出し側は reject しうる（以前の連鎖の項目が例外を投げた）ので .catch で握りつぶす — abort ハンドラは
          // addEventListener 経由で実行され戻り値は await されないので、ここで reject が漏れると未処理になり、
          // 呼び出し側は resolve を待って固まる。
          // race の結果は（単に捨てるのではなく）確認し、タイムアウト側が勝った場合は警告を出す — そうしないと
          // スナップショットが診断の痕跡なしに途中で切れている可能性がある。
          // 【補足】Symbol は一意な値なので、タイムアウトを他の結果と取り違えずに判別する目印（センチネル）に使える。
          const TIMEOUT_SENTINEL = Symbol('drain-timeout');
          const drain = () =>
            new Promise<void>((res) => setImmediate(res)).then(
              () => processingChain,
            );
          const winner = await Promise.race<unknown>([
            processingChain
              .then(drain)
              .then(drain)
              .catch(() => undefined),
            new Promise<symbol>((res) =>
              setTimeout(() => res(TIMEOUT_SENTINEL), PROMOTE_DRAIN_TIMEOUT_MS),
            ),
          ]);
          if (winner === TIMEOUT_SENTINEL) {
            debugLogger.warn(
              `Background-promote drain hit the ${PROMOTE_DRAIN_TIMEOUT_MS}ms ` +
                `timeout before processingChain settled. The output snapshot ` +
                `may be missing the very last batch of bytes the PTY emitted ` +
                `before promote (rawOutput in the result still has the ` +
                `bounded captured buffer the caller can re-render).`,
            );
          }

          const finalBuffer = Buffer.concat(outputChunks);
          let snapshot = '';
          try {
            // Mirror the normal exit path's snapshot logic: re-decode
            // the captured buffer with the final encoding (the streaming
            // decoder fed `headlessTerminal` from a first-chunk
            // heuristic, which can mis-detect when early output is
            // ASCII-only but later output is in a different encoding,
            // e.g. GBK). Then replay through a fresh terminal so ANSI
            // sequences land at the right cursor position. Falling back
            // to `serializeTerminalToText(headlessTerminal)` would risk
            // mojibake on the promoted snapshot that the normal exit
            // path doesn't produce.
            //
            // 日本語
            // 通常の終了経路のスナップショット処理と同じにする: 取得済みバッファを最終的なエンコーディングでデコードし直す
            // （ストリーミング用デコーダは最初のチャンクによる推定で `headlessTerminal` に流しており、序盤の出力が
            // ASCII のみで後の出力が別のエンコーディング（例: GBK）の場合に誤検出しうる）。その後、新しい端末で
            // リプレイして ANSI シーケンスが正しいカーソル位置に反映されるようにする。
            // `serializeTerminalToText(headlessTerminal)` にフォールバックすると、通常の終了経路では起きない文字化けが
            // 昇格時のスナップショットに生じる恐れがある。
            if (isStreamingRawContent) {
              const finalEncoding = getCachedEncodingForBuffer(finalBuffer);
              const decodedOutput = new TextDecoder(finalEncoding).decode(
                finalBuffer,
              );
              snapshot = await replayTerminalOutput(
                decodedOutput,
                cols,
                rows,
                Terminal,
              );
            } else {
              snapshot = serializeTerminalToText(headlessTerminal) ?? '';
            }
          } catch (serErr) {
            // Best-effort snapshot — re-decode + replay may fail (encoding
            // detection error, terminal write throw, etc.). Empty snapshot
            // is acceptable since the caller has rawOutput, but log so
            // the failure leaves a diagnostic trail (otherwise an empty
            // `output` is indistinguishable from "command produced no
            // output"). Fall back to the bounded captured buffer so the
            // snapshot cannot exceed maxBufferedOutputBytes.
            //
            // 日本語
            // スナップショットは最善努力 — デコードし直し＋リプレイは失敗しうる（エンコーディング検出のエラー、
            // 端末への書き込みの例外など）。呼び出し側には rawOutput があるので空のスナップショットは許容できるが、
            // 失敗の痕跡が残るようログを出す（そうしないと空の `output` は「コマンドが何も出力しなかった」と区別できない）。
            // スナップショットが maxBufferedOutputBytes を超えないよう、上限付きで取得したバッファにフォールバックする。
            debugLogger.warn(
              `Background-promote snapshot replay failed: ${serErr instanceof Error ? serErr.message : String(serErr)}. ` +
                `Falling back to bounded raw buffer decode; if that also fails, output stays empty.`,
            );
            try {
              snapshot = decodeBufferedOutput(finalBuffer);
            } catch {
              // Both paths failed — leave snapshot empty.
              // どちらの経路も失敗した — スナップショットは空のままにする。
            }
          }
          snapshot = appendOutputCaptureLimitNotice(
            snapshot,
            outputCaptureLimitExceeded,
            totalBytesReceived,
            maxBufferedOutputBytes,
          );
          try {
            resolve({
              rawOutput: finalBuffer,
              output: snapshot,
              exitCode: null,
              signal: null,
              error: null,
              // See childProcessFallback for the full rationale — promoted
              // results are NOT user-cancellations, so callers' `if
              // (result.aborted)` branches must NOT trigger.
              // 詳しい理由は childProcessFallback を参照 — 昇格した結果はユーザーによるキャンセルでは *ない* ので、
              // 呼び出し側の `if (result.aborted)` 分岐を発動させてはならない。
              aborted: false,
              promoted: true,
              outputCaptureLimitExceeded,
              pid: ptyProcess.pid,
              executionMethod: ptyInfo?.name ?? 'node-pty',
            });
          } finally {
            try {
              queryResponseDisposable?.dispose();
            } catch (e) {
              debugLogger.warn(
                `queryResponseDisposable.dispose() threw during background-promote cleanup: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
            try {
              headlessTerminal.dispose();
            } catch (e) {
              debugLogger.warn(
                `headlessTerminal.dispose() threw during background-promote cleanup: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          }
        };

        // 【補足】キャンセル時の kill 処理（PTY 経路）。Windows は同期の taskkill /t でツリーを kill してから
        // ptyProcess.kill() で ConPTY ホストを壊す。POSIX はフロー制御の一時停止を解除してから
        // プロセスグループに SIGTERM → 待機 → SIGKILL を送る。
        const performCancelKill = async (): Promise<void> => {
          if (!ptyProcess.pid || exited) return;
          // Record that a cancel — not a natural exit — drove this teardown, so
          // the finalizer reap tree-kills. Guarded by `exited` above, so a late
          // abort after a normal exit returns early and never sets this.
          // 自然終了ではなくキャンセルによってこの後始末が始まったことを記録し、終了処理の回収がツリーごと kill するように
          // する。上の `exited` でガードされているので、正常終了の後に遅れて届いた abort は早期 return し、これを設定しない。
          cancelKillDispatched = true;
          if (os.platform() === 'win32') {
            // Tree-kill SYNCHRONOUSLY (spawnSync, like windowsStrategy.killPty):
            // taskkill must enumerate and kill the process tree BEFORE
            // ptyProcess.kill() below fires ClosePseudoConsole — an async
            // taskkill could still be launching when the resulting CTRL_CLOSE
            // exit orphans the descendants, leaking them (the #5873 leak on the
            // cancel path). ptyProcess.kill() alone doesn't tree-kill under
            // ConPTY (microsoft/node-pty#333).
            //
            // 日本語
            // ツリー kill は *同期的に* 行う（windowsStrategy.killPty と同様に spawnSync で）: 下の ptyProcess.kill() が
            // ClosePseudoConsole を発火させる *前* に、taskkill がプロセスツリーを列挙して kill し終えていなければならない —
            // 非同期の taskkill だと、その結果の CTRL_CLOSE による終了で子孫が孤児になった時点でまだ起動中かもしれず、
            // 子孫がリークする（キャンセル経路での #5873 のリーク）。ConPTY では ptyProcess.kill() だけではツリー kill に
            // ならない（microsoft/node-pty#333）。
            try {
              const r = spawnSync(
                WINDOWS_TASKKILL,
                ['/f', '/t', '/pid', ptyProcess.pid.toString()],
                WINDOWS_TASKKILL_OPTIONS,
              );
              if (r.error || (typeof r.status === 'number' && r.status !== 0)) {
                debugLogger.warn(
                  `performCancelKill: taskkill failed for pid ${ptyProcess.pid}: ${r.error?.message ?? `exit ${r.status}`}`,
                );
              }
            } catch (e) {
              debugLogger.warn(
                `performCancelKill: taskkill spawn threw for pid ${ptyProcess.pid}: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
            // Then tear down the ConPTY host so onExit fires and the cancel
            // resolves even if taskkill couldn't kill the tree. Harmless once
            // the tree is already dead. Mirrors the POSIX branch's kill fallback.
            //
            // kill() is right *here* — unlike on the healthy path — as the
            // fallback for a taskkill that never launched: the shell is then
            // genuinely still running, so node-pty's console-process-list
            // lookup resolves for real. When the taskkill above did land, the
            // shell is already dead by the time kill() runs and the lookup
            // takes node-pty's 5 s `[innerPid]` fallback instead
            // (windowsPtyAgent._getConsoleProcessList has only a message
            // listener plus that timeout), so the #6067 collateral-kill mode is
            // still reachable on this path. That is tracked separately and
            // deliberately out of scope here — do not read this call as
            // evidence the shell is alive. Record the release when it actually
            // ran so the finalizer's releaseConPtyHost does not close the same
            // pseudo-console twice: while the shell is alive, native PtyKill
            // closes the HPCON but leaves the baton in its handle list, so a
            // second close is a double-free. See #11303.
            //
            // 日本語
            // 続いて ConPTY ホストを壊し、taskkill がツリーを kill できなかった場合でも onExit が発火してキャンセルが
            // 完了するようにする。ツリーが既に死んでいれば無害。POSIX 分岐の kill のフォールバックと同じ方針。
            //
            // kill() を呼ぶのは *ここ* が正しい — 健全な経路とは違い — 起動しなかった taskkill のフォールバックとして:
            // その場合シェルは本当にまだ動いているので、node-pty のコンソールプロセス一覧の取得が実際に解決する。
            // 上の taskkill が効いた場合は、kill() の実行時点でシェルは既に死んでおり、一覧の取得は node-pty の
            // 5 秒の `[innerPid]` フォールバックになる（windowsPtyAgent._getConsoleProcessList にはメッセージリスナーと
            // そのタイムアウトしか無い）ので、#6067 の巻き添え kill はこの経路でも依然として起こりうる。これは別途追跡しており
            // 意図的にここでは範囲外 — この呼び出しをシェルが生きている証拠と読まないこと。解放が実際に行われたときに
            // 記録し、終了処理の releaseConPtyHost が同じ疑似コンソールを 2 回閉じないようにする: シェルが生きている間、
            // ネイティブの PtyKill は HPCON を閉じるがバトンはハンドル一覧に残すので、2 回目の close は二重解放になる。#11303 参照。
            try {
              ptyProcess.kill();
              // `WindowsTerminal.kill()` routes its whole teardown through
              // `_deferNoArgs`, which QUEUES it until the terminal is ready —
              // and `_isReady` flips only inside the conout socket's first
              // 'data' callback. A cancel that lands before the shell's first
              // output byte (Esc during pwsh startup, `timeout /t 30 >nul`)
              // therefore queues a teardown that may never run, so noting a
              // release there would permanently suppress the finalizer's
              // releaseConPtyHost and leak the conout worker — the one resource
              // this path can still release. Reading the optional `_isReady`
              // degrades to the previous behavior if the field is ever renamed
              // (undefined !== false).
              //
              // 日本語
              // `WindowsTerminal.kill()` は後始末全体を `_deferNoArgs` 経由で行い、端末の準備ができるまでそれを *キューに入れる* —
              // そして `_isReady` は conout ソケットの最初の 'data' コールバックの中でしか切り替わらない。シェルの最初の出力バイトより
              // 前に届いたキャンセル（pwsh 起動中の Esc、`timeout /t 30 >nul`）は、二度と実行されないかもしれない後始末を
              // キューに入れることになるので、そこで解放を記録すると終了処理の releaseConPtyHost を恒久的に抑止して conout
              // ワーカーをリークさせる — この経路でまだ解放できる唯一のリソースなのに。任意フィールド `_isReady` を読む形にしており、
              // フィールド名が将来変わっても以前の挙動に退化するだけで済む（undefined !== false）。
              if ((ptyProcess as { _isReady?: boolean })._isReady !== false) {
                noteConPtyHostReleased(ptyProcess);
              }
            } catch {
              // already gone — kill() threw, so nothing was torn down and the
              // finalizer's release must still run.
              // 既に終了している — kill() が例外を投げたので何も破棄されておらず、終了処理での解放は依然として必要。
            }
          } else {
            try {
              // A flow-control pause (XOFF) can leave the master unread; on
              // macOS a child killed with output undrained only finishes
              // exiting once the master is read again, so `exited` would
              // never flip. Resume first — a no-op when not paused.
              // フロー制御による一時停止（XOFF）でマスター側が読まれないままになることがある。macOS では、出力が
              // 吐き出されないまま kill された子プロセスは、マスター側が再び読まれて初めて終了を完了するので、`exited` が
              // 切り替わらなくなる。まず resume する — 一時停止していなければ何もしない。
              ptyProcess.resume();
            } catch {
              // Best effort: the kill below must still run.
              // 最善努力: 下の kill は必ず実行しなければならない。
            }
            try {
              // Send SIGTERM first to allow graceful shutdown
              // まず SIGTERM を送り、正常な終了処理の機会を与える
              process.kill(-ptyProcess.pid, 'SIGTERM');
              await new Promise((res) => setTimeout(res, SIGKILL_TIMEOUT_MS));
              if (!exited) {
                // Escalate to SIGKILL if still running
                // まだ動いていれば SIGKILL に格上げする
                process.kill(-ptyProcess.pid, 'SIGKILL');
              }
            } catch (_e) {
              // Fallback to killing just the process if the group kill fails
              // グループへの kill に失敗した場合は、そのプロセスだけを kill するフォールバック
              if (!exited) {
                ptyProcess.kill();
              }
            }
          }
        };

        const abortHandler = async () => {
          // Switch on the discriminated `kind` so any future
          // ShellAbortReason variant fails the type-check at the
          // `never` default rather than silently falling through to the
          // kill path (review feedback — earlier if-else form would have
          // silently killed for e.g. a future `{ kind: 'suspend' }`).
          // 判別子 `kind` で switch することで、将来 ShellAbortReason に変種が増えたときに、黙って kill 経路に
          // 落ちるのではなく `never` の default で型検査が失敗するようにする（レビューでの指摘 — 以前の if-else 形式では、
          // 例えば将来の `{ kind: 'suspend' }` でも黙って kill していた）。
          const kind = getShellAbortReasonKind(abortSignal.reason);
          switch (kind) {
            case 'background':
              await performBackgroundPromote();
              return;
            case 'cancel':
              await performCancelKill();
              return;
            default: {
              // Unreachable at runtime: getShellAbortReasonKind whitelists
              // the return to the union members, so this branch only
              // exists to force a TS error if the `ShellAbortReason` union
              // ever gains a new variant — that error directs the
              // developer to (1) extend the helper's whitelist and
              // (2) add a `case` here. Without this exhaustiveness check
              // the helper's whitelist and the switch could drift apart
              // silently when the union grows.
              //
              // 日本語
              // 実行時には到達しない: getShellAbortReasonKind は戻り値をユニオンのメンバーにホワイトリストで限定するので、
              // この分岐は `ShellAbortReason` ユニオンに新しい変種が増えたときに TS エラーを強制するためだけに存在する —
              // そのエラーが開発者に (1) ヘルパーのホワイトリストの拡張と (2) ここへの `case` の追加を促す。この網羅性
              // チェックが無いと、ユニオンが増えたときにヘルパーのホワイトリストと switch が黙ってずれていく。
              const _exhaustive: never = kind;
              await performCancelKill();
              return _exhaustive;
            }
          }
        };

        abortSignal.addEventListener('abort', abortHandler, { once: true });
      });

      return {
        pid: ptyProcess.pid,
        result: result.catch((error: unknown) => {
          // An initialization exception can occur after spawn. Kill that process;
          // the caller must never retry it through another transport.
          // spawn の後で初期化中の例外が起こりうる。そのプロセスは kill する。呼び出し側は決して別の方式（transport）で
          // 再試行してはならない（同じコマンドが二重に実行されるため）。
          try {
            if (os.platform() === 'win32') ptyProcess.kill();
            else process.kill(-ptyProcess.pid, 'SIGKILL');
          } catch {
            /* Process may already have exited. */
            // プロセスは既に終了している可能性がある。
          }
          this.activePtys.get(ptyProcess.pid)?.headlessTerminal.dispose();
          this.activePtys.delete(ptyProcess.pid);
          throw error;
        }),
      };
    } catch (e) {
      const error = e as Error;
      if (!ptySpawned && getErrnoCode(error) === 'QWEN_PTY_ACTIVE_LIMIT') {
        // Capacity refusal did not run a command. Keep the failure explicit,
        // with no native status, and never bypass the cap via fallback.
        // 容量（同時 PTY 数の上限）による拒否ではコマンドは実行されていない。失敗は明示的なままにし、ネイティブの
        // 終了状態は持たせず、フォールバックで上限を迂回することは決してしない。
        return {
          pid: undefined,
          result: Promise.resolve({
            error,
            rawOutput: Buffer.from(''),
            output: '',
            exitCode: null,
            signal: null,
            aborted: false,
            pid: undefined,
            executionMethod: 'none',
          }),
        };
      }
      if (!ptySpawned && useBundledConpty) {
        // The bundled ConPTY backend (useConptyDll above) adds throw sites
        // node-pty reaches synchronously out of spawn — the conpty.dll it
        // ships being missing or unloadable among them — and none of those
        // messages contain `posix_spawnp failed`. Resolving below would report
        // exitCode 1 with empty output and skip the child_process fallback
        // that execute() already has for a PTY that cannot start, so rethrow
        // into it. Nothing was spawned, so the command cannot run twice. The
        // sandbox warning below does not apply here: this is not a sandbox
        // restriction, and it must not be worded as one.
        //
        // 日本語
        // 同梱 ConPTY バックエンド（上の useConptyDll）は、node-pty が spawn から同期的に到達する例外の発生箇所を増やす —
        // 同梱の conpty.dll が見つからない・読み込めないことなど — そしてそれらのメッセージはどれも `posix_spawnp failed` を
        // 含まない。下で resolve すると exitCode 1・空の出力として報告し、起動できない PTY のために execute() が既に持っている
        // child_process フォールバックを飛ばしてしまうので、再 throw してそちらへ渡す。何も起動していないので、コマンドが
        // 二重に実行されることはない。下のサンドボックスの警告はここには当てはまらない: これはサンドボックスの制限ではなく、
        // そのような文言にしてはならない。
        debugLogger.warn(
          `Windows PTY spawn failed, falling back to child_process: ${
            error instanceof Error ? error.message : String(e)
          }`,
        );
        throw e;
      }
      // 【補足】サンドボックスの制限等で PTY の起動（posix_spawnp）が失敗した場合は、警告を出力に流してから
      // 再 throw し、executeInternal の catch で child_process 経路へフォールバックさせる。
      // それ以外（PTY 起動後の失敗など）は二重実行を避けるため、フォールバックせずエラー結果を返す。
      if (!ptySpawned && error.message.includes('posix_spawnp failed')) {
        onOutputEvent({
          type: 'data',
          chunk:
            '[WARNING] PTY execution failed, falling back to child_process. This may be due to sandbox restrictions.\n',
        });
        throw e;
      } else {
        return {
          pid: undefined,
          result: Promise.resolve({
            error,
            rawOutput: Buffer.from(''),
            output: '',
            exitCode: 1,
            signal: null,
            aborted: false,
            pid: undefined,
            executionMethod: 'none',
          }),
        };
      }
    }
  }

  /**
   * Writes a string to the pseudo-terminal (PTY) of a running process.
   *
   * @param pid The process ID of the target PTY.
   * @param input The string to write to the terminal.
   *
   * 日本語
   * 実行中のプロセスの疑似端末（PTY）に文字列を書き込む（キー入力の転送）。
   * - pid: 対象 PTY のプロセス ID。
   * - input: 端末に書き込む文字列。
   * 【補足】packages/cli/src/ui/components/ShellInputPrompt.tsx や packages/cli/src/ui/opentui/live-turn.ts から、
   * ユーザーのキー入力を渡すために呼ばれる。
   */
  static writeToPty(pid: number, input: string): void {
    if (!this.isPtyActive(pid)) {
      return;
    }

    const activePty = this.activePtys.get(pid);
    if (activePty) {
      activePty.ptyProcess.write(input);
    }
  }

  // 【補足】指定 PID のプロセスが生きているかを返す（PTY の管理集合に居るかではなく OS 上の生存確認）。
  static isPtyActive(pid: number): boolean {
    try {
      // process.kill with signal 0 is a way to check for the existence of a process.
      // It doesn't actually send a signal.
      // シグナル 0 の process.kill はプロセスの存在を確認する方法で、実際にはシグナルを送らない。
      return process.kill(pid, 0);
    } catch (_) {
      return false;
    }
  }

  /**
   * Resizes the pseudo-terminal (PTY) of a running process.
   *
   * @param pid The process ID of the target PTY.
   * @param cols The new number of columns.
   * @param rows The new number of rows.
   *
   * 日本語
   * 実行中のプロセスの疑似端末（PTY）のサイズを変更する。
   * - pid: 対象 PTY のプロセス ID。
   * - cols: 新しい列数。
   * - rows: 新しい行数。
   * 【補足】PTY 本体とヘッドレス端末の両方をリサイズする（UI の端末サイズ変更に追従するため）。
   */
  static resizePty(pid: number, cols: number, rows: number): void {
    if (!this.isPtyActive(pid)) {
      return;
    }

    const activePty = this.activePtys.get(pid);
    if (activePty) {
      try {
        activePty.ptyProcess.resize(cols, rows);
        activePty.headlessTerminal.resize(cols, rows);
      } catch (e) {
        // Ignore errors if the pty has already exited, which can happen
        // due to a race condition between the exit event and this call.
        // - ESRCH: No such process (process no longer exists)
        // - EBADF: Bad file descriptor (PTY fd closed, e.g., "ioctl(2) failed, EBADF")
        //
        // 日本語
        // PTY が既に終了している場合のエラーは無視する。これは exit イベントとこの呼び出しの競合で起こりうる。
        // - ESRCH: そのようなプロセスは無い（プロセスがもう存在しない）
        // - EBADF: 不正なファイルディスクリプタ（PTY の fd が閉じられた。例: "ioctl(2) failed, EBADF"）
        if (isExpectedPtyExitRaceError(e)) {
          // ignore
          // 無視する
        } else {
          throw e;
        }
      }
    }
  }

  /**
   * Scrolls the pseudo-terminal (PTY) of a running process.
   *
   * @param pid The process ID of the target PTY.
   * @param lines The number of lines to scroll.
   *
   * 日本語
   * 実行中のプロセスの疑似端末（PTY）の表示をスクロールする。
   * - pid: 対象 PTY のプロセス ID。
   * - lines: スクロールする行数。
   * 【補足】スクロールするのはヘッドレス端末の表示位置のみ（プロセスには何も送らない）。
   */
  static scrollPty(pid: number, lines: number): void {
    if (!this.isPtyActive(pid)) {
      return;
    }

    const activePty = this.activePtys.get(pid);
    if (activePty) {
      try {
        activePty.headlessTerminal.scrollLines(lines);
        if (activePty.headlessTerminal.buffer.active.viewportY < 0) {
          activePty.headlessTerminal.scrollToTop();
        }
      } catch (e) {
        // Ignore errors if the pty has already exited, which can happen
        // due to a race condition between the exit event and this call.
        // - ESRCH: No such process (process no longer exists)
        // - EBADF: Bad file descriptor (PTY fd closed, e.g., "ioctl(2) failed, EBADF")
        //
        // 日本語
        // PTY が既に終了している場合のエラーは無視する。これは exit イベントとこの呼び出しの競合で起こりうる。
        // - ESRCH: そのようなプロセスは無い（プロセスがもう存在しない）
        // - EBADF: 不正なファイルディスクリプタ（PTY の fd が閉じられた。例: "ioctl(2) failed, EBADF"）
        if (isExpectedPtyExitRaceError(e)) {
          // ignore
          // 無視する
        } else {
          throw e;
        }
      }
    }
  }
}
