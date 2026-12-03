/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: search_memory ツール（search-memory.ts の SearchMemoryTool）の単体テスト。
// 検索ロジック本体 executeSearchMemory()（packages/core/src/memory/search-memory.ts）はモック化し、
// ツール側のラッパー責務だけを検証する:
//   1. ツールの公開設定（遅延読み込みしない、出力を切り詰めない）とスキーマの契約
//   2. 同一ターン内の重複リクエスト防止（claim/release）と、失敗・キャンセル時の再試行許可
//   3. 「会話履歴に既に入っている本文」の状態（bodyPresentVersions / bodyCoverage / exhaustedBodyRefs）の
//      並行安全な書き戻し。呼び出し前のスナップショットを複製して executeSearchMemory に渡し、
//      呼び出し後に「この呼び出し自身が追加した分だけ」を共有状態へコミットする仕組みを、
//      失敗・並行呼び出し・途中でのメモリ退避（eviction）といった競合パターンで確認する。
//   4. 画面表示用の要約（returnDisplay）と、旧プロトコル（legacy）時の実行拒否
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { executeSearchMemory } from '../memory/search-memory.js';
import { SearchMemoryTool } from './search-memory.js';

// 【補足】executeSearchMemory だけを vi.fn() に差し替え、それ以外（isRangeCovered など）は本物を使う。
// 各テストで mockImplementationOnce を使い、「実行中に options の Map/Set を書き換える」動作を再現する。
vi.mock('../memory/search-memory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory/search-memory.js')>()),
  executeSearchMemory: vi.fn(),
}));

// 【補足】テスト用の偽 Config。MemoryManager が持つ「ターン/履歴単位の共有状態」を本物の Map/Set で用意する:
//   - bodyPresentVersions: 会話履歴に本文全体が入っている ref → そのファイルのバージョン
//   - bodyCoverage       : ref ごとに、本文のどの文字範囲（ranges）が履歴に入っているか
//   - exhaustedBodyRefs  : 今のターンで読み切った ref
//   - requestSignatures  : 今のターンで実行済み（実行中）のリクエストの署名。claim で登録、release で削除し、
//                          同一リクエストの重複を検出する
// 各ゲッターは毎回同じインスタンスを返すので、テストからツールが書き戻した結果を直接確認できる。
function config(): Config {
  const exhaustedBodyRefs = new Set<string>();
  const bodyPresentVersions = new Map<string, number>();
  const bodyCoverage = new Map();
  const requestSignatures = new Set<string>();
  return {
    getProjectRoot: vi.fn().mockReturnValue('/tmp/project'),
    getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
    getTeamMemoryEnabled: vi.fn().mockReturnValue(false),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getMemoryManager: vi.fn().mockReturnValue({
      getBodyPresentVersionsInHistory: vi
        .fn()
        .mockReturnValue(bodyPresentVersions),
      getBodyCoverageInHistory: vi.fn().mockReturnValue(bodyCoverage),
      getExhaustedBodyRefsForCurrentTurn: vi
        .fn()
        .mockReturnValue(exhaustedBodyRefs),
      claimSearchMemoryRequestForCurrentTurn: vi.fn((signature: string) => {
        if (requestSignatures.has(signature)) return false;
        requestSignatures.add(signature);
        return true;
      }),
      releaseSearchMemoryRequestForCurrentTurn: vi.fn((signature: string) => {
        requestSignatures.delete(signature);
      }),
    }),
  } as unknown as Config;
}

