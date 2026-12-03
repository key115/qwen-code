/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// React import not needed for test files
// （テストファイルでは React の import は不要。JSX は自動ランタイム（react-jsx）で変換されるため）
//
// 【補足】このファイルの役割: QwenOAuthProgress（Qwen OAuth のデバイス認可フロー中に表示する進捗画面。
// 認可 URL・残り時間・「Esc でキャンセル」を表示し、期限切れで onTimeout を呼ぶ）の詳細テスト。
// 認証ダイアログ（DialogManager.tsx 経由）から使われる。
// 検証項目: 読み込み中/認可待ち/タイムアウトの各状態の表示、残り時間の書式（m:ss）とカウントダウン、
// 期限切れ時の onTimeout 呼び出し、Esc でのキャンセル、タイムアウト状態では任意キーで戻ること。
// vi.useFakeTimers() で setInterval 等を偽タイマー化し、vi.advanceTimersByTime() で時間を進めて検証する。
import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QwenOAuthProgress } from './QwenOAuthProgress.js';
import type { DeviceAuthorizationData } from '@qwen-code/qwen-code-core';
import { useKeypress } from '../hooks/useKeypress.js';
import type { Key } from '../contexts/KeypressContext.js';

// Mock useKeypress hook
// （useKeypress フックをモック化。登録されたキー処理関数を捕まえて、疑似キーを直接渡すため）
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

// Mock ink-link
// （ink-link をモック化。端末ハイパーリンクのエスケープシーケンスを出さず、子要素の文字列だけを描画させる）
vi.mock('ink-link', () => ({
  default: ({ children }: { children: React.ReactNode; url: string }) =>
    children,
}));

