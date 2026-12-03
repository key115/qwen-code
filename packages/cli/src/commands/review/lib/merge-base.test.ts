/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: merge-base.ts の resolveMergeBase() の単体テスト。
// resolveMergeBase() は ../fetch-pr.ts から呼ばれ、PR の head と base ブランチの共通祖先（merge-base）を
// 求めてレビュー差分の「左側」を決める。Git 操作は GitProbe インターフェースとして注入されるので、
// ここでは実際の Git の代わりに fakeGit() を渡し、候補 ref を試す順序・フォールバック・フェッチ失敗の報告・
// 例外の伝播を検証する。
import { describe, it, expect } from 'vitest';
import { resolveMergeBase, type GitProbe } from './merge-base.js';

/** A git that only knows the refs and merge-bases it is told about. */
// あらかじめ指定した ref と共通祖先だけを認識する Git のテスト用実装。
function fakeGit(opts: {
  fetchOk?: boolean;
  refs?: string[];
  bases?: Record<string, string>;
}): GitProbe & { calls: string[] } {
  // 【補足】calls には呼ばれた操作を順に記録し、テスト側で「どの ref をどの順で調べたか」を検証する。
  // 戻り値の型 `GitProbe & { calls: string[] }` は交差型（intersection type）で、
  // GitProbe の全メンバーに calls を加えた型を表す（Java の「インターフェース実装 + 追加フィールド」に近い）。
  const calls: string[] = [];
  return {
    calls,
    fetch(remote, ref) {
      calls.push(`fetch ${remote} ${ref}`);
      return opts.fetchOk ?? true;
    },
    refExists(ref) {
      calls.push(`refExists ${ref}`);
      return (opts.refs ?? []).includes(ref);
    },
    mergeBase(a, b) {
      calls.push(`mergeBase ${a} ${b}`);
      // 【補足】bases は "a..b" をキーとした共通祖先の表。未登録なら null（共通の履歴なし）を返す。
      return opts.bases?.[`${a}..${b}`] ?? null;
    },
  };
}

