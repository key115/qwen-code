/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { ProviderUpdatePrompt } from './ProviderUpdatePrompt.js';

// 【補足】このファイルの役割: ProviderUpdatePrompt（プロバイダー側のモデル一覧が更新されたときに
// 「追加/削除されたモデル」を知らせる確認ダイアログ。DialogManager.tsx から表示される）の文言テスト。
// 特に「選択中のモデルが削除される場合の警告文」が誤解を招かない内容かを検証する。

// 【補足】キー入力フック useKeypress をモック化する。本物は標準入力（stdin）を購読するため、
// テストでは何もしない関数（vi.fn()）に置き換えて描画内容だけを検証できるようにしている。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される点が Java の Mockito と異なる。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

// 【補足】vi.mocked() は型だけをモック型に変換するヘルパー（実行時は同じ関数）。mockClear 等を型安全に呼べる。
const mockedUseKeypress = vi.mocked(useKeypress);

describe('ProviderUpdatePrompt', () => {
  beforeEach(() => {
    mockedUseKeypress.mockClear();
  });

  // 【補足】選択中モデルが削除対象（currentModelAffected: true）のとき、
  // 「/model で新しいモデルを選んでください」と案内し、「自動で切り替わる（will switch）」とは
  // 約束しないことを検証する。実際には自動切替しないので、誤った期待を与えないための回帰テスト。
  // 'undefined' が出ないことも確認し、文言テンプレートへの値埋め込み漏れを検知している。
  it('does not promise an automatic model switch', () => {
    const { lastFrame } = renderWithProviders(
      <ProviderUpdatePrompt
        entries={[
          {
            providerLabel: 'Coding Plan',
            diff: {
              added: ['new-model'],
              removed: ['removed-model'],
              currentModelAffected: true,
            },
          },
        ]}
        onConfirm={vi.fn()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Your selected model is being removed');
    expect(frame).toContain('choose a new one with /model');
    expect(frame).not.toContain('will switch');
    expect(frame).not.toContain('undefined');
  });

  // 【補足】選択中モデルが影響を受けない場合は、削除警告を出さないことを検証（不要な警告で利用者を混乱させない）。
  it('does not show the removed-model warning when the selected model is unaffected', () => {
    const { lastFrame } = renderWithProviders(
      <ProviderUpdatePrompt
        entries={[
          {
            providerLabel: 'Coding Plan',
            diff: {
              added: ['new-model'],
              removed: [],
              currentModelAffected: false,
            },
          },
        ]}
        onConfirm={vi.fn()}
      />,
    );

    expect(lastFrame() ?? '').not.toContain(
      'Your selected model is being removed',
    );
  });
});
