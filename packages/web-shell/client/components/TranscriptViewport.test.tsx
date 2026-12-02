// @vitest-environment jsdom
import { act, createRef, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionTranscriptPage } from '@qwen-code/sdk/daemon';
import {
  createDaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
  type DaemonTurnNavigationClient,
} from '../daemon/session/turn-navigation-store';
import type { MessageListHandle, MessageListProps } from './MessageList';
import type { TranscriptViewportProps } from './TranscriptViewport';
import type { Message } from '../adapters/types';
import { TurnCallsProvider, useOpenTurnCalls } from '../turnCallsContext';

// 【補足】このファイルの役割: TranscriptViewport（会話表示の入口）と、注入される DaemonTranscriptViewport の
// 振る舞いを検証する単体テスト。主な観点:
// - 履歴（historical）表示に切り替えたとき、編集・再試行・削除などライブ専用機能を無効化すること
// - 従来の「古い履歴を読み込む」ローダー（onLoadOlderHistory）を各種条件で保持すること
// - ConversationSearch（会話検索）やターン呼び出し一覧（TurnCallsProvider）との連携
// - DaemonSessionProvider が無い / sessionViewportEnabled=false / 注入コンポーネント無しの時のフォールバック
// MessageList は軽量モックに置き換え、受け取った props を observed.props に記録して検査する。
// ターンナビゲーションストアは実物（turn-navigation-store.ts）を偽クライアントで動かしている。

// 【補足】メッセージ削除フックのモック。呼ばれた回数と引数（[messages, sessionBlocked, historical]）を記録し、
// observed.deletion に設定した値をそのまま返す。
vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: (...args: unknown[]) => {
    observed.deletionCalls += 1;
    observed.deletionArgs = args;
    return observed.deletion;
  },
}));

// 【補足】モックとテストで共有する観測用の状態。vi.mock() は巻き上げ（hoist）られるため vi.hoisted() で先に作る。
// requiredHistoryCalls / optionalHistoryCalls は、必須版・任意版のストア取得フックがそれぞれ何回呼ばれたかで、
// 「デーモン用フックを呼ばずにライブ表示へ落ちたか」を確認するのに使う。
// `import('...').MessageDeletionControls` は型だけを参照するインライン import 型（実行時には読み込まれない）。
const observed = vi.hoisted(() => ({
  store: undefined as DaemonHistoryNavigationStore | undefined,
  props: undefined as MessageListProps | undefined,
  transcript: { blocks: [] },
  deletion: undefined as
    | import('../hooks/useMessageDeletion').MessageDeletionControls
    | undefined,
  deletionArgs: [] as unknown[],
  deletionCalls: 0,
  requiredHistoryCalls: 0,
  optionalHistoryCalls: 0,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => {
    observed.requiredHistoryCalls += 1;
    return observed.store;
  },
  useOptionalDaemonHistoryNavigationStore: () => {
    observed.optionalHistoryCalls += 1;
    return observed.store;
  },
}));
// 【補足】デーモン接続とトランスクリプトストアの最小モック（セッション ID と空のブロック列だけを返す）。
vi.mock('../daemon-react-sdk', () => ({
  useConnection: () => ({ sessionId: 'session' }),
  useTranscriptStore: () => ({
    subscribe: () => () => {},
    getSnapshot: () => observed.transcript,
  }),
}));
// 【補足】翻訳関数はキーをそのまま返すので、aria-label などをキー文字列で検索できる。
vi.mock('../i18n', () => {
  const t = (key: string) => key;
  return { useI18n: () => ({ t }) };
});
// 【補足】MessageList のモック。受け取った props を記録し、各メッセージを data-source-block-ids 付き div で描画する。
// - user メッセージには「Open calls」ボタンを付け、TurnCallsProvider 経由の呼び出し一覧表示を検証できるようにする
// - tool_group メッセージは各ツール呼び出しを data-transcript-tool-call-id 付きで描画（ツールカード単位のアンカー検証用）
// - hideSessionTimeline でなければ timelineAction（検索ボタン等）も描画する
vi.mock('./MessageList', () => ({
  MessageList: forwardRef<MessageListHandle, MessageListProps>(
    function List(props, ref) {
      observed.props = props;
      const open = useOpenTurnCalls();
      useImperativeHandle(
        ref,
        () => ({ scrollToBottom: vi.fn(), scrollToMessage: () => true }),
        [],
      );
      return (
        <div data-web-shell-message-list>
          {!props.hideSessionTimeline && props.timelineAction}
          {props.messages.map((message) => (
            <div
              key={message.id}
              data-source-block-ids={message.sourceBlockIds?.join(',')}
            >
              {message.id}
              {message.role === 'user' && (
                <button
                  onClick={() =>
                    open?.(message.sourceBlockIds?.[0] ?? message.id)
                  }
                >
                  Open calls
                </button>
              )}
              {message.role === 'tool_group' &&
                message.tools.map((tool) => (
                  <div
                    key={tool.callId}
                    data-transcript-tool-call-id={tool.callId}
                  >
                    {tool.callId}
                  </div>
                ))}
            </div>
          ))}
        </div>
      );
    },
  ),
}));

