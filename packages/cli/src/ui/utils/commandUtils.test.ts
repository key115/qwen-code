/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { spawn, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  isAtCommand,
  isSlashCommand,
  copyToClipboard,
  getUrlOpenCommand,
  CodePage,
  CONTEXT_FILES_ANNOUNCEMENT_PREFIX,
  consumesContextAnnouncementLatch,
  findMidInputSlashCommand,
  findSlashCommandTokens,
  getBestSlashCommandMatch,
  isContextFilesAnnouncement,
} from './commandUtils.js';
import type { RecentSlashCommands } from '../hooks/useSlashCompletion.js';
import { CommandKind, type SlashCommand } from '../commands/types.js';

// 【補足】このファイルの役割: ./commandUtils.ts の単体テスト。commandUtils.ts は入力欄まわりの小さな
// ユーティリティ集で、主に次を検証する:
//   - isAtCommand / isSlashCommand: 入力が @ファイル参照 や /コマンド かの判定（// コメントや絶対パスを誤認しない）
//   - copyToClipboard: OS ごとのコピーコマンド（pbcopy / clip / wl-copy / xclip / xsel）と、全部ダメなときの
//     OSC 52 フォールバック、失敗時のエラーメッセージ
//   - getUrlOpenCommand: URL を開くコマンドの OS 別選択
//   - findSlashCommandTokens / findMidInputSlashCommand / getBestSlashCommandMatch: 入力途中のスラッシュ
//     コマンド検出と補完候補の選択
//   - コンテキストファイル告知（CONTEXT_FILES_ANNOUNCEMENT_PREFIX 等）の判定
// 呼び出し元の例: ../hooks/slashCommandProcessor.ts、../components/InputPrompt.tsx、./btw-view.ts など。
// 外部コマンドは実行せず、spawn をモックして EventEmitter 製の偽子プロセスを返す。

// Mock child_process
// （訳）child_process をモック化する
vi.mock('child_process');

// Mock process.platform for platform-specific tests
//
// 日本語
// プラットフォーム別のテスト用に process.platform をモックにする。
// 【補足】process.platform は読み取り専用なので、グローバルの process をコピーしたオブジェクトで差し替え、
// platform だけ getter で mockProcess.platform を返すようにする。各 describe の beforeEach で
// mockProcess.platform を書き換えれば OS を切り替えられる。
const mockProcess = vi.hoisted(() => ({
  platform: 'darwin',
}));

vi.stubGlobal('process', {
  ...process,
  get platform() {
    return mockProcess.platform;
  },
});

// 【補足】偽の子プロセスの型と生成関数。copyToClipboard は stdin にテキストを書き込み、stderr を読み、
// close / error イベントで結果を判定するので、その 3 つだけを持たせる。
// Object.assign(new EventEmitter(), {...}) は EventEmitter にプロパティを足したオブジェクトを作る書き方。
interface MockChildProcess extends EventEmitter {
  stdin: EventEmitter & {
    write: Mock;
    end: Mock;
  };
  stderr: EventEmitter;
}

const createMockChild = (): MockChildProcess =>
  Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), {
      write: vi.fn(),
      end: vi.fn(),
    }),
    stderr: new EventEmitter(),
  }) as MockChildProcess;

