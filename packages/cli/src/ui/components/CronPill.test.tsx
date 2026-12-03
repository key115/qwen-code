/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <CronPill />（CronPill.tsx）のテスト。
// CronPill は、定期実行（cron）として登録されたスケジュール済みタスクの件数を小さなバッジ（pill）で表示する部品。
// 件数 0 なら何も描画せず、1 件以上なら「◎ N scheduled tasks」と表示することを確認する。
// 【補足】'︎' は直前の記号を絵文字ではなくテキストとして表示させる異体字セレクタ（variation selector）。
import { describe, expect, it } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { CronPill } from './CronPill.js';

describe('CronPill', () => {
  it('renders nothing when there are no scheduled tasks', () => {
    const { lastFrame, unmount } = renderWithProviders(<CronPill count={0} />);
    expect(lastFrame()).toBe('');
    unmount();
  });

  it('renders the active scheduled task count', () => {
    const { lastFrame, unmount } = renderWithProviders(<CronPill count={2} />);
    expect(lastFrame()).toContain('◎\uFE0E 2 scheduled tasks');
    unmount();
  });
});
