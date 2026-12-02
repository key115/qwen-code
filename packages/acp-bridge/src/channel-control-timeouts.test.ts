/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS,
  MAX_DAEMON_WORKSPACES,
} from './channel-control-timeouts.js';

// 【補足】このファイルの役割: channel-control-timeouts.ts が公開する定数の値を固定する
// 互換性テスト。これらの値はデーモン（packages/cli/src/serve/*）と SDK
// （packages/sdk-typescript/src/daemon/DaemonClient.ts）で共有されるため、
// 意図せず変わると両者のタイムアウト計算や公開 API の互換性が崩れる。
// 値を変更する場合はこのテストを意図的に更新する必要がある（変更の見落とし防止）。

describe('channel-control compatibility', () => {
  // 【補足】@deprecated の互換用エクスポートが従来どおり 25 であることを確認（外部利用者向け）。
  it('preserves the public legacy capacity export', () => {
    expect(MAX_DAEMON_WORKSPACES).toBe(25);
  });

  // 【補足】SDK の既定タイムアウトが「2（本処理 + ロールバック）× 25 ワークスペース ×
  // （停止 12 秒 + 起動 30 秒）+ 余裕 30 秒 = 2,130,000 ms」のままであることを確認。
  it('preserves the transaction and rollback timeout budget', () => {
    expect(CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS).toBe(2_130_000);
  });
});