describe('commandUtils', () => {
  let mockSpawn: Mock;
  let mockChild: MockChildProcess;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Dynamically import and set up spawn mock
    //
    // 日本語
    // 動的にインポートし、spawn のモックを準備する。
    const { spawn } = await import('node:child_process');
    mockSpawn = spawn as Mock;

    // Create mock child process with stdout/stderr emitters
    //
    // 日本語
    // 標準出力と標準エラーのエミッターを備えたモックの子プロセスを作る。
    mockChild = createMockChild();

    mockSpawn.mockReturnValue(mockChild as unknown as ReturnType<typeof spawn>);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】isAtCommand(): 入力に @ファイル参照（@path でファイル内容をプロンプトに添付する機能）が
  // 含まれるかの判定。先頭の @ か、空白直後の @ だけを対象にし、メールアドレス（user@host）は除外する。
  describe('isAtCommand', () => {
    it('should return true when query starts with @', () => {
      expect(isAtCommand('@file')).toBe(true);
      expect(isAtCommand('@path/to/file')).toBe(true);
      expect(isAtCommand('@')).toBe(true);
    });

    it('should return true when query contains @ preceded by whitespace', () => {
      expect(isAtCommand('hello @file')).toBe(true);
      expect(isAtCommand('some text @path/to/file')).toBe(true);
      expect(isAtCommand('   @file')).toBe(true);
    });

    it('should return false when query does not start with @ and has no spaced @', () => {
      expect(isAtCommand('file')).toBe(false);
      expect(isAtCommand('hello')).toBe(false);
      expect(isAtCommand('')).toBe(false);
      expect(isAtCommand('email@domain.com')).toBe(false);
      expect(isAtCommand('user@host')).toBe(false);
    });

    it('should return false when @ is not preceded by whitespace', () => {
      expect(isAtCommand('hello@file')).toBe(false);
      expect(isAtCommand('text@path')).toBe(false);
    });
  });

  // 【補足】isSlashCommand(): 入力が /help のようなスラッシュコマンドかの判定。
  // コードを貼り付けたときの // や /* コメント、/Users/... のような絶対パスをコマンドと誤認すると、
  // モデルに送るはずの入力がコマンドとして処理されてしまうため、それらを除外できることを確認する。
  describe('isSlashCommand', () => {
    it('should return true when query starts with /', () => {
      expect(isSlashCommand('/help')).toBe(true);
      expect(isSlashCommand('/config set')).toBe(true);
      expect(isSlashCommand('/clear')).toBe(true);
      expect(isSlashCommand('/')).toBe(true);
    });

    it('should return false when query does not start with /', () => {
      expect(isSlashCommand('help')).toBe(false);
      expect(isSlashCommand('config set')).toBe(false);
      expect(isSlashCommand('')).toBe(false);
      expect(isSlashCommand('path/to/file')).toBe(false);
      expect(isSlashCommand(' /help')).toBe(false);
    });

    it('should return false for line comments starting with //', () => {
      expect(isSlashCommand('// This is a comment')).toBe(false);
      expect(isSlashCommand('// check if variants base info all filled.')).toBe(
        false,
      );
      expect(isSlashCommand('//comment without space')).toBe(false);
    });

    it('should return false for block comments starting with /*', () => {
      expect(isSlashCommand('/* This is a block comment */')).toBe(false);
      expect(isSlashCommand('/*\n * Multi-line comment\n */')).toBe(false);
      expect(isSlashCommand('/*comment without space*/')).toBe(false);
    });

    it('should return false for slash-prefixed file paths', () => {
      expect(isSlashCommand('/api/apiFunction/接口的实现')).toBe(false);
      expect(isSlashCommand('/Users/me/project/src/index.ts')).toBe(false);
      expect(isSlashCommand('/var/log/syslog check this')).toBe(false);
      expect(isSlashCommand('/home/user/.qwen/settings.json')).toBe(false);
      expect(isSlashCommand('/tmp/test.txt')).toBe(false);
      expect(isSlashCommand('/tmp\\test.txt')).toBe(false);
    });
  });

  // 【補足】copyToClipboard(text): OS ごとのコマンドを spawn し、stdin にテキストを書き込んでコピーする。
  // 失敗時は reject（例外）する。テストでは setTimeout(…, 0) で「spawn の直後」に close / error を発火し、
  // 子プロセスの終了を再現している。
  describe('copyToClipboard', () => {
    describe('on macOS (darwin)', () => {
      beforeEach(() => {
        mockProcess.platform = 'darwin';
      });

      it('should successfully copy text to clipboard using pbcopy', async () => {
        const testText = 'Hello, world!';

        // Simulate successful execution
        // （訳）正常終了（終了コード 0）を再現する
        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard(testText);

        expect(mockSpawn).toHaveBeenCalledWith('pbcopy', []);
        expect(mockChild.stdin.write).toHaveBeenCalledWith(testText);
        expect(mockChild.stdin.end).toHaveBeenCalled();
      });

      it('should handle pbcopy command failure', async () => {
        const testText = 'Hello, world!';

        // Simulate command failure
        // （訳）コマンドの失敗を再現する（stderr の内容がエラーメッセージに含まれることも確認）
        setTimeout(() => {
          mockChild.stderr.emit('data', 'Command not found');
          mockChild.emit('close', 1);
        }, 0);

        await expect(copyToClipboard(testText)).rejects.toThrow(
          "'pbcopy' exited with code 1: Command not found",
        );
      });

      it('should handle spawn error', async () => {
        const testText = 'Hello, world!';

        setTimeout(() => {
          mockChild.emit('error', new Error('spawn error'));
        }, 0);

        await expect(copyToClipboard(testText)).rejects.toThrow('spawn error');
      });

      it('should handle stdin write error', async () => {
        const testText = 'Hello, world!';

        setTimeout(() => {
          mockChild.stdin.emit('error', new Error('stdin error'));
        }, 0);

        await expect(copyToClipboard(testText)).rejects.toThrow('stdin error');
      });
    });

    describe('on Windows (win32)', () => {
      beforeEach(() => {
        mockProcess.platform = 'win32';
      });

      // 【補足】Windows の clip コマンドは既定のコードページで文字を解釈するため、`chcp 65001`（UTF-8）に
      // 切り替えてから clip を実行し、日本語などが文字化けしないようにしている。
      it('should successfully copy text to clipboard using clip', async () => {
        const testText = 'Hello, world!';

        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard(testText);

        expect(mockSpawn).toHaveBeenCalledWith('cmd', [
          '/c',
          `chcp ${CodePage.UTF8} >nul && clip`,
        ]);
        expect(mockChild.stdin.write).toHaveBeenCalledWith(testText);
        expect(mockChild.stdin.end).toHaveBeenCalled();
      });
    });

    // 【補足】Linux のコピーは次の順で試す:
    //   1. Wayland セッションなら wl-copy
    //   2. xclip → 3. xsel（X11 用）
    //   4. 全部失敗したら OSC 52（端末エスケープでのコピー。TTY が必要）
    // 最終的に全滅したら、各段階の失敗理由をまとめたエラーメッセージで reject する。
    // 既定（beforeEach）は X11 セッション。Wayland のテストでは XDG_SESSION_TYPE を上書きする。
    describe('on Linux', () => {
      beforeEach(() => {
        mockProcess.platform = 'linux';
        vi.stubEnv('XDG_SESSION_TYPE', 'x11');
        vi.stubEnv('WAYLAND_DISPLAY', '');
      });

      // 【補足】wl-copy には `-t text/plain` で型を明示する（【推測】先頭が "GIF89a" のようなテキストを
      // wl-copy が内容から画像と推定しないようにするため。テスト文字列もそれを意識している）。
      // stderr は 'ignore' で起動する。wl-copy がクリップボード保持のため残すデーモンが stderr を継承し、
      // pipe にすると close イベントが発火しなくなるため（commandUtils.ts のコメント参照）。
      it('should prefer wl-copy in a Wayland session', async () => {
        const testText = 'GIF89a selected source text 🧪';
        const waylandOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'ignore'],
        };
        vi.stubEnv('XDG_SESSION_TYPE', 'wayland');

        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard(testText);

        expect(mockSpawn).toHaveBeenCalledTimes(1);
        expect(mockSpawn).toHaveBeenCalledWith(
          'wl-copy',
          ['-t', 'text/plain'],
          waylandOptions,
        );
        expect(mockChild.stdin.write).toHaveBeenCalledWith(testText);
        expect(mockChild.stdin.end).toHaveBeenCalled();
      });

      it('should detect a case-insensitive Wayland session type', async () => {
        const waylandOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'ignore'],
        };
        vi.stubEnv('XDG_SESSION_TYPE', 'Wayland');

        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard('Wayland');

        expect(mockSpawn).toHaveBeenCalledTimes(1);
        expect(mockSpawn).toHaveBeenCalledWith(
          'wl-copy',
          ['-t', 'text/plain'],
          waylandOptions,
        );
      });

      it('should detect Wayland from WAYLAND_DISPLAY when the session type is unset', async () => {
        const waylandOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'ignore'],
        };
        delete process.env['XDG_SESSION_TYPE'];
        vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard('WSL Wayland');

        expect(mockSpawn).toHaveBeenCalledTimes(1);
        expect(mockSpawn).toHaveBeenCalledWith(
          'wl-copy',
          ['-t', 'text/plain'],
          waylandOptions,
        );
      });

      // 【補足】以下 2 件: wl-copy が見つからない（ENOENT）場合も、非 0 終了の場合も xclip にフォールバックする。
      // `(error as NodeJS.ErrnoException).code = 'ENOENT'` は Node のエラーに付く errno コードを型キャストで設定している。
      it('should fall back to xclip when wl-copy is unavailable', async () => {
        const linuxOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'pipe'],
        };
        const waylandOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'ignore'],
        };
        vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
        let callCount = 0;

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            if (callCount++ === 0) {
              const error = new Error('spawn wl-copy ENOENT');
              (error as NodeJS.ErrnoException).code = 'ENOENT';
              child.emit('error', error);
            } else {
              child.emit('close', 0);
            }
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        await copyToClipboard('fallback');

        expect(mockSpawn).toHaveBeenNthCalledWith(
          1,
          'wl-copy',
          ['-t', 'text/plain'],
          waylandOptions,
        );
        expect(mockSpawn).toHaveBeenNthCalledWith(
          2,
          'xclip',
          ['-selection', 'clipboard'],
          linuxOptions,
        );
      });

      it('should fall back to xclip when wl-copy exits non-zero', async () => {
        const linuxOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'pipe'],
        };
        const waylandOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'ignore'],
        };
        vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
        let callCount = 0;

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            child.emit('close', callCount++ === 0 ? 1 : 0);
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        await copyToClipboard('fallback');

        expect(mockSpawn).toHaveBeenCalledTimes(2);
        expect(mockSpawn).toHaveBeenNthCalledWith(
          1,
          'wl-copy',
          ['-t', 'text/plain'],
          waylandOptions,
        );
        expect(mockSpawn).toHaveBeenNthCalledWith(
          2,
          'xclip',
          ['-selection', 'clipboard'],
          linuxOptions,
        );
      });

      // 【補足】wl-copy・xclip・xsel がすべて見つからず、TTY もない（OSC 52 不可）場合、エラーメッセージに
      // wl-copy の失敗理由も含まれることを確認する。isTTY は finally で必ず元に戻す。
      it('should include the wl-copy failure when all fallbacks fail', async () => {
        vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
        let callCount = 0;
        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStderrIsTTY = process.stderr.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', {
          value: false,
          configurable: true,
        });
        Object.defineProperty(process.stderr, 'isTTY', {
          value: false,
          configurable: true,
        });

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            const currentCall = callCount++;
            if (currentCall === 0) {
              const error = new Error('spawn wl-copy ENOENT');
              (error as NodeJS.ErrnoException).code = 'ENOENT';
              child.emit('error', error);
              child.emit('close', 1);
              return;
            }
            const error = new Error(
              `spawn ${currentCall === 1 ? 'xclip' : 'xsel'} ENOENT`,
            );
            (error as NodeJS.ErrnoException).code = 'ENOENT';
            child.emit('error', error);
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        try {
          await expect(copyToClipboard('failure')).rejects.toThrow(
            /wl-copy failed \("wl-copy not found"\); xclip\/xsel not found/,
          );
          expect(mockSpawn).toHaveBeenCalledTimes(3);
        } finally {
          Object.defineProperty(process.stdout, 'isTTY', {
            value: originalStdoutIsTTY,
            configurable: true,
          });
          Object.defineProperty(process.stderr, 'isTTY', {
            value: originalStderrIsTTY,
            configurable: true,
          });
        }
      });

      // 【補足】wl-copy が非 0 終了、xclip/xsel も X サーバーに接続できず失敗したとき、それぞれの診断情報が
      // メッセージに残ること（原因調査に必要）を確認する。
      it('should preserve wl-copy diagnostics when X11 fallbacks also fail', async () => {
        vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStderrIsTTY = process.stderr.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', {
          value: false,
          configurable: true,
        });
        Object.defineProperty(process.stderr, 'isTTY', {
          value: false,
          configurable: true,
        });
        let callCount = 0;

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();
          setTimeout(() => {
            const currentCall = callCount++;
            if (currentCall === 0) {
              child.emit('close', 1);
              return;
            }
            child.stderr.emit('data', "Error: Can't open display:");
            child.emit('close', 1);
          }, 0);
          return child as unknown as ReturnType<typeof spawn>;
        });

        try {
          await expect(copyToClipboard('failure')).rejects.toThrow(
            /wl-copy failed \("'wl-copy' exited with code 1"\); xclip\/xsel failed \(/,
          );
          expect(mockSpawn).toHaveBeenCalledTimes(3);
        } finally {
          Object.defineProperty(process.stdout, 'isTTY', {
            value: originalStdoutIsTTY,
            configurable: true,
          });
          Object.defineProperty(process.stderr, 'isTTY', {
            value: originalStderrIsTTY,
            configurable: true,
          });
        }
      });

      it('should successfully copy text to clipboard using xclip', async () => {
        const testText = 'Hello, world!';
        const linuxOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'pipe'],
        };

        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard(testText);

        expect(mockSpawn).toHaveBeenCalledWith(
          'xclip',
          ['-selection', 'clipboard'],
          linuxOptions,
        );
        expect(mockChild.stdin.write).toHaveBeenCalledWith(testText);
        expect(mockChild.stdin.end).toHaveBeenCalled();
      });

      it('should fall back to xsel when xclip fails', async () => {
        const testText = 'Hello, world!';
        let callCount = 0;
        const linuxOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'pipe'],
        };

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            if (callCount === 0) {
              // First call (xclip) fails
              // （訳）1 回目の呼び出し（xclip）は失敗する
              const error = new Error('spawn xclip ENOENT');
              (error as NodeJS.ErrnoException).code = 'ENOENT';
              child.emit('error', error);
              child.emit('close', 1);
              callCount++;
            } else {
              // Second call (xsel) succeeds
              // （訳）2 回目の呼び出し（xsel）は成功する
              child.emit('close', 0);
            }
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        await copyToClipboard(testText);

        expect(mockSpawn).toHaveBeenCalledTimes(2);
        expect(mockSpawn).toHaveBeenNthCalledWith(
          1,
          'xclip',
          ['-selection', 'clipboard'],
          linuxOptions,
        );
        expect(mockSpawn).toHaveBeenNthCalledWith(
          2,
          'xsel',
          ['--clipboard', '--input'],
          linuxOptions,
        );
      });

      it('should throw when xclip/xsel missing and OSC 52 fails (no TTY)', async () => {
        const testText = 'Hello, world!';
        let callCount = 0;
        const linuxOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'pipe'],
        };

        const originalIsTTY = process.stdout.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', {
          value: false,
          configurable: true,
        });

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            if (callCount === 0) {
              // First call (xclip) fails with ENOENT
              // （訳）1 回目の呼び出し（xclip）は ENOENT（コマンドが存在しない）で失敗する
              const error = new Error('spawn xclip ENOENT');
              (error as NodeJS.ErrnoException).code = 'ENOENT';
              child.emit('error', error);
              child.emit('close', 1);
              callCount++;
            } else {
              // Second call (xsel) fails with ENOENT
              // （訳）2 回目の呼び出し（xsel）も ENOENT で失敗する
              const error = new Error('spawn xsel ENOENT');
              (error as NodeJS.ErrnoException).code = 'ENOENT';
              child.emit('error', error);
              child.emit('close', 1);
            }
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        // No TTY available → OSC 52 fails → should throw
        // （訳）TTY がない → OSC 52 も失敗 → 例外になるはず
        await expect(copyToClipboard(testText)).rejects.toThrow(
          'Clipboard unavailable',
        );

        expect(mockSpawn).toHaveBeenCalledTimes(2);
        expect(mockSpawn).toHaveBeenNthCalledWith(
          1,
          'xclip',
          ['-selection', 'clipboard'],
          linuxOptions,
        );
        expect(mockSpawn).toHaveBeenNthCalledWith(
          2,
          'xsel',
          ['--clipboard', '--input'],
          linuxOptions,
        );

        Object.defineProperty(process.stdout, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      });

      it('should fall back to OSC 52 when xclip/xsel missing and stdout is TTY', async () => {
        const testText = 'Hello, world!';
        let callCount = 0;

        const originalIsTTY = process.stdout.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', {
          value: true,
          configurable: true,
        });
        const writeSpy = vi
          .spyOn(process.stdout, 'write')
          .mockReturnValue(true);

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            if (callCount === 0) {
              const error = new Error('spawn xclip ENOENT');
              (error as NodeJS.ErrnoException).code = 'ENOENT';
              child.emit('error', error);
              child.emit('close', 1);
              callCount++;
            } else {
              const error = new Error('spawn xsel ENOENT');
              (error as NodeJS.ErrnoException).code = 'ENOENT';
              child.emit('error', error);
              child.emit('close', 1);
            }
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        // TTY available → OSC 52 succeeds → should not throw
        // （訳）TTY がある → OSC 52 が成功 → 例外にならないはず（stdout に ESC ] 52 ; c ; … BEL が書かれる）
        await copyToClipboard(testText);

        expect(writeSpy).toHaveBeenCalled();
        const written = writeSpy.mock.calls[0]?.[0] as string;
        expect(written).toContain('\x1b]52;c;');
        expect(written).toContain('\x07');

        writeSpy.mockRestore();
        Object.defineProperty(process.stdout, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      });

      it('should try OSC 52 when xclip/xsel fail but no TTY is available', async () => {
        const testText = 'Hello, world!';
        let callCount = 0;
        const linuxOptions: SpawnOptions = {
          stdio: ['pipe', 'inherit', 'pipe'],
        };
        const errorMsg = "Error: Can't open display:";
        const exitCode = 1;

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            // e.g., cannot connect to X server
            // （訳）例: X サーバーに接続できない
            if (callCount === 0) {
              child.stderr.emit('data', errorMsg);
              child.emit('close', exitCode);
              callCount++;
            } else {
              child.stderr.emit('data', errorMsg);
              child.emit('close', exitCode);
            }
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        // No TTY available — OSC 52 will fail
        // （訳）TTY がない — OSC 52 は失敗する
        const originalIsTTY = process.stdout.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', {
          value: false,
          configurable: true,
        });

        const xclipErrorMsg = `'xclip' exited with code ${exitCode}${errorMsg ? `: ${errorMsg}` : ''}`;
        const xselErrorMsg = `'xsel' exited with code ${exitCode}${errorMsg ? `: ${errorMsg}` : ''}`;

        await expect(copyToClipboard(testText)).rejects.toThrow(
          `Clipboard unavailable: xclip/xsel failed ("${xclipErrorMsg}", "${xselErrorMsg}") and OSC 52 requires a TTY. Try running inside a terminal emulator.`,
        );

        expect(mockSpawn).toHaveBeenCalledTimes(2);
        expect(mockSpawn).toHaveBeenNthCalledWith(
          1,
          'xclip',
          ['-selection', 'clipboard'],
          linuxOptions,
        );
        expect(mockSpawn).toHaveBeenNthCalledWith(
          2,
          'xsel',
          ['--clipboard', '--input'],
          linuxOptions,
        );

        Object.defineProperty(process.stdout, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      });

      it('should succeed with OSC 52 when xclip/xsel fail but TTY is available', async () => {
        const testText = 'Hello, world!';
        let callCount = 0;
        const errorMsg = "Error: Can't open display:";
        const exitCode = 1;

        mockSpawn.mockImplementation(() => {
          const child = createMockChild();

          setTimeout(() => {
            // e.g., cannot connect to X server
            // （訳）例: X サーバーに接続できない
            if (callCount === 0) {
              child.stderr.emit('data', errorMsg);
              child.emit('close', exitCode);
              callCount++;
            } else {
              child.stderr.emit('data', errorMsg);
              child.emit('close', exitCode);
            }
          }, 0);

          return child as unknown as ReturnType<typeof spawn>;
        });

        // TTY available — OSC 52 should succeed
        // （訳）TTY がある — OSC 52 は成功するはず
        const originalIsTTY = process.stdout.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', {
          value: true,
          configurable: true,
        });
        const writeSpy = vi
          .spyOn(process.stdout, 'write')
          .mockReturnValue(true);

        // Should not throw — OSC 52 succeeds
        // （訳）例外にならないはず — OSC 52 が成功する。書き込まれた内容に Base64 化したテキストが入っていることも確認する
        await copyToClipboard(testText);

        expect(writeSpy).toHaveBeenCalled();
        const written = writeSpy.mock.calls[0]?.[0] as string;
        expect(written).toContain('\x1b]52;c;');
        expect(written).toContain(
          Buffer.from(testText, 'utf-8').toString('base64'),
        );
        expect(written).toContain('\x07');

        writeSpy.mockRestore();
        Object.defineProperty(process.stdout, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      });
    });

    describe('on unsupported platform', () => {
      beforeEach(() => {
        mockProcess.platform = 'unsupported';
      });

      it('should throw error for unsupported platform', async () => {
        await expect(copyToClipboard('test')).rejects.toThrow(
          'Unsupported platform: unsupported',
        );
      });
    });

    // 【補足】macOS（pbcopy）を例に、stderr なしの非 0 終了のメッセージ形式と、空文字・複数行・記号を含む
    // テキストがそのまま stdin に渡されること（加工・エスケープしない）を確認する。
    describe('error handling', () => {
      beforeEach(() => {
        mockProcess.platform = 'darwin';
      });

      it('should handle command exit without stderr', async () => {
        const testText = 'Hello, world!';

        setTimeout(() => {
          mockChild.emit('close', 1);
        }, 0);

        await expect(copyToClipboard(testText)).rejects.toThrow(
          "'pbcopy' exited with code 1",
        );
      });

      it('should handle empty text', async () => {
        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard('');

        expect(mockChild.stdin.write).toHaveBeenCalledWith('');
      });

      it('should handle multiline text', async () => {
        const multilineText = 'Line 1\nLine 2\nLine 3';

        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard(multilineText);

        expect(mockChild.stdin.write).toHaveBeenCalledWith(multilineText);
      });

      it('should handle special characters', async () => {
        const specialText = 'Special chars: !@#$%^&*()_+-=[]{}|;:,.<>?';

        setTimeout(() => {
          mockChild.emit('close', 0);
        }, 0);

        await copyToClipboard(specialText);

        expect(mockChild.stdin.write).toHaveBeenCalledWith(specialText);
      });
    });
  });

  // 【補足】getUrlOpenCommand(): URL をブラウザで開く OS 標準コマンド名を返す
  // （macOS: open、Windows: start、Linux とその他: xdg-open）。認証画面を開く処理などで使われる。
  describe('getUrlOpenCommand', () => {
    describe('on macOS (darwin)', () => {
      beforeEach(() => {
        mockProcess.platform = 'darwin';
      });
      it('should return open', () => {
        expect(getUrlOpenCommand()).toBe('open');
      });
    });

    describe('on Windows (win32)', () => {
      beforeEach(() => {
        mockProcess.platform = 'win32';
      });
      it('should return start', () => {
        expect(getUrlOpenCommand()).toBe('start');
      });
    });

    describe('on Linux (linux)', () => {
      beforeEach(() => {
        mockProcess.platform = 'linux';
      });
      it('should return xdg-open', () => {
        expect(getUrlOpenCommand()).toBe('xdg-open');
      });
    });

    describe('on unmatched OS', () => {
      beforeEach(() => {
        mockProcess.platform = 'unmatched';
      });
      it('should return xdg-open', () => {
        expect(getUrlOpenCommand()).toBe('xdg-open');
      });
    });
  });
});

