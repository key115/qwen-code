/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: terminalSetup.ts（/terminal-setup コマンドの本体）の単体テスト。
// terminalSetup() は利用中の端末（VS Code 系・Alacritty・Zed・macOS の Terminal.app など）を検出し、
// Shift+Enter / Ctrl+Enter で「改行」や「今すぐ送信」が使えるよう、端末側の設定ファイルにキー割り当てを書き込む。
// 呼び出し元は ui/commands/terminalSetupCommand.ts と、起動時の案内を出す useTerminalSetupPrompt()（同ファイル内）。
// ユーザーの設定ファイルを書き換える処理なので、
// 「既存設定を壊さない」「衝突したら書かない」「バックアップに失敗したら書かない」ことを重点的に検証している。
// 実ファイル・実プロセス・実 OS には一切触れず、fs/child_process/os などをすべてモックしている。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  assessTerminalSetup,
  terminalSetup,
  VSCODE_CTRL_ENTER_SEQUENCE,
  VSCODE_SHIFT_ENTER_SEQUENCE,
  shouldPromptForTerminalSetup,
  resetDetectTerminalCacheForTesting,
} from './terminalSetup.js';
import { terminalCapabilityManager } from './terminalCapabilityManager.js';

// Mock dependencies
// 依存先をモックに置き換える。
// 【補足】vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて先に実行されるため、
// ファクトリ内から参照するモック関数は vi.hoisted() でまとめて作っておく。
// exec/execFile: 外部コマンド（ps・defaults・PlistBuddy など）の実行、mkdir〜stat: ファイル操作、
// persistentGet/Set: 「設定済み」フラグを保存する永続状態、homedir/platform: OS 情報、
// nativeModifierAvailable: Shift+Return をネイティブに検出できるか、を差し替えるためのもの。
const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  execFile: vi.fn(),
  mkdir: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  copyFile: vi.fn(),
  stat: vi.fn(),
  persistentGet: vi.fn(),
  persistentSet: vi.fn(),
  homedir: vi.fn().mockReturnValue('/home/user'),
  platform: vi.fn().mockReturnValue('darwin'),
  nativeModifierAvailable: vi.fn().mockReturnValue(true),
  writeStream: {
    write: vi.fn(),
    on: vi.fn(),
  },
}));

vi.mock('node:child_process', () => ({
  exec: mocks.exec,
  execFile: mocks.execFile,
}));

// 【補足】node:fs は本物（importOriginal）をベースに、fs.promises の読み書き系と
// createWriteStream だけを差し替える。全部をモックにすると他モジュールの初期化が壊れるため。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const promises = {
    ...actual.promises,
    mkdir: mocks.mkdir,
    readFile: mocks.readFile,
    writeFile: mocks.writeFile,
    copyFile: mocks.copyFile,
    stat: mocks.stat,
  };
  return {
    ...actual,
    createWriteStream: () => mocks.writeStream,
    promises,
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: mocks.homedir,
    platform: mocks.platform,
  };
});

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    homedir: mocks.homedir,
  };
});

// 【補足】端末能力（Kitty キーボードプロトコルが有効か、修飾付き Enter を区別できるか、端末名）を固定する。
// 既定は「区別できない」＝セットアップが必要な状態。
vi.mock('./terminalCapabilityManager.js', () => ({
  terminalCapabilityManager: {
    isKittyProtocolEnabled: vi.fn().mockReturnValue(false),
    canDistinguishModifiedEnter: vi.fn().mockReturnValue(false),
    getTerminalName: vi.fn().mockReturnValue(undefined),
  },
}));

vi.mock('./nativeModifierDetector.js', () => ({
  isNativeModifierDetectionAvailable: mocks.nativeModifierAvailable,
}));

vi.mock('../../utils/persistentState.js', () => ({
  persistentState: {
    get: mocks.persistentGet,
    set: mocks.persistentSet,
  },
}));

