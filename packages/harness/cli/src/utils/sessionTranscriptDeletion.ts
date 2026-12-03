/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  resolveSessionWorktreeState,
  releasePersistedWorktreeSessionOwnership,
  SessionStateStore,
  type TranscriptWorktreeSession,
} from '@qwen-code/core';

// 【補足】このファイルの役割: 保存済みセッション（トランスクリプト = 会話履歴の JSONL ファイル）を安全に削除する。
// セッションが git worktree を使っていた場合、その worktree の所有権（ownership）を先に解放してから削除する。
// 主な呼び出し元: utils/sessions.ts の deleteSession()（--delete-session）、ui/hooks/useSessionBrowser.ts、
// utils/sessionCleanup.ts（古いセッションの自動削除）。

// 【補足】削除に必要なストアの最小インターフェース（実体は TranscriptStore）。テストでの差し替え用。
type TranscriptDeletionStore = {
  deleteTranscript: (filePath: string) => Promise<void>;
};

type SessionTranscriptDeletionOptions = {
  sessionPath: string;
  sessionId: string;
  /** 会话 artifact 根用于读取和清理历史 Worktree sidecar。 */
  // セッション成果物（artifact）のルート。過去の Worktree のサイドカー（sidecar: 付随する状態ファイル）の読み取りと削除に使う。
  sessionArtifactProjectRoot?: string;
  /** 已解析的状态可避免在会话选择路径重复读取 JSONL。 */
  // 解析済みの worktree 状態を渡せば、セッション選択の流れで JSONL を再度読み込まずに済む。
  // undefined なら未解析（ここで読み込む）、null なら「worktree なし」と解析済み。
  worktreeSession?: TranscriptWorktreeSession | null;
  transcriptStore: TranscriptDeletionStore;
  /** owner 结算成功后、删除恢复依据前清理关联产物；失败时保留 JSONL。 */
  // 所有権の解放が成功した後、再開の根拠となる JSONL を消す前に関連成果物を片付けるためのフック。失敗時は JSONL を残す。
  beforeDelete?: () => Promise<void>;
};

/**
 * 在删除前结算 transcript 记录的 Worktree 生命周期权限。
 *
 * 若结算失败，调用方必须保留 transcript 与关联产物，
 * 让后续删除或恢复能够继续完成 owner/handoff 交接。
 *
 * 日本語
 * 削除の前に、トランスクリプトに記録された Worktree のライフサイクル上の権限（所有権）を清算する。
 * 清算に失敗した場合、呼び出し側はトランスクリプトと関連成果物を残さなければならない。
 * そうすることで、後の削除や再開で owner/handoff（所有権の引き継ぎ）を完了させられる。
 * 【補足】処理順: 1) worktree 状態を解決 → 2) 所有権を解放 → 3) beforeDelete フック →
 * 4) トランスクリプト削除 → 5) セッション状態ストア削除。途中で例外が出ればそれ以降は実行されない。
 */
export async function deleteSessionTranscript(
  options: SessionTranscriptDeletionOptions,
): Promise<void> {
  const sessionStateStore = options.sessionArtifactProjectRoot
    ? new SessionStateStore({
        projectRoot: options.sessionArtifactProjectRoot,
        sessionId: options.sessionId,
      })
    : undefined;

  const worktreeSession =
    options.worktreeSession !== undefined
      ? options.worktreeSession
      : await resolveSessionWorktreeState(
          options.sessionPath,
          options.sessionId,
          sessionStateStore,
          { failOnDecryptionError: true },
        );

  if (worktreeSession) {
    await releasePersistedWorktreeSessionOwnership(
      worktreeSession,
      options.sessionId,
    );
  }

  await options.beforeDelete?.();
  await options.transcriptStore.deleteTranscript(options.sessionPath);
  await sessionStateStore?.delete();
}