// 【補足】findMidInputSlashCommand(text, cursorOffset): 文章の途中（例: "please /rev|"、| はカーソル）で
// 入力中のスラッシュコマンドを見つけ、補完候補を出すために使う。戻り値は
//   { token: '/rev'（トークン全体）, startPos: '/' の位置, partialCommand: 'rev'（入力済みの部分） }
// 見つからなければ null。条件: '/' の直前が空白（または改行）、カーソルがトークンのちょうど末尾にあること。
// 行頭（位置 0）の '/' は別の「行頭補完」が担当するので対象外。位置は UTF-16 単位ではなくコードポイント単位。
describe('findMidInputSlashCommand', () => {
  it('returns null for a slash at position 0 (handled by start-of-line completion)', () => {
    expect(findMidInputSlashCommand('/review', 7)).toBeNull();
  });

  it('returns match for a later slash token when the buffer starts with /', () => {
    const result = findMidInputSlashCommand('/review /sto', 12);
    expect(result).toEqual({
      token: '/sto',
      startPos: 8,
      partialCommand: 'sto',
    });
  });

  it('returns match for a slash token after a newline when the buffer starts with /', () => {
    const result = findMidInputSlashCommand('/review\n/sto', 12);
    expect(result).toEqual({
      token: '/sto',
      startPos: 8,
      partialCommand: 'sto',
    });
  });

  it('returns null when cursor is before the slash token', () => {
    // "hello /review", cursor at position 3 (inside "hello")
    // （訳）"hello /review" で、カーソルは位置 3（"hello" の中）
    expect(findMidInputSlashCommand('hello /review', 3)).toBeNull();
  });

  it('returns match when cursor is exactly at the end of the token', () => {
    // "hello /re", cursor at end (offset=9)
    // （訳）"hello /re" で、カーソルは末尾（offset=9）
    const result = findMidInputSlashCommand('hello /re', 9);
    expect(result).toEqual({
      token: '/re',
      startPos: 6,
      partialCommand: 're',
    });
  });

  it('returns null when cursor is inside the token (not at the end)', () => {
    // "hello /review", cursor at offset 9 (inside 'review')
    // slashPos=6, fullCommand="review"(len=6), end=13 → 9 !== 13 → null
    // （訳）"hello /review" で、カーソルは offset 9（'review' の中）。
    // '/' の位置=6、コマンド全体="review"（長さ 6）、末尾=13 → 9 は 13 と異なる → null
    expect(findMidInputSlashCommand('hello /review', 9)).toBeNull();
  });

  it('returns null when cursor has moved past the token into a space', () => {
    // "hello /review ", cursor at offset 14 (after the trailing space)
    // （訳）"hello /review " で、カーソルは offset 14（末尾の空白の後ろ）
    expect(findMidInputSlashCommand('hello /review ', 14)).toBeNull();
  });

  it('returns match for empty partial (cursor immediately after /)', () => {
    // partialCommand="" → getBestSlashCommandMatch will return null, but
    // findMidInputSlashCommand itself should return the match object
    // （訳）partialCommand="" の場合、getBestSlashCommandMatch は null を返すが、
    // findMidInputSlashCommand 自体は一致オブジェクトを返すべき
    const result = findMidInputSlashCommand('hello /', 7);
    expect(result).toEqual({
      token: '/',
      startPos: 6,
      partialCommand: '',
    });
  });

  it('returns null when / is not preceded by whitespace', () => {
    // "hello/review", no space before slash
    // （訳）"hello/review" で、スラッシュの前に空白がない（パスや "and/or" のような文字列を誤検出しない）
    expect(findMidInputSlashCommand('hello/review', 12)).toBeNull();
  });

  it('handles a non-BMP prefix before the token (code-point offsets)', () => {
    // "please 👍 /sto": 👍 is one code point but two UTF-16 units, so the
    // code-point cursor offset (13) is one short of the UTF-16 offset (14).
    // A UTF-16-based implementation slices one char early and returns null.
    // （訳）"please 👍 /sto": 👍 はコードポイントでは 1 文字だが UTF-16 では 2 単位（サロゲートペア）なので、
    // コードポイント単位のカーソル位置（13）は UTF-16 単位の位置（14）より 1 小さい。
    // UTF-16 基準の実装だと 1 文字手前で切り出してしまい null を返す。
    // 【補足】JS の文字列の length や slice は UTF-16 単位（Java の String と同じ）。`[...input]` で
    // 展開するとコードポイント単位の配列になる。
    const input = 'please 👍 /sto';
    const cursorOffset = [...input].length; // 13 code points, cursor at end （13 コードポイント。カーソルは末尾）
    expect(cursorOffset).toBe(13);
    const result = findMidInputSlashCommand(input, cursorOffset);
    expect(result).toEqual({
      token: '/sto',
      startPos: 9, // code-point index of "/" （"/" のコードポイント単位の位置）
      partialCommand: 'sto',
    });
  });
});

