/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessionSearch.ts の純粋関数（React 非依存）の単体テスト。
// - sessionMatchesGitQuery: PR 番号 / PR がクローズする issue 番号 / ブランチ名 / worktree で検索ヒットするか
// - sessionMatchesSource: サイドバーのソースタブ（channel / default など）による絞り込み
// - mergeSessionContentHits: ローカル一致（タイトル等）とデーモンの本文検索ヒットのマージ順・重複排除
// これらは WebShellSidebar.tsx / WorkspaceSection.tsx / use-session-search.ts から使われ、
// 壊れるとサイドバー検索で「出るべきセッションが出ない / 二重に出る」不具合になる。
import { describe, it, expect } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  mergeSessionContentHits,
  sessionMatchesGitQuery,
  sessionMatchesSource,
} from './sessionSearch';

// 【補足】テスト用の DaemonSessionSummary を作るファクトリ。必須項目（sessionId, workspaceCwd）に
// 既定値を入れ、`overrides` で必要な項目だけ上書きする。`Partial<T>` は T の全プロパティを省略可能に
// した型（Java で言えばビルダーに一部だけ値を渡すイメージ）。
function session(
  overrides: Partial<DaemonSessionSummary>,
): DaemonSessionSummary {
  return {
    sessionId: 's-1',
    workspaceCwd: '/repo',
    ...overrides,
  };
}

