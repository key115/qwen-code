/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tracks background shell processes spawned via the `shell` tool with
 * `is_background: true`. Each entry holds the metadata that the agent,
 * the `/tasks` slash command, and the interactive Background tasks
 * dialog use to query, observe, or terminate a running background
 * shell.
 *
 * State machine: register → running → { completed | failed | cancelled }.
 * Transitions out of running are one-shot: complete/fail/cancel become
 * no-ops once the entry has settled. This prevents late callbacks (e.g. a
 * process that exits during cancellation) from clobbering the terminal
 * status.
 *
 * 日本語
 * `shell` ツールで `is_background: true` として起動したバックグラウンドシェルプロセスを追跡する。
 * 各エントリは、エージェント、`/tasks` スラッシュコマンド、対話型の「Background tasks」ダイアログが、
 * 実行中のバックグラウンドシェルを照会・監視・終了するために使うメタデータを保持する。
 *
 * 状態遷移: register（登録）→ running → { completed | failed | cancelled }。
 * running からの遷移は一度きり: エントリが確定（settle）した後の complete/fail/cancel は何もしない。
 * これにより、遅れて届くコールバック（例: キャンセル処理中に終了したプロセス）が最終状態を上書きするのを防ぐ。
 *
 * 【補足】このファイルの役割（補足）: Config（packages/core/src/config/config.ts）が 1 インスタンスを保持し、
 * getBackgroundShellRegistry() で公開する。主な利用箇所:
 * - packages/core/src/tools/shell.ts: register / complete / fail / cancel（プロセスの起動と終了の反映）。
 * - packages/core/src/tools/task-stop.ts、packages/cli/src/ui/contexts/BackgroundTaskViewContext.tsx: requestCancel。
 * - packages/core/src/services/local-execution-environment.ts、packages/cli/src/ui/commands/clearCommand.ts: abortAll。
 * 終了時には <task-notification> XML を生成して通知コールバックに渡し、モデルへの次のターンの入力に差し込ませる。
 * また出力ファイルの隣に状態ファイル（*.status、JSON）を書き、モデルがシェルの生死をファイルから確認できるようにする。
 */

import * as fs from 'node:fs';

import type { TaskBase, TaskRegistration } from '../agents/tasks/types.js';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import {
  isBidiControlChar,
  stripDisplayControlChars,
  truncateNotificationLabel,
} from '../utils/terminalSafe.js';
import { escapeXml } from '../utils/xml.js';

const debugLogger = createDebugLogger('BACKGROUND_SHELLS');
// 【補足】モデル向け通知に載せるコマンド文字列の最大長と、出力末尾（tail）として読む最大バイト数。
const MAX_NOTIFICATION_MODEL_COMMAND_LENGTH = 500;
export const MAX_NOTIFICATION_OUTPUT_TAIL_BYTES = 8192;

// 【補足】出力テキストから制御文字を取り除く（タブ・LF・CR は残す）。C0 制御文字（0x00–0x1F）、
// C1 制御文字（0x80–0x9F）、双方向（bidi）制御文字を除去する。ESC（0x1B）が消えるので ANSI エスケープシーケンスは
// 端末制御として働かなくなり、テキストの見た目を偽装する bidi 文字も通知経由でモデルや画面に入り込まない。
function stripOutputControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += text[i];
      continue;
    }
    if (code < 0x20) continue;
    if (code >= 0x80 && code <= 0x9f) continue;
    // Same bidi set as the shared display helper, in its own loop only
    // because the tail must keep \n and \r, which that helper strips.
    // 共通の表示用ヘルパーと同じ bidi 文字集合。専用ループにしているのは、tail では \n と \r を残す必要があり、
    // あのヘルパーはそれらも除去してしまうからにすぎない。
    if (isBidiControlChar(code)) continue;
    out += text[i];
  }
  return out;
}

// 【補足】出力末尾の読み取り結果を表すユニオン型。{ text, truncated }=成功、{ error }=読み取り失敗、
// undefined=表示できるテキストが無い。共通の種別タグは持たないので、呼び出し側は `'error' in tail` のような
// in 演算子で分岐する（TypeScript は in による型の絞り込みを理解する）。
export type BackgroundShellOutputTail =
  | { text: string; truncated: boolean }
  | { error: string }
  | undefined;

/**
 * Reads the last {@link MAX_NOTIFICATION_OUTPUT_TAIL_BYTES} bytes of a
 * background shell's captured stdout/stderr.
 *
 * The completion notification uses this to show the model what the shell
 * printed; the daemon's shell-task detail route reads the same tail so the
 * user sees the same bytes. `undefined` means no displayable text (an empty
 * or non-regular file, or a tail containing only stripped control characters
 * and trailing whitespace). `{ error }` means the read failed, including a
 * missing file.
 *
 * 日本語
 * バックグラウンドシェルが捕捉した stdout/stderr の最後の {@link MAX_NOTIFICATION_OUTPUT_TAIL_BYTES} バイトを読む。
 *
 * 完了通知はこれを使ってシェルが何を出力したかをモデルに見せる。デーモンのシェルタスク詳細ルートも同じ末尾を読むので、
 * ユーザーも同じバイト列を目にする。`undefined` は表示可能なテキストが無いこと（空ファイル・通常ファイル以外、
 * または除去された制御文字と末尾の空白しか含まない末尾）を意味する。`{ error }` は読み取り失敗（ファイルが無い場合を含む）を意味する。
 */
