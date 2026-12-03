/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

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
  checkHasEditorType,
  getDiffCommand,
  openDiff,
  allowEditorTypeInSandbox,
  isEditorAvailable,
  isTerminalEditor,
  getExternalEditorCommand,
  type EditorType,
} from './editor.js';
import { execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// 【補足】このファイルの役割: editor.ts（外部エディタ連携）の単体テスト。Qwen Code はツールによる
// ファイル変更の差分（diff）をユーザーに確認・修正してもらうため、VS Code / Cursor / Zed などの GUI エディタや
// vim / neovim / emacs などの端末エディタを起動する。このテストでは次を検証する:
// - checkHasEditorType: エディタのコマンドが PATH 上にあるか（OS ごとに `command -v` / `where.exe` で探す）
// - getDiffCommand / openDiff: 差分表示用のコマンドと引数を組み立て、子プロセスとして起動する
// - allowEditorTypeInSandbox / isEditorAvailable: サンドボックス内では GUI エディタを使えない制約
// - getExternalEditorCommand: 単一ファイルを外部エディタで開く（Windows の .cmd/.bat はシェル経由が必要）
// - Zed の macOS アプリ（Zed.app 内の CLI）検出
// 実際にプロセスを起動しないよう、child_process と fs をモックに差し替えている。

// 【補足】child_process（execSync / spawn / spawnSync）と fs.existsSync をモック化する。
// vi.mock はファイル先頭に巻き上げられるので、下の import は自動的にモック版を受け取る。
// spawnSync の既定値は「エラーなし・終了コード 0」（端末エディタが正常終了した扱い）。
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({ error: null, status: 0 })),
}));

vi.mock('fs', () => ({
  existsSync: vi.fn(),
}));

const originalPlatform = process.platform;

// 【補足】以下はテストを簡潔に書くためのヘルパー群:
// - setPlatform: process.platform を差し替えて OS を模擬する
// - found / notFound / foundSecond: execSync（コマンド存在確認）の結果を「見つかった / 見つからない /
//   1 つ目は失敗し 2 つ目で見つかった」に設定する
// - hasApp / hasZedApp: existsSync（macOS の .app バンドル存在確認）の結果を設定する
// - mockSpawn: spawn した子プロセスが指定イベント（close / error）を即座に発火するようにする
// - diff / open: old.txt と new.txt の差分コマンド取得・起動の省略形
const setPlatform = (value: string) =>
  Object.defineProperty(process, 'platform', { value });
const found = (path: string) =>
  (execSync as Mock).mockReturnValue(Buffer.from(path));
const notFound = () =>
  (execSync as Mock).mockImplementation(() => {
    throw new Error(); // no command found （コマンドが見つからない）
  });
const foundSecond = (path: string) =>
  (execSync as Mock)
    .mockImplementationOnce(() => {
      throw new Error(); // first command not found （1 つ目のコマンドは見つからない）
    })
    .mockReturnValueOnce(Buffer.from(path));
const hasApp = (exists: boolean) =>
  (existsSync as Mock).mockReturnValue(exists);
// Accept any path containing Zed.app (the check is for Contents/MacOS/cli).
// （Zed.app を含むパスならすべて「存在する」とみなす。実装が確認するのは Contents/MacOS/cli。）
const hasZedApp = () =>
  (existsSync as Mock).mockImplementation((path: string) =>
    path.includes('Zed.app'),
  );
/** Stubs spawn() so its child fires `event` with `arg`; returns the `on` mock. （spawn() をスタブ化し、子プロセスが `event` を `arg` 付きで発火するようにする。戻り値は `on` のモック。） */
const mockSpawn = (event: 'close' | 'error', arg: unknown) => {
  const on = vi.fn((e, cb) => {
    if (e === event) cb(arg);
  });
  (spawn as Mock).mockReturnValue({ on });
  return on;
};
const diff = (editor: EditorType) =>
  getDiffCommand('old.txt', 'new.txt', editor);
const open = (editor: EditorType, onEditorClose: () => void = () => {}) =>
  openDiff('old.txt', 'new.txt', editor, onEditorClose);
// 【補足】GUI エディタの差分表示引数。--wait はエディタのタブが閉じられるまでコマンドを終了させない指定で、
// これにより Qwen Code はユーザーが差分の確認を終えるまで待てる。
const GUI_DIFF_ARGS = ['--wait', '--diff', 'old.txt', 'new.txt'];
const GUI_EDITORS: EditorType[] = [
  'vscode',
  'vscodium',
  'windsurf',
  'cursor',
  'trae',
];
const TERMINAL_EDITORS: EditorType[] = ['vim', 'neovim', 'emacs'];

