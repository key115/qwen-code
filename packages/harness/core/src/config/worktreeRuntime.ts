/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from './config.js';
import type { TranscriptWorktreeSession } from '../protocol/transcript/entry.js';
import type { WorktreeEntryRequest } from '../services/worktree/contracts.js';
import { worktreeSessionService } from '../services/worktreeSessionService.js';
import {
  deactivateWorktreeOwnership,
  getWorktreeOwnerClaimId,
} from '../services/worktree-owner-state.js';
import { withWorktreeReservation } from '../services/worktree/creationReservation.js';
import {
  executeWorktreeCreateHook,
  executeWorktreeRemoveHookWithStatus,
  hasWorktreeCreateHook,
} from '../services/worktreeService.js';

// 【補足】このファイルの役割: Config（セッション設定・状態の中心オブジェクト）と
// worktreeSessionService（git worktree 上での作業セッション管理）をつなぐ薄いアダプター。
// git worktree は 1 つのリポジトリから別ディレクトリに作業ツリーを作る git の機能で、
// エージェントが本体の作業ツリーを汚さずに隔離された場所で作業するために使う。
// 呼び出し元はすべて packages/harness/core/src/config/config.ts（Config のメソッドから委譲）。
// - enterConfigWorktree: worktree に入る（新規作成 or 既存へのアタッチ）
// - restoreConfigWorktree: セッション再開時に、記録（transcript）から worktree 状態を復元
// - releaseConfigWorktreeOwnership: セッション終了時などに worktree の所有権を手放す

/** 只组装当前会话上下文；锁、持久化和失败补偿仍由 Session Service 负责。 */
/**
 * 日本語
 * ここでは現在のセッションのコンテキストを組み立てるだけ。ロック・永続化・失敗時の補償処理は
 * 引き続き Session Service（worktreeSessionService）が担う。
 *
 * 【補足】処理の流れ:
 * 1. フックシステム（ユーザー定義のフック）があれば、worktree 作成/削除フックを呼ぶアダプターを用意
 *    （フックが定義されていれば git ではなくフックで worktree を作る運用もできる）
 * 2. prepare(): request.kind が 'attach'（既存 worktree に入る）か新規作成かで引数を組み替えて準備
 *    新規作成時は設定の作成オプションにリクエストのオプションを上書きし、fromCwd は元の cwd に固定
 * 3. enter(): 実際にセッションを worktree に切り替え、recordWorktreeState で状態を記録
 * 4. 呼び出し元の表示用に「新規作成したか」(created) を付けて返す
 * `Config['recordWorktreeState']` はインデックスアクセス型で、Config クラスの
 * recordWorktreeState メソッドと同じ型を意味する。
 */
export async function enterConfigWorktree(
  config: Config,
  request: WorktreeEntryRequest,
  recordWorktreeState: Config['recordWorktreeState'],
) {
  const sessionId = config.getSessionId();
  const originalCwd = config.getSessionArtifactProjectRoot();
  const hookSystem = config.getHookSystem();
  const removeHookAdapter = hookSystem
    ? {
        executeWorktreeRemoveHook: (worktreePath: string) =>
          executeWorktreeRemoveHookWithStatus(hookSystem, worktreePath),
      }
    : undefined;
  const prepared = await worktreeSessionService.prepare(
    {
      sessionId,
      activeWorktreeSettings: config.getWorktreeSettings(),
      createHookAdapter: hookSystem
        ? {
            hasWorktreeCreateHook: () =>
              hasWorktreeCreateHook({
                getRegistry: () => hookSystem.getRegistry(),
              }),
            executeWorktreeCreateHook: (name: string) =>
              executeWorktreeCreateHook(hookSystem, name),
          }
        : undefined,
      removeHookAdapter,
    },
    request.kind === 'attach'
      ? {
          ...request,
          originalCwd,
          launchRoot: config.getProjectRoot(),
        }
      : {
          ...request,
          originalCwd,
          projectRoot: originalCwd,
          options: {
            ...config.getWorktreeCreationSettings(),
            ...request.options,
            fromCwd: originalCwd,
          },
        },
  );
  const settings = await worktreeSessionService.enter(
    {
      config,
      sessionId,
      phase: 'runtime',
      recordWorktreeState,
      removeHookAdapter,
    },
    prepared,
  );
  // 创建结果只供调用方展示，不进入 Config 状态或 JSONL。
  // 日本語: 作成結果（created）は呼び出し元の表示用だけで、Config の状態や JSONL（会話記録ファイル）には入れない。
  return { ...settings, created: prepared.created };
}

// 【補足】セッション再開（/resume など）時に、会話記録（transcript）に保存されていた
// worktree セッション情報 state から worktree 状態を復元する。phase: 'restore' で
// 新規入室（'runtime'）と区別している。
export function restoreConfigWorktree(
  config: Config,
  state: TranscriptWorktreeSession,
  recordWorktreeState: Config['recordWorktreeState'],
) {
  return worktreeSessionService.restore(
    {
      config,
      sessionId: config.getSessionId(),
      phase: 'restore',
      recordWorktreeState,
    },
    state,
  );
}

// 【補足】このセッションが「所有者（owner）」として作った worktree の所有権を解除する。
// 所有者でない（他セッションの worktree にアタッチしただけ）場合や、フックで作られた
// worktree（hookBased）の場合は何もしない。
// withWorktreeReservation() で同じパスへの並行操作を排他し、セッション ID と
// 所有権クレーム ID が一致する場合のみ所有権を無効化する（他セッションの所有権を誤って消さないため）。
export async function releaseConfigWorktreeOwnership(
  config: Config,
): Promise<void> {
  const settings = config.getWorktreeSettings();
  if (settings?.lifecycle !== 'owner' || settings.hookBased) return;
  await withWorktreeReservation(settings.path, () =>
    deactivateWorktreeOwnership(
      settings.path,
      config.getSessionId(),
      getWorktreeOwnerClaimId(config),
    ),
  );
}