// 【補足】findSlashCommandTokens(text, commands): 入力中のすべての /コマンド トークンを探し、それぞれが
// 有効（valid）か判定する。入力欄でのハイライト表示などに使われる。判定ルール:
//   - 行頭のトークン: ユーザーが呼べる（userInvocable）かつ非表示（hidden）でないコマンドなら有効
//   - 文中のトークン: モデルが呼べる（modelInvocable）コマンドなら有効（モデルへの依頼文中で参照する用途）
//   - スキル（kind: 'skill'）が行頭から連続して並ぶ場合は、後続のスキルも有効（スタック）
// mockCommands は modelInvocable / userInvocable / hidden の組み合わせを網羅したテスト用コマンド一覧。
// `as Parameters<typeof findSlashCommandTokens>[1]` は「関数の第 2 引数の型」に合わせるキャスト。
describe('findSlashCommandTokens', () => {
  const mockCommands = [
    {
      name: 'review',
      description: 'Review code',
      kind: 'built-in' as const,
      modelInvocable: true,
      userInvocable: true,
      hidden: false,
    },
    {
      name: 'clear',
      description: 'Clear conversation',
      kind: 'built-in' as const,
      modelInvocable: false,
      userInvocable: true,
      hidden: false,
    },
    {
      name: 'hidden-cmd',
      description: 'Hidden',
      kind: 'built-in' as const,
      modelInvocable: true,
      userInvocable: true,
      hidden: true,
    },
    {
      name: 'model-only',
      description: 'Model-only command',
      kind: 'built-in' as const,
      modelInvocable: true,
      userInvocable: false,
      hidden: false,
    },
  ] as Parameters<typeof findSlashCommandTokens>[1];

  it('returns empty array for empty text', () => {
    expect(findSlashCommandTokens('', mockCommands)).toEqual([]);
  });

  it('marks line-start known command as valid', () => {
    const tokens = findSlashCommandTokens('/clear some args', mockCommands);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ commandName: 'clear', valid: true });
  });

  it('marks line-start hidden command as invalid', () => {
    const tokens = findSlashCommandTokens('/hidden-cmd', mockCommands);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({
      commandName: 'hidden-cmd',
      valid: false,
    });
  });

  it('marks line-start non-user-invocable command as invalid', () => {
    const tokens = findSlashCommandTokens('/model-only', mockCommands);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({
      commandName: 'model-only',
      valid: false,
    });
  });

  it('marks mid-input modelInvocable command as valid', () => {
    const tokens = findSlashCommandTokens(
      'please /review this code',
      mockCommands,
    );
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ commandName: 'review', valid: true });
  });

  it('marks mid-input model-only command as valid', () => {
    const tokens = findSlashCommandTokens(
      'please /model-only this code',
      mockCommands,
    );
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({
      commandName: 'model-only',
      valid: true,
    });
  });

  it('marks mid-input non-modelInvocable command as invalid', () => {
    const tokens = findSlashCommandTokens(
      'please /clear everything',
      mockCommands,
    );
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ commandName: 'clear', valid: false });
  });

  // 【補足】以下 3 件はスキルのスタック（/skillA /skillB と行頭から並べて複数スキルを同時に使う）の境界:
  // スキルが連続していれば 2 つ目以降も有効、スキル以外のコマンドは有効にならない、
  // 先頭がスキル以外ならその後のスキルはスタック扱いにならない。
  it('marks same-line stacked skill tokens as valid even when the later skill is not model-invocable', () => {
    const commands = [
      {
        name: 'review-skill',
        description: 'Review code',
        kind: 'skill' as const,
        modelInvocable: true,
        userInvocable: true,
        hidden: false,
      },
      {
        name: 'store-locally',
        description: 'Store locally',
        kind: 'skill' as const,
        modelInvocable: false,
        userInvocable: true,
        hidden: false,
      },
    ] as Parameters<typeof findSlashCommandTokens>[1];

    const tokens = findSlashCommandTokens(
      '/review-skill /store-locally',
      commands,
    );

    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toMatchObject({
      commandName: 'review-skill',
      valid: true,
    });
    expect(tokens[1]).toMatchObject({
      commandName: 'store-locally',
      valid: true,
    });
  });

  it('does not mark non-skill tokens valid after a stacked skill prefix', () => {
    const commands = [
      {
        name: 'review-skill',
        description: 'Review code',
        kind: 'skill' as const,
        modelInvocable: true,
        userInvocable: true,
        hidden: false,
      },
      {
        name: 'clear',
        description: 'Clear conversation',
        kind: 'built-in' as const,
        modelInvocable: false,
        userInvocable: true,
        hidden: false,
      },
    ] as Parameters<typeof findSlashCommandTokens>[1];

    const tokens = findSlashCommandTokens('/review-skill /clear', commands);

    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toMatchObject({
      commandName: 'review-skill',
      valid: true,
    });
    expect(tokens[1]).toMatchObject({ commandName: 'clear', valid: false });
  });

  it('does not mark stackable skills valid after a non-skill prefix', () => {
    const commands = [
      {
        name: 'clear',
        description: 'Clear conversation',
        kind: 'built-in' as const,
        modelInvocable: false,
        userInvocable: true,
        hidden: false,
      },
      {
        name: 'store-locally',
        description: 'Store locally',
        kind: 'skill' as const,
        modelInvocable: false,
        userInvocable: true,
        hidden: false,
      },
    ] as Parameters<typeof findSlashCommandTokens>[1];

    const tokens = findSlashCommandTokens('/clear /store-locally', commands);

    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toMatchObject({ commandName: 'clear', valid: true });
    expect(tokens[1]).toMatchObject({
      commandName: 'store-locally',
      valid: false,
    });
  });

  it('marks unknown token as invalid', () => {
    const tokens = findSlashCommandTokens('/usr/bin/something', mockCommands);
    // /usr matches nothing, so invalid
    // （訳）/usr はどのコマンドにも一致しないので無効
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ commandName: 'usr', valid: false });
  });

  it('returns correct start and end positions', () => {
    const text = 'run /review now';
    const tokens = findSlashCommandTokens(text, mockCommands);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].start).toBe(4);
    expect(tokens[0].end).toBe(11); // '/review' is 7 chars, starts at 4 （'/review' は 7 文字で位置 4 から始まる。end は終端の次の位置）
  });

  // 【補足】コマンドの別名（altNames。ここでは /stats の別名 /usage）でも有効と判定されること。
  it('marks altName token as valid (line-start)', () => {
    const commandsWithAlt = [
      ...mockCommands,
      {
        name: 'stats',
        description: 'Show stats',
        kind: 'built-in' as const,
        modelInvocable: false,
        userInvocable: true,
        hidden: false,
        altNames: ['usage'],
      },
    ] as Parameters<typeof findSlashCommandTokens>[1];

    const tokens = findSlashCommandTokens('/usage', commandsWithAlt);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ commandName: 'usage', valid: true });
  });
});

