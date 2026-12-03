/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴に出る情報/エラーなどのステータスメッセージ
// （StatusMessages.tsx の InfoMessage / ErrorMessage）のテスト。
// - サブスクリプションのクォータ超過エラーが CLI の表示言語（ここでは中国語）で整形されること
// - ログイン成功時のサマリー（presentation="subscription-success"）が省略されずに全行出ること
// - linkUrl/linkText を渡すと ink-link によるクリック可能なリンクとして描画されること
// を検証する。
import type React from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { ErrorMessage, InfoMessage } from './StatusMessages.js';
import { initializeI18n, setLanguageAsync, t } from '../../../i18n/index.js';
import { parseAndFormatApiError } from '@qwen-code/qwen-code-core/utils/errorParsing.js';

// 【補足】ink-link（端末のハイパーリンク機能 OSC 8 を使うライブラリ）をモックし、子要素をそのまま
// 返す。端末依存の制御文字を出さずに済み、どの url で呼ばれたかを mockLink で検証できる。
const mockLink = vi.fn(
  ({ children }: { children: React.ReactNode; url: string }): React.ReactNode =>
    children,
);

vi.mock('ink-link', () => ({
  default: (props: { children: React.ReactNode; url: string }) =>
    mockLink(props),
}));

describe('InfoMessage', () => {
  // 【補足】describe 名は InfoMessage だが、このケースは ErrorMessage を描画している。
  // parseAndFormatApiError に i18n の翻訳関数 t を渡し、402（支払い/クォータ）エラーを
  // 「週の枠を使い切った」「3 時間後に回復」「/upgrade」という案内文に変換できるかを確認する。
  // 言語設定はグローバル状態なので、finally で必ず 'en' に戻して他テストへの影響を防ぐ。
  it('renders the shared quota guidance in the CLI language', async () => {
    await initializeI18n('zh');
    const { lastFrame, unmount } = render(
      <ErrorMessage
        text={parseAndFormatApiError(
          {
            message: 'quota fallback',
            status: 402,
            subscriptionQuota: {
              type: 'subscription_quota',
              memberType: 'plus',
              resetAt: Math.floor(Date.now() / 1000) + 3 * 3600,
            },
          },
          undefined,
          t,
        )}
      />,
    );
    try {
      expect(lastFrame()).toContain('周额度已用完');
      expect(lastFrame()).toContain('3小时后恢复');
      expect(lastFrame()).toContain('/upgrade');
    } finally {
      unmount();
      await setLanguageAsync('en');
    }
  });
  it('renders all four subscription summary lines without truncating commands', () => {
    const { lastFrame, unmount } = render(
      <InfoMessage
        presentation="subscription-success"
        text={
          '✓ Signed in successfully · user@example.com\n✓ Current plan: Qwen Plus. Qwen Code is ready.\n  Model: qwen3.8-flash\n  Common commands: /usage   /upgrade   /model   /status   /logout'
        }
      />,
    );
    expect(lastFrame()).toContain('Signed in successfully · user@example.com');
    expect(lastFrame()).toContain('Current plan: Qwen Plus');
    expect(lastFrame()).toContain('Model: qwen3.8-flash');
    expect(lastFrame()).toContain(
      '/usage   /upgrade   /model   /status   /logout',
    );
    unmount();
  });

  it('renders a clickable link label when link metadata is provided', () => {
    const url = 'https://example.com/report';
    const { lastFrame } = render(
      <InfoMessage
        text="To submit your bug report, please open the following URL in your browser:"
        linkUrl={url}
        linkText="Open GitHub bug report form"
      />,
    );

    expect(lastFrame()).toContain(
      'To submit your bug report, please open the following URL in your browser:',
    );
    expect(lastFrame()).toContain('Open GitHub bug report form');
    expect(mockLink).toHaveBeenCalledWith({
      children: expect.anything(),
      url,
    });
  });
});
