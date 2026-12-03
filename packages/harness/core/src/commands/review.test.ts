/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /review コマンド（./review.ts）の単体テスト。
// buildReviewPrompt() はレビュー対象（未コミットの変更 / ベースブランチとの差分 / 特定コミット）
// に応じて、LLM に渡すコードレビュー指示プロンプトを組み立てる。
// performReview() はそれを submit_prompt アクション（isMeta: true）として包んで返す。
// テストは生成されたプロンプトに、対象ごとに必要な git コマンドや指示文が含まれるかを確認する。
import { describe, expect, it } from 'vitest';
import { buildReviewPrompt, performReview } from './review.js';

describe('buildReviewPrompt', () => {
  // 【補足】current_changes: ステージ済み・未ステージ・未追跡ファイルすべてを対象にし、
  // 指摘なし時の定型文や「ユーザーと同じ言語で答える」指示が含まれること。
  it('builds a current changes review prompt', () => {
    const prompt = buildReviewPrompt({
      target: { type: 'current_changes' },
    });

    expect(prompt).toContain(
      'staged changes, unstaged changes, and untracked files',
    );
    expect(prompt).toContain('git status --short');
    expect(prompt).toContain('No actionable findings found.');
    expect(prompt).toContain('Respond in the same language');
  });

  // 【補足】base_branch: HEAD とベースブランチの merge base を求め、そこからの差分を見る指示になること。
  it('builds a base branch review prompt', () => {
    const prompt = buildReviewPrompt({
      target: { type: 'base_branch', branch: 'main' },
    });

    expect(prompt).toContain('base branch `main`');
    expect(prompt).toContain('merge base between HEAD and `main`');
    expect(prompt).toContain('git diff <merge-base-sha>');
  });

  // 【補足】ブランチ名にバッククォートが含まれても Markdown のインラインコードが壊れないよう
  // \` にエスケープされること（プロンプトの構造崩れ・指示の注入を防ぐ）。
  it('escapes backticks in base branch names', () => {
    const prompt = buildReviewPrompt({
      target: { type: 'base_branch', branch: 'feature/`quoted`' },
    });

    expect(prompt).toContain('base branch `feature/\\`quoted\\``');
    expect(prompt).not.toContain('merged into feature/`quoted`');
  });

  // 【補足】commit: SHA と任意のタイトルが埋め込まれ、git show でコミット内容を見る指示になること。
  it('builds a commit review prompt with an optional title', () => {
    const prompt = buildReviewPrompt({
      target: {
        type: 'commit',
        sha: 'abc1234',
        title: 'Fix session restore',
      },
    });

    expect(prompt).toContain('commit `abc1234`');
    expect(prompt).toContain('"Fix session restore"');
    expect(prompt).toContain('git show --format=fuller --find-renames abc1234');
  });
});

describe('performReview', () => {
  // 【補足】isMeta: true はメタメッセージ扱い（UI の会話履歴にユーザー発言として表示しない）
  // を意味する。長いレビュー指示文がユーザーの入力として見えないようにするための確認。
  it('returns a hidden prompt submission', () => {
    const result = performReview({ target: { type: 'current_changes' } });

    expect(result.type).toBe('submit_prompt');
    expect(result.isMeta).toBe(true);
    expect(String(result.content)).toContain('What to review');
  });
});
