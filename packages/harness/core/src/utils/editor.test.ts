/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: editor.ts（外部エディタ連携）の単体テスト。
// エージェントがファイル編集を提案したとき、ユーザーは VS Code / Vim / Emacs 等の外部エディタで差分（diff）を開いて
// 内容を修正できる（tools/modifiable-tool.ts から openDiff が呼ばれる）。このファイルでは次を検証する:
// - hasValidEditorCommand(Async): エディタのコマンドが PATH 上にあるか（Linux 等は `command -v`、Windows は `where.exe`）
// - getDiffCommand: エディタごとの diff 起動コマンドと引数
// - openDiff: GUI エディタは spawn（非同期）、端末エディタは spawnSync（端末を占有）で起動し、終了を UI に通知する
// - isEditorAvailable(Async) / resolveEditorAsync: 利用可否の判定と、使えない場合の UI へのエディタ選択要求
import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import {
  hasValidEditorCommand,
  hasValidEditorCommandAsync,
  getDiffCommand,
  openDiff,
  isEditorAvailable,
  isEditorAvailableAsync,
  resolveEditorAsync,
  type EditorType,
} from './editor.js';
import { coreEvents, CoreEvent } from './events.js';
import { exec, execSync, spawn, spawnSync } from 'node:child_process';
import { runLogger } from './runLogger.js';

// 【補足】child_process をまるごとモックし、実際にエディタやコマンドを起動しない。
// spawnSync は既定で「成功（status: 0）」を返す。
vi.mock('child_process', () => ({
  exec: vi.fn(),
  execSync: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({ error: null, status: 0 })),
}));

// 【補足】process.platform は読み取り専用なので Object.defineProperty で上書きし、Linux / Windows の分岐を切り替える。
// テストの前後で必ず元の値に戻し、他のテストへ影響しないようにしている。
const originalPlatform = process.platform;

