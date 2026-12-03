/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイルロックライブラリ proper-lockfile の「ロックが奪われた（compromised）」状態を
// テストで再現するためのモックヘルパー。proper-lockfile はロックファイルの更新（mtime の定期更新）に
// 失敗したり他プロセスに奪われたりすると onCompromised コールバックを呼ぶ。実際にこの状態を作るのは難しいため、
// lockfile.lock を 1 回だけ差し替えて即座に onCompromised を発火させる。
// 主な利用元: packages/core/src/skills/skill-curator.test.ts、packages/core/src/agents/workspace-agents/store.test.ts、
// packages/core/src/agents/team/tasks.test.ts（ロック喪失時でも処理が安全に終わるかの検証）。
// packages/cli/src/test-utils/mock-compromised-lock.ts にも同種のヘルパーがある。

import lockfile from 'proper-lockfile';
import { vi } from 'vitest';

/**
 * Simulates a proper-lockfile compromise on the next `lockfile.lock` call.
 * After a real compromise, proper-lockfile marks the lock released before
 * invoking `onCompromised`, so the later `release()` rejects with
 * `ERELEASED`; the mocked release reproduces that exact state.
 *
 * 日本語
 * 次の `lockfile.lock` 呼び出しで proper-lockfile のロック喪失（compromise）を模擬する。
 * 実際のロック喪失では、proper-lockfile は `onCompromised` を呼ぶ前にロックを解放済みとして扱うため、
 * その後の `release()` は `ERELEASED` で reject される。モックの release もまさにその状態を再現する。
 *
 * 【補足】処理の流れ:
 * 1. vi.spyOn で lockfile.lock を監視し、mockImplementationOnce で次の 1 回だけ偽の実装に置き換える。
 * 2. 偽の lock は、渡されたファイルパスと onCompromised を記録し、すぐに ECOMPROMISED エラーで onCompromised を呼ぶ。
 * 3. 戻り値の release 関数は常に ERELEASED で reject する Promise を返す。
 * 戻り値の lockSpy / getLockedFile / getOnCompromised で、テスト側が呼び出し回数や対象ファイルを検証できる。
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
