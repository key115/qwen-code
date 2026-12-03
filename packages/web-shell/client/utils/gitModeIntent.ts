/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';

/**
 * Whether an armed git-mode intent (new branch / worktree) for the next
 * session can no longer apply and must fall back to the current branch.
 *
 * Only definitive states reset it: a session already exists, the workspace
 * is not trusted, git status answered and reported neither a branch nor a
 * detached HEAD, or the workspace has no commits (an unborn HEAD has no
 * worktree base — the create path would refuse, and the fast status that
 * armed the intent may have omitted hasHead entirely). A status that is
 * merely absent — not fetched yet, or a poll round that failed — is
 * transient and leaves the intent alone; otherwise one rejected refetch
 * while a draft sits would silently turn a requested worktree task into a
 * plain session in the main checkout. hasHead === undefined is transient
 * the same way.
 *
 * The git-status test mirrors `App.gitModeEligible`: a detached HEAD
 * (tag/SHA checkout) reports branch:null with detached:true and is exactly
 * the shared-checkout shape the worktree default isolates, so it must NOT
 * reset the intent — only a non-Git workspace (no branch and not detached)
 * or an unborn HEAD does.
 *
 * 日本語
 * 次に作るセッション向けに予約された git モードの指定（新しいブランチ / worktree）が
 * もう適用できず、現在のブランチ（通常のチェックアウト）に戻すべきかを返す。
 *
 * リセットするのは確定的な状態のときだけ: すでにセッションが存在する、ワークスペースが
 * 信頼されていない、git status が応答してブランチも detached HEAD も報告しなかった、または
 * ワークスペースにコミットが 1 つもない（未作成の HEAD＝unborn HEAD には worktree の基点がなく、
 * 作成処理は拒否される。さらに予約時に使った高速な status は hasHead を省略していた可能性がある）。
 * status が単に無い（まだ取得していない、ポーリングの 1 回が失敗した）状態は一時的なものなので
 * 予約はそのままにする。そうしないと、下書き中に再取得が 1 回失敗しただけで、要求した
 * worktree タスクが黙ってメインのチェックアウト上の普通のセッションに変わってしまう。
 * hasHead === undefined も同様に一時的な状態として扱う。
 *
 * git status の判定は `App.gitModeEligible` と同じ: detached HEAD（タグや SHA をチェックアウトした状態）は
 * branch:null かつ detached:true を報告し、まさに worktree の既定動作で隔離したい共有チェックアウトの
 * 形なので、予約をリセットしてはならない。リセットするのは Git 管理外のワークスペース
 * （ブランチなし かつ detached でない）か、unborn HEAD の場合だけ。
 *
 * 【補足】worktree: 1 つのリポジトリから別ディレクトリに作業ツリーを追加する git の機能。
 * エージェントの変更をメインの作業ツリーから隔離するために使う。呼び出し元: App.tsx。
 */
export function gitModeIntentMustReset({
  sessionId,
  workspaceTrusted,
  gitStatus,
}: {
  sessionId: string | null | undefined;
  workspaceTrusted: boolean | undefined;
  gitStatus:
    | Pick<DaemonWorkspaceGitStatus, 'branch' | 'hasHead' | 'detached'>
    | undefined;
}): boolean {
  if (sessionId) return true;
  if (workspaceTrusted !== true) return true;
  if (gitStatus === undefined) return false;
  return (
    !(gitStatus.branch || gitStatus.detached) || gitStatus.hasHead === false
  );
}