// 【補足】git 文脈での検索一致判定。query は呼び出し側で小文字化済みという前提でテストしている。
describe('sessionMatchesGitQuery', () => {
  // 【補足】セッションに複数 PR が紐づく場合、どの PR 番号でも、また '#' 付き/無しのどちらでもヒットすること。
  it('matches any bound PR number with and without #', () => {
    const s = session({
      prs: [
        { number: 9500, url: 'https://github.com/o/r/pull/9500' },
        { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      ],
    });
    expect(sessionMatchesGitQuery(s, '9517')).toBe(true);
    expect(sessionMatchesGitQuery(s, '#9517')).toBe(true);
    // Older bindings match too — stacked PRs stay findable.
    // 古い紐づけ（先に紐づいた PR）もヒットする — スタックした PR（stacked PRs）でも検索で見つけられるようにするため。
    expect(sessionMatchesGitQuery(s, '9500')).toBe(true);
    expect(sessionMatchesGitQuery(s, '#9500')).toBe(true);
  });

  // 【補足】PR がクローズする issue の番号でもヒットする。ただし番号は完全一致なので "70" では #7 に当たらない。
  it('matches the number of an issue a bound PR closes', () => {
    const s = session({
      prs: [
        {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          issues: [{ number: 7, url: 'https://github.com/o/r/issues/7' }],
        },
      ],
    });
    expect(sessionMatchesGitQuery(s, '7')).toBe(true);
    expect(sessionMatchesGitQuery(s, '#7')).toBe(true);
    expect(sessionMatchesGitQuery(s, '70')).toBe(false);
  });

  // 【補足】番号は部分一致しない（"951" で #9517 にヒットすると誤ヒットが多すぎるため）。
  it('does not partially match the PR number', () => {
    const s = session({
      prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
    });
    expect(sessionMatchesGitQuery(s, '951')).toBe(false);
  });

  // 【補足】文字列系（ブランチ名・worktree のブランチ名・worktree のスラッグ）は部分一致でヒットする。
  it('matches branch name and worktree branch/slug', () => {
    expect(
      sessionMatchesGitQuery(
        session({ branch: { name: 'feat-x', baseBranch: 'main' } }),
        'feat-x',
      ),
    ).toBe(true);
    expect(
      sessionMatchesGitQuery(
        session({
          worktree: { slug: 'pr-9517', path: '/wt', branch: 'fix-ci' },
        }),
        'fix-ci',
      ),
    ).toBe(true);
    expect(
      sessionMatchesGitQuery(
        session({
          worktree: { slug: 'pr-9517', path: '/wt', branch: 'fix-ci' },
        }),
        'pr-9517',
      ),
    ).toBe(true);
  });

  // 【補足】git 情報を持たないセッションは何にもヒットしない（undefined を安全に扱えているかの確認）。
  it('returns false when nothing matches', () => {
    expect(sessionMatchesGitQuery(session({}), 'anything')).toBe(false);
  });
});

// 【補足】サイドバーのソースタブによる絞り込み。sourceType が未設定（undefined）の旧セッションの扱いが要点。
describe('sessionMatchesSource', () => {
  // 【補足】channel タブには sourceType === 'channel' のセッションだけが出る。
  it('scopes the channel tab to channel-source sessions', () => {
    expect(
      sessionMatchesSource(session({ sourceType: 'channel' }), 'channel'),
    ).toBe(true);
    expect(sessionMatchesSource(session({}), 'channel')).toBe(false);
    expect(
      sessionMatchesSource(session({ sourceType: 'default' }), 'channel'),
    ).toBe(false);
  });

  // 【補足】default タブにはソース不明（旧形式、sourceType 未設定）と 'default' のセッションが出る。
  it('scopes the default tab to unattributed and default-source sessions', () => {
    expect(sessionMatchesSource(session({}), 'default')).toBe(true);
    expect(
      sessionMatchesSource(session({ sourceType: 'default' }), 'default'),
    ).toBe(true);
    expect(
      sessionMatchesSource(session({ sourceType: 'channel' }), 'default'),
    ).toBe(false);
  });

  // 【補足】Qwen Live のタスク（sourceType 'qwen-live'）は default タブ側に含め、channel タブには出さない。
  // 最後の expect は、判定のために sourceType 自体を書き換えていない（元データを壊さない）ことの確認。
  it('includes Qwen Live tasks without treating them as channels', () => {
    const task = session({ sourceType: 'qwen-live' });
    expect(sessionMatchesSource(task, 'default')).toBe(true);
    expect(sessionMatchesSource(task, 'channel')).toBe(false);
    expect(task.sourceType).toBe('qwen-live');
  });

  // 【補足】フィルタ未指定（undefined）なら全セッションを表示する。
  it('lists everything without an active filter', () => {
    expect(
      sessionMatchesSource(session({ sourceType: 'channel' }), undefined),
    ).toBe(true);
    expect(sessionMatchesSource(session({}), undefined)).toBe(true);
  });
});

// 【補足】ローカル一致と、デーモン側の本文（トランスクリプト）検索ヒットをマージする関数のテスト。
// 引数の順序は (scopedSessions=読み込み済みカタログ, localMatches=ローカル一致, hits=本文ヒット, source, mapSession?)。
// カタログに無いヒットを "ghost"（幽霊）ヒットと呼んでいる。
describe('mergeSessionContentHits', () => {
  // 【補足】本文検索ヒット 1 件（セッション + 抜粋 snippet）を作るヘルパー。
  function hit(
    sessionId: string,
    overrides: Partial<DaemonSessionSummary> = {},
  ): { session: DaemonSessionSummary; snippet: string } {
    return {
      session: session({ sessionId, ...overrides }),
      snippet: `hit for ${sessionId}`,
    };
  }

  // 【補足】ヒットが 0 件ならローカル一致をそのまま返す（早期リターン経路）。
  it('returns the local matches unchanged when there are no hits', () => {
    const local = [session({ sessionId: 'a' })];
    expect(mergeSessionContentHits([], local, new Map(), undefined)).toEqual(
      local,
    );
  });

  // 【補足】ghost ヒットはローカル一致の後ろに、サーバーが返した順（Map の挿入順）で追加される。
  it('appends ghost hits after local matches in server order', () => {
    const hits = new Map([
      ['g1', hit('g1')],
      ['g2', hit('g2')],
    ]);
    const merged = mergeSessionContentHits(
      [],
      [session({ sessionId: 'a' })],
      hits,
      undefined,
    );
    expect(merged.map((s) => s.sessionId)).toEqual(['a', 'g1', 'g2']);
  });

  // 【補足】カタログにあるセッションがヒットした場合、検索結果側の（古い可能性がある）サマリではなく
  // カタログのエントリ（ライブ状態を持つ）を同一オブジェクトのまま使う。toBe は参照同一性の比較。
  it('keeps the catalog entry for a hit the loaded catalog carries', () => {
    const catalogEntry = session({
      sessionId: 's1',
      displayName: 'live catalog name',
      isPinned: true,
    });
    const merged = mergeSessionContentHits(
      [catalogEntry],
      [],
      new Map([['s1', hit('s1', { displayName: 'stale search name' })]]),
      undefined,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toBe(catalogEntry);
  });

  // 【補足】ローカル一致と本文ヒットの両方に出たセッションは 1 回だけ表示される（重複排除）。
  it('renders a session matched by both paths exactly once', () => {
    const catalogEntry = session({ sessionId: 's1', displayName: 'qdrant' });
    const local = [catalogEntry];
    const merged = mergeSessionContentHits(
      [catalogEntry],
      local,
      new Map([['s1', hit('s1')]]),
      undefined,
    );
    expect(merged).toHaveLength(1);
  });

  // 【補足】ghost ヒットは現在のソースタブ（ここでは channel）の範囲外なら捨てる。
  it('drops ghost hits outside the source scope but keeps scoped ones', () => {
    const hits = new Map([
      ['def', hit('def')],
      ['chan', hit('chan', { sourceType: 'channel' })],
    ]);
    const merged = mergeSessionContentHits([], [], hits, 'channel');
    expect(merged.map((s) => s.sessionId)).toEqual(['chan']);
  });

  // 【補足】ghost ヒットにも mapSession（楽観的ピン留めなどの上書き）が適用されることの確認。
  it('applies the mapSession overlay to ghost hits', () => {
    const merged = mergeSessionContentHits(
      [],
      [],
      new Map([['g1', hit('g1')]]),
      undefined,
      (s) => ({ ...s, isPinned: true }),
    );
    expect(merged[0]?.isPinned).toBe(true);
  });
});
