/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared traversal steps keep synchronous readers and bounded resume identical. （共通の走査ステップを使うことで、同期リーダーと上限付きレジューム処理の挙動を完全に一致させる。） */
// 【補足】このファイルの役割: トランスクリプト走査処理を「ジェネレーター（Generator）」として書き、
// それを 2 通りの方法で実行するためのヘルパー。
// - drainTranscriptSteps: 同期的に最後まで一気に回す（同期 API 用）。
// - runTranscriptSteps: 256 ステップごとにイベントループへ制御を返しつつ非同期で回す（レジューム用）。
// 走査ロジック本体は 1 つで済むため、同期版と非同期版で結果がずれない。
// 主な利用元: transcript/graph-resolver.ts、repository.ts、compatibility.ts、resume-reader.ts、index.ts。
import { setImmediate } from 'node:timers/promises';
import type { ResumeReadAttempt } from './resume-read-budget.js';

// 【補足】ジェネレーターを done になるまで next() し続け、最終的な戻り値（return した値）を返す。
// Generator<void, T> は「yield 値は使わない（void）、最後に T を返す」という型。yield は単なる
// 「ここで一息ついてよい」という区切り点として使われている。
export function drainTranscriptSteps<T>(steps: Generator<void, T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

// 【補足】協調的マルチタスク（cooperative multitasking）版の実行器。
// 1. attempt.check() で中断・タイムアウトなどを確認（違反なら例外が飛ぶ）。
// 2. 最大 256 ステップだけ同期で進める。完了したら再チェックして値を返す。
// 3. setImmediate() を await してイベントループに制御を返す。巨大な履歴でも
//    Node.js のシングルスレッドを占有せず、UI 描画や他の I/O が止まらない。
// finally の steps.return() は、例外や中断で抜けたときにジェネレーター側の finally も
// 確実に実行させる（Java の try-with-resources でのクローズに近い後始末）。
export async function runTranscriptSteps<T>(
  steps: Generator<void, T>,
  attempt: ResumeReadAttempt,
): Promise<T> {
  try {
    for (;;) {
      attempt.check();
      for (let i = 0; i < 256; i++) {
        const next = steps.next();
        if (next.done) {
          attempt.check();
          return next.value;
        }
      }
      await setImmediate();
    }
  } finally {
    steps.return(undefined as T);
  }
}
