/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  openBrowserSecurely,
  openEnterpriseUsage,
} from './secure-browser-launcher.js';

// 【補足】このファイルの役割: secure-browser-launcher.ts の openBrowserSecurely() / openEnterpriseUsage() のテスト。
// OAuth 認証（mcp/connector/oauth/provider.ts）やサブスクリプション画面
// （cli/src/ui/auth/use-subscription.ts など）で、URL を OS 既定のブラウザで開く関数。
// 「安全に」とは: シェル（cmd.exe / PowerShell / sh）を経由せず execFile で引数として URL を渡すことで、
// URL に仕込まれた `$(...)` などのコマンドインジェクション（command injection）を防ぐこと。
// http/https 以外のプロトコルや制御文字を含む URL も拒否する。
// process.platform を Object.defineProperty で書き換え、OS ごとのコマンド選択を検証している。

// Create mock function using vi.hoisted
// （訳）vi.hoisted でモック関数を作る（vi.mock のファクトリーより先に評価させるため）
const mockExecFile = vi.hoisted(() => vi.fn());

// Mock modules
// （訳）モジュールをモック化する
// 【補足】実装は promisify(execFile) で Promise 版 execFile を作っているので、promisify 自体を
// 「常に mockExecFile を返す関数」に差し替え、実際のプロセス起動を防いでいる。
vi.mock('node:child_process');
vi.mock('node:util', () => ({
  promisify: () => mockExecFile,
}));

