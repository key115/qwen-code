/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionTurnIndexPage,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  createConversationSearchSnippet,
  createDaemonTurnNavigationStore,
  type DaemonTurnNavigationClient,
} from './turn-navigation-store';

// 【補足】このファイルの役割: turn-navigation-store.ts の「会話検索」機能のテスト。
// 対象 API:
//   - scanConversation(query, options): 会話全体（過去の永続化済みトランスクリプト＋ライブウィンドウ）を
//     先頭から順に読み、一致したメッセージ（ヒット）と件数を返す。components/ConversationSearch.tsx から使われる
//   - resolveMessageRecord(recordId, request): 永続化レコード ID から、そのメッセージのヒット情報を得る
//   - locateViewportSearchHit(hit, request, releaseAnchor): ヒットを画面上の位置（live = 直近のメモリ上の会話 /
//     historical = 過去ページとして読み込んだ履歴）に解決し、選択状態にする
//   - createConversationSearchSnippet: 一致箇所の前後を切り出したスニペット生成
// 用語:
//   - ターン（turn）: ユーザー発言 1 つと、それに対する応答のまとまり。ordinal は 0 始まりの通し番号
//   - ターンインデックス: daemon が返すターン一覧（getTurnIndexPage）。snapshot は「その時点で固定した版」の ID
//   - レコード ID（sourceRecordIds）: daemon が永続化したメッセージの ID。ライブ側でまだ永続化されていない
//     ブロックは持たない（undefined や []）
//   - promptId: 1 回のプロンプト送信の ID。永続化前のライブブロックと履歴を対応づける手がかりになる
// 重要な性質: 同じ文のメッセージを重複して数えない／取り違えない、途中で要求が古くなったら中止する、
// 不完全なデータで「完了」と言わない（fail closed）、ページ読み込み予算（maxHistoricalPages）を守る。

// 【補足】テスト用の共通セットアップ。2 ターン（u1: realtime、u2: scheduled）の会話を作る:
//   - first  = ターン 0 のページ: [u1 ユーザー 'First prompt', a1 アシスタント 'An older MATCH answer']
//   - second = ターン 1 のページ: [u2 ユーザー 'Second match prompt', a2 アシスタント 'Newest answer']
// client は daemon 通信を模したスタブ:
//   - getTurnIndexPage: 常に 2 ターンのインデックスを返す（start 指定時に snapshot が無ければ本物同様にエラー）
//   - getTranscriptPage: cursor 無しなら first（続きあり、nextCursor 'second'）、cursor ありなら second を返す。
//     イベントの data にブロックをそのまま入れておき、materializeTranscriptEvents で取り出すだけにしている
//   - materializeTranscriptEvents: 本来はイベント列を UI ブロックへ変換する処理。ここでは data を取り出し、
//     除外済みレコード（excluded）を落とすだけの簡易版
// maxHistoricalPages は「過去ページを同時に保持できる枚数」の上限。1 にすると窓が満杯になる状況を作れる。
// 各テストは返された first/second/turns を書き換えてからストアを使うことで、状況を作り分ける
// （fixture 内のクロージャが同じ配列を参照しているため、後からの変更がスタブの応答に反映される）。
function fixture(maxHistoricalPages = 2) {
  const turns: DaemonSessionTurnIndexPage = {
    v: 1,
    sessionId: 'session',
    snapshot: 'frozen',
    totalTurns: 2,
    start: 0,
    turns: [
      { ordinal: 0, turnId: 'u1', kind: 'realtime', label: 'first' },
      { ordinal: 1, turnId: 'u2', kind: 'scheduled', label: 'second' },
    ],
  };
  const block = (
    id: string,
    role: 'user' | 'assistant',
    text: string,
  ): DaemonTranscriptBlock => ({
    id,
    kind: role,
    text,
    sourceRecordIds: [id],
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  });
  const first = [
    block('u1', 'user', 'First prompt'),
    block('a1', 'assistant', 'An older MATCH answer'),
  ];
  const second = [
    block('u2', 'user', 'Second match prompt'),
    block('a2', 'assistant', 'Newest answer'),
  ];
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTurnIndexPage: vi.fn(async (options) => {
      if (options.start !== undefined && !options.snapshot)
        throw new Error('`start` requires `snapshot`');
      return turns;
    }),
    getTranscriptPage: vi.fn(async (options) => ({
      v: 1,
      sessionId: 'session',
      events: (options.cursor ? second : first).map((item) => ({
        v: 1,
        type: 'test',
        data: item,
      })),
      hasMore: !options.cursor,
      ...(options.cursor ? {} : { nextCursor: 'second' }),
      targetRecordId: 'u1',
    })),
    materializeTranscriptEvents: (events, nextOrdinal, excluded) => {
      const blocks = events
        .map((event) => event.data as DaemonTranscriptBlock)
        .filter((item) => !excluded.has(item.sourceRecordIds![0]!));
      return {
        blocks,
        nextBlockOrdinal: nextOrdinal + blocks.length,
        encounteredRecordIds: blocks.flatMap(
          (item) => item.sourceRecordIds ?? [],
        ),
      };
    },
  };
  const store = createDaemonTurnNavigationStore({ maxHistoricalPages });
  store.configure({ sessionId: 'session', supported: true, client });
  return { store, client, first, second, turns };
}

// 【補足】configure 後、ストアが初期インデックスを読み終えて mode が 'ready' になるまで待つ。
// vi.waitFor は条件が満たされるまでコールバックを繰り返し実行する（タイムアウトあり）。
async function ready(
  store: ReturnType<typeof createDaemonTurnNavigationStore>,
) {
  await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
}

