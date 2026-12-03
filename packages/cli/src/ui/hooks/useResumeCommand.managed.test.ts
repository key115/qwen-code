/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { mkdtemp, mkdir, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  Storage,
  SessionService,
  type Config,
} from '@qwen-code/qwen-code-core';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { useResumeCommand } from './useResumeCommand.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: /resume（useResumeCommand フック）で、Managed 実行エンジン形式の
// セッションを「実行中の CLI セッション内から」再開しようとしたときに、何も変更せず拒否することを検証する。
// 拒否処理は ./useResumeCommand.ts の handleResume() 内で呼ばれる
// SessionService.assertLegacySessionExecution()（packages/core）が担う。
// 【補足】なぜ必要か: Managed セッションは専用の記録形式・リース（activation lease）で管理されており、
// 従来（legacy）エンジンがそれを読み込んで続きを書くと、トランスクリプトが壊れたり
// 二重書き込みになったりする。そのため「アクティブなセッションを切り替える前に」拒否する必要がある。
// テストの流れ:
//   1. 一時ディレクトリにワークスペースとランタイム用ディレクトリを作る。
//   2. openManagedSession() で本物の Managed セッションを作り、ユーザー発言を 1 件書いて閉じる。
//   3. Config・LLM クライアント・各種バックグラウンドレジストリを最小限のスタブで用意して
//      useResumeCommand をレンダーし、handleResume(targetId) を呼ぶ。
//   4. セッション ID が変わらない、UI/Core の切り替えが呼ばれない、エラー表示が出る、
//      トランスクリプトのバイト列が変わっていない、を確認する。

it('rejects in-session Managed resume before changing the active session', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'qwen-managed-switch-review-')),
  );
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await mkdir(workspace, { recursive: true });
  Storage.setRuntimeBaseDir(runtime);
  let unmount: (() => void) | undefined;
  try {
    const storage = new Storage(workspace, runtime);
    const targetId = randomUUID();
    const oldId = randomUUID();
    let currentId: string = oldId;
    const transcriptPath = path.join(
      storage.getProjectDir(),
      'chats',
      `${targetId}.jsonl`,
    );
    const options = {
      runtimeBaseDir: runtime,
      sessionId: targetId,
      transcriptPath,
      sessionKey: {
        tenantId: 'review',
        workspaceId: 'review',
        sessionId: targetId,
      },
      cwd: workspace,
      version: 'test',
      workerId: 'review',
      activationLeaseDurationMs: 60000,
    };
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    // 【補足】Managed セッション作成に必要なリソース参照（定義・ルートスナップショット）のダミーを作るヘルパー。
    // 中身は検証されないので、ID だけ毎回ランダムにして形式上正しい値を返す。
    const ref = (kind: string) => ({
      resourceId: randomUUID(),
      kind,
      schemaVersion: 1,
      byteLength: 2,
      digest: '9'.repeat(64),
    });
    const session = await openManagedSession({
      ...options,
      create: {
        definitionRef: ref('definition'),
        rootSnapshotRef: ref('root'),
        createdBy: 'review',
      },
    });
    await session.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: targetId,
      timestamp: new Date().toISOString(),
      cwd: workspace,
      version: 'test',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'Managed history' }] },
    });
    await session.close();
    // 【補足】再開を試みる前のトランスクリプトのバイト列を保存し、最後に「1 バイトも変わっていない」ことを比較する。
    const before = await readFile(transcriptPath);
    const addItem = vi.fn();
    const switchUi = vi.fn();
    const llm = {
      beginTelemetrySwap: () => true,
      commitTelemetrySwap: vi.fn(),
      abortTelemetrySwap: vi.fn(),
      initialize: vi.fn().mockResolvedValue(undefined),
    };
    // 【補足】バックグラウンドタスク類が何も実行中でない状態を表すスタブ。
    // 実行中タスクがあると再開前の確認・中断処理に分岐してしまうため、「アイドル」に固定する。
    const idleRegistry = {
      hasRunningTasks: () => false,
      hasRunningEntries: () => false,
      getRunning: () => [],
      reset: vi.fn(),
      abortAll: vi.fn(),
    };
    const config = {
      storage,
      getSessionId: () => currentId,
      getTargetDir: () => workspace,
      getProjectRoot: () => workspace,
      getCliVersion: () => 'test',
      getResumedSessionData: () => undefined,
      getSessionService: () => new SessionService(workspace),
      getLlmClient: () => llm,
      startNewSession: vi.fn((id: string) => {
        currentId = id;
      }),
      getGoalRuntimeReady: async () => ({}),
      getBackgroundTaskRegistry: () => idleRegistry,
      getBackgroundShellRegistry: () => idleRegistry,
      getMonitorRegistry: () => idleRegistry,
      getWorkflowRunRegistry: () => idleRegistry,
      loadPausedBackgroundAgents: async () => [],
      getChatRecordingService: () => undefined,
      getToolRegistry: () => ({ getTool: () => undefined }),
      getDebugLogger: () => ({ warn: vi.fn() }),
    } as unknown as Config;
    // 【補足】`as unknown as Config` は、必要なメソッドだけを持つオブジェクトを Config 型として扱わせる
    // TypeScript の二段キャスト（Java の強制ダウンキャストに近いが、実行時チェックはない）。
    const hook = renderHook(() =>
      useResumeCommand({
        config,
        settings: { merged: {} } as LoadedSettings,
        historyManager: { addItem, clearItems: vi.fn(), loadHistory: vi.fn() },
        startNewSession: switchUi,
        seedPromptCount: vi.fn(),
      }),
    );
    unmount = hook.unmount;
    await act(async () => {
      await hook.result.current.handleResume(targetId);
    });
    // 【補足】ここからが本題の検証: アクティブなセッションは元のまま、切り替え系の関数は呼ばれず、
    // 「belongs to managed」を含むエラーが履歴に追加され、トランスクリプトも変更されていないこと。
    expect(currentId).toBe(oldId);
    expect(config.startNewSession).not.toHaveBeenCalled();
    expect(switchUi).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('belongs to managed'),
      }),
      expect.any(Number),
    );
    expect(await readFile(transcriptPath)).toEqual(before);
  } finally {
    // 【補足】フックのアンマウント、静的に設定したランタイム基準ディレクトリの解除、一時ディレクトリの削除。
    // 他のテストへ状態が漏れないよう、成功・失敗に関わらず必ず実行する。
    unmount?.();
    Storage.setRuntimeBaseDir(null);
    await rm(root, { recursive: true, force: true });
  }
});