// ---------------------------------------------------------------------------
// getBestSlashCommandMatch
// ---------------------------------------------------------------------------
// 【補足】getBestSlashCommandMatch(partial, commands, recentCommands?): 文中で入力途中の /コマンド に対し、
// ゴースト補完（カーソルの後ろに薄く表示する続きの文字）に使う最良の候補を 1 つ選ぶ。選び方:
//   1. モデルが呼べる（modelInvocable）コマンドのうち、名前が partial で始まるものに絞る
//   2. completionPriority の高い順。同点なら最近使った（recentCommands）ものを優先
//   3. 完全一致は、引数ヒント（argumentHint）がある場合だけ候補に残す（補完する続きがないため）
// 戻り値は fullCommand（コマンド名全体）、suffix（入力済み部分の続き）、argumentHint など。
// makeCommand はテスト用のコマンドオブジェクトを既定値付きで作るヘルパー。
describe('getBestSlashCommandMatch', () => {
  const makeCommand = (
    name: string,
    opts: {
      modelInvocable?: boolean;
      completionPriority?: number;
      argumentHint?: string;
      altNames?: string[];
    } = {},
  ) =>
    ({
      name,
      description: `${name} desc`,
      kind: 'built-in',
      modelInvocable: opts.modelInvocable ?? true,
      completionPriority: opts.completionPriority ?? 0,
      argumentHint: opts.argumentHint,
      altNames: opts.altNames,
      userInvocable: true,
      hidden: false,
    }) as Parameters<typeof getBestSlashCommandMatch>[1][number];

  const cmds = [
    makeCommand('review', { completionPriority: 5 }),
    makeCommand('refactor', { completionPriority: 3 }),
    makeCommand('run', { completionPriority: 1 }),
  ];

  it('returns null for empty partialCommand', () => {
    expect(getBestSlashCommandMatch('', cmds)).toBeNull();
  });

  it('returns null when no commands match', () => {
    expect(getBestSlashCommandMatch('xyz', cmds)).toBeNull();
  });

  it('returns null for non-modelInvocable commands', () => {
    const nonInvocable = [makeCommand('reset', { modelInvocable: false })];
    expect(getBestSlashCommandMatch('re', nonInvocable)).toBeNull();
  });

  it('returns the best prefix match by completionPriority', () => {
    // 'r' matches review(5), refactor(3), run(1) — highest priority wins
    // （訳）'r' は review(5)・refactor(3)・run(1) に一致する — 優先度が最も高いものが選ばれる
    const result = getBestSlashCommandMatch('r', cmds);
    expect(result).not.toBeNull();
    expect(result!.fullCommand).toBe('review');
    expect(result!.suffix).toBe('eview');
  });

  it('returns argumentHint when command has one', () => {
    const withHint = [makeCommand('ask', { argumentHint: '<query>' })];
    const result = getBestSlashCommandMatch('as', withHint);
    expect(result!.argumentHint).toBe('<query>');
  });

  it('respects recentCommands ordering (recent overrides lower priority)', () => {
    // 'r' matches review(5), refactor(3), run(1)
    // Make 'run' recently used — but completionPriority takes precedence
    // （訳）'r' は review(5)・refactor(3)・run(1) に一致する。'run' を最近使ったことにする — ただし
    // completionPriority のほうが優先される。
    // 【注意: 実装との差異】テスト名は「recent overrides lower priority（最近使ったものが低い優先度を上書き）」
    // だが、実際に検証しているのは逆で、completionPriority が最近の使用より優先されること。
    const recentCommands: RecentSlashCommands = new Map([
      ['run', { name: 'run', usedAt: Date.now(), count: 10 }],
    ]);
    const result = getBestSlashCommandMatch('r', cmds, recentCommands);
    // completionPriority is checked first, so review (priority=5) still wins
    // （訳）completionPriority が先に比較されるので、review（優先度 5）が依然として選ばれる
    expect(result!.fullCommand).toBe('review');
  });

  it('uses recentCommands to break a tie in completionPriority', () => {
    const tied = [
      makeCommand('alpha', { completionPriority: 5 }),
      makeCommand('albet', { completionPriority: 5 }),
    ];
    const recentCommands: RecentSlashCommands = new Map([
      ['albet', { name: 'albet', usedAt: Date.now(), count: 1 }],
    ]);
    const result = getBestSlashCommandMatch('al', tied, recentCommands);
    expect(result!.fullCommand).toBe('albet');
  });

  it('excludes exact-match commands without argumentHint', () => {
    // 'review' exactly matches 'review' with no argumentHint → excluded
    // （訳）'review' は 'review' に完全一致し、argumentHint もない → 補完する続きがないので除外
    const result = getBestSlashCommandMatch('review', cmds);
    expect(result).toBeNull();
  });

  it('includes exact-match command when it has argumentHint', () => {
    const withHint = [makeCommand('review', { argumentHint: '<file>' })];
    const result = getBestSlashCommandMatch('review', withHint);
    expect(result).not.toBeNull();
    expect(result!.suffix).toBe('');
  });
});

