/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { renderHookWithProviders } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { useComposerStatus } from './useComposerStatus.js';
import { StreamingState } from '../types.js';
import { type SessionStatsState } from '../contexts/SessionContext.js';

// 【補足】このファイルの役割: useComposerStatus フック（入力欄まわりのステータス表示用の値をまとめて計算する）の
// 単体テスト。フック本体は ./useComposerStatus.ts で、components/StatusRow.tsx や components/Composer.tsx から呼ばれる。
// ここでは権限モード（permission mode）の短いラベルが UI 言語設定に従って翻訳されることだけを確認している。
// renderHookWithProviders は設定（settings）や UIState のコンテキスト（React Context）を用意した上でフックを描画する
// テスト用ヘルパー（../../test-utils/render.js）。

describe('useComposerStatus', () => {
  // 【補足】ui.language を zh-CN にしたとき、acceptEdits モード（ファイル編集を自動承認するモード）の
  // ラベルが中国語「接受编辑」になることを検証する。英語固定の文字列が紛れ込む退行を防ぐためのテスト。
  // cleanUiDetailsVisible=false・ストリーミング停止中・実行中フックなし、という「ビジーでない」状態にしているのは、
  // ビジー中はフック側がこのラベルを隠す（modeContentObj が null になる）ため。
  it('localizes the minimal permission mode label', async () => {
    const settings = createMockSettings({
      user: {
        path: '/read-only/settings.json',
        settings: { ui: { language: 'zh-CN' } },
        originalSettings: { ui: { language: 'zh-CN' } },
        readOnly: true,
      },
    });
    const { result, waitUntilReady, unmount } = await renderHookWithProviders(
      () => useComposerStatus(),
      {
        settings,
        uiState: {
          showPermissionModeIndicator: 'acceptEdits',
          cleanUiDetailsVisible: false,
          activeHooks: [],
          streamingState: StreamingState.Idle,
          isModelTurnActive: false,
          isCommandProgressActive: false,
          sessionStats: {
            lastPromptTokenCount: 0,
          } as SessionStatsState,
        },
      },
    );

    await waitUntilReady();
    expect(result.current.modeContentObj?.text).toBe('接受编辑');
    unmount();
  });
});