describe('QwenOAuthProgress', () => {
  const mockOnTimeout = vi.fn();
  const mockOnCancel = vi.fn();
  const mockedUseKeypress = vi.mocked(useKeypress);
  let keypressHandler: ((key: Key) => void) | null = null;

  // 【補足】デバイス認可レスポンス（DeviceAuthorizationData）のテストデータを作る。
  // expires_in は有効期限（秒）で、残り時間表示の初期値になる（300 秒 = 5:00）。
  // overrides で一部の項目だけ差し替えられる。
  const createMockDeviceAuth = (
    overrides: Partial<DeviceAuthorizationData> = {},
  ): DeviceAuthorizationData => ({
    verification_uri: 'https://example.com/device',
    verification_uri_complete: 'https://example.com/device?user_code=ABC123',
    user_code: 'ABC123',
    expires_in: 300,
    device_code: 'test-device-code',
    ...overrides,
  });

  const mockDeviceAuth = createMockDeviceAuth();

  // 【補足】共通のコールバックを付けて描画するヘルパー。authStatus はユニオン型（列挙した文字列のどれか）で、
  // Java の enum に近いが実体はただの文字列リテラル。
  const renderComponent = (
    props: Partial<{
      deviceAuth: DeviceAuthorizationData;
      authStatus:
        | 'idle'
        | 'polling'
        | 'success'
        | 'error'
        | 'timeout'
        | 'rate_limit';
      authMessage: string | null;
    }> = {},
  ) =>
    render(
      <QwenOAuthProgress
        onTimeout={mockOnTimeout}
        onCancel={mockOnCancel}
        {...props}
      />,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    keypressHandler = null;

    // Mock useKeypress to capture the handler
    // （useKeypress に渡されたハンドラを keypressHandler に保存する）
    mockedUseKeypress.mockImplementation((handler) => {
      keypressHandler = handler;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】deviceAuth がまだ無い（認可サーバーからの応答待ち）状態の表示。
  describe('Loading state (no deviceAuth)', () => {
    it('should render loading state when deviceAuth is not provided', () => {
      const { lastFrame } = renderComponent();

      const output = lastFrame();
      expect(output).toContain('Waiting for Qwen OAuth authentication...');
      expect(output).toContain('Esc to cancel');
    });

    it('should render loading state with single border', () => {
      const { lastFrame } = renderComponent();
      const output = lastFrame();

      // Should contain the auth title even in loading state
      // （読み込み中でも認証画面のタイトルは表示されるはず）
      expect(output).toContain('Qwen OAuth Authentication');
      // Loading state shows time remaining with default timeout
      // （読み込み中は既定のタイムアウト値で残り時間を表示する）
      expect(output).toContain('Time remaining:');
    });
  });

  // 【補足】deviceAuth を受け取った後（ユーザーのブラウザでの認可待ち）の表示。
  // 認可 URL と残り時間（expires_in を m:ss 形式に整形）が出ることを検証する。
  describe('Authenticated state (with deviceAuth)', () => {
    it('should render authentication flow when deviceAuth is provided', () => {
      const { lastFrame } = renderComponent({ deviceAuth: mockDeviceAuth });

      const output = lastFrame();
      expect(output).toContain('Waiting for authorization');
      expect(output).toContain('Time remaining: 5:00');
      expect(output).toContain('Esc to cancel');
    });

    it('should display correct URL in auth URL display', () => {
      const customAuth = createMockDeviceAuth({
        verification_uri_complete: 'https://custom.com/auth?code=XYZ789',
      });

      const { lastFrame } = renderComponent({
        deviceAuth: customAuth,
      });

      expect(lastFrame()).toContain('https://custom.com/auth?code=XYZ789');
    });

    it('should format time correctly', () => {
      const deviceAuthWithCustomTime: DeviceAuthorizationData = {
        ...mockDeviceAuth,
        expires_in: 125, // 2 minutes and 5 seconds （2 分 5 秒のケース）
      };

      const { lastFrame } = render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={deviceAuthWithCustomTime}
        />,
      );

      const output = lastFrame();
      expect(output).toContain('Time remaining: 2:05');
    });

    it('should format single digit seconds with leading zero', () => {
      const deviceAuthWithCustomTime: DeviceAuthorizationData = {
        ...mockDeviceAuth,
        expires_in: 67, // 1 minute and 7 seconds （1 分 7 秒。秒は 2 桁ゼロ埋めで 1:07）
      };

      const { lastFrame } = render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={deviceAuthWithCustomTime}
        />,
      );

      const output = lastFrame();
      expect(output).toContain('Time remaining: 1:07');
    });
  });

  // 【補足】カウントダウンタイマーの検証。偽タイマーで 1 秒ずつ進め、rerender で最新の描画を取り直す。
  describe('Timer functionality', () => {
    it('should countdown and call onTimeout when timer expires', async () => {
      const deviceAuthWithShortTime: DeviceAuthorizationData = {
        ...mockDeviceAuth,
        expires_in: 2, // 2 seconds （2 秒で期限切れになる設定）
      };

      const { rerender } = render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={deviceAuthWithShortTime}
        />,
      );

      // Advance timer by 1 second
      // （タイマーを 1 秒進める）
      vi.advanceTimersByTime(1000);
      rerender(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={deviceAuthWithShortTime}
        />,
      );

      // Advance timer by another second to trigger timeout
      // （さらに 1 秒進めて残り 0 秒にし、タイムアウトを発生させる → onTimeout がちょうど 1 回呼ばれるはず）
      vi.advanceTimersByTime(1000);
      rerender(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={deviceAuthWithShortTime}
        />,
      );

      expect(mockOnTimeout).toHaveBeenCalledTimes(1);
    });

    it('should update time remaining display', async () => {
      const { lastFrame, rerender } = render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );

      // Initial time should be 5:00
      // （初期値は 5:00 のはず）
      expect(lastFrame()).toContain('Time remaining: 5:00');

      // Advance by 1 second
      // （1 秒進める）
      vi.advanceTimersByTime(1000);
      rerender(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );

      // Should now show 4:59
      // （4:59 と表示されるはず）
      expect(lastFrame()).toContain('Time remaining: 4:59');
    });

    it('should use default 300 second timeout when deviceAuth is null', () => {
      const { lastFrame } = render(
        <QwenOAuthProgress onTimeout={mockOnTimeout} onCancel={mockOnCancel} />,
      );

      // Should show default 5:00 (300 seconds) timeout
      // （既定のタイムアウト 5:00 = 300 秒を表示するはず）
      expect(lastFrame()).toContain('Time remaining: 5:00');

      // The timer functionality is already tested in other tests,
      // this test mainly verifies the default timeout value is used
      //
      // 日本語
      // タイマーの動作自体は他のテストで検証済み。
      // このテストは主に既定のタイムアウト値が使われることを確認する。
    });
  });

  // 【補足】「Waiting for authorization...」の末尾ドットが 500ms ごとに変化するアニメーションの検証。
  // 【注意: 実装との差異】テスト名は「ドットが循環する」だが、実際の検証は各時点で本文が表示され続けることだけで、
  // ドットの数そのものは確認していない（アニメーション中に表示が崩れないことの確認にとどまる）。
  describe('Animated dots', () => {
    it('should cycle through animated dots', async () => {
      const { lastFrame, rerender } = render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );

      // Initial state should show '...' (default value)
      // （初期状態では既定値の '...' が表示されるはず）
      const initialOutput = lastFrame();
      expect(initialOutput).toContain('Waiting for authorization');

      // Advance by 500ms to cycle animation
      // （500ms 進めてアニメーションを 1 コマ進める）
      vi.advanceTimersByTime(500);
      rerender(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );
      const after500ms = lastFrame();
      expect(after500ms).toContain('Waiting for authorization');

      // Advance by another 500ms to continue animation
      // （さらに 500ms 進めてアニメーションを続ける）
      vi.advanceTimersByTime(500);
      rerender(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );
      const after1000ms = lastFrame();
      expect(after1000ms).toContain('Waiting for authorization');

      // Advance by another 500ms to complete cycle
      // （さらに 500ms 進めて 1 周させる）
      vi.advanceTimersByTime(500);
      rerender(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );
      const after1500ms = lastFrame();
      expect(after1500ms).toContain('Waiting for authorization');
    });
  });

  // 【補足】キー操作: Esc（読み込み中・認可待ちどちらでも）でキャンセルし、それ以外のキーでは何もしない。
  describe('User interactions', () => {
    it('should call onCancel when ESC key is pressed', () => {
      render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );

      // Simulate ESC key press
      // （Esc キーの押下を疑似的に発生させる）
      if (keypressHandler) {
        keypressHandler({
          name: 'escape',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\u001b',
        });
      }

      expect(mockOnCancel).toHaveBeenCalledTimes(1);
    });

    it('should call onCancel when ESC is pressed in loading state', () => {
      render(
        <QwenOAuthProgress onTimeout={mockOnTimeout} onCancel={mockOnCancel} />,
      );

      // Simulate ESC key press
      // （Esc キーの押下を疑似的に発生させる）
      if (keypressHandler) {
        keypressHandler({
          name: 'escape',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\u001b',
        });
      }

      expect(mockOnCancel).toHaveBeenCalledTimes(1);
    });

    it('should not call onCancel for other key presses', () => {
      render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );

      // Simulate other key presses
      // （Esc 以外のキー（a / Enter / Space）を押す）
      if (keypressHandler) {
        keypressHandler({
          name: 'a',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'a',
        });
        keypressHandler({
          name: 'return',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\r',
        });
        keypressHandler({
          name: 'space',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: ' ',
        });
      }

      expect(mockOnCancel).not.toHaveBeenCalled();
    });
  });

  // 【補足】props の変化に応じた表示の検証。deviceAuth が null に戻ったら読み込み中表示へ戻る
  // （例: 認可をやり直すために新しいデバイスコードを取得し直している間）。
  describe('Props changes', () => {
    it('should display initial timer value from deviceAuth', () => {
      const deviceAuthWith10Min: DeviceAuthorizationData = {
        ...mockDeviceAuth,
        expires_in: 600, // 10 minutes （10 分のケース）
      };

      const { lastFrame } = render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={deviceAuthWith10Min}
        />,
      );

      expect(lastFrame()).toContain('Time remaining: 10:00');
    });

    it('should reset to loading state when deviceAuth becomes null', () => {
      const { rerender, lastFrame } = render(
        <QwenOAuthProgress
          onTimeout={mockOnTimeout}
          onCancel={mockOnCancel}
          deviceAuth={mockDeviceAuth}
        />,
      );

      // Initially shows waiting for authorization
      // （最初は「認可待ち」表示）
      expect(lastFrame()).toContain('Waiting for authorization');

      rerender(
        <QwenOAuthProgress onTimeout={mockOnTimeout} onCancel={mockOnCancel} />,
      );

      expect(lastFrame()).toContain('Waiting for Qwen OAuth authentication...');
      expect(lastFrame()).not.toContain('Waiting for authorization');
    });
  });

  // 【補足】authStatus='timeout'（認可の期限切れ）状態の表示とキー操作。
  // authMessage が渡されればそれを、無ければ既定の期限切れメッセージを表示し、
  // どのキーでも onCancel を呼んで認証方式の選択画面へ戻る。
  describe('Timeout state', () => {
    it('should render timeout state when authStatus is timeout', () => {
      const { lastFrame } = renderComponent({
        authStatus: 'timeout',
        authMessage: 'Custom timeout message',
      });

      const output = lastFrame();
      expect(output).toContain('Qwen OAuth Authentication Timeout');
      expect(output).toContain('Custom timeout message');
      expect(output).toContain(
        'Press any key to return to authentication type selection.',
      );
    });

    it('should render default timeout message when no authMessage provided', () => {
      const { lastFrame } = renderComponent({
        authStatus: 'timeout',
      });

      const output = lastFrame();
      expect(output).toContain('Qwen OAuth Authentication Timeout');
      expect(output).toContain(
        'OAuth token expired (over 300 seconds). Please select authentication method again.',
      );
    });

    it('should call onCancel for any key press in timeout state', () => {
      renderComponent({
        authStatus: 'timeout',
      });

      // Simulate any key press
      // （任意のキー押下を疑似的に発生させる）
      if (keypressHandler) {
        keypressHandler({
          name: 'a',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'a',
        });
      }
      expect(mockOnCancel).toHaveBeenCalledTimes(1);

      // Reset mock and try enter key
      // （モックをリセットして Enter キーも試す）
      mockOnCancel.mockClear();
      if (keypressHandler) {
        keypressHandler({
          name: 'return',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\r',
        });
      }
      expect(mockOnCancel).toHaveBeenCalledTimes(1);
    });
  });
});