describe('conversation search', () => {
  // 【補足】過去ページの上限 1 枚（fixture(1)）で、ユーザーがターン 0 のページを読んでいる（'reader' アンカーで固定）
  // 状態から、ターン 1 の a2 へ検索ジャンプするケース。
  //   - 通常の方式では窓が満杯になるので、目的レコードを含むページを直接取得する方式に切り替わる
  //   - その際、読んでいたページのアンカーを外すコールバック release がちょうど 1 回呼ばれる
  //   - 結果は historical で、保持ページは a2 だけを含む 1 枚に置き換わる（u2 だけのページは捨てる）
  //   - 古い側はまだ読み込める（older が 'loadable'）状態で、エラーは残らない
  it('streams the exact target page before replacing a full pinned reading window', async () => {
    const { store, client, second } = fixture(1);
    await ready(store);
    const hit = (
      await store.scanConversation('Newest answer', { isCurrent: () => true })
    ).hits[0]!;
    const original = await store.locateOrdinal(0);
    store.setViewportAnchor('reader', original.pageId);
    vi.mocked(client.getTranscriptPage).mockImplementation(async (options) => ({
      v: 1,
      sessionId: 'session',
      targetRecordId: 'u2',
      events: (options.cursor ? [second[1]!] : [second[0]!]).map((data) => ({
        v: 1,
        type: 'test',
        data,
      })),
      hasMore: !options.cursor,
      ...(options.cursor ? {} : { nextCursor: 'target-page' }),
    }));
    const release = vi.fn(() => store.setViewportAnchor('reader'));
    const located = await store.locateViewportSearchHit(
      hit,
      { isCurrent: () => true },
      release,
    );
    expect(release).toHaveBeenCalledOnce();
    expect(located.view).toBe('historical');
    const page = store.getViewportSnapshot().pages.get(located.pageId!)!;
    expect(
      page.blocks.find((block) => block.id === located.blockId)
        ?.sourceRecordIds,
    ).toEqual(['a2']);
    expect([...page.recordIds]).toEqual(['a2']);
    expect(store.getViewportSnapshot().pages.size).toBe(1);
    expect(store.getViewportSnapshot().ranges[0]?.older.kind).toBe('loadable');
    expect(store.getSnapshot().error).toBeUndefined();
  });

  // 【補足】openBeforeLive でライブより前の履歴を開いて読んでいる最中に、そのページと重なるヒット（a1）へ
  // ジャンプするケース。目的のヒットを含むページが用意できた時点で初めて固定ページを置き換え、
  // 保持ページ数は上限 1 枚を守る。
  it('replaces an overlapping pinned sequential page only when the exact hit is ready', async () => {
    const { store } = fixture(1);
    await ready(store);
    const hit = (
      await store.scanConversation('older MATCH', { isCurrent: () => true })
    ).hits[0]!;
    const rangeId = await store.openBeforeLive('u2', { isCurrent: () => true });
    const original = store
      .getViewportSnapshot()
      .ranges.find((range) => range.id === rangeId)!;
    store.setViewportAnchor('reader', original.pageIds[0]);
    const release = vi.fn(() => store.setViewportAnchor('reader'));
    const located = await store.locateViewportSearchHit(
      hit,
      { isCurrent: () => true },
      release,
    );
    expect(release).toHaveBeenCalledOnce();
    const page = store.getViewportSnapshot().pages.get(located.pageId!)!;
    expect(
      page.blocks.find((block) => block.id === located.blockId)
        ?.sourceRecordIds,
    ).toEqual(['a1']);
    expect(store.getViewportSnapshot().pages.size).toBe(1);
  });

  // 【補足】a1 と a2 が同じ本文でも、文字列ではなくレコード ID で目的のメッセージ（a2）を特定する。
  // a2 はターン 1 にあるので、トランスクリプトを 2 ページ読む。
  it('resolves the exact persisted record even when messages have identical text', async () => {
    const { store, client, first, second } = fixture();
    await ready(store);
    first[1]!.text = 'Repeated answer';
    second[1]!.text = 'Repeated answer';
    vi.mocked(client.getTranscriptPage).mockClear();
    const hit = await store.resolveMessageRecord('a2', {
      isCurrent: () => true,
    });
    expect(hit).toMatchObject({
      recordId: 'a2',
      turnId: 'u2',
      turnOrdinal: 1,
      sessionId: 'session',
    });
    expect(client.getTranscriptPage).toHaveBeenCalledTimes(2);
  });

  // 【補足】a1 は 1 ページ目にあるので、見つけた時点で読むのをやめる（2 ページ目は取得しない）。
  // 存在しない ID は最後まで読んでも見つからず undefined。
  it('stops reading after finding a record and returns undefined for missing records', async () => {
    const { store, client } = fixture();
    await ready(store);
    vi.mocked(client.getTranscriptPage).mockClear();
    expect(
      await store.resolveMessageRecord('a1', { isCurrent: () => true }),
    ).toMatchObject({ recordId: 'a1' });
    expect(client.getTranscriptPage).toHaveBeenCalledTimes(1);
    expect(
      await store.resolveMessageRecord('missing', { isCurrent: () => true }),
    ).toBeUndefined();
  });

  // 【補足】isCurrent() が最初から false（要求が既に古い）なら、通信する前に 'cancelled' で中止する。
  it('cancels external record resolution before reading history', async () => {
    const { store, client } = fixture();
    await ready(store);
    vi.mocked(client.getTranscriptPage).mockClear();
    await expect(
      store.resolveMessageRecord('a1', { isCurrent: () => false }),
    ).rejects.toThrow('cancelled');
    expect(client.getTranscriptPage).not.toHaveBeenCalled();
  });

  // 【補足】インデックスが長い場合の読み方の確認。最初の呼び出し（start なし）は「最新の末尾ページ」を返す
  // （ここでは start: 1 のページ）ので、そこで得た snapshot 'frozen' を固定して start: 0 から読み直す。
  // daemon の API は「start を指定するなら snapshot も必須」なので、この順序でないと失敗する。
  // 検索中に会話が増えても、固定した版で一貫して数えられる（messageCount 4、一致 2 件）。
  it('acquires a snapshot before requesting the first page of a long index', async () => {
    const { store, client, turns } = fixture();
    await ready(store);
    vi.mocked(client.getTurnIndexPage)
      .mockClear()
      .mockImplementation(async (options) => {
        if (options.start !== undefined) {
          expect(options.snapshot).toBe('frozen');
          expect(options.start).toBe(0);
          return turns;
        }
        return { ...turns, start: 1, turns: turns.turns.slice(1) };
      });
    const result = await store.scanConversation('match', {
      isCurrent: () => true,
    });
    expect(result.complete).toBe(true);
    expect(result.messageCount).toBe(4);
    expect(result.matchCount).toBe(2);
    expect(client.getTurnIndexPage).toHaveBeenNthCalledWith(1, {
      limit: expect.any(Number),
    });
    expect(client.getTurnIndexPage).toHaveBeenNthCalledWith(2, {
      snapshot: 'frozen',
      start: 0,
      limit: expect.any(Number),
    });
  });

  // 【補足】検索のための読み込みは、画面表示用の過去ページ（ビューポート）にはキャッシュしない（pages.size が 0）。
  // ヒットは a1（ターン 0、アシスタント）と u2（ターン 1、ユーザー）。大文字小文字を区別せず一致し、
  // snippet の matchStart〜matchEnd は元の表記 'MATCH' を指す。
  it('scans all pages without filling the historical viewport and maps actual navigation turns', async () => {
    const { store } = fixture();
    await ready(store);
    const result = await store.scanConversation('match', {
      isCurrent: () => true,
    });
    expect(result).toMatchObject({
      messageCount: 4,
      matchCount: 2,
      complete: true,
      truncated: false,
    });
    expect(
      result.hits.map((hit) => [hit.recordId, hit.turnOrdinal, hit.role]),
    ).toEqual([
      ['a1', 0, 'assistant'],
      ['u2', 1, 'user'],
    ]);
    expect(store.getViewportSnapshot().pages.size).toBe(0);
    expect(
      result.hits[0]!.snippet.slice(
        result.hits[0]!.matchStart,
        result.hits[0]!.matchEnd,
      ),
    ).toBe('MATCH');
  });
  // 【補足】stopAfterMessages: 2 を指定すると、2 メッセージ数えた時点で打ち切り、complete: false を返す。
  // 1 ページ目だけで足りるので 2 ページ目は取得しない（「◯件以上」表示などで全履歴を読まずに済ませる用途）。
  it('stops the threshold count before fetching all history', async () => {
    const { store, client } = fixture();
    await ready(store);
    expect(
      await store.scanConversation('', {
        isCurrent: () => true,
        stopAfterMessages: 2,
      }),
    ).toMatchObject({ messageCount: 2, complete: false });
    expect(client.getTranscriptPage).toHaveBeenCalledTimes(1);
  });
  // 【補足】途中経過の通知（onProgress）の中で isCurrent を false にすると、次の確認で 'cancelled' 例外になる。
  // ユーザーが検索語を打ち直したときに、古い検索が走り続けないことの確認。
  it('cancels when the request changes', async () => {
    const { store } = fixture();
    await ready(store);
    let active = true;
    await expect(
      store.scanConversation('match', {
        isCurrent: () => active,
        onProgress: () => {
          active = false;
        },
      }),
    ).rejects.toThrow('cancelled');
  });
  // 【補足】daemon が partial: true（一部しか返せなかった）ページを返したら、結果を「完了」として返さず例外にする。
  it('does not claim partial replay is complete', async () => {
    const { store, client } = fixture();
    await ready(store);
    vi.mocked(client.getTranscriptPage).mockResolvedValueOnce({
      v: 1,
      sessionId: 'session',
      events: [],
      hasMore: false,
      partial: true,
    });
    await expect(
      store.scanConversation('match', { isCurrent: () => true }),
    ).rejects.toThrow();
  });
  // 【補足】ライブに無い古いアシスタント応答 a1 は、過去ページとして読み込まれ historical で位置が返る。
  // blockId は a1 のレコードから作られた ID になる。
  it('locates an old assistant using persisted record identity', async () => {
    const { store } = fixture();
    await ready(store);
    const hit = (
      await store.scanConversation('match', { isCurrent: () => true })
    ).hits[0]!;
    expect(
      await store.locateViewportSearchHit(
        hit,
        { isCurrent: () => true },
        () => {},
      ),
    ).toMatchObject({
      view: 'historical',
      blockId: expect.stringContaining('a1'),
    });
  });
  // 【補足】ターン 0 のユーザー発言が、ライブ上ではまだレコード ID の付いていない別名ブロック
  // （'local-user'。送信直後のローカル表示）としてだけ存在するケース。promptId で対応づけられる:
  //   - user: ユーザー発言 u1 はライブの 'local-user' として live で位置が返る
  //   - assistant / later assistant（a1 を 2 ページ目へ移動）: ライブに無いので historical として過去ページから見つかる
  // promptId が同じでも、ユーザー発言以外をライブの別名に誤って結びつけないことの確認。
  it.each(['user', 'assistant', 'later assistant'] as const)(
    'locates the exact persisted %s record when its turn has an unstamped live alias',
    async (role) => {
      const { store, first, second, turns } = fixture();
      if (role === 'later assistant') second.unshift(first.pop()!);
      turns.turns[0]!.promptId = 'prompt-1';
      first[0]!.promptId = 'prompt-1';
      await ready(store);
      store.observeLiveBlocks([
        { ...first[0]!, id: 'local-user', sourceRecordIds: [] },
      ]);
      const hit = (
        await store.scanConversation(
          role === 'user' ? 'First prompt' : 'older MATCH',
          { isCurrent: () => true },
        )
      ).hits[0]!;
      expect(hit.recordId).toBe(role === 'user' ? 'u1' : 'a1');
      await expect(
        store.locateViewportSearchHit(hit, { isCurrent: () => true }, () => {}),
      ).resolves.toMatchObject(
        role === 'user'
          ? { view: 'live', blockId: 'local-user' }
          : { view: 'historical', blockId: expect.stringContaining('a1') },
      );
    },
  );

  // 【補足】a1 を 2 ページ目へ移した状態で、ターン 0 を開き、新しい側の境界（newer）を読み込み中/失敗にしておく。
  //   - loading: 進行中の読み込みが終わるまで位置解決は確定しない（settledBeforeLoad が false）。
  //     終わった後はその結果を使って a1 を見つける
  //   - error: 一時的なネットワーク失敗の境界でも、再試行可能なので読み直して a1 を見つける
  // `let release!: () => void;` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
  // gate は release() を呼ぶまで完了しない Promise で、通信の遅延を人為的に作るために使う。
  it.each(['loading', 'error'] as const)(
    'locates an exact record beyond a %s newer boundary',
    async (boundaryState) => {
      const { store, client, first, second } = fixture();
      second.unshift(first.pop()!);
      await ready(store);
      const hit = (
        await store.scanConversation('older MATCH', { isCurrent: () => true })
      ).hits[0]!;
      const anchor = await store.locateOrdinal(0);
      expect(anchor.rangeId).toBeDefined();
      let release!: () => void;
      if (boundaryState === 'loading') {
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        vi.mocked(client.getTranscriptPage).mockImplementationOnce(async () => {
          await gate;
          return {
            v: 1,
            sessionId: 'session',
            events: second.map((data) => ({ v: 1, type: 'test', data })),
            hasMore: false,
          };
        });
      } else {
        vi.mocked(client.getTranscriptPage).mockRejectedValueOnce(
          new Error('temporary network failure'),
        );
      }
      const boundary = store.loadViewportBoundary(anchor.rangeId!, 'newer', {
        isCurrent: () => true,
      });
      if (boundaryState === 'error')
        await expect(boundary).rejects.toThrow('temporary network failure');
      expect(store.getViewportSnapshot().ranges[0]!.newer.kind).toBe(
        boundaryState,
      );
      let settled = false;
      const pending = store
        .locateViewportSearchHit(hit, { isCurrent: () => true }, () => {})
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        .finally(() => {
          settled = true;
        });
      if (boundaryState === 'loading') {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const settledBeforeLoad = settled;
        release();
        await boundary;
        expect(settledBeforeLoad).toBe(false);
      }
      const result = await pending;
      expect(result).toMatchObject({
        value: { view: 'historical', blockId: expect.stringContaining('a1') },
      });
    },
  );

  // 【補足】ターン 0 が 3 ページ（first → middle → third=second）にまたがる長いターン。a1 は 3 ページ目にある。
  // ページを順に読み進めながら、上限 2 枚を超えないよう古いページを追い出し（evict）つつ a1 にたどり着く。
  it('locates a later page of a long turn while evicting the old page', async () => {
    const { store, client, first, second } = fixture(2);
    second.unshift(first.pop()!);
    const middle = [
      {
        ...second[0]!,
        id: 'middle',
        sourceRecordIds: ['middle'],
        text: 'intermediate output',
      },
    ];
    vi.mocked(client.getTranscriptPage).mockImplementation(async (options) => ({
      v: 1,
      sessionId: 'session',
      events: (options.cursor === 'third'
        ? second
        : options.cursor
          ? middle
          : first
      ).map((data) => ({ v: 1, type: 'test', data })),
      hasMore: options.cursor !== 'third',
      ...(options.cursor === 'third'
        ? {}
        : { nextCursor: options.cursor ? 'third' : 'second' }),
      targetRecordId: 'u1',
    }));
    await ready(store);
    const hit = (
      await store.scanConversation('older', { isCurrent: () => true })
    ).hits[0]!;
    expect(hit.turnOrdinal).toBe(0);
    const location = await store.locateViewportSearchHit(
      hit,
      { isCurrent: () => true },
      () => {},
    );
    expect(location).toMatchObject({
      view: 'historical',
      blockId: expect.stringContaining('a1'),
    });
    expect(store.getViewportSnapshot().pages.size).toBeLessThanOrEqual(2);
  });

  // 【補足】ヒットに記録された revision（ビューポートの版番号）が現在と違えば、検索結果が古いので 'expired' で拒否する。
  it('rejects an expired revision', async () => {
    const { store } = fixture();
    await ready(store);
    const hit = (
      await store.scanConversation('match', { isCurrent: () => true })
    ).hits[0]!;
    await expect(
      store.locateViewportSearchHit(
        { ...hit, revision: hit.revision - 1 },
        { isCurrent: () => true },
        () => {},
      ),
    ).rejects.toThrow('expired');
  });
  // 【補足】本文が空のユーザー発言（添付ファイルだけを送った場合など）もメッセージとして数える。
  // a1 は 2 つの断片（1 ページ目の 'unrelated prefix' と 2 ページ目の一致する本文）に分かれているが、
  // 同じレコードなのでメッセージ 1 件・ヒット 1 件として扱う（重複ヒットしない）。
  it('counts empty attachment messages and finds later fragments without duplicate hits', async () => {
    const { store, first, second } = fixture();
    (first[0] as Extract<DaemonTranscriptBlock, { kind: 'user' }>).text = '';
    first.splice(1, 0, {
      ...first[1]!,
      text: 'unrelated prefix',
    } as DaemonTranscriptBlock);
    second.unshift(first.at(-1)!);
    await ready(store);
    const result = await store.scanConversation('match', {
      isCurrent: () => true,
    });
    expect(result).toMatchObject({
      messageCount: 4,
      matchCount: 2,
      complete: true,
    });
    expect(result.hits.filter((hit) => hit.recordId === 'a1')).toHaveLength(1);
  });

  // 【補足】一致が 207 件あっても、保持するヒットは上限 200 件まで（truncated: true）。件数（matchCount）は
  // 全件数える。メモリと描画負荷を抑えつつ「何件あるか」は正確に表示するため。
  it('bounds stored results while continuing to count all matching messages', async () => {
    const { store, second } = fixture();
    for (let i = 0; i < 205; i++)
      second.push({
        ...second[1]!,
        id: `extra-${i}`,
        sourceRecordIds: [`extra-${i}`],
        text: 'match',
      } as DaemonTranscriptBlock);
    await ready(store);
    const result = await store.scanConversation('match', {
      isCurrent: () => true,
    });
    expect(result).toMatchObject({
      matchCount: 207,
      complete: true,
      truncated: true,
    });
    expect(result.hits).toHaveLength(200);
    expect(store.getViewportSnapshot().pages.size).toBe(0);
  });

  // 【補足】インデックスが 1 ターンずつのページで返る場合、snapshot 'frozen' を固定したまま start: 1 の続きを読み、
  // 各ヒットを正しいターン番号（0, 1）に割り当てる。ターン種別（scheduled = 定期実行、realtime）が混在しても境界を取り違えない。
  it('uses frozen index pages to map scheduled and realtime boundaries', async () => {
    const { store, client, turns } = fixture();
    await ready(store);
    vi.mocked(client.getTurnIndexPage).mockImplementation(async (options) => ({
      ...turns,
      start: options.start ?? 0,
      turns: [turns.turns[options.start ?? 0]!],
    }));
    const result = await store.scanConversation('match', {
      isCurrent: () => true,
    });
    expect(result.hits.map((hit) => hit.turnOrdinal)).toEqual([0, 1]);
    expect(client.getTurnIndexPage).toHaveBeenCalledWith(
      expect.objectContaining({ start: 1, snapshot: 'frozen' }),
    );
  });

  // 【補足】インデックスにはターン u2 があるのに、トランスクリプト側から u2 のレコードが欠けている。
  // ターンの割り当てを推測で埋めず、'omitted navigation turns' 例外で止める（fail closed）。
  it('fails closed when a replay omits a known turn boundary', async () => {
    const { store, second } = fixture();
    second.shift();
    await ready(store);
    await expect(
      store.scanConversation('match', { isCurrent: () => true }),
    ).rejects.toThrow('omitted navigation turns');
  });

  // 【補足】ターン 1 の内容が、ライブ上では ID の無いブロック（live-user、ツール実行前の応答断片 live-pre-tool）として
  // 存在する。recordPromptAdmitted で「live-user は prompt-2 の送信として受理された」と記録すると、
  // 履歴側の u2 / pre-tool と同一とみなされ、二重に数えない（メッセージ 5 件 = u1, a1, u2, pre-tool, a2）。
  // 同じ本文 'Repeated prompt' の u1 と u2 はどちらも別々にヒットする。
  it('counts live users without IDs and pre-tool assistant fragments with only prompt identity once', async () => {
    const { store, first, second, turns } = fixture();
    turns.turns[1]!.promptId = 'prompt-2';
    first[0]!.text = second[0]!.text = 'Repeated prompt';
    second.splice(1, 0, {
      ...second[1]!,
      id: 'pre-tool',
      sourceRecordIds: ['pre-tool'],
      text: 'Checking before tool',
    });
    second.forEach((block) => {
      block.promptId = 'prompt-2';
    });
    const live = [
      {
        ...second[0]!,
        id: 'live-user',
        sourceRecordIds: undefined,
        promptId: undefined,
      },
      {
        ...second[1]!,
        id: 'live-pre-tool',
        sourceRecordIds: undefined,
      },
      second[2]!,
    ];
    await ready(store);
    store.observeLiveBlocks(live);
    store.recordPromptAdmitted({
      promptId: 'prompt-2',
      blockId: 'live-user',
      label: 'Repeated prompt',
    });
    const result = await store.scanConversation('Repeated prompt', {
      isCurrent: () => true,
    });
    expect(result.messageCount).toBe(5);
    expect(result.hits.map((hit) => hit.recordId)).toEqual(['u1', 'u2']);
  });

  // 【補足】永続化済みの a2 自体は promptId を持たないが、インデックスのターン 1 が prompt-2 を持つので、
  // そこから promptId を補ってライブの 'live-pre-tool' と対応づける（ヒットに liveBlockId が付く）。
  // expect.soft は失敗してもテストを即中断せず、残りのアサーションも評価する vitest の機能。
  it('uses the indexed turn prompt identity for a persisted assistant without prompt metadata', async () => {
    const { store, second, turns } = fixture();
    turns.turns[1]!.promptId = 'prompt-2';
    expect(second[1]!.promptId).toBeUndefined();
    await ready(store);
    store.observeLiveBlocks([
      {
        ...second[1]!,
        id: 'live-pre-tool',
        promptId: 'prompt-2',
        sourceRecordIds: undefined,
      },
    ]);
    const result = await store.scanConversation('Newest answer', {
      isCurrent: () => true,
    });
    expect.soft(result.messageCount).toBe(4);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({
      recordId: 'a2',
      liveBlockId: 'live-pre-tool',
    });
  });

  // 【補足】ライブ末尾の 'unpersisted-user' は、u2 と本文が同じでもまだ永続化されていない別の新しいターン。
  // 本文が同じというだけで重複扱いせず、件数に含める（メッセージ 5 件）。ヒットは永続化済みの u1, u2 のみ。
  it('does not deduplicate an unpersisted later turn merely because its text repeats', async () => {
    const { store, first, second, turns } = fixture();
    turns.turns[1]!.promptId = 'prompt-2';
    first[0]!.text = second[0]!.text = 'Repeated prompt';
    await ready(store);
    store.observeLiveBlocks([
      {
        ...second[0]!,
        id: 'live-user',
        sourceRecordIds: undefined,
        promptId: undefined,
      },
      second[1]!,
      {
        ...second[0]!,
        id: 'unpersisted-user',
        sourceRecordIds: undefined,
        promptId: undefined,
      },
    ]);
    store.recordPromptAdmitted({
      promptId: 'prompt-2',
      blockId: 'live-user',
      label: 'Repeated prompt',
    });
    const result = await store.scanConversation('Repeated prompt', {
      isCurrent: () => true,
    });
    expect(result.messageCount).toBe(5);
    expect(result.hits.map((hit) => hit.recordId)).toEqual(['u1', 'u2']);
  });

  // 【補足】ナビゲーション側のインデックスはまだ 1 ターンしか知らない（送信直後で、ターン 1 は仮=provisional 表示）が、
  // 検索時に読んだインデックスは既に 2 ターン目（promptId 'new-prompt'）を含んでいる、という時間差のケース。
  // 受理記録の promptId を手がかりに、u2 とライブの 'local-user' を同一メッセージとして対応づける。
  it('matches an admitted local user when the search index is newer than the navigation head', async () => {
    const { store, client, second, turns } = fixture();
    const allTurns = [...turns.turns];
    turns.turns = allTurns.slice(0, 1);
    turns.totalTurns = 1;
    await ready(store);
    store.observeLiveBlocks([
      {
        ...second[0]!,
        id: 'local-user',
        sourceRecordIds: undefined,
        promptId: undefined,
      },
      second[1]!,
    ]);
    store.recordPromptAdmitted({
      promptId: 'new-prompt',
      blockId: 'local-user',
      label: 'new prompt',
    });
    expect(store.getSnapshot().provisionalTurns).toHaveLength(1);
    vi.mocked(client.getTurnIndexPage).mockResolvedValue({
      ...turns,
      totalTurns: 2,
      turns: [allTurns[0]!, { ...allTurns[1]!, promptId: 'new-prompt' }],
    });
    const result = await store.scanConversation('Second match', {
      isCurrent: () => true,
    });
    expect(result.messageCount).toBe(4);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({
      recordId: 'u2',
      liveBlockId: 'local-user',
    });
  });

  // 【補足】a1 が 2 断片（'prefix ' と 'needle suffix'）に分かれて永続化され、一致は後半の断片にしか無い。
  // ライブ側は結合済みの 1 ブロック 'prefix needle suffix'。後半ページで一致した場合でも、ライブ側の
  // 対応ブロック（liveBlockId 'live-answer'）を保持したヒットを返す。
  it('retains the live echo identity when a persisted message matches only on its later page', async () => {
    const { store, first, second } = fixture();
    first[1]!.text = 'prefix ';
    first[1]!.promptId = 'prompt-1';
    second.unshift({ ...first[1]!, text: 'needle suffix' });
    await ready(store);
    store.observeLiveBlocks([
      {
        ...first[1]!,
        id: 'live-answer',
        text: 'prefix needle suffix',
        sourceRecordIds: undefined,
      },
    ]);
    const result = await store.scanConversation('needle', {
      isCurrent: () => true,
    });
    expect(result.messageCount).toBe(4);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({
      recordId: 'a1',
      liveBlockId: 'live-answer',
    });
  });

  // 【補足】同じ prompt-1 の中に、ライブウィンドウから外れた古い応答 a1 と、ライブに残っている別の応答
  // later-answer がある。promptId が同じでも本文が違う a1 をライブの 'live-later' に結びつけてはいけない
  // （a1 のヒットには liveBlockId を付けず、later-answer のヒットだけに付ける）。
  it('does not match an older assistant fragment to a retained different-text fragment in the same prompt', async () => {
    const { store, first, second } = fixture();
    first[1]!.text = 'Old reply before the retained window';
    first[1]!.promptId = 'prompt-1';
    const retained = {
      ...first[1]!,
      id: 'later-answer',
      sourceRecordIds: ['later-answer'],
      text: 'Later reply inside the retained window',
    };
    second.unshift(retained);
    await ready(store);
    store.observeLiveBlocks([
      { ...retained, id: 'live-later', sourceRecordIds: undefined },
    ]);
    const result = await store.scanConversation('reply', {
      isCurrent: () => true,
    });
    expect(result.messageCount).toBe(5);
    expect(result.hits).toHaveLength(2);
    expect(result.hits[0]).toMatchObject({ recordId: 'a1' });
    expect(result.hits[0]!.liveBlockId).toBeUndefined();
    expect(result.hits[1]).toMatchObject({
      recordId: 'later-answer',
      liveBlockId: 'live-later',
    });
  });

  // 【補足】ライブ側の 3 ブロックのうち、local-user（u1 のローカル表示）と a2 は履歴と重複するので数えず、
  // まだ永続化されていない 'new-live' だけを追加で数える（4 + 1 = 5 件）。空文字の検索は全メッセージ数の数え上げ。
  it('counts the unpersisted live tail without double counting persisted blocks or local echoes', async () => {
    const { store, first, second } = fixture();
    first[0]!.promptId = 'prompt-1';
    await ready(store);
    store.observeLiveBlocks([
      {
        ...first[0]!,
        id: 'local-user',
        sourceRecordIds: [],
        promptId: 'prompt-1',
      },
      second[1]!,
      {
        ...second[1]!,
        id: 'new-live',
        sourceRecordIds: [],
        promptId: 'new-prompt',
      },
    ]);
    const result = await store.scanConversation('', { isCurrent: () => true });
    expect(result.messageCount).toBe(5);
  });

  // 【補足】スニペット生成の検証:
  //   - 検索語 '[a.b]' の正規表現特殊文字はエスケープされ、文字どおりに一致する
  //   - 'İ'（トルコ語の点付き I）は小文字化すると長さが変わる文字だが、元の文字列上の位置（2〜7）を返す
  //   - 中国語など多バイト文字でもオフセットは JS の文字単位（3〜5）
  //   - '.*' は任意文字ではなく文字どおりの '.*' として扱うので、'ordinary' には一致しない
  it('escapes patterns and preserves original Unicode offsets', () => {
    expect(createConversationSearchSnippet('İ [a.b] MATCH', '[a.b]')).toEqual({
      snippet: 'İ [a.b] MATCH',
      matchStart: 2,
      matchEnd: 7,
    });
    expect(
      createConversationSearchSnippet('前文 搜索 内容', '搜索'),
    ).toMatchObject({ matchStart: 3, matchEnd: 5 });
    expect(createConversationSearchSnippet('ordinary', '.*')).toBeUndefined();
  });
});

