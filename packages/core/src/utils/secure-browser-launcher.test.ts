/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: secure-browser-launcher.ts の openBrowserSecurely() の単体テスト。
// この関数は OAuth ログイン（packages/core/src/qwen/qwenOAuth2.ts、packages/core/src/mcp/oauth-provider.ts）や
// アーティファクト表示（packages/core/src/tools/artifact/artifact-tool.ts）で URL をブラウザで開くために使われる。
// URL は外部（認証サーバーやモデル出力）由来の可能性があるため、次の点を重点的に検証する:
// - 危険なプロトコル（file:, javascript: 等）や制御文字を含む URL を拒否すること
// - シェルを経由せず引数配列で起動し、コマンドインジェクションを防ぐこと（Windows の PowerShell では ' をエスケープ）
// - OS ごとの起動コマンド（macOS: open / Windows: PowerShell / Linux: xdg-open と代替コマンド）
// - 環境変数 BROWSER の解釈（引用符・%s プレースホルダー・ブロックリスト）と、ヘッドレス環境での手動案内
// 実際にブラウザを起動しないよう、child_process と util.promisify をモックしている。

// 【補足】モックが返す子プロセスの最小限の型。実装が使う once()（イベント登録）と unref()
// （親プロセスの終了を妨げないよう切り離す）だけを持つ。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openBrowserSecurely } from './secure-browser-launcher.js';

type FakeChild = {
  once: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
};

// 【補足】vi.hoisted() の中身は vi.mock() より先（モジュール読み込み時）に評価されるため、
// vi.mock のファクトリ関数からこれらの変数を参照できる（通常の const だと未初期化エラーになる）。
const { mockExecFile, mockSpawn, fakeChild } = vi.hoisted(() => {
  // A spawned child that invokes the listener for `fires` ('spawn' with no
  // arguments, 'error' with a spawn failure) as soon as it is registered.
  //
  // 日本語
  // spawn された子プロセスの偽物。`fires` に指定したイベントのリスナーが登録されると即座に呼び出す
  // （'spawn' なら引数なし、'error' なら起動失敗のエラー付き）。
  const fakeChild = (fires: 'spawn' | 'error') => {
    const child: FakeChild = {
      once: vi.fn((event: string, callback: (error?: Error) => void) => {
        if (event === fires) {
          if (fires === 'error') callback(new Error('spawn failed'));
          else callback();
        }
        return child;
      }),
      unref: vi.fn(),
    };
    return child;
  };
  return {
    mockExecFile: vi.fn(),
    mockSpawn: vi.fn(() => fakeChild('spawn')),
    fakeChild,
  };
});

// 【補足】spawn（BROWSER 指定のブラウザや代替ブラウザを切り離して起動する経路）は mockSpawn に差し替える。
// execFile は実装側で promisify(execFile) として使われるので、util.promisify 自体をモックして
// 常に mockExecFile（Promise を返すモック）が返るようにしている。
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: mockSpawn,
}));
vi.mock('node:util', () => ({
  promisify: () => mockExecFile,
}));

