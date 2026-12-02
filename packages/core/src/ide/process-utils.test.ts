/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  afterEach,
  beforeEach,
  type Mock,
} from 'vitest';
import { getIdeProcessInfo } from './process-utils.js';
import os from 'node:os';

// 【補足】このファイルの役割: process-utils.ts の getIdeProcessInfo()（CLI の祖先プロセスを辿って
// IDE 本体のプロセス PID とコマンドを特定する関数）の単体テスト。
// 結果は detect-ide.ts の detectIde() に渡され、コマンド名から VS Code かフォークかを判定するのに使われる
// （呼び出し元は packages/core/src/ide/ide-client.ts）。
// 実際に ps / PowerShell を実行しないよう、子プロセス実行を偽の関数 mockedExec に差し替え、
// 返す stdout を手で組み立てたプロセスツリーで検証する。
//
// 【補足】モックの仕組み:
// - vi.hoisted() で作った値は vi.mock() のファクトリ（ファイル先頭へ巻き上げられる）から参照できる。
// - process-utils.ts は promisify(exec) / promisify(execFile) で非同期版を作るので、node:util の promisify 自体を
//   「常に mockedExec を返す」モックにすれば、exec（Unix の ps）も execFile（Windows の powershell）も mockedExec になる。
// - node:os の platform() もモックにし、各テストで 'linux' / 'win32' を切り替える。
const mockedExec = vi.hoisted(() => vi.fn());
vi.mock('node:util', () => ({
  promisify: vi.fn().mockReturnValue(mockedExec),
}));
vi.mock('node:os', () => ({
  default: {
    platform: vi.fn(),
  },
}));

