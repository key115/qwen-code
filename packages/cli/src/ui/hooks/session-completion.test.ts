/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: session-completion.ts の getSessionSuggestions() のユニットテスト。
// 入力欄で `@session:...` と打ったときに過去セッションを補完候補として出す処理を検証する。
// 実ディスクのセッション一覧は読まず、core の SessionService をモッククラスに差し替えて
// listSessions の戻り値・コンストラクタ引数を制御・観察する。
// 検証観点: 候補への変換、パターン絞り込み、I/O 失敗時の空配列、TTL キャッシュ（cwd / worktreeRoot 単位）。

// 【補足】SessionService の listSessions とコンストラクタ呼び出しを記録するモック。
const mockListSessions = vi.fn();
const mockSessionServiceCtor = vi.fn();

// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られ、下の import より先に適用される。
// 本物のモジュール（orig()）を展開して残しつつ、SessionService だけを差し替える部分モック。
vi.mock('@qwen-code/qwen-code-core', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    SessionService: class {
      constructor(...args: unknown[]) {
        mockSessionServiceCtor(...args);
      }
      listSessions = mockListSessions;
    },
  };
});

import {
  getSessionSuggestions,
  __resetSessionSuggestionCacheForTest,
} from './session-completion.js';

// 【補足】モジュール内のキャッシュはテスト間で共有されるため、毎回テスト専用のリセット関数で消す。
beforeEach(() => {
  mockListSessions.mockReset();
  mockSessionServiceCtor.mockReset();
  __resetSessionSuggestionCacheForTest();
});