// 【補足】モック登録後に動的 import で本体を読み込む（モックが確実に適用されるようにするため）。
const { TranscriptViewport } = await import('./TranscriptViewport');
const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');
const { ConversationSearch } = await import('./ConversationSearch');
let root: Root | undefined;
let container: HTMLDivElement | undefined;
// 【補足】テスト間で状態が漏れないよう、ルートのアンマウントと観測値・スパイ・グローバルの初期化を行う。
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  observed.store = undefined;
  observed.props = undefined;
  observed.deletion = undefined;
  observed.deletionArgs = [];
  observed.deletionCalls = 0;
  observed.requiredHistoryCalls = 0;
  observed.optionalHistoryCalls = 0;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const live: Message[] = [
  { id: 'live', role: 'user', content: 'live', timestamp: 1 },
];
// 【補足】共通セットアップ。引数:
// - supported: デーモンがターンナビゲーション機能をサポートするか（false なら従来動作のみ）
// - cursorOnly: ライブ境界がレコード ID を持たない（カーソルのみのページングしかできない）状態を再現
// - turnCount: ターン索引の件数（4 件以上でグローバルタイムラインが表示される）
// 実物のストアを偽クライアントで構成し、初期読み込み完了を待ってから全 props を指定して描画する。
// 戻り値の click() は 'history.openEarlier' ならターンボタンのクリック、それ以外はホイール操作（上/下）を発火する。
async function setup(supported = true, cursorOnly = false, turnCount = 4) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  const getTranscriptPage = vi
    .fn<DaemonTurnNavigationClient['getTranscriptPage']>()
    .mockResolvedValue({
      v: 1,
      sessionId: 'session',
      events: [],
      targetRecordId: 'old',
      hasOlder: true,
      hasMore: false,
    });
  const store = createDaemonTurnNavigationStore({
    captureLiveBoundary: () => ({
      beforeRecordId: cursorOnly ? undefined : 'live',
      reachable: true,
      isCurrent: () => true,
    }),
  });
  const client: DaemonTurnNavigationClient = {
    owner: {},
    getTurnIndexPage: async () => ({
      v: 1,
      sessionId: 'session',
      snapshot: 'snapshot',
      totalTurns: turnCount,
      start: 0,
      turns: Array.from({ length: turnCount }, (_, ordinal) => ({
        ordinal,
        turnId: ordinal === 0 ? 'old' : `turn-${ordinal}`,
        kind: 'prompt' as const,
        label: 'old',
      })),
    }),
    getTranscriptPage,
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
  store.configure({ sessionId: 'session', supported, client });
  await vi.waitFor(() => expect(store.getSnapshot().mode).not.toBe('loading'));
  observed.store = store;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ref = createRef<MessageListHandle>();
  const legacyLoad = vi.fn();
  const props: TranscriptViewportProps = {
    messages: live,
    pendingApproval: null,
    isResponding: true,
    onEditUserMessage: vi.fn(),
    onBranchSession: vi.fn(),
    onRetryClick: vi.fn(),
    onReloadTranscript: vi.fn(),
    onLoadOlderHistory: legacyLoad,
    hasOlderHistory: true,
    sourceEntries: [
      {
        type: 'source',
        source: {
          id: 'source',
          title: 'Source',
          kind: 'link',
          locator: { type: 'url', url: 'https://example.com/source' },
          createdAt: '2025-01-01',
          updatedAt: '2025-01-01',
        },
      },
    ],
    sourceSessionId: 'session',
    onSourceOpen: vi.fn(),
    sessionViewportComponent: DaemonTranscriptViewport,
  };
  act(() => root!.render(<TranscriptViewport {...props} ref={ref} />));
  const click = async (key: string) => {
    await act(async () => {
      if (key === 'history.openEarlier')
        container!
          .querySelector<HTMLButtonElement>('[data-turn-ordinal]')!
          .click();
      else
        container!
          .querySelector('[data-web-shell-message-list]')!
          .dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              deltaY: key === 'history.loadEarlier' ? -1 : 1,
            }),
          );
    });
  };
  return { store, client, ref, props, getTranscriptPage, click, legacyLoad };
}

