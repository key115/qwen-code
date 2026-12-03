/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreEvents } from '@qwen-code/core';
import type {
  Config,
  TranscriptWorktreeSession,
  WorktreeRestoreResult,
} from '@qwen-code/core';
import { applyResumeWorktreeState } from './applyResumeWorktreeState.js';

// 【補足】このファイルの役割: applyResumeWorktreeState.ts のテスト。セッションを再開（resume）する際、
// 前回のトランスクリプトに保存された Git worktree（同じリポジトリの別作業ディレクトリ）の状態を
// 復元するかどうかを振り分ける関数で、CLI の 3 つの再開入口から共通で使われる。
// 結果は次の 3 種類（判別可能なユニオン型 = status フィールドで型が決まる）:
//   - ordinary: worktree を使っていない通常セッション
//   - restored: worktree に戻れた
//   - fallback: worktree が使えないので元のプロジェクトで再開（警告を出す）
// 実際の復元処理は Config.restoreWorktree（core 側）にあり、ここではそれをモックして振り分けだけを見る。

// 【補足】前回セッションが worktree「feature」の apps/desktop で作業していた、という保存状態の例。
const state: TranscriptWorktreeSession = {
  originalCwd: '/repo/apps/desktop',
  preEnterOriginalCwd: '/repo/apps/desktop',
  worktreePath: '/repo/.qwen/worktrees/feature',
  worktreeCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
  worktreeName: 'feature',
  sessionId: 'session-1',
  lifecycle: 'owner',
};

// 【補足】restoreWorktree が指定の結果を返すだけの偽 Config を作る。
function configWithRestore(result: WorktreeRestoreResult): Config {
  return {
    getSessionId: () => 'session-1',
    restoreWorktree: vi.fn().mockResolvedValue(result),
  } as unknown as Config;
}

describe('applyResumeWorktreeState', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports deferred ownership cleanup while allowing the conversation to resume', async () => {
    // 【補足】worktree の所有権の後始末が保留になった（pendingCleanup）場合でも、会話の再開自体は
    // 許可し（fallback）、保留内容を警告としてユーザーに表示することを確認。
    const feedback = vi
      .spyOn(coreEvents, 'emitFeedback')
      .mockImplementation(() => {});
    const pendingCleanup = 'Ownership recovery retained';
    const outcome = await applyResumeWorktreeState(
      configWithRestore({ status: 'fallback', pendingCleanup }),
      state,
      vi.fn(),
    );
    expect(outcome).toEqual({
      status: 'fallback',
      worktreeSession: null,
      acceptLegacyFileHistorySnapshots: false,
      pendingCleanup,
    });
    expect(feedback).toHaveBeenCalledWith('warning', pendingCleanup);
  });

  it('warns after recovering an interrupted exit without replaying removal', async () => {
    // 【補足】前回 worktree からの退出（削除を伴う）が途中で中断されていた場合（pendingExit）、
    // 削除を再実行せずに元のプロジェクトへ戻り、その旨を警告することを確認。
    // 中断された削除を勝手にやり直すと、ユーザーの作業内容を消してしまう恐れがあるため。
    const feedback = vi
      .spyOn(coreEvents, 'emitFeedback')
      .mockImplementation(() => {});
    const config = configWithRestore({ status: 'fallback' });
    await applyResumeWorktreeState(
      config,
      { ...state, pendingExit: true },
      vi.fn(),
    );
    expect(feedback).toHaveBeenCalledWith(
      'warning',
      expect.stringMatching(/interrupted worktree exit/i),
    );
  });

  it('records explicit ordinary state without overwriting unresolved legacy state', async () => {
    // 【補足】保存状態が無い場合の null と undefined の区別を確認:
    //   - null: 「worktree を使っていない」と明示されている → record(null) で記録する
    //   - undefined: 旧形式（legacy）のデータで未確定 → 何も記録しない（サイドカーの情報を上書きしない）
    // どちらも restoreWorktree は呼ばず ordinary を返す。record が 1 回だけ呼ばれることで区別を検証する。
    const config = configWithRestore({
      status: 'failed',
      message: 'must not run',
    });
    const record = vi.fn();

    await expect(
      applyResumeWorktreeState(config, null, record),
    ).resolves.toEqual({
      status: 'ordinary',
      worktreeSession: null,
      acceptLegacyFileHistorySnapshots: true,
    });
    await expect(
      applyResumeWorktreeState(config, undefined, record),
    ).resolves.toEqual({
      status: 'ordinary',
      worktreeSession: null,
      acceptLegacyFileHistorySnapshots: true,
    });

    expect(config.restoreWorktree).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenNthCalledWith(1, null);
  });

  it('delegates object restore with immediate JSONL persistence', async () => {
    // 【補足】保存状態があれば restoreWorktree に state と record（トランスクリプト JSONL への
    // 即時記録関数）をそのまま渡して委譲し、復元結果（lifecycle 等）を worktreeSession に変換して返す。
    const settings = {
      name: 'feature',
      path: state.worktreePath,
      worktreeCwd: state.worktreeCwd!,
      baseSha: '',
      originalCwd: state.originalCwd,
      lifecycle: 'attached' as const,
    };
    const config = configWithRestore({ status: 'restored', settings });
    const record = vi.fn().mockResolvedValue(undefined);

    const result = await applyResumeWorktreeState(config, state, record);

    expect(config.restoreWorktree).toHaveBeenCalledWith(state, record);
    expect(result).toMatchObject({
      status: 'restored',
      acceptLegacyFileHistorySnapshots: false,
      worktreeSession: {
        worktreeCwd: state.worktreeCwd,
        lifecycle: 'attached',
      },
    });
  });

  it('maps missing worktree fallback to an ordinary persisted state', async () => {
    // 【補足】worktree が消えている等で fallback になった場合は、worktreeSession を null にして返す。
    const config = configWithRestore({ status: 'fallback' });

    await expect(
      applyResumeWorktreeState(config, state, vi.fn()),
    ).resolves.toEqual({
      status: 'fallback',
      worktreeSession: null,
      acceptLegacyFileHistorySnapshots: false,
    });
  });

  it('throws the service failure instead of guessing a working directory', async () => {
    // 【補足】worktree も元のディレクトリも使えない（failed）ときは、作業ディレクトリを推測して
    // 続行せず、例外で再開を中止する。誤ったディレクトリでエージェントがファイルを書き換える事故を防ぐ。
    const config = configWithRestore({
      status: 'failed',
      message: 'Both paths are unavailable.',
    });

    await expect(
      applyResumeWorktreeState(config, state, vi.fn()),
    ).rejects.toThrow('Both paths are unavailable.');
  });
});