// ---------------------------------------------------------------------------
// consumesContextAnnouncementLatch
// ---------------------------------------------------------------------------
// 【補足】consumesContextAnnouncementLatch(prompt, options): 入力の送信が「メインモデルへの 1 ターン」に
// なるかを判定し、true なら「Read context files: …」（QWEN.md などコンテキストファイルを読み込んだ旨）の
// 告知を一度だけ表示するためのラッチ（1 回で消費されるフラグ）を消費する。
// 呼び出し元: ../AppContainer.tsx、../opentui/opentui-app-shell.tsx。
// モデルに届かない入力（空、/btw、ローカルのスラッシュコマンド、未知のコマンド、シェルモード中の入力）では
// 消費せず、次の本当のプロンプトまで告知を取っておく。
describe('consumesContextAnnouncementLatch', () => {
  const makeCommand = (name: string, modelInvocable: boolean): SlashCommand =>
    ({
      name,
      description: `${name} desc`,
      kind: modelInvocable ? CommandKind.SKILL : CommandKind.BUILT_IN,
      modelInvocable,
      action: vi.fn(),
    }) as SlashCommand;

  const slashCommands = [
    makeCommand('feat-dev', true),
    makeCommand('help', false),
  ];
  const options = (shellModeActive: boolean) => ({
    shellModeActive,
    slashCommands,
  });

  it('admits a plain prompt', () => {
    expect(consumesContextAnnouncementLatch('hello', options(false))).toBe(
      true,
    );
  });

  it('rejects blank input (dropped by the queue)', () => {
    expect(consumesContextAnnouncementLatch('', options(false))).toBe(false);
  });

  it('rejects /btw side-questions (fork via runForkedAgent, no main turn)', () => {
    expect(
      consumesContextAnnouncementLatch('/btw side note', options(false)),
    ).toBe(false);
  });

  it('consumes ?btw (not a slash command, goes to the main model)', () => {
    expect(
      consumesContextAnnouncementLatch('?btw side note', options(false)),
    ).toBe(true);
  });

  it('rejects local slash commands (no model turn)', () => {
    expect(consumesContextAnnouncementLatch('/help', options(false))).toBe(
      false,
    );
  });

  it('rejects unknown slash commands', () => {
    expect(
      consumesContextAnnouncementLatch('/no-such-command x', options(false)),
    ).toBe(false);
  });

  it('admits model-invocable slash commands (expanded to submit_prompt)', () => {
    expect(
      consumesContextAnnouncementLatch('/feat-dev implement X', options(false)),
    ).toBe(true);
  });

  it('rejects plain input while shell mode is active', () => {
    expect(consumesContextAnnouncementLatch('ls -la', options(true))).toBe(
      false,
    );
  });

  it('admits model-invocable slash commands even while shell mode is active', () => {
    // Slash commands are routed before the shell-mode intercept.
    // （訳）スラッシュコマンドは、シェルモードによる横取りより先に振り分けられる。
    expect(
      consumesContextAnnouncementLatch('/feat-dev implement X', options(true)),
    ).toBe(true);
  });

  it('rejects local slash commands while shell mode is active', () => {
    expect(consumesContextAnnouncementLatch('/help', options(true))).toBe(
      false,
    );
  });
});

