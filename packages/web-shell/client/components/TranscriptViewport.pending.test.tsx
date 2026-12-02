// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionTranscriptPage,
  DaemonSessionTurnIndexPage,
} from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { I18nProvider } from '../i18n';
import {
  createDaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
  type DaemonTurnNavigationClient,
} from '../daemon/session/turn-navigation-store';
import type { MessageListHandle } from './MessageList';

// 【補足】このファイルの役割: TranscriptViewport + DaemonTranscriptViewport の「履歴表示への最初の切替が
// 保留中（pending first entry）」の状態を検証するテスト。ターン一覧のボタンや会話検索のヒットから
// 過去ターンを開くと、まずデーモンからトランスクリプトのページを取得する。その取得が終わるまでは
// ライブ（最新）表示のまま「Loading earlier messages…」を出し、完了したら historical 表示に切り替える。
// 取得中に次のことが起きた場合の扱いを確認する:
// - セッションや所有者（クライアント）が替わった → 黙って破棄（エラーを出さない）
// - 利用者が最下部へスクロール／ホイール操作した → 切替をキャンセルしライブのまま
// - 検索ダイアログ側の要求が無効になった → 'cancelled' を返す
// - 取得失敗 → ライブ表示を保ったままエラー表示し、再試行で成功すれば切り替わる
// 本物の turn-navigation-store（client/daemon/session/turn-navigation-store.ts）を使い、
// デーモンとの通信部分（DaemonTurnNavigationClient）だけを偽物にしている。

// 【補足】本テストに無関係な部品（メッセージ削除、コンパクト表示、各メッセージの中身、承認 UI、質問 UI）は
// 軽量なモックに置き換える。MessageItem はメッセージ ID を表示するだけの div になる。
vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));

// 【補足】setup() で作ったストアを、DaemonSessionProvider のフック経由でコンポーネントに渡すための入れ物。
const observed = vi.hoisted(() => ({
  store: undefined as DaemonHistoryNavigationStore | undefined,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => observed.store,
  useOptionalDaemonHistoryNavigationStore: () => observed.store,
}));
vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return { CompactModeContext: createContext(false) };
});
vi.mock('./MessageItem', () => ({
  MessageItem: ({ message }: { message: Message }) => <div>{message.id}</div>,
}));
vi.mock('./messages/ToolApproval', () => ({ ToolApproval: () => null }));
vi.mock('./messages/AskUserQuestion', () => ({ AskUserQuestion: () => null }));
// 【補足】vi.mock の適用後に読み込むため、トップレベル await の動的 import を使う。
const { TranscriptViewport } = await import('./TranscriptViewport');
const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');

let root: Root | undefined;
let container: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】外から resolve できる Promise を作るヘルパー。デーモン応答を「保留中」にしておき、
// テストの好きなタイミングで完了させるために使う。<T> はジェネリクス（Java の型パラメータと同様）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
// 【補足】デーモンが返すターン目次（4 ターン。ordinal 0 の turnId は 'old'）と、
// 過去ターン 'old' を対象にした空のトランスクリプトページの固定データ。
const head: DaemonSessionTurnIndexPage = {
  v: 1,
  sessionId: 'session',
  snapshot: 'snapshot',
  totalTurns: 4,
  start: 0,
  turns: Array.from({ length: 4 }, (_, ordinal) => ({
    ordinal,
    turnId: ordinal === 0 ? 'old' : `turn-${ordinal}`,
    kind: 'prompt' as const,
    label: 'old',
  })),
};
const page: DaemonSessionTranscriptPage = {
  v: 1,
  sessionId: 'session',
  events: [],
  targetRecordId: 'old',
  hasMore: false,
};