describe('resolveMergeBase', () => {
  // 【補足】CI のチェックアウトにはローカルの base ブランチがないので、リモート追跡 ref を最優先することを確認する。
  it('prefers the remote-tracking ref, which is all a CI checkout has', () => {
    const git = fakeGit({
      refs: ['refs/remotes/origin/main', 'origin/main', 'main'],
      bases: { 'refs/remotes/origin/main..pr-head': 'aaa111' },
    });
    const r = resolveMergeBase('origin', 'main', 'pr-head', git);
    expect(r).toEqual({ sha: 'aaa111', baseFetchFailed: false });
    // It never had to consult the local branch.
    // ローカルブランチを参照する必要は一度もなかった。
    expect(git.calls).not.toContain('mergeBase main pr-head');
  });

  // 【補足】追跡 ref がない（オフラインの開発者など）場合、ローカルの base ブランチにフォールバックすることを確認する。
  it('falls back to the local base branch when there is no tracking ref', () => {
    const git = fakeGit({
      refs: ['main'],
      bases: { 'main..pr-head': 'bbb222' },
    });
    expect(resolveMergeBase('origin', 'main', 'pr-head', git).sha).toBe(
      'bbb222',
    );
  });

  it('falls through when the tracking ref exists but has no merge-base', () => {
    // An unrelated history on the remote ref: keep looking rather than give up.
    // リモートの ref に共通の履歴がなければ、ここで諦めず次の候補を調べる。
    const git = fakeGit({
      refs: ['refs/remotes/origin/main', 'origin/main', 'main'],
      bases: { 'main..pr-head': 'ccc333' },
    });
    expect(resolveMergeBase('origin', 'main', 'pr-head', git).sha).toBe(
      'ccc333',
    );
  });

  it('reports a failed fetch while still resolving from the stale local ref', () => {
    // The dangerous case: the base was force-pushed, the fetch failed, and the
    // merge-base now points at the old tip. The report must say so, or the
    // review silently examines a diff nobody wrote.
    // ベースブランチが強制プッシュされ、フェッチが失敗すると、共通祖先が以前の先端を指す場合がある。
    // そのことを報告しなければ、誰も作っていない差分をそれと気付かずにレビューする。
    const git = fakeGit({
      fetchOk: false,
      refs: ['refs/remotes/origin/main'],
      bases: { 'refs/remotes/origin/main..pr-head': 'stale1' },
    });
    expect(resolveMergeBase('origin', 'main', 'pr-head', git)).toEqual({
      sha: 'stale1',
      baseFetchFailed: true,
    });
  });

  // 【補足】候補 ref がどれも存在しなければ sha=null。呼び出し側は差分なしのレポートに劣化させる。
  it('returns null when no candidate ref resolves', () => {
    const git = fakeGit({ refs: [] });
    expect(resolveMergeBase('origin', 'main', 'pr-head', git)).toEqual({
      sha: null,
      baseFetchFailed: false,
    });
  });

  // 【補足】ref は存在するが共通祖先がない（無関係な履歴）場合も sha=null になる。
  it('returns null when a ref resolves but shares no history', () => {
    const git = fakeGit({
      refs: ['refs/remotes/origin/main', 'origin/main', 'main'],
    });
    expect(resolveMergeBase('origin', 'main', 'pr-head', git).sha).toBeNull();
  });

  // 【補足】ref を調べる前に必ずフェッチすることを確認する（古い ref で merge-base を求めないため）。
  it('fetches the base branch before probing any ref', () => {
    const git = fakeGit({ refs: ['refs/remotes/upstream/develop'], bases: {} });
    resolveMergeBase('upstream', 'develop', 'head', git);
    expect(git.calls[0]).toBe('fetch upstream develop');
    expect(git.calls[1]).toBe('refExists refs/remotes/upstream/develop');
  });

  it('propagates a mergeBase throw — a surface failure is not "none"', () => {
    // The caller demotes on this propagation: a catch added HERE would fold
    // a surface failure back into {sha: null} and let the deterministic
    // reason be stamped over an exit that a re-run might fix.
    // 呼び出し側はここから伝播する例外で扱いを切り替える。
    // ここで捕捉して {sha: null} にしてしまうと、再実行で回復する可能性のある失敗に、確定的な終了理由を付けてしまう。
    const git = fakeGit({ refs: ['refs/remotes/origin/main'] });
    git.mergeBase = () => {
      throw new Error('surface unavailable');
    };
    expect(() => resolveMergeBase('origin', 'main', 'pr-head', git)).toThrow(
      'surface unavailable',
    );
  });

  it('never merge-bases through an origin/<name> shadow tag', () => {
    // A tag literally named `origin/main` — a pushable, server-controlled
    // refname a plain clone auto-carries — resolves FIRST for the
    // unqualified name (refs/tags before refs/remotes). The qualified
    // candidate must win so the base is the tracking ref, not the shadow.
    //
    // 日本語
    // `origin/main` という名前そのもののタグ（プッシュ可能でサーバー側が制御でき、通常の clone で自動的に
    // 付いてくる ref 名）は、修飾なしの名前に対して最初に解決される（refs/remotes より refs/tags が先）。
    // base が影のタグではなく追跡 ref になるよう、完全修飾の候補が優先されなければならない。
    // 【補足】fakeGit では 'origin/main' に偽の共通祖先を登録し、それが一度も使われないことを calls で確認する。
    const git = fakeGit({
      refs: ['origin/main', 'refs/remotes/origin/main'],
      bases: {
        'origin/main..pr-head': 'shadow-tag-base',
        'refs/remotes/origin/main..pr-head': 'true-base',
      },
    });
    expect(resolveMergeBase('origin', 'main', 'pr-head', git).sha).toBe(
      'true-base',
    );
    expect(git.calls).not.toContain('mergeBase origin/main pr-head');
  });
});