// 【補足】以下は describe の外に置かれたテスト群。主に「検索ジャンプの途中で状況が変わる」競合ケースを扱う。

// 【補足】窓が満杯（上限 1 枚）で直接取得方式に切り替わった検索ジャンプの途中（2 回目の読み込みを gate で止める）で、
// 目的の a2 がライブに現れた場合。過去ページではなくライブ上の位置（live, 'a2'）を返し、選択状態も ready、エラー無し。
it('publishes recovery when a full-window search finds its result in live', async () => {
  const { store, client, second } = fixture(1);
  await ready(store);
  const hit = (
    await store.scanConversation('Newest answer', { isCurrent: () => true })
  ).hits[0]!;
  const original = await store.locateOrdinal(0);
  store.setViewportAnchor('reader', original.pageId);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reads = 0;
  vi.mocked(client.getTranscriptPage).mockImplementation(async () => {
    if (++reads === 2) await gate;
    return {
      v: 1,
      sessionId: 'session',
      targetRecordId: 'u2',
      events: second.map((data) => ({ v: 1, type: 'test', data })),
      hasMore: false,
    };
  });
  const pending = store.locateViewportSearchHit(
    hit,
    { isCurrent: () => true },
    () => store.setViewportAnchor('reader'),
  );
  await vi.waitFor(() => expect(reads).toBe(2));
  store.observeLiveBlocks([second[1]!]);
  release();
  expect(await pending).toMatchObject({ view: 'live', blockId: 'a2' });
  expect.soft(store.getSnapshot().selected?.status).toBe('ready');
  expect(store.getSnapshot().error).toBeUndefined();
});
// 【補足】窓が満杯で通常方式をあきらめ、直接取得方式（フォールバック）で成功した場合、途中で放棄した方式の
// 境界エラーは残さない。後でターン 1 を開いても新しい側は 'loadable'（読み込み可能）で、エラー表示も無い。
it('clears abandoned boundary failure after historical fallback succeeds', async () => {
  const { store, client, second } = fixture(2);
  await ready(store);
  const hit = (
    await store.scanConversation('Newest answer', { isCurrent: () => true })
  ).hits[0]!;
  const original = await store.locateOrdinal(0);
  store.setViewportAnchor('reader', original.pageId);
  vi.mocked(client.getTranscriptPage).mockImplementation(async (options) => ({
    v: 1,
    sessionId: 'session',
    targetRecordId: 'u2',
    events: (options.cursor ? [second[1]!] : [second[0]!]).map((data) => ({
      v: 1,
      type: 'test',
      data,
    })),
    hasMore: !options.cursor,
    ...(options.cursor ? {} : { nextCursor: 'target' }),
  }));
  const located = await store.locateViewportSearchHit(
    hit,
    { isCurrent: () => true },
    () => store.setViewportAnchor('reader'),
  );
  expect(located.view).toBe('historical');
  const later = await store.locateOrdinal(1);
  const retained = store
    .getViewportSnapshot()
    .ranges.find((range) => range.id === later.rangeId)!;
  expect(retained.newer.kind).toBe('loadable');
  expect(store.getSnapshot().error).toBeUndefined();
});

