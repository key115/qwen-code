/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stall detection for background shell commands.
 *
 * Monitors output file growth
 * and fires a one-shot `<task-notification>` (priority: 'next') when the output
 * stops growing for STALL_THRESHOLD_MS and the tail looks like an interactive
 * prompt the model can act on.
 *
 * Key differences from completion notifications:
 * - Priority 'next' (more urgent than completion's 'later')
 * - NO <status> tag in the XML (prevents SDK emitter from treating it as terminal)
 * - Appends last output + remediation hint after the XML block
 *
 * 日本語
 * バックグラウンドのシェルコマンドに対する「停滞（stall）」検出。
 *
 * 出力ファイルの増加を監視し、出力が STALL_THRESHOLD_MS の間増えず、かつ末尾がモデルの対処できる
 * 対話プロンプト（例: "(y/n)"）に見える場合に、1 回限りの `<task-notification>`（priority: 'next'）を発行する。
 *
 * 完了通知との主な違い:
 * - 優先度が 'next'（完了通知の 'later' より緊急）
 * - XML に <status> タグを含めない（SDK の送出側がこれを「終了」と扱わないようにするため）
 * - XML ブロックの後に、直近の出力と対処方法のヒントを付け足す
 */
// 【補足】このファイルの役割（補足）: バックグラウンド実行中のコマンドが「入力待ちで止まったまま」に
// なるのを検出してモデルに知らせる。例えば `npm init` が質問を出して止まると、モデルは出力が来ない
// 理由を知らずに待ち続けてしまう。この監視があることで、モデルは「kill して `echo y | ...` で再実行」
// などの対処ができる。
// 呼び出し元: shellExecutionService.ts の ShellExecutionService.background()。
// 通知の XML は taskNotification.ts、キュー投入は messageQueueManager.ts が担当する。

import { stat } from 'node:fs/promises';
import { tailFile } from '../utils/fsOperations.js';
import { BACKGROUND_BASH_SUMMARY_PREFIX } from '../constants/xmlTags.js';
import { enqueuePendingNotification } from './messageQueueManager.js';
import { buildTaskNotificationXml } from './taskNotification.js';

// ============================================================================
// Constants
// 定数の定義
// ============================================================================

/** How often (ms) to check whether output has stalled. （停滞しているかを確認する間隔（ミリ秒）） */
export const STALL_CHECK_INTERVAL_MS = 5_000;

/** How long (ms) output must be stagnant before we inspect the tail. （末尾を調べる前に、出力が増えない状態が続くべき時間（ミリ秒）） */
export const STALL_THRESHOLD_MS = 45_000;

/** Number of bytes to read from the end of the output file for prompt detection. （プロンプト検出のため出力ファイル末尾から読むバイト数） */
export const STALL_TAIL_BYTES = 1024;

// ============================================================================
// Prompt detection
// プロンプトの検出
// ============================================================================

/**
 * Last-line patterns that suggest a command is blocked waiting for keyboard
 * input. We stay silent on commands that are merely slow (git log -S, long
 * builds) and only notify when the tail looks like an interactive prompt the
 * model can act on.
 *
 * 日本語
 * コマンドがキーボード入力待ちで止まっていることを示唆する、最終行のパターン。
 * 単に遅いだけのコマンド（git log -S、長いビルドなど）には何も通知せず、末尾がモデルの対処できる
 * 対話プロンプトに見える場合にだけ通知する。
 */
const PROMPT_PATTERNS = [
  /\(y\/n\)/i, // (Y/n), (y/N)
  /\[y\/n\]/i, // [Y/n], [y/N]
  /\(yes\/no\)/i,
  /\b(?:Do you|Would you|Shall I|Are you sure|Ready to)\b.*\? *$/i, // directed questions （相手に向けた疑問文で、行末が "?" のもの）
  /Press (any key|Enter)/i,
  /Continue\?/i,
  /Overwrite\?/i,
];

/**
 * Returns true if the last non-empty line of `tail` matches one of the known
 * interactive-prompt patterns.
 *
 * 日本語
 * `tail` の空でない最終行が、既知の対話プロンプトのパターンのどれかに一致すれば true を返す。
 * 【補足】trimEnd() で末尾の改行・空白を落としてから最後の行を取るので、空行は無視される。
 */
export function looksLikePrompt(tail: string): boolean {
  const lastLine = tail.trimEnd().split('\n').pop() ?? '';
  return PROMPT_PATTERNS.some((p) => p.test(lastLine));
}

// ============================================================================
// Stall watchdog
// 停滞監視（ウォッチドッグ）の本体
// ============================================================================

/**
 * Start a periodic watchdog that monitors a background command's output file.
 *
 * If output stops growing for {@link STALL_THRESHOLD_MS} and the tail looks
 * like an interactive prompt, a one-shot `<task-notification>` is enqueued
 * with `priority: 'next'`.
 *
 * @param options - Public task identity, output path, description, and queue routing. （公開タスク ID、出力パス、説明文、通知キューの宛先情報）
 * @returns A cancel function that stops the watchdog immediately. （監視を即座に止める取り消し関数）
 *
 * 日本語
 * バックグラウンドコマンドの出力ファイルを定期的に監視するウォッチドッグを開始する。
 * 出力が STALL_THRESHOLD_MS の間増えず、末尾が対話プロンプトに見える場合、
 * `priority: 'next'` の `<task-notification>` を 1 回だけキューに積む。
 *
 * 【注意: 実装との差異】この JSDoc は startStallWatchdog() の説明だが、実際には直後の
 * StallWatchdogOptions インターフェースに付いている（関数本体は下にある）。
 */
// 【補足】StallWatchdogOptions の各項目: taskId/outputPath/description は通知本文に、
// toolUseId は元のツール呼び出しとの紐づけに、targetAgentId/sessionId は通知の配送先
// （どのエージェント・セッションのキューに積むか）に、customContext は識別情報の引き継ぎに使う。
export interface StallWatchdogOptions {
  taskId: string | number;
  outputPath: string;
  description: string;
  toolUseId?: string;
  targetAgentId?: string;
  sessionId?: string;
  customContext?: Readonly<Record<string, string>>;
}

export function startStallWatchdog({
  taskId,
  outputPath,
  description,
  toolUseId,
  targetAgentId,
  sessionId,
  customContext,
}: StallWatchdogOptions): () => void {
  // 【補足】監視の状態。クロージャ（下の setInterval のコールバック）から読み書きされる。
  // lastSize: 前回見たファイルサイズ / lastGrowth: 最後に増えた（またはリセットした）時刻 /
  // cancelled: 停止済みフラグ
  let lastSize = 0;
  let lastGrowth = Date.now();
  let cancelled = false;

  // 【補足】5 秒ごとの処理:
  //  1. stat でファイルサイズを取得。増えていれば記録して終了
  //  2. 最後の増加から 45 秒未満なら終了
  //  3. 末尾 1KB を読み、プロンプトに見えなければ時刻をリセットして監視継続
  //  4. プロンプトに見えれば監視を止め、モデル向けの通知メッセージをキューに積む
  // stat/tailFile は非同期なので、前回のティックの処理と重なる可能性があり、cancelled で二重通知を防ぐ。
  const timer = setInterval(() => {
    void stat(outputPath).then(
      (s) => {
        if (cancelled) return;

        if (s.size > lastSize) {
          lastSize = s.size;
          lastGrowth = Date.now();
          return;
        }

        if (Date.now() - lastGrowth < STALL_THRESHOLD_MS) return;

        void tailFile(outputPath, STALL_TAIL_BYTES).then(
          ({ content }) => {
            if (cancelled) return;

            if (!looksLikePrompt(content)) {
              // Not a prompt — keep watching. Reset so the next check is
              // STALL_THRESHOLD_MS out instead of re-reading the tail on every tick.
              //
              // 日本語
              // プロンプトではない — 監視を続ける。時刻をリセットすることで、毎ティック末尾を読み直す
              // のではなく、次の確認を STALL_THRESHOLD_MS 後に先送りする。
              lastGrowth = Date.now();
              return;
            }

            // Latch before the async-boundary-visible side effects so an
            // overlapping tick's callback sees cancelled=true and bails.
            //
            // 日本語
            // 非同期境界をまたいで見える副作用を起こす前にフラグを立てて（ラッチして）おく。
            // これで重なって走っている別ティックのコールバックは cancelled=true を見て抜ける。
            cancelled = true;
            clearInterval(timer);

            const summary = `${BACKGROUND_BASH_SUMMARY_PREFIX}"${description}" appears to be waiting for interactive input`;

            // No status field — statusless notifications are treated as
            // progress pings, not terminal signals.
            //
            // 日本語
            // status フィールドは付けない — status の無い通知は「経過報告」として扱われ、
            // 「終了」シグナルとは見なされない。
            const xmlBlock = buildTaskNotificationXml({
              taskId,
              outputPath,
              summary,
              toolUseId,
            });

            const message = `${xmlBlock}
Last output:
${content.trimEnd()}

The command is likely blocked on an interactive prompt. Kill this task and re-run with piped input (e.g., \`echo y | command\`) or a non-interactive flag if one exists.`;

            // 【補足】上のメッセージ本文の要旨: 「直近の出力: ...。コマンドは対話プロンプトで止まっている
            // 可能性が高い。このタスクを kill し、パイプ入力（例: `echo y | command`）か、あれば
            // 非対話フラグを付けて再実行せよ」。
            // enqueuePendingNotification() は次のモデル呼び出し時にこの内容を差し込むためのキュー投入。
            enqueuePendingNotification({
              prompt: message,
              commandMode: 'task-notification',
              priority: 'next',
              targetAgentId,
              sessionId,
              ...(customContext !== undefined ? { customContext } : {}),
            });
          },
          () => {}, // tailFile failed — file may have been removed （tailFile 失敗 — ファイルが削除された可能性があるので無視）
        );
      },
      () => {}, // stat failed — file may not exist yet （stat 失敗 — ファイルがまだ存在しない可能性があるので無視）
    );
  }, STALL_CHECK_INTERVAL_MS);

  // Allow the Node.js process to exit even if the timer is still running
  // タイマーが動いていても Node.js プロセスが終了できるようにする
  // 【補足】unref() しないと、アクティブなタイマーがイベントループを生かし続け、CLI が終了しなくなる。
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref();
  }

  // 【補足】取り消し関数。ShellExecutionService が stallWatchdogCancels に保存し、終了・kill 時に呼ぶ。
  return () => {
    cancelled = true;
    clearInterval(timer);
  };
}