// 【補足】テスト環境を組み立てるヘルパー。主な内容:
// 1. requestAnimationFrame を自前のキューに差し替え、settle() でまとめて実行できるようにする
//    （スクロール追従などフレーム単位の処理を同期的に進めるため。無限ループ防止で最大 20 巡）
// 2. jsdom はレイアウト計算をしないので、clientHeight=100・scrollHeight=500・scrollTop（0〜400 に制限）・
//    getBoundingClientRect（行ごとに高さ 100 で縦に並ぶ）を spy で偽装する
// 3. 偽のデーモンクライアントと本物のストアを作り、目次の読み込み完了（mode='ready'）を待つ
// 4. ライブメッセージ 5 件で TranscriptViewport を描画し、操作用の関数群を返す
//    - open(): ターン番号ボタンを押して過去ターンを開く
//    - pauseReading(): 上方向へスクロールして「読書中（自動追従を止めた）」状態にする
//    - invalidateBoundary(): ライブ境界の世代を進め、取得済みの境界を古くする
async function setup() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const settle = () =>
    act(() => {
      for (let round = 0; frames.size && round < 20; round++) {
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach((callback) => callback(round));
      }
    });
  const positions = new WeakMap<HTMLElement, number>();
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(
    function (this: HTMLElement) {
      return positions.get(this) ?? 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(
    function (this: HTMLElement, value: number) {
      positions.set(this, Math.max(0, Math.min(value, 400)));
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const list = this.closest<HTMLElement>('[data-web-shell-message-list]');
      const rows = list
        ? [...list.querySelectorAll('[data-message-row-key]')]
        : [];
      const index = rows.indexOf(this);
      const top = index < 0 ? 0 : index * 100 - list!.scrollTop;
      return {
        top,
        bottom: top + 100,
        height: 100,
        left: 0,
        right: 800,
        width: 800,
        x: 0,
        y: top,
        toJSON: () => ({}),
      };
    },
  );
  const getTranscriptPage = vi
    .fn<DaemonTurnNavigationClient['getTranscriptPage']>()
    .mockResolvedValue(page);
  const getTurnIndexPage = vi
    .fn<DaemonTurnNavigationClient['getTurnIndexPage']>()
    .mockResolvedValue(head);
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTranscriptPage,
    getTurnIndexPage,
    materializeTranscriptEvents: () => ({
      blocks: [
        {
          id: 'old',
          kind: 'user',
          text: 'old',
          sourceRecordIds: ['old'],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
      ],
      nextBlockOrdinal: 2,
      encounteredRecordIds: ['old'],
    }),
  };
  let boundaryGeneration = 0;
  const store = createDaemonTurnNavigationStore({
    captureLiveBoundary: () => {
      const captured = boundaryGeneration;
      return {
        beforeRecordId: `live-${captured}`,
        reachable: true,
        isCurrent: () => captured === boundaryGeneration,
      };
    },
  });
  store.configure({ sessionId: 'session', supported: true, client });
  await vi.waitFor(() => expect(store.getSnapshot().mode).toBe('ready'));
  observed.store = store;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ref = createRef<MessageListHandle>();
  const live: Message[] = Array.from({ length: 5 }, (_, index) => ({
    id: `live-${index}`,
    role: 'assistant' as const,
    content: `live ${index}`,
    timestamp: index,
    sourceBlockIds: [`live-${index}`],
  }));
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <TranscriptViewport
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={live}
          pendingApproval={null}
          isResponding={false}
          ref={ref}
        />
      </I18nProvider>,
    ),
  );
  settle();
  const list = () =>
    container!.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
  const mode = () =>
    container!.querySelector<HTMLElement>('[data-history-viewport]')!.dataset
      .historyViewport;
  const openButton = () =>
    [...container!.querySelectorAll('button')].find((button) =>
      button.hasAttribute('data-turn-ordinal'),
    )!;
  const open = async () => {
    await act(async () => {
      openButton().click();
    });
  };
  const pauseReading = () => {
    act(() => {
      list().scrollTop = 100;
      list().dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -20 }),
      );
      list().dispatchEvent(new Event('scroll'));
    });
    settle();
    expect(list().scrollTop).toBe(100);
  };
  return {
    store,
    client,
    ref,
    list,
    mode,
    open,
    openButton,
    settle,
    pauseReading,
    getTranscriptPage,
    getTurnIndexPage,
    invalidateBoundary: () => {
      boundaryGeneration++;
    },
  };
}

