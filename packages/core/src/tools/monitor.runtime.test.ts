/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeFakeConfig } from '../test-utils/config.js';
import type { MonitorRegistry } from '../services/monitorRegistry.js';
import type { ShellConfiguration } from '../utils/shell-utils.js';
import { MonitorTool } from './monitor.js';

// 【補足】このファイルの役割: Monitor ツール（monitor.ts の MonitorTool。長時間動くシェルコマンドを
// バックグラウンドで起動し、出力を通知として流すツール）を、モックではなく本物の child_process.spawn で
// 動かす「ランタイム寄り」のテスト。
// 存在しない実行ファイルを shell として指定し、spawn が非同期に ENOENT を出すケースを再現する。
// 通常の単体テスト（monitor.test.ts）では spawn をモックするため、この実際の非同期エラー経路は
// ここでしか確認できない。

// 【補足】getShellConfiguration（どのシェル実行ファイルで起動するかを返す関数）だけを差し替える。
// vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作るための仕組み
// （vi.mock は import より前に巻き上げられるため、普通の const を参照できない）。
// importOriginal で本物のモジュールを読み、他の関数はそのまま使う部分モック。
const mockGetShellConfiguration = vi.hoisted(() =>
  vi.fn<() => ShellConfiguration>(),
);
vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return { ...actual, getShellConfiguration: mockGetShellConfiguration };
});

let directory: string | undefined;
let registry: MonitorRegistry | undefined;

// 【補足】テストごとに MonitorRegistry（起動中モニターの一覧と状態を持つサービス）をリセットし、
// 一時ディレクトリを削除する。残すと次のテストやプロセス終了時に影響が出るため。
afterEach(() => {
  registry?.reset();
  registry = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
  mockGetShellConfiguration.mockReset();
});

// 【補足】検証内容（Java でいうと「非同期の起動失敗がコールバックで後から届く」ケース）:
// 1. 存在しない実行ファイルを shell に指定して MonitorTool を実行する。
// 2. execute() 直後、まだ spawn エラーが届く前は status='running'・pid 未設定で 1 件登録されている。
// 3. execute() の戻り値は「Monitor started.」で、error は無い（起動確認の応答は先に返る）。
// 4. その後 Node.js が 'error' イベントで ENOENT を通知し、レジストリ経由で status='failed' に変わり、
//    通知コールバックが 1 回だけ呼ばれる（中身に <status>failed</status> と ENOENT を含む）。
// これにより「起動応答の後に起きた失敗も、プロセスをクラッシュさせずに LLM へ通知できる」ことを保証する。
it('reports a real asynchronous spawn error through the registry after the initial acknowledgement', async () => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'qwen-monitor-runtime-'));
  mockGetShellConfiguration.mockReturnValue({
    executable: path.join(directory, 'missing-executable'),
    argsPrefix: [],
    shell: 'bash',
  });
  const config = makeFakeConfig({ targetDir: directory, cwd: directory });
  registry = config.getMonitorRegistry();
  const notifications = vi.fn();
  registry.setNotificationCallback(notifications);

  const pendingResult = new MonitorTool(config)
    .build({ command: 'controlled command' })
    .execute(new AbortController().signal);
  expect(registry.getAll()).toHaveLength(1);
  expect(registry.getAll()[0].status).toBe('running');
  expect(registry.getAll()[0].pid).toBeUndefined();

  const result = await pendingResult;
  expect(result.llmContent).toContain('Monitor started.');
  expect(result.error).toBeUndefined();
  // 【補足】vi.waitFor は中の expect が通るまで一定間隔で再試行する（非同期イベントの到着待ち）。
  await vi.waitFor(() => {
    expect(registry?.getAll()[0]?.status).toBe('failed');
    expect(notifications).toHaveBeenCalledOnce();
  });
  expect(notifications.mock.calls[0][1]).toContain('<status>failed</status>');
  expect(notifications.mock.calls[0][1]).toContain('ENOENT');
  expect(registry.getRunning()).toHaveLength(0);
});