export function readBackgroundShellOutputTail(
  outputFile: string,
): BackgroundShellOutputTail {
  let fd: number | undefined;
  try {
    // O_NOFOLLOW (or the compensating identity check where the flag does
    // not exist, e.g. Windows) refuses a symlink planted over the output
    // file, so the tail can never be read through it (#8227).
    // O_NOFOLLOW（そのフラグが無い Windows 等では代わりの同一性チェック）により、出力ファイルの位置に
    // 仕掛けられたシンボリックリンクを拒否するので、リンク経由で末尾を読まされることは決してない（#8227）。
    fd = openSyncNoFollow(outputFile);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return undefined;

    const length = Math.min(stat.size, MAX_NOTIFICATION_OUTPUT_TAIL_BYTES);
    const start = stat.size - length;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);

    // When the read offset lands mid-codepoint (truncated read), skip
    // leading UTF-8 continuation bytes to avoid U+FFFD replacement chars.
    // 読み取り開始位置が文字（コードポイント）の途中に来た場合（途中から読んだ場合）、先頭の UTF-8 継続バイトを
    // 読み飛ばして U+FFFD（置換文字）が出ないようにする。
    // 【補足】UTF-8 の継続バイトは上位 2 ビットが 10（& 0xc0 === 0x80）。
    let sliceOffset = 0;
    if (start > 0) {
      while (
        sliceOffset < bytesRead &&
        (buffer[sliceOffset]! & 0xc0) === 0x80
      ) {
        sliceOffset++;
      }
    }

    const text = stripOutputControlChars(
      buffer.subarray(sliceOffset, bytesRead).toString('utf8'),
    ).trimEnd();

    if (!text) return undefined;
    return {
      text,
      truncated: start > 0,
    };
  } catch (error) {
    debugLogger.warn(`Failed to read shell output tail:`, error);
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best effort */
        /* ベストエフォート（失敗しても無視） */
      }
    }
  }
}

// 【補足】モデル向けにコマンド文字列を表示用制御文字除去のうえ 500 文字までに切り詰め、切り詰めたかどうかも返す。
function truncateCommandForModel(command: string): {
  text: string;
  truncated: boolean;
} {
  const sanitized = stripDisplayControlChars(command);
  if (sanitized.length <= MAX_NOTIFICATION_MODEL_COMMAND_LENGTH) {
    return {
      text: sanitized,
      truncated: false,
    };
  }

  return {
    text: sanitized.slice(0, MAX_NOTIFICATION_MODEL_COMMAND_LENGTH - 3) + '...',
    truncated: true,
  };
}

/**
 * Cap on how many terminal (completed/failed/cancelled) entries the
 * registry retains. Without this cap, every short-lived background
 * shell leaves a row in the Background tasks dialog and pill forever,
 * crowding out the running entries the user actually opened the dialog
 * to find. Mirrors the rationale + retention pattern in
 * `MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS`.
 *
 * Sized lower than the monitor cap because shells are user-initiated
 * (a session typically has tens, not hundreds) and the dialog-side
 * cost of a stale shell row is higher — each one has a long `command`
 * label, so they push newer entries out of the visible window faster
 * than monitor rows would.
 *
 * 日本語
 * レジストリが保持する終了済み（completed/failed/cancelled）エントリ数の上限。この上限が無いと、短命な
 * バックグラウンドシェルが毎回 Background tasks ダイアログとピル（小さな表示部品）に永遠に行を残し、ユーザーが
 * 本当に探したい実行中エントリが埋もれてしまう。`MonitorRegistry.MAX_RETAINED_TERMINAL_MONITORS` と同じ理由・
 * 保持パターンに倣っている。
 *
 * モニターの上限より小さくしているのは、シェルはユーザー起点で（1 セッションでせいぜい数十で、数百にはならない）、
 * 古いシェル行のダイアログ上のコストが高いため — 各行に長い `command` ラベルがあるので、モニター行よりも速く
 * 新しいエントリを表示範囲から押し出してしまう。
 */
export const MAX_RETAINED_TERMINAL_SHELLS = 32;

export type BackgroundShellStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * Shell kind of `TaskState`. Tracks one managed background shell — a
 * spawned child process whose stdout/stderr is captured to `outputFile`
 * and whose lifecycle is observable through this registry.
 *
 * 日本語
 * `TaskState` のシェル種別。管理対象のバックグラウンドシェル 1 つ — stdout/stderr を `outputFile` に捕捉し、
 * ライフサイクルをこのレジストリで観測できる起動済み子プロセス — を追跡する。
 * 【補足】TaskBase（packages/core/src/agents/tasks/types.ts）を extends し、id・kind・startTime・endTime・
 * abortController・notified などの共通フィールドを継承している（サブエージェントやモニターと同じ枠組み）。
 */
