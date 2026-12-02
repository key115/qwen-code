// @vitest-environment jsdom
import {
  McpAppHostContext,
  McpAppToolsContext,
  McpAppGeneratedUiContext,
} from '../mcpAppHostContext';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
  type DaemonTurnNavigationClient,
} from '../daemon/session/turn-navigation-store';
import type { MessageListProps } from './MessageList';
import type { Message } from '../adapters/types';

// 【補足】このファイルの役割: TranscriptViewport（+ 注入された DaemonTranscriptViewport）で
// MCP App（MCP サーバーが提供する HTML UI を iframe 内で動かす拡張。@modelcontextprotocol/ext-apps）を
// 表示するときの「セッションへの結び付け（binding）」を、実際の部品同士の配線で検証する統合寄りの単体テスト。
// - ライブ表示と履歴（過去ターン）表示の両方で、App が属するセッションとツール呼び出し権限
//   （McpAppToolsContext の sessionId）が一致する場合だけ serverTools 機能（App からの MCP ツール呼び出し）を渡すこと
// - 一致しない／セッション未指定の場合は serverTools を渡さないこと
// - 組み込み Generated UI は別セッションの有効化情報では起動しないこと
// AppBridge（iframe との postMessage 通信）はモックし、構築回数と渡された capabilities を観測する。
// 対象の実装: components/messages/McpApp.tsx（callTool の有無で serverTools を付ける箇所）。

// 【補足】メッセージ削除機能のフックは本テストに無関係なので無効化する。
vi.mock('../hooks/useMessageDeletion', () => ({
  useMessageDeletion: () => undefined,
}));

// 【補足】モック AppBridge の観測用状態。constructed=構築回数（App の iframe がマウントされた回数）、
// last=最後に作られたインスタンス（McpApp.tsx が設定する oncalltool 等のハンドラーを後から呼ぶため）、
// lastCapabilities=コンストラクタ第 3 引数で渡されたホスト側の機能（serverTools の有無を検証する）。
const appBridgeMocks = vi.hoisted(() => ({
  constructed: 0,
  last: null as {
    onsandboxready?: () => void;
    oninitialized?: () => void;
    oncalltool?: (
      params: {
        name: string;
        arguments?: Record<string, unknown>;
        _meta?: { progressToken?: string | number };
      },
      extra: {
        signal: AbortSignal;
        requestId?: number;
        sendNotification?: ReturnType<typeof vi.fn>;
      },
    ) => Promise<unknown>;
  } | null,
  lastCapabilities: undefined as unknown,
  setHostContext: vi.fn(),
  connect: vi.fn(() => Promise.resolve()),
  close: vi.fn(() => Promise.resolve()),
  sendSandboxResourceReady: vi.fn(() => Promise.resolve()),
  sendToolInput: vi.fn(() => Promise.resolve()),
  sendToolResult: vi.fn(() => Promise.resolve()),
  teardownResource: vi.fn(() => Promise.resolve()),
}));

// 【補足】MCP Apps SDK のブリッジをクラスごと差し替える。メソッドはすべて共有の vi.fn() を指し、
// コンストラクタで観測用状態を更新する。
vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  PostMessageTransport: class PostMessageTransport {},
  AppBridge: class AppBridge {
    setHostContext = appBridgeMocks.setHostContext;
    connect = appBridgeMocks.connect;
    close = appBridgeMocks.close;
    sendSandboxResourceReady = appBridgeMocks.sendSandboxResourceReady;
    sendToolInput = appBridgeMocks.sendToolInput;
    sendToolResult = appBridgeMocks.sendToolResult;
    teardownResource = appBridgeMocks.teardownResource;
    constructor(_app: unknown, _info: unknown, capabilities?: unknown) {
      appBridgeMocks.constructed += 1;
      appBridgeMocks.last = this;
      appBridgeMocks.lastCapabilities = capabilities;
    }
  },
}));