describe('terminalSetup', () => {
  // 【補足】端末判定は環境変数（TERM_PROGRAM・TMUX・SSH_TTY など）に強く依存するため、
  // 実行環境の値が漏れ込まないよう全部空にしてから各テストで必要なものだけ設定する。
  // 端末検出結果はモジュール内にキャッシュされるので、resetDetectTerminalCacheForTesting() で毎回消す。
  // vi.stubEnv で差し替えた環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
  beforeEach(() => {
    vi.resetAllMocks();
    resetDetectTerminalCacheForTesting();
    vi.stubEnv('TERM_PROGRAM', '');
    vi.stubEnv('CURSOR_TRACE_ID', '');
    vi.stubEnv('VSCODE_GIT_ASKPASS_MAIN', '');
    vi.stubEnv('VSCODE_GIT_IPC_HANDLE', '');
    vi.stubEnv('TMUX', '');
    vi.stubEnv('STY', '');
    vi.stubEnv('SSH_TTY', '');
    vi.stubEnv('SSH_CONNECTION', '');
    vi.stubEnv('SSH_CLIENT', '');
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('ZED_TERM', '');
    vi.stubEnv('KITTY_WINDOW_ID', '');
    vi.stubEnv('WT_SESSION', '');
    vi.stubEnv('__CFBundleIdentifier', '');
    vi.stubEnv('XDG_CONFIG_HOME', '');

    // Default mocks
    // 既定のモック。
    // 【補足】readFile は既定で ENOENT（ファイル無し）を返し、exec は空の出力を返す。
    // （resetAllMocks で hoisted 側の既定値も消えるため、ここで設定し直している）
    mocks.homedir.mockReturnValue('/home/user');
    mocks.platform.mockReturnValue('darwin');
    mocks.nativeModifierAvailable.mockReturnValue(true);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.copyFile.mockResolvedValue(undefined);
    mocks.readFile.mockRejectedValue(
      Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
    );
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.stat.mockResolvedValue({ size: 1 });
    mocks.persistentGet.mockReturnValue(undefined);
    mocks.exec.mockImplementation((cmd, cb) => cb(null, { stdout: '' }));
    vi.mocked(
      terminalCapabilityManager.canDistinguishModifiedEnter,
    ).mockReturnValue(false);
    vi.mocked(terminalCapabilityManager.getTerminalName).mockReturnValue(
      undefined,
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】端末の検出: 環境変数から判別できること、できない場合は親プロセス名（ps コマンド）から推定すること。
  describe('detectTerminal', () => {
    it('should detect VS Code from env var', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      const result = await terminalSetup();
      expect(result.message).toContain('VS Code');
    });

    it('should detect Cursor from env var', async () => {
      process.env['CURSOR_TRACE_ID'] = 'some-id';
      const result = await terminalSetup();
      expect(result.message).toContain('Cursor');
    });

    // 【補足】Windsurf は VS Code 派生のため TERM_PROGRAM が vscode 相当になりうる。
    // Git の askpass パスに windsurf が含まれることで区別している。
    it('should detect Windsurf from env var', async () => {
      process.env['VSCODE_GIT_ASKPASS_MAIN'] = '/path/to/windsurf/askpass';
      const result = await terminalSetup();
      expect(result.message).toContain('Windsurf');
    });

    // 【補足】Linux で環境変数に手がかりが無いとき、ps の出力（親プロセス名 'code'）から VS Code と判定する。
    it('should detect from parent process', async () => {
      mocks.platform.mockReturnValue('linux');
      mocks.exec.mockImplementation((cmd, cb) => {
        cb(null, { stdout: 'code\n' });
      });

      const result = await terminalSetup();
      expect(result.message).toContain('VS Code');
    });

    // 【補足】検出結果はキャッシュされ、何度呼んでも ps の起動（プロセス生成）は 1 回だけであること。
    // 起動のたびに外部プロセスを作ると遅くなるため。
    it('should fork ps at most once across repeated callers', async () => {
      mocks.platform.mockReturnValue('linux');
      mocks.exec.mockImplementation((cmd, cb) => {
        cb(null, { stdout: 'code\n' });
      });

      await terminalSetup();
      await terminalSetup();
      await terminalSetup();

      expect(mocks.exec).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】VS Code 系エディタの統合ターミナル向け設定（keybindings.json への追記）の検証。
  // 各エントリは「キーが押されたら sendSequence でターミナルに指定の文字列を送る」設定。
  // shift+enter → 改行、ctrl+enter → CSI u 形式の Ctrl+Enter、cmd/alt+z 系 → undo/redo 用のシーケンス。
  describe('configureVSCodeStyle', () => {
    // 【補足】keybindings.json が無ければ新規作成し、6 件の割り当てをこの順で書き込むこと。
    // mock.calls[0][1] は「writeFile の 1 回目の呼び出しの第 2 引数（書き込んだ内容）」。
    it('should create new keybindings file if none exists', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockRejectedValue(
        Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      );

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(mocks.writeFile).toHaveBeenCalled();

      const writtenContent = JSON.parse(mocks.writeFile.mock.calls[0][1]);
      expect(writtenContent.map((item: { key?: string }) => item.key)).toEqual([
        'shift+enter',
        'ctrl+enter',
        'cmd+z',
        'alt+z',
        'shift+cmd+z',
        'shift+alt+z',
      ]);
    });

    it('should append to existing keybindings', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue('[]');

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      const writtenContent = JSON.parse(mocks.writeFile.mock.calls[0][1]);
      expect(writtenContent).toHaveLength(6); // Shift+Enter, Ctrl+Enter, Cmd+Z, Alt+Z, Shift+Cmd+Z, Shift+Alt+Z （この 6 件が追加される）
    });

    // 【補足】必要な 6 件がすでに同じ内容で存在すれば、ファイルを書き換えないこと（冪等性）。
    it('should not modify if bindings already exist', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      const existingBindings = [
        {
          key: 'shift+enter',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
        },
        {
          key: 'ctrl+enter',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: VSCODE_CTRL_ENTER_SEQUENCE },
        },
        {
          key: 'cmd+z',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: '\u001b[122;9u' },
        },
        {
          key: 'alt+z',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: '\u001b[122;3u' },
        },
        {
          key: 'shift+cmd+z',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: '\u001b[122;10u' },
        },
        {
          key: 'shift+alt+z',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: '\u001b[122;4u' },
        },
      ];
      mocks.readFile.mockResolvedValue(JSON.stringify(existingBindings));

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】Ctrl+Enter は CSI u 形式（ESC [ 13 ; 5 u。13=Enter のコード、5=Ctrl 修飾）で送ること。
    // これにより CLI 側で普通の Enter と区別できる。
    it('writes Ctrl+Enter as its CSI u sequence', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue('[]');

      await terminalSetup();

      const writtenContent = JSON.parse(mocks.writeFile.mock.calls[0][1]);
      const ctrlEnter = writtenContent.find(
        (item: { key?: string }) => item.key === 'ctrl+enter',
      );
      expect(ctrlEnter.args.text).toBe('\u001b[13;5u');
    });

    // 【補足】旧バージョンが書いた「Ctrl+Enter に Shift+Enter と同じ \\+改行 を送る」設定を、
    // 同じ位置のまま新しい CSI u シーケンスへ更新すること。重複エントリを作らず、
    // 直後にあるユーザー独自の割り当て（ctrl+k）は変えず、足りない 4 件は末尾に追加する。
    it('upgrades the old backslash-newline Ctrl+Enter binding in place', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      const existingBindings = [
        {
          key: 'shift+enter',
          command: 'workbench.action.terminal.sendSequence',
          when: 'terminalFocus',
          args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
        },
        {
          key: 'ctrl+enter',
          command: 'workbench.action.terminal.sendSequence',
          when: 'terminalFocus',
          args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
        },
        { key: 'ctrl+k', command: 'user.owned.command' },
      ];
      mocks.readFile.mockResolvedValue(
        JSON.stringify(existingBindings, null, 2),
      );

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('ctrl+enter');
      const writtenContent = JSON.parse(mocks.writeFile.mock.calls[0][1]);
      // Same slot, new sequence, no duplicate entry; the user's own binding
      // right after it is untouched.
      // 同じ位置のシーケンスが新しくなり、重複する項目は増えない。
      // その直後にあるユーザー自身のキー割り当ても保持される。
      expect(writtenContent[1]).toEqual({
        key: 'ctrl+enter',
        command: 'workbench.action.terminal.sendSequence',
        when: 'terminalFocus',
        args: { text: VSCODE_CTRL_ENTER_SEQUENCE },
      });
      expect(writtenContent[2]).toEqual({
        key: 'ctrl+k',
        command: 'user.owned.command',
      });
      expect(
        writtenContent.filter(
          (item: { key?: string }) => item.key === 'ctrl+enter',
        ),
      ).toHaveLength(1);
      expect(writtenContent.map((item: { key?: string }) => item.key)).toEqual(
        [
          'shift+enter',
          'ctrl+enter',
          'ctrl+k',
          'cmd+z',
          'alt+z',
          'shift+cmd+z',
          'shift+alt+z',
        ],
      );
    });

    // 【補足】壊れた JSON の場合は書き込まず、失敗（success: false）とその理由を返すこと。
    it('should fail gracefully if json is invalid', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue('{ invalid json');

      const result = await terminalSetup();

      expect(result.success).toBe(false);
      expect(result.message).toContain('invalid JSON');
    });

    // 【補足】VS Code の設定ファイルはコメント付き JSON（JSONC）なので、コメントを読めて、
    // 書き戻した後もコメントが残っていること。
    it('should handle comments in JSON', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      const jsonWithComments = '// This is a comment\n[]';
      mocks.readFile.mockResolvedValue(jsonWithComments);

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(mocks.writeFile).toHaveBeenCalled();
      expect(mocks.writeFile.mock.calls[0][1]).toContain(
        '// This is a comment',
      );
    });

    // 【補足】主目的の shift+enter が別コマンドに割り当て済みなら、ユーザー設定を優先して
    // バックアップも書き込みもせずに中止すること。
    it('should stop without writing when Shift+Enter conflicts', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue(
        JSON.stringify([
          {
            key: 'shift+enter',
            command: 'workbench.action.terminal.new',
          },
        ]),
      );

      const result = await terminalSetup();

      expect(result.success).toBe(false);
      expect(result.message).toContain('bound differently');
      expect(mocks.copyFile).not.toHaveBeenCalled();
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】付加的な ctrl+enter が衝突している場合は、そのエントリだけ追加を見送り、
    // 残り（shift+enter など）は書き込むこと。見送ったキーはメッセージで知らせる。
    it('should skip an additional binding conflict and write the rest', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue(
        JSON.stringify([
          {
            key: 'ctrl+enter',
            command: 'workbench.action.terminal.new',
          },
        ]),
      );

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('ctrl+enter');
      const writtenContent = JSON.parse(mocks.writeFile.mock.calls[0][1]);
      expect(
        writtenContent.filter(
          (item: { key?: string }) => item.key === 'ctrl+enter',
        ),
      ).toHaveLength(1);
      expect(
        writtenContent.some(
          (item: { key?: string }) => item.key === 'shift+enter',
        ),
      ).toBe(true);
    });

    // 【補足】既存ファイルのバックアップ（copyFile）に失敗したら、元に戻せなくなるので書き込まないこと。
    it('should not write when backing up an existing file fails', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue('[]');
      mocks.copyFile.mockRejectedValue(new Error('permission denied'));

      const result = await terminalSetup();

      expect(result.success).toBe(false);
      expect(result.message).toContain('No changes were made');
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】書き込み自体が失敗した場合は、ユーザーが手動で復元できるよう .bak のパスを案内すること。
    it('should report the backup path when writing an existing file fails', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue('[]');
      mocks.writeFile.mockRejectedValue(new Error('disk full'));

      const result = await terminalSetup();

      expect(result.success).toBe(false);
      expect(result.message).toContain('Backup: ');
      expect(result.message).toContain('.bak');
    });
  });

  // 【補足】端末ごとの処理の振り分け（route）の検証。設定不要・設定不可のケースでファイルに触れないこと。
  describe('terminal routes', () => {
    // 【補足】Ghostty のように修飾付き Enter をそのまま扱える端末は、何も書き込まずに成功を返す。
    it('should not write configuration for native terminals', async () => {
      process.env['TERM_PROGRAM'] = 'ghostty';

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('without additional configuration');
      expect(mocks.readFile).not.toHaveBeenCalled();
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】tmux 内では外側の端末を確実に特定できないため設定せず、外で実行するよう案内する。
    it('should not write configuration from tmux', async () => {
      process.env['TMUX'] = '/tmp/tmux-501/default,1,0';

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('outside tmux, screen, or SSH');
      expect(mocks.readFile).not.toHaveBeenCalled();
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】設定ファイルが壊れていて状態が判定できないときは 'unknown' とし、
    // 起動時の「セットアップしますか？」案内は出さないこと（誤った案内でファイルを書き換えさせないため）。
    it('should report unknown instead of prompting for malformed JSONC', async () => {
      process.env['TERM_PROGRAM'] = 'vscode';
      mocks.readFile.mockResolvedValue('[invalid');

      const assessment = await assessTerminalSetup();

      expect(assessment.configurationStatus).toBe('unknown');
      expect(await shouldPromptForTerminalSetup()).toBe(false);
    });
  });

  // 【補足】Alacritty（TOML 形式の設定ファイル）への Shift+Return 割り当ての検証。
  // 送る文字列 \u001B\r は「ESC + Enter」で、CLI 側では Alt+Enter 相当＝改行として扱われる【推測】。
  describe('configureAlacritty', () => {
    // 【補足】XDG_CONFIG_HOME が設定されていればその配下の alacritty/alacritty.toml に書き込み、
    // 再起動が必要な旨を返し、「インストール済み」フラグを永続状態に保存すること。
    it('should use XDG_CONFIG_HOME and install the binding', async () => {
      process.env['TERM_PROGRAM'] = 'alacritty';
      process.env['XDG_CONFIG_HOME'] = '/custom/config';

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.restartNotice).toContain('restart Alacritty');
      expect(mocks.writeFile.mock.calls[0][0]).toBe(
        '/custom/config/alacritty/alacritty.toml',
      );
      expect(mocks.writeFile.mock.calls[0][1]).toContain(
        'chars = "\\u001B\\r"',
      );
      expect(mocks.persistentSet).toHaveBeenCalledWith(
        'shiftEnterKeyBindingInstalled',
        true,
      );
    });

    it('should be idempotent for an existing exact binding', async () => {
      process.env['TERM_PROGRAM'] = 'alacritty';
      mocks.readFile.mockResolvedValue(
        '[[keyboard.bindings]]\nkey = "Return"\nmods = "Shift"\nchars = "\\u001B\\r"\n',
      );

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('already configured');
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】mods = "Control | Shift" のような空白入りの複数修飾キー表記も既存設定として認識すること。
    it('should recognize spaced multi-modifier bindings', async () => {
      process.env['TERM_PROGRAM'] = 'alacritty';
      mocks.readFile.mockResolvedValue(
        '[[keyboard.bindings]]\nkey = "Return"\nmods = "Control | Shift"\nchars = "\\u001B\\r"\n',
      );

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('already configured');
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    // 【補足】Shift+Return に別の文字列が割り当て済みなら上書きせず失敗を返すこと。
    it('should not overwrite a conflicting Shift+Return binding', async () => {
      process.env['TERM_PROGRAM'] = 'alacritty';
      mocks.readFile.mockResolvedValue(
        '[[keyboard.bindings]]\nkey = "Return"\nmods = "Shift"\nchars = "other"\n',
      );

      const result = await terminalSetup();

      expect(result.success).toBe(false);
      expect(result.message).toContain('different Shift+Return binding');
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });
  });

  // 【補足】Zed エディタ（JSONC 形式の keymap）への shift-enter 割り当ての検証。
  // Alacritty と同様に「コメント保持・冪等・衝突時は上書きしない」の 3 点を確認する。
  describe('configureZed', () => {
    it('should preserve JSONC comments while installing the binding', async () => {
      process.env['TERM_PROGRAM'] = 'zed';
      mocks.readFile.mockResolvedValue('// keep this comment\n[]\n');

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(mocks.writeFile.mock.calls[0][1]).toContain('// keep this comment');
      expect(mocks.writeFile.mock.calls[0][1]).toContain('shift-enter');
    });

    it('should be idempotent for an existing exact binding', async () => {
      process.env['TERM_PROGRAM'] = 'zed';
      mocks.readFile.mockResolvedValue(
        JSON.stringify([
          {
            context: 'Terminal',
            bindings: {
              'shift-enter': ['terminal::SendText', '\u001b\r'],
            },
          },
        ]),
      );

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('already configured');
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });

    it('should not overwrite a conflicting shift-enter binding', async () => {
      process.env['TERM_PROGRAM'] = 'zed';
      mocks.readFile.mockResolvedValue(
        JSON.stringify([
          {
            context: 'Terminal',
            bindings: { 'shift-enter': 'workspace::NewTerminal' },
          },
        ]),
      );

      const result = await terminalSetup();

      expect(result.success).toBe(false);
      expect(result.message).toContain('different shift-enter binding');
      expect(mocks.writeFile).not.toHaveBeenCalled();
    });
  });

  // 【補足】macOS 標準の Terminal.app の設定検証。Terminal.app は設定ファイルを直接編集せず、
  // defaults コマンド（設定のバックアップ export）と PlistBuddy（plist の値の読み書き）を使う。
  // 設定内容は「Option キーを Meta キーとして使う」と「ビープ音（audible bell）を無効化」。
  describe('configureAppleTerminal', () => {
    // 【補足】外部コマンド（execFile）の偽の応答をまとめて設定するヘルパー。
    // - sw_vers: macOS のバージョン（productVersion、既定 26.0）
    // - defaults read: 既定プロファイル名 'Basic'、defaults export: バックアップ（failExport で失敗させる）
    // - PlistBuddy Print: 現在値の読み取り。failPrint は権限エラー、missingPrint は「項目が無い」エラーを再現
    //   （項目が無い＝未設定なので、Add で新規追加する経路になる）
    // コールバック形式（Node.js 伝統の (error, result) => void）で結果を返す点に注意。
    function mockAppleCommands(options?: {
      failExport?: boolean;
      failPrint?: boolean;
      missingPrint?: boolean;
      productVersion?: string;
      optionAsMeta?: boolean;
      audibleBell?: boolean;
    }) {
      mocks.execFile.mockImplementation(
        (
          command: string,
          args: string[],
          _options: unknown,
          callback: (
            error: Error | null,
            result?: { stdout: string; stderr: string },
          ) => void,
        ) => {
          if (command === 'sw_vers') {
            callback(null, {
              stdout: `${options?.productVersion ?? '26.0'}\n`,
              stderr: '',
            });
          } else if (command === 'defaults' && args[0] === 'read') {
            callback(null, { stdout: 'Basic\n', stderr: '' });
          } else if (command === 'defaults' && args[0] === 'export') {
            callback(options?.failExport ? new Error('export failed') : null, {
              stdout: '',
              stderr: '',
            });
          } else if (
            command === '/usr/libexec/PlistBuddy' &&
            args[1]?.startsWith('Print ')
          ) {
            const isBell = args[1]?.includes(':Bell');
            callback(
              options?.failPrint
                ? Object.assign(new Error('permission denied'), {
                    stderr: 'permission denied',
                  })
                : options?.missingPrint
                  ? Object.assign(new Error('entry does not exist'), {
                      stderr: 'Print: Entry, useOptionAsMetaKey, Does Not Exist',
                    })
                : null,
              {
                stdout: `${
                  isBell
                    ? (options?.audibleBell ?? false)
                    : (options?.optionAsMeta ?? false)
                }\n`,
                stderr: '',
              },
            );
          } else {
            callback(null, { stdout: '', stderr: '' });
          }
        },
      );
    }

    // 【補足】未設定の状態から、バックアップ（defaults export）→ Option as Meta を true → Bell を false の順で設定し、
    // 結果メッセージと「再起動が必要」通知、永続フラグの保存が期待どおりであること。
    it('should configure the same Terminal.app settings and result message', async () => {
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      mockAppleCommands({ missingPrint: true });

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.restartNotice).toContain('restart Terminal.app');
      expect(result.message).toBe(
        'Configured Terminal.app settings:\n' +
          '- Enabled "Use Option as Meta key"\n' +
          '- Disabled the audible bell\n' +
          'Shift+Return will now enter a newline.\n' +
          'Option+Enter will now enter a newline.',
      );
      expect(mocks.execFile).toHaveBeenCalledWith(
        'defaults',
        expect.arrayContaining(['export', 'com.apple.Terminal']),
        expect.anything(),
        expect.any(Function),
      );
      expect(mocks.persistentSet).toHaveBeenCalledWith(
        'optionAsMetaKeyInstalled',
        true,
      );
      expect(mocks.execFile).toHaveBeenCalledWith(
        '/usr/libexec/PlistBuddy',
        expect.arrayContaining([
          expect.stringContaining('useOptionAsMetaKey bool true'),
        ]),
        expect.anything(),
        expect.any(Function),
      );
      expect(mocks.execFile).toHaveBeenCalledWith(
        '/usr/libexec/PlistBuddy',
        expect.arrayContaining([expect.stringContaining(':Bell bool false')]),
        expect.anything(),
        expect.any(Function),
      );
    });

    // 【補足】すでに設定済みでも再適用し、バックアップを取り、再起動の案内も出すこと。
    it('should reapply configured settings and still require a restart', async () => {
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      mockAppleCommands({ optionAsMeta: true, audibleBell: false });

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).toContain('Configured Terminal.app settings:');
      expect(result.restartNotice).toBe(
        'You must restart Terminal.app for the changes to take effect.',
      );
      expect(
        mocks.execFile.mock.calls.some(
          ([command, args]) =>
            command === 'defaults' && (args as string[])[0] === 'export',
        ),
      ).toBe(true);
    });

    // 【補足】Shift+Return をネイティブに検出できない環境では「Shift+Return で改行できる」と約束せず、
    // 使えない理由と代わりの Option+Enter を案内すること。
    it('should not advertise Shift+Return when native detection is unavailable', async () => {
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      mocks.nativeModifierAvailable.mockReturnValue(false);
      mockAppleCommands({ missingPrint: true });

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(result.message).not.toContain(
        'Shift+Return will now enter a newline.',
      );
      expect(result.message).toContain(
        'native Shift+Return detection is unavailable',
      );
      expect(result.message).toContain(
        'Option+Enter will now enter a newline.',
      );
    });

    // 【補足】スクリーンリーダーモードではビープ音が通知に使われるため、Bell の設定（Add/Set）には触れないこと。
    it('should leave the audible bell unchanged in screen-reader mode', async () => {
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      mockAppleCommands({ missingPrint: true });

      const result = await terminalSetup({ screenReader: true });

      expect(result.success).toBe(true);
      expect(result.message).toContain(
        '- Left the audible bell setting unchanged (screen-reader mode uses it)',
      );
      expect(
        mocks.execFile.mock.calls.some(
          ([command, args]) =>
            command === '/usr/libexec/PlistBuddy' &&
            (args as string[])[1]?.includes(':Bell') &&
            ((args as string[])[1]?.startsWith('Add ') ||
              (args as string[])[1]?.startsWith('Set ')),
        ),
      ).toBe(false);
    });

    // 【補足】macOS 27 以降は Shift+Return が標準で改行になるため、スクリーンリーダーモードでは
    // 変更点がゼロになり、バックアップも取らずに「変更不要」を返すこと。
    it('should make no Terminal.app changes on macOS 27 in screen-reader mode', async () => {
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      mockAppleCommands({ productVersion: '27.0' });

      const result = await terminalSetup({ screenReader: true });

      expect(result).toEqual({
        success: true,
        message:
          'No Terminal.app changes needed.\nShift+Return already enters a newline on this macOS version, and screen-reader mode leaves the audible bell setting unchanged.',
      });
      expect(
        mocks.execFile.mock.calls.some(
          ([command, args]) =>
            command === 'defaults' && (args as string[])[0] === 'export',
        ),
      ).toBe(false);
    });

    // 【補足】バックアップ（defaults export）が失敗したら、値の追加（PlistBuddy Add）を一切行わないこと。
    it('should stop before writing when the backup fails', async () => {
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      mockAppleCommands({ failExport: true });

      const result = await terminalSetup();

      expect(result.success).toBe(false);
      expect(result.message).toContain('No changes were made');
      expect(
        mocks.execFile.mock.calls.some(
          ([command, args]) =>
            command === '/usr/libexec/PlistBuddy' &&
            (args as string[])[1]?.startsWith('Add '),
        ),
      ).toBe(false);
    });

    // 【補足】現在値の読み取り（Print）が失敗しても、それは確認用にすぎないので設定処理は続行すること。
    it('should configure even when the read-only preference inspection fails', async () => {
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      mockAppleCommands({ failPrint: true });

      const result = await terminalSetup();

      expect(result.success).toBe(true);
      expect(
        mocks.execFile.mock.calls.some(
          ([command, args]) =>
            command === 'defaults' && (args as string[])[0] === 'export',
        ),
      ).toBe(true);
    });
  });

  // 【補足】shouldPromptForTerminalSetup(): 起動時に「端末セットアップを実行しますか？」と案内すべきかの判定。
  describe('shouldPromptForTerminalSetup', () => {
    // 【補足】端末がすでに修飾付き Enter を区別できるなら、セットアップ不要なので案内しない。
    it('should return false when modified Enter is already supported', async () => {
      vi.mocked(
        terminalCapabilityManager.canDistinguishModifiedEnter,
      ).mockReturnValue(true);

      const result = await shouldPromptForTerminalSetup();
      expect(result).toBe(false);
    });

    // 【補足】両方の割り当てが既にあれば案内しない。ctrl+enter が旧形式のシーケンスでも
    // 「設定済み」とみなす（旧形式の更新は /terminal-setup 実行時に行われる）点もここで固定されている。
    it('should return false when both Shift+Enter and Ctrl+Enter bindings already exist', async () => {
      vi.mocked(
        terminalCapabilityManager.canDistinguishModifiedEnter,
      ).mockReturnValue(false);
      process.env['TERM_PROGRAM'] = 'vscode';

      const existingBindings = [
        {
          key: 'shift+enter',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
        },
        {
          key: 'ctrl+enter',
          command: 'workbench.action.terminal.sendSequence',
          args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
        },
      ];
      mocks.readFile.mockResolvedValue(JSON.stringify(existingBindings));

      const result = await shouldPromptForTerminalSetup();
      expect(result).toBe(false);
    });

    // 【補足】VS Code で keybindings.json が無ければ未設定なので案内する。
    it('should return true when keybindings file does not exist', async () => {
      vi.mocked(
        terminalCapabilityManager.canDistinguishModifiedEnter,
      ).mockReturnValue(false);
      process.env['TERM_PROGRAM'] = 'vscode';

      mocks.readFile.mockRejectedValue(
        Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      );

      const result = await shouldPromptForTerminalSetup();
      expect(result).toBe(true);
    });
  });
});
