/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: authConsent.ts の getConsentForOauth()（OAuth ログイン前にユーザーへ
// 「ブラウザで認証ページを開いてよいか」を確認する関数）の単体テスト。
// getConsentForOauth は mcp/authorization.ts や mcp/connector/oauth/provider.ts から、
// MCP サーバー等の OAuth 認証を始める直前に呼ばれる。
// 検証の観点は 2 つのモード:
// 1. 対話モード（TUI あり）: coreEvents に ConsentRequest イベントを emit し、UI 側の onConfirm で結果を受け取る
// 2. 非対話（headless）モード: node:readline で標準入力から [Y/n] を読む
// さらに AbortSignal によるキャンセルで、待機中の同意が reject されることも確認する。
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import readline from 'node:readline';
import process from 'node:process';
import { coreEvents } from './events.js';
import { getConsentForOauth } from './authConsent.js';
import { FatalAuthenticationError } from './errors.js';
import { writeToStdout } from './stdio.js';
import { isHeadlessMode } from './headless.js';

// 【補足】モックの意図: readline は自動モック（全関数が vi.fn() になる）にして、各テストで
// createInterface の戻り値を偽の readline に差し替える。headless.js はモード切替のため、
// stdio.js は実際の標準出力へ書き込まないために差し替えている。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される点が Java のモックと異なる。
vi.mock('node:readline');
vi.mock('./headless.js', () => ({
  isHeadlessMode: vi.fn(),
}));
vi.mock('./stdio.js', () => ({
  writeToStdout: vi.fn(),
  createWorkingStdio: vi.fn(() => ({
    stdout: process.stdout,
    stderr: process.stderr,
  })),
}));

