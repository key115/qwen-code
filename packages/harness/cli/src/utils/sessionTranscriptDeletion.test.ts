/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptWorktreeSession } from '@qwen-code/core';
import { deleteSessionTranscript } from './sessionTranscriptDeletion.js';

// 【補足】このファイルの役割: deleteSessionTranscript()（./sessionTranscriptDeletion.ts）の単体テスト。
// この関数はセッションのトランスクリプト（会話履歴ファイル）を削除する前に、そのセッションが所有していた
// git worktree の所有権を解放（清算）する。呼び出し元は utils/sessions.ts の deleteSession()、
// ui/hooks/useSessionBrowser.ts、utils/sessionCleanup.ts。
// 検証の観点: 1) 処理の順序（所有権解放 → beforeDelete → 削除 → 旧形式の状態ファイル削除）、
// 2) 所有権を解放できなければ何も削除しないこと、3) 呼び出し側から worktree 状態を渡された場合は読み直さないこと。
// 【補足】worktree 状態の解決・所有権解放・旧形式の状態ストア（SessionStateStore、いわゆるサイドカー（sidecar）ファイル）を
// すべてモックにし、実ファイルや git に触れずに呼び出し順序だけを検証する。

const mocks = vi.hoisted(() => ({
  resolveSessionWorktreeState: vi.fn(),
  releaseOwnership: vi.fn(),
  deleteLegacyState: vi.fn(),
}));

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    resolveSessionWorktreeState: mocks.resolveSessionWorktreeState,
    SessionStateStore: class {
      delete = mocks.deleteLegacyState;
    },
    releasePersistedWorktreeSessionOwnership: mocks.releaseOwnership,
  };
});

describe('session transcript deletion', () => {
  const ownerState: TranscriptWorktreeSession = {
    sessionId: 'owner-session',
    originalCwd: '/project',
    worktreePath: '/project/.qwen/worktrees/feature',
    worktreeName: 'feature',
    lifecycle: 'owner',
  };

  // 【補足】resetAllMocks で前テストの戻り値設定も消えるため、所有権解放は「成功」をデフォルトとして再設定する。
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.releaseOwnership.mockResolvedValue(undefined);
  });

  // 【補足】トランスクリプトから解決した worktree の所有者情報を使って所有権を解放し、その後で
  // beforeDelete フック → トランスクリプト削除の順に実行することを toHaveBeenCalledBefore で確認する。
  // 順序が逆だと、削除後に所有権情報が失われて worktree が孤立する。
  it('settles a persisted owner before deleting its transcript', async () => {
    const beforeDelete = vi.fn().mockResolvedValue(undefined);
    const deleteTranscript = vi.fn().mockResolvedValue(undefined);
    mocks.resolveSessionWorktreeState.mockResolvedValue(ownerState);

    await deleteSessionTranscript({
      transcriptStore: { deleteTranscript },
      sessionPath: '/tmp/owner-session.jsonl',
      sessionId: 'owner-session',
      beforeDelete,
    });

    expect(mocks.releaseOwnership).toHaveBeenCalledWith(
      ownerState,
      'owner-session',
    );
    expect(deleteTranscript).toHaveBeenCalledWith('/tmp/owner-session.jsonl');
    expect(mocks.releaseOwnership).toHaveBeenCalledBefore(beforeDelete);
    expect(beforeDelete).toHaveBeenCalledBefore(deleteTranscript);
  });

  // 【補足】所有権の解放が失敗したら例外をそのまま呼び出し元へ伝え、beforeDelete も削除も行わない。
  // トランスクリプトを残しておけば、後の削除や再開で所有権の引き継ぎをやり直せる。
  it('keeps the transcript when durable ownership cannot be settled', async () => {
    const beforeDelete = vi.fn();
    const deleteTranscript = vi.fn().mockResolvedValue(undefined);
    const ownerError = new Error('owner unavailable');
    mocks.releaseOwnership.mockRejectedValue(ownerError);

    await expect(
      deleteSessionTranscript({
        transcriptStore: { deleteTranscript },
        sessionPath: '/tmp/owner-session.jsonl',
        sessionId: 'owner-session',
        worktreeSession: ownerState,
        beforeDelete,
      }),
    ).rejects.toBe(ownerError);

    expect(deleteTranscript).not.toHaveBeenCalled();
    expect(beforeDelete).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し側が worktreeSession を事前に渡した（pre-projected）場合は、
  // resolveSessionWorktreeState で読み直さずにその値を使う。sessionArtifactProjectRoot があるので
  // 旧形式の状態ファイル（sidecar）もトランスクリプト削除の後に 1 回だけ削除する。
  it('deletes a pre-projected legacy sidecar without re-reading it', async () => {
    const deleteTranscript = vi.fn().mockResolvedValue(undefined);

    await deleteSessionTranscript({
      transcriptStore: { deleteTranscript },
      sessionPath: '/tmp/owner-session.jsonl',
      sessionId: 'owner-session',
      sessionArtifactProjectRoot: '/project',
      worktreeSession: ownerState,
    });

    expect(mocks.releaseOwnership).toHaveBeenCalledExactlyOnceWith(
      ownerState,
      'owner-session',
    );
    expect(mocks.resolveSessionWorktreeState).not.toHaveBeenCalled();
    expect(deleteTranscript).toHaveBeenCalledExactlyOnceWith(
      '/tmp/owner-session.jsonl',
    );
    expect(mocks.deleteLegacyState).toHaveBeenCalledExactlyOnceWith();
    expect(deleteTranscript).toHaveBeenCalledBefore(mocks.deleteLegacyState);
  });

  // 【補足】所有者情報が旧形式の状態ファイル（sidecar）にしか無いケース。resolveSessionWorktreeState に
  // 状態ストアを渡して解決させ（復号エラーは失敗扱い）、所有権解放・トランスクリプト削除・状態ファイル削除まで行う。
  it('settles and removes a sidecar-only owner with its transcript', async () => {
    const deleteTranscript = vi.fn().mockResolvedValue(undefined);
    mocks.resolveSessionWorktreeState.mockResolvedValue(ownerState);

    await deleteSessionTranscript({
      transcriptStore: { deleteTranscript },
      sessionPath: '/tmp/owner-session.jsonl',
      sessionId: 'owner-session',
      sessionArtifactProjectRoot: '/project',
    });

    expect(mocks.resolveSessionWorktreeState).toHaveBeenCalledWith(
      '/tmp/owner-session.jsonl',
      'owner-session',
      expect.objectContaining({ delete: mocks.deleteLegacyState }),
      { failOnDecryptionError: true },
    );

    expect(mocks.releaseOwnership).toHaveBeenCalledExactlyOnceWith(
      ownerState,
      'owner-session',
    );
    expect(deleteTranscript).toHaveBeenCalledExactlyOnceWith(
      '/tmp/owner-session.jsonl',
    );
    expect(mocks.deleteLegacyState).toHaveBeenCalledOnce();
  });
});
