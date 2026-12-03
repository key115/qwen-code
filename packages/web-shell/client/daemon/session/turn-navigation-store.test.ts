/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  appendLocalUserTranscriptMessage,
  createDaemonTranscriptState,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonEvent,
  DaemonSessionTranscriptPage,
  DaemonSessionTurnIndexPage,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  createDaemonTurnNavigationStore,
  type DaemonTurnNavigationClient,
} from './turn-navigation-store.js';

// 【補足】このファイルの役割: turn-navigation-store.ts の createDaemonTurnNavigationStore（ターン単位ナビゲーション・
// 過去履歴閲覧・会話検索を担う外部ストア）の単体テスト。
// daemon との通信（getTurnIndexPage / getTranscriptPage）は vi.fn() のモックで置き換え、応答を
// mockResolvedValue（Promise を成功させる）/ mockRejectedValue（失敗させる）で台本どおりに返す。
// 検証の主な観点:
//   1. ターンインデックス（各ターンの序数 ordinal と turnId の一覧）をページ単位で取得・キャッシュ・追い出す
//   2. locateOrdinal: ターンがライブウィンドウにあれば live、無ければ過去ページを取得して historical として位置を返す
//   3. 過去ページの前後読み込み（loadOlder / loadNewer / loadViewportBoundary）と、
//      ライブウィンドウが進んで生じた隙間（ギャップ）の回復
//   4. セッション切替・切断・巻き戻し（rewind）後に、古い非同期応答で状態を壊さない（世代番号による破棄）
//   5. 巨大セッション（413 等）での 'legacy' モードへのフォールバック
//   6. 送信直後でまだインデックスに無い「仮（provisional）ターン」とライブのブロックの突き合わせ
// 用語: 「legacy レンジ」= locateOrdinal でターンへジャンプして作るアンカー型レンジ、
//       「sequential レンジ」= openBeforeLive でライブ端から遡って作る逐次型レンジ（transcript-page-table.ts 参照）。

// 【補足】ターンインデックスの応答（DaemonSessionTurnIndexPage）を作るヘルパー。
// start から連番の序数を振り、turnId をそのままラベルに、promptId は `prompt-<turnId>` とする。
// 既定の totalTurns は start + 件数（＝このページが末尾ページ）。
function turnPage(
  start: number,
  ids: string[],
  options: Partial<DaemonSessionTurnIndexPage> = {},
): DaemonSessionTurnIndexPage {
  return {
    v: 1,
    sessionId: 'session-1',
    snapshot: 'snapshot-1',
    totalTurns: start + ids.length,
    start,
    turns: ids.map((turnId, index) => ({
      ordinal: start + index,
      turnId,
      kind: 'prompt',
      label: turnId,
      promptId: `prompt-${turnId}`,
    })),
    ...options,
  };
}

// 【補足】トランスクリプト 1 ページの応答を作るヘルパー。引数が文字列 1 つならターンへのジャンプ応答とみなし
// targetRecordId も設定する。配列なら単なる記録の並び（境界読み込みの応答など）として扱う。
// `string | string[]` はユニオン型（どちらかの型）で、typeof で実行時に分岐している。
function transcriptPage(
  turnId: string | string[],
  options: Partial<DaemonSessionTranscriptPage> = {},
): DaemonSessionTranscriptPage {
  return {
    v: 1,
    sessionId: 'session-1',
    events: (typeof turnId === 'string' ? [turnId] : turnId).map(
      (recordId) =>
        ({ type: 'user_message_chunk', data: { recordId } }) as DaemonEvent,
    ),
    hasMore: false,
    ...(typeof turnId === 'string' ? { targetRecordId: turnId } : {}),
    ...options,
  };
}

// 【補足】ライブウィンドウに置くユーザー発言ブロックを作る（observeLiveBlocks に渡す用）。
// sourceRecordIds に turnId を入れることで、ストアは「このターンはライブ上の id のブロックにある」と判断できる。
function userBlock(
  id: string,
  turnId: string,
  promptId?: string,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'user',
    text: turnId,
    sourceRecordIds: [turnId],
    ...(promptId ? { promptId } : {}),
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

// 【補足】ライブウィンドウに置く assistant 応答ブロックを作る（ターンの先頭ではない記録を表す）。
function assistantBlock(id: string, recordId: string): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text: recordId,
    sourceRecordIds: [recordId],
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

// 【補足】daemon クライアントのモックを作る。`vi.fn<型>()` で引数・戻り値の型付きモック関数を作り、
// 各テストで mockResolvedValue 等により応答を設定する。owner はクライアント同一性の判定用オブジェクトで、
// 別の owner を渡すと「新しい接続」とみなされる。materialize は下で定義する簡易変換関数。
function createClient() {
  const getTurnIndexPage =
    vi.fn<DaemonTurnNavigationClient['getTurnIndexPage']>();
  const getTranscriptPage =
    vi.fn<DaemonTurnNavigationClient['getTranscriptPage']>();
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTurnIndexPage,
    getTranscriptPage,
    materializeTranscriptEvents: materialize,
  };
  return { client, getTurnIndexPage, getTranscriptPage };
}

// 【補足】configure 直後に非同期で始まる先頭インデックス取得（refreshHead）が終わるまで待つ。
// vi.waitFor はコールバックの expect が通るまで繰り返し待つ（ポーリング）ユーティリティ。
// `ReturnType<typeof f>` は関数 f の戻り値の型を取り出す TypeScript の型演算。
async function flushInitialHead(
  store: ReturnType<typeof createDaemonTurnNavigationStore>,
) {
  await vi.waitFor(() => expect(store.getSnapshot().mode).not.toBe('loading'));
}

// 【補足】materializeTranscriptEvents（daemon イベント → 表示用ブロック変換）のテスト用実装。
// 除外対象以外の記録 1 件につき、SDK の appendLocalUserTranscriptMessage で本物と同じ形のユーザーブロックを作る
// （ブロック ID の採番規則を本番と揃えるため）。encounteredRecordIds には除外分も含めた全記録を返す。
function materialize(
  events: readonly DaemonEvent[],
  nextBlockOrdinal: number,
  excludedRecordIds: ReadonlySet<string>,
) {
  const encounteredRecordIds = events.map(
    (event) => (event.data as { recordId: string }).recordId,
  );
  const retained = encounteredRecordIds.filter(
    (recordId) => !excludedRecordIds.has(recordId),
  );
  const blocks: DaemonTranscriptBlock[] = retained.map((recordId, offset) => {
    const state = appendLocalUserTranscriptMessage(
      {
        ...createDaemonTranscriptState(),
        nextOrdinal: nextBlockOrdinal + offset,
      },
      recordId,
    );
    return { ...state.blocks[0]!, sourceRecordIds: [recordId] };
  });
  return {
    blocks,
    nextBlockOrdinal: nextBlockOrdinal + retained.length,
    encounteredRecordIds,
  };
}

// 【補足】セッションを設定し、先頭インデックスの取得が終わって mode が 'ready' になるまで待つ共通前処理。
async function ready(
  store: ReturnType<typeof createDaemonTurnNavigationStore>,
  client: DaemonTurnNavigationClient,
) {
  store.configure({ sessionId: 'session-1', supported: true, client });
  await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
}

// 【補足】turnPage の短縮形。totalTurns を明示指定でき、「途中のページ」（start + 件数 < totalTurns）も作れる。
function indexPage(
  ids: string[],
  start = 0,
  totalTurns = start + ids.length,
): DaemonSessionTurnIndexPage {
  return turnPage(start, ids, { totalTurns });
}

