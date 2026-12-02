/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Writable } from 'node:stream';

export function flushOutput(
  stream: Writable,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cancel = () => resolve();
    signal.addEventListener('abort', cancel, { once: true });
    // A write callback fences all preceding writes, including a short tail
    // that does not generate another drain event.
    //
    // 日本語
    // 書き込みのコールバックは、それより前の書き込みが全部完了したことを示す。
    // 追加の drain イベントを発生させない少量の末尾データも含む。
    stream.write(Buffer.alloc(0), (error) => {
      signal.removeEventListener('abort', cancel);
      if (error) {
        // Writable emits its error after callbacks; let the owner cancel first.
        //
        // 日本語
        // Writable はコールバックの後にエラーを通知する。先に所有側でキャンセルできるようにする。
        setImmediate(() => (signal.aborted ? resolve() : reject(error)));
      } else resolve();
    });
  });
}