describe('editor utils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      writable: true,
    });
  });

  describe('hasValidEditorCommand', () => {
    // 【補足】エディタ種別ごとに、Linux/macOS で探すコマンド名と Windows で探すコマンド名の一覧。
    // 複数ある場合は先頭から順に探す（例: zed は zed → zeditor）。
    const testCases: Array<{
      editor: EditorType;
      commands: string[];
      win32Commands: string[];
    }> = [
      { editor: 'vscode', commands: ['code'], win32Commands: ['code.cmd'] },
      {
        editor: 'vscodium',
        commands: ['codium'],
        win32Commands: ['codium.cmd'],
      },
      {
        editor: 'windsurf',
        commands: ['windsurf'],
        win32Commands: ['windsurf'],
      },
      { editor: 'cursor', commands: ['cursor'], win32Commands: ['cursor'] },
      { editor: 'vim', commands: ['vim'], win32Commands: ['vim'] },
      { editor: 'neovim', commands: ['nvim'], win32Commands: ['nvim'] },
      { editor: 'zed', commands: ['zed', 'zeditor'], win32Commands: ['zed'] },
      { editor: 'emacs', commands: ['emacs'], win32Commands: ['emacs.exe'] },
      {
        editor: 'antigravity',
        commands: ['agy', 'antigravity'],
        win32Commands: ['agy.cmd', 'antigravity.cmd', 'antigravity'],
      },
      { editor: 'hx', commands: ['hx'], win32Commands: ['hx'] },
    ];

    // 【補足】for ループで各エディタについて同じ形のテストを動的に生成している（パラメータ化テストの一種）。
    for (const { editor, commands, win32Commands } of testCases) {
      describe(`${editor}`, () => {
        // Non-windows tests
        // Windows 以外でのテスト
        it(`should return true if first command "${commands[0]}" exists on non-windows`, () => {
          Object.defineProperty(process, 'platform', { value: 'linux' });
          // 【補足】execSync の戻り値をモックし、コマンドが見つかった状態を再現する。throw させると「見つからない」状態になる。
          (execSync as Mock).mockReturnValue(
            Buffer.from(`/usr/bin/${commands[0]}`),
          );
          expect(hasValidEditorCommand(editor)).toBe(true);
          expect(execSync).toHaveBeenCalledWith(`command -v ${commands[0]}`, {
            stdio: 'ignore',
          });
        });

        if (commands.length > 1) {
          it(`should return true if first command doesn't exist but second command "${commands[1]}" exists on non-windows`, () => {
            Object.defineProperty(process, 'platform', { value: 'linux' });
            (execSync as Mock)
              .mockImplementationOnce(() => {
                throw new Error(); // first command not found （1 つ目のコマンドは見つからない）
              })
              .mockReturnValueOnce(Buffer.from(`/usr/bin/${commands[1]}`)); // second command found （2 つ目のコマンドは見つかる）
            expect(hasValidEditorCommand(editor)).toBe(true);
            expect(execSync).toHaveBeenCalledTimes(2);
          });
        }

        it(`should return false if none of the commands exist on non-windows`, () => {
          Object.defineProperty(process, 'platform', { value: 'linux' });
          (execSync as Mock).mockImplementation(() => {
            throw new Error(); // all commands not found （どのコマンドも見つからない）
          });
          expect(hasValidEditorCommand(editor)).toBe(false);
          expect(execSync).toHaveBeenCalledTimes(commands.length);
        });

        // Windows tests
        // Windows でのテスト
        it(`should return true if first command "${win32Commands[0]}" exists on windows`, () => {
          Object.defineProperty(process, 'platform', { value: 'win32' });
          (execSync as Mock).mockReturnValue(
            Buffer.from(`C:\\Program Files\\...\\${win32Commands[0]}`),
          );
          expect(hasValidEditorCommand(editor)).toBe(true);
          expect(execSync).toHaveBeenCalledWith(
            `where.exe ${win32Commands[0]}`,
            {
              stdio: 'ignore',
            },
          );
        });

        if (win32Commands.length > 1) {
          it(`should return true if first command doesn't exist but second command "${win32Commands[1]}" exists on windows`, () => {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            (execSync as Mock)
              .mockImplementationOnce(() => {
                throw new Error(); // first command not found （1 つ目のコマンドは見つからない）
              })
              .mockReturnValueOnce(
                Buffer.from(`C:\\Program Files\\...\\${win32Commands[1]}`),
              ); // second command found （2 つ目のコマンドは見つかる）
            expect(hasValidEditorCommand(editor)).toBe(true);
            expect(execSync).toHaveBeenCalledTimes(2);
          });
        }

        it(`should return false if none of the commands exist on windows`, () => {
          Object.defineProperty(process, 'platform', { value: 'win32' });
          (execSync as Mock).mockImplementation(() => {
            throw new Error(); // all commands not found （どのコマンドも見つからない）
          });
          expect(hasValidEditorCommand(editor)).toBe(false);
          expect(execSync).toHaveBeenCalledTimes(win32Commands.length);
        });
      });
    }
  });

  // 【補足】getDiffCommand: GUI エディタは「--wait --diff 旧 新」で起動する（--wait でエディタを閉じるまで待つ）。
  // どのコマンドも見つからない場合は、一覧の最後のコマンド名をそのまま使う（フォールバック）。
  describe('getDiffCommand', () => {
    const guiEditors: Array<{
      editor: EditorType;
      commands: string[];
      win32Commands: string[];
    }> = [
      { editor: 'vscode', commands: ['code'], win32Commands: ['code.cmd'] },
      {
        editor: 'vscodium',
        commands: ['codium'],
        win32Commands: ['codium.cmd'],
      },
      {
        editor: 'windsurf',
        commands: ['windsurf'],
        win32Commands: ['windsurf'],
      },
      { editor: 'cursor', commands: ['cursor'], win32Commands: ['cursor'] },
      { editor: 'zed', commands: ['zed', 'zeditor'], win32Commands: ['zed'] },
      {
        editor: 'antigravity',
        commands: ['agy', 'antigravity'],
        win32Commands: ['agy.cmd', 'antigravity.cmd', 'antigravity'],
      },
    ];

    for (const { editor, commands, win32Commands } of guiEditors) {
      // Non-windows tests
      // Windows 以外でのテスト
      it(`should use first command "${commands[0]}" when it exists on non-windows`, () => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        (execSync as Mock).mockReturnValue(
          Buffer.from(`/usr/bin/${commands[0]}`),
        );
        const diffCommand = getDiffCommand('old.txt', 'new.txt', editor);
        expect(diffCommand).toEqual({
          command: commands[0],
          args: ['--wait', '--diff', 'old.txt', 'new.txt'],
        });
      });

      if (commands.length > 1) {
        it(`should use second command "${commands[1]}" when first doesn't exist on non-windows`, () => {
          Object.defineProperty(process, 'platform', { value: 'linux' });
          (execSync as Mock)
            .mockImplementationOnce(() => {
              throw new Error(); // first command not found （1 つ目のコマンドは見つからない）
            })
            .mockReturnValueOnce(Buffer.from(`/usr/bin/${commands[1]}`)); // second command found （2 つ目のコマンドは見つかる）

          const diffCommand = getDiffCommand('old.txt', 'new.txt', editor);
          expect(diffCommand).toEqual({
            command: commands[1],
            args: ['--wait', '--diff', 'old.txt', 'new.txt'],
          });
        });
      }

      it(`should fall back to last command "${commands[commands.length - 1]}" when none exist on non-windows`, () => {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        (execSync as Mock).mockImplementation(() => {
          throw new Error(); // all commands not found （どのコマンドも見つからない）
        });

        const diffCommand = getDiffCommand('old.txt', 'new.txt', editor);
        expect(diffCommand).toEqual({
          command: commands[commands.length - 1],
          args: ['--wait', '--diff', 'old.txt', 'new.txt'],
        });
      });

      // Windows tests
      // Windows でのテスト
      it(`should use first command "${win32Commands[0]}" when it exists on windows`, () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        (execSync as Mock).mockReturnValue(
          Buffer.from(`C:\\Program Files\\...\\${win32Commands[0]}`),
        );
        const diffCommand = getDiffCommand('old.txt', 'new.txt', editor);
        expect(diffCommand).toEqual({
          command: win32Commands[0],
          args: ['--wait', '--diff', 'old.txt', 'new.txt'],
        });
      });

      if (win32Commands.length > 1) {
        it(`should use second command "${win32Commands[1]}" when first doesn't exist on windows`, () => {
          Object.defineProperty(process, 'platform', { value: 'win32' });
          (execSync as Mock)
            .mockImplementationOnce(() => {
              throw new Error(); // first command not found （1 つ目のコマンドは見つからない）
            })
            .mockReturnValueOnce(
              Buffer.from(`C:\\Program Files\\...\\${win32Commands[1]}`),
            ); // second command found （2 つ目のコマンドは見つかる）

          const diffCommand = getDiffCommand('old.txt', 'new.txt', editor);
          expect(diffCommand).toEqual({
            command: win32Commands[1],
            args: ['--wait', '--diff', 'old.txt', 'new.txt'],
          });
        });
      }

      it(`should fall back to last command "${win32Commands[win32Commands.length - 1]}" when none exist on windows`, () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        (execSync as Mock).mockImplementation(() => {
          throw new Error(); // all commands not found （どのコマンドも見つからない）
        });

        const diffCommand = getDiffCommand('old.txt', 'new.txt', editor);
        expect(diffCommand).toEqual({
          command: win32Commands[win32Commands.length - 1],
          args: ['--wait', '--diff', 'old.txt', 'new.txt'],
        });
      });
    }

    // 【補足】端末エディタ（vim / neovim）は -d で差分モードを開き、左（旧ファイル）を読み取り専用にし、
    // ハイライト・タブライン・ステータスラインで操作方法を表示し、保存時（BufWritePost）に全終了（wqa）するよう -c で設定する。
    const terminalEditors: Array<{
      editor: EditorType;
      command: string;
    }> = [
      { editor: 'vim', command: 'vim' },
      { editor: 'neovim', command: 'nvim' },
    ];

    for (const { editor, command } of terminalEditors) {
      it(`should return the correct command for ${editor}`, () => {
        const diffCommand = getDiffCommand('old.txt', 'new.txt', editor);
        expect(diffCommand).toEqual({
          command,
          args: [
            '-d',
            '-i',
            'NONE',
            '-c',
            'wincmd h | set readonly | wincmd l',
            '-c',
            'highlight DiffAdd cterm=bold ctermbg=22 guibg=#005f00 | highlight DiffChange cterm=bold ctermbg=24 guibg=#005f87 | highlight DiffText ctermbg=21 guibg=#0000af | highlight DiffDelete ctermbg=52 guibg=#5f0000',
            '-c',
            'set showtabline=2 | set tabline=[Instructions]\\ :wqa(save\\ &\\ quit)\\ \\|\\ i/esc(toggle\\ edit\\ mode)',
            '-c',
            'wincmd h | setlocal statusline=OLD\\ FILE',
            '-c',
            'wincmd l | setlocal statusline=%#StatusBold#NEW\\ FILE\\ :wqa(save\\ &\\ quit)\\ \\|\\ i/esc(toggle\\ edit\\ mode)',
            '-c',
            'autocmd BufWritePost * wqa',
            'old.txt',
            'new.txt',
          ],
        });
      });
    }

    // 【補足】Emacs は ediff を --eval で呼ぶため、ファイル名中の " や \ を Lisp 文字列としてエスケープする必要がある。
    it('should return the correct command for emacs with escaped paths', () => {
      const command = getDiffCommand(
        'old file "quote".txt',
        'new file \\back\\slash.txt',
        'emacs',
      );
      expect(command).toEqual({
        command: 'emacs',
        args: [
          '--eval',
          '(ediff "old file \\"quote\\".txt" "new file \\\\back\\\\slash.txt")',
        ],
      });
    });

    it('should return the correct command for helix', () => {
      const command = getDiffCommand('old.txt', 'new.txt', 'hx');
      expect(command).toEqual({
        command: 'hx',
        args: ['--vsplit', '--', 'old.txt', 'new.txt'],
      });
    });

    // 【補足】未対応のエディタ名なら null を返す。@ts-expect-error は「次の行は型エラーになるはず」と宣言して、わざと不正な値を渡すための指示。
    it('should return null for an unsupported editor', () => {
      // @ts-expect-error Testing unsupported editor
      const command = getDiffCommand('old.txt', 'new.txt', 'foobar');
      expect(command).toBeNull();
    });
  });

  // 【補足】openDiff の検証。GUI エディタは spawn で別プロセスとして起動し、close / error イベントを待つ。
  // spawn の戻り値は on() だけを持つ偽オブジェクトで、on('close', cb) が呼ばれたら即座に cb(終了コード) を呼んで終了を再現する。
  describe('openDiff', () => {
    const guiEditors: EditorType[] = [
      'vscode',
      'vscodium',
      'windsurf',
      'cursor',
      'zed',
    ];

    for (const editor of guiEditors) {
      it(`should call spawn for ${editor}`, async () => {
        const mockSpawnOn = vi.fn((event, cb) => {
          if (event === 'close') {
            cb(0);
          }
        });
        (spawn as Mock).mockReturnValue({ on: mockSpawnOn });

        await openDiff('old.txt', 'new.txt', editor);
        const diffCommand = getDiffCommand('old.txt', 'new.txt', editor)!;
        expect(spawn).toHaveBeenCalledWith(
          diffCommand.command,
          diffCommand.args,
          {
            // A GUI diff tool gets no terminal — this path does not enter the
            // alt screen, so inherited output would corrupt the live frame.
            // （日本語）GUI の差分ツールには端末を渡さない。この経路は代替画面（alt screen）に入らないので、
            // 出力を継承（inherit）すると表示中の TUI 画面が崩れてしまう。そのため stdout は無視し、stderr だけ pipe で受け取る。
            stdio: ['ignore', 'ignore', 'pipe'],
            shell: process.platform === 'win32',
          },
        );
        expect(mockSpawnOn).toHaveBeenCalledWith('close', expect.any(Function));
        expect(mockSpawnOn).toHaveBeenCalledWith('error', expect.any(Function));
      });

      // 【補足】起動自体に失敗（error イベント）したら Promise を reject する。
      it(`should reject if spawn for ${editor} fails`, async () => {
        const mockError = new Error('spawn error');
        const mockSpawnOn = vi.fn((event, cb) => {
          if (event === 'error') {
            cb(mockError);
          }
        });
        (spawn as Mock).mockReturnValue({ on: mockSpawnOn });

        await expect(openDiff('old.txt', 'new.txt', editor)).rejects.toThrow(
          'spawn error',
        );
      });

      // 【補足】エディタが非 0 で終了しても例外にはせず、警告ログを残して正常終了扱いにする。
      it(`should resolve and log warning if ${editor} exits with non-zero code`, async () => {
        const warnSpy = vi
          .spyOn(runLogger, 'warn')
          .mockImplementation(() => {});
        const mockSpawnOn = vi.fn((event, cb) => {
          if (event === 'close') {
            cb(1);
          }
        });
        (spawn as Mock).mockReturnValue({ on: mockSpawnOn });

        await openDiff('old.txt', 'new.txt', editor);
        expect(warnSpy).toHaveBeenCalledWith(`${editor} exited with code 1`);
      });

      // 【補足】非 0 終了時の stderr は端末に直接出さず（TUI が崩れるため）、警告ログに含めることを確認する。
      it(`should log ${editor}'s stderr with a non-zero exit instead of printing it to the terminal`, async () => {
        const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
        // openDiff registers the stderr 'data' handler before 'close', so the
        // handler is available by the time the mock fires the exit.
        // （日本語）openDiff は 'close' より前に stderr の 'data' ハンドラーを登録するので、
        // モックが終了イベントを発火する時点ではハンドラーが利用可能になっている。
        let stderrHandler: ((chunk: Buffer) => void) | undefined;
        (spawn as Mock).mockReturnValue({
          stderr: {
            on: (event: string, cb: (chunk: Buffer) => void) => {
              if (event === 'data') stderrHandler = cb;
            },
          },
          on: (event: string, cb: (code: number) => void) => {
            if (event === 'close') {
              stderrHandler?.(Buffer.from('EACCES: no ipc'));
              cb(1);
            }
          },
        });

        await openDiff('old.txt', 'new.txt', editor);
        expect(warnSpy).toHaveBeenCalledWith(
          `${editor} exited with code 1: EACCES: no ipc`,
        );
      });

      // 【補足】成功・失敗・起動エラーのいずれでも ExternalEditorClosed イベントを emit し、UI（TUI）に再描画などの後処理をさせる。
      // isTerminal: false は GUI エディタだったことを表す。
      it(`should emit ExternalEditorClosed when ${editor} exits successfully`, async () => {
        const emitSpy = vi.spyOn(coreEvents, 'emit');
        const mockSpawnOn = vi.fn((event, cb) => {
          if (event === 'close') {
            cb(0);
          }
        });
        (spawn as Mock).mockReturnValue({ on: mockSpawnOn });

        await openDiff('old.txt', 'new.txt', editor);
        expect(emitSpy).toHaveBeenCalledWith(CoreEvent.ExternalEditorClosed, {
          isTerminal: false,
        });
      });

      it(`should emit ExternalEditorClosed when ${editor} exits with non-zero code`, async () => {
        vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
        const emitSpy = vi.spyOn(coreEvents, 'emit');
        const mockSpawnOn = vi.fn((event, cb) => {
          if (event === 'close') {
            cb(1);
          }
        });
        (spawn as Mock).mockReturnValue({ on: mockSpawnOn });

        await openDiff('old.txt', 'new.txt', editor);
        expect(emitSpy).toHaveBeenCalledWith(CoreEvent.ExternalEditorClosed, {
          isTerminal: false,
        });
      });

      it(`should emit ExternalEditorClosed when ${editor} spawn errors`, async () => {
        const emitSpy = vi.spyOn(coreEvents, 'emit');
        const mockError = new Error('spawn error');
        const mockSpawnOn = vi.fn((event, cb) => {
          if (event === 'error') {
            cb(mockError);
          }
        });
        (spawn as Mock).mockReturnValue({ on: mockSpawnOn });

        await expect(openDiff('old.txt', 'new.txt', editor)).rejects.toThrow(
          'spawn error',
        );
        expect(emitSpy).toHaveBeenCalledWith(CoreEvent.ExternalEditorClosed, {
          isTerminal: false,
        });
      });

      // 【補足】Node.js では起動失敗時に error → close の順で両方が発火しうる。それでも閉じた通知は 1 回だけにすることを確認する。
      it(`should only emit ExternalEditorClosed once when ${editor} fires both error and close`, async () => {
        const emitSpy = vi.spyOn(coreEvents, 'emit');
        const callbacks: Record<string, (arg: unknown) => void> = {};
        const mockSpawnOn = vi.fn(
          (event: string, cb: (arg: unknown) => void) => {
            callbacks[event] = cb;
          },
        );
        (spawn as Mock).mockReturnValue({ on: mockSpawnOn });

        const promise = openDiff('old.txt', 'new.txt', editor);
        // Simulate Node.js behavior: error fires first, then close.
        // Node.js の挙動を再現する: 先に error、続いて close が発火する。
        callbacks['error'](new Error('spawn error'));
        callbacks['close'](1);

        await expect(promise).rejects.toThrow('spawn error');
        const editorClosedEmissions = emitSpy.mock.calls.filter(
          (call) => call[0] === CoreEvent.ExternalEditorClosed,
        );
        expect(editorClosedEmissions).toHaveLength(1);
      });
    }

    // 【補足】端末エディタは spawnSync + stdio: 'inherit' で起動し、編集が終わるまで同期的に端末を明け渡す。
    const terminalEditors: EditorType[] = ['vim', 'neovim', 'emacs', 'hx'];

    for (const editor of terminalEditors) {
      it(`should call spawnSync for ${editor}`, async () => {
        await openDiff('old.txt', 'new.txt', editor);
        const diffCommand = getDiffCommand('old.txt', 'new.txt', editor)!;
        expect(spawnSync).toHaveBeenCalledWith(
          diffCommand.command,
          diffCommand.args,
          {
            stdio: 'inherit',
          },
        );
      });
    }

    // 【補足】対応エディタでない場合は差分を開かず、「No diff tool available」のエラーログを出す。
    it('should log an error if diff command is not available', async () => {
      const consoleErrorSpy = vi
        .spyOn(runLogger, 'error')
        .mockImplementation(() => {});
      // @ts-expect-error Testing unsupported editor
      await openDiff('old.txt', 'new.txt', 'foobar');
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'No diff tool available. Install a supported editor.',
      );
    });
  });

  // 【補足】isEditorAvailable: 未指定・空文字・不正な種別は false、それ以外はコマンドの存在確認の結果を返す。
  describe('isEditorAvailable', () => {
    it('should return false for undefined editor', () => {
      expect(isEditorAvailable(undefined)).toBe(false);
    });

    it('should return false for empty string editor', () => {
      expect(isEditorAvailable('')).toBe(false);
    });

    it('should return false for invalid editor type', () => {
      expect(isEditorAvailable('invalid-editor')).toBe(false);
    });

    it('should return true for vscode when installed', () => {
      (execSync as Mock).mockReturnValue(Buffer.from('/usr/bin/code'));
      expect(isEditorAvailable('vscode')).toBe(true);
    });

    it('should return false for vscode when not installed', () => {
      (execSync as Mock).mockImplementation(() => {
        throw new Error();
      });
      expect(isEditorAvailable('vscode')).toBe(false);
    });

    it('should return true for vim when installed', () => {
      (execSync as Mock).mockReturnValue(Buffer.from('/usr/bin/vim'));
      expect(isEditorAvailable('vim')).toBe(true);
    });

    it('should return true for emacs when installed', () => {
      (execSync as Mock).mockReturnValue(Buffer.from('/usr/bin/emacs'));
      expect(isEditorAvailable('emacs')).toBe(true);
    });

    it('should return true for hx when installed', () => {
      (execSync as Mock).mockReturnValue(Buffer.from('/usr/bin/hx'));
      expect(isEditorAvailable('hx')).toBe(true);
    });

    it('should return true for neovim when installed', () => {
      (execSync as Mock).mockReturnValue(Buffer.from('/usr/bin/nvim'));
      expect(isEditorAvailable('neovim')).toBe(true);
    });
  });

  // Helper to create a mock exec that simulates async behavior
  // 非同期動作を再現する exec のモックを作るヘルパー
  // 【補足】exec(cmd, callback) 形式のコールバックを、implementation(cmd) が true なら成功、false なら「Command not found」エラーで呼ぶ。
  // 非同期版（...Async）の関数は exec を使うため、こちらでモックする。
  const mockExecAsync = (implementation: (cmd: string) => boolean): void => {
    (exec as unknown as Mock).mockImplementation(
      (
        cmd: string,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        if (implementation(cmd)) {
          callback(null, '/usr/bin/cmd', '');
        } else {
          callback(new Error('Command not found'), '', '');
        }
      },
    );
  };

  describe('hasValidEditorCommandAsync', () => {
    it('should return true if vim command exists', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      mockExecAsync((cmd) => cmd.includes('vim'));
      expect(await hasValidEditorCommandAsync('vim')).toBe(true);
    });

    it('should return false if vim command does not exist', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      mockExecAsync(() => false);
      expect(await hasValidEditorCommandAsync('vim')).toBe(false);
    });

    // 【補足】zed は zed → zeditor の順に探し、2 つ目だけ存在しても true になることを確認する。
    it('should check zed and zeditor commands in order', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      mockExecAsync((cmd) => cmd.includes('zeditor'));
      expect(await hasValidEditorCommandAsync('zed')).toBe(true);
    });
  });

  describe('isEditorAvailableAsync', () => {
    it('should return false for undefined editor', async () => {
      expect(await isEditorAvailableAsync(undefined)).toBe(false);
    });

    it('should return false for empty string editor', async () => {
      expect(await isEditorAvailableAsync('')).toBe(false);
    });

    it('should return false for invalid editor type', async () => {
      expect(await isEditorAvailableAsync('invalid-editor')).toBe(false);
    });

    it('should return true for vscode when installed', async () => {
      mockExecAsync((cmd) => cmd.includes('code'));
      expect(await isEditorAvailableAsync('vscode')).toBe(true);
    });

    it('should return false for vscode when not installed', async () => {
      mockExecAsync(() => false);
      expect(await isEditorAvailableAsync('vscode')).toBe(false);
    });

    it('should return true for vim when installed', async () => {
      mockExecAsync((cmd) => cmd.includes('vim'));
      expect(await isEditorAvailableAsync('vim')).toBe(true);
    });
  });

  // 【補足】resolveEditorAsync: 優先エディタが使えればそれを返し、使えない/未設定なら RequestEditorSelection を emit して
  // UI でユーザーに選ばせ、EditorSelected イベントで結果を受け取る（cli の ui/hooks/useEditorSettings.ts 側が応答する）。
  // テストでは setTimeout(0) で「後から UI が選択結果を返す」状況を再現している。
  describe('resolveEditorAsync', () => {
    it('should return the preferred editor when available', async () => {
      mockExecAsync((cmd) => cmd.includes('vim'));
      const result = await resolveEditorAsync('vim');
      expect(result).toBe('vim');
    });

    it('should request editor selection when preferred editor is not installed', async () => {
      mockExecAsync(() => false);
      const resolvePromise = resolveEditorAsync('vim');
      setTimeout(
        () => coreEvents.emit(CoreEvent.EditorSelected, { editor: 'neovim' }),
        0,
      );
      const result = await resolvePromise;
      expect(result).toBe('neovim');
    });

    it('should request editor selection when no preference is set', async () => {
      const emitSpy = vi.spyOn(coreEvents, 'emit');

      const resolvePromise = resolveEditorAsync(undefined);

      // Simulate UI selection
      // UI での選択を再現する
      setTimeout(
        () => coreEvents.emit(CoreEvent.EditorSelected, { editor: 'vim' }),
        0,
      );

      const result = await resolvePromise;
      expect(result).toBe('vim');
      expect(emitSpy).toHaveBeenCalledWith(CoreEvent.RequestEditorSelection);
    });

    it('should return undefined when editor selection is cancelled', async () => {
      const resolvePromise = resolveEditorAsync(undefined);

      // Simulate UI cancellation (exit dialog)
      // UI でのキャンセル（ダイアログを閉じる）を再現する
      setTimeout(
        () => coreEvents.emit(CoreEvent.EditorSelected, { editor: undefined }),
        0,
      );

      const result = await resolvePromise;
      expect(result).toBeUndefined();
    });

    // 【補足】AbortSignal で中断された場合は、選択を待たずに undefined を返す。
    it('should return undefined when abort signal is triggered', async () => {
      const controller = new AbortController();
      const resolvePromise = resolveEditorAsync(undefined, controller.signal);

      setTimeout(() => controller.abort(), 0);

      const result = await resolvePromise;
      expect(result).toBeUndefined();
    });
  });
});