describe('secure-browser-launcher', () => {
  // 【補足】process.platform は読み取り専用プロパティなので、元のプロパティ記述子（PropertyDescriptor）を
  // 退避しておき、各テストで Object.defineProperty により書き換え、afterEach で元に戻す。
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFile.mockResolvedValue({ stdout: '', stderr: '' });
    mockSpawn.mockImplementation(() => fakeChild('spawn'));
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    // 【補足】テスト実行環境の環境変数が結果に影響しないよう、BROWSER / CI / SSH 接続などを空にする
    // （実装はこれらでヘッドレス・リモート環境かどうかを判定する）。vi.stubEnv は vi.unstubAllEnvs で元に戻る。
    vi.stubEnv('BROWSER', '');
    vi.stubEnv('CI', '');
    vi.stubEnv('DEBIAN_FRONTEND', '');
    vi.stubEnv('SSH_CONNECTION', '');
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
    vi.unstubAllEnvs();
  });

  function setPlatform(platform: string) {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
    });
  }

  // 【補足】DISPLAY が設定された Linux ＝ GUI デスクトップがある環境を再現するヘルパー。
  const setLinuxDesktop = () => {
    setPlatform('linux');
    vi.stubEnv('DISPLAY', ':1');
  };
  // 【補足】DISPLAY / WAYLAND_DISPLAY / MIR_SOCKET が全て空 ＝ 画面の無いヘッドレス Linux（SSH 先のサーバー等）を再現する。
  const setHeadlessLinux = () => {
    setPlatform('linux');
    vi.stubEnv('DISPLAY', '');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('MIR_SOCKET', '');
  };
  // 【補足】console.warn をスパイして出力を抑えつつ、警告文に特定の文字列が含まれるかを検証するヘルパー。
  const warnSpy = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
  const expectWarned = (spy: ReturnType<typeof warnSpy>, text: string) =>
    expect(spy).toHaveBeenCalledWith(expect.stringContaining(text));

  // 【補足】execFile が「コマンド名 + URL だけの引数配列」で呼ばれたこと＝シェルを介さず安全に起動したことを確認する。
  const expectOpened = (command: string, url = 'https://example.com') =>
    expect(mockExecFile).toHaveBeenCalledWith(
      command,
      [url],
      expect.any(Object),
    );
  const expectSpawned = (command: string, args: string[]) =>
    expect(mockSpawn).toHaveBeenCalledWith(command, args, expect.any(Object));
  // 【補足】Windows では powershell.exe の Start-Process に、シングルクォートで囲んだ URL を渡す。
  const expectPowerShellOpened = () =>
    expect(mockExecFile).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining([
        '-Command',
        `Start-Process 'https://example.com'`,
      ]),
      expect.any(Object),
    );
  // 【補足】PowerShell の引数を完全一致で検証する版。-NoProfile（プロファイル読み込み無し）、
  // -NonInteractive、-WindowStyle Hidden（ウィンドウを出さない）も含めて固定されていることを確認する。
  const expectPowerShellCommand = (command: string) =>
    expect(mockExecFile).toHaveBeenCalledWith(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        command,
      ],
      expect.any(Object),
    );

  // 【補足】URL の検証（プロトコル・形式・制御文字）を確認するグループ。
  describe('URL validation', () => {
    // 'should allow valid HTTPS URLs' was an exact duplicate of
    // 'Platform-specific behavior > should use correct command on macOS'.
    // （訳）'should allow valid HTTPS URLs' は 'Platform-specific behavior > should use correct command on macOS'
    // と完全に重複していたため削除した。
    it('should allow valid HTTP URLs', async () => {
      setPlatform('darwin');
      await openBrowserSecurely('http://example.com');
      expectOpened('open', 'http://example.com');
    });

    // 【補足】file:（ローカルファイル漏えい）、javascript:（スクリプト実行）、ftp: などは許可しない。
    it('should reject non-HTTP(S) protocols', async () => {
      for (const url of [
        'file:///etc/passwd',
        'javascript:alert(1)',
        'ftp://example.com',
      ]) {
        await expect(openBrowserSecurely(url)).rejects.toThrow(
          'Unsafe protocol',
        );
      }
    });

    // 【補足】file: URL は次の 3 条件がそろったときだけ開ける:
    // 1. 既定では拒否（Unsafe protocol）
    // 2. allowFile: true だけでは不十分で、allowedFilePaths（許可するパスの一覧）が必須
    // 3. allowFile と allowedFilePaths の両方を指定し、パスが一覧に含まれていれば xdg-open で開く
    it('should allow file URLs only when explicitly requested with an allow-list', async () => {
      setLinuxDesktop();
      const filePath = resolve('report.html');
      const fileUrl = pathToFileURL(filePath).href;

      await expect(
        openBrowserSecurely('file:///tmp/report.html'),
      ).rejects.toThrow('Unsafe protocol');

      await expect(
        openBrowserSecurely(fileUrl, { allowFile: true }),
      ).rejects.toThrow('allowedFilePaths is required');

      await openBrowserSecurely(fileUrl, {
        allowFile: true,
        allowedFilePaths: [filePath],
      });

      expectOpened('xdg-open', fileUrl);
    });

    // 【補足】許可リストにないファイル（other.html）の file: URL は拒否されること。
    it('should restrict file URLs to the caller allow-list when provided', async () => {
      const allowedPath = resolve('report.html');
      const otherPath = resolve('other.html');

      await expect(
        openBrowserSecurely(pathToFileURL(otherPath).href, {
          allowFile: true,
          allowedFilePaths: [allowedPath],
        }),
      ).rejects.toThrow('allowed file set');
    });

    it('should reject invalid URLs', async () => {
      for (const url of ['not-a-url', '']) {
        await expect(openBrowserSecurely(url)).rejects.toThrow('Invalid URL');
      }
    });

    // 【補足】改行（\n, \r）や NUL（\x00）を含む URL は、コマンドラインに別コマンドを紛れ込ませる攻撃に使えるため拒否する。
    it('should reject URLs with control characters', async () => {
      for (const url of [
        'http://example.com\nmalicious-command',
        'http://example.com\rmalicious-command',
        'http://example.com\x00',
      ]) {
        await expect(openBrowserSecurely(url)).rejects.toThrow(
          'invalid characters',
        );
      }
    });
  });

  // 【補足】コマンドインジェクション（URL に紛れ込ませたシェル構文で任意コマンドを実行させる攻撃）対策の検証。
  describe('Command injection prevention', () => {
    // 【補足】URL 内の $(...) は PowerShell では式展開として実行されうる。実装はシングルクォートで囲み、
    // URL 中の ' を '' に二重化するので、全体がただの文字列リテラルとして渡されることを確認する。
    it('should prevent PowerShell command injection on Windows', async () => {
      setPlatform('win32');

      const maliciousUrl =
        "http://127.0.0.1:8080/?param=example#$(Invoke-Expression([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('Y2FsYy5leGU='))))";

      await openBrowserSecurely(maliciousUrl);

      expectPowerShellCommand(
        `Start-Process '${maliciousUrl.replace(/'/g, "''")}'`,
      );
    });

    // 【補足】macOS では execFile で引数配列として渡すため、$ や ` や | などのシェル特殊文字が含まれていても
    // 解釈されず、そのまま open コマンドの引数になることを確認する。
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
        expectOpened('open', url);
      }
    });

    // 【補足】PowerShell のシングルクォート文字列内では ' を '' と書くのがエスケープ規則。O'Brien → O''Brien になる。
    it('should properly escape single quotes in URLs on Windows', async () => {
      setPlatform('win32');

      await openBrowserSecurely(
        "http://example.com/path?name=O'Brien&test='value'",
      );

      expectPowerShellCommand(
        `Start-Process 'http://example.com/path?name=O''Brien&test=''value'''`,
      );
    });
  });

  // 【補足】OS ごとの起動方法と、環境変数 BROWSER（ユーザーが使いたいブラウザコマンド）の扱いを検証するグループ。
  describe('Platform-specific behavior', () => {
    it('should use correct command on macOS', async () => {
      setPlatform('darwin');
      await openBrowserSecurely('https://example.com');
      expectOpened('open');
    });

    it('should use PowerShell on Windows', async () => {
      setPlatform('win32');
      await openBrowserSecurely('https://example.com');
      expectPowerShellOpened();
    });

    it('should use xdg-open on Linux', async () => {
      setLinuxDesktop();
      await openBrowserSecurely('https://example.com');
      expectOpened('xdg-open');
    });

    // 【補足】open / PowerShell / xdg-open のいずれも無い OS（例: AIX）ではエラーを投げる。
    it('should throw on unsupported platforms', async () => {
      setPlatform('aix');
      await expect(openBrowserSecurely('https://example.com')).rejects.toThrow(
        'Unsupported platform',
      );
    });

    // 【補足】BROWSER が設定されていれば、OS 標準のオープナーより優先して spawn で起動する。
    // detached: true / stdio: 'ignore' は、ブラウザを親プロセスから切り離して CLI の終了を妨げないための指定。
    it('should prefer BROWSER when it is configured', async () => {
      setLinuxDesktop();
      vi.stubEnv('BROWSER', 'firefox --new-tab');

      await openBrowserSecurely('https://example.com');

      expect(mockSpawn).toHaveBeenCalledWith(
        'firefox',
        ['--new-tab', 'https://example.com'],
        expect.objectContaining({ detached: true, stdio: 'ignore' }),
      );
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    // 【補足】BROWSER 中の %s は URL の差し込み位置。%s がある場合は末尾に URL を追加せず、そこを置き換える。
    it('should substitute the BROWSER placeholder instead of appending the URL', async () => {
      setLinuxDesktop();
      vi.stubEnv('BROWSER', 'firefox --new-tab %s');

      await openBrowserSecurely('https://example.com');

      expectSpawned('firefox', ['--new-tab', 'https://example.com']);
    });

    // 【補足】URL に `$&` が含まれていても文字どおり差し込まれることを確認する。
    // String.prototype.replace の置換文字列では `$&` が「一致部分」を意味する特殊パターンなので、
    // 素朴に replace('%s', url) と書くと URL が壊れる。その退行を防ぐテスト。
    it('should substitute BROWSER placeholders literally', async () => {
      setLinuxDesktop();
      vi.stubEnv('BROWSER', 'firefox --new-tab %s');
      const url = 'https://example.com/callback?code=$&state=abc';

      await openBrowserSecurely(url);

      expectSpawned('firefox', ['--new-tab', url]);
    });

    // 【補足】BROWSER をシェル風に字句分割する: ダブルクォート内の空白は区切りにならず、クォート自体は取り除かれる。
    it('should parse quoted arguments inside BROWSER tokens', async () => {
      setLinuxDesktop();
      vi.stubEnv(
        'BROWSER',
        'chromium --user-data-dir="/tmp/my profile" --new-tab %s',
      );

      await openBrowserSecurely('https://example.com');

      expectSpawned('chromium', [
        '--user-data-dir=/tmp/my profile',
        '--new-tab',
        'https://example.com',
      ]);
    });

    // 【補足】空白を含むコマンドパスもクォートで囲めば 1 つのコマンドとして扱われる。
    it('should parse quoted command paths in BROWSER', async () => {
      setLinuxDesktop();
      vi.stubEnv('BROWSER', '"/opt/my browser/chromium" --new-tab %s');

      await openBrowserSecurely('https://example.com');

      expectSpawned('/opt/my browser/chromium', [
        '--new-tab',
        'https://example.com',
      ]);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    // 【補足】画面の無い Linux でも、ユーザーが BROWSER を明示していればそれを信頼して起動する
    // （例: テキストブラウザや、リモートの手元マシンに URL を転送するスクリプト）。
    it('should let an explicit BROWSER override headless Linux detection', async () => {
      setHeadlessLinux();
      vi.stubEnv('BROWSER', 'firefox');

      await openBrowserSecurely('https://example.com');

      expectSpawned('firefox', ['https://example.com']);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    // 【補足】www-browser は Debian 系でテキストブラウザ（lynx 等）を指すことがあり、OAuth などで役に立たないため
    // ブロックリスト扱い。BROWSER がそれなら無視して OS 標準の xdg-open を使う。
    it('should fall back to the platform opener for blocklisted BROWSER values', async () => {
      setLinuxDesktop();
      vi.stubEnv('BROWSER', 'www-browser --headless');

      await openBrowserSecurely('https://example.com');

      expect(mockSpawn).not.toHaveBeenCalled();
      expectOpened('xdg-open');
    });

    // 【補足】フルパス（/usr/bin/www-browser）で指定されてもベース名で判定してブロックする。
    it('should block BROWSER values by command basename before using the platform opener', async () => {
      setLinuxDesktop();
      vi.stubEnv('BROWSER', '/usr/bin/www-browser --headless');

      await openBrowserSecurely('https://example.com');

      expect(mockSpawn).not.toHaveBeenCalled();
      expectOpened('xdg-open');
    });

    // 【補足】ヘッドレス Linux でブロック対象の BROWSER しか無い場合は、何も起動せず
    // 「手動で URL を開いてください」と警告するだけになる。
    it('should still skip blocklisted BROWSER values in headless Linux', async () => {
      setHeadlessLinux();
      vi.stubEnv('BROWSER', 'www-browser');
      const consoleSpy = warnSpy();

      await openBrowserSecurely('https://example.com');

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockExecFile).not.toHaveBeenCalled();
      expectWarned(consoleSpy, 'Please open this URL manually');

      consoleSpy.mockRestore();
    });

    // 【補足】Windows では BROWSER を無視し、常に PowerShell の Start-Process を使う。
    it('should ignore BROWSER on Windows and keep the PowerShell opener', async () => {
      setPlatform('win32');
      vi.stubEnv('BROWSER', 'firefox --new-tab');

      await openBrowserSecurely('https://example.com');

      expect(mockSpawn).not.toHaveBeenCalled();
      expectPowerShellOpened();
    });

    it('should ignore blocklisted BROWSER values on Windows', async () => {
      setPlatform('win32');
      vi.stubEnv('BROWSER', 'www-browser');

      await openBrowserSecurely('https://example.com');

      expect(mockSpawn).not.toHaveBeenCalled();
      expectPowerShellOpened();
    });

    // 【補足】閉じていないクォート（`"`）だけの BROWSER は解析できないので、警告を出して OS 標準の起動方法に戻る。
    it('should fall back to the platform opener for invalid BROWSER values', async () => {
      setPlatform('darwin');
      vi.stubEnv('BROWSER', '"');
      const consoleSpy = warnSpy();

      await openBrowserSecurely('https://example.com');

      expect(mockSpawn).not.toHaveBeenCalled();
      expectOpened('open');
      expectWarned(consoleSpy, 'Invalid BROWSER environment variable');

      consoleSpy.mockRestore();
    });

    // 【補足】BROWSER のコマンドが起動に失敗（spawn の 'error' イベント）した場合は、例外にせず警告を出して
    // xdg-open にフォールバックする。fakeChild('error') で起動失敗を再現している。
    it('should fall back to the platform opener when explicit BROWSER launch fails', async () => {
      setLinuxDesktop();
      vi.stubEnv('BROWSER', 'firefox --new-tab');
      mockExecFile.mockResolvedValueOnce({ stdout: '', stderr: '' });
      mockSpawn.mockImplementationOnce(() => fakeChild('error'));
      const consoleSpy = warnSpy();

      await expect(
        openBrowserSecurely('https://example.com'),
      ).resolves.toBeUndefined();

      expectSpawned('firefox', ['--new-tab', 'https://example.com']);
      expectOpened('xdg-open');
      expectWarned(consoleSpy, 'Failed to open BROWSER command firefox');

      consoleSpy.mockRestore();
    });

    // 【補足】ヘッドレス Linux ではブラウザを起動しようとせず、手動で開くよう案内するだけ。
    it('should skip browser launch in headless Linux', async () => {
      setHeadlessLinux();
      const consoleSpy = warnSpy();

      await openBrowserSecurely('https://example.com');

      expect(mockExecFile).not.toHaveBeenCalled();
      expectWarned(consoleSpy, 'Please open this URL manually');

      consoleSpy.mockRestore();
    });
  });

  // 【補足】ブラウザ起動に失敗しても例外を投げずに警告ログで済ませることを確認する。
  // 呼び出し元（OAuth ログイン等）は URL を画面に表示して手動で開いてもらう運用なので、ここで落ちると困る。
  describe('Error handling', () => {
    it('should handle browser launch failures gracefully by logging instead of throwing', async () => {
      setPlatform('darwin');
      mockExecFile.mockRejectedValueOnce(new Error('Command not found'));
      const consoleSpy = warnSpy();

      await expect(
        openBrowserSecurely('https://example.com'),
      ).resolves.toBeUndefined();

      expectWarned(consoleSpy, 'Failed to open browser automatically');

      consoleSpy.mockRestore();
    });
  });

  // 【補足】Linux で xdg-open が失敗したときの代替コマンド（gnome-open → kde-open → 各ブラウザ）の順番を検証する。
  describe('Linux Fallback', () => {
    // 【補足】1 回目（xdg-open）を失敗、2 回目を成功にして、2 番目に gnome-open が試されることを確認する。
    it('should try fallback browsers on Linux', async () => {
      setLinuxDesktop();
      mockExecFile.mockRejectedValueOnce(new Error('Command not found'));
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

    // 【補足】デスクトップ用オープナー 3 種が全て失敗すると、ブラウザ本体（firefox）を spawn で切り離して起動する。
    // ブラウザ本体は終了まで待つと CLI が止まってしまうため、execFile ではなく detached な spawn を使う。
    it('should detach real browser fallback commands', async () => {
      setLinuxDesktop();
      mockExecFile
        .mockRejectedValueOnce(new Error('xdg-open missing'))
        .mockRejectedValueOnce(new Error('gnome-open missing'))
        .mockRejectedValueOnce(new Error('kde-open missing'));

      await openBrowserSecurely('https://example.com');

      expectSpawned('firefox', ['https://example.com']);
    });
  });
});
