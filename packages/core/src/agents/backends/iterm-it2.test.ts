/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/backends/iterm-it2.ts の単体テスト。
// iterm-it2.ts は macOS の端末 iTerm2 を `it2` コマンド（iTerm2 Python API の CLI）経由で操作し、
// ペイン分割・コマンド実行・テキスト送信などを行うラッパー。エージェント（チームメイト）を
// 別ペインで動かす ITermBackend（src/agents/backends/ITermBackend.ts）から呼ばれる。
// 実際にコマンドを起動しないよう、shell-utils の execCommand / isCommandAvailable をモックしている。
import { describe, it, expect, beforeEach, vi } from 'vitest';

// ─── Hoisted mocks for shell-utils ──────────────────────────────
//
// 日本語
// ─── shell-utils 用に巻き上げて登録するモック ───
// 【補足】vi.mock は Vitest によってファイル先頭へ巻き上げ（hoist）られ、通常の const より先に実行される。
// そのためモック関数も vi.hoisted で同じく先に作っておく必要がある（AGENTS.md の Test gotchas 参照）。
const hoistedExecCommand = vi.hoisted(() => vi.fn());
const hoistedIsCommandAvailable = vi.hoisted(() => vi.fn());

vi.mock('../../utils/shell-utils.js', () => ({
  execCommand: hoistedExecCommand,
  isCommandAvailable: hoistedIsCommandAvailable,
}));

// 【補足】デバッグログ出力を何もしないモックに置き換え、テスト出力を汚さないようにしている。
vi.mock('../../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  }),
}));

import {
  isIt2Available,
  ensureIt2Installed,
  verifyITerm,
  itermSplitPane,
  itermRunCommand,
  itermFocusSession,
  itermSendText,
  itermCloseSession,
} from './iterm-it2.js';
// 【補足】モック登録（vi.mock）の後に本体を import しているが、vi.mock は巻き上げられるので順序に依存はしない。
// 読みやすさのための配置。

// 【補足】以下はテスト用の小さなヘルパー。
// - execReturns: execCommand が返す終了コード・標準出力・標準エラーを固定する。
// - availableOnce: isCommandAvailable の戻り値を呼び出し順に 1 回ずつ設定する（mockReturnValueOnce）。
// - expectExec: 指定のコマンド・引数で execCommand が呼ばれたことを検証する。
const execReturns = (code: number, stdout = '', stderr = '') =>
  hoistedExecCommand.mockResolvedValue({ code, stdout, stderr });
const availableOnce = (...flags: boolean[]) =>
  flags.forEach((available) =>
    hoistedIsCommandAvailable.mockReturnValueOnce({ available }),
  );
const expectExec = (command: string, args: string[]) =>
  expect(hoistedExecCommand).toHaveBeenCalledWith(
    command,
    args,
    expect.any(Object),
  );

