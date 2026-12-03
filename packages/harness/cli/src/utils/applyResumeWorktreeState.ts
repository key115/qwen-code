/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  coreEvents,
  toTranscriptWorktreeSession,
  type Config,
  type TranscriptWorktreeSession,
} from '@qwen-code/core';

// 【補足】このファイルの役割: セッション再開（resume）時に、前回のセッションが git worktree
// （同じリポジトリの別作業ディレクトリ）上で動いていたかどうかの記録を見て、worktree に戻るか、
// 元のプロジェクトに戻るかを決める。主な呼び出し元: ui/hooks/useLocalTuiSessionOrchestrator.ts の
// resume 処理（threadSession.ts にも同様の分岐がある）。
// 戻り値の acceptLegacyFileHistorySnapshots は、ファイル履歴（/rewind 用のスナップショット）のうち
// worktree 情報を持たない旧形式のものを受け入れてよいかを呼び出し側に伝えるフラグ。

// 【補足】3 通りの結果を status で区別する「判別可能ユニオン（discriminated union）」型。
// Java の sealed interface + record に近く、`if (outcome.status === 'restored')` で分岐すると
// その中では worktreeSession が非 null の型に絞り込まれる。
// - ordinary: worktree を使っていない通常セッション。
// - restored: worktree の復元に成功。
// - fallback: 復元できず元のプロジェクトに戻った（pendingCleanup は後片付けが残っている旨の警告文）。
export type WorktreeResumeOutcome =
  | {
      status: 'ordinary';
      worktreeSession: null;
      acceptLegacyFileHistorySnapshots: true;
    }
  | {
      status: 'restored';
      worktreeSession: TranscriptWorktreeSession;
      acceptLegacyFileHistorySnapshots: false;
    }
  | {
      status: 'fallback';
      worktreeSession: null;
      acceptLegacyFileHistorySnapshots: false;
      pendingCleanup?: string;
    };

/** 三个 CLI Resume 入口共享的 Worktree 状态分派。 */
// （訳）CLI の 3 つの resume 入口で共有する、worktree 状態による分岐処理。
// 【補足】処理の流れ:
//  1. state が無い（null/undefined）→ 通常セッション扱い。null（「worktree なし」と明示記録済み）の
//     ときだけ record(null) で記録を確定させる。
//  2. state がある → config.restoreWorktree() で worktree への復帰を試みる。
//     - 'failed' は例外を投げて resume 自体を中止させる。
//     - 'fallback' は警告（coreEvents.emitFeedback で UI に表示）を出して元のプロジェクトで続行。
//     - 成功時は復元後の設定からトランスクリプト用の worktree 情報を作って返す。
export async function applyResumeWorktreeState(
  config: Config,
  state: TranscriptWorktreeSession | null | undefined,
  record: Config['recordWorktreeState'],
): Promise<WorktreeResumeOutcome> {
  if (!state) {
    // undefined 尚未确认 legacy 来源，不能覆盖 sidecar 的后续恢复依据。
    // （訳）undefined はまだ旧形式（legacy）由来かどうか確定していないので、サイドカーファイルに残る
    // 後続の復元用情報を上書きしてはいけない。だから null のときだけ記録する。
    if (state === null) await record(null);
    return {
      status: 'ordinary',
      worktreeSession: null,
      acceptLegacyFileHistorySnapshots: true,
    };
  }

  const result = await config.restoreWorktree(state, record);
  if (result.status === 'failed') {
    throw new Error(result.message);
  }
  if (result.status === 'fallback') {
    if (result.pendingCleanup) {
      coreEvents.emitFeedback('warning', result.pendingCleanup);
    } else if (state.pendingExit) {
      coreEvents.emitFeedback(
        'warning',
        'Recovered an interrupted worktree exit. Returned to the original project without retrying deletion.',
      );
    }
    return {
      status: 'fallback',
      worktreeSession: null,
      acceptLegacyFileHistorySnapshots: false,
      // 【補足】条件付きでプロパティを足すイディオム。値が無ければ空オブジェクトを展開し、キー自体を作らない。
      ...(result.pendingCleanup
        ? { pendingCleanup: result.pendingCleanup }
        : {}),
    };
  }
  return {
    status: 'restored',
    acceptLegacyFileHistorySnapshots: false,
    worktreeSession: toTranscriptWorktreeSession(
      result.settings,
      config.getSessionId(),
    ),
  };
}