// 【補足】エディタごとの候補コマンド（先頭から順に存在確認する）。Windows では npm 系のラッパーが
// code.cmd のような .cmd ファイルになるため別リストを持つ。
// PLATFORMS は OS ごとの想定パスと、存在確認に使うコマンド（probe）を表すテスト用の表。
// `as const` により key が 'commands' | 'win32Commands' のリテラル型になり、entry[key] で型安全に参照できる。
const EDITOR_COMMANDS: Array<{
  editor: EditorType;
  commands: string[];
  win32Commands: string[];
}> = [
  { editor: 'vscode', commands: ['code'], win32Commands: ['code.cmd'] },
  { editor: 'vscodium', commands: ['codium'], win32Commands: ['codium.cmd'] },
  { editor: 'windsurf', commands: ['windsurf'], win32Commands: ['windsurf'] },
  { editor: 'cursor', commands: ['cursor'], win32Commands: ['cursor'] },
  { editor: 'vim', commands: ['vim'], win32Commands: ['vim'] },
  { editor: 'neovim', commands: ['nvim'], win32Commands: ['nvim'] },
  { editor: 'zed', commands: ['zed', 'zeditor'], win32Commands: ['zed'] },
  { editor: 'emacs', commands: ['emacs'], win32Commands: ['emacs.exe'] },
  { editor: 'trae', commands: ['trae'], win32Commands: ['trae'] },
];
const PLATFORMS = [
  {
    platform: 'linux',
    label: 'non-windows',
    key: 'commands',
    path: (cmd: string) => `/usr/bin/${cmd}`,
    probe: (cmd: string) => `command -v ${cmd}`,
  },
  {
    platform: 'win32',
    label: 'windows',
    key: 'win32Commands',
    path: (cmd: string) => `C:\\Program Files\\...\\${cmd}`,
    probe: (cmd: string) => `where.exe ${cmd}`,
  },
] as const;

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

  // 【補足】エディタ × OS の全組み合わせについて、for ループで it を動的に生成している。
  // 1 つ目の候補が見つかれば true、1 つ目がなく 2 つ目があれば true（execSync 2 回）、
  // どれもなければ false（候補数ぶん execSync が呼ばれる）ことを確認する。
  describe('checkHasEditorType', () => {
    for (const entry of EDITOR_COMMANDS) {
      const { editor } = entry;
      describe(`${editor}`, () => {
        for (const { platform, label, key, path, probe } of PLATFORMS) {
          const cmds = entry[key];
          it(`should return true if first command "${cmds[0]}" exists on ${label}`, () => {
            setPlatform(platform);
            found(path(cmds[0]));
            expect(checkHasEditorType(editor)).toBe(true);
            expect(execSync).toHaveBeenCalledWith(probe(cmds[0]), {
              stdio: 'ignore',
            });
          });

          if (cmds.length > 1) {
            it(`should return true if first command doesn't exist but second command "${cmds[1]}" exists on ${label}`, () => {
              setPlatform(platform);
              foundSecond(path(cmds[1]));
              expect(checkHasEditorType(editor)).toBe(true);
              expect(execSync).toHaveBeenCalledTimes(2);
            });
          }

          it(`should return false if none of the commands exist on ${label}`, () => {
            setPlatform(platform);
            notFound();
            expect(checkHasEditorType(editor)).toBe(false);
            expect(execSync).toHaveBeenCalledTimes(cmds.length);
          });
        }
      });
    }
  });

  // 【補足】getDiffCommand は「起動するコマンド名と引数」を返す。GUI エディタは見つかった候補を使い、
  // どれも見つからなければ最後の候補にフォールバックする。vim/neovim は読み取り専用の旧ファイルと
  // 編集可能な新ファイルを左右に並べ、保存で全終了する設定を -c で多数渡す。
  describe('getDiffCommand', () => {
    const guiEntries = EDITOR_COMMANDS.filter((e) =>
      GUI_EDITORS.includes(e.editor),
    );
    for (const entry of guiEntries) {
      for (const { platform, label, key, path } of PLATFORMS) {
        const cmds = entry[key];
        const expectDiff = (command: string) =>
          expect(diff(entry.editor)).toEqual({ command, args: GUI_DIFF_ARGS });

        it(`should use first command "${cmds[0]}" when it exists on ${label}`, () => {
          setPlatform(platform);
          found(path(cmds[0]));
          expectDiff(cmds[0]);
        });

        if (cmds.length > 1) {
          it(`should use second command "${cmds[1]}" when first doesn't exist on ${label}`, () => {
            setPlatform(platform);
            foundSecond(path(cmds[1]));
            expectDiff(cmds[1]);
          });
        }

        it(`should fall back to last command "${cmds[cmds.length - 1]}" when none exist on ${label}`, () => {
          setPlatform(platform);
          notFound();
          expectDiff(cmds[cmds.length - 1]);
        });
      }
    }

    for (const [editor, command] of [
      ['vim', 'vim'],
      ['neovim', 'nvim'],
    ] as const) {
      it(`should return the correct command for ${editor}`, () => {
        expect(diff(editor)).toEqual({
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

    it('should return the correct command for emacs', () => {
      expect(diff('emacs')).toEqual({
        command: 'emacs',
        args: ['--eval', '(ediff "old.txt" "new.txt")'],
      });
    });

    it('should escape backslashes and quotes in emacs paths', () => {
      // Backslashes (Windows separators) and double quotes are Elisp string
      // metacharacters: unescaped, a quote ends the (ediff ...) string early
      // and a backslash swallows the following path character.
      // （バックスラッシュ（Windows のパス区切り）とダブルクォートは Elisp 文字列のメタ文字である。
      // エスケープしないと、クォートは (ediff ...) の文字列を途中で終わらせ、バックスラッシュは
      // 直後のパスの文字を飲み込んでしまう。）
      const command = getDiffCommand(
        'C:\\tmp\\a"b.txt',
        '/tmp/new.txt',
        'emacs',
      );
      expect(command).toEqual({
        command: 'emacs',
        args: ['--eval', '(ediff "C:\\\\tmp\\\\a\\"b.txt" "/tmp/new.txt")'],
      });
    });

    it('should return null for an unsupported editor', () => {
      // @ts-expect-error Testing unsupported editor
      expect(diff('foobar')).toBeNull();
    });

    // Zed is handled specially for macOS app detection.
    // （Zed は macOS のアプリ検出があるため特別扱いされる。Linux では zed → zeditor の順で探す。）
    describe('Zed', () => {
      it('should use CLI command "zed" when it exists on Linux', () => {
        setPlatform('linux');
        found('/usr/bin/zed');
        expect(diff('zed')).toEqual({ command: 'zed', args: GUI_DIFF_ARGS });
      });

      it('should use CLI command "zeditor" when "zed" does not exist on Linux', () => {
        setPlatform('linux');
        foundSecond('/usr/bin/zeditor');
        expect(diff('zed')).toEqual({
          command: 'zeditor',
          args: GUI_DIFF_ARGS,
        });
      });

      it('should return null on Linux when no CLI commands exist', () => {
        setPlatform('linux');
        notFound();
        hasApp(false);
        expect(diff('zed')).toBeNull();
      });

      it('should use CLI command "zed" on Windows when it exists', () => {
        setPlatform('win32');
        found('C:\\Program Files\\Zed\\zed.exe');
        expect(diff('zed')).toEqual({ command: 'zed', args: GUI_DIFF_ARGS });
      });
    });
  });

  // 【補足】openDiff は実際にエディタを起動する。GUI エディタは spawn（非同期）で起動し、close イベントで
  // 終了コードを確認する（0 以外・起動失敗なら Promise を reject）。Windows では shell: true が必要。
  // 端末エディタは spawnSync（同期）で起動する。端末を占有するため、終了まで Node 側の処理を止める必要があるから。
  describe('openDiff', () => {
    for (const editor of GUI_EDITORS) {
      it(`should call spawn for ${editor}`, async () => {
        const on = mockSpawn('close', 0);
        await open(editor);
        const diffCommand = diff(editor)!;
        expect(spawn).toHaveBeenCalledWith(
          diffCommand.command,
          diffCommand.args,
          { stdio: 'inherit', shell: process.platform === 'win32' },
        );
        expect(on).toHaveBeenCalledWith('close', expect.any(Function));
        expect(on).toHaveBeenCalledWith('error', expect.any(Function));
      });

      it(`should reject if spawn for ${editor} fails`, async () => {
        mockSpawn('error', new Error('spawn error'));
        await expect(open(editor)).rejects.toThrow('spawn error');
      });

      it(`should reject if ${editor} exits with non-zero code`, async () => {
        mockSpawn('close', 1);
        await expect(open(editor)).rejects.toThrow(
          `${editor} exited with code 1`,
        );
      });
    }

    describe('Zed', () => {
      it('should call spawn for zed on macOS with CLI', async () => {
        setPlatform('darwin');
        found('/usr/local/bin/zed');
        hasApp(false);
        mockSpawn('close', 0);
        await open('zed');
        expect(spawn).toHaveBeenCalledWith('zed', GUI_DIFF_ARGS, {
          stdio: 'inherit',
          shell: false,
        });
      });

      it('should call spawn for zed on macOS with app bundle CLI', async () => {
        setPlatform('darwin');
        notFound();
        hasZedApp();
        mockSpawn('close', 0);
        await open('zed');
        expect(spawn).toHaveBeenCalled();
        // The command is the app bundle's CLI tool, not the GUI binary.
        // （起動されるのはアプリバンドル内の CLI ツールであり、GUI 本体のバイナリではない。）
        expect((spawn as Mock).mock.calls[0][0]).toMatch(/MacOS[/\\]cli$/);
      });

      it('should reject if zed is not installed', async () => {
        setPlatform('darwin');
        notFound();
        hasApp(false);
        // Completes without throwing (logs the error to debugLogger).
        // （例外を投げずに完了する（エラーは debugLogger に記録される）。
        // 【補足】テスト名は "should reject" だが、実際には reject せず正常終了することを確認している。）
        await open('zed');
      });
    });

    for (const editor of TERMINAL_EDITORS) {
      it(`should call spawnSync for ${editor}`, async () => {
        await open(editor);
        const diffCommand = diff(editor)!;
        expect(spawnSync).toHaveBeenCalledWith(
          diffCommand.command,
          diffCommand.args,
          { stdio: 'inherit' },
        );
      });
    }

    it('should handle unsupported editor gracefully', async () => {
      // Completes without throwing (logs the error to debugLogger).
      // （例外を投げずに完了する（エラーは debugLogger に記録される）。）
      // @ts-expect-error Testing unsupported editor
      await open('foobar');
    });

    // 【補足】onEditorClose は端末エディタ終了後に呼ばれるコールバック。端末エディタは Ink の TUI 画面を
    // 一時的に乗っ取るので、終了後（エラー時も）に画面を再描画するために必要【推測】。
    // GUI エディタや Zed は端末を使わないので呼ばれない。
    describe('onEditorClose callback', () => {
      for (const editor of TERMINAL_EDITORS) {
        it(`should call onEditorClose for ${editor} on close`, async () => {
          const onEditorClose = vi.fn();
          await open(editor, onEditorClose);
          expect(onEditorClose).toHaveBeenCalledTimes(1);
        });

        it(`should call onEditorClose for ${editor} on error`, async () => {
          const onEditorClose = vi.fn();
          (spawnSync as Mock).mockImplementation(() => {
            throw new Error('spawn error');
          });
          await expect(open(editor, onEditorClose)).rejects.toThrow(
            'spawn error',
          );
          expect(onEditorClose).toHaveBeenCalledTimes(1);
        });
      }

      for (const editor of GUI_EDITORS) {
        it(`should not call onEditorClose for ${editor}`, async () => {
          const onEditorClose = vi.fn();
          mockSpawn('close', 0);
          await open(editor, onEditorClose);
          expect(onEditorClose).not.toHaveBeenCalled();
        });
      }

      it('should not call onEditorClose for zed', async () => {
        setPlatform('darwin');
        found('/usr/local/bin/zed');
        hasApp(false);
        const onEditorClose = vi.fn();
        mockSpawn('close', 0);
        await open('zed', onEditorClose);
        expect(onEditorClose).not.toHaveBeenCalled();
      });
    });
  });

  // 【補足】環境変数 SANDBOX が設定されている（Docker 等のサンドボックス内で動作中）場合、ホストの GUI を
  // 開けないので GUI エディタは不可、端末エディタのみ可。vi.stubEnv は環境変数を一時的に差し替える。
  describe('allowEditorTypeInSandbox', () => {
    for (const editor of ['vim', 'emacs', 'neovim'] as const) {
      it(`should allow ${editor} in sandbox mode`, () => {
        vi.stubEnv('SANDBOX', 'sandbox');
        expect(allowEditorTypeInSandbox(editor)).toBe(true);
      });

      it(`should allow ${editor} when not in sandbox mode`, () => {
        expect(allowEditorTypeInSandbox(editor)).toBe(true);
      });
    }

    const guiEditors: EditorType[] = [
      'vscode',
      'vscodium',
      'windsurf',
      'cursor',
      'zed',
      'trae',
    ];
    for (const editor of guiEditors) {
      it(`should not allow ${editor} in sandbox mode`, () => {
        vi.stubEnv('SANDBOX', 'sandbox');
        expect(allowEditorTypeInSandbox(editor)).toBe(false);
      });

      it(`should allow ${editor} when not in sandbox mode`, () => {
        expect(allowEditorTypeInSandbox(editor)).toBe(true);
      });
    }
  });

  // 【補足】isEditorAvailable は「有効なエディタ名 かつ インストール済み かつ サンドボックス制約を満たす」かを判定する。
  // 設定画面などで選択可能なエディタを決めるのに使われる。
  describe('isEditorAvailable', () => {
    it.each([
      ['should return false for undefined editor', undefined],
      ['should return false for empty string editor', ''],
      ['should return false for invalid editor type', 'invalid-editor'],
    ])('%s', (_title, editor) => {
      expect(isEditorAvailable(editor)).toBe(false);
    });

    it('should return true for vscode when installed and not in sandbox mode', () => {
      found('/usr/bin/code');
      expect(isEditorAvailable('vscode')).toBe(true);
    });

    it('should return false for vscode when not installed and not in sandbox mode', () => {
      notFound();
      expect(isEditorAvailable('vscode')).toBe(false);
    });

    it.each([
      [false, 'vscode', 'code'],
      [true, 'vim', 'vim'],
      [true, 'emacs', 'emacs'],
      [true, 'neovim', 'nvim'],
    ] as Array<[boolean, EditorType, string]>)(
      'should return %s for %s when installed and in sandbox mode',
      (expected, editor, bin) => {
        found(`/usr/bin/${bin}`);
        vi.stubEnv('SANDBOX', 'sandbox');
        expect(isEditorAvailable(editor)).toBe(expected);
      },
    );
  });

  // 【補足】macOS では Zed の CLI が PATH になくても、/Applications（またはユーザーの ~/Applications）の
  // Zed.app 内の CLI を使える。PATH 上の CLI を優先し、Linux ではアプリ検出を行わないことを確認する。
  describe('Zed macOS app detection', () => {
    describe('checkHasEditorType for Zed', () => {
      it('should return true on macOS when Zed.app exists even if CLI is not in PATH', () => {
        setPlatform('darwin');
        notFound();
        hasApp(true);
        expect(checkHasEditorType('zed')).toBe(true);
      });

      it('should return false on macOS when Zed.app does not exist and CLI is not in PATH', () => {
        setPlatform('darwin');
        notFound();
        hasApp(false);
        expect(checkHasEditorType('zed')).toBe(false);
      });

      it('should return true on macOS when Zed CLI is in PATH', () => {
        setPlatform('darwin');
        found('/usr/local/bin/zed');
        expect(checkHasEditorType('zed')).toBe(true);
      });

      it('should not check for Zed.app on non-macOS platforms', () => {
        setPlatform('linux');
        notFound();
        hasApp(true); // ignored on Linux （Linux では無視される）
        expect(checkHasEditorType('zed')).toBe(false);
      });
    });

    describe('getDiffCommand for Zed on macOS', () => {
      it('should use app bundle CLI path when CLI is not in PATH', () => {
        setPlatform('darwin');
        notFound();
        hasZedApp();
        const diffCommand = diff('zed');
        expect(diffCommand).not.toBeNull();
        // The command is the CLI tool (…/MacOS/cli), not the GUI binary zed.
        // （コマンドは CLI ツール（…/MacOS/cli）であり、GUI 本体のバイナリ zed ではない。）
        expect(diffCommand!.command).toMatch(/MacOS[/\\]cli$/);
        expect(diffCommand!.args).toEqual(GUI_DIFF_ARGS);
      });

      it('should prefer CLI in PATH over app bundle', () => {
        setPlatform('darwin');
        found('/usr/local/bin/zed');
        hasApp(true); // app also exists （アプリも存在する）
        expect(diff('zed')).toEqual({ command: 'zed', args: GUI_DIFF_ARGS });
      });

      it('should return null when Zed is not installed at all', () => {
        setPlatform('darwin');
        notFound();
        hasApp(false);
        expect(diff('zed')).toBeNull();
      });

      it('should check user Applications folder as fallback', () => {
        setPlatform('darwin');
        notFound();
        hasZedApp();
        const diffCommand = diff('zed');
        expect(diffCommand).not.toBeNull();
        expect(diffCommand!.command).toMatch(/MacOS[/\\]cli$/);
      });
    });
  });

  describe('isTerminalEditor', () => {
    it('should return true for terminal editors', () => {
      expect(isTerminalEditor('vim')).toBe(true);
      expect(isTerminalEditor('neovim')).toBe(true);
      expect(isTerminalEditor('emacs')).toBe(true);
    });

    it('should return false for GUI editors', () => {
      expect(isTerminalEditor('vscode')).toBe(false);
      expect(isTerminalEditor('vscodium')).toBe(false);
      expect(isTerminalEditor('windsurf')).toBe(false);
      expect(isTerminalEditor('cursor')).toBe(false);
      expect(isTerminalEditor('zed')).toBe(false);
      expect(isTerminalEditor('trae')).toBe(false);
    });
  });

  // 【補足】getExternalEditorCommand は、差分ではなく 1 つのファイル（例: プロンプト編集用の一時ファイル）を
  // 外部エディタで開くためのコマンドを返す。GUI エディタには --wait を付け、端末エディタはファイルパスのみ。
  // needsShell は Windows の .cmd / .bat を起動する際に shell: true が必要かどうか
  // （Node.js はセキュリティ上の理由で .cmd/.bat をシェルなしで直接 spawn できない）。
  describe('getExternalEditorCommand', () => {
    /** Resolves `editor` for /tmp/file.txt and asserts a command was found. （/tmp/file.txt 用に `editor` のコマンドを解決し、見つかったことを検証する。） */
    const external = (editor: EditorType) => {
      const result = getExternalEditorCommand(editor, '/tmp/file.txt');
      expect(result).not.toBeNull();
      return result!;
    };

    it('should return null when editor executable is not found', () => {
      (execSync as Mock).mockImplementation(() => {
        throw new Error('not found');
      });
      hasApp(false);
      expect(getExternalEditorCommand('vscode', '/tmp/file.txt')).toBeNull();
    });

    /** Resolves `editor` on Linux with its binary at /usr/bin/`bin`. （Linux 上で、バイナリが /usr/bin/`bin` にあるものとして `editor` を解決する。） */
    const onLinux = (editor: EditorType, bin: string) => {
      setPlatform('linux');
      found(`/usr/bin/${bin}`);
      return external(editor);
    };

    // `command` null: the original case did not check the resolved command.
    // （`command` が null の行: 元のテストケースは解決されたコマンドを検証していなかったため、ここでも検証しない。）
    it.each([
      ['vscode', 'code', 'code'],
      ['vscodium', 'codium', 'codium'],
      ['windsurf', 'windsurf', 'windsurf'],
      ['cursor', 'cursor', null],
      ['trae', 'trae', 'trae'],
      ['zed', 'zed', null],
    ] as Array<[EditorType, string, string | null]>)(
      'should return --wait flag for %s',
      (editor, bin, command) => {
        const result = onLinux(editor, bin);
        if (command !== null) expect(result.command).toBe(command);
        expect(result.args).toEqual(['/tmp/file.txt', '--wait']);
      },
    );

    it.each([
      ['vim', 'vim'],
      ['neovim', 'nvim'],
      ['emacs', 'emacs'],
    ] as Array<[EditorType, string]>)(
      'should return plain args for %s (terminal editor)',
      (editor, bin) => {
        const result = onLinux(editor, bin);
        expect(result.command).toBe(bin);
        expect(result.args).toEqual(['/tmp/file.txt']);
      },
    );

    const needsShell = (platform: string, path: string, editor: EditorType) => {
      setPlatform(platform);
      found(path);
      return external(editor).needsShell;
    };

    it('should set needsShell=true for .cmd executables on Windows', () => {
      expect(needsShell('win32', 'C:\\code.cmd', 'vscode')).toBe(true);
    });

    it('should set needsShell=true for .bat executables on Windows', () => {
      expect(needsShell('win32', 'C:\\code.bat', 'vscode')).toBe(true);
    });

    it('should set needsShell=false for non-.cmd executables on Windows', () => {
      expect(needsShell('win32', 'C:\\cursor', 'cursor')).toBe(false);
    });

    it('should set needsShell=false on non-Windows', () => {
      expect(needsShell('linux', '/usr/bin/code', 'vscode')).toBe(false);
    });

    it('should return null for invalid editor type', () => {
      const result = getExternalEditorCommand(
        'nano' as EditorType,
        '/tmp/file.txt',
      );
      expect(result).toBeNull();
    });
  });
});
