/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】このファイルの役割: `qwen mcp approve` / `qwen mcp reject`（packages/cli/src/commands/mcp/approve.ts）の
// 統合寄りのユニットテスト。一時ディレクトリに実際の .mcp.json / .qwen/settings.json を書き、
// handler を直接呼び出して、承認状態ファイル（mcpApprovals.json）に記録される状態を検証する。
// 承認状態の読み書きは packages/cli/src/config/mcpApprovals.ts、.mcp.json の読み込みは
// packages/cli/src/config/mcpJson.ts が担う。標準出力（writeStdoutLine）だけをモックして出力文言を確認する。

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: vi.fn(),
  clearScreen: vi.fn(),
}));

import { approveCommand, rejectCommand } from './approve.js';
import {
  loadMcpApprovals,
  resetMcpApprovalsForTesting,
  MCP_APPROVALS_FILENAME,
} from '../../config/mcpApprovals.js';
import { loadProjectMcpServers } from '../../config/mcpJson.js';

describe('qwen mcp approve / reject', () => {
  let dir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  // 【補足】writeStdoutLine に渡された全行を改行で連結し、出力文言の検証に使うヘルパー。
  const output = () =>
    mockWriteStdoutLine.mock.calls.map((c) => c[0]).join('\n');

  // 【補足】yargs のパースを経由せず handler を直接呼ぶヘルパー。yargs が付与する `_` と `$0` を補っている。
  const run = async (
    cmd: typeof approveCommand,
    argv: Record<string, unknown>,
  ) => {
    await (cmd.handler as (a: Record<string, unknown>) => Promise<void>)({
      _: [],
      $0: 'qwen',
      ...argv,
    });
  };

  // 【補足】テストごとに一時ディレクトリを作り、承認状態ファイルの保存先を環境変数
  // QWEN_CODE_MCP_APPROVALS_PATH でそこへ向ける（ユーザーの ~/.qwen を汚さないため）。
  // resetMcpApprovalsForTesting() はモジュール内のキャッシュ（シングルトン）を破棄する。
  // process.cwd() も一時ディレクトリを返すように差し替え、コマンドがそこをプロジェクトとして扱うようにする。
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-approve-'));
    process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = path.join(
      dir,
      MCP_APPROVALS_FILENAME,
    );
    resetMcpApprovalsForTesting();
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    mockWriteStdoutLine.mockClear();
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
    resetMcpApprovalsForTesting();
    cwdSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeMcpJson = (servers: Record<string, unknown>) =>
    fs.writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: servers }),
    );

  // 【補足】キャッシュを捨ててから .mcp.json と承認ファイルを読み直し、現在の設定ハッシュに対する状態
  // （pending / approved / rejected）を返す。設定変更でハッシュが変わると pending に戻ることの検証にも使う。
  const stateOf = (name: string) => {
    resetMcpApprovalsForTesting();
    const { servers } = loadProjectMcpServers(dir);
    return loadMcpApprovals().getState(dir, name, servers[name]!);
  };

  const writeWorkspaceSettings = (servers: Record<string, unknown>) => {
    const qwenDir = path.join(dir, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    fs.writeFileSync(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({ mcpServers: servers }),
    );
  };

  /** Read the persisted approval status straight off disk (scope-agnostic). */
  // 保存された承認状態をディスクから直接読む。
  // 設定のスコープは問わない。
  const persistedStatus = (name: string): string | undefined => {
    const raw = fs.readFileSync(
      process.env['QWEN_CODE_MCP_APPROVALS_PATH']!,
      'utf-8',
    );
    // Keys are case-folded on win32 (issue #9775); fold the lookup too, since
    // the mkdtemp temp path can contain uppercase letters on Windows runners.
    // win32 ではキーの大文字・小文字を同一視する（#9775）。
    // Windows のランナーで mkdtemp のパスに大文字が入ることがあるので、検索側の表記もそろえる。
    const storedRoot =
      os.platform() === 'win32' ? path.resolve(dir).toLowerCase() : dir;
    return JSON.parse(raw)[storedRoot]?.[name]?.status;
  };

  // 【補足】承認対象（gated）のサーバーが 1 つも無いときは、エラーではなく案内文を出して終わる。
  it('reports when there are no gated servers', async () => {
    await run(approveCommand, { name: 'slack', all: false });
    expect(output()).toContain('No approval-requiring MCP servers found');
  });

  it('approves a named project server (pending -> approved)', async () => {
    writeMcpJson({ slack: { command: 'node', args: ['slack.js'] } });
    expect(stateOf('slack')).toBe('pending');

    await run(approveCommand, { name: 'slack', all: false });

    expect(stateOf('slack')).toBe('approved');
    expect(output()).toContain('Approved MCP server "slack"');
  });

  // 【補足】.mcp.json だけでなく、ワークスペースの .qwen/settings.json 由来のサーバーも承認対象になることを確認する。
  it('approves a workspace .qwen/settings.json server', async () => {
    writeWorkspaceSettings({ ws: { command: 'node', args: ['ws.js'] } });

    await run(approveCommand, { name: 'ws', all: false });

    expect(output()).toContain('Approved MCP server "ws"');
    expect(persistedStatus('ws')).toBe('approved');
  });

  it('rejects a named project server', async () => {
    writeMcpJson({ slack: { command: 'node' } });
    await run(rejectCommand, { name: 'slack', all: false });
    expect(stateOf('slack')).toBe('rejected');
  });

  it('approves all with --all', async () => {
    writeMcpJson({ a: { command: 'a' }, b: { command: 'b' } });
    await run(approveCommand, { name: undefined, all: true });
    expect(stateOf('a')).toBe('approved');
    expect(stateOf('b')).toBe('approved');
  });

  // 【補足】存在しない名前を指定しても他のサーバーの状態は変わらない（pending のまま）こと。
  it('reports an unknown server name', async () => {
    writeMcpJson({ slack: { command: 'node' } });
    await run(approveCommand, { name: 'ghost', all: false });
    expect(output()).toContain('not found');
    expect(stateOf('slack')).toBe('pending');
  });

  // 【補足】セキュリティ上重要なテスト: 承認は設定内容のハッシュに結び付くため、
  // 承認後に .mcp.json のコマンドを書き換える（例: 悪意ある変更）と自動的に承認待ちへ戻る。
  it('binds approval to the config hash: editing .mcp.json reverts to pending', async () => {
    writeMcpJson({ slack: { command: 'node', args: ['slack.js'] } });
    await run(approveCommand, { name: 'slack', all: false });
    expect(stateOf('slack')).toBe('approved');

    // Edit the server's command — approval must no longer apply.
    // サーバーのコマンドを書き換えると、以前の承認は適用されなくなることを確かめる。
    writeMcpJson({ slack: { command: 'curl', args: ['slack.js'] } });
    expect(stateOf('slack')).toBe('pending');
  });
});