describe('getSessionSuggestions', () => {
  // 【補足】一覧の各セッションが label（タイトル）・value（session:<id>）・category を持つ候補になり、
  // listSessions が件数上限 20 と、エージェント由来セッションの除外指定付きで呼ばれることを確認する。
  it('maps sessions to category:session suggestions with @session: values', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          sessionId: 'id-1',
          customTitle: 'Fix auth bug',
          prompt: 'fix auth',
          mtime: 2,
        },
        {
          sessionId: 'id-2',
          customTitle: undefined,
          prompt: 'add tests',
          mtime: 1,
        },
      ],
      hasMore: false,
    });
    const out = await getSessionSuggestions('/proj', '');
    expect(mockListSessions).toHaveBeenCalledWith({
      size: 20,
      excludeSourceTypes: ['agent-host', 'agent'],
    });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      label: 'Fix auth bug',
      value: 'session:id-1',
      category: 'session',
    });
    // falls back to first prompt when no custom title
    // カスタムタイトルがない場合は最初のプロンプトをラベルに使う
    expect(out[1].label).toBe('add tests');
  });

  // 【補足】入力パターン（ここでは 'auth'）がタイトルまたはプロンプトに含まれる候補だけ残ることを確認する。
  it('filters by pattern against title and prompt', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          sessionId: 'id-1',
          customTitle: 'Fix auth bug',
          prompt: 'fix auth',
          mtime: 2,
        },
        {
          sessionId: 'id-2',
          customTitle: undefined,
          prompt: 'add tests',
          mtime: 1,
        },
      ],
      hasMore: false,
    });
    const out = await getSessionSuggestions('/proj', 'auth');
    expect(out).toHaveLength(1);
    expect(out[0].value).toBe('session:id-1');
  });

  // 【補足】ユーザー入力は `session:auth` のように接頭辞付きで来るので、接頭辞を除いてから絞り込むことを確認する。
  it('strips the session: prefix before filtering', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          sessionId: 'id-1',
          customTitle: 'Fix auth bug',
          prompt: 'fix auth',
          mtime: 2,
        },
        {
          sessionId: 'id-2',
          customTitle: undefined,
          prompt: 'add tests',
          mtime: 1,
        },
      ],
      hasMore: false,
    });
    const out = await getSessionSuggestions('/proj', 'session:auth');
    expect(out).toHaveLength(1);
    expect(out[0].value).toBe('session:id-1');
  });

  // 【補足】`session` まで打った途中段階では、絞り込みなし（全件表示）として扱うことを確認する。
  it('treats bare "session" (no colon) as an empty filter', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          sessionId: 'id-1',
          customTitle: 'Fix auth bug',
          prompt: 'fix auth',
          mtime: 2,
        },
        {
          sessionId: 'id-2',
          customTitle: undefined,
          prompt: 'add tests',
          mtime: 1,
        },
      ],
      hasMore: false,
    });
    const out = await getSessionSuggestions('/proj', 'session');
    expect(out).toHaveLength(2);
  });

  // 【補足】ディスク読み込み失敗などで例外が出ても補完 UI を壊さず、空配列を返すことを確認する。
  it('returns [] when listSessions throws (I/O failure)', async () => {
    mockListSessions.mockRejectedValue(new Error('disk gone'));
    const out = await getSessionSuggestions('/proj', '');
    expect(out).toEqual([]);
  });

  // 【補足】第 3 引数は「現在時刻（ミリ秒）」の注入用で、時間を偽装して TTL の挙動を決定的に試せる。
  // TTL 内ならパターンが変わってもディスク一覧は再取得せず、キャッシュに対して絞り込みだけやり直す。
  it('caches the listing within the TTL (no re-list on pattern change)', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          sessionId: 'id-1',
          customTitle: 'Fix auth bug',
          prompt: 'fix auth',
          mtime: 2,
        },
        {
          sessionId: 'id-2',
          customTitle: undefined,
          prompt: 'add tests',
          mtime: 1,
        },
      ],
      hasMore: false,
    });
    // Three keystrokes within the TTL window; filtering still applies each time.
    // TTL 期間内に 3 回キー入力した想定。絞り込みは毎回適用される。
    const a = await getSessionSuggestions('/proj', '', 1000);
    const b = await getSessionSuggestions('/proj', 'auth', 1500);
    const c = await getSessionSuggestions('/proj', 'tests', 2000);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(1);
    expect(b[0].value).toBe('session:id-1');
    expect(c).toHaveLength(1);
    expect(c[0].value).toBe('session:id-2');
    // Listed from disk only ONCE despite three calls.
    // 3 回呼んでもディスクからの一覧取得は 1 回だけ。
    expect(mockListSessions).toHaveBeenCalledTimes(1);
  });

  // 【補足】TTL を過ぎた時刻で呼ぶと、再度ディスクから一覧を取得することを確認する。
  it('re-lists after the TTL expires', async () => {
    mockListSessions.mockResolvedValue({ items: [], hasMore: false });
    await getSessionSuggestions('/proj', '', 1000);
    await getSessionSuggestions('/proj', '', 1000 + 10_000); // well past TTL （TTL を十分に過ぎた時刻）
    expect(mockListSessions).toHaveBeenCalledTimes(2);
  });

  // 【補足】キャッシュのキーは cwd（プロジェクトディレクトリ）単位。別プロジェクトでは別に取得する。
  it('caches per cwd (different project re-lists)', async () => {
    mockListSessions.mockResolvedValue({ items: [], hasMore: false });
    await getSessionSuggestions('/proj-a', '', 1000);
    await getSessionSuggestions('/proj-b', '', 1000);
    expect(mockListSessions).toHaveBeenCalledTimes(2);
  });

  // 【補足】第 4 引数 worktreeRoot（git worktree の配置先設定）が SessionService のコンストラクタへ渡り、
  // キャッシュキーにも含まれる（同じ cwd でも worktreeRoot が違えば再取得する）ことを確認する。
  // R2-3 はレビュー指摘番号【推測】。
  it('forwards configured worktreeRoot to SessionService and separates cache entries (R2-3)', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          sessionId: 'wt-session-1',
          customTitle: 'Custom WT Session',
          prompt: 'hello',
          mtime: 10,
        },
      ],
      hasMore: false,
    });
    const res = await getSessionSuggestions(
      '/proj',
      'Custom',
      1000,
      '.worktrees',
    );
    expect(res).toHaveLength(1);
    expect(res[0]?.value).toBe('session:wt-session-1');
    expect(mockSessionServiceCtor).toHaveBeenCalledWith('/proj', {
      worktreeRoot: '.worktrees',
    });

    // Different worktreeRoot on the same cwd re-lists rather than returning a stale cache entry.
    // 同じ cwd でも worktreeRoot が異なれば、古いキャッシュを返さずに一覧を取り直す。
    await getSessionSuggestions('/proj', 'Custom', 1100, '.other-wt');
    expect(mockListSessions).toHaveBeenCalledTimes(2);
    expect(mockSessionServiceCtor).toHaveBeenLastCalledWith('/proj', {
      worktreeRoot: '.other-wt',
    });
  });
});