describe('getIdeProcessInfo', () => {
  // 【補足】process.pid は読み取り専用なので Object.defineProperty で 1000 に固定し、ツリーの起点を決める。
  beforeEach(() => {
    Object.defineProperty(process, 'pid', { value: 1000, configurable: true });
    mockedExec.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('on Unix', () => {
    it('should traverse up to find the shell and return grandparent process info', async () => {
      (os.platform as Mock).mockReturnValue('linux');
      // process (1000) -> shell (800) -> IDE (700)
      // プロセス (1000) → シェル (800) → IDE (700) という親子関係を想定する。
      // 【補足】mockResolvedValueOnce は呼び出し順に 1 回ずつ値を返す。各 stdout は `ps -o ppid=,command=` の出力
      // （先頭が親 PID、続いてコマンド）を模している。実装は「シェル名に一致したら、その親（ここでは
      // 1 段上の祖父母）を IDE とみなす」ため、3 回目の呼び出しで PID 700 のコマンドを取得する。
      mockedExec
        .mockResolvedValueOnce({ stdout: '800 /bin/bash' }) // pid 1000 -> ppid 800 (shell) （pid 1000 の親は 800＝シェル）
        .mockResolvedValueOnce({ stdout: '700 /usr/lib/vscode/code' }) // pid 800 -> ppid 700 (IDE) （pid 800 の親は 700＝IDE）
        .mockResolvedValueOnce({ stdout: '700 /usr/lib/vscode/code' }); // get command for pid 700 （pid 700 のコマンドを取得）

      const result = await getIdeProcessInfo();

      expect(result).toEqual({ pid: 700, command: '/usr/lib/vscode/code' });
    });

    it('should return shell process info if grandparent lookup fails', async () => {
      (os.platform as Mock).mockReturnValue('linux');
      // 【補足】シェルの親の問い合わせが失敗した場合のフォールバック確認。getProcessInfo() は例外を握りつぶして
      // parentPid: 0 を返すため、IDE 候補はシェルの PID（800）のまま残り、そのコマンドが返る。
      mockedExec
        .mockResolvedValueOnce({ stdout: '800 /bin/bash' }) // pid 1000 -> ppid 800 (shell) （pid 1000 の親は 800＝シェル）
        .mockRejectedValueOnce(new Error('ps failed')) // lookup for ppid of 800 fails （800 の親の問い合わせが失敗）
        .mockResolvedValueOnce({ stdout: '800 /bin/bash' }); // get command for pid 800 （pid 800 のコマンドを取得）

      const result = await getIdeProcessInfo();
      expect(result).toEqual({ pid: 800, command: '/bin/bash' });
    });
  });

  // 【補足】Windows では PowerShell（Get-CimInstance Win32_Process）でプロセス表全体を JSON で 1 回取得し、
  // 自プロセスから祖先の配列 ancestors を作ってヒューリスティックに IDE を選ぶ。
  // 祖先が 3 件以上なら ancestors[length - 3]（ルート側から数えて 3 番目）、3 件未満なら最後の祖先を返す。
  describe('on Windows', () => {
    // 【補足】テスト名は「great-grandparent（曾祖父母）」だが、この例で返るのは ancestors[1]、
    // つまり自プロセスの親（900, powershell.exe）である（下の英語コメントのとおり）。名前はルート側から
    // 数えたときの位置関係を指していると【推測】される。
    it('should return great-grandparent process using heuristic', async () => {
      (os.platform as Mock).mockReturnValue('win32');

      const processes = [
        {
          ProcessId: 1000,
          ParentProcessId: 900,
          Name: 'node.exe',
          CommandLine: 'node.exe',
        },
        {
          ProcessId: 900,
          ParentProcessId: 800,
          Name: 'powershell.exe',
          CommandLine: 'powershell.exe',
        },
        {
          ProcessId: 800,
          ParentProcessId: 700,
          Name: 'code.exe',
          CommandLine: 'code.exe',
        },
        {
          ProcessId: 700,
          ParentProcessId: 0,
          Name: 'wininit.exe',
          CommandLine: 'wininit.exe',
        },
      ];

      // 【補足】execFile('powershell', ...) の呼び出しにだけプロセス表の JSON を返し、それ以外は空出力にする。
      mockedExec.mockImplementation((file: string, _args: string[]) => {
        if (file === 'powershell') {
          return Promise.resolve({ stdout: JSON.stringify(processes) });
        }
        return Promise.resolve({ stdout: '' });
      });

      const result = await getIdeProcessInfo();
      // Process chain: 1000 (node.exe) -> 900 (powershell.exe) -> 800 (code.exe) -> 700 (wininit.exe)
      // ancestors = [1000, 900, 800, 700], length = 4
      // Heuristic: return ancestors[length-3] = ancestors[1] = 900 (powershell.exe)
      // プロセスの連鎖: 1000 (node.exe) → 900 (powershell.exe) → 800 (code.exe) → 700 (wininit.exe)
      // ancestors = [1000, 900, 800, 700]、長さは 4
      // ヒューリスティック: ancestors[length-3] = ancestors[1] = 900 (powershell.exe) を返す
      expect(result).toEqual({ pid: 900, command: 'powershell.exe' });
    });

    // 【補足】プロセス表が空、または JSON が壊れている場合でも例外にせず、自プロセス（pid 1000）と空コマンドを返すことの確認。
    it('should handle empty process list gracefully', async () => {
      (os.platform as Mock).mockReturnValue('win32');
      mockedExec.mockResolvedValue({ stdout: '[]' });

      const result = await getIdeProcessInfo();
      // Should return current pid and empty command because process not found in map
      // Map に自プロセスが見つからないので、現在の pid と空のコマンドを返すはず。
      expect(result).toEqual({ pid: 1000, command: '' });
    });

    it('should handle malformed JSON output gracefully', async () => {
      (os.platform as Mock).mockReturnValue('win32');
      mockedExec.mockResolvedValue({ stdout: '{"invalid":json}' });

      const result = await getIdeProcessInfo();
      expect(result).toEqual({ pid: 1000, command: '' });
    });

    it('should return last ancestor if chain is too short', async () => {
      (os.platform as Mock).mockReturnValue('win32');

      const processes = [
        {
          ProcessId: 1000,
          ParentProcessId: 900,
          Name: 'node.exe',
          CommandLine: 'node.exe',
        },
        {
          ProcessId: 900,
          ParentProcessId: 0,
          Name: 'explorer.exe',
          CommandLine: 'explorer.exe',
        },
      ];

      mockedExec.mockImplementation((file: string, _args: string[]) => {
        if (file === 'powershell') {
          return Promise.resolve({ stdout: JSON.stringify(processes) });
        }
        return Promise.resolve({ stdout: '' });
      });

      const result = await getIdeProcessInfo();
      // ancestors = [1000, 900], length = 2 (< 3)
      // Heuristic: return ancestors[length-1] = ancestors[1] = 900 (explorer.exe)
      // ancestors = [1000, 900]、長さは 2（3 未満）
      // ヒューリスティック: ancestors[length-1] = ancestors[1] = 900 (explorer.exe) を返す
      expect(result).toEqual({ pid: 900, command: 'explorer.exe' });
    });
  });
});
