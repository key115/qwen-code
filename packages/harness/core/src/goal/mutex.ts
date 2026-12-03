/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Promise-based async mutex for serializing access to shared
 * runtime state within GoalManager.
 *
 * 日本語
 * GoalManager 内の共有ランタイム状態へのアクセスを直列化するための、Promise ベースの非同期ミューテックス。
 *
 * 【補足】Java の synchronized / ReentrantLock に相当するが、JavaScript はシングルスレッドなので
 * 「await をまたぐ一連の処理」を他の非同期処理と交互に実行させないために使う。再入（reentrant）不可。
 * 使い方: const release = await mutex.acquire(); try { ... } finally { release(); }
 */

export class AsyncMutex {
  private _locked = false;
  private _waiting: Array<() => void> = [];

  // 【補足】ロックを取得し、解放用の関数を返す。ロック中なら待ち行列（_waiting）に resolve を積んで待つ。
  // 解放時は先頭の待機者だけを起こす。起きた側は while で再チェックするので、割り込みがあっても安全。
  async acquire(): Promise<() => void> {
    while (this._locked) {
      await new Promise<void>((resolve) => this._waiting.push(resolve));
    }
    this._locked = true;
    return () => {
      this._locked = false;
      const next = this._waiting.shift();
      if (next) next();
    };
  }
}
