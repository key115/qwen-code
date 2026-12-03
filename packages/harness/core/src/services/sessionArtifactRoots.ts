/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { isNetworkShapedPath } from '../utils/pathShape.js';
import { TranscriptRepository } from './transcript/repository.js';
import type { TranscriptWorktreeSession } from '../protocol/transcript/entry.js';

// 【補足】このファイルの役割: あるセッションの成果物（ワークフロー履歴など）を探すべき
// 「プロジェクトルートの候補一覧」を返す。
// - セッション中に git worktree へ移動（EnterWorktree）していると、成果物は元のプロジェクトではなく
//   worktree 側のディレクトリ配下に保存されていることがある。そのため元のルートに加えて、
//   トランスクリプト（会話記録 JSONL）に残った worktree-state エントリから worktree のパスも集める。
// - 主な呼び出し元: packages/harness/core/src/config/config.ts、
//   packages/harness/cli/src/ui/hooks/useWorkflowHistory.ts。

/** 原项目优先；历史目录仅来自已选 JSONL 中同会话、同原项目的记录。 */
// 元のプロジェクトを最優先とする。過去に使ったディレクトリは、選択された JSONL のうち
// 同じセッション・同じ元プロジェクトの記録から得たものだけを採用する。
// 【補足】引数:
// - projectRoot: 元のプロジェクトルート（戻り値の先頭に必ず入る）
// - sessionId: 対象セッション ID（他セッションの記録は無視する）
// - sessionTranscriptPath: 読み込むトランスクリプト JSONL のパス（worktreeStates が無い時に使う）
// - worktreeStates: 呼び出し側が既に worktree 状態を持っていればそれを直接渡せる（ファイル読み込みを省略）
// 戻り値: 重複なしのディレクトリ絶対パス配列（Set で重複排除し、挿入順を保つ）。
export async function getSessionArtifactProjectRoots(
  projectRoot: string,
  sessionId: string,
  sessionTranscriptPath?: string,
  worktreeStates?: readonly TranscriptWorktreeSession[],
): Promise<string[]> {
  const originalRoot = path.resolve(projectRoot);
  const roots = new Set([originalRoot]);
  // 【補足】1 件の worktree 状態から候補ディレクトリを追加する。安全のため次のものは捨てる:
  // 別セッション／別の元プロジェクトの記録、相対パス、ネットワークパス風のパス（UNC 等。
  // 不用意にアクセスすると遅延や認証情報の送信が起きうるため）。
  const addState = (state: TranscriptWorktreeSession) => {
    if (
      state.sessionId !== sessionId ||
      path.resolve(state.originalCwd) !== originalRoot
    )
      return;
    for (const cwd of [state.worktreeCwd, state.worktreePath]) {
      if (cwd && path.isAbsolute(cwd) && !isNetworkShapedPath(cwd))
        roots.add(path.resolve(cwd));
    }
  };
  if (worktreeStates !== undefined) {
    for (const state of worktreeStates) addState(state);
    return [...roots];
  }
  if (!sessionTranscriptPath) return [...roots];
  // 【補足】トランスクリプトをメタデータのみのプロファイルで読み込み（本文全体は解析しない）、
  // 末尾（新しい記録）から順に worktree-state エントリを拾う。
  const index = await new TranscriptRepository().loadIndex(
    sessionTranscriptPath,
    { profile: { kind: 'metadata' } },
  );
  const entries = index?.entriesInFileOrder ?? [];
  for (let offset = entries.length - 1; offset >= 0; offset--) {
    const { entry } = entries[offset];
    if (entry.type !== 'worktree-state' || entry.sessionId !== sessionId)
      continue;
    const state = entry.worktreeSession;
    if (state) addState(state);
  }
  return [...roots];
}