describe('createDaemonTurnNavigationStore', () => {
  // 【補足】maxHistoricalPages=1 で、選択中（ジャンプ先）のターンのページが 1 枚ある状態から、ライブ端より前の履歴
  // （openBeforeLive）を開こうとすると容量不足で 'window is full' エラーになり、選択中ページと選択状態は保たれる。
  // ユーザーがジャンプして見ているページを、別ビューの読み込みが勝手に消さないことの検証。
  it('protects the legacy selected page when opening a sequential viewport', async () => {
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn-0']));
    getTranscriptPage
      .mockResolvedValueOnce(transcriptPage('turn-0'))
      .mockResolvedValueOnce(transcriptPage(['history-before-live']));
    const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 1 });
    await ready(store, client);
    const location = await store.locateOrdinal(0);
    expect(store.getSnapshot().selected).toMatchObject({
      status: 'ready',
      location,
    });
    expect(store.getSnapshot().historicalPages.has(location.pageId!)).toBe(
      true,
    );

    await expect(
      store.openBeforeLive('live', { isCurrent: () => true }),
    ).rejects.toThrow('window is full');

    const snapshot = store.getSnapshot();
    expect(snapshot.selected).toMatchObject({ status: 'ready', location });
    expect(snapshot.historicalPages.has(location.pageId!)).toBe(true);
  });

  // 【補足】上と同じ状況で、さらにビューポートがそのページをピン留め（setViewportAnchor）している場合も保護されることを検証する。
  it('retains a viewport-pinned legacy selection under sequential capacity pressure', async () => {
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn-0']));
    getTranscriptPage
      .mockResolvedValueOnce(transcriptPage('turn-0'))
      .mockResolvedValueOnce(transcriptPage(['history-before-live']));
    const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 1 });
    await ready(store, client);
    const location = await store.locateOrdinal(0);
    store.setViewportAnchor('legacy-view', location.pageId);

    await expect(
      store.openBeforeLive('live', { isCurrent: () => true }),
    ).rejects.toThrow('window is full');

    expect(store.getSnapshot().historicalPages.has(location.pageId!)).toBe(
      true,
    );
    expect(store.getSnapshot().selected).toMatchObject({
      status: 'ready',
      location,
    });
  });

  // 【補足】過去ページ上のターンを選択した後、ライブにあるターンへ選択を移すと、過去ページは「選択中」として
  // 保護されなくなり、openBeforeLive で新しいページに置き換えられる（maxHistoricalPages=1）ことを検証する。
  // ピン留めあり（true）の場合は、ピンを外すまでは置き換えられず 'window is full' になる。
  it.each([false, true])(
    'releases a historical selection after moving to live with viewport pin=%s',
    async (viewportPinned) => {
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn-0', 'turn-1']));
      getTranscriptPage
        .mockResolvedValueOnce(transcriptPage('turn-0'))
        .mockResolvedValue(transcriptPage(['history-before-live']));
      const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 1 });
      await ready(store, client);
      const historical = await store.locateOrdinal(0);
      if (viewportPinned) {
        store.setViewportAnchor('historical-reader', historical.pageId);
      }
      store.observeLiveBlocks([userBlock('live-1', 'turn-1')]);
      const live = await store.locateOrdinal(1);
      expect(live).toMatchObject({ view: 'live', blockId: 'live-1' });
      expect(store.getSnapshot().selected).toMatchObject({
        status: 'ready',
        location: live,
      });

      if (viewportPinned) {
        await expect(
          store.openBeforeLive('turn-1', { isCurrent: () => true }),
        ).rejects.toThrow('window is full');
        expect(store.getViewportSnapshot().pages.has(historical.pageId!)).toBe(
          true,
        );
        store.setViewportAnchor('historical-reader');
      }

      const rangeId = await store.openBeforeLive('turn-1', {
        isCurrent: () => true,
      });

      expect(store.getViewportSnapshot().pages.size).toBe(1);
      expect(store.getViewportSnapshot().pages.has(historical.pageId!)).toBe(
        false,
      );
      expect(store.getViewportSnapshot().ranges).toMatchObject([
        { id: rangeId, beforeRecordId: 'turn-1' },
      ]);
      expect(store.getSnapshot().selected).toMatchObject({
        status: 'ready',
        location: live,
      });
    },
  );

  // 【補足】client 無しで configure（＝切断）しても、ビューポートのスナップショット（revision・ページ・レンジ）は
  // そのまま残し connected=false にするだけ（再接続までスクロール位置を保つ）。一方、別の owner の client で
  // 再設定（＝新しい接続）すると revision が進み、古い表示に基づく検索結果などを無効にできることを検証する。
  it('keeps the frozen viewport identity on disconnect but retires it for a new owner', async () => {
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn']));
    getTranscriptPage.mockResolvedValue(transcriptPage(['old']));
    const store = createDaemonTurnNavigationStore();
    await ready(store, client);
    await store.openBeforeLive('live', { isCurrent: () => true });
    const before = store.getViewportSnapshot();
    store.configure({ sessionId: 'session-1', supported: true });
    expect(store.getViewportSnapshot()).toMatchObject({
      revision: before.revision,
      connected: false,
      pages: before.pages,
      ranges: before.ranges,
    });
    store.configure({
      sessionId: 'session-1',
      supported: true,
      client: { ...client, owner: {} },
    });
    expect(store.getViewportSnapshot().revision).toBeGreaterThan(
      before.revision,
    );
    await flushInitialHead(store);
  });

  // 【補足】openBeforeLive は、開く直前に先頭インデックスを再取得し、その最新スナップショット（'fresh'）で
  // 履歴を要求することを検証する。ユーザー発言を含まない（ツール出力だけの）ページでも逐次型レンジとして開け、
  // ターンジャンプ用の legacy レンジ（historicalRanges）には混ざらない。
  it('opens a sequential tool-only page with a fresh snapshot and no legacy range', async () => {
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    client.materializeTranscriptEvents = (events, ordinal, excluded) => ({
      ...materialize(events, ordinal, excluded),
      blocks: materialize(events, ordinal, excluded).blocks.map((block) => ({
        ...block,
        kind: 'assistant' as const,
      })),
    });
    getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn']));
    getTranscriptPage.mockResolvedValue(transcriptPage(['tool-only']));
    const store = createDaemonTurnNavigationStore();
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    getTurnIndexPage.mockResolvedValue(
      turnPage(0, ['turn'], { snapshot: 'fresh' }),
    );
    const id = await store.openBeforeLive('live', { isCurrent: () => true });
    expect(getTranscriptPage).toHaveBeenLastCalledWith({
      beforeRecordId: 'live',
      snapshot: 'fresh',
      limit: 200,
    });
    expect(store.getViewportSnapshot().ranges[0]).toMatchObject({
      id,
      beforeRecordId: 'live',
    });
    expect(store.getSnapshot().historicalRanges).toEqual([]);
    expect(store.getSnapshot().historicalPages.size).toBe(0);
  });

  // 【補足】openBeforeLive の応答待ちの間に要求が無効になった（isCurrent() が false。ユーザーが別操作をした）場合、
  // 応答が届いても取り込まずに 'History view changed' で reject することを検証する。
  // 応答 Promise は resolve 関数を外に取り出して、テスト側で好きなタイミングで完了させている。
  it('rejects a cancelled bootstrap without admitting its response', async () => {
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn']));
    let current = true;
    let resolve!: (value: DaemonSessionTranscriptPage) => void;
    getTranscriptPage.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const store = createDaemonTurnNavigationStore();
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    const pending = store.openBeforeLive('live', { isCurrent: () => current });
    await vi.waitFor(() => expect(getTranscriptPage).toHaveBeenCalled());
    current = false;
    resolve(transcriptPage(['old']));
    await expect(pending).rejects.toThrow('History view changed');
    expect(store.getViewportSnapshot().pages.size).toBe(0);
  });

  // 【補足】ライブウィンドウが先へ進んで（a1 → a2）過去ページとの接続が切れた後に、会話検索で見つけた 'a1' の位置を解決する。
  // 手順: 1) turn を locate して newer が live のレンジを作る 2) ライブを a2 に進める（revision は変えない）
  //       3) scanConversation で a1 を検索 4) locateViewportSearchHit で表示位置を解決。
  // reachable=true（ライブ端から永続履歴を遡れる）なら beforeRecordId='a2' で 1 回だけ取得して historical 位置を返し、
  // false なら通信せずに「メッセージは利用不可」で reject する。
  it.each([true, false])(
    'searches across a trimmed live boundary only when it can reopen (reachable=%s)',
    async (reachable) => {
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      const originalMaterialize = client.materializeTranscriptEvents;
      client.materializeTranscriptEvents = (...args) => {
        const result = originalMaterialize(...args);
        return {
          ...result,
          blocks: result.blocks.map((block) =>
            block.sourceRecordIds?.includes('turn')
              ? block
              : { ...block, kind: 'assistant' as const },
          ),
        };
      };
      getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn']));
      getTranscriptPage.mockResolvedValue(
        transcriptPage(['turn', 'a1'], { targetRecordId: 'turn' }),
      );
      const store = createDaemonTurnNavigationStore({
        captureLiveBoundary: () => ({
          beforeRecordId: 'a2',
          reachable,
          isCurrent: () => true,
        }),
      });
      await ready(store, client);
      store.observeLiveBlocks([assistantBlock('live-one', 'a1')]);
      await store.locateOrdinal(0);
      expect(store.getViewportSnapshot().ranges[0]?.newer.kind).toBe('live');
      const revision = store.getViewportSnapshot().revision;
      store.observeLiveBlocks([assistantBlock('live-two', 'a2')]);
      expect(store.getViewportSnapshot().revision).toBe(revision);
      getTranscriptPage.mockImplementation(async (options) =>
        transcriptPage(
          options.beforeRecordId ? ['turn', 'a1'] : ['turn', 'a1', 'a2'],
          { targetRecordId: 'turn' },
        ),
      );
      const hit = (
        await store.scanConversation('a1', { isCurrent: () => true })
      ).hits[0]!;
      expect(hit).toMatchObject({
        recordId: 'a1',
        turnId: 'turn',
        role: 'assistant',
        revision,
      });
      getTranscriptPage.mockClear();
      const location = store.locateViewportSearchHit(
        hit,
        { isCurrent: () => true },
        () => {},
      );
      if (!reachable) {
        await expect(location).rejects.toThrow(
          'Conversation search message is unavailable',
        );
        expect(getTranscriptPage).not.toHaveBeenCalled();
        return;
      }
      const located = await location;
      expect(located.view).toBe('historical');
      const block = store
        .getViewportSnapshot()
        .pages.get(located.pageId!)
        ?.blocks.find((block) => block.id === located.blockId);
      expect(block?.sourceRecordIds).toContain('a1');
      expect(getTranscriptPage).toHaveBeenCalledOnce();
      expect(getTranscriptPage).toHaveBeenCalledWith({
        beforeRecordId: 'a2',
        snapshot: 'snapshot-1',
        limit: 200,
      });
    },
  );

  // 【補足】ターンジャンプで作ったレンジ（newer=live）が、ライブ端の移動（live-1 → live-2）で切り離された後に newer 方向を読み込む。
  // ストアはまず最新スナップショットで「live-2 の手前」から遡り（late）、さらにギャップ（gap, live-1）を埋めて、
  // 最後に再び live に接続する。atRecordId（ターンへの再ジャンプ）は一切使わないこともモックで確かめる
  // （使われたら 'invalid_turn_anchor' エラーを投げる仕掛け）。
  it('recovers a trimmed live connection for a globally located range before continuing', async () => {
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn', 'live-1']));
    getTranscriptPage.mockResolvedValue(
      transcriptPage(['turn', 'live-1'], { targetRecordId: 'turn' }),
    );
    let beforeRecordId = 'live-1';
    const store = createDaemonTurnNavigationStore({
      captureLiveBoundary: () => ({
        beforeRecordId,
        reachable: true,
        isCurrent: () => true,
      }),
    });
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.observeLiveBlocks([userBlock('live-one', 'live-1')]);
    const location = await store.locateOrdinal(0);
    const rangeId = location.rangeId!;
    expect(store.getViewportSnapshot().ranges[0]?.newer.kind).toBe('live');
    beforeRecordId = 'live-2';
    store.observeLiveBlocks([
      { ...userBlock('live-two', 'live-2'), kind: 'assistant' },
    ]);
    getTurnIndexPage.mockResolvedValue(
      turnPage(0, ['turn', 'live-1'], { snapshot: 'fresh' }),
    );
    getTranscriptPage.mockClear().mockImplementation(async (options) => {
      if (options.atRecordId) throw new Error('invalid_turn_anchor');
      return transcriptPage(
        options.beforeRecordId === 'live-2'
          ? ['late']
          : options.beforeRecordId === 'late'
            ? ['gap', 'live-1']
            : ['turn'],
      );
    });
    await store.loadViewportBoundary(rangeId, 'newer', {
      isCurrent: () => true,
    });
    expect(getTranscriptPage).toHaveBeenNthCalledWith(1, {
      beforeRecordId: 'live-2',
      snapshot: 'fresh',
      limit: 200,
    });
    expect(
      [...store.getViewportSnapshot().pages.values()].flatMap((page) => [
        ...page.recordIds,
      ]),
    ).toEqual(['turn', 'gap', 'live-1']);
    expect(store.getViewportSnapshot().ranges[0]?.newer).toMatchObject({
      kind: 'loadable',
      request: { kind: 'gap', anchorRecordId: 'live-2', beforeAnchor: true },
    });
    await store.loadViewportBoundary(rangeId, 'newer', {
      isCurrent: () => true,
    });
    expect(store.getViewportSnapshot().ranges[0]?.newer.kind).toBe('live');
    expect(
      getTranscriptPage.mock.calls.every(([options]) => !options.atRecordId),
    ).toBe(true);
    expect(
      [...store.getViewportSnapshot().pages.values()].flatMap((page) => [
        ...page.recordIds,
      ]),
    ).toEqual(['turn', 'gap', 'live-1', 'late']);
  });

  // 【補足】逐次型レンジでの同様の回復。ライブにまだ重なり（'old' がライブにある＝hasLiveOverlap=true）がある間は
  // newer の読み込みをしても通信しない（不要）。重なりが無くなったら、最新スナップショットで live-2 の手前から
  // 読み込み、既知の 'old' を除いて live-1 を追加し、境界を live に戻す。
  it('recovers the new live-trim gap from the fresh before-origin', async () => {
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn']));
    getTranscriptPage.mockResolvedValue(transcriptPage(['old']));
    let beforeRecordId = 'live-1';
    const store = createDaemonTurnNavigationStore({
      captureLiveBoundary: () => ({
        beforeRecordId,
        reachable: true,
        isCurrent: () => true,
      }),
    });
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    const id = await store.openBeforeLive(beforeRecordId, {
      isCurrent: () => true,
    });
    beforeRecordId = 'live-2';
    store.observeLiveBlocks([userBlock('overlap', 'old')]);
    expect(store.hasLiveOverlap(id)).toBe(true);
    const reads = getTranscriptPage.mock.calls.length;
    await store.loadViewportBoundary(id, 'newer', { isCurrent: () => true });
    expect(getTranscriptPage).toHaveBeenCalledTimes(reads);
    store.observeLiveBlocks([]);
    expect(store.hasLiveOverlap(id)).toBe(false);
    getTurnIndexPage.mockResolvedValue(
      turnPage(0, ['turn'], { snapshot: 'fresh' }),
    );
    getTranscriptPage.mockResolvedValue(transcriptPage(['old', 'live-1']));
    await store.loadViewportBoundary(id, 'newer', { isCurrent: () => true });
    expect(getTranscriptPage).toHaveBeenLastCalledWith({
      beforeRecordId: 'live-2',
      snapshot: 'fresh',
      limit: 200,
    });
    expect(
      [...store.getViewportSnapshot().pages.values()].flatMap((page) => [
        ...page.recordIds,
      ]),
    ).toEqual(['old', 'live-1']);
    expect(store.getViewportSnapshot().ranges[0]?.newer.kind).toBe('live');
  });

  // 【補足】送信したプロンプトの 3 つの出来事 — admit（受理の記録）/ echo（ライブに自分の発言ブロックが出る）/
  // index（インデックスに turn-1 が載る）— が、どの順番で起きても turn-1 がライブの echo ブロックに正しく
  // 結び付く（promptId で突き合わせる）ことを 6 通りの順列で検証する。さらに turn-0 から newer を読み込んでも
  // turn-1 を過去ページに重複して入れずに live で止まり、echo が消えたら turn-1 の位置も消えることを確かめる。
  // `(...order)` は残余引数（rest parameter）で、it.each の各行の要素を配列として受け取る。
  it.each([
    ['admit', 'echo', 'index'],
    ['echo', 'admit', 'index'],
    ['echo', 'index', 'admit'],
    ['index', 'admit', 'echo'],
    ['index', 'echo', 'admit'],
    ['admit', 'index', 'echo'],
  ])('reconciles exact queued identity in %s/%s/%s order', async (...order) => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(indexPage(['turn-0']));
    await ready(store, client);
    const echo = appendLocalUserTranscriptMessage(
      createDaemonTranscriptState(),
      'same text',
    ).blocks[0]!;
    for (const step of order) {
      if (step === 'admit')
        store.recordPromptAdmitted({
          promptId: 'prompt-turn-1',
          label: 'same text',
        });
      if (step === 'echo')
        store.observeLiveBlocks([
          { ...echo, meta: { promptId: 'prompt-turn-1' } },
        ]);
      if (step === 'index') {
        getTurnIndexPage.mockResolvedValue(indexPage(['turn-0', 'turn-1']));
        await store.refreshHead();
      }
    }
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage(['turn-0'], {
          targetRecordId: 'turn-0',
          hasMore: true,
          nextCursor: 'after-0',
        }),
      )
      .mockResolvedValueOnce(transcriptPage(['turn-1']));
    expect(await store.locateOrdinal(1)).toMatchObject({
      view: 'live',
      blockId: echo.id,
    });
    const location = await store.locateOrdinal(0);
    await store.loadNewer(location.rangeId!);
    expect(
      [...store.getSnapshot().historicalPages.values()].some((page) =>
        page.recordIds.has('turn-1'),
      ),
    ).toBe(false);
    expect(store.getSnapshot().historicalRanges[0]?.newer).toEqual({
      kind: 'live',
    });
    store.observeLiveBlocks([]);
    expect(store.getSnapshot().locations.has('turn-1')).toBe(false);
  });

  // 【補足】ライブの echo ブロックとターンの対応付けは promptId の一致だけで行い、本文が同じ（'turn-0'）でも
  // promptId が違えば結び付けない。また巻き戻し（session.rewound）後のインデックス再取得で対応は破棄される。
  it('does not bind a queued echo by text or retain its identity after rewind', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValue(indexPage(['turn-0']));
    await ready(store, client);
    const echo = appendLocalUserTranscriptMessage(
      createDaemonTranscriptState(),
      'turn-0',
    ).blocks[0]!;
    store.observeLiveBlocks([
      { ...echo, meta: { promptId: 'different-prompt' } },
    ]);
    expect(store.getSnapshot().locations.size).toBe(0);
    store.observeLiveBlocks([{ ...echo, meta: { promptId: 'prompt-turn-0' } }]);
    expect(store.getSnapshot().locations.get('turn-0')?.view).toBe('live');
    store.handleSessionEvent('session.rewound');
    await store.refreshHead();
    expect(store.getSnapshot().locations.size).toBe(0);
  });

  // 【補足】older 方向の読み込みが失敗してエラー状態になった後、newer 方向の読み込みで最古ページが追い出されると
  // older 境界は作り直されて loadable になる。その時点で古いエラーは無意味なので消え、retry() は何も再要求しない
  // （getTranscriptPage は計 4 回のまま）ことを検証する。
  it('clears a boundary error when opposite-direction eviction repairs the boundary', async () => {
    const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 2 });
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(
      indexPage(['turn-0', 'turn-1', 'turn-2']),
    );
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage(['turn-1'], {
          targetRecordId: 'turn-1',
          hasOlder: true,
          hasMore: true,
          nextCursor: 'after-1',
        }),
      )
      .mockResolvedValueOnce(
        transcriptPage(['turn-0'], { hasMore: true, nextCursor: 'before-0' }),
      )
      .mockRejectedValueOnce(new Error('older timeout'))
      .mockResolvedValueOnce(transcriptPage(['turn-2']));
    await ready(store, client);
    const location = await store.locateOrdinal(1);
    await store.loadOlder(location.rangeId!);
    await expect(store.loadOlder(location.rangeId!)).rejects.toThrow(
      'older timeout',
    );
    expect(store.getSnapshot().error?.operation).toBe('older');
    await store.loadNewer(location.rangeId!);
    expect(store.getSnapshot().historicalRanges[0]?.older.kind).toBe(
      'loadable',
    );
    expect(store.getSnapshot().error).toBeUndefined();
    await store.retry();
    expect(getTranscriptPage).toHaveBeenCalledTimes(4);
  });

  // 【補足】インデックス（メタデータ）取得の失敗は、その後の無関係な境界読み込みの成功では消えずに残り、
  // retry() で失敗した序数 0 のページを同じスナップショットで再取得することを検証する。
  it('retries an independent metadata failure after a successful boundary load', async () => {
    const store = createDaemonTurnNavigationStore({ indexPageSize: 1 });
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(indexPage(['turn-1'], 1, 2))
      .mockRejectedValueOnce(new Error('index timeout'))
      .mockResolvedValue(indexPage(['turn-0'], 0, 2));
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage(['turn-1'], {
          targetRecordId: 'turn-1',
          hasOlder: true,
        }),
      )
      .mockResolvedValueOnce(transcriptPage(['turn-0']));
    await ready(store, client);
    const location = await store.locateOrdinal(1);
    await expect(store.loadOrdinal(0)).rejects.toThrow('index timeout');
    await store.loadOlder(location.rangeId!);
    expect(store.getSnapshot().error).toMatchObject({
      operation: 'index',
      ordinal: 0,
    });
    await store.retry();
    expect(getTurnIndexPage).toHaveBeenCalledTimes(3);
    expect(getTurnIndexPage).toHaveBeenLastCalledWith({
      start: 0,
      snapshot: 'snapshot-1',
      limit: 1,
    });
    expect(store.getSnapshot().error).toBeUndefined();
  });

  // 【補足】'window is full' は再試行可能（retryable=true）なエラー。選択ページを別のターンへ移して保護対象が
  // 変われば、retry() で同じ読み込みが成功し、古いページ（turn-3）が追い出されることを検証する。
  it('allows a window-full retry after the selected page moves', async () => {
    const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 2 });
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(
      indexPage(['turn-3', 'turn-4', 'turn-5']),
    );
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage(['turn-3'], {
          targetRecordId: 'turn-3',
          hasMore: true,
          nextCursor: 'after-3',
        }),
      )
      .mockResolvedValueOnce(
        transcriptPage(['turn-4'], { hasMore: true, nextCursor: 'after-4' }),
      )
      .mockResolvedValue(transcriptPage(['turn-5']));
    await ready(store, client);
    const location = await store.locateOrdinal(0);
    await store.loadNewer(location.rangeId!);
    await expect(store.loadNewer(location.rangeId!)).rejects.toThrow(
      'window is full',
    );
    expect(store.getSnapshot().error?.retryable).toBe(true);
    await store.locateOrdinal(1);
    await store.retry();
    expect(getTranscriptPage).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot().error).toBeUndefined();
    expect(
      [...store.getSnapshot().historicalPages.values()].flatMap((page) => [
        ...page.recordIds,
      ]),
    ).toEqual(['turn-4', 'turn-5']);
  });

  // 【補足】daemon がターンナビ機能に対応していない（supported=false）なら 'legacy' モードのままで、通信もしない。
  it('stays legacy and issues no request when the capability is absent', () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();

    store.configure({ sessionId: 'session-1', supported: false, client });

    expect(store.getSnapshot().mode).toBe('legacy');
    expect(getTurnIndexPage).not.toHaveBeenCalled();
  });

  // 【補足】12 ターン・最大 3 ページの総合シナリオ。モックの getTranscriptPage は 2 件ずつ返す疑似サーバーで、
  // 要求の種類（atRecordId=ジャンプ / beforeRecordId=遡り / cursor=前方カーソル）に応じてページを切り出す。
  // 1. turn-8 にジャンプし、選択を 8→6→4→2 と動かしながら older を読む。上限 3 ページなので新しい側が追い出され、
  //    記録の重複は常に無い。最後は turn-0〜5 が残り、newer 境界は「turn-8 と turn-5 の間のギャップ」要求になる。
  // 2. 選択を 4→6→8 と動かしながら newer を読むと、ギャップを遡り要求で埋めつつ前方カーソルへ復帰し、
  //    最後は 'forward:10' のカーソルで末尾まで読み終えて newer は 'end' になる。
  it('recovers evicted newer pages through backward-only gaps and resumes forward cursors', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `turn-${i}`);
    const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 3 });
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(indexPage(ids));
    getTranscriptPage.mockImplementation(async (options) => {
      let start: number;
      let backward = false;
      if (options.atRecordId) {
        expect(options.snapshot).toBe('snapshot-1');
        start = ids.indexOf(options.atRecordId);
      } else if (options.beforeRecordId) {
        expect(options.snapshot).toBe('snapshot-1');
        start = Math.max(0, ids.indexOf(options.beforeRecordId) - 2);
        backward = true;
      } else {
        expect(options.cursor).toMatch(/^forward:/);
        expect(options.snapshot).toBeUndefined();
        start = Number(options.cursor!.split(':')[1]);
      }
      const end = Math.min(start + 2, ids.length);
      const hasMore = backward ? start > 0 : end < ids.length;
      return transcriptPage(ids.slice(start, end), {
        ...(options.atRecordId
          ? { targetRecordId: options.atRecordId, hasOlder: start > 0 }
          : {}),
        hasMore,
        ...(hasMore
          ? {
              nextCursor: `${backward ? 'backward' : 'forward'}:${backward ? start : end}`,
            }
          : {}),
      });
    });
    await ready(store, client);
    const location = await store.locateOrdinal(8);
    const rangeId = location.rangeId!;
    const records = () =>
      store
        .getSnapshot()
        .historicalRanges[0]!.pageIds.flatMap((pageId) => [
          ...store.getSnapshot().historicalPages.get(pageId)!.recordIds,
        ]);
    for (const selected of [8, 6, 4, 2]) {
      await store.locateOrdinal(selected);
      await store.loadOlder(rangeId);
      expect(store.getSnapshot().historicalPages.size).toBeLessThanOrEqual(3);
      expect(new Set(records()).size).toBe(records().length);
    }
    expect(records()).toEqual(ids.slice(0, 6));
    expect(store.getSnapshot().historicalRanges[0]!.newer).toMatchObject({
      kind: 'loadable',
      request: {
        kind: 'gap',
        anchorRecordId: 'turn-8',
        afterRecordId: 'turn-5',
      },
    });
    for (const selected of [4, 6, 8]) {
      await store.locateOrdinal(selected);
      await store.loadNewer(rangeId);
      expect(records()).toEqual(ids.slice(selected - 2, selected + 4));
      expect(store.getSnapshot().historicalPages.size).toBe(3);
      expect(store.getSnapshot().error).toBeUndefined();
    }
    expect(getTranscriptPage).toHaveBeenLastCalledWith({
      cursor: 'forward:10',
      limit: 200,
    });
    expect(store.getSnapshot().historicalRanges[0]!.newer).toEqual({
      kind: 'end',
    });
  });

  // 【補足】newer 側のギャップ回復中の 3 つの異常系を検証する（前準備で turn-3 → 2 → 1 と遡り、turn-3 が追い出された状態）:
  //   - overlap    : 応答が既知の記録と全部重なる → 重複を入れず、境界は 'end'
  //   - disconnect : 応答待ちの間に切断（client 無しで configure）→ 遅れて届いた応答は捨て、ページは変えない
  //   - no-progress: 何度読んでも進まない → 無限ループせず 'did not advance' エラー（retryable）にする
  it.each(['overlap', 'disconnect', 'no-progress'] as const)(
    'guards %s while recovering a newer gap',
    async (scenario) => {
      const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 2 });
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage.mockResolvedValue(
        indexPage(['turn-0', 'turn-1', 'turn-2', 'turn-3']),
      );
      getTranscriptPage
        .mockResolvedValueOnce(
          transcriptPage(['turn-3'], {
            targetRecordId: 'turn-3',
            hasOlder: true,
          }),
        )
        .mockResolvedValueOnce(
          transcriptPage(['turn-2'], {
            hasMore: true,
            nextCursor: 'backward-2',
          }),
        )
        .mockResolvedValueOnce(
          transcriptPage(['turn-1'], {
            hasMore: true,
            nextCursor: 'backward-1',
          }),
        );
      await ready(store, client);
      const location = await store.locateOrdinal(3);
      await store.loadOlder(location.rangeId!);
      await store.locateOrdinal(2);
      await store.loadOlder(location.rangeId!);
      const before = store.getSnapshot().historicalPages;
      expect(store.getSnapshot().historicalRanges[0]?.newer).toMatchObject({
        kind: 'loadable',
        request: { kind: 'gap' },
      });
      if (scenario === 'overlap') {
        getTranscriptPage.mockResolvedValue(
          transcriptPage(['turn-0', 'turn-1', 'turn-2', 'turn-3'], {
            targetRecordId: 'turn-3',
          }),
        );
        await store.loadNewer(location.rangeId!);
        const records = [
          ...store.getSnapshot().historicalPages.values(),
        ].flatMap((page) => [...page.recordIds]);
        expect(records).toEqual(['turn-2', 'turn-3']);
        expect(store.getSnapshot().historicalRanges[0]?.newer).toEqual({
          kind: 'end',
        });
      } else if (scenario === 'disconnect') {
        let finish!: (page: DaemonSessionTranscriptPage) => void;
        getTranscriptPage.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        const pending = store.loadNewer(location.rangeId!);
        store.configure({ sessionId: 'session-1', supported: true });
        finish(
          transcriptPage(['turn-3'], {
            targetRecordId: 'turn-3',
            hasOlder: true,
          }),
        );
        await pending;
        expect(getTranscriptPage).toHaveBeenCalledTimes(4);
        expect(store.getSnapshot().historicalPages).toBe(before);
        expect(store.getSnapshot().historicalRanges[0]?.newer.kind).toBe(
          'loadable',
        );
      } else {
        getTranscriptPage.mockResolvedValue(
          transcriptPage(['turn-3'], {
            targetRecordId: 'turn-3',
            hasOlder: true,
          }),
        );
        await expect(store.loadNewer(location.rangeId!)).rejects.toThrow(
          'did not advance',
        );
        expect(getTranscriptPage).toHaveBeenCalledTimes(5);
        expect(store.getSnapshot().historicalPages).toBe(before);
        expect(store.getSnapshot().error).toMatchObject({
          operation: 'newer',
          retryable: true,
        });
      }
    },
  );

  // 【補足】接続時に取得するのは最新（末尾）のインデックスページ 1 枚だけ（limit=200）で、全 802 ターンを読まなくても
  // 総ターン数（totalTurns）は正確に公開されることを検証する（巨大セッションでも初期表示を軽くするため）。
  it('loads only the newest index page while exposing the exact total', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(800, ['turn-800', 'turn-801'], { totalTurns: 802 }),
    );

    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    expect(getTurnIndexPage).toHaveBeenCalledWith({ limit: 200 });
    expect(store.getSnapshot()).toMatchObject({
      mode: 'ready',
      totalTurns: 802,
      effectiveTurnCount: 802,
    });
    expect([...store.getSnapshot().indexPages.keys()]).toEqual([800]);
  });

  // 【補足】1 ページ内に同じ turnId が重複する不正なインデックス応答は受け入れず、'degraded'（初期取得エラー）にする。
  // daemon の応答を信頼しすぎない防御的チェックの検証。
  it('rejects duplicate durable identities in one index page', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0', 'turn-0'], { totalTurns: 2 }),
    );

    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    expect(store.getSnapshot()).toMatchObject({
      mode: 'degraded',
      fallbackReason: 'initial_error',
      indexPages: new Map(),
    });
  });

  // 【補足】先頭インデックス取得の途中で、同じ owner を持つ client（`{ ...client }` は浅いコピーで owner は同一参照）で
  // 再 configure しても、進行中の要求は捨てずにそのまま使い、2 回目の取得もしないことを検証する
  // （React の再レンダーで configure が繰り返し呼ばれても無駄な通信をしないため）。
  it('keeps an in-flight request across equivalent owner bindings', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    let resolveHead!: (page: DaemonSessionTurnIndexPage) => void;
    getTurnIndexPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHead = resolve;
        }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });

    store.configure({
      sessionId: 'session-1',
      supported: true,
      client: { ...client },
    });
    resolveHead(turnPage(0, ['turn-0'], { totalTurns: 1 }));
    await flushInitialHead(store);

    expect(store.getSnapshot()).toMatchObject({ mode: 'ready', totalTurns: 1 });
    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】任意の序数（200）のインデックスを読むときは、ページ境界に揃えた start=200 で、先頭取得時と同じ
  // スナップショット（'snapshot-1'。凍結された時点）を指定して要求することを検証する（途中で会話が伸びても位置がずれない）。
  it('loads an aligned frozen metadata page for an arbitrary ordinal', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(800, ['turn-800'], { totalTurns: 801 }))
      .mockResolvedValueOnce(turnPage(200, ['turn-200'], { totalTurns: 801 }));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    await store.loadOrdinal(200);

    expect(getTurnIndexPage).toHaveBeenLastCalledWith({
      snapshot: 'snapshot-1',
      start: 200,
      limit: 200,
    });
    expect([...store.getSnapshot().indexPages.keys()]).toEqual([800, 200]);
  });

  // 【補足】同じスナップショットのはずなのに、既存ページと重なる序数 1 の turnId が食い違う（wrong-turn-1）ページは
  // 'Frozen turn-index page changed' として拒否し、キャッシュに入れずにエラー（operation='index'）として記録する。
  it('rejects conflicting overlap from an arbitrary metadata page', async () => {
    const store = createDaemonTurnNavigationStore({ indexPageSize: 2 });
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(
        turnPage(1, ['turn-1', 'turn-2'], { totalTurns: 3 }),
      )
      .mockResolvedValueOnce(
        turnPage(0, ['turn-0', 'wrong-turn-1'], { totalTurns: 3 }),
      );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    await expect(store.loadOrdinal(0)).rejects.toThrow(
      'Frozen turn-index page changed',
    );

    expect([...store.getSnapshot().indexPages.keys()]).toEqual([1]);
    expect(store.getSnapshot().error).toMatchObject({
      operation: 'index',
      ordinal: 0,
    });
  });

  // 【補足】インデックスページ数の上限（maxIndexPages=2）を超えたら、先頭ページ（800）は残し、選択されていない
  // ページ（0）を追い出す。追い出しても総ターン数（totalTurns）は変わらない。
  it('evicts unselected metadata pages without changing the logical count', async () => {
    const store = createDaemonTurnNavigationStore({ maxIndexPages: 2 });
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(800, ['turn-800'], { totalTurns: 801 }))
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 801 }))
      .mockResolvedValueOnce(turnPage(200, ['turn-200'], { totalTurns: 801 }));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    await store.loadOrdinal(0);

    await store.loadOrdinal(200);

    expect([...store.getSnapshot().indexPages.keys()]).toEqual([800, 200]);
    expect(store.getSnapshot().totalTurns).toBe(801);
  });

  // 【補足】上限 1 ページでは「先頭ページ」と「選択中ターンのページ」の両方を保持できないので、ターンナビを諦めて
  // 'legacy' モード（fallbackReason='too_large'）へ退避し、キャッシュも空にすることを検証する。
  it('falls back when the selected and head metadata pages cannot both fit', async () => {
    const store = createDaemonTurnNavigationStore({ maxIndexPages: 1 });
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(2, ['turn-2'], { totalTurns: 3 }))
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 3 }));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    await expect(store.locateOrdinal(0)).rejects.toThrow(
      'Turn-index page exceeds the cache budget',
    );

    expect(store.getSnapshot()).toMatchObject({
      mode: 'legacy',
      fallbackReason: 'too_large',
      indexPages: new Map(),
    });
  });

  // 【補足】序数 0 のインデックス取得が一時的に失敗したら、エラーに序数 0 を記録し、retry() でまさにその序数を再取得する。
  it('retries the exact failed metadata ordinal', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(800, ['turn-800'], { totalTurns: 801 }))
      .mockRejectedValueOnce(new Error('temporary metadata failure'))
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 801 }));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    await expect(store.loadOrdinal(0)).rejects.toThrow(
      'temporary metadata failure',
    );
    expect(store.getSnapshot().error).toMatchObject({
      operation: 'index',
      ordinal: 0,
    });

    await store.retry();

    expect(store.getSnapshot().indexPages.get(0)?.turns[0]?.turnId).toBe(
      'turn-0',
    );
  });

  // 【補足】先頭インデックスを再取得してスナップショットが snapshot-2 に変わっても、末尾にターンが追加されただけ
  // （append 互換）なら、既に読んだ序数 0 のページは snapshot-1 のまま有効。そのターンを開くときも、
  // そのページが持つ snapshot-1 で過去ページを要求することを検証する。
  it('keeps an older page snapshot after an append-compatible head refresh', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(
        turnPage(800, ['turn-800'], {
          totalTurns: 801,
          snapshot: 'snapshot-1',
        }),
      )
      .mockResolvedValueOnce(
        turnPage(0, ['turn-0'], {
          totalTurns: 801,
          snapshot: 'snapshot-1',
        }),
      )
      .mockResolvedValueOnce(
        turnPage(800, ['turn-800', 'turn-801'], {
          totalTurns: 802,
          snapshot: 'snapshot-2',
        }),
      );
    getTranscriptPage.mockResolvedValueOnce(transcriptPage('turn-0'));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    await store.loadOrdinal(0);

    await store.refreshHead();
    await store.locateOrdinal(0);

    expect(getTranscriptPage).toHaveBeenCalledWith({
      atRecordId: 'turn-0',
      snapshot: 'snapshot-1',
      limit: 200,
    });
  });

  // 【補足】序数 0 のページを snapshot-1 で取得中に、先頭の再取得で snapshot-2（ターン追加のみ）に進んだ場合でも、
  // 遅れて届いた snapshot-1 のページは互換なので捨てずに取り込む（総ターン数は新しい 802）ことを検証する。
  it('admits an old-snapshot metadata page across a compatible append', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    let resolveOlder!: (page: DaemonSessionTurnIndexPage) => void;
    getTurnIndexPage
      .mockResolvedValueOnce(
        turnPage(800, ['turn-800'], {
          totalTurns: 801,
          snapshot: 'snapshot-1',
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOlder = resolve;
          }),
      )
      .mockResolvedValueOnce(
        turnPage(800, ['turn-800', 'turn-801'], {
          totalTurns: 802,
          snapshot: 'snapshot-2',
        }),
      );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    const loading = store.loadOrdinal(0);
    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(2));
    await store.refreshHead();
    resolveOlder(
      turnPage(0, ['turn-0'], {
        totalTurns: 801,
        snapshot: 'snapshot-1',
      }),
    );
    await loading;

    expect(store.getSnapshot().totalTurns).toBe(802);
    expect(store.getSnapshot().indexPages.get(0)?.snapshot).toBe('snapshot-1');
  });

  // 【補足】一度切断（client 無し）してから同じ client で再接続すると、切断中に増えたかもしれないターンを反映するため
  // 先頭インデックスを再取得する（totalTurns が 1 → 2 になる）。
  it('refreshes the head when the same session owner reconnects', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 1 }))
      .mockResolvedValueOnce(
        turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2 }),
      );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    store.configure({ sessionId: 'session-1', supported: true });
    store.configure({ sessionId: 'session-1', supported: true, client });
    await vi.waitFor(() => expect(store.getSnapshot().totalTurns).toBe(2));
    expect(getTurnIndexPage).toHaveBeenCalledTimes(2);

    expect(store.getSnapshot().totalTurns).toBe(2);
  });

  // 【補足】ライブに無いターンを locate すると、atRecordId（ターン ID）＋インデックスページのスナップショットで過去ページを取得し、
  // historical の位置（ページ ID で名前空間化されたブロック ID）を返すことを検証する。
  it('opens an arbitrary turn with the snapshot carried by its index page', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    getTranscriptPage.mockResolvedValueOnce(transcriptPage('turn-0'));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    const location = await store.locateOrdinal(0);

    expect(getTranscriptPage).toHaveBeenCalledWith({
      atRecordId: 'turn-0',
      snapshot: 'snapshot-1',
      limit: 200,
    });
    expect(location).toMatchObject({
      turnId: 'turn-0',
      blockId: 'history-page-1:user-1',
      view: 'historical',
    });
  });

  // 【補足】newer 境界の読み込みが 409（スナップショット失効）で失敗したら、どのレンジ・どの方向かをエラーに記録する。
  // 409 を受けてストアは先頭インデックスを再取得するが、その後もエラー情報は残り、retry() で同じ境界を再読み込みできる。
  // `Object.assign(new Error(...), { status: 409 })` は HTTP ステータス付きのエラーを手軽に作る書き方。
  it('retains and retries the exact failed range boundary', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 1 }))
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 1 }));
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage('turn-0', { hasMore: true, nextCursor: 'next-1' }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('snapshot unavailable'), { status: 409 }),
      )
      .mockResolvedValueOnce(transcriptPage('turn-1'));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    await store.locateOrdinal(0);
    const rangeId = store.getSnapshot().historicalRanges[0]!.id;

    await expect(store.loadNewer(rangeId)).rejects.toThrow(
      'snapshot unavailable',
    );
    expect(store.getSnapshot().error).toMatchObject({
      operation: 'newer',
      rangeId,
      retryable: true,
    });
    await vi.waitFor(() => expect(getTurnIndexPage).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot().error).toMatchObject({
      operation: 'newer',
      rangeId,
    });

    await store.retry();

    expect(store.getSnapshot().historicalRanges[0]?.newer).toEqual({
      kind: 'end',
    });
    expect(store.getSnapshot().historicalPages.size).toBe(2);
  });

  // 【補足】loadViewportBoundary の beforeAdmit コールバック（取り込み直前にスクロール位置などを記録するためのフック）が
  // 「要求がまだ有効なとき」だけ、取り込み「前」（ページがまだ 1 枚）に呼ばれることを 3 パターンで検証する:
  //   - current               : 呼ばれて、ページが 2 枚に増える
  //   - cancel-before-response: 応答前に無効化 → 呼ばれず、取り込まれない
  //   - cancel-in-callback    : コールバック内で無効化 → 呼ばれるが、取り込まれない
  it.each(['current', 'cancel-before-response', 'cancel-in-callback'])(
    'runs the pre-admission capture only for the current boundary: %s',
    async (mode) => {
      const store = createDaemonTurnNavigationStore();
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn-0']));
      let resolveBoundary!: (page: DaemonSessionTranscriptPage) => void;
      getTranscriptPage
        .mockResolvedValueOnce(
          transcriptPage('turn-0', { hasMore: true, nextCursor: 'next-1' }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveBoundary = resolve;
            }),
        );
      await ready(store, client);
      const location = await store.locateOrdinal(0);
      let current = true;
      const beforeAdmit = vi.fn(() => {
        expect(store.getViewportSnapshot().pages.size).toBe(1);
        if (mode === 'cancel-in-callback') current = false;
      });
      const loading = store.loadViewportBoundary(
        location.rangeId!,
        'newer',
        { isCurrent: () => current },
        beforeAdmit,
      );
      if (mode === 'cancel-before-response') current = false;
      resolveBoundary(transcriptPage('turn-1'));
      await loading;
      expect(beforeAdmit).toHaveBeenCalledTimes(
        mode === 'cancel-before-response' ? 0 : 1,
      );
      expect(store.getViewportSnapshot().pages.size).toBe(
        mode === 'current' ? 2 : 1,
      );
    },
  );

  // 【補足】newer 境界の読み込み中に切断すると、境界は loading から元の loadable（カーソル next-1）へ即座に戻り、
  // 遅れて届いた応答は取り込まない。境界が loading のまま固まって二度と読めなくなる事態を防ぐ。
  it('releases a loading boundary when its session owner disconnects', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    let resolveBoundary!: (page: DaemonSessionTranscriptPage) => void;
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage('turn-0', { hasMore: true, nextCursor: 'next-1' }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBoundary = resolve;
          }),
      );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    await store.locateOrdinal(0);
    const rangeId = store.getSnapshot().historicalRanges[0]!.id;
    const loading = store.loadNewer(rangeId);
    await vi.waitFor(() => expect(getTranscriptPage).toHaveBeenCalledTimes(2));

    store.configure({ sessionId: 'session-1', supported: true });
    expect(store.getSnapshot().historicalRanges[0]?.newer).toEqual({
      kind: 'loadable',
      request: { kind: 'cursor', cursor: 'next-1' },
    });
    resolveBoundary(transcriptPage('turn-1'));
    await loading;

    expect(store.getSnapshot().historicalPages.size).toBe(1);
    expect(store.getSnapshot().historicalRanges[0]?.newer.kind).toBe(
      'loadable',
    );
  });

  // 【補足】レンジの境界を読み込み中に、別ターンへのジャンプでそのレンジが追い出された（maxHistoricalPages=1）場合、
  // 遅れて届いた応答（turn-late）は捨てられ、新しい選択（turn-1）とそのレンジだけが残り、エラーにもならない。
  it('drops a boundary result after its range is evicted', async () => {
    const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 1 });
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2 }),
    );
    let resolveBoundary!: (page: DaemonSessionTranscriptPage) => void;
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage('turn-0', { hasMore: true, nextCursor: 'next-1' }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBoundary = resolve;
          }),
      )
      .mockResolvedValueOnce(transcriptPage('turn-1'));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    await store.locateOrdinal(0);
    const oldRangeId = store.getSnapshot().historicalRanges[0]!.id;
    const loading = store.loadNewer(oldRangeId);
    await vi.waitFor(() => expect(getTranscriptPage).toHaveBeenCalledTimes(2));

    await store.locateOrdinal(1);
    resolveBoundary(transcriptPage('turn-late'));
    await loading;

    expect(store.getSnapshot().selected).toMatchObject({
      ordinal: 1,
      turnId: 'turn-1',
      status: 'ready',
    });
    expect(store.getSnapshot().historicalRanges).toHaveLength(1);
    expect(store.getSnapshot().historicalRanges[0]?.id).not.toBe(oldRangeId);
    expect(store.getSnapshot().error).toBeUndefined();
  });

  // 【補足】ターンの記録 ID（turn-0）を sourceRecordIds に持つブロックがライブにあれば、過去ページを取得せず
  // そのライブブロックの位置を返す（不要な通信をしない）。
  it('uses an exact live source record locator without loading history', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.observeLiveBlocks([userBlock('live-user-1', 'turn-0')]);

    await expect(store.locateOrdinal(0)).resolves.toMatchObject({
      blockId: 'live-user-1',
      view: 'live',
    });
    expect(getTranscriptPage).not.toHaveBeenCalled();
  });

  // 【補足】ライブとの接続判定はユーザー発言だけでなく assistant 等の記録でも行う。newer の読み込みで
  // ライブにある assistant-live に到達したら境界は 'live' になる。途中で supported=false → true と切り替えているのは、
  // 再設定後もライブの記録 ID がページテーブルへ正しく伝わり直すことを確かめるため【推測】。
  it('detects a historical boundary that overlaps a non-user live record', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage('turn-0', { hasMore: true, nextCursor: 'next-1' }),
      )
      .mockResolvedValueOnce(transcriptPage('assistant-live'));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.observeLiveBlocks([
      assistantBlock('live-assistant-1', 'assistant-live'),
    ]);
    store.configure({ sessionId: 'session-1', supported: false });
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    await store.locateOrdinal(0);
    const rangeId = store.getSnapshot().historicalRanges[0]!.id;

    await store.loadNewer(rangeId);

    expect(store.getSnapshot().historicalRanges[0]?.newer).toEqual({
      kind: 'live',
    });
  });

  // 【補足】インデックス取得前に 2 つのプロンプトを受理（同じラベル）→ 仮ターン 2 件で effectiveTurnCount=2。
  // インデックスに promptId='prompt-exact' の turn-0 が載ると、ラベルではなく promptId が一致する仮ターンだけが
  // 正式ターンに置き換わり（prompt-other は仮のまま）、turn-0 の位置は受理時の blockId（live-user-1）になる。
  // ライブに他のブロックが増えても位置は変わらず、ライブブロックが消えると位置も消える。
  it('reconciles an admitted prompt only by exact prompt identity', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    let resolveHead!: (page: DaemonSessionTurnIndexPage) => void;
    getTurnIndexPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHead = resolve;
        }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    store.recordPromptAdmitted({
      promptId: 'prompt-exact',
      label: 'same label',
      blockId: 'live-user-1',
    });
    store.recordPromptAdmitted({
      promptId: 'prompt-other',
      label: 'same label',
      blockId: 'live-user-2',
    });
    const localBlock = {
      ...userBlock('live-user-1', 'local-only'),
      sourceRecordIds: [],
    };
    store.observeLiveBlocks([localBlock]);
    expect(store.getSnapshot().effectiveTurnCount).toBe(2);

    const page = turnPage(0, ['turn-0'], { totalTurns: 1 });
    page.turns[0] = { ...page.turns[0]!, promptId: 'prompt-exact' };
    resolveHead(page);
    await flushInitialHead(store);

    expect(store.getSnapshot().provisionalTurns).toMatchObject([
      { promptId: 'prompt-other', label: 'same label' },
    ]);
    expect(store.getSnapshot().effectiveTurnCount).toBe(2);
    expect(store.getSnapshot().locations.get('turn-0')).toMatchObject({
      blockId: 'live-user-1',
      view: 'live',
    });

    store.observeLiveBlocks([
      localBlock,
      assistantBlock('live-assistant', 'assistant-live'),
    ]);
    expect(store.getSnapshot().locations.get('turn-0')?.blockId).toBe(
      'live-user-1',
    );

    store.observeLiveBlocks([]);
    expect(store.getSnapshot().locations.has('turn-0')).toBe(false);
  });

  // 【補足】上とは逆に、インデックスが先に届き、後から受理（recordPromptAdmitted）が来た場合（競合 race の逆順）。
  // 仮ターンは作らず、promptId が一致する turn-0 にライブブロックの位置（別名 alias）を直接結び付ける。
  it('attaches an exact live alias when metadata wins the admission race', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    const page = turnPage(0, ['turn-0'], { totalTurns: 1 });
    page.turns[0] = { ...page.turns[0]!, promptId: 'prompt-exact' };
    getTurnIndexPage.mockResolvedValueOnce(page);
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.observeLiveBlocks([
      { ...userBlock('live-user-1', 'local-only'), sourceRecordIds: [] },
    ]);

    store.recordPromptAdmitted({
      promptId: 'prompt-exact',
      label: 'prompt',
      blockId: 'live-user-1',
    });

    expect(store.getSnapshot().provisionalTurns).toHaveLength(0);
    expect(store.getSnapshot().locations.get('turn-0')).toEqual({
      turnId: 'turn-0',
      blockId: 'live-user-1',
      view: 'live',
    });
  });

  // 【補足】promptId が一致しなくても、仮ターンのブロック（live-user-1）が記録 ID turn-0 を持っていれば、
  // インデックスの turn-0 と同一とみなして仮ターンを解消する（ターン数は 1 のまま二重に数えない）。
  it('reconciles a provisional by exact live record identity', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    let resolveHead!: (page: DaemonSessionTurnIndexPage) => void;
    getTurnIndexPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHead = resolve;
        }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    store.recordPromptAdmitted({
      promptId: 'local-prompt',
      label: 'prompt',
      blockId: 'live-user-1',
    });
    store.observeLiveBlocks([userBlock('live-user-1', 'turn-0')]);

    resolveHead(turnPage(0, ['turn-0'], { totalTurns: 1 }));
    await flushInitialHead(store);

    expect(store.getSnapshot().provisionalTurns).toHaveLength(0);
    expect(store.getSnapshot().effectiveTurnCount).toBe(1);
  });

  // 【補足】blockId 無しで受理された仮ターンは、同じ promptId を持つライブブロックが現れたときにその位置を得て、
  // ブロックが消えると位置も外れる（仮ターン自体はインデックスに載るまで残る）。
  it('attaches and clears a provisional locator by exact live prompt identity', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(turnPage(0, [], { totalTurns: 0 }));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.recordPromptAdmitted({
      promptId: 'prompt-live',
      label: 'prompt',
    });

    store.observeLiveBlocks([
      userBlock('live-user-1', 'turn-live', 'prompt-live'),
    ]);
    expect(store.getSnapshot().provisionalTurns[0]?.blockId).toBe(
      'live-user-1',
    );

    store.observeLiveBlocks([]);
    expect(store.getSnapshot().provisionalTurns[0]?.blockId).toBeUndefined();
  });

  // 【補足】インデックスに載らない仮ターンが上限（ここでは indexPageSize=1）を超えて溜まりそうになったら、
  // メモリが際限なく増えるのを防ぐため 'legacy' モードへ退避し、仮ターンも捨てる。
  it('falls back before unreconciled provisional metadata can grow unbounded', async () => {
    const store = createDaemonTurnNavigationStore({ indexPageSize: 1 });
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(turnPage(0, [], { totalTurns: 0 }));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.recordPromptAdmitted({ promptId: 'prompt-1', label: 'one' });

    store.recordPromptAdmitted({ promptId: 'prompt-2', label: 'two' });

    expect(store.getSnapshot()).toMatchObject({
      mode: 'legacy',
      fallbackReason: 'too_large',
      provisionalTurns: [],
    });
  });

  // 【補足】先頭の再取得で同じ序数 0 のターン ID が変わった（turn-old → turn-new。巻き戻し等で履歴が書き換わった）場合、
  // 連続性（lineage）が失われたとみなしてキャッシュと仮ターンを捨て、新しいスナップショットで作り直す。
  it('resets cached lineage when a head refresh changes overlapping identity', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(
        turnPage(0, ['turn-old'], { totalTurns: 1, snapshot: 'snapshot-1' }),
      )
      .mockResolvedValueOnce(
        turnPage(0, ['turn-new'], { totalTurns: 1, snapshot: 'snapshot-2' }),
      );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.recordPromptAdmitted({
      promptId: 'stale-prompt',
      label: 'stale prompt',
    });

    await store.refreshHead();

    expect(store.getSnapshot().indexPages.get(0)?.turns[0]?.turnId).toBe(
      'turn-new',
    );
    expect(store.getSnapshot().indexPages.get(0)?.snapshot).toBe('snapshot-2');
    expect(store.getSnapshot().provisionalTurns).toHaveLength(0);
  });

  // 【補足】同じターン ID が別の序数へ移動した（turn-a が序数 0 → 2）場合も履歴の書き換えとみなし、
  // キャッシュをリセットして新しいページだけを保持することを検証する。
  it('resets cached lineage when a durable identity moves ordinal', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(
        turnPage(0, ['turn-a', 'turn-b'], {
          totalTurns: 2,
          snapshot: 'snapshot-1',
        }),
      )
      .mockResolvedValueOnce(
        turnPage(1, ['turn-b', 'turn-a'], {
          totalTurns: 3,
          snapshot: 'snapshot-2',
        }),
      );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    store.recordPromptAdmitted({
      promptId: 'stale-prompt',
      label: 'stale prompt',
    });

    await store.refreshHead();

    expect(store.getSnapshot().indexPages.get(1)?.turns).toMatchObject([
      { ordinal: 1, turnId: 'turn-b' },
      { ordinal: 2, turnId: 'turn-a' },
    ]);
    expect(store.getSnapshot().provisionalTurns).toHaveLength(0);
  });

  // 【補足】ターンへのジャンプの応答待ち中に別セッション（session-2）へ切り替わったら、遅れて届いた応答は捨て、
  // locate の Promise は 'Selection changed' で reject。新しいセッションの状態に古いページが混ざらない。
  it('drops a late selected-page result after the active session changes', async () => {
    const store = createDaemonTurnNavigationStore();
    const first = createClient();
    first.getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    let resolveTranscript!: (page: DaemonSessionTranscriptPage) => void;
    first.getTranscriptPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    store.configure({
      sessionId: 'session-1',
      supported: true,
      client: first.client,
    });
    await flushInitialHead(store);
    const locating = store.locateOrdinal(0);
    await vi.waitFor(() => expect(first.getTranscriptPage).toHaveBeenCalled());

    store.configure({ sessionId: 'session-2', supported: false });
    resolveTranscript(transcriptPage('turn-0'));

    await expect(locating).rejects.toThrow('Selection changed');
    expect(store.getSnapshot()).toMatchObject({
      sessionId: 'session-2',
      mode: 'legacy',
      historicalRanges: [],
    });
  });

  // 【補足】上の同一セッション版。応答待ち中に機能が無効化（supported=false）されたら、応答を捨てて 'legacy'
  // （fallbackReason='unsupported'）になり、選択もエラーも残さない。
  it('drops a late selected-page result after capability is revoked', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    let resolveTranscript!: (page: DaemonSessionTranscriptPage) => void;
    getTranscriptPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    const locating = store.locateOrdinal(0);
    await vi.waitFor(() => expect(getTranscriptPage).toHaveBeenCalled());

    store.configure({ sessionId: 'session-1', supported: false });
    resolveTranscript(transcriptPage('turn-0'));

    await expect(locating).rejects.toThrow('Selection changed');
    expect(store.getSnapshot()).toMatchObject({
      sessionId: 'session-1',
      mode: 'legacy',
      fallbackReason: 'unsupported',
    });
    expect(store.getSnapshot().selected).toBeUndefined();
    expect(store.getSnapshot().error).toBeUndefined();
  });

  // 【補足】ターン 0 へのビューポートジャンプ（first）の途中でターン 1 へのジャンプ（second）を始め、その後 first が
  // 無効化されて reject されても、新しい選択（ターン 1）は消されないことを検証する。
  // second が応答待ち（loading）でも完了済み（ready）でも同様で、古い要求の後始末が新しい選択を壊さないことが要点。
  it.each(['loading', 'ready'] as const)(
    'does not clear a newer %s selection when an older viewport request is cancelled',
    async (status) => {
      const store = createDaemonTurnNavigationStore();
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage.mockResolvedValue(turnPage(0, ['turn-0', 'turn-1']));
      let resolveFirst!: (page: DaemonSessionTranscriptPage) => void;
      let resolveSecond!: (page: DaemonSessionTranscriptPage) => void;
      getTranscriptPage
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecond = resolve;
            }),
        );
      store.configure({ sessionId: 'session-1', supported: true, client });
      await flushInitialHead(store);
      let firstCurrent = true;
      const first = store.locateViewportOrdinal(
        0,
        { isCurrent: () => firstCurrent },
        () => {},
      );
      await vi.waitFor(() =>
        expect(getTranscriptPage).toHaveBeenCalledTimes(1),
      );
      const second = store.locateViewportOrdinal(
        1,
        { isCurrent: () => true },
        () => {},
      );
      await vi.waitFor(() =>
        expect(getTranscriptPage).toHaveBeenCalledTimes(2),
      );
      if (status === 'ready') {
        resolveSecond(transcriptPage('turn-1'));
        await second;
      }
      firstCurrent = false;
      resolveFirst(transcriptPage('turn-0'));
      await expect(first).rejects.toThrow('Selection changed');
      expect(store.getSnapshot().selected).toMatchObject({
        ordinal: 1,
        status,
      });
      expect(store.getSnapshot().error).toBeUndefined();
      if (status === 'loading') {
        resolveSecond(transcriptPage('turn-1'));
        await second;
      }
      expect(store.getSnapshot().selected).toMatchObject({
        ordinal: 1,
        status: 'ready',
      });
    },
  );

  // 【補足】locateOrdinal(0) の応答待ち中に locateOrdinal(1) が先に完了したら、後の選択が勝つ。遅れて届いた
  // ターン 0 の応答は捨てられ（'Selection changed'）、過去ページはターン 1 の 1 枚だけになる。
  it('drops an older locate result after a later selection wins', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0', 'turn-1'], { totalTurns: 2 }),
    );
    let resolveFirst!: (page: DaemonSessionTranscriptPage) => void;
    getTranscriptPage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(transcriptPage('turn-1'));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);
    const first = store.locateOrdinal(0);
    await vi.waitFor(() => expect(getTranscriptPage).toHaveBeenCalledTimes(1));

    await expect(store.locateOrdinal(1)).resolves.toMatchObject({
      turnId: 'turn-1',
    });
    resolveFirst(transcriptPage('turn-0'));

    await expect(first).rejects.toThrow('Selection changed');
    expect(store.getSnapshot().selected).toMatchObject({
      ordinal: 1,
      turnId: 'turn-1',
      status: 'ready',
    });
    expect(store.getSnapshot().historicalPages.size).toBe(1);
  });

  // 【補足】先頭インデックスの取得で 413 + transcript_too_large（セッション全体が大きすぎる）を受けたら 'legacy' へ退避し、
  // その判定をラッチ（latch: 一度立てたら保持）する。再接続や巻き戻しイベントがあっても再取得しない（取得は 1 回のみ）。
  it('latches loaded-only fallback on a 413 response', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockRejectedValueOnce({
      status: 413,
      body: { code: 'transcript_too_large' },
    });

    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    expect(store.getSnapshot()).toMatchObject({
      mode: 'legacy',
      fallbackReason: 'too_large',
    });

    store.configure({ sessionId: 'session-1', supported: false });
    store.configure({ sessionId: 'session-1', supported: true, client });
    store.handleSessionEvent('session_rewound');
    await flushInitialHead(store);

    expect(getTurnIndexPage).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().fallbackReason).toBe('too_large');
  });

  // 【補足】インデックス 1 ページだけでローカルのバイト予算（maxIndexBytes=1）を超える場合も 'legacy' へ退避する。
  it('falls back when one turn-index page exceeds the local cache', async () => {
    const store = createDaemonTurnNavigationStore({ maxIndexBytes: 1 });
    const { client, getTurnIndexPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );

    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    expect(store.getSnapshot()).toMatchObject({
      mode: 'legacy',
      fallbackReason: 'too_large',
    });
  });

  // 【補足】過去ページ 1 枚がローカル予算（maxHistoricalBytes=1）を超えるのは何度やっても同じ結果なので、
  // 再試行不可（retryable=false）のエラーにし、そのターンだけ 'unavailable' にする（ターンナビ全体は ready のまま）。
  // retry() を呼んでも再取得しない（getTranscriptPage は 1 回のまま）ことも確かめる。
  it('keeps a local historical-page overflow non-retryable', async () => {
    const store = createDaemonTurnNavigationStore({ maxHistoricalBytes: 1 });
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 1 }))
      .mockResolvedValueOnce(turnPage(0, ['turn-0'], { totalTurns: 1 }));
    getTranscriptPage.mockResolvedValueOnce(transcriptPage('turn-0'));
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    await expect(store.locateOrdinal(0)).rejects.toThrow(
      'Historical transcript page exceeds the cache budget',
    );

    expect(store.getSnapshot()).toMatchObject({
      mode: 'ready',
      selected: { ordinal: 0, status: 'unavailable' },
      error: { operation: 'locate', retryable: false },
    });

    await store.refreshHead();
    await store.retry();

    expect(getTranscriptPage).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().error).toMatchObject({
      operation: 'locate',
      retryable: false,
    });
  });

  // 【補足】MCP App（MCP サーバーが返す HTML ベースの UI。例: グラフ描画）の巨大な HTML を含む過去ページは、
  // ページ全体を失敗させる代わりに HTML を丸ごと空にして予算内に収め、代替テキスト（fallbackText）を表示させる。
  // fallbackText が空の場合は既定の「サイズ上限超過のため省略」メッセージに置き換わることも検証する。
  // %j は it.each のタイトルで値を JSON 形式で埋め込む書式（空文字が "" と表示される）。
  it.each(['chart rendered', ''])(
    'degrades oversized MCP App HTML with fallback %j instead of failing the historical page',
    async (fallbackText) => {
      const store = createDaemonTurnNavigationStore();
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage.mockResolvedValueOnce(
        turnPage(0, ['turn-0'], { totalTurns: 1 }),
      );
      getTranscriptPage.mockResolvedValueOnce(transcriptPage('turn-0'));
      // Two documents at the 4 MiB ceiling: each estimates at two bytes per
      // UTF-16 code unit, so together they exceed the default 16 MiB
      // historical-page budget.
      //
      // 日本語
      // 上限の 4 MiB ちょうどの HTML 文書を 2 つ用意する。メモリ見積りは UTF-16 の 1 コード単位あたり 2 バイトなので、
      // 2 つ合わせると過去ページの既定予算 16 MiB を超える。
      const html = 'x'.repeat(4 * 1024 * 1024);
      const mcpAppBlock = (
        id: string,
        recordId: string,
      ): DaemonTranscriptBlock => ({
        id,
        kind: 'tool',
        toolCallId: `call-${recordId}`,
        title: 'chart',
        status: 'success',
        preview: {
          kind: 'mcp_invocation',
          serverId: 'demo',
          toolName: 'chart',
        },
        rawOutput: {
          type: 'mcp_app',
          serverName: 'demo',
          resourceUri: 'ui://demo/chart',
          html,
          toolResult: {
            content: fallbackText ? [{ type: 'text', text: fallbackText }] : [],
          },
          toolArguments: {},
          fallbackText,
        },
        sourceRecordIds: [recordId],
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      });
      client.materializeTranscriptEvents = (_events, nextBlockOrdinal) => ({
        blocks: [
          userBlock(`block-${nextBlockOrdinal}`, 'turn-0'),
          mcpAppBlock(`block-${nextBlockOrdinal + 1}`, 'record-app-1'),
          mcpAppBlock(`block-${nextBlockOrdinal + 2}`, 'record-app-2'),
        ],
        nextBlockOrdinal: nextBlockOrdinal + 3,
        encounteredRecordIds: ['turn-0', 'record-app-1', 'record-app-2'],
      });
      store.configure({ sessionId: 'session-1', supported: true, client });
      await flushInitialHead(store);

      const location = await store.locateOrdinal(0);

      expect(store.getSnapshot().selected).toMatchObject({
        ordinal: 0,
        status: 'ready',
      });
      const page = store.getSnapshot().historicalPages.get(location.pageId!);
      const appOutputs = page?.blocks
        .filter((block) => block.kind === 'tool')
        .map(
          (block) => block.rawOutput as { html: string; fallbackText: string },
        );
      expect(appOutputs).toHaveLength(2);
      for (const output of appOutputs ?? []) {
        // Dropped whole, never truncated; the fallback keeps the turn
        // navigable.
        // HTML は途中で切り詰めず丸ごと捨てる（壊れた HTML を描画しないため）。代替テキストがあるのでターンは辿れる。
        expect(output.html).toBe('');
        expect(output.fallbackText).toBe(
          fallbackText ||
            'MCP App HTML omitted because the historical page exceeds its size limit.',
        );
      }
    },
  );

  // 【補足】413 でも code が transcript_page_too_large（そのページだけが大きい）なら、セッション全体の退避はせず
  // ターンナビは ready のまま、そのターンだけ 'unavailable' にする（上の transcript_too_large との違い）。
  it('keeps index navigation ready when one transcript page is too large', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValueOnce(
      turnPage(0, ['turn-0'], { totalTurns: 1 }),
    );
    getTranscriptPage.mockRejectedValueOnce({
      status: 413,
      body: { code: 'transcript_page_too_large' },
    });
    store.configure({ sessionId: 'session-1', supported: true, client });
    await flushInitialHead(store);

    await expect(store.locateOrdinal(0)).rejects.toMatchObject({ status: 413 });

    expect(store.getSnapshot()).toMatchObject({
      mode: 'ready',
      fallbackReason: undefined,
      selected: { ordinal: 0, status: 'unavailable' },
    });
  });

  // 【補足】キューから取り消されたプロンプトは、取り消し通知が受理（admission）の前に来ても後に来ても、
  // 仮ターンとして残らず、ターン数にも数えない。前に来た場合に備えて取り消し済み ID を覚えておく必要がある。
  it.each(['before', 'after'] as const)(
    'removes a prompt removed %s its admission completed',
    async (order) => {
      const store = createDaemonTurnNavigationStore();
      const { client, getTurnIndexPage } = createClient();
      getTurnIndexPage.mockResolvedValue(indexPage(['turn-0']));
      await ready(store, client);
      if (order === 'before')
        store.recordPromptRemoved('removed-before-admission');
      store.recordPromptAdmitted({
        promptId: 'removed-before-admission',
        label: 'Never executed',
      });
      if (order === 'after')
        store.recordPromptRemoved('removed-before-admission');
      await store.refreshHead();
      expect(store.getSnapshot().provisionalTurns).toEqual([]);
      expect(store.getSnapshot().effectiveTurnCount).toBe(1);
    },
  );

  // 【補足】最大 2 ページで、選択中ページ（turn-3）を含む 2 枚がある状態から同じ方向へさらに読み込むと、選択中ページを
  // 追い出せないので 'window is full' になる。older / newer の両方向で次を検証する:
  //   - 1 回目の要求が方向に応じた形（older は beforeRecordId＋スナップショット、newer はカーソル）であること
  //   - 失敗時はページ構成が元のまま（ロールバック）で、その方向の境界が再試行可能な 'error' になること
  //   - retry() で実際に再要求される（通信回数が 1 増える）こと
  // `store.loadOlder` をメソッド参照として変数に入れて呼んでいるのは、ストアがクロージャ実装で this に依存しないため可能。
  it.each(['older', 'newer'] as const)(
    'rolls back a selection-pinned %s admission with a retryable window error',
    async (direction) => {
      const store = createDaemonTurnNavigationStore({ maxHistoricalPages: 2 });
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage.mockResolvedValue(indexPage(['turn-3']));
      getTranscriptPage
        .mockResolvedValueOnce(
          transcriptPage(['turn-3'], {
            targetRecordId: 'turn-3',
            hasOlder: true,
            hasMore: true,
            nextCursor: 'after-3',
          }),
        )
        .mockResolvedValueOnce(
          transcriptPage([direction === 'older' ? 'turn-2' : 'turn-4'], {
            hasMore: true,
            nextCursor: direction === 'older' ? 'before-2' : 'after-4',
          }),
        )
        .mockResolvedValue(
          transcriptPage([direction === 'older' ? 'turn-1' : 'turn-5'], {
            hasMore: true,
            nextCursor: direction === 'older' ? 'before-1' : 'after-5',
          }),
        );
      await ready(store, client);
      const location = await store.locateOrdinal(0);
      const load = direction === 'older' ? store.loadOlder : store.loadNewer;
      await load(location.rangeId!);
      expect(getTranscriptPage).toHaveBeenLastCalledWith(
        direction === 'older'
          ? { beforeRecordId: 'turn-3', snapshot: 'snapshot-1', limit: 200 }
          : { cursor: 'after-3', limit: 200 },
      );
      const before = store.getSnapshot().historicalRanges[0]!;
      await expect(load(location.rangeId!)).rejects.toThrow('window is full');
      const after = store.getSnapshot().historicalRanges[0]!;
      expect(after.pageIds).toEqual(before.pageIds);
      expect(store.getSnapshot().error?.operation).toBe(direction);
      expect(after[direction]).toMatchObject({
        kind: 'error',
        retryable: true,
      });
      const requests = getTranscriptPage.mock.calls.length;
      await expect(store.retry()).rejects.toThrow('window is full');
      expect(getTranscriptPage).toHaveBeenCalledTimes(requests + 1);
    },
  );

  // 【補足】過去ページのブロックとライブのブロックは、同じ採番規則（SDK の appendLocalUserTranscriptMessage）で作られて
  // 元の ID が衝突し得る。過去ページ側は「ページ ID:」接頭辞で名前空間化されるので、React の key などで
  // 2 つが取り違えられないことを検証する。
  it('uses distinct historical and live block identities in one epoch', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(indexPage(['turn-0', 'turn-1']));
    getTranscriptPage.mockResolvedValue(
      transcriptPage(['turn-0'], { targetRecordId: 'turn-0' }),
    );
    await ready(store, client);
    const liveState = appendLocalUserTranscriptMessage(
      createDaemonTranscriptState(),
      'live',
    );
    const liveBlock = { ...liveState.blocks[0]!, sourceRecordIds: ['turn-1'] };
    store.observeLiveBlocks([liveBlock]);
    const historical = await store.locateOrdinal(0);
    expect(historical.blockId).not.toBe(liveBlock.id);
    const page = store.getSnapshot().historicalPages.get(historical.pageId!);
    expect(page?.blocks.some((block) => block.id === historical.blockId)).toBe(
      true,
    );
  });

  // 【補足】ライブの echo（自分の送信直後の発言。まだ記録 ID を持たない）が promptId で turn-1 に結び付いている場合、
  // turn-0 から newer を読み込んで turn-1 の永続記録に出会っても、それは echo の別名（alias）なので過去ページに入れず、
  // 境界を 'live' にする（同じ発言が過去ページとライブに二重表示されない）。
  it('deduplicates a durable alias of a record-less live echo and ends at live', async () => {
    const store = createDaemonTurnNavigationStore();
    const { client, getTurnIndexPage, getTranscriptPage } = createClient();
    getTurnIndexPage.mockResolvedValue(indexPage(['turn-0', 'turn-1']));
    getTranscriptPage
      .mockResolvedValueOnce(
        transcriptPage(['turn-0'], {
          targetRecordId: 'turn-0',
          hasMore: true,
          nextCursor: 'after-0',
        }),
      )
      .mockResolvedValueOnce(transcriptPage(['turn-1']));
    await ready(store, client);
    const echo = appendLocalUserTranscriptMessage(
      createDaemonTranscriptState(),
      'own echo',
    ).blocks[0]!;
    store.observeLiveBlocks([{ ...echo, promptId: 'prompt-turn-1' }]);
    store.recordPromptAdmitted({
      promptId: 'prompt-turn-1',
      label: 'own echo',
      blockId: echo.id,
    });
    expect(await store.locateOrdinal(1)).toMatchObject({
      view: 'live',
      blockId: echo.id,
    });
    const older = await store.locateOrdinal(0);
    await store.loadNewer(older.rangeId!);
    const snapshot = store.getSnapshot();
    expect(
      [...snapshot.historicalPages.values()].flatMap((page) => [
        ...page.recordIds,
      ]),
    ).not.toContain('turn-1');
    expect(snapshot.historicalRanges[0]?.newer).toEqual({ kind: 'live' });
  });

  // 【補足】先頭インデックスの再取得（refreshHead）の失敗は、他の処理（locate の再試行成功 / older 読み込み成功）が
  // うまくいっても忘れずに保持し、最終的な retry() で再取得されて totalTurns が 2 に更新されることを検証する。
  // エラー表示が 1 つしか持てなくても、未解決の失敗が取りこぼされないことが要点。
  it.each(['locate', 'older'] as const)(
    'retains a failed head refresh across successful %s recovery',
    async (operation) => {
      const store = createDaemonTurnNavigationStore();
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage
        .mockResolvedValueOnce(indexPage(['turn-0']))
        .mockRejectedValueOnce(new Error('head timeout'))
        .mockResolvedValue(indexPage(['turn-0', 'turn-1']));
      await ready(store, client);
      if (operation === 'locate') {
        getTranscriptPage.mockRejectedValueOnce(new Error('locate timeout'));
        await expect(store.locateOrdinal(0)).rejects.toThrow('locate timeout');
        await store.refreshHead();
        getTranscriptPage.mockResolvedValue(
          transcriptPage(['turn-0'], { targetRecordId: 'turn-0' }),
        );
        await store.retry();
      } else {
        getTranscriptPage
          .mockResolvedValueOnce(
            transcriptPage(['turn-0'], {
              targetRecordId: 'turn-0',
              hasOlder: true,
            }),
          )
          .mockResolvedValueOnce(transcriptPage(['older-record']));
        const location = await store.locateOrdinal(0);
        await store.refreshHead();
        await store.loadOlder(location.rangeId!);
        expect(store.getSnapshot().error).toMatchObject({ operation: 'index' });
      }
      await store.retry();
      expect(store.getSnapshot().totalTurns).toBe(2);
      expect(getTurnIndexPage).toHaveBeenCalledTimes(3);
    },
  );

  // 【補足】turn-1 のレンジで older 読み込みが失敗した後、turn-0 へジャンプする。
  //   - overlap=true : turn-0 のページが turn-1 も含むので元のレンジは置き換えられて消える → そのエラーも消え、
  //                    retry() は何も再要求しない
  //   - overlap=false: 元のレンジは残る → エラーも残り、retry() で元の要求（turn-1 より古い記録）を再送する
  // 存在しないレンジのエラーを表示し続けたり、残っているレンジのエラーを失ったりしないことを検証する。
  it.each([true, false])(
    'keeps boundary errors only for retained ranges after anchor overlap=%s',
    async (overlap) => {
      const store = createDaemonTurnNavigationStore();
      const { client, getTurnIndexPage, getTranscriptPage } = createClient();
      getTurnIndexPage.mockResolvedValue(indexPage(['turn-0', 'turn-1']));
      getTranscriptPage
        .mockResolvedValueOnce(
          transcriptPage(['turn-1'], {
            targetRecordId: 'turn-1',
            hasOlder: true,
          }),
        )
        .mockRejectedValueOnce(new Error('older timeout'))
        .mockResolvedValueOnce(
          transcriptPage(overlap ? ['turn-0', 'turn-1'] : ['turn-0'], {
            targetRecordId: 'turn-0',
          }),
        )
        .mockResolvedValueOnce(transcriptPage(['older-record']));
      await ready(store, client);
      const original = await store.locateOrdinal(1);
      await expect(store.loadOlder(original.rangeId!)).rejects.toThrow(
        'older timeout',
      );
      const boundaryError = store.getSnapshot().error;
      expect(boundaryError).toMatchObject({
        operation: 'older',
        rangeId: original.rangeId,
        retryable: true,
      });

      await store.locateOrdinal(0);

      const snapshot = store.getSnapshot();
      expect(snapshot.selected).toMatchObject({ ordinal: 0, status: 'ready' });
      expect(
        snapshot.historicalRanges.some(
          (range) => range.id === original.rangeId,
        ),
      ).toBe(!overlap);
      if (overlap) {
        await store.retry();
        expect(getTranscriptPage).toHaveBeenCalledTimes(3);
        expect(store.getSnapshot().error).toBeUndefined();
      } else {
        expect(snapshot.error).toEqual(boundaryError);
        await store.retry();
        expect(getTranscriptPage).toHaveBeenCalledTimes(4);
        expect(getTranscriptPage).toHaveBeenLastCalledWith({
          beforeRecordId: 'turn-1',
          snapshot: 'snapshot-1',
          limit: 200,
        });
        expect(store.getSnapshot().error).toBeUndefined();
      }
    },
  );

  // 【補足】序数 0 のインデックス取得（locateOrdinal / loadOrdinal）が応答待ちの間に、ライブにある序数 1 を選択して成功した後、
  // 古い要求が失敗しても、その失敗をエラーとして公開せず新しい選択（ready）を保つことを検証する。
  // `store[operation](0)` はメソッド名の文字列でメソッドを呼ぶブラケット記法。
  // `pending.then(成功時, 失敗時)` で reject を値に変換し、未処理の Promise 拒否（unhandled rejection）警告を防いでいる。
  it.each(['locateOrdinal', 'loadOrdinal'] as const)(
    'does not publish an old %s failure over a newer successful selection',
    async (operation) => {
      const store = createDaemonTurnNavigationStore({ indexPageSize: 1 });
      const { client, getTurnIndexPage } = createClient();
      let rejectOld!: (error: Error) => void;
      getTurnIndexPage
        .mockResolvedValueOnce(indexPage(['turn-1'], 1, 2))
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectOld = reject;
            }),
        );
      await ready(store, client);
      const live = appendLocalUserTranscriptMessage(
        createDaemonTranscriptState(),
        'live',
      ).blocks[0]!;
      store.observeLiveBlocks([{ ...live, sourceRecordIds: ['turn-1'] }]);
      const pending = store[operation](0);
      const rejection = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      await store.locateOrdinal(1);
      rejectOld(new Error('old index timeout'));
      expect(await rejection).toMatchObject({ message: 'old index timeout' });
      expect(store.getSnapshot().selected).toMatchObject({
        ordinal: 1,
        status: 'ready',
      });
      expect(store.getSnapshot().error).toBeUndefined();
    },
  );
});