export interface ShellTask extends TaskBase {
  kind: 'shell';
  /**
   * Turn that registered this shell, captured once at `register()` time.
   * The Web Shell session only delivers a queued notification into the turn
   * it belongs to, so stamping the registering turn is what lets a shell
   * that settles mid-turn surface mid-turn instead of waiting for the turn
   * to end. Absent for shells registered with no turn context.
   *
   * 日本語
   * このシェルを登録したターン。`register()` 時に 1 回だけ取得する。Web Shell セッションはキューに溜まった通知を
   * それが属するターンにしか配信しないため、登録したターンを刻んでおくことで、ターンの途中で確定したシェルを
   * ターン終了を待たずにその場で表に出せる。ターンのコンテキスト無しで登録されたシェルでは存在しない。
   */
  sourceTurnId?: string;
  /**
   * @deprecated Read `id` instead; kept as a synonym during the back-compat
   * window. Always equals `id`.
   * （非推奨: 代わりに `id` を読むこと。後方互換期間中の同義フィールドとして残しており、常に `id` と等しい。）
   */
  shellId: string;
  /** The user-supplied command, after any pre-processing the tool applies. （ユーザー指定のコマンド。ツールによる前処理を適用した後のもの） */
  command: string;
  /** Working directory the process was spawned in. （プロセスを起動した作業ディレクトリ） */
  cwd: string;
  /** OS pid once spawned; absent if registration happens before spawn. （起動後の OS の PID。起動前に登録された場合は無い） */
  pid?: number;
  status: BackgroundShellStatus;
  /** Exit code on `completed`. （`completed` 時の終了コード） */
  exitCode?: number;
  /** Error message on `failed`. （`failed` 時のエラーメッセージ） */
  error?: string;
  /**
   * @deprecated Use `outputFile`. Kept as a synonym during the back-compat
   * window; always equals `outputFile`.
   * （非推奨: `outputFile` を使うこと。後方互換期間中の同義フィールドで、常に `outputFile` と等しい。）
   */
  outputPath: string;
}

/**
 * @deprecated Renamed to `ShellTask`. Kept as a one-release type alias for
 * external SDK consumers; will be removed in the release after PR 2 lands.
 * （非推奨: `ShellTask` に改名済み。外部 SDK 利用者向けに 1 リリース分だけ型エイリアスとして残しており、
 * PR 2 が取り込まれた次のリリースで削除される。）
 */
export type BackgroundShellEntry = ShellTask;

/**
 * Shape callers pass to {@link BackgroundShellRegistry.register}; the
 * registry derives the shared `TaskBase` envelope (`id`, `kind`,
 * `outputOffset`, `notified`) from these and additionally:
 *   - aliases the legacy `outputPath` to `outputFile` (asymmetric vs.
 *     `AgentTaskRegistration` / `MonitorTaskRegistration`, which require
 *     callers to pass `outputFile` directly — this is a one-release
 *     transitional concession until `outputPath` is removed)
 *   - synthesizes `description` from `command` (shells have no separate
 *     human label).
 *
 * 日本語
 * 呼び出し元が {@link BackgroundShellRegistry.register} に渡す形。レジストリはこれから共通の `TaskBase` の外枠
 * （`id`、`kind`、`outputOffset`、`notified`）を導出し、さらに:
 *   - 旧来の `outputPath` を `outputFile` の別名として設定する（`AgentTaskRegistration` /
 *     `MonitorTaskRegistration` は呼び出し元に `outputFile` を直接渡させるので非対称 — `outputPath` が
 *     削除されるまでの 1 リリース限りの移行措置）
 *   - `command` から `description` を合成する（シェルには別の人間向けラベルが無い）。
 * 【補足】Omit<T, K> は T から K のプロパティを除いた型を作るユーティリティ型。
 */
export type ShellTaskRegistration = Omit<
  TaskRegistration<ShellTask>,
  'description' | 'outputFile'
>;

/**
 * Derives the status sidecar path from an entry's output path:
 * `shell-<id>.output` → `shell-<id>.status`. Falls back to appending
 * `.status` for paths without the canonical suffix so the two files
 * always sit next to each other (same directory, same auto-allow rules).
 *
 * 日本語
 * エントリの出力パスから状態サイドカー（付随ファイル）のパスを導出する: `shell-<id>.output` → `shell-<id>.status`。
 * 正規の接尾辞を持たないパスには `.status` を付け足すフォールバックにして、2 つのファイルが常に隣り合う
 * （同じディレクトリ、同じ自動許可ルール）ようにする。
 */
export function statusFilePathFor(outputFile: string): string {
  return outputFile.endsWith('.output')
    ? `${outputFile.slice(0, -'.output'.length)}.status`
    : `${outputFile}.status`;
}