describe('secure-browser-launcher', () => {
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFile.mockResolvedValue({ stdout: '', stderr: '' });
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  function setPlatform(platform: string) {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
    });
  }

  // 【補足】URL の事前検証: http/https のみ許可、不正な URL や改行・NUL 等の制御文字を含む URL は拒否。
  // 制御文字は、コマンドラインに渡された際に別コマンドとして解釈される危険があるため。
  describe('URL validation', () => {
    it('should allow valid HTTP URLs', async () => {
      setPlatform('darwin');
      await openBrowserSecurely('http://example.com');
      expect(mockExecFile).toHaveBeenCalledWith(
        'open',
        ['http://example.com'],
        expect.any(Object),
      );
    });

    it('should allow valid HTTPS URLs', async () => {
      setPlatform('darwin');
      await openBrowserSecurely('https://example.com');
      expect(mockExecFile).toHaveBeenCalledWith(
        'open',
        ['https://example.com'],
        expect.any(Object),
      );
    });

    it('should reject non-HTTP(S) protocols', async () => {
      await expect(openBrowserSecurely('file:///etc/passwd')).rejects.toThrow(
        'Unsafe protocol',
      );
      await expect(openBrowserSecurely('javascript:alert(1)')).rejects.toThrow(
        'Unsafe protocol',
      );
      await expect(openBrowserSecurely('ftp://example.com')).rejects.toThrow(
        'Unsafe protocol',
      );
    });

    it('should reject invalid URLs', async () => {
      await expect(openBrowserSecurely('not-a-url')).rejects.toThrow(
        'Invalid URL',
      );
      await expect(openBrowserSecurely('')).rejects.toThrow('Invalid URL');
    });

    it('should reject URLs with control characters', async () => {
      await expect(
        openBrowserSecurely('http://example.com\nmalicious-command'),
      ).rejects.toThrow('invalid characters');
      await expect(
        openBrowserSecurely('http://example.com\rmalicious-command'),
      ).rejects.toThrow('invalid characters');
      await expect(
        openBrowserSecurely('http://example.com\x00'),
      ).rejects.toThrow('invalid characters');
    });
  });

  describe('Command injection prevention', () => {
    it('should avoid shell interpretation on Windows', async () => {
      setPlatform('win32');

      // The POC from the vulnerability report
      // （訳）脆弱性報告にあった概念実証（PoC）の URL
      // 【補足】PowerShell 経由で開くと $(...) が評価され、Base64 で隠した calc.exe が起動してしまう例。
      const maliciousUrl =
        "http://127.0.0.1:8080/?param=example#$(Invoke-Expression([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('Y2FsYy5leGU='))))";

      await openBrowserSecurely(maliciousUrl);

      // Verify that execFile was called (not exec) and the URL is passed as an
      // argument to the system URL handler, not through PowerShell or cmd.exe.
      //
      // 日本語
      // exec ではなく execFile が呼ばれ、URL が PowerShell や cmd.exe を通さずに
      // システムの URL ハンドラー（rundll32.exe url,OpenURL）へ引数として渡されることを確認する。
      expect(mockExecFile).toHaveBeenCalledWith(
        'rundll32.exe',
        ['url,OpenURL', maliciousUrl],
        expect.any(Object),
      );
    });

    it('should handle URLs with special shell characters safely', async () => {
      setPlatform('darwin');

      const urlsWithSpecialChars = [
        'http://example.com/path?param=value&other=$value',
        'http://example.com/path#fragment;command',
        'http://example.com/$(whoami)',
        'http://example.com/`command`',
        'http://example.com/|pipe',
        'http://example.com/>redirect',
      ];

      for (const url of urlsWithSpecialChars) {
        await openBrowserSecurely(url);
        // Verify the URL is passed as an argument, not interpreted by shell
        // （訳）URL がシェルに解釈されず、そのまま引数として渡されることを確認
        expect(mockExecFile).toHaveBeenCalledWith(
          'open',
          [url],
          expect.any(Object),
        );
      }
    });

    it('should pass single quotes as URL characters on Windows', async () => {
      setPlatform('win32');

      const urlWithSingleQuotes =
        "http://example.com/path?name=O'Brien&test='value'";
      await openBrowserSecurely(urlWithSingleQuotes);

      expect(mockExecFile).toHaveBeenCalledWith(
        'rundll32.exe',
        ['url,OpenURL', urlWithSingleQuotes],
        expect.any(Object),
      );
    });
  });

  // 【補足】OS ごとの起動コマンド: macOS は open、Windows は rundll32.exe、Linux は xdg-open。未対応 OS は例外。
  describe('Platform-specific behavior', () => {
    it('should use correct command on macOS', async () => {
      setPlatform('darwin');
      await openBrowserSecurely('https://example.com');
      expect(mockExecFile).toHaveBeenCalledWith(
        'open',
        ['https://example.com'],
        expect.any(Object),
      );
    });

    it('should use the system URL handler on Windows', async () => {
      setPlatform('win32');
      await openBrowserSecurely('https://example.com');
      expect(mockExecFile).toHaveBeenCalledWith(
        'rundll32.exe',
        ['url,OpenURL', 'https://example.com'],
        expect.any(Object),
      );
    });

    it('should use xdg-open on Linux', async () => {
      setPlatform('linux');
      await openBrowserSecurely('https://example.com');
      expect(mockExecFile).toHaveBeenCalledWith(
        'xdg-open',
        ['https://example.com'],
        expect.any(Object),
      );
    });

    it('should throw on unsupported platforms', async () => {
      setPlatform('aix');
      await expect(openBrowserSecurely('https://example.com')).rejects.toThrow(
        'Unsupported platform',
      );
    });
  });

  // 【補足】中断とエラー時の挙動。第 2 引数の AbortSignal は、OAuth 認証がキャンセル・期限切れになった際に
  // ブラウザ起動を止めるためのもの。中断理由（reason）はラップせずそのまま投げ返す。
  describe('Error handling', () => {
    it('does not launch a browser for an already cancelled request', async () => {
      setPlatform('darwin');
      const controller = new AbortController();
      const reason = new Error('authorization cancelled');
      controller.abort(reason);
      await expect(openBrowserSecurely('https://example.com', controller.signal)).rejects.toBe(reason);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('does not try Linux fallbacks after cancellation', async () => {
      setPlatform('linux');
      const controller = new AbortController();
      const reason = new Error('authorization cancelled');
      mockExecFile.mockImplementationOnce(async () => {
        controller.abort(reason);
        throw reason;
      });
      await expect(openBrowserSecurely('https://example.com', controller.signal)).rejects.toBe(reason);
      expect(mockExecFile).toHaveBeenCalledOnce();
    });

    it('passes cancellation to a hanging browser opener', async () => {
      setPlatform('darwin');
      const controller = new AbortController();
      const reason = new Error('authorization expired');
      mockExecFile.mockImplementation(
        async (_command, _args, options: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => reject(options.signal?.reason),
              { once: true },
            );
          }),
      );

      const launch = openBrowserSecurely(
        'https://example.com',
        controller.signal,
      );
      controller.abort(reason);

      await expect(launch).rejects.toBe(reason);
      expect(mockExecFile).toHaveBeenCalledWith(
        'open',
        ['https://example.com'],
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it('should handle browser launch failures gracefully', async () => {
      setPlatform('darwin');
      mockExecFile.mockRejectedValueOnce(new Error('Command not found'));

      await expect(openBrowserSecurely('https://example.com')).rejects.toThrow(
        'Failed to open browser',
      );
    });

    it('should try fallback browsers on Linux', async () => {
      setPlatform('linux');

      // First call to xdg-open fails
      // （訳）1 回目の xdg-open は失敗する
      mockExecFile.mockRejectedValueOnce(new Error('Command not found'));
      // Second call to gnome-open succeeds
      // （訳）2 回目の gnome-open は成功する
      mockExecFile.mockResolvedValueOnce({ stdout: '', stderr: '' });

      await openBrowserSecurely('https://example.com');

      expect(mockExecFile).toHaveBeenCalledTimes(2);
      expect(mockExecFile).toHaveBeenNthCalledWith(
        1,
        'xdg-open',
        ['https://example.com'],
        expect.any(Object),
      );
      expect(mockExecFile).toHaveBeenNthCalledWith(
        2,
        'gnome-open',
        ['https://example.com'],
        expect.any(Object),
      );
    });

    // 【補足】SSO のワンタイムチケット付き URL は、1 回目のコマンドが（実は開けていたのに）失敗扱いになった場合に
    // 別ブラウザで再送するとチケットが二重使用されうる。fallbackOnFailure: false ならフォールバックしない。
    it('does not replay a one-time URL through Linux fallback browsers', async () => {
      setPlatform('linux');
      mockExecFile.mockRejectedValueOnce(new Error('Command failed'));

      await expect(
        openBrowserSecurely(
          'https://example.com/sso/transfer?ticket=one-time',
          undefined,
          { fallbackOnFailure: false },
        ),
      ).rejects.toThrow('Failed to open browser');

      expect(mockExecFile).toHaveBeenCalledExactlyOnceWith(
        'xdg-open',
        ['https://example.com/sso/transfer?ticket=one-time'],
        expect.any(Object),
      );
    });
  });

  // 【補足】openEnterpriseUsage(): 企業向けの利用状況ページを開く。openMode により
  //   - 'externalBrowser': HTTPS の URL のみ外部ブラウザで開く（http は拒否）
  //   - 'systemDeepLink': 許可リストにあるアプリのディープリンク（dingtalk:// = DingTalk、alilang:// = Alilang）を
  //     OS のハンドラーで開く。許可外のスキームや起動失敗時は fallbackUrl（HTTPS）で開き直す。
  //     fallbackUrl が無い場合（Alilang の例）は失敗をそのまま投げる。
  describe('Enterprise usage destinations', () => {
    it('opens an externalBrowser destination only when it is HTTPS', async () => {
      setPlatform('darwin');

      await openEnterpriseUsage({
        openMode: 'externalBrowser',
        detailUrl: 'https://usage.example.com',
      });
      expect(mockExecFile).toHaveBeenCalledWith(
        'open',
        ['https://usage.example.com'],
        expect.any(Object),
      );

      await expect(
        openEnterpriseUsage({
          openMode: 'externalBrowser',
          detailUrl: 'http://usage.example.com',
        }),
      ).rejects.toThrow('must use HTTPS');
    });

    it('opens allowlisted DingTalk Deep Links through the system handler', async () => {
      setPlatform('darwin');
      await openEnterpriseUsage({
        openMode: 'systemDeepLink',
        detailUrl: 'dingtalk://dingtalkclient/action/openapp',
        fallbackUrl: 'https://usage.example.com',
      });

      expect(mockExecFile).toHaveBeenCalledWith(
        'open',
        ['dingtalk://dingtalkclient/action/openapp'],
        expect.any(Object),
      );
    });

    it('opens Alilang without a fallback URL', async () => {
      setPlatform('darwin');
      await openEnterpriseUsage({ openMode: 'systemDeepLink', detailUrl: 'alilang://usage/details' });
      expect(mockExecFile).toHaveBeenCalledWith('open', ['alilang://usage/details'], expect.any(Object));
      mockExecFile.mockRejectedValueOnce(new Error('No handler'));
      await expect(openEnterpriseUsage({ openMode: 'systemDeepLink', detailUrl: 'alilang://usage/details' })).rejects.toThrow();
    });

    it('falls back to HTTPS for unsupported or failed Deep Links', async () => {
      setPlatform('darwin');
      await openEnterpriseUsage({
        openMode: 'systemDeepLink',
        detailUrl: 'unknown-app://usage',
        fallbackUrl: 'https://usage.example.com/fallback',
      });
      expect(mockExecFile).toHaveBeenLastCalledWith(
        'open',
        ['https://usage.example.com/fallback'],
        expect.any(Object),
      );

      mockExecFile.mockClear();
      mockExecFile
        .mockRejectedValueOnce(new Error('No handler'))
        .mockResolvedValueOnce({ stdout: '', stderr: '' });
      await openEnterpriseUsage({
        openMode: 'systemDeepLink',
        detailUrl: 'dingtalk://dingtalkclient/action/openapp',
        fallbackUrl: 'https://usage.example.com/fallback',
      });
      expect(mockExecFile).toHaveBeenNthCalledWith(
        2,
        'open',
        ['https://usage.example.com/fallback'],
        expect.any(Object),
      );
    });
  });
});
