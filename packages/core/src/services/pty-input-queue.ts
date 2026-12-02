/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 疑似端末（PTY）への入力書き込みのうち、まだ子プロセスに
// 届いていない「滞留バイト数」を推定する。node-pty の公開 API には書き込み完了（drain）の
// 通知が無いため、ライブラリ内部の非公開フィールドを覗いて計測している。
// 呼び出し元: packages/core/src/services/web-terminal-registry.ts（Web ターミナルが入力を
// 受け付けてよいか ＝ 入力の背圧（backpressure）制御の判断に使う）。

import type { WindowsPtyAgentInternals } from './conpty-host.js';

// 【補足】参照する内部フィールドの一覧。取得できなかったときのエラーメッセージに使われる。
// `as const` により要素がリテラル型の読み取り専用タプルになる。
export const PTY_INPUT_QUEUE_FIELDS = [
  '_writeStream._writeQueue',
  '_agent.inSocket.writableLength',
  '_socket.writableLength',
  'stats.writeQueuedBytes',
] as const;

// 【補足】POSIX の書き込みキューのタスク数がこれ以上なら中身を調べずに「飽和」とみなす。
export const MAX_PTY_INPUT_QUEUE_TASKS = 1024;

// 【補足】戻り値の型: 数値 = 滞留バイト数、'saturated' = 飽和（これ以上受け付けない）、
// undefined = 内部構造が想定と異なり計測不能。
export type PtyInputQueueBytes = number | 'saturated' | undefined;

// 【補足】PTY オブジェクトの非公開フィールドのうち、参照する部分だけを型として記述したもの。
// 実行環境（POSIX / Windows / Bun）によって存在するフィールドが異なるので、すべて省略可能にしている。
export interface PtyInputQueueInternals {
  stats?: { writeQueuedBytes?: number };
  _socket?: { writableLength?: number };
  _agent?: WindowsPtyAgentInternals;
  _writeStream?: {
    _writeQueue?: Array<{ buffer?: Buffer; offset?: number }>;
  };
}

/**
 * Private queue shapes for @lydell/node-pty 1.2.0-beta.10 (the core pin):
 * POSIX write tasks, Windows input socket, and the legacy POSIX socket.
 * Recheck these shapes and deferred Windows startup writes on upgrades;
 * node-pty's public write() provides no drain signal.
 * Bun exposes retained queued/in-flight bytes through its public stats.
 * A POSIX queue at the task limit is saturated without inspecting its entries.
 * Below that limit every task is validated, bounding work per admission even
 * when a stalled child retains many one-byte writes. Drain restores capacity.
 *
 * 日本語
 * @lydell/node-pty 1.2.0-beta.10（core で固定しているバージョン）の非公開キューの形:
 * POSIX の書き込みタスク、Windows の入力ソケット、旧来の POSIX ソケット。
 * アップグレード時にはこれらの形と、Windows の起動時に遅延される書き込みを再確認すること。
 * node-pty の公開 write() は drain（書き出し完了）のシグナルを提供しない。
 * Bun は保持中の待機/送信中バイト数を公開の stats で提供する。
 * タスク数が上限に達した POSIX キューは、エントリを調べずに飽和とみなす。
 * 上限未満ではすべてのタスクを検証するので、停止した子プロセスが 1 バイトの書き込みを
 * 大量に抱えていても、受け付け 1 回あたりの処理量は有界に保たれる。drain が進めば容量は戻る。
 *
 * 【補足】判定の優先順位:
 *   1. `_writeStream` があれば POSIX: キュー内の各タスクの未送信バイト数（buffer.length - offset）を合計
 *   2. `stats` があれば Bun: stats.writeQueuedBytes
 *   3. `_agent` があれば Windows: 入力ソケット（_agent.inSocket）の writableLength
 *   4. それ以外は旧来の POSIX: _socket.writableLength
 * どれも形が想定外なら undefined を返す（呼び出し側は入力受け付けを無効化する）。
 */
export function getPtyInputQueueBytes(
  pty: PtyInputQueueInternals,
): PtyInputQueueBytes {
  if (pty._writeStream !== undefined) {
    const queue = pty._writeStream?._writeQueue;
    if (!Array.isArray(queue)) return undefined;
    if (queue.length >= MAX_PTY_INPUT_QUEUE_TASKS) return 'saturated';
    let bytes = 0;
    for (const task of queue) {
      const buffer = task?.buffer;
      const offset = task?.offset;
      if (
        !Buffer.isBuffer(buffer) ||
        typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > buffer.length
      ) {
        return undefined;
      }
      bytes += buffer.length - offset;
    }
    return bytes;
  }
  // A Windows PTY's _socket is its output socket, never an input fallback.
  // Windows の PTY の _socket は出力用ソケットであり、決して入力側のフォールバックにはしない。
  const stats = pty.stats;
  const bytes =
    stats !== undefined
      ? stats?.writeQueuedBytes
      : (pty._agent !== undefined ? pty._agent?.inSocket : pty._socket)
          ?.writableLength;
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0
    ? bytes
    : undefined;
}
