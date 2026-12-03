/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useSettingsCommand フック（useSettingsCommand.ts）の単体テスト。
// このフックは /settings で開く設定ダイアログの「開いているかどうか」の状態と、開く/閉じる関数だけを持つ。
// 呼び出し元は ui/AppContainer.tsx で、返り値の isSettingsDialogOpen がダイアログ表示の切り替えに使われる。
// renderHook（test-utils/render.js）は React コンポーネントの外でフックを動かすためのテスト用ヘルパー。
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { renderHook } from '../../test-utils/render.js';

import { useSettingsCommand } from './useSettingsCommand.js';

describe('useSettingsCommand', () => {
  // 【補足】open → true、close → false と状態が切り替わることを確認する。
  // act() は React の状態更新を確定させてから次の行へ進めるためのラッパー（これがないと更新前の値を読んでしまう）。
  it('opens and closes the settings dialog', async () => {
    const { result } = await renderHook(() => useSettingsCommand());

    act(() => result.current.openSettingsDialog());

    expect(result.current.isSettingsDialogOpen).toBe(true);

    act(() => result.current.closeSettingsDialog());

    expect(result.current.isSettingsDialogOpen).toBe(false);
  });
});
