/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { ExternalAuthProgress } from './ExternalAuthProgress.js';

// 【補足】このファイルの役割: ExternalAuthProgress コンポーネント（外部プロバイダーの
// ブラウザ認証（OAuth 等）を待っている間に表示する進捗パネル）の単体テスト。
// ink-testing-library の render() は Ink（ターミナル向け React）をメモリ上に描画し、
// lastFrame() で「最後に画面に出た文字列」を取得できる。Java でいえば Swing 画面の
// スナップショットを文字列として検査するイメージ。

// 【補足】useKeypress はキー入力（stdin）を購読するフック。テストでは実際のキー入力を
// 扱わないので、何もしない vi.fn() に差し替えて stdin への依存を切り離している。
// vi.mock() はファイル内のどこに書いても import より先に実行される（巻き上げ / hoisting）。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

describe('ExternalAuthProgress', () => {
  // 【補足】onCancel が渡された（＝キャンセル可能な）ときに、利用者向けの操作ヒント
  // 「Esc to cancel」が表示されることを確認する。ヒントが消えると、ユーザーは
  // 認証待ちから抜ける方法が分からなくなる。
  it('shows cancel hint when cancel is available', () => {
    const onCancel = vi.fn();
    const { lastFrame } = render(
      <ExternalAuthProgress
        title="Provider Authentication"
        message="Open the authorization page if your browser does not launch automatically."
        detail="https://example.com/auth?example=1"
        onCancel={onCancel}
      />,
    );

    expect(lastFrame()).toContain('Esc to cancel');
  });
});
