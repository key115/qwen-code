/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import {
  captureEnvironmentBeforeLoad,
  getEnvironmentBeforeLoad,
  resetEnvironmentSnapshotForTesting,
} from './environment-snapshot.js';

// 【補足】このファイルの役割: environment-snapshot.ts の単体テスト。
// captureEnvironmentBeforeLoad() は、ワークスペースの .env などを process.env に読み込む「前」の環境変数を
// 一度だけ凍結（Object.freeze）したコピーとして保存する。後でユーザースコープのモデル設定を削除する際などに、
// 「ワークスペース由来の値が混ざっていない元の環境」を参照するために使われる。
// 取得は packages/cli/src/config/environment.ts と packages/cli/src/serve/fast-path-settings.ts、
// 参照は packages/cli/src/serve/run-qwen-serve.ts（modelSelectionBaseEnv）で行われる。
// afterEach でスタブした環境変数とスナップショットを毎回リセットし、テスト間で状態が残らないようにする。
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvironmentSnapshotForTesting();
});

// 【補足】最初の取得結果が保持され、2 回目の capture では上書きされない（`??=` で未設定時のみ代入）こと、
// スナップショットは凍結されていて、後から process.env を変えても影響を受けないことを確認する。
it('retains an immutable copy of the environment before the first load', () => {
  vi.stubEnv('QWEN_TEST_SNAPSHOT', 'shell');
  captureEnvironmentBeforeLoad();
  const snapshot = getEnvironmentBeforeLoad();

  vi.stubEnv('QWEN_TEST_SNAPSHOT', 'workspace');
  captureEnvironmentBeforeLoad();

  expect(getEnvironmentBeforeLoad()).toBe(snapshot);
  expect(snapshot?.['QWEN_TEST_SNAPSHOT']).toBe('shell');
  expect(Object.isFrozen(snapshot)).toBe(true);
  expect(process.env['QWEN_TEST_SNAPSHOT']).toBe('workspace');
});

// 【補足】テスト用のリセット関数で未取得状態に戻せること、その後の capture で新しい値を取れることを確認する。
it('allows a fresh capture after the test reset', () => {
  captureEnvironmentBeforeLoad();
  resetEnvironmentSnapshotForTesting();
  expect(getEnvironmentBeforeLoad()).toBeUndefined();

  vi.stubEnv('QWEN_TEST_SNAPSHOT', 'next-startup');
  captureEnvironmentBeforeLoad();
  expect(getEnvironmentBeforeLoad()?.['QWEN_TEST_SNAPSHOT']).toBe(
    'next-startup',
  );
});