describe('TranscriptViewport', () => {
  // 【補足】approvalOverlayActive（承認フッター表示中）の切り替えに応じてルートのクラスが static/relative に変わり、
  // ナビゲーションの中央寄せ基準が変わることを検証。一方で、それをツール承認待ちとは扱わず、
  // 削除フックの sessionBlocked 引数（deletionArgs[1]）は false、pendingApproval は null のままであることも確認する。
  it('centers navigation for approval footers without treating them as tool approvals', async () => {
    const { props } = await setup(true, false, 6);
    for (const approvalOverlayActive of [false, true, false]) {
      act(() =>
        root!.render(
          <TranscriptViewport
            {...props}
            isResponding={false}
            approvalOverlayActive={approvalOverlayActive}
          />,
        ),
      );
      expect(
        container!.querySelector('[data-history-viewport]')?.classList,
      ).toContain(approvalOverlayActive ? 'static' : 'relative');
      expect(observed.deletionArgs[1]).toBe(false);
      expect(observed.props!.pendingApproval).toBeNull();
    }
  });

  // 【補足】ライブ表示では削除ツールバーが出るが、履歴ページ（凍結表示）に切り替えると
  // MessageList へ deletion を渡さず、ツールバーも消え、削除フックへ historical=true（deletionArgs[2]）が渡ることを検証。
  // 過去ページ上の行を削除できてしまうと、ライブの会話状態と食い違うため。
  it('hides deletion and marks it unavailable on a frozen history page', async () => {
    observed.deletion = {
      active: true,
      busy: false,
      disabled: false,
      selected: new Set(['local']),
      allowed: new Set(['local']),
      groupByMessage: new Map(),
      confirming: false,
      canDelete: () => true,
      start: vi.fn(),
      toggle: vi.fn(),
      cancel: vi.fn(),
      setConfirming: vi.fn(),
      submit: vi.fn(),
    };
    const { click } = await setup();
    expect(
      container!.querySelector('[data-web-shell-message-deletion]'),
    ).not.toBeNull();
    await click('history.openEarlier');
    expect(observed.props!.deletion).toBeUndefined();
    expect(
      container!.querySelector('[data-web-shell-message-deletion]'),
    ).toBeNull();
    expect(observed.deletionArgs[2]).toBe(true);
  });

  // 【補足】履歴ページ上のユーザーメッセージから「呼び出し一覧」を開いたとき、ハンドラーには
  // (表示用ブロック ID, そのページ由来の元レコード ID 'old') が渡ることを検証。
  // 履歴ページのブロック ID はページ固有に振り直されるので、元のレコード ID を別途引き当てる必要がある。
  it('passes the historical record UUID from its own page to the tool calls handler', async () => {
    const { props, click } = await setup();
    const onOpen = vi.fn();
    act(() =>
      root!.render(
        <TurnCallsProvider onOpen={onOpen}>
          <TranscriptViewport {...props} />
        </TurnCallsProvider>,
      ),
    );
    await click('history.openEarlier');
    const historicalUser = observed.props!.messages.find(
      (message) => message.role === 'user',
    )!;
    expect(historicalUser.sourceBlockIds?.[0]).not.toBe('old');
    act(() =>
      [...container!.querySelectorAll('button')]
        .find((button) => button.textContent === 'Open calls')!
        .click(),
    );
    expect(onOpen).toHaveBeenCalledWith(
      historicalUser.sourceBlockIds![0],
      'old',
    );
  });
  // 【補足】会話検索ダイアログを開いて文字を入力した後、(1) ストアが非サポートに変わってナビゲーションが消える、
  // (2) タイムラインを隠して検索ボタンの置き場所が無くなる、という「検索ボタンの描画場所が変わる」状況でも、
  // ダイアログ・入力済みクエリ・フォーカスが保たれることを検証。セッション（key）が変われば閉じることも確認する。
  // input.value の設定は React の制御コンポーネントに変更を検知させるため、プロトタイプの setter を直接呼んでいる。
  it('keeps an open search and its query when the navigation host changes', async () => {
    const { store, props, ref } = await setup(true, false, 4);
    const renderSearch = (hidden = false, sessionKey = 'session') =>
      act(async () =>
        root!.render(
          <ConversationSearch
            key={sessionKey}
            threshold={0}
            messageListRef={ref}
          >
            {(trigger) => (
              <TranscriptViewport
                {...props}
                ref={ref}
                hideSessionTimeline={hidden}
                timelineAction={trigger}
              />
            )}
          </ConversationSearch>,
        ),
      );
    await renderSearch();
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="chat.searchConversation"]',
    )!;
    expect(trigger).not.toBeNull();
    await act(async () => trigger.click());
    const input = document.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'typed query');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('typed query');
    await act(async () =>
      store.configure({ sessionId: 'session', supported: false }),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('typed query');
    expect(document.activeElement).not.toBe(document.body);
    await renderSearch(true);
    expect(
      container!.querySelector('button[aria-label="chat.searchConversation"]'),
    ).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe('typed query');
    expect(document.activeElement).not.toBe(document.body);
    await renderSearch(false, 'other-session');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】グローバルターンナビゲーションは索引済みターンが 4 件以上のときだけ表示されることを検証
  // （SESSION_TIMELINE_MIN_VISIBLE_ENTRIES による閾値。短い会話でタイムラインを出しても邪魔なだけのため）。
  it.each([0, 3, 4])(
    'requires at least four indexed turns (count=%i)',
    async (count) => {
      await setup(true, false, count);
      expect(
        container!.querySelector('[data-global-turn-navigation]') !== null,
      ).toBe(count >= 4);
    },
  );
  // 【補足】2 ページにまたがって 1 つのツールグループに統合された行がある場合、読書アンカーは
  // 画面内に見えている子ツールカード（newer-tool、新しい方のページ由来）を基準にし、
  // setViewportAnchor にはそのカードが属するページ（newerPage）が渡されることを検証。
  // getBoundingClientRect のモックで、old 行と older-tool は画面外（上方）、newer-tool だけが見える配置にしている。
  it('pins the visible child of an expanded cross-page tool group', async () => {
    const { store, client, click, getTranscriptPage } = await setup();
    let toolId = 'newer-tool';
    client.materializeTranscriptEvents = () => ({
      blocks: [
        {
          id: toolId,
          kind: 'tool',
          toolCallId: toolId,
          toolName: 'read_file',
          status: 'completed',
          sourceRecordIds: [toolId],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
        ...(toolId === 'newer-tool'
          ? [
              {
                id: 'old',
                kind: 'user' as const,
                text: 'old',
                sourceRecordIds: ['old'],
                createdAt: 1,
                updatedAt: 1,
                clientReceivedAt: 1,
              },
            ]
          : []),
      ],
      nextBlockOrdinal: 2,
      encounteredRecordIds: ['old', toolId],
    });
    getTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session',
      events: [],
      targetRecordId: 'old',
      hasOlder: true,
      hasMore: true,
      nextCursor: 'older',
    });
    await click('history.openEarlier');
    const newerPage = [...store.getViewportSnapshot().pages.keys()][0];
    toolId = 'older-tool';
    getTranscriptPage.mockResolvedValue({
      v: 1,
      sessionId: 'session',
      events: [],
      targetRecordId: 'old',
      hasOlder: true,
      hasMore: false,
    });
    const list = container!.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    Object.defineProperty(list, 'clientHeight', { value: 100 });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        const callId = this.dataset.transcriptToolCallId;
        const top =
          this.dataset.sourceBlockIds === 'old'
            ? -500
            : this.hasAttribute('data-source-block-ids')
              ? -200
              : callId === 'older-tool'
                ? -200
                : callId === 'newer-tool'
                  ? -10
                  : 0;
        const height = callId ? 100 : 300;
        return {
          top,
          bottom: top + height,
          height,
          width: 100,
          left: 0,
          right: 100,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      },
    );
    await click('history.loadEarlier');
    expect(store.getViewportSnapshot().ranges[0]?.pageIds).toHaveLength(2);
    const pin = vi.spyOn(store, 'setViewportAnchor');
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(pin).toHaveBeenLastCalledWith(expect.any(String), newerPage);
  });
  // 【補足】履歴表示への切り替えと復帰を総合的に検証:
  // 1. ライブ時は messages や情報源（sourceEntries）などの props がそのまま渡る
  // 2. 履歴表示中は frozenViewport=true、承認・応答中・再読み込みを無効化し、編集/分岐/再試行/情報源の
  //    コールバックを undefined にする（過去ページからライブ状態を変更させないため）
  // 3. 履歴表示中に新しいライブメッセージが来ても表示は履歴のまま
  // 4. 転送された ref の scrollToBottom() でライブ表示へ戻り、各 props も元に戻る
  it('switches only visible rows, disables historical mutations and returns live through the forwarded handle', async () => {
    const { props, ref, click } = await setup();
    expect(observed.props?.messages).toBe(live);
    expect(observed.props?.sourceEntries).toBe(props.sourceEntries);
    expect(observed.props?.sourceSessionId).toBe('session');
    expect(observed.props?.onSourceOpen).toBe(props.onSourceOpen);
    await click('history.openEarlier');
    expect(
      container
        ?.querySelector('[data-history-viewport]')
        ?.getAttribute('data-history-viewport'),
    ).toBe('historical');
    expect(observed.props).toMatchObject({
      frozenViewport: true,
      pendingApproval: null,
      isResponding: false,
      transcriptReloadPaused: true,
    });
    expect(observed.props?.onEditUserMessage).toBeUndefined();
    expect(observed.props?.onBranchSession).toBeUndefined();
    expect(observed.props?.onRetryClick).toBeUndefined();
    expect(observed.props?.onReloadTranscript).toBeUndefined();
    expect(observed.props?.sourceEntries).toBeUndefined();
    expect(observed.props?.sourceSessionId).toBeUndefined();
    expect(observed.props?.hookStatisticsSessionId).toBe('session');
    expect(observed.props?.onSourceOpen).toBeUndefined();
    const historical = observed.props?.messages;
    const nextLive: Message[] = [
      ...live,
      { id: 'new-live', role: 'assistant', content: 'new', timestamp: 2 },
    ];
    act(() =>
      root!.render(
        <TranscriptViewport {...props} messages={nextLive} ref={ref} />,
      ),
    );
    expect(observed.props?.messages).toBe(historical);
    act(() => ref.current?.scrollToBottom());
    expect(observed.props?.messages).toBe(nextLive);
    expect(observed.props?.onEditUserMessage).toBe(props.onEditUserMessage);
    expect(observed.props?.sourceEntries).toBe(props.sourceEntries);
    expect(observed.props?.sourceSessionId).toBe('session');
    expect(observed.props?.onSourceOpen).toBe(props.onSourceOpen);
  });

  // 【補足】以下 3 つは、どの条件でも従来の「古い履歴を読む」ローダーが MessageList へ渡ることを検証する。
  // ここはターンナビゲーションが有効な通常ケース（スナップショット表示の文言も出ない）。
  it('preserves the original loader with turn navigation enabled', async () => {
    const { legacyLoad } = await setup();
    expect(observed.props?.onLoadOlderHistory).toBe(legacyLoad);
    expect(observed.props?.hasOlderHistory).toBe(true);
    expect(container!.textContent).not.toContain('history.snapshotView');
  });

  // 【補足】デーモンがナビゲーション機能を非サポートの場合。
  it('preserves the unsupported-daemon loader', async () => {
    const { legacyLoad } = await setup(false);
    expect(observed.props?.onLoadOlderHistory).toBe(legacyLoad);
    expect(observed.props?.hasOlderHistory).toBe(true);
  });

  // 【補足】ナビゲーション機能はあるが、ライブ境界のレコード ID が無くカーソル方式のページングしかできない場合。
  it('preserves cursor-only pagination even with the navigation capability', async () => {
    const { legacyLoad } = await setup(true, true);
    expect(observed.props?.onLoadOlderHistory).toBe(legacyLoad);
    expect(observed.props?.hasOlderHistory).toBe(true);
  });

  // 【補足】履歴ページの取得待ち中に（ローカル送信などで）ライブ表示へ戻った場合、遅れて届いた
  // ページは破棄され（pages.size が 0）、表示もライブのままであることを検証。古い要求の結果で画面が
  // 履歴へ勝手に切り替わる競合（レースコンディション）を防ぐ。
  it('invalidates a pending entry when a local send returns to live', async () => {
    const { store, ref, getTranscriptPage, click } = await setup();
    let resolve!: (page: DaemonSessionTranscriptPage) => void;
    getTranscriptPage.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await click('history.openEarlier');
    act(() => ref.current?.scrollToBottom());
    await act(async () => {
      resolve({ v: 1, sessionId: 'session', events: [], hasMore: false });
    });
    expect(store.getViewportSnapshot().pages.size).toBe(0);
    expect(observed.props?.messages).toBe(live);
  });

  // 【補足】DaemonSessionProvider が無い（ストア undefined）環境では、任意版フックで存在確認だけ行い、
  // 必須版フックや削除フックを呼ばずにライブ表示へフォールバックすることを検証。
  // 必須版フックはプロバイダー無しだと例外を投げるため、呼ばれてはならない。
  it('degrades to live MessageList without daemon hooks when no DaemonSessionProvider is mounted', () => {
    observed.store = undefined;
    const ref = createRef<MessageListHandle>();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <TranscriptViewport
          ref={ref}
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={live}
          sourceSessionId="managed-1"
          pendingApproval={null}
          sessionKey="managed-1"
          loadingTranscript={false}
          isResponding={false}
          hasOlderHistory
          onLoadOlderHistory={vi.fn()}
        />,
      ),
    );
    expect(
      container.querySelector('[data-history-viewport="live"]'),
    ).not.toBeNull();
    expect(observed.optionalHistoryCalls).toBeGreaterThan(0);
    expect(observed.requiredHistoryCalls).toBe(0);
    expect(observed.deletionCalls).toBe(0);
    expect(observed.props?.messages).toBe(live);
    expect(observed.props?.deletion).toBeUndefined();
    expect(observed.props?.hookStatisticsSessionId).toBe('managed-1');
    expect(observed.props?.mcpAppSessionId).toBe('managed-1');
    expect(ref.current?.scrollToMessage('any')).toBe(true);
  });

  // 【補足】有効なストアがあっても sessionViewportEnabled=false なら、デーモン用ビューポートを一切使わず
  // （ストア取得フックも削除フックも呼ばない）ライブ表示にすることを検証。
  // フルシェル内に埋め込まれた管理セッション表示など、ナビゲーションを出したくない用途向け。
  it('skips daemon navigation and deletion entirely when sessionViewportEnabled is false even with an active store', async () => {
    const store = createDaemonTurnNavigationStore({
      captureLiveBoundary: () => ({
        beforeRecordId: 'live',
        reachable: true,
        isCurrent: () => true,
      }),
    });
    const client: DaemonTurnNavigationClient = {
      owner: {},
      getTurnIndexPage: vi.fn().mockResolvedValue({
        v: 1,
        sessionId: 'daemon-session',
        snapshot: 'snap',
        totalTurns: 5,
        start: 0,
        turns: Array.from({ length: 5 }, (_, ordinal) => ({
          ordinal,
          turnId: `turn-${ordinal}`,
          kind: 'prompt' as const,
          label: `turn ${ordinal}`,
        })),
      }),
      getTranscriptPage: vi.fn(),
      materializeTranscriptEvents: () => ({
        blocks: [],
        nextBlockOrdinal: 1,
        encounteredRecordIds: [],
      }),
    };
    store.configure({ sessionId: 'daemon-session', supported: true, client });
    await vi.waitFor(() =>
      expect(store.getSnapshot().mode).not.toBe('loading'),
    );
    observed.store = store;
    const ref = createRef<MessageListHandle>();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <TranscriptViewport
          ref={ref}
          sessionViewportEnabled={false}
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={live}
          pendingApproval={null}
          sessionKey="managed-in-full-shell"
          loadingTranscript={false}
          isResponding={false}
        />,
      ),
    );
    expect(
      container.querySelector('[data-history-viewport="live"]'),
    ).not.toBeNull();
    expect(observed.optionalHistoryCalls).toBe(0);
    expect(observed.requiredHistoryCalls).toBe(0);
    expect(observed.deletionCalls).toBe(0);
    expect(observed.props?.messages).toBe(live);
    expect(observed.props?.deletion).toBeUndefined();
    expect(ref.current?.scrollToMessage('any')).toBe(true);
  });

  // 【補足】sessionViewportComponent を注入しない場合はライブ表示になることを検証。
  // sessionViewportEnabled=false を明示したときは警告しないが、既定（true）のまま注入し忘れたときは
  // 設定ミスとして console.warn で知らせる（開発時の気付き用）。
  it('renders live MessageList without daemon hooks when sessionViewportComponent is omitted and warns in dev when enabled', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ref = createRef<MessageListHandle>();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    try {
      act(() =>
        root!.render(
          <TranscriptViewport
            ref={ref}
            sessionViewportEnabled={false}
            messages={live}
            sourceSessionId="managed-only"
            pendingApproval={null}
            sessionKey="managed-only"
            loadingTranscript={false}
            isResponding={false}
          />,
        ),
      );
      expect(warnSpy).not.toHaveBeenCalled();

      act(() =>
        root!.render(
          <TranscriptViewport
            ref={ref}
            messages={live}
            sourceSessionId="managed-only"
            pendingApproval={null}
            sessionKey="managed-only"
            loadingTranscript={false}
            isResponding={false}
          />,
        ),
      );
      expect(
        container.querySelector('[data-history-viewport="live"]'),
      ).not.toBeNull();
      expect(observed.optionalHistoryCalls).toBe(0);
      expect(observed.requiredHistoryCalls).toBe(0);
      expect(observed.deletionCalls).toBe(0);
      expect(observed.props?.messages).toBe(live);
      expect(observed.props?.hookStatisticsSessionId).toBe('managed-only');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'sessionViewportEnabled without sessionViewportComponent',
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
