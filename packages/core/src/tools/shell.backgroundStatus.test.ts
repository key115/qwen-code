/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration coverage for #7626: real spawns, real fs, real registry —
 * no ShellExecutionService mock. Replicates the reported scenario: a
 * quiet child keeps its output file empty for its whole run, and the
 * status sidecar is what tells the model the process is still alive.
 *
 * 日本語
 * #7626 の結合テスト（integration coverage）: 実際にプロセスを起動し、実際のファイルシステムと本物の
 * レジストリを使う — ShellExecutionService はモックしない。報告されたシナリオを再現する:
 * 何も出力しない子プロセスは実行中ずっと出力ファイルが空のままで、そのプロセスがまだ生きていることを
 * モデルに伝えるのはステータスのサイドカー（status sidecar）ファイルだけである。
 *
 * 【補足】このファイルの役割: ShellTool（./shell.ts）を is_background: true で実行したとき、出力ファイルの
 * 隣に書かれるステータスファイル（パスは ../services/backgroundShellRegistry.ts の statusFilePathFor() で決まる）が
 * running → completed / failed / cancelled と正しく遷移することを、実プロセスで確認する。
 * ツール結果（llmContent）には "output file: …" と "status file: …" の行が含まれ、モデルは
 * status file を Read して生死を判断する。サイドカーが無いと、モデルは 0 バイトの出力ファイルを見て
 * 「プロセスが死んだ／固まった」と誤解し、再実行などの誤った行動を取ってしまう（#7626 の不具合）。
 */

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { BackgroundShellRegistry } from '../services/backgroundShellRegistry.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { ShellTool } from './shell.js';

// 【補足】実プロセスの状態変化を待つためのポーリング間隔と、待ちの上限（CI が遅くても落ちにくいよう長め）。
const POLL_INTERVAL_MS = 100;
const SETTLE_TIMEOUT_MS = 15_000;

// 【補足】テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
let tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// 【補足】predicate が true になるまで POLL_INTERVAL_MS ごとに確認し、timeoutMs を超えたら例外を投げる。
// `await new Promise(resolve => setTimeout(...))` は Java の Thread.sleep に相当するが、スレッドを止めず
// イベントループに制御を返すので、その間に子プロセスの終了イベントなどが処理される。
async function waitFor(
  predicate: () => boolean,
  timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

// 【補足】ツール結果のテキストから "<label>: <パス>" の行を探してパス部分を取り出す（例: "status file: /tmp/…"）。
function extractPath(llmContent: string, label: string): string {
  const match = llmContent.match(new RegExp(`${label}: (.+)`));
  if (!match) throw new Error(`No "${label}" line in: ${llmContent}`);
  return match[1].trim();
}

// 【補足】ステータスファイル（JSON: status / pid / exitCode / error / endTime など）を読み込む。
function readStatus(statusPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(statusPath, 'utf8')) as Record<
    string,
    unknown
  >;
}