// 【補足】上の逆で、本当にネットワークが落ちた（'offline'）場合はエラーを消さずに残す。
// エラーは newer 方向の読み込み失敗として記録され、その境界は再試行可能（retryable: true）な error 状態になる。
// ユーザーに「再試行」ボタンを出せるようにするため。
it('preserves a real network boundary failure during search navigation', async () => {
  const { store, client, second } = fixture(2);
  await ready(store);
  const hit = (
    await store.scanConversation('Newest answer', { isCurrent: () => true })
  ).hits[0]!;
  const original = await store.locateOrdinal(0);
  store.setViewportAnchor('reader', original.pageId);
  vi.mocked(client.getTranscriptPage).mockImplementation(async (options) => {
    if (options.cursor) throw new Error('offline');
    return {
      v: 1,
      sessionId: 'session',
      targetRecordId: 'u2',
      events: [{ v: 1, type: 'test', data: second[0]! }],
      hasMore: true,
      nextCursor: 'target',
    };
  });
  await expect(
    store.locateViewportSearchHit(hit, { isCurrent: () => true }, () =>
      store.setViewportAnchor('reader'),
    ),
  ).rejects.toThrow('offline');
  expect(store.getSnapshot().error).toMatchObject({
    operation: 'newer',
    message: 'offline',
  });
  expect(
    store
      .getViewportSnapshot()
      .ranges.find((range) => range.id === store.getSnapshot().error?.rangeId)
      ?.newer,
  ).toMatchObject({ kind: 'error', retryable: true });
});

