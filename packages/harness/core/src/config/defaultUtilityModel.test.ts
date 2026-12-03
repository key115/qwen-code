/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/defaultUtilityModel.ts の getDefaultUtilityModel() のテスト。
// この関数は要約・タイトル生成などの軽量タスク用の既定モデル名を返す。
// モデルカタログ（プロバイダーのモデル一覧）が取得できない状況でも
// 固定値 'lite' を返し、カタログへ問い合わせないことを保証する。

import { describe, expect, it } from 'vitest';
import { stubSnapshotSource } from '../test-utils/listed-model.js';
import { getDefaultUtilityModel } from './defaultUtilityModel.js';

describe('getDefaultUtilityModel', () => {
  // 【補足】カタログ取得（listModels）を失敗させるモックを仕込んだうえで、
  // それでも 'lite' が返り、かつ listModels が一度も呼ばれないことを確認する。
  // カタログ取得はネットワーク越しで遅い/失敗しうるため、既定モデル決定がそれに依存すると
  // オフライン時などに軽量タスクが動かなくなる。stubSnapshotSource() は
  // test-utils/listed-model.ts にある、ModelProviderManager を差し替えた Config 風スタブ。
  it('uses lite without a catalog dependency', async () => {
    const snapshot = stubSnapshotSource();
    snapshot.manager.listModels.mockRejectedValue(
      new Error('catalog unavailable'),
    );
    expect(await getDefaultUtilityModel(snapshot.source)).toBe('lite');
    expect(snapshot.manager.listModels).not.toHaveBeenCalled();
  });
});