// 【補足】process.kill(pid, 0) はシグナルを送らずにプロセスの存在だけを確認する Unix の慣用句。
// 存在しなければ例外（ESRCH）になるので false を返す。
function isProcessRunning(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('background shell status sidecar (integration, real spawn)', () => {
  let shellTool: ShellTool;
  let registry: BackgroundShellRegistry;
  let cwd: string;

  // 【補足】ShellTool が参照する Config のメソッドだけを vi.fn() で用意する。
  // 重要なのは getBackgroundShellRegistry が本物の BackgroundShellRegistry を返す点と、
  // storage.getProjectTempDir が一時ディレクトリ（出力ファイル・ステータスファイルの置き場所）を返す点。
  // 権限・ファイル履歴・PTY などは無効化し、普通の child_process で実行させる。
  beforeEach(() => {
    cwd = makeTempDir('qwen-bg-status-cwd-');
    const projectTempDir = makeTempDir('qwen-bg-status-tmp-');
    registry = new BackgroundShellRegistry();

    const mockConfig = {
      getCoreTools: vi.fn().mockReturnValue([]),
      getPermissionsAllow: vi.fn().mockReturnValue([]),
      getPermissionsAsk: vi.fn().mockReturnValue([]),
      getPermissionsDeny: vi.fn().mockReturnValue([]),
      getDebugMode: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue(cwd),
      getSessionId: vi.fn().mockReturnValue('bg-status-session'),
      getWorkspaceContext: vi
        .fn()
        .mockReturnValue(createMockWorkspaceContext(cwd)),
      storage: {
        getUserSkillsDirs: vi.fn().mockReturnValue([]),
        getProjectTempDir: vi.fn().mockReturnValue(projectTempDir),
        getProjectDir: vi.fn().mockReturnValue(projectTempDir),
      },
      getTruncateToolOutputThreshold: vi.fn().mockReturnValue(0),
      getTruncateToolOutputLines: vi.fn().mockReturnValue(0),
      isTruncateToolOutputThresholdExplicit: vi.fn().mockReturnValue(false),
      getPermissionManager: vi.fn().mockReturnValue(undefined),
      getLlmClient: vi.fn(),
      getFileSystemService: vi.fn().mockReturnValue(undefined),
      getFileHistoryService: vi.fn().mockReturnValue(undefined),
      getFileReadCache: vi.fn().mockReturnValue(undefined),
      getFileReadCacheDisabled: vi.fn().mockReturnValue(true),
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      isInteractive: vi.fn().mockReturnValue(false),
      getGitCoAuthor: vi.fn().mockReturnValue({ commit: false, pr: false }),
      setApprovalMode: vi.fn(),
      getShouldUseNodePtyShell: vi.fn().mockReturnValue(false),
      getShellDefaultTimeoutMs: vi.fn().mockReturnValue(undefined),
      getShellHeartbeatIntervalMs: vi.fn().mockReturnValue(undefined),
      getBackgroundShellRegistry: vi.fn().mockReturnValue(registry),
    } as unknown as Config;

    shellTool = new ShellTool(mockConfig);
  });

  // 【補足】後始末: 残ったバックグラウンドシェルをすべて中断し、子プロセスが本当に消えるまで待ってから
  // 一時ディレクトリを削除する。プロセスが生きたまま削除すると（特に Windows で）ファイルロックにより
  // 失敗するため、maxRetries/retryDelay でも再試行している。
  afterEach(async () => {
    registry.abortAll();
    await waitFor(() =>
      registry.getAll().every((task) => !isProcessRunning(task.pid)),
    );
    for (const dir of tmpDirs) {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
    tmpDirs = [];
  });

  it('reports running (with pid) while a quiet child keeps the output file empty, then completed', async () => {
    // A child that produces no output for its whole life — the #7626
    // scenario in miniature. Before the sidecar, the model's only
    // signal was the 0-byte output file.
    // 生存期間中ずっと何も出力しない子プロセス — #7626 のシナリオの縮小版。サイドカーが導入される前は、
    // モデルが得られる手がかりは 0 バイトの出力ファイルだけだった。
    // 【補足】手順: 1) 1.5 秒眠るだけの node をバックグラウンド起動 2) 直後は status=running かつ pid あり、
    // 出力は 0 バイト 3) 終了を待つと status=completed・exitCode=0・endTime（文字列）が書かれる。
    const invocation = shellTool.build({
      command: `node -e "setTimeout(() => {}, 1500)"`,
      is_background: true,
    });
    const result = await invocation.execute(new AbortController().signal);
    const text = String(result.llmContent);
    const statusPath = extractPath(text, 'status file');
    const outputPath = extractPath(text, 'output file');

    const running = readStatus(statusPath);
    expect(running['status']).toBe('running');
    expect(typeof running['pid']).toBe('number');
    // The bug scenario: process alive, no output captured yet (the write
    // stream is opened lazily, so "absent" and "empty" are equivalent here).
    // 不具合のシナリオ: プロセスは生きているが、出力はまだ何も取得されていない（書き込みストリームは
    // 遅延して開かれるので、ここでは「ファイルが無い」と「空」は同じ意味になる）。
    // 【補足】そのため statSync が例外（ファイル無し）を投げたら 0 バイトとして扱っている。
    const capturedOutputBytes = (() => {
      try {
        return statSync(outputPath).size;
      } catch {
        return 0;
      }
    })();
    expect(capturedOutputBytes).toBe(0);

    await waitFor(() => readStatus(statusPath)['status'] !== 'running');
    const settled = readStatus(statusPath);
    expect(settled['status']).toBe('completed');
    expect(settled['exitCode']).toBe(0);
    expect(typeof settled['endTime']).toBe('string');
  });

  // 【補足】終了コード 3 で終わるプロセスは status=failed になり、error に終了コードが含まれること。
  it('reports failed with the exit reason for a non-zero exit', async () => {
    const invocation = shellTool.build({
      command: `node -e "process.exit(3)"`,
      is_background: true,
    });
    const result = await invocation.execute(new AbortController().signal);
    const statusPath = extractPath(String(result.llmContent), 'status file');

    await waitFor(() => readStatus(statusPath)['status'] !== 'running');
    const settled = readStatus(statusPath);
    expect(settled['status']).toBe('failed');
    expect(String(settled['error'])).toContain('3');
  });

  // 【補足】60 秒眠るプロセスをレジストリの abortAll()（/tasks からの停止やセッション終了に相当）で中断すると、
  // failed ではなく cancelled として記録され、endTime も書かれること。
  it('reports cancelled when the registry aborts the shell', async () => {
    const invocation = shellTool.build({
      command: `node -e "setTimeout(() => {}, 60000)"`,
      is_background: true,
    });
    const result = await invocation.execute(new AbortController().signal);
    const statusPath = extractPath(String(result.llmContent), 'status file');
    expect(readStatus(statusPath)['status']).toBe('running');

    registry.abortAll();
    await waitFor(() => readStatus(statusPath)['status'] === 'cancelled');
    expect(typeof readStatus(statusPath)['endTime']).toBe('string');
  });
});