// 【補足】store=テストで作ったターンナビゲーションストアを DaemonSessionProvider のフック経由で返すための入れ物。
// feedbackSession=useAssistantFeedback() に渡されたセッション ID（ライブ表示では 'session'、
// 履歴表示では undefined になることを検証する）。
const observed = vi.hoisted(() => ({
  store: undefined as DaemonHistoryNavigationStore | undefined,
  feedbackSession: undefined as string | undefined,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => observed.store,
  useOptionalDaemonHistoryNavigationStore: () => observed.store,
}));
// 【補足】i18n はキー文字列をそのまま返すモックにする（例: 'history.returnLatest' がボタン文言になる）。
vi.mock('../i18n', () => {
  const t = (key: string) => key;
  return { useI18n: () => ({ t }) };
});
// 【補足】本物の useAssistantFeedback を呼びつつ、渡された sessionId だけ記録する部分モック。
// importOriginal で元モジュールを取得し、スプレッド構文 ...actual で他の export はそのまま残す。
vi.mock('../hooks/useAssistantFeedback', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useAssistantFeedback')>();
  return {
    ...actual,
    useAssistantFeedback: (sessionId?: string) => {
      observed.feedbackSession = sessionId;
      return actual.useAssistantFeedback(sessionId);
    },
  };
});
// 【補足】上の vi.mock を効かせた状態で読み込むため、トップレベル await の動的 import を使う。
const { TranscriptViewport } = await import('./TranscriptViewport');
const { DaemonTranscriptViewport } = await import('./DaemonTranscriptViewport');
let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】ツール結果（rawOutput）として渡す MCP App の表示データ。fallbackText は iframe を
// 出せないときに代わりに表示する文字列。
const display = {
  type: 'mcp_app',
  serverName: 'demo',
  resourceUri: 'ui://demo/app',
  html: '<main>App</main>',
  toolResult: { content: [] },
  toolArguments: {},
  fallbackText: 'App fallback',
};
// 【補足】ライブ表示（最新）のメッセージ: MCP App を返したツール呼び出し 1 件を含むツールグループ。
const live: Message[] = [
  {
    id: 'live',
    role: 'tool_group',
    tools: [
      {
        callId: 'app',
        toolName: 'mcp__demo__render',
        status: 'completed',
        rawOutput: display,
      },
    ],
  },
];
// 【補足】McpAppToolsContext 経由で App に渡す「デーモンへの MCP ツール呼び出し」のモック。
const callTool = vi.fn(async () => ({
  content: [{ type: 'text' as const, text: 'fixture-success' }],
}));
// 【補足】テスト環境を組み立てるヘルパー。手順:
// 1. requestAnimationFrame 等をスタブし、ターンナビゲーションストアを作成
// 2. 偽のクライアントで 4 ターン分の目次と、過去ターン 'old'（ユーザー発話 + MCP App ツール結果）を返すよう設定し、
//    ストアの読み込み完了を待つ
// 3. Context（MCP App ホスト URL・ツール呼び出し・Generated UI 有効化情報）で包んで TranscriptViewport を描画
// 引数: sourceSessionId=表示中メッセージの所属セッション（null で未指定）、toolsSessionId=ツール呼び出し権限の
// セッション、generatedUi=true なら App を組み込み Generated UI の URI にし、有効化情報を別セッション
// （'different-owner'）のものにする。
// 戻り値の openHistory() はターン番号ボタンを押して過去ターン表示へ切り替える。
async function setup(
  sourceSessionId: string | null = 'session',
  toolsSessionId = 'session',
  generatedUi = false,
) {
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
      beforeRecordId: 'live',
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
      totalTurns: 4,
      start: 0,
      turns: Array.from({ length: 4 }, (_, ordinal) => ({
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
          text: 'historical prompt',
          sourceRecordIds: ['old'],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
        {
          id: 'old-app',
          kind: 'tool',
          toolCallId: 'old-app',
          toolName: 'mcp__demo__render',
          status: 'completed',
          rawOutput: display,
          sourceRecordIds: ['old-app'],
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
      ],
      nextBlockOrdinal: 2,
      encounteredRecordIds: ['old', 'old-app'],
    }),
  };
  store.configure({ sessionId: 'session', supported: true, client });
  await vi.waitFor(() => expect(store.getSnapshot().mode).not.toBe('loading'));
  observed.store = store;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const props: MessageListProps = {
    messages: generatedUi
      ? live.map((message) => ({
          ...message,
          tools: message.tools?.map((tool) => ({
            ...tool,
            rawOutput: {
              ...display,
              resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
            },
          })),
        }))
      : live,
    pendingApproval: null,
    isResponding: true,
    sourceSessionId: sourceSessionId ?? undefined,
  };
  act(() =>
    root!.render(
      <McpAppHostContext.Provider value="http://127.0.0.1:4170">
        <McpAppToolsContext.Provider
          value={{ sessionId: toolsSessionId, callTool }}
        >
          <McpAppGeneratedUiContext.Provider
            value={
              generatedUi
                ? {
                    sessionId: 'different-owner',
                    status: { version: 1, enabled: true },
                  }
                : undefined
            }
          >
            <TranscriptViewport
              {...props}
              sessionViewportComponent={DaemonTranscriptViewport}
            />
          </McpAppGeneratedUiContext.Provider>
        </McpAppToolsContext.Provider>
      </McpAppHostContext.Provider>,
    ),
  );
  const openHistory = async () => {
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-turn-ordinal]')!
        .click();
    });
  };
  return { openHistory };
}

