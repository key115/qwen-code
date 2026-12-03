/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./btw-tip.ts の shouldShowBtwTip() の単体テスト。
// shouldShowBtwTip() は「応答が長引いたときにスピナーへ /btw（応答を止めずに補助質問する
// コマンド）のヒントを出すか」を判定する純粋関数で、packages/cli/src/ui/AppContainer.tsx から呼ばれる。
// 判定条件（応答中・ヒント有効・未使用・30 秒以上経過）の各境界を個別に検証している。
import { describe, expect, it } from 'vitest';
import { shouldShowBtwTip } from './btw-tip.js';
import { StreamingState } from '../types.js';

describe('shouldShowBtwTip', () => {
  // 【補足】基本ケースと境界値: 30 秒ちょうどで表示、29.9 秒では非表示、
  // 一度でも /btw を使った（btwUseCount=1）ユーザーには長時間でも表示しない（しつこく勧めない）。
  it('shows on long turns until /btw has been used', () => {
    expect(
      shouldShowBtwTip({
        tipHistory: { btwUseCount: 0 },
        elapsedTime: 30,
        streamingState: StreamingState.Responding,
      }),
    ).toBe(true);
    expect(
      shouldShowBtwTip({
        tipHistory: { btwUseCount: 0 },
        elapsedTime: 29.9,
        streamingState: StreamingState.Responding,
      }),
    ).toBe(false);
    expect(
      shouldShowBtwTip({
        tipHistory: { btwUseCount: 1 },
        elapsedTime: 60,
        streamingState: StreamingState.Responding,
      }),
    ).toBe(false);
  });

  // 【補足】設定でヒントが無効化されている場合は tipHistory が null で渡される。その場合は常に非表示。
  it('stays hidden when tips are disabled', () => {
    expect(
      shouldShowBtwTip({
        tipHistory: null,
        elapsedTime: 60,
        streamingState: StreamingState.Responding,
      }),
    ).toBe(false);
  });

  // 【補足】ツール実行の承認待ち（WaitingForConfirmation）ではスピナー文言が「承認待ち」を
  // 知らせる唯一の表示なので、ヒントで上書きしてはいけない。アイドル（Idle）中も当然非表示。
  it('stays hidden while waiting for user confirmation', () => {
    expect(
      shouldShowBtwTip({
        tipHistory: { btwUseCount: 0 },
        elapsedTime: 60,
        streamingState: StreamingState.WaitingForConfirmation,
      }),
    ).toBe(false);
    expect(
      shouldShowBtwTip({
        tipHistory: { btwUseCount: 0 },
        elapsedTime: 0,
        streamingState: StreamingState.Idle,
      }),
    ).toBe(false);
  });
});
