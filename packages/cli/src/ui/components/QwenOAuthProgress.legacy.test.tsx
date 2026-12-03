/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { expect, it, vi } from 'vitest';
import { QwenOAuthProgress } from './QwenOAuthProgress.js';

// 【補足】このファイルの役割: 旧来の Qwen OAuth（デバイス認可フロー）用進捗 UI である
// QwenOAuthProgress が、新しい「Qwen Subscription」サインイン UI（QwenSubscriptionProgress）と
// 混ざらずに従来どおりの表示を保つことを確認する回帰テスト。
// - useKeypress はキー入力購読を無効化するためにモック化。
// - ink-link（端末のハイパーリンク表示）は子要素をそのまま返すだけのダミーに置き換え、
//   端末依存のエスケープシーケンスが出力に混ざらないようにしている。
vi.mock('../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));
vi.mock('ink-link', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));

// 【補足】deviceAuth は OAuth デバイス認可（RFC 8628）のレスポンス相当。
// user_code をユーザーがブラウザで入力し、CLI 側は authStatus="polling" で完了をポーリング待ちしている状態を再現する。
// 旧 UI の見出し・残り時間表示が出て、サブスクリプション UI の文言が出ないことを検証する。
// try/finally で必ず unmount し、タイマー等がテスト後に残らないようにしている。
it('keeps the legacy OAuth progress UI separate from subscription sign-in', () => {
  const ui = render(
    <QwenOAuthProgress
      deviceAuth={{
        device_code: 'legacy-device',
        user_code: 'LEGACY',
        verification_uri: 'https://example.com/device',
        verification_uri_complete: 'https://example.com/device?code=LEGACY',
        expires_in: 300,
      }}
      authStatus="polling"
      onTimeout={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  try {
    expect(ui.lastFrame()).toContain('Qwen OAuth Authentication');
    expect(ui.lastFrame()).toContain('Time remaining:');
    expect(ui.lastFrame()).not.toContain('Qwen Subscription');
    expect(ui.lastFrame()).not.toContain('Opening chat.qwen.ai');
  } finally {
    ui.unmount();
  }
});
