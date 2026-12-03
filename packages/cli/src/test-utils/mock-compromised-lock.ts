/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import lockfile from 'proper-lockfile';
import { vi } from 'vitest';

// 【補足】このファイルの役割: ファイルロックライブラリ proper-lockfile の「ロック喪失（compromised）」を
// 擬似的に起こすテストヘルパー。ロックは定期的に更新（mtime を触る）されるが、別プロセスに奪われたり
// 更新に失敗したりすると onCompromised コールバックが呼ばれる。そうした異常時にアプリ側が
// クラッシュせず正しく後処理できるかを検証するために使う。
// 主な利用元: packages/cli/src/serve/server/session-archive.test.ts など。

/**
 * Simulates a proper-lockfile compromise on the next `lockfile.lock` call.
 * After a real compromise, proper-lockfile marks the lock released before
 * invoking `onCompromised`, so the later `release()` rejects with
 * `ERELEASED`; the mocked release reproduces that exact state.
 *
 * 日本語
 * 次の 1 回の `lockfile.lock` 呼び出しで、proper-lockfile のロック喪失（compromise）を再現する。
 * 実際にロックが失われた場合、proper-lockfile は `onCompromised` を呼ぶ前にロックを解放済みとして扱うため、
 * その後の `release()` は `ERELEASED` で reject される。モックの release はまさにその状態を再現する。
 * 【補足】流れ: lock() 呼び出し → 即座に onCompromised(ECOMPROMISED エラー) を呼ぶ →
 * 返す release 関数は常に ERELEASED で失敗する。戻り値の getLockedFile/getOnCompromised で、
 * どのファイルがロックされたか・どのコールバックが渡されたかをテストから確認できる。
 * mockImplementationOnce なので、2 回目以降の lock() は本物の実装に戻る。
 */
export function mockCompromisedLock() {
  let onCompromised: ((error: Error) => void) | undefined;
  let lockedFile: string | undefined;
  const lockSpy = vi
    .spyOn(lockfile, 'lock')
    .mockImplementationOnce(async (file, options) => {
      lockedFile = file;
      onCompromised = options?.onCompromised;
      onCompromised?.(
        Object.assign(new Error('lock lost'), { code: 'ECOMPROMISED' }),
      );
      return () =>
        Promise.reject(
          Object.assign(new Error('Lock is already released'), {
            code: 'ERELEASED',
          }),
        );
    });
  return {
    lockSpy,
    getLockedFile: () => lockedFile,
    getOnCompromised: () => onCompromised,
  };
}