describe('SearchMemoryTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】shouldDefer=false: ToolSearch で探さなくても最初からモデルに見えるツールにする。
  it('is directly visible so the model can pull memory without ToolSearch', () => {
    const tool = new SearchMemoryTool(config());

    expect(tool.shouldDefer).toBe(false);
  });

  // 【補足】出力サイズは executeSearchMemory 側で予算管理済みなので、汎用の出力切り詰めをかけない（JSON が壊れるのを防ぐ）。
  it('keeps its internally budgeted JSON intact', () => {
    expect(new SearchMemoryTool(config()).maxOutputChars).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  // 【補足】キャンセル時の後始末: (1) AbortSignal がそのまま executeSearchMemory に渡る、
  // (2) AbortError で reject される、(3) 実行中に書かれた状態は共有状態にコミットされない、
  // (4) 重複防止の claim が解放され、同じリクエストを再実行しても duplicateRequest にならない。
  it('passes cancellation through and releases the request claim', async () => {
    const mockConfig = config();
    const tool = new SearchMemoryTool(mockConfig);
    const params = { mode: 'search' as const, keywords: ['memory tree'] };
    const controller = new AbortController();
    vi.mocked(executeSearchMemory).mockImplementationOnce(
      async (_params, options) => {
        expect(options.abortSignal).toBe(controller.signal);
        options.bodyPresentVersions?.set('project:one.md', 1);
        options.bodyCoverage?.set('project:one.md', {
          version: 1,
          total: 1,
          ranges: [{ start: 0, end: 1 }],
        });
        options.exhaustedBodyRefs?.add('project:one.md');
        controller.abort();
        options.abortSignal?.throwIfAborted();
        throw new Error('unreachable');
      },
    );

    await expect(
      tool.build(params).execute(controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const memoryManager = mockConfig.getMemoryManager();
    expect(memoryManager.getBodyPresentVersionsInHistory()).toEqual(new Map());
    expect(memoryManager.getBodyCoverageInHistory()).toEqual(new Map());
    expect(memoryManager.getExhaustedBodyRefsForCurrentTurn()).toEqual(
      new Set(),
    );

    vi.mocked(executeSearchMemory).mockResolvedValueOnce({
      mode: 'search',
      sourceStatus: {
        requestedScopes: ['project'],
        searchedScopes: ['project'],
        unavailableScopes: [],
        complete: true,
        incompleteScopes: [],
      },
      results: [],
    });
    const retry = await tool
      .build(params)
      .execute(new AbortController().signal);

    expect(retry.llmContent).not.toContain('duplicateRequest');
    expect(executeSearchMemory).toHaveBeenCalledTimes(2);
  });

  it("does not roll back a concurrent sibling call's recorded body state on failure", async () => {
    const mockConfig = config();
    const tool = new SearchMemoryTool(mockConfig);
    let resolveSibling!: () => void;
    const siblingDone = new Promise<void>((resolve) => {
      resolveSibling = resolve;
    });
    // The failing call starts first and snapshots the shared collections; the
    // sibling call then records its own reads and succeeds; only afterwards
    // does the first call fail.
    // 失敗する呼び出しが先に始まり、共有コレクションのスナップショットを取る。次に兄弟の呼び出しが
    // 自分の読み込みを記録して成功し、その後で初めて最初の呼び出しが失敗する。
    // 【補足】失敗時に「呼び出し前のスナップショット」で共有状態を丸ごと巻き戻すと、兄弟の成功分まで
    // 消えてしまう。それが起きないこと、かつ失敗した呼び出し自身の書き込みはコミットされないことを確認する。
    // siblingDone は 2 つの呼び出しの実行順序を確定させるためのゲート（Promise）。
    vi.mocked(executeSearchMemory)
      .mockImplementationOnce(async (_params, options) => {
        await siblingDone;
        options?.bodyPresentVersions?.set('project:failing.md', 1);
        throw new Error('search failed');
      })
      .mockImplementationOnce(async (_params, options) => {
        options?.bodyCoverage?.set('project:sibling.md', {
          version: 2,
          total: 100,
          ranges: [{ start: 0, end: 100 }],
        });
        options?.bodyPresentVersions?.set('project:sibling.md', 2);
        resolveSibling();
        return {
          mode: 'search',
          sourceStatus: {
            requestedScopes: ['project'],
            searchedScopes: ['project'],
            unavailableScopes: [],
            complete: true,
            incompleteScopes: [],
          },
          results: [],
        };
      });

    const failing = tool
      .build({ mode: 'search' as const, keywords: ['failing call'] })
      .execute(new AbortController().signal);
    const sibling = tool
      .build({ mode: 'search' as const, keywords: ['sibling call'] })
      .execute(new AbortController().signal);

    await expect(failing).rejects.toThrow('search failed');
    await expect(sibling).resolves.toBeDefined();

    const memoryManager = mockConfig.getMemoryManager();
    expect(
      memoryManager.getBodyPresentVersionsInHistory().get('project:sibling.md'),
    ).toBe(2);
    expect(
      memoryManager.getBodyPresentVersionsInHistory().has('project:failing.md'),
    ).toBe(false);
  });

  it("merges a concurrent sibling's committed coverage instead of clobbering it", async () => {
    const mockConfig = config();
    const tool = new SearchMemoryTool(mockConfig);
    const liveCoverage = mockConfig
      .getMemoryManager()
      .getBodyCoverageInHistory();
    liveCoverage.set('project:long.md', {
      version: 7,
      total: 20000,
      ranges: [{ start: 0, end: 8000 }],
    });
    const sourceStatus = {
      requestedScopes: ['project' as const],
      searchedScopes: ['project' as const],
      unavailableScopes: [],
      complete: true,
      incompleteScopes: [],
    };
    let releaseSibling!: () => void;
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    // Call A records a continuation window for the already-covered long ref
    // and commits first; call B snapshotted the same starting coverage,
    // touches a different ref, and commits last. B's write-back must merge,
    // not replay its stale snapshot over A's committed window.
    // 呼び出し A は、すでに一部が履歴にある長い ref の続きの範囲を記録して先にコミットする。呼び出し B は
    // 同じ開始時点のカバレッジのスナップショットを持ち、別の ref に触れて最後にコミットする。
    // B の書き戻しは、古いスナップショットで A のコミット済み範囲を上書きするのではなくマージしなければならない。
    vi.mocked(executeSearchMemory)
      .mockImplementationOnce(async (_params, options) => {
        options?.bodyCoverage?.set('project:long.md', {
          version: 7,
          total: 20000,
          ranges: [
            { start: 0, end: 8000 },
            { start: 8000, end: 16000 },
          ],
        });
        return { mode: 'fetch', sourceStatus, results: [] };
      })
      .mockImplementationOnce(async (_params, options) => {
        options?.bodyCoverage?.set('project:other.md', {
          version: 3,
          total: 100,
          ranges: [{ start: 0, end: 100 }],
        });
        await siblingGate;
        return { mode: 'fetch', sourceStatus, results: [] };
      });

    const callA = tool
      .build({ mode: 'fetch', refs: ['project:long.md'] })
      .execute(new AbortController().signal);
    const callB = tool
      .build({ mode: 'fetch', refs: ['project:other.md'] })
      .execute(new AbortController().signal);

    await callA;
    releaseSibling();
    await callB;

    expect(liveCoverage.get('project:long.md')).toEqual({
      version: 7,
      total: 20000,
      ranges: [
        { start: 0, end: 8000 },
        { start: 8000, end: 16000 },
      ],
    });
    expect(liveCoverage.get('project:other.md')).toEqual({
      version: 3,
      total: 100,
      ranges: [{ start: 0, end: 100 }],
    });
  });

  it('does not resurrect state a mid-call eviction cleared', async () => {
    // Memory-pressure compaction clears the live residency maps while a call
    // is parked inside the executor; the write-back must commit only the
    // entries the call itself wrote, not replay the pre-call snapshot.
    // メモリ逼迫時のコンパクション（compaction）は、呼び出しが executor 内で待機している間に
    // 共有の常駐状態マップを消去する。書き戻しは呼び出し自身が書いたエントリだけをコミットすべきで、
    // 呼び出し前のスナップショットを再生してはならない。
    // 【補足】再生してしまうと、履歴から消えた本文を「まだ履歴にある」と誤認し、モデルに本文を渡さなくなる。
    const mockConfig = config();
    const tool = new SearchMemoryTool(mockConfig);
    const memoryManager = mockConfig.getMemoryManager();
    const liveVersions = memoryManager.getBodyPresentVersionsInHistory();
    const liveCoverage = memoryManager.getBodyCoverageInHistory();
    const liveExhausted = memoryManager.getExhaustedBodyRefsForCurrentTurn();
    liveVersions.set('project:untouched.md', 100);
    liveCoverage.set('project:untouched.md', {
      version: 100,
      total: 500,
      ranges: [{ start: 0, end: 100 }],
    });
    liveExhausted.add('project:untouched.md');
    vi.mocked(executeSearchMemory).mockImplementationOnce(
      async (_params, options) => {
        liveVersions.clear();
        liveCoverage.clear();
        liveExhausted.clear();
        options?.bodyPresentVersions?.set('project:read.md', 200);
        options?.bodyCoverage?.set('project:read.md', {
          version: 200,
          total: 800,
          ranges: [{ start: 0, end: 800 }],
        });
        options?.exhaustedBodyRefs?.add('project:read.md');
        return {
          mode: 'fetch',
          sourceStatus: {
            requestedScopes: ['project'],
            searchedScopes: ['project'],
            unavailableScopes: [],
            complete: true,
            incompleteScopes: [],
          },
          results: [],
        };
      },
    );

    await tool
      .build({ mode: 'fetch', refs: ['project:read.md'] })
      .execute(new AbortController().signal);

    // The call's own writes commit…
    // 呼び出し自身の書き込みはコミットされる…
    expect(liveVersions.get('project:read.md')).toBe(200);
    expect(liveCoverage.get('project:read.md')).toEqual({
      version: 200,
      total: 800,
      ranges: [{ start: 0, end: 800 }],
    });
    expect(liveExhausted.has('project:read.md')).toBe(true);
    // …but the untouched pre-call entries stay evicted.
    // …しかし触れていない呼び出し前のエントリは退避されたままになる。
    expect(liveVersions.has('project:untouched.md')).toBe(false);
    expect(liveCoverage.has('project:untouched.md')).toBe(false);
    expect(liveExhausted.has('project:untouched.md')).toBe(false);
  });

  it('commits only the ranges a touched ref added after a mid-call eviction', async () => {
    // The call's coverage clone inherits the pre-call ranges; when compaction
    // evicts the live entry mid-call, writing the whole clone back would
    // resurrect coverage for a body compaction removed — later fetches would
    // report it alreadyAvailable with no content.
    // 呼び出し用に複製したカバレッジは呼び出し前の範囲を引き継ぐ。コンパクションが呼び出し途中で共有エントリを
    // 退避した場合、複製全体を書き戻すと、コンパクションが消した本文のカバレッジを復活させてしまう —
    // その後の fetch は内容なしで alreadyAvailable（既に取得済み）と報告してしまう。
    // 【補足】期待値: 新しく読んだ [16000, 24000) だけがコミットされ、読み切り（exhausted）の印も付かない。
    const mockConfig = config();
    const tool = new SearchMemoryTool(mockConfig);
    const memoryManager = mockConfig.getMemoryManager();
    const liveCoverage = memoryManager.getBodyCoverageInHistory();
    liveCoverage.set('project:long.md', {
      version: 7,
      total: 30000,
      ranges: [
        { start: 0, end: 8000 },
        { start: 8000, end: 16000 },
      ],
    });
    vi.mocked(executeSearchMemory).mockImplementationOnce(
      async (_params, options) => {
        memoryManager.getBodyPresentVersionsInHistory().clear();
        liveCoverage.clear();
        // readContentResult pushes the call's new window onto the cloned
        // pre-call entry, so the call map carries prior and newly read ranges.
        // readContentResult は呼び出しの新しい範囲を、複製された呼び出し前のエントリに追加するので、
        // 呼び出し側のマップには以前の範囲と新たに読んだ範囲の両方が入る。
        options?.bodyCoverage?.set('project:long.md', {
          version: 7,
          total: 30000,
          ranges: [
            { start: 0, end: 8000 },
            { start: 8000, end: 16000 },
            { start: 16000, end: 24000 },
          ],
        });
        options?.exhaustedBodyRefs?.add('project:long.md');
        return {
          mode: 'fetch',
          sourceStatus: {
            requestedScopes: ['project'],
            searchedScopes: ['project'],
            unavailableScopes: [],
            complete: true,
            incompleteScopes: [],
          },
          results: [],
        };
      },
    );

    await tool
      .build({ mode: 'fetch', refs: ['project:long.md'] })
      .execute(new AbortController().signal);

    expect(liveCoverage.get('project:long.md')).toEqual({
      version: 7,
      total: 30000,
      ranges: [{ start: 16000, end: 24000 }],
    });
    expect(
      memoryManager.getExhaustedBodyRefsForCurrentTurn().has('project:long.md'),
    ).toBe(false);
  });

  it('does not commit a full-presence claim built on evicted coverage', async () => {
    // The call's versions clone inherits no entry, so readContentResult
    // commits one when its merged (cloned) coverage reaches the body total —
    // but the live coverage it inherited was evicted mid-call, so the
    // surviving ranges no longer span the body and the claim must not commit.
    // 呼び出し用に複製したバージョン表はエントリを持たないので、readContentResult はマージ後の（複製された）
    // カバレッジが本文全長に達した時点で「全体が履歴にある」というエントリをコミットしようとする。
    // しかし引き継いだ共有カバレッジは途中で退避されたので、残った範囲はもう本文全体を覆っておらず、
    // その主張（claim）はコミットしてはならない。
    const mockConfig = config();
    const tool = new SearchMemoryTool(mockConfig);
    const memoryManager = mockConfig.getMemoryManager();
    const liveVersions = memoryManager.getBodyPresentVersionsInHistory();
    const liveCoverage = memoryManager.getBodyCoverageInHistory();
    liveCoverage.set('project:long.md', {
      version: 7,
      total: 20000,
      ranges: [{ start: 0, end: 8000 }],
    });
    vi.mocked(executeSearchMemory).mockImplementationOnce(
      async (_params, options) => {
        liveVersions.clear();
        liveCoverage.clear();
        // What readContentResult writes after fetching the continuation
        // window: the inherited range plus the new one, and the resulting
        // full-presence claim on the call's clones.
        // 続きの範囲を取得した後に readContentResult が書き込む内容: 引き継いだ範囲と新しい範囲、
        // そしてその結果としての、呼び出し側複製への「全体が履歴にある」という主張。
        options?.bodyCoverage?.set('project:long.md', {
          version: 7,
          total: 20000,
          ranges: [
            { start: 0, end: 8000 },
            { start: 8000, end: 20000 },
          ],
        });
        options?.bodyPresentVersions?.set('project:long.md', 7);
        return {
          mode: 'fetch',
          sourceStatus: {
            requestedScopes: ['project'],
            searchedScopes: ['project'],
            unavailableScopes: [],
            complete: true,
            incompleteScopes: [],
          },
          results: [],
        };
      },
    );

    await tool
      .build({ mode: 'fetch', refs: ['project:long.md'] })
      .execute(new AbortController().signal);

    expect(liveCoverage.get('project:long.md')).toEqual({
      version: 7,
      total: 20000,
      ranges: [{ start: 8000, end: 20000 }],
    });
    // The merged coverage does not span 0..20000, so the full-presence claim
    // must not commit: the next fetch re-reads the body instead of reporting
    // alreadyAvailable with no content.
    // マージ後のカバレッジは 0..20000 を覆わないので、全体存在の主張はコミットしてはならない:
    // 次の fetch は内容なしで alreadyAvailable と報告するのではなく、本文を読み直す。
    expect(liveVersions.has('project:long.md')).toBe(false);
  });

  it('does not resurrect evicted ranges through the same-version union branch', async () => {
    // Call A snapshots live coverage, parks; memory-pressure eviction clears
    // the live maps; sibling B commits a different window at the SAME file
    // version; A then commits its clone. A's inherited (already-evicted)
    // window must not be unioned back into live state — only the window A
    // itself added may merge.
    // 呼び出し A が共有カバレッジのスナップショットを取って待機する。メモリ逼迫による退避で共有マップが消去され、
    // 兄弟の B が「同じファイルバージョン」で別の範囲をコミットする。その後 A が自分の複製をコミットする。
    // A が引き継いだ（既に退避された）範囲を共有状態に和集合（union）で戻してはならず、
    // A 自身が追加した範囲だけがマージされてよい。
    // 【補足】「同じバージョンなら範囲を和集合する」という分岐が、退避済み範囲を復活させる抜け道にならないかの確認。
    const mockConfig = config();
    const tool = new SearchMemoryTool(mockConfig);
    const memoryManager = mockConfig.getMemoryManager();
    const liveCoverage = memoryManager.getBodyCoverageInHistory();
    liveCoverage.set('project:long.md', {
      version: 7,
      total: 20000,
      ranges: [{ start: 0, end: 8000 }],
    });
    const sourceStatus = {
      requestedScopes: ['project' as const],
      searchedScopes: ['project' as const],
      unavailableScopes: [],
      complete: true,
      incompleteScopes: [],
    };
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    vi.mocked(executeSearchMemory)
      .mockImplementationOnce(async (_params, options) => {
        await gateA;
        options?.bodyCoverage?.set('project:long.md', {
          version: 7,
          total: 20000,
          ranges: [
            { start: 0, end: 8000 },
            { start: 8000, end: 16000 },
          ],
        });
        options?.bodyPresentVersions?.set('project:long.md', 7);
        return { mode: 'fetch', sourceStatus, results: [] };
      })
      .mockImplementationOnce(async (_params, options) => {
        memoryManager.getBodyPresentVersionsInHistory().clear();
        liveCoverage.clear();
        options?.bodyCoverage?.set('project:long.md', {
          version: 7,
          total: 20000,
          ranges: [{ start: 16000, end: 20000 }],
        });
        return { mode: 'fetch', sourceStatus, results: [] };
      });

    const callA = tool
      .build({ mode: 'fetch', refs: ['project:long.md'] })
      .execute(new AbortController().signal);
    const callB = tool
      .build({ mode: 'fetch', refs: ['project:long.md'] })
      .execute(new AbortController().signal);
    await callB;
    releaseA();
    await callA;

    // Live coverage is exactly the post-eviction windows: B's committed
    // window plus the one A itself added — never the evicted [0,8000].
    // 共有カバレッジは、退避後の範囲ちょうどになる: B がコミットした範囲と A 自身が追加した範囲 —
    // 退避された [0,8000] は決して含まれない。
    expect(liveCoverage.get('project:long.md')).toEqual({
      version: 7,
      total: 20000,
      ranges: [
        { start: 8000, end: 16000 },
        { start: 16000, end: 20000 },
      ],
    });
    // The merged coverage does not span 0..20000, so A's full-presence
    // claim must not commit either.
    // マージ後のカバレッジは 0..20000 を覆わないので、A の全体存在の主張もコミットしてはならない。
    expect(
      memoryManager.getBodyPresentVersionsInHistory().has('project:long.md'),
    ).toBe(false);
  });

  it('counts the router categories for a bare explore call', async () => {
    // `{mode:'explore'}` with no branches returns the category router and an
    // empty branches array; the transcript line must count the router, not
    // report zero categories for a call that returned the whole tree.
    // branches 指定なしの `{mode:'explore'}` は、カテゴリのルーター（一覧）と空の branches 配列を返す。
    // トランスクリプトの表示行はルーターを数えるべきで、ツリー全体を返した呼び出しを「0 カテゴリ」と報告してはならない。
    const tool = new SearchMemoryTool(config());
    vi.mocked(executeSearchMemory).mockResolvedValue({
      mode: 'explore',
      sourceStatus: {
        requestedScopes: ['project'],
        searchedScopes: ['project'],
        unavailableScopes: [],
        complete: true,
        incompleteScopes: [],
      },
      router: [
        {
          category: 'tech_stack',
          total: 3,
          keywords: [],
          hiddenKeywordCount: 0,
        },
      ],
      branches: [],
    });

    const result = await tool
      .build({ mode: 'explore' })
      .execute(new AbortController().signal);

    expect(result.returnDisplay).toBe('Listed 1 memory categories (3 entries)');
  });

  // 【補足】画面表示（returnDisplay）は短い要約にし、完全な JSON はモデル向けの llmContent にだけ入れる。
  it('summarizes the result for display instead of dumping the full JSON', async () => {
    const tool = new SearchMemoryTool(config());
    vi.mocked(executeSearchMemory).mockResolvedValue({
      mode: 'fetch',
      sourceStatus: {
        requestedScopes: ['project'],
        searchedScopes: ['project'],
        unavailableScopes: [],
        complete: true,
        incompleteScopes: [],
      },
      results: [
        {
          ref: 'project:long.md',
          version: 9,
          content: 'x'.repeat(5000),
          truncated: false,
        },
      ],
    });

    const result = await tool
      .build({ mode: 'fetch', refs: ['project:long.md'] })
      .execute(new AbortController().signal);

    expect(result.returnDisplay).toBe('Fetched 1 memory body, 5,000 chars');
    expect(result.llmContent).toContain('"ref": "project:long.md"');
  });

  // 【補足】メモリ想起モードが legacy（旧プロトコル）のときは、このツールの呼び出し
  // （過去の履歴に残っていた古い呼び出しなど）を execution_denied で拒否し、検索自体を実行しない。
  it('rejects stale historical calls while the legacy protocol is active', async () => {
    const mockConfig = config();
    vi.mocked(mockConfig.getMemoryRecallMode).mockReturnValue('legacy');
    const result = await new SearchMemoryTool(mockConfig)
      .build({ mode: 'fetch', refs: ['project:reference/legacy.md'] })
      .execute(new AbortController().signal);

    expect(result.error?.type).toBe('execution_denied');
    expect(result.llmContent).toContain('legacy memory protocol');
    expect(executeSearchMemory).not.toHaveBeenCalled();
  });

  // 【補足】ツール説明とパラメータ説明に必要な指示文が含まれ、かつスキーマ全体が 2,600 文字以内に
  // 収まっていること（ツール定義は毎リクエストでモデルに送られるので、トークンを節約するため）。
  it('keeps the compact mode-selection and body-window contract', () => {
    const schema = new SearchMemoryTool(config()).schema;
    const parameters = schema.parametersJsonSchema as {
      properties: Record<string, { description?: string }>;
    };

    expect(schema.description).toContain('visible memory metadata');
    expect(schema.description).toContain('Fetch exact refs');
    expect(schema.description).toContain('search terms or phrases');
    expect(schema.description).toContain('explore categories');
    expect(schema.description).toContain('returned ref and cursor');
    expect(parameters.properties['refs']?.description).toContain(
      'project:project/compaction-pipeline.md',
    );
    expect(parameters.properties['branches']?.description).toContain('explore');
    expect(parameters.properties['cursor']?.description).toContain(
      'fetch only',
    );
    expect(parameters.properties['categories']?.description).toContain(
      'search',
    );
    expect(JSON.stringify(schema).length).toBeLessThanOrEqual(2_600);
  });

  // 【補足】カテゴリは固定の列挙値（enum）で、search の絞り込みと explore の branches で同じ一覧を使う。
  // 'user' のような内部専用の値は含めない。
  it('exposes fixed category enums for search filters and explore branches', () => {
    const schema = new SearchMemoryTool(config()).schema;
    const parameters = schema.parametersJsonSchema as {
      properties: {
        keywords: { maxItems: number };
        categories: { items: { enum: string[] } };
        branches: { items: { properties: { category: { enum: string[] } } } };
      };
    };

    expect(parameters.properties.keywords.maxItems).toBe(5);
    expect(parameters.properties.categories.items.enum).toContain(
      'testing_standard',
    );
    expect(parameters.properties.categories.items.enum).toContain(
      'uncategorized',
    );
    expect(parameters.properties.categories.items.enum).not.toContain('user');
    expect(
      parameters.properties.branches.items.properties.category.enum,
    ).toEqual(parameters.properties.categories.items.enum);
  });

  // 【補足】mode ごとに使えるフィールドが違う（判別共用体＝discriminated union のような検証）。
  // 空配列・上限超過・他モード用フィールドの混入をそれぞれ分かりやすいメッセージで拒否する。
  // `as unknown as Parameters<...>[0]` は、型上は渡せない不正な入力をあえて渡すための二段キャスト。
  it('validates mode-specific required fields', () => {
    const tool = new SearchMemoryTool(config());

    expect(tool.validateToolParams({ mode: 'fetch', refs: [] })).toContain(
      'must NOT have fewer than 1 items',
    );
    expect(tool.validateToolParams({ mode: 'search', keywords: [] })).toContain(
      'must NOT have fewer than 1 items',
    );
    expect(
      tool.validateToolParams({
        mode: 'search',
        keywords: ['memory'],
        scopes: [],
      }),
    ).toContain('must NOT have fewer than 1 items');
    expect(
      tool.validateToolParams({
        mode: 'search',
        keywords: ['memory'],
        categories: [],
      }),
    ).toContain('must NOT have fewer than 1 items');
    expect(
      tool.validateToolParams({
        mode: 'search',
        keywords: ['memory'],
        limit: 20,
      }),
    ).toContain('must be <= 5');
    expect(
      tool.validateToolParams({
        mode: 'explore',
        categories: ['task_summary'],
      } as unknown as Parameters<SearchMemoryTool['validateToolParams']>[0]),
    ).toBe('explore accepts scopes, branches, and limitPerBranch.');
    expect(
      tool.validateToolParams({
        mode: 'search',
        keywords: ['memory'],
        branches: [{ category: 'task_summary' }],
      } as unknown as Parameters<SearchMemoryTool['validateToolParams']>[0]),
    ).toBe('search accepts keywords, scopes, categories, and limit.');
    expect(
      tool.validateToolParams({
        mode: 'search',
        query: 'memory',
        keywords: ['memory'],
      } as unknown as Parameters<SearchMemoryTool['validateToolParams']>[0]),
    ).toContain('must NOT have additional properties');
    expect(
      tool.validateToolParams({
        mode: 'fetch',
        refs: ['project:project/memory.md'],
        scopes: ['project'],
      } as unknown as Parameters<SearchMemoryTool['validateToolParams']>[0]),
    ).toBe('fetch only accepts refs and optional cursor.');
    expect(
      tool.validateToolParams({
        mode: 'search',
        keywords: ['memory'],
        limitPerBranch: 3,
      } as unknown as Parameters<SearchMemoryTool['validateToolParams']>[0]),
    ).toBe('search accepts keywords, scopes, categories, and limit.');
    expect(tool.validateToolParams({ mode: 'explore' })).toBeNull();
  });

  // 【補足】executeSearchMemory に渡すオプションが Config から正しく組み立てられること
  // （プロジェクトルート、信頼済みフォルダか、チームメモリ有効か、共有状態の複製、完了時コールバック）。
  it('executes with project trust and team-memory visibility from config', async () => {
    const mockConfig = config();
    vi.mocked(executeSearchMemory).mockResolvedValue({
      mode: 'explore',
      sourceStatus: {
        requestedScopes: ['project'],
        searchedScopes: ['project'],
        unavailableScopes: [],
        complete: true,
        incompleteScopes: [],
      },
      branches: [],
      router: [],
    });

    const result = await new SearchMemoryTool(mockConfig)
      .build({ mode: 'explore' })
      .execute(new AbortController().signal);

    expect(executeSearchMemory).toHaveBeenCalledWith(
      { mode: 'explore' },
      {
        projectRoot: '/tmp/project',
        abortSignal: expect.any(AbortSignal),
        teamMemoryEnabled: false,
        trustedProject: true,
        bodyPresentVersions: expect.any(Map),
        bodyCoverage: expect.any(Map),
        exhaustedBodyRefs: expect.any(Set),
        onComplete: expect.any(Function),
      },
    );
    expect(result.llmContent).toContain('"mode": "explore"');
  });

  // 【補足】同じターンで同一の search を繰り返した場合、2 回目は実行せず duplicateRequest: true を返し、
  // 前回の結果を使うよう促す（モデルが同じ検索をループするのを防ぐ）。
  it('rejects an identical request repeated in the same turn', async () => {
    const mockConfig = config();
    vi.mocked(executeSearchMemory).mockResolvedValue({
      mode: 'search',
      sourceStatus: {
        requestedScopes: ['project'],
        searchedScopes: ['project'],
        unavailableScopes: [],
        complete: true,
        incompleteScopes: [],
      },
      results: [],
    });
    const tool = new SearchMemoryTool(mockConfig);
    const params = { mode: 'search' as const, keywords: ['memory selector'] };

    await tool.build(params).execute(new AbortController().signal);
    const duplicate = await tool
      .build(params)
      .execute(new AbortController().signal);

    expect(executeSearchMemory).toHaveBeenCalledTimes(1);
    expect(duplicate.llmContent).toContain('"duplicateRequest": true');
    expect(duplicate.llmContent).toContain('previous result');
  });

  // 【補足】1 回目がまだ実行中（失敗する可能性がある）の間に重複が来た場合、「既に実行済み」とは言わず、
  // 「失敗したら再試行して」と案内する。1 回目の Promise は reject を外から呼べるように保持している。
  it('does not promise a previous result while an identical request can still fail', async () => {
    const tool = new SearchMemoryTool(config());
    let rejectPending!: (error: Error) => void;
    vi.mocked(executeSearchMemory).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPending = reject;
        }),
    );
    const params = { mode: 'search' as const, keywords: ['memory selector'] };
    const first = tool
      .build(params)
      .execute(new AbortController().signal)
      .catch((error: unknown) => error);
    const duplicate = await tool
      .build(params)
      .execute(new AbortController().signal);
    rejectPending(new Error('search failed'));
    expect(await first).toMatchObject({ message: 'search failed' });
    expect(duplicate.llmContent).toContain('if it failed, retry');
    expect(duplicate.llmContent).not.toContain('already ran');
  });

  // 【補足】fetch は重複判定の対象外。同じ ref の再 fetch は executeSearchMemory 側で
  // ファイルバージョンを見て「既に取得済み」かどうかを判断するため、毎回実行させる。
  it('lets repeated fetches reach version-aware body handling', async () => {
    const mockConfig = config();
    vi.mocked(executeSearchMemory).mockResolvedValue({
      mode: 'fetch',
      sourceStatus: {
        requestedScopes: ['project'],
        searchedScopes: ['project'],
        unavailableScopes: [],
        complete: true,
        incompleteScopes: [],
      },
      results: [],
    });
    const tool = new SearchMemoryTool(mockConfig);
    const params = {
      mode: 'fetch' as const,
      refs: ['project:project/tree.md'],
    };

    await tool.build(params).execute(new AbortController().signal);
    await tool.build(params).execute(new AbortController().signal);

    expect(executeSearchMemory).toHaveBeenCalledTimes(2);
  });

  // 【補足】実行が例外で失敗したら claim を解放するので、同じリクエストを再試行できる。
  it('allows retrying an identical request after execution fails', async () => {
    const mockConfig = config();
    vi.mocked(executeSearchMemory)
      .mockRejectedValueOnce(new Error('transient root failure'))
      .mockResolvedValueOnce({
        mode: 'explore',
        sourceStatus: {
          requestedScopes: ['project'],
          searchedScopes: ['project'],
          unavailableScopes: [],
          complete: true,
          incompleteScopes: [],
        },
        branches: [],
        router: [],
      });
    const tool = new SearchMemoryTool(mockConfig);
    const params = { mode: 'explore' as const };

    await expect(
      tool.build(params).execute(new AbortController().signal),
    ).rejects.toThrow('transient root failure');
    const retry = await tool
      .build(params)
      .execute(new AbortController().signal);

    expect(executeSearchMemory).toHaveBeenCalledTimes(2);
    expect(retry.llmContent).toContain('"mode": "explore"');
  });
});