// 【補足】ページを順にたどっている途中（2 ページ目の読み込みを gate で止めている間）は選択が historical。
// その間に a1 がライブに現れたら、読み込み完了後に選択をライブ上の位置（live, 'a1'）へ差し替える。
// getMockImplementation() で元のスタブ実装を取り出し、待ち合わせを挟むラッパーで包んでいる。
it('replaces the historical selection when an exact search record becomes live during the page walk', async () => {
  const { store, client, first, second } = fixture();
  second.unshift(first.pop()!);
  await ready(store);
  const hit = (
    await store.scanConversation('older MATCH', { isCurrent: () => true })
  ).hits[0]!;
  const getPage = vi.mocked(client.getTranscriptPage).getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = false;
  vi.mocked(client.getTranscriptPage).mockImplementation(async (options) => {
    if (options.cursor) {
      waiting = true;
      await gate;
    }
    return getPage(options);
  });
  const pending = store.locateViewportSearchHit(
    hit,
    { isCurrent: () => true },
    () => {},
  );
  await vi.waitFor(() => expect(waiting).toBe(true));
  expect(store.getSnapshot().selected?.location?.view).toBe('historical');
  store.observeLiveBlocks([second[0]!]);
  release();
  const location = await pending;
  expect(location).toMatchObject({ view: 'live', blockId: 'a1' });
  expect(store.getSnapshot().selected?.location).toEqual(location);
});