// 【補足】ライブ／履歴表示で実際の配線どおりに App が結び付くかを検証するテスト群。
describe('historical App real wiring', () => {
  // 【補足】組み込み Generated UI の有効化情報が別セッションのものなら、App を起動せず
  // （iframe も AppBridge も作らず）フォールバック文言だけを出すこと。権限の流用を防ぐ。
  it('does not mount a built-in App using another session capability, even when expanded', async () => {
    await setup('session', 'session', true);
    expect(container!.textContent).toContain('App fallback');
    expect(container!.querySelector('iframe')).toBeNull();
    expect(appBridgeMocks.constructed).toBe(0);
  });

  // 【補足】セッションが一致する場合の一連の流れ:
  // 1. ライブ表示で serverTools 付きの AppBridge が作られ、oncalltool から callTool が呼べる
  // 2. 過去ターンを開くと履歴ビューポートで App が再構築され（constructed=2）、引き続き serverTools 付き。
  //    履歴側の呼び出しも serverName・resourceUri 付きで callTool に渡る。フィードバックは無効（undefined）
  // 3. 「最新に戻る」でライブ表示に戻ると再構築され（constructed=3）、serverTools とフィードバックが復活する
  it('preserves serverTools for bound historical session', async () => {
    const { openHistory } = await setup();
    await act(async () => {
      await Promise.resolve();
    });
    expect(appBridgeMocks.lastCapabilities).toHaveProperty('serverTools');
    expect(observed.feedbackSession).toBe('session');
    expect(appBridgeMocks.last?.oncalltool).toBeTypeOf('function');
    await appBridgeMocks.last!.oncalltool!(
      { name: 'get-embed-token', arguments: {} },
      { signal: new AbortController().signal },
    );
    expect(callTool).toHaveBeenCalledTimes(1);
    await openHistory();
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container!
        .querySelector('[data-history-viewport]')
        ?.getAttribute('data-history-viewport'),
    ).toBe('historical');
    expect(container!.textContent).not.toContain('history.viewError');
    expect(appBridgeMocks.constructed).toBe(2);
    expect(appBridgeMocks.lastCapabilities).toHaveProperty('serverTools');
    expect(observed.feedbackSession).toBeUndefined();
    await appBridgeMocks.last!.oncalltool!(
      { name: 'get-embed-token', arguments: { from: 'history' } },
      { signal: new AbortController().signal },
    );
    expect(callTool).toHaveBeenLastCalledWith(
      {
        serverName: 'demo',
        resourceUri: 'ui://demo/app',
        name: 'get-embed-token',
        arguments: { from: 'history' },
      },
      expect.any(AbortSignal),
    );
    expect(callTool).toHaveBeenCalledTimes(2);
    await act(async () => {
      Array.from(container!.querySelectorAll('button'))
        .find((x) => x.textContent === 'history.returnLatest')!
        .click();
    });
    expect(
      container!
        .querySelector('[data-history-viewport]')
        ?.getAttribute('data-history-viewport'),
    ).toBe('live');
    expect(appBridgeMocks.constructed).toBe(3);
    expect(appBridgeMocks.lastCapabilities).toHaveProperty('serverTools');
    expect(observed.feedbackSession).toBe('session');
  });
});

// 【補足】各テスト前に AppBridge の観測状態と callTool の呼び出し記録をリセットする。
beforeEach(() => {
  appBridgeMocks.constructed = 0;
  appBridgeMocks.last = null;
  appBridgeMocks.lastCapabilities = undefined;
  callTool.mockClear();
});
// 【補足】セッションが結び付かないケースでは、ライブでも履歴でも serverTools を渡さないこと。
// standalone=メッセージの所属セッションが無い、mismatched=ツール権限が別セッションのもの。
// どちらも oncalltool が設定されず callTool が一度も呼ばれないことを確認する。
// `as const` で配列要素を読み取り専用のタプル型（リテラル型）として扱い、各引数の型を正確にしている。
describe('binding controls', () => {
  it.each([
    ['standalone', null, 'session'],
    ['mismatched', 'session', 'other-session'],
  ] as const)(
    '%s has no live or historical serverTools',
    async (_label, source, tools) => {
      const { openHistory } = await setup(source, tools);
      await act(async () => {
        await Promise.resolve();
      });
      expect(appBridgeMocks.lastCapabilities).not.toHaveProperty('serverTools');
      expect(appBridgeMocks.last?.oncalltool).toBeUndefined();
      await openHistory();
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        container!
          .querySelector('[data-history-viewport]')
          ?.getAttribute('data-history-viewport'),
      ).toBe('historical');
      expect(container!.textContent).not.toContain('history.viewError');
      expect(appBridgeMocks.constructed).toBe(2);
      expect(appBridgeMocks.lastCapabilities).not.toHaveProperty('serverTools');
      expect(appBridgeMocks.last?.oncalltool).toBeUndefined();
      expect(callTool).not.toHaveBeenCalled();
    },
  );
});
