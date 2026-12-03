/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { gitModeIntentMustReset } from './gitModeIntent';

// 【補足】このファイルの役割: utils/gitModeIntent.ts の gitModeIntentMustReset() の単体テスト。
// 新しいセッションを始める前に、ユーザーは「新ブランチで作業」「worktree（git worktree で作る
// 別作業ディレクトリ）で作業」といった git モードの意図（intent）を予約（arm）できる。
// この関数は、その予約がもう適用できず「現在のブランチ」に戻すべきかを判定する。
// 方針は「確定的な状態でのみリセットし、一時的な情報欠落（未取得・ポーリング失敗）では維持する」。
// 一時的な欠落でリセットすると、worktree で作業したかった依頼が黙って本体チェックアウトでの
// 通常セッションに変わってしまうため。
// 判定条件は App.tsx の gitModeEligible と揃える必要がある（テスト名の (R7) はレビュー指摘番号と思われる【推測】）。

describe('gitModeIntentMustReset', () => {
  // 【補足】基準状態: セッション未作成・信頼済みワークスペース・main ブランチ上。
  const trustedGit = {
    sessionId: null,
    workspaceTrusted: true,
    gitStatus: { branch: 'main' },
  };

  it('keeps the intent while the workspace is a trusted git repo', () => {
    expect(gitModeIntentMustReset(trustedGit)).toBe(false);
  });

  it('keeps the intent across a transient status gap', () => {
    // Not fetched yet, or one failed poll round: nothing definitive.
    // （訳）まだ取得していない、または 1 回ポーリングに失敗しただけ: 確定的な情報ではない。
    expect(
      gitModeIntentMustReset({ ...trustedGit, gitStatus: undefined }),
    ).toBe(false);
  });

  it('resets once git status answers with no branch', () => {
    expect(
      gitModeIntentMustReset({ ...trustedGit, gitStatus: { branch: null } }),
    ).toBe(true);
  });

  it('keeps the intent for a detached HEAD (tag/SHA checkout) (R7)', () => {
    // Mirrors App.gitModeEligible: branch:null with detached:true is the
    // shared-checkout shape the worktree default isolates, not a non-Git
    // workspace, so the armed worktree intent must survive the reset effect.
    //
    // 日本語
    // App.gitModeEligible と同じ判定。branch:null かつ detached:true（タグや SHA を直接チェックアウト
    // した detached HEAD 状態）は、worktree の既定動作が隔離対象とする「共有チェックアウト」の形であり、
    // 非 Git ワークスペースではない。よって予約済みの worktree 意図はリセット処理を生き延びる必要がある。
    expect(
      gitModeIntentMustReset({
        ...trustedGit,
        gitStatus: { branch: null, detached: true, hasHead: true },
      }),
    ).toBe(false);
  });

  // 【補足】hasHead:false は「コミットが 1 つもない（unborn HEAD）」状態。worktree の基点が
  // 存在しないので作成は失敗する。detached でもリセットする。
  it('still resets a detached HEAD with an unborn HEAD (R7)', () => {
    expect(
      gitModeIntentMustReset({
        ...trustedGit,
        gitStatus: { branch: null, detached: true, hasHead: false },
      }),
    ).toBe(true);
  });

  it('resets a non-Git workspace (no branch and not detached) (R7)', () => {
    expect(
      gitModeIntentMustReset({
        ...trustedGit,
        gitStatus: { branch: null, detached: false },
      }),
    ).toBe(true);
  });

  it('resets on a definitive unborn HEAD even with a branch present', () => {
    // The fast status that armed the intent may omit hasHead; the fresh
    // status reporting hasHead:false must drop the worktree intent in the
    // same render the chip hides, or the first prompt 409s with no control
    // left to undo it.
    //
    // 日本語
    // 意図を予約したときの高速版ステータスは hasHead を省略していることがある。後から届いた
    // 新しいステータスが hasHead:false を報告したら、モード表示チップが消えるのと同じ描画で
    // worktree 意図も破棄しなければならない。さもないと最初のプロンプトが 409（Conflict）で失敗し、
    // しかも取り消すための操作部品が画面に残っていない状態になる。
    expect(
      gitModeIntentMustReset({
        ...trustedGit,
        gitStatus: { branch: 'main', hasHead: false },
      }),
    ).toBe(true);
  });

  it('keeps the intent while hasHead is absent or true', () => {
    // undefined is transient (one-sided absence on the wire), not a reset.
    // （訳）undefined は通信上たまたま欠けているだけの一時的な状態であり、リセット理由にはならない。
    expect(
      gitModeIntentMustReset({
        ...trustedGit,
        gitStatus: { branch: 'main', hasHead: undefined },
      }),
    ).toBe(false);
    expect(
      gitModeIntentMustReset({
        ...trustedGit,
        gitStatus: { branch: 'main', hasHead: true },
      }),
    ).toBe(false);
  });

  // 【補足】git モードの意図は「次に作るセッション」用なので、既にセッションがあれば不要。
  // また信頼されていない（trust 未確認の）ワークスペースでは git 操作をしないためリセットする。
  it('resets when a session exists or the workspace is not trusted', () => {
    expect(gitModeIntentMustReset({ ...trustedGit, sessionId: 's1' })).toBe(
      true,
    );
    expect(
      gitModeIntentMustReset({ ...trustedGit, workspaceTrusted: false }),
    ).toBe(true);
    expect(
      gitModeIntentMustReset({ ...trustedGit, workspaceTrusted: undefined }),
    ).toBe(true);
  });
});