// 【補足】isContextFilesAnnouncement(item): 履歴アイテムがコンテキストファイル告知かを判定する。
// 種別が INFO で、かつ本文が CONTEXT_FILES_ANNOUNCEMENT_PREFIX で始まる場合だけ true。
// 履歴の巻き戻し・復元時に告知の重複表示を防ぐために使われる。
describe('isContextFilesAnnouncement', () => {
  it('matches an INFO item with the announcement prefix', () => {
    expect(
      isContextFilesAnnouncement({
        type: 'info',
        text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} QWEN.md`,
      }),
    ).toBe(true);
  });

  it('rejects a non-INFO item even when text starts with the prefix', () => {
    // A user prompt literally starting with "Read context files:" must
    // not be treated as the announcement after a rewind.
    // （訳）ユーザーのプロンプトが文字どおり "Read context files:" で始まっていても、巻き戻し（rewind）後に
    // それを告知として扱ってはならない。
    expect(
      isContextFilesAnnouncement({
        type: 'user',
        text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} please`,
      }),
    ).toBe(false);
  });

  it('rejects an INFO item without the prefix', () => {
    expect(
      isContextFilesAnnouncement({
        type: 'info',
        text: 'Memory refreshed successfully.',
      }),
    ).toBe(false);
  });
});
