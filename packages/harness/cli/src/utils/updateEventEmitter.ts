/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';

/**
 * A shared event emitter for application-wide communication
 * between decoupled parts of the CLI.
 */
// CLI の独立した各部分が、アプリケーション全体でやり取りする
// ために共有するイベントエミッター。
export const updateEventEmitter = new EventEmitter();

/** Call `listener` after each successful CLI update. Returns an unsubscribe. */
// CLI の更新に成功するたびに `listener` を呼び出す。
// 購読解除関数を返す。
export function onUpdateSuccess(listener: () => void): () => void {
  updateEventEmitter.on('update-success', listener);
  return () => {
    updateEventEmitter.off('update-success', listener);
  };
}