describe('iterm-it2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】it2 コマンドが PATH 上にあるかの判定を検証する。
  describe('isIt2Available', () => {
    it('returns true when it2 is on PATH', () => {
      hoistedIsCommandAvailable.mockReturnValue({ available: true });
      expect(isIt2Available()).toBe(true);
      expect(hoistedIsCommandAvailable).toHaveBeenCalledWith('it2');
    });

    it('returns false when it2 is not on PATH', () => {
      hoistedIsCommandAvailable.mockReturnValue({ available: false });
      expect(isIt2Available()).toBe(false);
    });
  });

  // 【補足】it2 が無い場合に uv → pipx → pip の順で使えるインストーラーを探して自動インストールする処理の検証。
  // it.each の各行は [テスト名, スキップされるインストーラー数, 期待コマンド, 期待引数]。
  describe('ensureIt2Installed', () => {
    it('does nothing if it2 is already available', async () => {
      hoistedIsCommandAvailable.mockReturnValue({ available: true });
      await ensureIt2Installed();
      expect(hoistedExecCommand).not.toHaveBeenCalled();
    });

    it.each([
      [
        'installs via uv when uv is available',
        0,
        'uv',
        ['tool', 'install', 'it2'],
      ],
      [
        'falls back to pipx when uv is unavailable',
        1,
        'pipx',
        ['install', 'it2'],
      ],
      [
        'falls back to pip when uv and pipx are unavailable',
        2,
        'pip',
        ['install', '--user', 'it2'],
      ],
    ])('%s', async (_title, skipped, command, args) => {
      // isIt2Available() → false; `skipped` earlier installers (uv, pipx)
      // unavailable; this installer available; install succeeds; recheck → true
      //
      // 日本語
      // isIt2Available() は最初 false を返します。先に試して `skipped` となるインストーラー（uv、pipx）は
      // 利用できません。今回のインストーラーは使用可能で、インストールに成功し、再確認で true になります。
      availableOnce(false, ...Array<boolean>(skipped).fill(false), true);
      execReturns(0);
      availableOnce(true);

      await ensureIt2Installed();

      expectExec(command, args);
    });

    // 【補足】どのインストーラーも使えない場合は、ユーザーに分かるエラーで失敗する。
    it('throws if no installer succeeds', async () => {
      hoistedIsCommandAvailable.mockReturnValue({ available: false });

      await expect(ensureIt2Installed()).rejects.toThrow(
        'it2 is not installed',
      );
    });
  });

  // 【補足】`it2 session list` を実行して iTerm2 に接続できるかを確認する処理の検証。
  // 標準エラーの内容から「Python API が無効」と推定できる場合は、その旨の分かりやすいエラーに変換する。
  describe('verifyITerm', () => {
    it('succeeds when session list returns code 0', async () => {
      hoistedIsCommandAvailable.mockReturnValue({ available: true });
      execReturns(0, 'session1\n');

      await expect(verifyITerm()).resolves.toBeUndefined();
    });

    it.each([
      [
        'throws Python API error when stderr mentions "api"',
        'Python API not enabled',
        'Python API not enabled',
      ],
      [
        'throws Python API error when stderr mentions "connection refused"',
        'Connection refused to iTerm2',
        'Python API not enabled',
      ],
      [
        'throws generic error for unrecognized failures',
        'some unknown error',
        'it2 session list failed',
      ],
    ])('%s', async (_title, stderr, message) => {
      hoistedIsCommandAvailable.mockReturnValue({ available: true });
      execReturns(1, '', stderr);

      await expect(verifyITerm()).rejects.toThrow(message);
    });
  });

  // 【補足】ペイン分割の検証。出力 "Created new pane: <id>" から新しいペイン ID を取り出して返す。
  // 解析できない出力や非 0 の終了コードはエラーになる。
  describe('itermSplitPane', () => {
    it('splits vertically without session ID', async () => {
      execReturns(0, 'Created new pane: w0t1p2\n');

      const paneId = await itermSplitPane();
      expect(paneId).toBe('w0t1p2');
      expectExec('it2', ['session', 'split', '-v']);
    });

    it('passes -s flag when session ID is provided', async () => {
      execReturns(0, 'Created new pane: w0t1p3\n');

      await itermSplitPane('sess-123');
      expectExec('it2', ['session', 'split', '-v', '-s', 'sess-123']);
    });

    it('throws if pane ID cannot be parsed from output', async () => {
      execReturns(0, 'Unexpected output\n');

      await expect(itermSplitPane()).rejects.toThrow('Unable to parse');
    });

    it('throws on non-zero exit code', async () => {
      execReturns(1, '', 'split failed');

      await expect(itermSplitPane()).rejects.toThrow('split failed');
    });
  });

  // 【補足】以下の 4 つは、各操作が正しい it2 サブコマンドと引数に変換されることだけを確認する単純なテスト。
  describe('itermRunCommand', () => {
    it('calls it2 session run with correct args', async () => {
      execReturns(0);
      await itermRunCommand('sess-1', 'ls -la');
      expectExec('it2', ['session', 'run', '-s', 'sess-1', 'ls -la']);
    });
  });

  describe('itermFocusSession', () => {
    it('calls it2 session focus with correct args', async () => {
      execReturns(0);
      await itermFocusSession('sess-1');
      expectExec('it2', ['session', 'focus', 'sess-1']);
    });
  });

  describe('itermSendText', () => {
    it('calls it2 session send with correct args', async () => {
      execReturns(0);
      await itermSendText('sess-1', 'hello world');
      expectExec('it2', ['session', 'send', '-s', 'sess-1', 'hello world']);
    });
  });

  describe('itermCloseSession', () => {
    it('calls it2 session close with correct args', async () => {
      execReturns(0);
      await itermCloseSession('sess-1');
      expectExec('it2', ['session', 'close', '-s', 'sess-1']);
    });
  });
});
