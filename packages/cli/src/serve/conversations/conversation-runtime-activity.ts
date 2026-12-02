/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonDrainingError } from '../server/session-archive.js';

// 【補足】このファイルの役割: Conversations ランタイム（会話セッションの実行基盤）に対する
// 進行中の処理を数え、デーモン終了（drain）時に「新規受付の停止＋実行中処理の完了待ち」を行う
// ゲート（ConversationRuntimeActivityGate）を提供する。
// packages/cli/src/serve/server.ts で生成されて app.locals['conversationRuntimeActivity'] に置かれ、
// packages/cli/src/serve/run-qwen-serve.ts のシャットダウン処理から sealAndWait() が呼ばれる。
// routes（goals / scheduled-tasks 等）や server/pr-watch-deps.ts の処理が run() で包まれる。

// 【補足】Java でいう「カウント付きの読み取りロック＋シャットダウンフラグ」に近い仕組み。
// sealed=true 以降の run() は DaemonDrainingError で即拒否され、active が 0 になった時点で
// sealAndWait() の Promise が解決される。Node.js はシングルスレッドなので
// カウンタ操作に排他制御は不要。
export class ConversationRuntimeActivityGate {
  private sealed = false;
  private active = 0;
  private drain?: { promise: Promise<void>; resolve: () => void };

  // 【補足】ジェネリクス <T> で task の戻り値型をそのまま返す。finally により成功・失敗どちらでも
  // active を減らし、最後の 1 件が終わったら待機中の drain Promise を解決する。
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.sealed) {
      throw new DaemonDrainingError();
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      if (this.active === 0) {
        this.drain?.resolve();
        this.drain = undefined;
      }
    }
  }

  // 【補足】以後の新規 run() を拒否し、実行中の処理がすべて終わると解決する Promise を返す。
  // 複数回呼ばれても同じ Promise を共有する。`let resolve!:` の `!` は確定代入アサーション
  // （definite assignment assertion）で、Promise コンストラクタ内で同期的に代入されることを
  // コンパイラに伝えている。
  sealAndWait(): Promise<void> {
    this.sealed = true;
    if (this.active === 0) return Promise.resolve();
    if (!this.drain) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      this.drain = { promise, resolve };
    }
    return this.drain.promise;
  }
}