describe('TranscriptViewport pending first entry', () => {
  // 【補足】ページ取得中に所有者（クライアント）またはセッションが替わったら、遅れて届いた応答を捨て、
  // ライブ表示のままエラーも読み込み表示も出さないこと。revision の増加で状態更新が起きたことも確認する。
  it.each(['owner', 'session'] as const)(
    'silently retires a pending entry when the %s changes',
    async (change) => {
      const { store, client, mode, open, getTranscriptPage, settle } =
        await setup();
      const request = deferred<DaemonSessionTranscriptPage>();
      getTranscriptPage.mockReturnValue(request.promise);
      await open();
      const revision = store.getViewportSnapshot().revision;
      const sessionId = change === 'session' ? 'next-session' : 'session';
      await act(async () => {
        store.configure({
          sessionId,
          supported: true,
          client: {
            ...client,
            owner: {},
            getTurnIndexPage: async () => ({ ...head, sessionId }),
          },
        });
        request.resolve(page);
      });
      settle();
      expect(store.getViewportSnapshot().revision).toBeGreaterThan(revision);
      expect(mode()).toBe('live');
      expect(store.getViewportSnapshot().pages.size).toBe(0);
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(container!.querySelector('[role="status"]')).toBeNull();
    },
  );

  // 【補足】保留中の履歴切替が無ければ、ref 経由の scrollToBottom が本物の MessageList を
  // 最下部（scrollTop=400）までスクロールさせること（基準となる正常系）。
  it('scrolls the real live MessageList when no history entry is pending', async () => {
    const { ref, list, pauseReading, settle } = await setup();
    pauseReading();
    act(() => ref.current!.scrollToBottom('auto'));
    settle();
    expect(list().scrollTop).toBe(400);
  });

  // 【補足】取得中は読み込み表示を出しつつ読書位置（100）を保つ。そこで scrollToBottom すると
  // 保留中の切替がキャンセルされ、即座に最下部へスクロールし、後から応答が来ても履歴表示に
  // 切り替わらないこと（利用者の「最新を見たい」操作を優先する）。
  it('cancels a pending entry and still scrolls the real live MessageList', async () => {
    const {
      ref,
      store,
      list,
      mode,
      open,
      pauseReading,
      getTranscriptPage,
      settle,
    } = await setup();
    pauseReading();
    const request = deferred<DaemonSessionTranscriptPage>();
    getTranscriptPage.mockReturnValue(request.promise);
    await open();
    expect(mode()).toBe('live');
    expect(container!.querySelector('[role="status"]')?.textContent).toBe(
      'Loading earlier messages…',
    );
    expect(list().scrollTop).toBe(100);
    act(() => ref.current!.scrollToBottom('auto'));
    settle();
    const afterHandle = list().scrollTop;
    await act(async () => request.resolve(page));
    settle();
    expect(mode()).toBe('live');
    expect(store.getViewportSnapshot().pages.size).toBe(0);
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(container!.querySelector('[role="status"]')).toBeNull();
    expect(afterHandle).toBe(400);
    expect(list().scrollTop).toBe(400);
  });

  // 【補足】会話検索のヒットへの移動（scrollToSearchHit）中に、第 2 引数の「要求がまだ有効か」関数が
  // false を返すようになったら（検索ダイアログ側で取り消された）、結果は 'cancelled' となり、
  // 読み込み表示を消してライブのままにすること。
  it('clears pending search navigation when its dialog request is cancelled', async () => {
    const { ref, store, mode, getTranscriptPage, settle } = await setup();
    const request = deferred<DaemonSessionTranscriptPage>();
    getTranscriptPage.mockReturnValue(request.promise);
    let current = true;
    let navigation: Promise<boolean | 'cancelled'> | undefined;
    await act(async () => {
      navigation = ref.current!.scrollToSearchHit!(
        {
          sessionId: 'session',
          snapshot: 'snapshot',
          revision: store.getViewportSnapshot().revision,
          recordId: 'old',
          turnId: 'old',
          turnOrdinal: 0,
          role: 'user',
          snippet: 'old',
          matchStart: 0,
          matchEnd: 3,
        },
        () => current,
      );
    });
    expect(container!.querySelector('[role="status"]')).not.toBeNull();
    current = false;
    await act(async () => {
      request.resolve(page);
      await navigation;
    });
    settle();
    expect(await navigation).toBe('cancelled');
    expect(mode()).toBe('live');
    expect(container!.querySelector('[role="status"]')).toBeNull();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】過去ターンを開く取得中に利用者がホイールでスクロールしたら、切替をキャンセルすること。
  it('cancels a distant selection when the user scrolls before it resolves', async () => {
    const { store, mode, open, list, getTranscriptPage, settle } =
      await setup();
    const request = deferred<DaemonSessionTranscriptPage>();
    getTranscriptPage.mockReturnValue(request.promise);
    await open();
    act(() =>
      list().dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -10 }),
      ),
    );
    await act(async () => request.resolve(page));
    settle();
    expect(mode()).toBe('live');
    expect(store.getViewportSnapshot().pages.size).toBe(0);
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】取得が失敗したらライブ表示を残したままエラー（role=alert）を出し、ターン一覧（rail）から
  // もう一度開くと成功して historical 表示になり、エラーが消えること。
  it('retains live content after a failed selection and retries from the rail', async () => {
    const { mode, open, getTranscriptPage, settle } = await setup();
    getTranscriptPage.mockRejectedValueOnce(new Error('offline'));
    await open();
    settle();
    expect(mode()).toBe('live');
    expect(container!.querySelector('[role="alert"]')).not.toBeNull();
    await open();
    settle();
    expect(mode()).toBe('historical');
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】有効な保留中切替の結末 2 通り: cancel=取得中に最下部へスクロールしてキャンセル（ライブのまま・
  // ページ 0 件）、admit=そのまま完了して受け入れ（historical・ページ 1 件）。どちらもエラー扱いにせず、
  // 「ライブ境界が古くなったことによる失敗」とは区別されること。
  it.each(['cancel', 'admit'] as const)(
    'keeps a valid pending entry %s outcome distinct from stale boundary failure',
    async (outcome) => {
      const { ref, store, mode, open, getTranscriptPage, settle } =
        await setup();
      const request = deferred<DaemonSessionTranscriptPage>();
      getTranscriptPage.mockReturnValue(request.promise);
      await open();
      expect(container!.querySelector('[role="status"]')).not.toBeNull();
      if (outcome === 'cancel') act(() => ref.current!.scrollToBottom('auto'));
      await act(async () => request.resolve(page));
      settle();
      expect(mode()).toBe(outcome === 'cancel' ? 'live' : 'historical');
      expect(store.getViewportSnapshot().pages.size).toBe(
        outcome === 'cancel' ? 0 : 1,
      );
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(container!.querySelector('[role="status"]')).toBeNull();
    },
  );
});

// 【補足】すでに履歴表示中に、離れた位置の検索ヒット（turn-1 の assistant-6。7 ページ目にある）へ
// 移動しようとして途中で取り消された場合、元の読書範囲（range）が失われず historical のままであること。
// materializeTranscriptEvents を差し替え、イベントの recordId をそのままブロックにしている。
// expect.soft は失敗してもテストを即中断せず、残りの検証も続ける記法。
it('preserves the historical reading position when a distant search is cancelled', async () => {
  const { ref, store, client, mode, open, getTranscriptPage, settle } =
    await setup();
  await open();
  settle();
  expect(mode()).toBe('historical');
  const originalRange = store.getViewportSnapshot().ranges[0]!;
  const request = deferred<DaemonSessionTranscriptPage>();
  client.materializeTranscriptEvents = (events, nextOrdinal, excluded) => {
    const ids = events.map(
      (event) => (event.data as { recordId: string }).recordId,
    );
    return {
      blocks: ids
        .filter((id) => !excluded.has(id))
        .map((id) => ({
          id,
          kind: id === 'turn-1' ? ('user' as const) : ('assistant' as const),
          text: id,
          sourceRecordIds: [id],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        })),
      nextBlockOrdinal: nextOrdinal + ids.length,
      encounteredRecordIds: ids,
    };
  };
  const searchPage = (index: number): DaemonSessionTranscriptPage => ({
    v: 1,
    sessionId: 'session',
    targetRecordId: 'turn-1',
    events: [
      {
        v: 1,
        type: 'test',
        data: { recordId: index === 0 ? 'turn-1' : `assistant-${index}` },
      },
    ],
    hasMore: index < 6,
    ...(index < 6 ? { nextCursor: String(index + 1) } : {}),
  });
  getTranscriptPage.mockImplementation(async (options) => {
    const index = options.cursor ? Number(options.cursor) : 0;
    return index === 6 ? request.promise : searchPage(index);
  });
  let current = true;
  let navigation: Promise<boolean | 'cancelled'> | undefined;
  await act(async () => {
    navigation = ref.current!.scrollToSearchHit!(
      {
        sessionId: 'session',
        snapshot: 'snapshot',
        revision: store.getViewportSnapshot().revision,
        recordId: 'assistant-6',
        turnId: 'turn-1',
        turnOrdinal: 1,
        role: 'assistant',
        snippet: 'target',
        matchStart: 0,
        matchEnd: 6,
      },
      () => current,
    );
  });
  await vi.waitFor(() =>
    expect(getTranscriptPage).toHaveBeenCalledWith({ cursor: '6', limit: 200 }),
  );
  current = false;
  await act(async () => {
    request.resolve(searchPage(6));
    await navigation;
  });
  settle();
  expect(await navigation).toBe('cancelled');
  expect
    .soft(
      store
        .getViewportSnapshot()
        .ranges.some((range) => range.id === originalRange.id),
    )
    .toBe(true);
  expect(mode()).toBe('historical');
});

// 【補足】履歴ページの保持上限（WEB_SHELL_HISTORICAL_MAX_PAGES=5、client/constants/sessions.ts）を
// 現在の読書範囲がすでに使い切っている状態で、離れた検索ヒット（turn-1）へ移動するケース。
// complete=移動が成功し turn-1 が表示される、cancel=2 回目の離れた読み込み中に取り消され、
// 元の範囲の 5 ページがそのまま残り 'old' が表示され続ける。上限のせいで元の範囲を壊さないことを確認する。
it.each(['complete', 'cancel'] as const)(
  'handles a distant search %s when the pinned historical range fills the five-page budget',
  async (finish) => {
    const { ref, store, client, mode, open, getTranscriptPage, settle } =
      await setup();
    client.materializeTranscriptEvents = (events, nextOrdinal, excluded) => {
      const ids = events.map(
        (event) => (event.data as { recordId: string }).recordId,
      );
      return {
        blocks: ids
          .filter((id) => !excluded.has(id))
          .map((id) => ({
            id,
            kind:
              id === 'old' || id === 'turn-1'
                ? ('user' as const)
                : ('assistant' as const),
            text: id,
            sourceRecordIds: [id],
            createdAt: 1,
            updatedAt: 1,
            clientReceivedAt: 1,
          })),
        nextBlockOrdinal: nextOrdinal + ids.length,
        encounteredRecordIds: ids,
      };
    };
    let distantReads = 0;
    const fallback = deferred<DaemonSessionTranscriptPage>();
    let fallbackPage: DaemonSessionTranscriptPage | undefined;
    getTranscriptPage.mockImplementation(async (options) => {
      const distant = options.atRecordId === 'turn-1';
      const index = options.cursor ? Number(options.cursor) : 0;
      const recordId = distant
        ? 'turn-1'
        : index === 0
          ? 'old'
          : `reading-${index}`;
      const response: DaemonSessionTranscriptPage = {
        v: 1,
        sessionId: 'session',
        targetRecordId: distant ? 'turn-1' : 'old',
        events: [{ v: 1, type: 'test', data: { recordId } }],
        hasMore: !distant,
        ...(!distant ? { nextCursor: String(index + 1) } : {}),
      };
      if (distant && ++distantReads === 2 && finish === 'cancel') {
        fallbackPage = response;
        return fallback.promise;
      }
      return response;
    });
    await open();
    settle();
    const originalRangeId = store.getViewportSnapshot().ranges[0]!.id;
    for (let index = 0; index < 4; index++) {
      await act(async () => store.loadNewer(originalRangeId));
    }
    expect(store.getViewportSnapshot().pages.size).toBe(5);
    expect(
      store
        .getViewportSnapshot()
        .ranges.find((range) => range.id === originalRangeId)?.pageIds,
    ).toHaveLength(5);
    let current = true;
    let navigation: Promise<boolean | 'cancelled'> | undefined;
    await act(async () => {
      navigation = ref.current!.scrollToSearchHit!(
        {
          sessionId: 'session',
          snapshot: 'snapshot',
          revision: store.getViewportSnapshot().revision,
          recordId: 'turn-1',
          turnId: 'turn-1',
          turnOrdinal: 1,
          role: 'user',
          snippet: 'target',
          matchStart: 0,
          matchEnd: 6,
        },
        () => current,
      );
    });
    if (finish === 'cancel') {
      await vi.waitFor(() => expect(fallbackPage).toBeDefined());
      current = false;
      await act(async () => {
        fallback.resolve(fallbackPage!);
        await navigation;
      });
    } else {
      await act(async () => {
        await navigation;
      });
    }
    settle();
    expect(await navigation).toBe(finish === 'complete' ? true : 'cancelled');
    expect(mode()).toBe('historical');
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    if (finish === 'complete') {
      expect(
        container!.querySelector('[data-web-shell-message-list]')?.textContent,
      ).toContain('turn-1');
    } else {
      expect(
        store
          .getViewportSnapshot()
          .ranges.find((range) => range.id === originalRangeId)?.pageIds,
      ).toHaveLength(5);
      expect(
        container!.querySelector('[data-web-shell-message-list]')?.textContent,
      ).toContain('old');
    }
  },
);

// 【補足】検索ヒットへの移動中に利用者がスクロールしたら、その移動は 'cancelled' で終わり、
// ライブ表示のまま選択状態が 'loading' に残らないこと。
it('returns cancelled when scrolling supersedes an in-flight search navigation', async () => {
  const { ref, store, mode, list, getTranscriptPage, settle } = await setup();
  const request = deferred<DaemonSessionTranscriptPage>();
  getTranscriptPage.mockReturnValue(request.promise);
  let navigation: Promise<boolean | 'cancelled'> | undefined;
  await act(async () => {
    navigation = ref.current!.scrollToSearchHit!(
      {
        sessionId: 'session',
        snapshot: 'snapshot',
        revision: store.getViewportSnapshot().revision,
        recordId: 'old',
        turnId: 'old',
        turnOrdinal: 0,
        role: 'user',
        snippet: 'old',
        matchStart: 0,
        matchEnd: 3,
      },
      () => true,
    );
  });
  act(() =>
    list().dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, deltaY: -10 }),
    ),
  );
  await act(async () => {
    request.resolve(page);
    await navigation;
  });
  settle();
  expect(await navigation).toBe('cancelled');
  expect(mode()).toBe('live');
  expect(store.getSnapshot().selected?.status).not.toBe('loading');
  expect(container!.querySelector('[role="alert"]')).toBeNull();
});
