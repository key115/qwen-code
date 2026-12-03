/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { delay } from '../../utils/delay.js';

// 【補足】このファイルの役割: PTY 端末セッション（モデルが対話的なターミナルを操作する機能）で、
// 「端末の出力が一定時間止まる（アイドルになる）まで待つ」ための追跡器。
// 例えばモデルがコマンドを入力した後、出力が落ち着いてから画面を読み取りたい場合に使う。
// 呼び出し元: packages/harness/core/src/services/pty/ptySessionService.ts
// （PTY からデータを受け取るたびに markOutput()、待機時に wait()、状態取得時に getLastOutputAt()）。

// 【補足】出力の最終時刻と、出力を待っている待機者（コールバック）の集合を管理するクラス。
export class TerminalIdleTracker {
  // 【補足】最後に出力があった時刻（epoch ミリ秒）。0 は「まだ一度も出力が無い」。
  private lastOutputAt = 0;
  // 【補足】waitForOutputOrTimeout() が登録する「出力が来たら起こしてほしい」コールバック。
  private waiters = new Set<() => void>();

  // 【補足】出力を受け取ったことを記録し、待機中の全員を起こす（起こされた側が改めてアイドル判定する）。
  markOutput(): void {
    this.lastOutputAt = Date.now();
    for (const waiter of this.waiters) waiter();
  }

  getLastOutputAt(): number {
    return this.lastOutputAt;
  }

  // 【補足】最大 waitMs ミリ秒待つ。idleMs が指定されていれば、その間出力が無い（アイドル）状態に
  // なった時点で早めに戻る。
  // - waitMs <= 0: 待たずに即 return
  // - idleMs <= 0: 単純に waitMs だけ待つ
  // - それ以外: 期限までループし、
  //   ・まだ一度も出力が無ければ、出力か期限まで待つ（出力ゼロでは「アイドル」と判定しない）
  //   ・最後の出力から idleMs 経過していれば return
  //   ・そうでなければ「アイドル成立までの残り」と「期限までの残り」の短い方だけ待つ
  // signal で中断されたら例外 'Terminal wait aborted.' を投げる。
  async wait(waitMs = 0, idleMs = 0, signal?: AbortSignal): Promise<void> {
    if (waitMs <= 0) return;
    if (idleMs <= 0) {
      await delay(waitMs, signal);
      return;
    }

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new Error('Terminal wait aborted.');
      }

      if (this.lastOutputAt === 0) {
        await this.waitForOutputOrTimeout(deadline - Date.now(), signal);
        continue;
      }

      const idleFor = Date.now() - this.lastOutputAt;
      const remainingIdle = idleMs - idleFor;
      if (remainingIdle <= 0) return;

      const remainingDeadline = deadline - Date.now();
      const waitFor = Math.min(remainingIdle, remainingDeadline);
      await this.waitForOutputOrTimeout(waitFor, signal);
    }
  }

  // 【補足】「次の出力」「タイムアウト」「中断」のいずれか最初に起きたものまで待つ。
  // コールバック型の API を new Promise で包む典型パターン。どの経路で終わっても cleanup() で
  // タイマー・待機者登録・abort リスナーをすべて外し、リークを防ぐ。
  // timer.unref?.() は、このタイマーだけが残っている場合に Node プロセスの終了を妨げないための指定。
  private async waitForOutputOrTimeout(
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (waitMs <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(onOutput);
        signal?.removeEventListener('abort', onAbort);
      };
      const onOutput = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('Terminal wait aborted.'));
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, waitMs);
      timer.unref?.();
      this.waiters.add(onOutput);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