// 【補足】別処理の境界読み込み（loadViewportBoundary）を待っている間に切断（client: undefined で configure）された場合。
// 再接続の有無にかかわらず、待っていた検索ジャンプは古い要求としてエラーで終わり、選択状態を復活させない。
// 切断・再接続はセッション世代（エポック）を進めるので、切断前に始めた非同期処理の結果は捨てられる。
it.each([false, true])(
  'does not resurrect selection after disconnect while awaiting an external boundary load (reconnect: %s)',
  async (reconnect) => {
    const { store, client, first, second } = fixture();
    second.unshift(first.pop()!);
    await ready(store);
    const hit = (
      await store.scanConversation('older MATCH', { isCurrent: () => true })
    ).hits[0]!;
    const anchor = await store.locateOrdinal(0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(client.getTranscriptPage).mockImplementationOnce(async () => {
      await gate;
      return {
        v: 1,
        sessionId: 'session',
        events: second.map((data) => ({ v: 1, type: 'test', data })),
        hasMore: false,
      };
    });
    const boundary = store.loadViewportBoundary(anchor.rangeId!, 'newer', {
      isCurrent: () => true,
    });
    expect(store.getViewportSnapshot().ranges[0]!.newer.kind).toBe('loading');
    let settled = false;
    const pending = store
      .locateViewportSearchHit(hit, { isCurrent: () => true }, () => {})
      .then(
        (location) => ({ location }),
        (error: unknown) => ({ error }),
      )
      .finally(() => {
        settled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    store.configure({
      sessionId: 'session',
      supported: true,
      client: undefined,
    });
    expect(store.getSnapshot().selected).toBeUndefined();
    expect(store.getViewportSnapshot().revision).toBe(hit.revision);
    if (reconnect) {
      store.configure({ sessionId: 'session', supported: true, client });
    }
    store.observeLiveBlocks([second[0]!]);
    release();
    await boundary;
    expect.soft(await pending).toMatchObject({ error: expect.any(Error) });
    expect(store.getSnapshot().selected).toBeUndefined();
  },
);

// 【補足】直接取得方式の途中で、同じクライアントオブジェクトのまま切断→再接続した場合も、途中の検索ジャンプは無効になる。
// クライアントが同じでも接続世代が変わっているので、再接続後にライブに現れた a2 で選択を作ったりしない。
it('invalidates a full-window fallback across same-client reconnection', async () => {
  const { store, client, second } = fixture(1);
  await ready(store);
  const hit = (
    await store.scanConversation('Newest answer', { isCurrent: () => true })
  ).hits[0]!;
  const original = await store.locateOrdinal(0);
  store.setViewportAnchor('reader', original.pageId);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  vi.mocked(client.getTranscriptPage).mockImplementation(async () => {
    if (++reads === 2) await gate;
    return {
      v: 1,
      sessionId: 'session',
      targetRecordId: 'u2',
      events: second.map((data) => ({ v: 1, type: 'test', data })),
      hasMore: false,
    };
  });
  const pending = store
    .locateViewportSearchHit(hit, { isCurrent: () => true }, () =>
      store.setViewportAnchor('reader'),
    )
    .then(
      (location) => ({ location }),
      (error: unknown) => ({ error }),
    );
  await vi.waitFor(() => expect(reads).toBe(2));
  store.configure({ sessionId: 'session', supported: true, client: undefined });
  expect(store.getSnapshot().selected).toBeUndefined();
  store.configure({ sessionId: 'session', supported: true, client });
  store.observeLiveBlocks([second[1]!]);
  release();
  expect.soft(await pending).toMatchObject({ error: expect.any(Error) });
  expect(store.getSnapshot().selected).toBeUndefined();
});