describe('getConsentForOauth', () => {
  // 【補足】spyOn で差し替えたメソッドを各テストの前に元へ戻し、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】対話モード: isHeadlessMode() を false にし、UI（イベントリスナー）経由の同意フローを検証する。
  describe('in interactive mode', () => {
    beforeEach(() => {
      (isHeadlessMode as Mock).mockReturnValue(false);
    });

    // 【補足】listenerCount を 1 にして「UI がイベントを購読している」状態を作り、
    // emitConsentRequest のモックが即座に onConfirm(true) を呼ぶことでユーザーの承認を再現する。
    // プロンプトに固定文言「Opening authentication page in your browser.」が付くことも確認する。
    it('should emit consent request when UI listeners are present', async () => {
      const mockEmitConsentRequest = vi.spyOn(coreEvents, 'emitConsentRequest');
      vi.spyOn(coreEvents, 'listenerCount').mockReturnValue(1);

      mockEmitConsentRequest.mockImplementation((payload) => {
        payload.onConfirm(true);
      });

      const result = await getConsentForOauth('Login required.');

      expect(result).toBe(true);
      expect(mockEmitConsentRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: expect.stringContaining(
            'Login required. Opening authentication page in your browser.',
          ),
        }),
      );
    });

    // 【補足】prompt が空文字なら先頭に余計な空白を付けず、固定文言から始まることを確認する。
    it('should handle empty prompt correctly', async () => {
      const mockEmitConsentRequest = vi.spyOn(coreEvents, 'emitConsentRequest');
      vi.spyOn(coreEvents, 'listenerCount').mockReturnValue(1);

      mockEmitConsentRequest.mockImplementation((payload) => {
        payload.onConfirm(true);
      });

      await getConsentForOauth('');

      expect(mockEmitConsentRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: expect.stringMatching(
            /^Opening authentication page in your browser\./,
          ),
        }),
      );
    });

    // 【補足】キャンセル伝播の検証:
    // 1. emitConsentRequest は何もしない（ユーザーが応答しない）ようにモックする
    // 2. UI へ渡すペイロードに同じ AbortSignal が含まれること（UI 側がダイアログを閉じられるように）を確認
    // 3. abort() すると待機中の Promise が 'cancelled' で reject されること
    // 4. reject 後に onConfirm が呼ばれても例外にならない（遅れて届いた応答が無害である）こと
    it('propagates cancellation to the UI and rejects pending consent', async () => {
      vi.spyOn(coreEvents, 'listenerCount').mockReturnValue(1);
      const emit = vi
        .spyOn(coreEvents, 'emitConsentRequest')
        .mockImplementation(() => {});
      const controller = new AbortController();
      const result = getConsentForOauth(
        'Managed MCP authorization',
        controller.signal,
      );
      expect(emit.mock.calls[0][0].signal).toBe(controller.signal);
      controller.abort(new Error('cancelled'));
      await expect(result).rejects.toThrow('cancelled');
      emit.mock.calls[0][0].onConfirm(true);
    });

    // 【補足】UI でユーザーが拒否（onConfirm(false)）したら false が返ることを確認する。
    it('should return false when user declines via UI', async () => {
      const mockEmitConsentRequest = vi.spyOn(coreEvents, 'emitConsentRequest');
      vi.spyOn(coreEvents, 'listenerCount').mockReturnValue(1);

      mockEmitConsentRequest.mockImplementation((payload) => {
        payload.onConfirm(false);
      });

      const result = await getConsentForOauth('Login required.');

      expect(result).toBe(false);
    });

    // 【補足】対話モードなのに UI リスナーが 0 件（同意を聞く手段がない）場合は、黙って進めず
    // FatalAuthenticationError で失敗させることを確認する。
    it('should throw FatalAuthenticationError when no UI listeners are present', async () => {
      vi.spyOn(coreEvents, 'listenerCount').mockReturnValue(0);

      await expect(getConsentForOauth('Login required.')).rejects.toThrow(
        FatalAuthenticationError,
      );
    });
  });

  // 【補足】非対話（headless）モード: readline で端末から直接 [Y/n] を読むフローを検証する。
  describe('in non-interactive mode', () => {
    beforeEach(() => {
      (isHeadlessMode as Mock).mockReturnValue(true);
    });

    // 【補足】キャンセル時に readline インターフェースを必ず close() すること（finally 句）を確認する。
    // close しないと標準入力の読み取りが残り、プロセスが終了できなくなる。
    it('closes readline when pending consent is cancelled', async () => {
      const rl = { on: vi.fn(), close: vi.fn() };
      (readline.createInterface as Mock).mockReturnValue(rl);
      const controller = new AbortController();
      const result = getConsentForOauth('Login required.', controller.signal);
      controller.abort(new Error('cancelled'));
      await expect(result).rejects.toThrow('cancelled');
      expect(rl.close).toHaveBeenCalledOnce();
    });

    // 【補足】偽の readline の on('line', cb) が即座に 'y' を渡すことで、ユーザー入力を再現する。
    // terminal: true で作成されること、プロンプト文言が stdout に書かれることも確認する。
    it('should use readline to prompt for consent', async () => {
      const mockReadline = {
        on: vi.fn((event, callback) => {
          if (event === 'line') {
            callback('y');
          }
        }),
        close: vi.fn(),
      };
      (readline.createInterface as Mock).mockReturnValue(mockReadline);

      const result = await getConsentForOauth('Login required.');

      expect(result).toBe(true);
      expect(readline.createInterface).toHaveBeenCalledWith(
        expect.objectContaining({
          terminal: true,
        }),
      );
      expect(writeToStdout).toHaveBeenCalledWith(
        expect.stringContaining('Login required.'),
      );
    });

    // 【補足】[Y/n] の既定値は Yes なので、Enter だけ（空文字）でも承認扱いになることを確認する。
    it('should accept empty response as "yes"', async () => {
      const mockReadline = {
        on: vi.fn((event, callback) => {
          if (event === 'line') {
            callback('');
          }
        }),
        close: vi.fn(),
      };
      (readline.createInterface as Mock).mockReturnValue(mockReadline);

      const result = await getConsentForOauth('Login required.');

      expect(result).toBe(true);
    });

    // 【補足】'n' と入力したら false になることを確認する。
    it('should return false when user declines via readline', async () => {
      const mockReadline = {
        on: vi.fn((event, callback) => {
          if (event === 'line') {
            callback('n');
          }
        }),
        close: vi.fn(),
      };
      (readline.createInterface as Mock).mockReturnValue(mockReadline);

      const result = await getConsentForOauth('Login required.');

      expect(result).toBe(false);
    });
  });
});
