/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: acp-bridge 側と SDK 側で二重に定義している「ワイヤ型」
// （wire type: HTTP/JSON でやり取りされるデータの型）の写しが一致しているかの検査。
// 実際のチェックは src/daemon/types-sync.ts 内の型レベルのアサーション（Assert<...>）で
// コンパイル時に行われ、不一致なら tsc がエラーになる。ここでは、その結果として
// export されている定数（全要素 true のタプル）を実行時にも参照し、
// 型チェックがビルドから外れていないこと・要素数が想定通りであることを確認している。
import { describe, expect, it } from 'vitest';
import {
  pendingInteractionWireTypesInSync,
  skillsSnapshotWireTypesInSync,
} from '../../src/daemon/types-sync.js';

describe('daemon pending interaction wire types', () => {
  // 【補足】保留中インタラクション（ツール実行許可の確認や、ユーザーへの質問）の 4 つの型が
  // 相互代入可能（mutually assignable）であること。
  it('keeps bridge and SDK mirrors mutually assignable', () => {
    expect(pendingInteractionWireTypesInSync).toEqual([true, true, true, true]);
  });

  // 【補足】スキル一覧スナップショットの型について、キーの過不足とオプショナル（?）の有無まで一致すること。
  it('keeps the skills snapshot mirror key- and optionality-complete', () => {
    expect(skillsSnapshotWireTypesInSync).toEqual([true, true, true]);
  });
});
