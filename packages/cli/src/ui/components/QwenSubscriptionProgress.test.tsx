/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubscriptionDeviceAuthorization } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import type { Key } from '../contexts/KeypressContext.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { QwenSubscriptionProgress } from './QwenSubscriptionProgress.js';

// 【補足】このファイルの役割: QwenSubscriptionProgress（Qwen サブスクリプションのサインイン待ち画面。
// ブラウザでのデバイス認可を待つ間に表示され、auth/SubscriptionDialog.tsx から使われる）のテスト。
// 検証項目: 待機中 UI の文言、「c」キーで認可リンクをクリップボードにコピー、Esc / Ctrl+C でキャンセル、
// 貼り付け・修飾キー付き・期限切れのときはコピーしないこと、エラー/タイムアウト表示後の任意キーで戻ること。
//
// 【補足】モックの意図:
// - useKeypress: 登録されたキー処理関数を onKey 変数に保存し、テストから疑似キーを直接渡すため。
// - copyToClipboard: 実際の OS クリップボードを触らず、呼ばれた引数だけを検証するため。
// - ink-link: 端末ハイパーリンクのエスケープシーケンスを出力に混ぜないため。
// - RespondingSpinner: アニメーションするスピナーを固定文字「⠋」に置き換え、出力を安定させるため。
//   async ファクトリ内で import('ink') しているのは、vi.mock が巻き上げられて通常 import より先に評価されるため。
vi.mock('../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));
vi.mock('../utils/commandUtils.js', () => ({ copyToClipboard: vi.fn() }));
vi.mock('ink-link', () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./RespondingSpinner.js', async () => {
  const { Text } = await import('ink');
  return { Spinner: () => <Text>⠋</Text> };
});

// 【補足】デバイス認可（device authorization grant）の応答を模したテストデータ。
// verification_uri_complete は user_code 込みの URL で、「c」キーでコピーされる対象。
// expiresAt はこの認可の有効期限（ミリ秒時刻）で、期限後はコピーを受け付けない。
const grant: SubscriptionDeviceAuthorization = {
  verification_uri: 'https://example.com/device',
  verification_uri_complete: 'https://example.com/device?user_code=ABC123',
  user_code: 'ABC123',
  device_code: 'test-device-code',
  expires_in: 600,
  interval: 5,
  expiresAt: 1000,
};
const key = (name: string): Key => ({
  name,
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  sequence: name,
});
let onKey: (key: Key) => void;

// 【補足】各テスト前の準備:
// 1. モックの呼び出し履歴をクリア。
// 2. Date だけを偽タイマー化し、現在時刻を 0 に固定（期限切れ判定を決定的にするため。setTimeout 等は本物のまま）。
// 3. copyToClipboard は成功（undefined で解決）する Promise を返すようにする。
// 4. useKeypress に渡されたハンドラを onKey に保存する。
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(0);
  vi.mocked(copyToClipboard).mockResolvedValue(undefined);
  vi.mocked(useKeypress).mockImplementation((handler) => {
    onKey = handler;
  });
});
afterEach(() => vi.useRealTimers());

// 【補足】認可情報ありの待機中画面: 旧 OAuth UI の「残り時間」「認可コード」表示は出さず、
// 「c」キーで user_code 入りの完全なリンクをコピーする。「c」単体ではキャンセルされず、
// Ctrl+C（ctrl: true の c）でキャンセルされることを検証する。
it('keeps the pending subscription UI and copies the complete link', () => {
  const onCancel = vi.fn();
  const ui = render(
    <QwenSubscriptionProgress
      status="waiting"
      deviceAuth={grant}
      onCancel={onCancel}
    />,
  );
  try {
    expect(ui.lastFrame()).toContain('Qwen Subscription');
    expect(ui.lastFrame()).toContain('⠋ Waiting for sign-in…');
    expect(ui.lastFrame()).not.toContain('Time remaining:');
    expect(ui.lastFrame()).not.toContain('Authorization code:');
    expect(ui.lastFrame()).toContain('c to copy link · Esc to cancel');
    onKey(key('c'));
    expect(copyToClipboard).toHaveBeenCalledWith(
      grant.verification_uri_complete,
    );
    expect(onCancel).not.toHaveBeenCalled();
    onKey({ ...key('c'), ctrl: true });
    expect(onCancel).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
  }
});

// 【補足】認可情報（deviceAuth）がまだ届いていない段階: コピーするリンクが無いので「c」も含め
// 通常キーは何もしない。Esc だけはキャンセルとして効くことを検証する。
it('keeps ordinary keys inert and cancels with Escape before a grant arrives', () => {
  const onCancel = vi.fn();
  const ui = render(
    <QwenSubscriptionProgress status="waiting" onCancel={onCancel} />,
  );
  try {
    expect(ui.lastFrame()).toContain('Waiting for sign-in…');
    onKey(key('a'));
    onKey(key('c'));
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    onKey(key('escape'));
    expect(onCancel).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
  }
});

// 【補足】次の場合はコピーしないことを検証する:
// - paste: true（貼り付けられた文字列の中の "c" をキー操作と誤認しないため）
// - meta: true（Alt/Option 等の修飾キー付きは別ショートカット扱い）
// - 現在時刻が grant.expiresAt に達した後（期限切れのリンクを渡さないため。元の認可の期限を基準にする）
it('does not copy pasted, modified or expired links, using the original grant deadline', () => {
  const ui = render(
    <QwenSubscriptionProgress
      status="waiting"
      deviceAuth={grant}
      onCancel={vi.fn()}
    />,
  );
  try {
    onKey({ ...key('c'), paste: true });
    onKey({ ...key('c'), meta: true });
    vi.setSystemTime(grant.expiresAt);
    onKey(key('c'));
    expect(copyToClipboard).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
});

// 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。%s に値が入る。
// エラー/タイムアウト時は渡されたメッセージをそのまま表示し続け、「Press any key」の案内後、
// どのキー（ここでは「c」）でも onCancel で認証画面へ戻る。その際「c」でもコピーは行わないことを確認する。
it.each(['error', 'timeout'] as const)(
  'keeps the supplied %s message until a key returns to authentication',
  (status) => {
    const onCancel = vi.fn();
    const ui = render(
      <QwenSubscriptionProgress
        status={status}
        deviceAuth={grant}
        message="Please try again later"
        onCancel={onCancel}
      />,
    );
    try {
      expect(ui.lastFrame()).toContain('Please try again later');
      expect(ui.lastFrame()).toContain('Press any key');
      expect(onCancel).not.toHaveBeenCalled();
      onKey(key('c'));
      expect(onCancel).toHaveBeenCalledOnce();
      expect(copyToClipboard).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  },
);