/** Fires when a new entry is registered. （新しいエントリが登録されたときに発火する） */
export type BackgroundShellRegisterCallback = (entry: ShellTask) => void;

// 【補足】通知コールバックに渡すメタデータ。todoWorkChainId / sourceTurnId は通知をどの作業チェーン・ターンに
// 届けるかの判断に使われる。
export interface ShellNotificationMeta {
  shellId: string;
  status: BackgroundShellStatus;
  exitCode?: number;
  todoWorkChainId?: string;
  sourceTurnId?: string;
}

// 【補足】通知コールバックの型。displayText は UI 表示用の短文、modelText はモデルに渡す <task-notification> XML。
export type BackgroundShellNotificationCallback = (
  displayText: string,
  modelText: string,
  meta: ShellNotificationMeta,
) => void;

/**
 * Fires after registration and every status transition (running →
 * terminal). Symmetric with `BackgroundTaskRegistry.setStatusChangeCallback`
 * so the same UI hook can subscribe to both registries.
 *
 * 日本語
 * 登録後と、すべての状態遷移（running → 終了状態）の後に発火する。`BackgroundTaskRegistry.setStatusChangeCallback`
 * と対称にしてあり、同じ UI フックで両方のレジストリを購読できる。
 */
export type BackgroundShellStatusChangeCallback = (entry?: ShellTask) => void;

// 【補足】バックグラウンドシェルのレジストリ本体。shellId → ShellTask の Map で管理する。
// コールバックはいずれも単一購読者（setter で差し替え）で、例外は握りつぶしてログに出すだけにし、
// 購読者の不具合がプロセス管理側を壊さないようにしている。
export class BackgroundShellRegistry {
  private readonly entries = new Map<string, ShellTask>();

  private registerCallback: BackgroundShellRegisterCallback | undefined;
  private notificationCallback: BackgroundShellNotificationCallback | undefined;
  private statusChangeCallback: BackgroundShellStatusChangeCallback | undefined;

  /**
   * Subscribe to new-entry events. Called synchronously inside `register()`.
   * Setting `undefined` clears the existing subscriber. Single-subscriber on
   * purpose — each runtime installs one owner callback, and a list would
   * invite drift in error-handling.
   *
   * 日本語
   * 新規エントリのイベントを購読する。`register()` の中で同期的に呼ばれる。`undefined` を設定すると既存の購読者を外す。
   * 意図的に単一購読者にしている — 各ランタイムが所有者のコールバックを 1 つ設置するだけであり、リストにすると
   * エラー処理の乖離を招きやすい。
   */
  setRegisterCallback(cb: BackgroundShellRegisterCallback | undefined): void {
    this.registerCallback = cb;
  }

