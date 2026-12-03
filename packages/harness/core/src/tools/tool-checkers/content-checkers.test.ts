/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: content-checkers.ts の共通部品のテスト。
// 「入力の 1 つの値（スキル名・ワークフロー名・URL）をキーにしてルールと照合する」チェッカー群が
// 使う、キーの導出と照合の関数を単体で検証する。
//   - skillRuleMatches: Skill(...) ルールの中身がスキル名に一致するか（先頭 / は無視、末尾 :* は前方一致）
//   - workflowPermissionContent: ワークフローの識別子（name、無ければ scriptPath）
//   - webFetchRuleCandidates: URL から照合候補（ホスト名、ホスト名+パス）を作る
import { describe, expect, it } from 'vitest';
import {
  skillRuleMatches,
  webFetchRuleCandidates,
  workflowPermissionContent,
} from './content-checkers.js';

describe('skillRuleMatches', () => {
  it('matches exactly, ignoring a leading slash', () => {
    expect(skillRuleMatches('review', 'review')).toBe(true);
    expect(skillRuleMatches('/review', 'review')).toBe(true);
    expect(skillRuleMatches('review', 'review-pr')).toBe(false);
  });

  // 【補足】'review:*' は 'review' 自身にも一致する（前方一致なので空の残りも含む）。
  it('treats a trailing :* as a prefix', () => {
    expect(skillRuleMatches('review:*', 'review-pr')).toBe(true);
    expect(skillRuleMatches('review:*', 'review')).toBe(true);
    expect(skillRuleMatches('review:*', 'plan')).toBe(false);
  });
});

describe('workflowPermissionContent', () => {
  it('identifies a workflow by name, falling back to its script path', () => {
    expect(workflowPermissionContent({ name: 'nightly' })).toBe('nightly');
    expect(workflowPermissionContent({ scriptPath: '/tmp/w.mjs' })).toBe(
      '/tmp/w.mjs',
    );
    expect(workflowPermissionContent({})).toBeUndefined();
  });
});

describe('webFetchRuleCandidates', () => {
  // 【補足】パスが '/' だけのときはホスト名のみ。パスがあれば「ホスト+パス」も候補に加える。
  it('offers the host, and the host with path when there is one', () => {
    expect(webFetchRuleCandidates('https://docs.example.com/')).toEqual([
      'docs.example.com',
    ]);
    expect(webFetchRuleCandidates('https://docs.example.com/guide')).toEqual([
      'docs.example.com',
      'docs.example.com/guide',
    ]);
  });

  // 【補足】new URL() が例外を投げる文字列は候補なし（空配列）。どのルールにも一致しない。
  it('offers nothing for an unparseable URL', () => {
    expect(webFetchRuleCandidates('not a url')).toEqual([]);
  });
});
