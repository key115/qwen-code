/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-task-runtime.ts（サブエージェントのタスク記録を
// `task-<ID>.json` としてディスクに保存・読み込みする処理）の「ファイルアクセス失敗時の振る舞い」のテスト。
// タスク記録はセッション再開時にサブエージェントの状態を復元するための補助情報なので、
// 権限エラー（EACCES/EPERM）や読み取り専用ファイルシステム（EROFS）で保存できなくても
// エージェントの実行自体は止めず、メモリ上の値で動き続ける設計になっている。
// 一方、想定外の I/O エラー（EIO）は隠さずに例外として伝える。
// node:fs/promises を丸ごとモックし、各テストで特定の呼び出しだけ失敗させる。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import {
  deleteAgentTaskRecord,
  loadAgentTaskRecords,
  readAgentTaskRecord,
  reconcileAgentTaskRecords,
  registerAgentTask,
  updateAgentTaskRecord,
  type AgentTaskRecord,
} from './agent-task-runtime.js';

// 【補足】警告ログの呼び出しを検査するためのモック（vi.hoisted で vi.mock より先に初期化）。
const warnMock = vi.hoisted(() => vi.fn());

vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    warn: warnMock,
    log: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

// 【補足】既定ではすべて成功（readFile は空 JSON、readdir は空配列）するモック。
vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
  readFile: vi.fn(async () => '{}'),
  readdir: vi.fn(async () => []),
  rm: vi.fn(async () => undefined),
}));

const PROJECT_ROOT = '/workspace/project';
const SESSION_ID = 'session-1';
const TASK_ID = 'task-1';

// 【補足】Node.js のファイル操作エラーと同じく code プロパティ（'EACCES' など）を持つ Error を作る。
function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: file access failed`), { code });
}

// 【補足】ディスク上に既に保存されている「実行中」のタスク記録の例。
function existingRecord(): AgentTaskRecord {
  return {
    taskId: TASK_ID,
    sessionId: SESSION_ID,
    agentId: 'agent-1',
    agentType: 'Explore',
    description: 'Inspect the repository',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('agent task persistence access failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】タスク登録時の書き込みが権限エラーでも、メモリ上の記録（status: 'running'）を返し、
  // 「永続化できない」旨の警告をファイル名とエラーコード付きで出すこと。
  it('keeps the in-memory record when the initial write is denied', async () => {
    vi.mocked(fs.writeFile).mockRejectedValueOnce(errnoError('EACCES'));

    const record = await registerAgentTask({
      projectRoot: PROJECT_ROOT,
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      agentId: 'agent-1',
      agentType: 'Explore',
      resolvedModel: 'auto',
      description: 'Inspect the repository',
    });

    expect(record).toMatchObject({
      taskId: TASK_ID,
      status: 'running',
      resolvedModel: 'auto',
    });
    expect(warnMock).toHaveBeenCalledWith(
      '[agent.task] persistence unavailable',
      'operation=write',
      expect.stringContaining(`task-${TASK_ID}.json`),
      expect.objectContaining({ code: 'EACCES' }),
    );
  });

  // 【補足】OS に読み取りを拒否された（EPERM）記録は「存在しない」扱いで null を返すこと。
  it('treats a record denied by the operating system as unavailable', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(errnoError('EPERM'));

    await expect(
      readAgentTaskRecord(PROJECT_ROOT, SESSION_ID, TASK_ID),
    ).resolves.toBeNull();
  });

  // 【補足】権限以外の読み取りエラー（EIO: ディスク障害など）は握りつぶさず例外として伝えること。
  it('does not hide unrelated read failures', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(errnoError('EIO'));

    await expect(
      readAgentTaskRecord(PROJECT_ROOT, SESSION_ID, TASK_ID),
    ).rejects.toThrow('EIO');
  });

  // 【補足】更新（running → completed）の書き込みが EROFS で失敗しても、更新後の内容を返すこと。
  it('returns the in-memory update when an updated record cannot be persisted', async () => {
    vi.mocked(fs.readFile).mockResolvedValueOnce(
      JSON.stringify(existingRecord()),
    );
    vi.mocked(fs.writeFile).mockRejectedValueOnce(errnoError('EROFS'));

    await expect(
      updateAgentTaskRecord(PROJECT_ROOT, SESSION_ID, TASK_ID, {
        status: 'completed',
      }),
    ).resolves.toMatchObject({ status: 'completed' });
  });

  // 【補足】reconcile（整合処理）: 再開時に、もう動いていない実行（executionId が現在のプロセスに無い）なのに
  // 'running' のまま残った記録を 'interrupted'（中断）に直す。その書き戻しが失敗しても、
  // 結果はメモリ上で 'interrupted' として返すこと。
  it('reconciles an inactive task in memory when the directory becomes read-only', async () => {
    vi.mocked(fs.readdir).mockResolvedValueOnce([
      `task-${TASK_ID}.json`,
    ] as never);
    vi.mocked(fs.readFile).mockResolvedValue(
      JSON.stringify({
        ...existingRecord(),
        executionId: 'inactive-execution',
      }),
    );
    vi.mocked(fs.writeFile).mockRejectedValueOnce(errnoError('EROFS'));

    await expect(
      reconcileAgentTaskRecords(PROJECT_ROOT, SESSION_ID),
    ).resolves.toEqual([
      expect.objectContaining({
        taskId: TASK_ID,
        status: 'interrupted',
      }),
    ]);
  });

  // 【補足】記録ディレクトリ自体を読めない場合は、復元できる記録なし（空配列）として扱うこと。
  it('returns no recoverable records when directory access is denied', async () => {
    vi.mocked(fs.readdir).mockRejectedValueOnce(errnoError('EACCES'));

    await expect(
      loadAgentTaskRecords(PROJECT_ROOT, SESSION_ID),
    ).resolves.toEqual([]);
  });

  // 【補足】記録の削除（後片付け）が拒否されても例外にせず正常終了すること。
  it('tolerates a denied cleanup', async () => {
    vi.mocked(fs.rm).mockRejectedValueOnce(errnoError('EPERM'));

    await expect(
      deleteAgentTaskRecord(PROJECT_ROOT, SESSION_ID, TASK_ID),
    ).resolves.toBeUndefined();
  });
});