  // 【補足】通知コールバックを設定する。設定時に、まだ通知していない終了済みエントリがあれば
  // 終了時刻順に再送する（コールバック未設定の間に終わったシェルの通知を取りこぼさないため）。
  setNotificationCallback(
    cb: BackgroundShellNotificationCallback | undefined,
  ): void {
    this.notificationCallback = cb;
    // Best-effort replay for a transient unbind of THIS instance. No in-tree
    // caller rebinds a registry that already holds entries — Session and the
    // TUI hook each bind once against their own Config's fresh registry — so
    // this serves out-of-tree consumers of the exported class. The terminal
    // retention cap bounds what can be replayed.
    // このインスタンスが一時的に解除（unbind）された場合のためのベストエフォートの再送。リポジトリ内には、
    // 既にエントリを持つレジストリに再設定する呼び出し元は無い — Session と TUI フックはそれぞれ自分の Config の
    // 新しいレジストリに 1 回だけ設定する — ので、これはエクスポートされたクラスのリポジトリ外利用者向け。
    // 再送できる量は終了済みエントリの保持上限で抑えられる。
    if (!cb) return;
    const replayableEntries = Array.from(this.entries.values())
      .filter((entry) => entry.status !== 'running' && !entry.notified)
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );
    for (const entry of replayableEntries) {
      debugLogger.debug(
        `Redelivering retained terminal notification for shell ${entry.shellId}`,
      );
      this.emitNotification(entry);
    }
  }

  /**
   * Subscribe to registration and status transitions (running → terminal).
   * Called synchronously after the registry has been mutated. Same
   * single-subscriber rationale as `setRegisterCallback`.
   *
   * 日本語
   * 登録と状態遷移（running → 終了状態）を購読する。レジストリを変更した後に同期的に呼ばれる。
   * 単一購読者にしている理由は `setRegisterCallback` と同じ。
   */
  setStatusChangeCallback(
    cb: BackgroundShellStatusChangeCallback | undefined,
  ): void {
    this.statusChangeCallback = cb;
  }

  /** Retract `cb` only if it is still the installed callback. （`cb` がまだ設置中のコールバックである場合に限り取り外す） */
  clearStatusChangeCallback(cb: BackgroundShellStatusChangeCallback): void {
    if (this.statusChangeCallback === cb) {
      this.statusChangeCallback = undefined;
    }
  }

  register(registration: ShellTaskRegistration): ShellTask {
    // Mutate the registration in place to graduate it to a `ShellTask`.
    // Returning the same reference keeps the existing call sites that
    // mutate the entry post-register (e.g. shell.ts's `entry.pid = pid`)
    // observable through `get()` / `getAll()` without an explicit
    // re-fetch.
    // 登録情報をその場で書き換えて `ShellTask` に格上げする。同じ参照を返すことで、登録後にエントリを書き換える
    // 既存の呼び出し箇所（例: shell.ts の `entry.pid = pid`）の変更が、明示的な再取得なしに `get()` / `getAll()`
    // から見えるようになる。
    // 【補足】`as ShellTask` は型アサーション（キャスト）で、実行時の変換は行わない。この後で不足フィールドを埋めている。
    const entry = registration as ShellTask;
    entry.id = registration.shellId;
    entry.kind = 'shell';
    // Shells have no separate description field; the command serves as
    // the human label rendered in the dialog/pill.
    // シェルには独立した説明フィールドが無いので、コマンドをダイアログ／ピルに表示する人間向けラベルとして使う。
    entry.description = registration.command;
    entry.outputFile = registration.outputPath;
    entry.outputOffset = 0;
    entry.notified = false;
    entry.todoWorkChainId ??= todoWorkChainContext.getStore();
    // Capture the registering turn here, once, because both ways a shell
    // becomes background — a direct `is_background: true` spawn and a
    // foreground→background promote — funnel through `register()`. For a
    // promoted shell this attributes the result to the promoting turn, which
    // is the turn that ends up waiting for it.
    // 登録したターンをここで 1 回だけ取得する。シェルがバックグラウンドになる 2 つの経路 — `is_background: true` での
    // 直接起動と、フォアグラウンド→バックグラウンドへの昇格（promote）— はどちらも `register()` を通るため。
    // 昇格したシェルでは、結果は昇格させたターン（＝結果を待つことになるターン）に帰属する。
    // 【補足】`a ?? b` は a が null/undefined のときだけ b を使う演算子（上の行の `??=` は「未設定のときだけ代入」）。
    // getInvocationContext() や promptIdContext は AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。
    // Java の ThreadLocal に近い）から現在のプロンプト ID を取り出す。
    entry.sourceTurnId =
      getInvocationContext()?.promptId ?? promptIdContext.getStore();
    this.entries.set(entry.shellId, entry);
    this.writeStatusFile(entry);
    this.fireRegister(entry);
    // Mirror BackgroundTaskRegistry: registration is a status transition
    // (nothing → running) so subscribers that only care about
    // "what's in the registry now" can subscribe to a single callback
    // and see new entries the same way they see status changes.
    // BackgroundTaskRegistry に倣う: 登録も状態遷移（無 → running）であるとみなし、「今レジストリに何があるか」だけを
    // 気にする購読者が単一のコールバックで、状態変化と同じ方法で新規エントリも受け取れるようにする。
    this.fireStatusChange(entry);
    return entry;
  }

  get(shellId: string): ShellTask | undefined {
    return this.entries.get(shellId);
  }

  getAll(): readonly ShellTask[] {
    return [...this.entries.values()];
  }

  hasRunningEntries(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.status === 'running') return true;
    }
    return false;
  }

  // 【補足】complete / fail / cancel はいずれも running のエントリにだけ作用する（一度きりの遷移）。
  // 順序: 状態更新 → 状態ファイル書き込み → 通知 → 古い終了済みエントリの削除 → 状態変化コールバック。
  complete(shellId: string, exitCode: number, endTime: number): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    entry.status = 'completed';
    entry.exitCode = exitCode;
    entry.endTime = endTime;
    this.writeStatusFile(entry);
    this.emitNotification(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  fail(shellId: string, error: string, endTime: number): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    entry.status = 'failed';
    entry.error = error;
    entry.endTime = endTime;
    this.writeStatusFile(entry);
    this.emitNotification(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  cancel(shellId: string, endTime: number): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    this.settleAsCancelled(entry, endTime);
    this.emitNotification(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  /**
   * Mutates a running entry to its `cancelled` terminal state without
   * touching the prune or status-change side channels. Internal helper
   * shared by `cancel()` (single-shot, fires both side channels) and
   * `abortAll()` (batch, fires both exactly once after the loop).
   *
   * Caller is responsible for verifying the entry is `running` before
   * invoking this. The split keeps the running-status guard at the
   * public-API boundary so a future caller can't accidentally settle
   * an already-terminal entry without that check.
   *
   * 日本語
   * 実行中のエントリを `cancelled` の終了状態に書き換えるが、削除（prune）や状態変化通知の副経路には触れない。
   * `cancel()`（単発で、両方の副経路を発火する）と `abortAll()`（一括で、ループ後に両方を 1 回だけ発火する）が
   * 共有する内部ヘルパー。
   *
   * 呼び出し前にエントリが `running` であることを確認するのは呼び出し元の責任。こう分けることで running 状態の
   * ガードを公開 API の境界に保ち、将来の呼び出し元がその確認なしに既に終了したエントリを誤って確定させられないようにする。
   */
  private settleAsCancelled(
    entry: BackgroundShellEntry,
    endTime: number,
  ): void {
    entry.status = 'cancelled';
    entry.endTime = endTime;
    // Written here rather than in `cancel()` so the `abortAll()` batch
    // path settles sidecars too — CLI exit is exactly when a stale
    // `running` sidecar would otherwise mislead the next reader.
    // `cancel()` ではなくここで書くのは、`abortAll()` の一括経路でもサイドカーを確定させるため — CLI の終了時こそ、
    // 古い `running` のサイドカーが残ると次に読む者を誤解させてしまう。
    this.writeStatusFile(entry);
    entry.abortController.abort();
  }

  /**
   * Evict the oldest terminal entries (by `endTime`, then `startTime`)
   * once the count exceeds `MAX_RETAINED_TERMINAL_SHELLS`. Running
   * entries are never evicted. Called after every running → terminal
   * transition; settle order ensures the newly-terminal entry has its
   * `endTime` stamped before the prune runs, so a fresh terminal
   * never out-ages the entries already retained.
   *
   * 日本語
   * 件数が `MAX_RETAINED_TERMINAL_SHELLS` を超えたら、最も古い終了済みエントリ（`endTime`、次に `startTime` の順）を
   * 追い出す。実行中のエントリは決して追い出さない。running → 終了状態のすべての遷移の後に呼ばれる。確定処理の順序により、
   * 新たに終了したエントリには削除処理の前に `endTime` が刻まれているので、新しい終了エントリが既存の保持エントリより
   * 古いと判定されることはない。
   */
  private pruneTerminalEntries(): void {
    const terminalEntries = Array.from(this.entries.values())
      .filter((entry) => entry.status !== 'running')
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );

    while (terminalEntries.length > MAX_RETAINED_TERMINAL_SHELLS) {
      const oldest = terminalEntries.shift();
      if (oldest) {
        this.entries.delete(oldest.shellId);
      }
    }
  }

  /**
   * Mirrors the entry into a machine-readable JSON sidecar next to the
   * output file (see {@link statusFilePathFor}) so the model can check
   * whether a background shell is still alive instead of inferring
   * liveness from the output file — which block-buffering children keep
   * empty for their whole run (#7626). Timestamps are ISO strings for
   * model readability; `pid` is included so a `running` sidecar left
   * behind by a hard-killed CLI can still be cross-checked.
   *
   * Fire-and-forget: a write failure (disk full, permission change)
   * must not poison the registry or the spawn path — mirror of the
   * output-stream error handling in shell.ts. Temp-file + rename keeps
   * readers from ever seeing a half-written JSON document.
   *
   * 日本語
   * エントリの内容を出力ファイルの隣にある機械可読な JSON サイドカー（{@link statusFilePathFor} 参照）に反映する。
   * これによりモデルは、出力ファイルから生死を推測する代わりに、バックグラウンドシェルがまだ生きているかを確認できる
   * — ブロックバッファリングする子プロセスは実行中ずっと出力ファイルを空のままにすることがある（#7626）。
   * タイムスタンプはモデルが読みやすいよう ISO 文字列にする。`pid` を含めるので、強制終了された CLI が残した
   * `running` のサイドカーも照合できる。
   *
   * 投げっぱなし（fire-and-forget）: 書き込み失敗（ディスクフル、権限変更）でレジストリや起動処理を壊してはならない
   * — shell.ts の出力ストリームのエラー処理と同じ方針。一時ファイル + rename により、読み手が書きかけの JSON を
   * 目にすることは決してない。
   */
  private writeStatusFile(entry: ShellTask): void {
    const statusPath = statusFilePathFor(entry.outputFile);
    const payload: Record<string, unknown> = {
      id: entry.id,
      status: entry.status,
      command: entry.command,
      cwd: entry.cwd,
      startTime: new Date(entry.startTime).toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (entry.pid !== undefined) payload['pid'] = entry.pid;
    if (entry.endTime !== undefined) {
      payload['endTime'] = new Date(entry.endTime).toISOString();
    }
    if (entry.exitCode !== undefined) payload['exitCode'] = entry.exitCode;
    if (entry.error !== undefined) payload['error'] = entry.error;
    try {
      // 0o600 + forceMode + noFollow: the sidecar embeds the full
      // `command`, so it matches the credential write sites' posture.
      // forceMode heals a looser pre-existing file back to 0o600;
      // noFollow refuses to write through a pre-placed symlink.
      // 0o600 + forceMode + noFollow: サイドカーには完全な `command` が埋め込まれるので、資格情報の書き込み箇所と
      // 同じ扱いにそろえる。forceMode は既存ファイルの緩い権限を 0o600 に戻し、
      // noFollow は事前に置かれたシンボリックリンク経由の書き込みを拒否する。
      atomicWriteFileSync(statusPath, JSON.stringify(payload, null, 2), {
        flush: false,
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
    } catch (error) {
      debugLogger.warn(
        `status sidecar write failed for shell ${entry.shellId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private fireRegister(entry: ShellTask): void {
    if (!this.registerCallback) return;
    try {
      this.registerCallback(entry);
    } catch (error) {
      // Subscriber failure must not poison the registry — the spawn path
      // has already happened. Swallow + continue so the entry remains
      // observable via `getAll()` / `get()`.
      // 購読者の失敗でレジストリを壊してはならない — 起動処理は既に行われている。例外を握りつぶして続行し、
      // エントリが `getAll()` / `get()` で引き続き観測できるようにする。
      debugLogger.error('register callback failed:', error);
    }
  }

  private fireStatusChange(entry?: ShellTask): void {
    if (!this.statusChangeCallback) return;
    try {
      this.statusChangeCallback(entry);
    } catch (error) {
      debugLogger.error('statusChange callback failed:', error);
    }
  }

  // 【補足】終了したシェルの通知を 1 回だけ生成して送る。
  // - コールバック未設定なら notified を立てずに保留（後で setNotificationCallback 時に再送される）。
  // - displayText: UI 用の 1 行メッセージ。modelText: モデル用の <task-notification> XML。
  //   XML にはタスク ID・状態・コマンド（必要なら切り詰め）・cwd・pid・終了コード・エラー・出力末尾・出力ファイルパスを含める。
  //   すべての可変値は escapeXml でエスケープし、制御文字も除去する（出力内容による XML 構造の破壊や
  //   プロンプトインジェクション的な偽タグの混入を防ぐため）。
  private emitNotification(entry: ShellTask): void {
    if (entry.notified) return;

    if (!this.notificationCallback) {
      debugLogger.debug(
        `Notification left eligible for shell ${entry.shellId}: no callback registered`,
      );
      return;
    }

    entry.notified = true;

    const statusText =
      entry.status === 'completed'
        ? 'completed'
        : entry.status === 'failed'
          ? 'failed'
          : 'was cancelled';
    const commandLabel = truncateNotificationLabel(entry.command);
    const commandForModel = truncateCommandForModel(entry.command);
    const displayText = `Background shell "${commandLabel}" ${statusText}.`;

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.shellId)}</task-id>`,
      '<kind>shell</kind>',
      `<status>${escapeXml(entry.status)}</status>`,
      `<summary>Shell command "${escapeXml(commandLabel)}" ${statusText}.</summary>`,
      commandForModel.truncated
        ? `<command truncated="true">${escapeXml(commandForModel.text)}</command>`
        : `<command>${escapeXml(commandForModel.text)}</command>`,
      `<cwd>${escapeXml(stripDisplayControlChars(entry.cwd))}</cwd>`,
    ];
    if (entry.pid !== undefined) {
      xmlParts.push(`<pid>${entry.pid}</pid>`);
    }
    if (entry.exitCode !== undefined) {
      xmlParts.push(`<exit-code>${entry.exitCode}</exit-code>`);
    }
    if (entry.error) {
      xmlParts.push(
        `<result>${escapeXml(stripDisplayControlChars(entry.error))}</result>`,
      );
    }
    const outputTail = readBackgroundShellOutputTail(entry.outputFile);
    if (outputTail) {
      if ('error' in outputTail) {
        xmlParts.push(`<output-tail error="unreadable" />`);
      } else {
        xmlParts.push(
          `<output-tail truncated="${outputTail.truncated ? 'true' : 'false'}">${escapeXml(outputTail.text)}</output-tail>`,
        );
      }
    }
    xmlParts.push(
      `<output-file>${escapeXml(stripDisplayControlChars(entry.outputFile))}</output-file>`,
      '</task-notification>',
    );

    const meta: ShellNotificationMeta = {
      shellId: entry.shellId,
      status: entry.status,
      exitCode: entry.exitCode,
      todoWorkChainId: entry.todoWorkChainId,
      sourceTurnId: entry.sourceTurnId,
    };

    try {
      this.notificationCallback(displayText, xmlParts.join('\n'), meta);
    } catch (error) {
      debugLogger.error(
        `Failed to emit shell notification for shell ${entry.shellId}:`,
        error,
      );
    }
  }

  /**
   * Request cancellation without marking the entry terminal.
   *
   * Triggers the entry's AbortController so the spawn handler can tear the
   * process down, but leaves `status='running'` until the settle path
   * observes the abort and records the real exit moment + outcome via
   * `complete()` / `fail()` / `cancel()`. This keeps the registry honest:
   * a cancelled shell only shows its terminal `endTime` once the process
   * has actually drained, and a cancel-vs-exit race can't permanently hide
   * a real completed/failed result.
   *
   * Used by the `task_stop` tool path; the immediate-mark `cancel()` above
   * is reserved for `abortAll()` / shutdown, where the CLI process is
   * tearing down anyway and there is no settle handler to wait for.
   *
   * Idempotent: no-op on entries that aren't `running`.
   *
   * 日本語
   * エントリを終了状態にせずにキャンセルを要求する。
   *
   * エントリの AbortController を発火させて起動処理側がプロセスを片付けられるようにするが、確定処理（settle）が
   * 中断を観測して `complete()` / `fail()` / `cancel()` で実際の終了時刻と結果を記録するまでは `status='running'`
   * のままにする。これでレジストリが正直に保たれる: キャンセルしたシェルは、プロセスが実際に出力を吐き切ってから
   * 初めて終了の `endTime` を示し、キャンセルと終了の競合で本当の completed/failed の結果が永久に隠れることもない。
   *
   * `task_stop` ツールの経路で使われる。上の即時確定する `cancel()` は `abortAll()` / シャットダウン用に
   * 取ってあり、そこでは CLI プロセスがどのみち終了中で、待つべき確定処理も無い。
   *
   * 冪等（idempotent）: `running` でないエントリには何もしない。
   * 【注意: 実装との差異】現在の実装では `abortAll()` は `cancel()` ではなく `settleAsCancelled()` を直接使っており、
   * 逆に `cancel()` は packages/core/src/tools/shell.ts の確定処理（中断を観測した後の settle 経路など）から呼ばれている。
   */
  requestCancel(shellId: string): void {
    const entry = this.entries.get(shellId);
    if (!entry || entry.status !== 'running') return;
    entry.abortController.abort();
  }

  /**
   * Drops every in-memory entry without touching spawned processes.
   *
   * Callers must only use this after verifying that no running managed shell
   * from the current session still exists.
   *
   * 日本語
   * 起動済みプロセスには触れずに、メモリ上のエントリをすべて破棄する。
   *
   * 呼び出し元は、現在のセッションの管理対象シェルで実行中のものが残っていないことを確認してからのみ使うこと。
   * 【補足】呼び出し元: packages/cli/src/ui/utils/backgroundWorkUtils.ts。状態変化コールバックには
   * 消える前の先頭エントリを渡す（購読者はレジストリを読み直すので値自体は目印にすぎない）。
   */
  reset(): void {
    const firstEntry = this.entries.values().next().value as
      | ShellTask
      | undefined;
    if (!firstEntry) return;
    this.entries.clear();
    this.fireStatusChange(firstEntry);
  }

  /**
   * Cancel every still-running entry. Called on session/Config shutdown so
   * background shells don't outlive the CLI process and leak orphaned
   * children. Symmetric with `BackgroundTaskRegistry.abortAll()` for the
   * subagent path.
   *
   * Settles each entry inline, then fires `pruneTerminalEntries` and the
   * statusChange callback exactly once after the loop. The per-entry
   * `cancel()` path would have triggered both side channels for every
   * running shell — wasteful on shutdown / `/clear` where the only
   * current subscriber just re-pulls the registry regardless of the entry
   * argument.
   *
   * 日本語
   * 実行中のエントリをすべてキャンセルする。セッション／Config のシャットダウン時に呼ばれ、バックグラウンドシェルが
   * CLI プロセスより長生きして孤児の子プロセスを漏らさないようにする。サブエージェント経路の
   * `BackgroundTaskRegistry.abortAll()` と対称。
   *
   * 各エントリをその場で確定させ、ループの後で `pruneTerminalEntries` と状態変化コールバックを 1 回だけ発火する。
   * エントリごとの `cancel()` 経路だと、実行中のシェルごとに両方の副経路が発火してしまう — シャットダウンや `/clear`
   * のときは無駄であり、現在の唯一の購読者はエントリ引数に関係なくレジストリを読み直すだけだから。
   */
  abortAll(): void {
    const endTime = Date.now();
    let lastCancelled: BackgroundShellEntry | undefined;
    for (const entry of Array.from(this.entries.values())) {
      if (entry.status !== 'running') continue;
      this.settleAsCancelled(entry, endTime);
      // Suppressed, not deferred: marking the entry notified is what keeps a
      // later rebind from replaying a shutdown cancellation, and matches the
      // sibling registries' `abortAll({ notify: false })` handling.
      // 延期ではなく抑止: エントリを通知済みにすることで、後の再設定（rebind）時にシャットダウンによるキャンセルが
      // 再送されないようにする。兄弟レジストリの `abortAll({ notify: false })` の扱いとも一致する。
      entry.notified = true;
      lastCancelled = entry;
    }
    if (!lastCancelled) return;
    this.pruneTerminalEntries();
    // The current subscriber re-pulls the registry, so passing the last
    // cancelled entry here is informational only — any of the just-cancelled
    // entries would be equally valid as the "what changed" signal.
    // 現在の購読者はレジストリを読み直すので、ここで最後にキャンセルしたエントリを渡すのは参考情報にすぎない
    // — 「何が変わったか」の合図としては、キャンセルしたばかりのどのエントリでも同じく有効。
    this.fireStatusChange(lastCancelled);
  }
}
