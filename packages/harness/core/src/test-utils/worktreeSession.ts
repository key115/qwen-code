/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktree（git worktree を使ったセッション分離機能）関連テスト用の共通フィクスチャ。
// - createRuntimeConfig: Config のうち worktree 処理が触るメソッドだけを持つ偽物（フェイク）を作る。
//   値は state オブジェクトに保持され、setTargetDir などの呼び出しが state に反映されるので、
//   テストは「処理後に作業ディレクトリが切り替わったか」を state で直接確認できる。
// - createWorktreeServiceMock / createWorktreeOwnerMock: vi.mock() のファクトリ内で使うモック関数群。
// 主な利用元: packages/harness/core/src/services/worktreeSessionService.{enter,leave,restore,ownership}.test.ts、
// worktree-reentry.integration.test.ts
import { vi } from 'vitest';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { TranscriptStore } from '../services/transcript/store.js';
import type { FileHistoryManager } from '../file-history/file-history.js';
import type { WorktreeSettings } from '../services/worktree/contracts.js';

// 共享可观察的运行态夹具，避免各生命周期测试维护不同的 Config 投影。
// （日本語訳）観察可能なランタイム状態のフィクスチャを共有し、ライフサイクル系の各テストがそれぞれ別の
// Config の写し（投影）を保守しなくて済むようにする。
interface RuntimeState {
  targetDir: string;
  workingDir: string;
  worktreeSettings: WorktreeSettings | undefined;
  workspaceDirectories: string[];
  fileHistoryManager?: FileHistoryManager;
}

// 【補足】cwd を初期の targetDir / workingDir とする Config フェイクと、その内部状態 state を返す。
// `as unknown as Config` は、必要なメソッドだけを持つオブジェクトを Config 型として扱わせるための二段キャスト
// （TypeScript は構造的型付けのため、型が大きく異なると直接の as が許されず、unknown を経由する）。
// vi.fn() でラップしているので、テスト側で呼び出し回数や引数も検証できる。
export function createRuntimeConfig(
  cwd: string,
  workspaceDirectories: string[] = [cwd],
): { config: Config; state: RuntimeState } {
  const state: RuntimeState = {
    targetDir: cwd,
    workingDir: cwd,
    worktreeSettings: undefined,
    workspaceDirectories,
  };
  const workspaceContext = {
    getDirectories: vi.fn(() => state.workspaceDirectories),
    setDirectories: vi.fn((directories: readonly string[]) => {
      state.workspaceDirectories = [...directories];
    }),
  };
  const transcriptStore = new TranscriptStore();
  const hookSystem = { onCwdChanged: vi.fn() };
  const config = {
    getHookSystem: () => hookSystem,
    getTranscriptStore: vi.fn(() => transcriptStore),
    getActiveSessionTranscriptPath: vi.fn(() => path.join(cwd, 'session-1.jsonl')),
    getTargetDir: vi.fn(() => state.targetDir),
    setTargetDir: vi.fn((directory: string) => {
      state.targetDir = directory;
    }),
    getWorkingDir: vi.fn(() => state.workingDir),
    setWorkingDir: vi.fn((directory: string) => {
      state.workingDir = directory;
    }),
    getWorktreeSettings: vi.fn(() => state.worktreeSettings),
    setWorktreeSettings: vi.fn((settings: WorktreeSettings | undefined) => {
      state.worktreeSettings = settings;
    }),
    getWorkspaceContext: vi.fn(() => workspaceContext),
    refreshRuntimeWorkspaceServices: vi.fn(),
    synchronizeWorktreeRuntimeState: vi.fn(),
    getFileHistoryManager: vi.fn(() => state.fileHistoryManager),
    getPromptAssembler: vi.fn(() => undefined),
    getSessionId: vi.fn(() => 'session-1'),
  } as unknown as Config;
  return { config, state };
}
// mock 注册仍由测试文件负责，工厂不依赖被替换模块的运行时初始化。
// （日本語訳）mock の登録（vi.mock 呼び出し）は引き続き各テストファイルの責任とする。このファクトリは
// 置き換え対象モジュールの実行時初期化に依存しない。
// 【補足】使い方: vi.mock('../services/worktreeService.js', async (importOriginal) =>
//   createWorktreeServiceMock(await importOriginal())) のように、本物の実装を残しつつ
// worktree の作成・削除など副作用のある関数だけを vi.fn() に差し替える。
export function createWorktreeServiceMock(
  actual: typeof import('../services/worktreeService.js'),
) {
  return {
    ...actual,
    cleanupCreatedWorktreeForSession: vi.fn(),
    createWorktreeForSession: vi.fn(),
    cleanupWorktreeSession: vi.fn(),
    countWorktreeChanges: vi.fn(),
    readWorktreeBaseCommit: vi.fn().mockResolvedValue(undefined),
    findProjectRootForWorktree: vi.fn(),
    resolveExistingWorktreeForSession: vi.fn(),
  };
}

// 【補足】worktree の所有権（どのセッションがその worktree を使っているか）管理モジュール用のモック。
// 既定では「所有権を取得できた（'owned' / 'claim'）」「登録済み worktree はない」という正常系の値を返す。
export function createWorktreeOwnerMock() {
  return {
    claimWorktreeOwnership: vi.fn(),
    claimReusableWorktreeOwnership: vi.fn().mockResolvedValue('owned'),
    getWorktreeEntryOwnership: vi.fn().mockResolvedValue('claim'),
    getWorktreeOwnerClaimId: vi.fn().mockReturnValue('test-claim'),
    rollbackReusableWorktreeOwnership: vi.fn().mockResolvedValue(undefined),
    hasRegisteredWorktree: vi.fn().mockResolvedValue(false),
    inspectWorktreeOwnership: vi.fn(),
    isWorktreeOwnedBySession: vi.fn(),
    readWorktreeOwnerState: vi.fn(),
    releaseWorktreeOwnershipForHandoff: vi.fn(),
    releaseWorktreeOwnership: vi.fn(),
  };
}
