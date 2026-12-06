// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  createRef,
  startTransition,
  Suspense,
  type ComponentProps,
  type RefObject,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import type { Message, PermissionRequest } from '../adapters/types';
import { transcriptBlocksToDaemonMessages } from '../adapters/transcriptToMessages';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider } from '../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../transcriptRenderMode';
import { WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS } from '../constants/sessions';
import flashStyles from './MessageLocateFlash.module.css';
import styles from './MessageList.module.css';
import { ModRowsProvider } from './messages/ModAssistantMessage';
import { ModRowAsker, ModRowAskerContext } from './messages/mod-rows';

// 【補足】このファイルの役割: Web Shell のチャット履歴一覧コンポーネント
// MessageList（./MessageList.tsx）を jsdom 上で実際にレンダリングし、DOM を見て
// 振る舞いを検証する結合寄りの単体テスト（vitest）。
// 主な検証対象は (1) 完了したターンの折りたたみ（turn collapse）、
// (2) compact モードでのツール/思考（thinking）行のまとめ表示、
// (3) 位置ジャンプ（scrollToMessage）と自動スクロール（最下部追従）、
// (4) 古い履歴の追加読み込み（ページング）、(5) 失敗プロンプトの再送・編集ボタン など。
// 重い子コンポーネント（MessageItem 等）や仮想スクロール（@tanstack/react-virtual）は
// 下の vi.mock で軽量なスタブに置き換え、MessageList 自身のロジックだけを見る。
// 本番では packages/web-shell/client の画面（WebShell 本体）から MessageList が使われる。
//
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、普通の const はまだ初期化
// されておらず参照できない。テスト側とモック側で共有したい状態はここで作る。
// virtualizerTestState: 仮想スクロールのモックが受け取った引数（getItemKey, overscan）を
// 記録し、itemSizeCache や scrollToIndex などをテストから観察・操作するための共有状態。
const virtualizerTestState = vi.hoisted(() => ({
  getItemKeys: [] as Array<(index: number) => string | number>,
  overscan: vi.fn(),
  itemSizeCache: new Map<string | number, number>(),
  resizeItem: vi.fn(),
  scrollToIndex: vi.fn(),
  renderItems: true,
}));
// 【補足】messageItemTestState: MessageItem モックが受け取った tool 配列の記録と、
// tool_group だけ本物の MessageItem を描画させるスイッチ（renderActualToolGroup）。
const messageItemTestState = vi.hoisted(() => ({
  toolArrays: [] as unknown[][],
  renderActualToolGroup: false,
}));

// Mock the shared context and the heavy row children so this test exercises only
// MessageList's own collapse + deferred-scroll logic, not the whole render tree.
// 日本語
// 共有コンテキストと重い行の子コンポーネントをモックし、このテストが
// MessageList 自身の折りたたみ処理と遅延スクロール処理だけを検証するようにする
// （レンダリングツリー全体は対象にしない）。
vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});
// 【補足】MessageItem（1 メッセージ行の描画）のモック。本物の代わりに
// data-testid="msg-<id>" の div を描画し、MessageList から渡された props
// （アクション表示可否、ロケート中のハイライト、送信失敗状態、ツール ID 一覧、
// thinking の内容など）を data-* 属性として DOM に書き出す。
// こうするとテストは querySelector + getAttribute で「MessageList が各行に何を渡したか」
// を確認できる。retry/edit/branch ボタンもコールバック配線の確認用に最小限だけ描画する。
// importOriginal は本物のモジュールを取得する vitest の機能で、
// renderActualToolGroup=true のときだけ本物の MessageItem に委譲する。
vi.mock('./MessageItem', async (importOriginal) => {
  const React = await import('react');
  const { useWebShellCustomization } = await import('../customization');
  const { MessageItem: ActualMessageItem } =
    await importOriginal<typeof import('./MessageItem')>();
  return {
    MessageItem: (props: ComponentProps<typeof ActualMessageItem>) => {
      const { renderAssistantTurnFooter } = useWebShellCustomization();
      if (
        messageItemTestState.renderActualToolGroup &&
        props.message.role === 'tool_group'
      )
        return React.createElement(ActualMessageItem, props);
      const {
        message,
        showAssistantActions,
        assistantFooterAlwaysVisible,
        showAssistantBranch,
        onBranchSession,
        branchRecordId,
        isLocateFlashing,
        assistantTurnFooterInfo,
        sendFailed,
        sendFailedStatus,
        onRetrySend,
        onEditUserMessage,
        assistantFeedbackPromptId,
      } = props;
      if (message.role === 'tool_group') {
        messageItemTestState.toolArrays.push(message.tools);
      }
      const assistantTurnFooter = assistantTurnFooterInfo
        ? renderAssistantTurnFooter?.(assistantTurnFooterInfo)
        : undefined;
      return React.createElement(
        'div',
        {
          'data-testid': `msg-${message.id}`,
          'data-assistant-actions': String(Boolean(showAssistantActions)),
          'data-footer-visible': String(Boolean(assistantFooterAlwaysVisible)),
          'data-feedback-prompt': assistantFeedbackPromptId,
          'data-locate-flashing': isLocateFlashing ? 'true' : undefined,
          'data-send-failed': sendFailed ? 'true' : undefined,
          'data-send-failed-status': sendFailedStatus,
          'data-timestamp': message.timestamp,
          'data-message-content':
            'content' in message ? message.content : undefined,
          'data-tool-ids':
            message.role === 'tool_group'
              ? message.tools.map((tool) => tool.callId).join(',')
              : undefined,
          'data-thought-content':
            message.role === 'tool_group'
              ? message.thoughts?.map((thought) => thought.content).join('|')
              : undefined,
          'data-thought-streaming':
            message.role === 'tool_group'
              ? message.thoughts
                  ?.map((thought) => String(Boolean(thought.isStreaming)))
                  .join('|')
              : undefined,
          'data-thought-parents':
            message.role === 'tool_group'
              ? message.thoughts
                  ?.map((thought) => thought.parentToolCallId ?? '')
                  .join('|')
              : undefined,
        },
        sendFailed
          ? React.createElement(
              'button',
              {
                'data-testid': `retry-${message.id}`,
                onClick: onRetrySend,
                type: 'button',
              },
              'retry',
            )
          : null,
        onEditUserMessage
          ? React.createElement(
              'button',
              {
                'data-testid': `edit-${message.id}`,
                onClick: onEditUserMessage,
                type: 'button',
              },
              'edit',
            )
          : null,
        message.role === 'thinking'
          ? React.createElement('button', {
              'aria-expanded': 'false',
              'data-testid': `disclosure-${message.id}`,
            })
          : null,
        message.role === 'thinking'
          ? React.createElement(
              'details',
              null,
              React.createElement(
                'summary',
                { 'data-testid': `native-disclosure-${message.id}` },
                React.createElement('span', null, 'Context details'),
              ),
              'Context contents',
            )
          : null,
        showAssistantBranch
          ? React.createElement('button', {
              'data-testid': `branch-${message.id}`,
              onClick: () => onBranchSession?.(branchRecordId),
            })
          : null,
        assistantTurnFooter,
      );
    },
  };
});
// 【補足】ツール承認 UI と質問 UI はこのテストの関心外なので何も描画しないスタブにする。
vi.mock('./messages/ToolApproval', () => ({ ToolApproval: () => null }));
vi.mock('./messages/AskUserQuestion', () => ({ AskUserQuestion: () => null }));
// 【補足】仮想スクロール（virtualization: 画面内の行だけ DOM に描画する手法）の
// ライブラリ useVirtualizer のモック。jsdom にはレイアウト計算がないため、
// 本物だと何も描画されない。代わりに「先頭最大 5 行・1 行 80px」の固定配置を返す。
// renderItems=false にすると仮想行を 1 つも返さず、未描画状態を再現できる。
// getItemKey/overscan は virtualizerTestState に記録し、キーの付け方などを後で検証する。
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({
    count,
    enabled,
    getItemKey,
    overscan,
  }: {
    count: number;
    enabled: boolean;
    getItemKey: (index: number) => string | number;
    overscan: number;
  }) => {
    virtualizerTestState.getItemKeys.push(getItemKey);
    virtualizerTestState.overscan(overscan);
    const virtualItems =
      enabled && virtualizerTestState.renderItems
        ? Array.from({ length: Math.min(count, 5) }, (_, index) => ({
            key: getItemKey(index),
            index,
            start: index * 80,
          }))
        : [];
    return {
      getVirtualItems: () => virtualItems,
      getTotalSize: () => (enabled ? count * 80 : 0),
      measureElement: () => {},
      resizeItem: virtualizerTestState.resizeItem,
      itemSizeCache: virtualizerTestState.itemSizeCache,
      scrollToIndex: virtualizerTestState.scrollToIndex,
      getOffsetForIndex: () => [320, 'center'],
    };
  },
}));

// 【補足】モック登録後に動的 import（トップレベル await, ESM の機能）で本体を読み込む。
// こうすることで MessageList が読み込む依存に確実にモックが適用される。
const { MessageList } = await import('./MessageList');
const { CompactModeContext } = await import('../WebShellContexts');
type MessageListHandle = import('./MessageList').MessageListHandle;

// 【補足】React に「act() 環境で動いている」と伝えるフラグ。これが無いと
// act() を使うたびに警告が出る。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom provides neither ResizeObserver (MessageList's resize guard) nor a real
// scrollIntoView (the non-virtual scroll path) — stub both.
// 日本語
// jsdom には ResizeObserver（MessageList のリサイズ監視で使用）も、実際に動く
// scrollIntoView（仮想化しない場合のスクロール経路）も無いので、両方をスタブ化する。
// 【補足】ResizeObserverStub は生成時にコールバックを記録し、triggerResizeObservers()
// でテストから任意のタイミングで「サイズが変わった」通知を発火できるようにする。
// resizeObserversFireOnObserve=true の間は observe() した瞬間に 1 回通知する
// （本物のブラウザも observe 直後に初回通知を送るため、その挙動を模している）。
const resizeObserverCallbacks: ResizeObserverCallback[] = [];
let resizeObserversFireOnObserve = true;
class ResizeObserverStub {
  constructor(private readonly callback: ResizeObserverCallback) {
    resizeObserverCallbacks.push(callback);
  }
  observe() {
    if (resizeObserversFireOnObserve) {
      this.callback([], this as unknown as ResizeObserver);
    }
  }
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver =
  ResizeObserverStub;
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

function triggerResizeObservers() {
  for (const callback of resizeObserverCallbacks) {
    callback([], {} as ResizeObserver);
  }
}

// 【補足】mount() で作った React ルートを記録しておき、afterEach で必ずアンマウントする。
// あわせて各モックの共有状態・フェイクタイマー・spy を初期化し、テスト間の干渉を防ぐ。
const mounted: Array<{
  root: Root;
  container: HTMLElement;
  transcriptRenderMode: TranscriptRenderMode;
  compactMode: boolean;
}> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  resizeObserverCallbacks.length = 0;
  resizeObserversFireOnObserve = true;
  virtualizerTestState.itemSizeCache.clear();
  virtualizerTestState.resizeItem.mockClear();
  virtualizerTestState.renderItems = true;
  virtualizerTestState.getItemKeys.length = 0;
  virtualizerTestState.overscan.mockClear();
  messageItemTestState.toolArrays.length = 0;
  messageItemTestState.renderActualToolGroup = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】Extract<Message, { role: 'user' }> は、ユニオン型 Message から
// role が 'user' の要素型だけを取り出す TypeScript のユーティリティ型。
// Java でいえば「判別子付きのサブクラスを 1 つ指定する」イメージ。
// 以下の userMsg/toolMsg/asstMsg… は、テスト用メッセージを短く作るファクトリ関数。
// toolMsg は Read ツール 1 個のツールグループ、agentMsg はバックグラウンド実行の
// サブエージェント（Agent ツール）呼び出し、recapMsg は要約（recap）用のシステム行、
// backgroundNotificationMsg はバックグラウンドエージェント完了通知を表す。
type UserMessage = Extract<Message, { role: 'user' }>;
type ToolGroupMessage = Extract<Message, { role: 'tool_group' }>;
type AssistantMessage = Extract<Message, { role: 'assistant' }>;
type SystemMessage = Extract<Message, { role: 'system' }>;
type ThinkingMessage = Extract<Message, { role: 'thinking' }>;
type PlanMessage = Extract<Message, { role: 'plan' }>;

const userMsg = (id: string): UserMessage => ({
  id,
  role: 'user',
  content: 'q',
});
const userShellMsg = (
  id: string,
): Extract<Message, { role: 'user_shell' }> => ({
  id,
  role: 'user_shell',
  command: 'npm test',
  output: '',
});
const toolMsg = (id: string): ToolGroupMessage => ({
  id,
  role: 'tool_group',
  tools: [{ callId: `call-${id}`, toolName: 'Read', status: 'completed' }],
});
const agentMsg = (id: string): ToolGroupMessage => ({
  id,
  role: 'tool_group',
  tools: [
    {
      callId: `call-${id}`,
      toolName: 'Agent',
      status: 'completed',
      args: { subagent_type: 'explore', run_in_background: true },
    },
  ],
});
const standaloneToolMsg = (id: string, toolName: string): ToolGroupMessage => ({
  id,
  role: 'tool_group',
  tools: [{ callId: `call-${id}`, toolName, status: 'completed' }],
});
const asstMsg = (id: string): AssistantMessage => ({
  id,
  role: 'assistant',
  content: 'answer',
});
const systemMsg = (id: string): SystemMessage => ({
  id,
  role: 'system',
  content: 'cancelled',
  variant: 'warning',
  source: 'prompt_cancelled',
});
const recapMsg = (id: string): SystemMessage => ({
  id,
  role: 'system',
  content: 'Recap: earlier work',
  variant: 'info',
  source: 'recap',
});
const backgroundNotificationMsg = (
  id: string,
  toolUseId?: string,
): SystemMessage => ({
  id,
  role: 'system',
  content: 'Background agent completed.',
  variant: 'info',
  source: 'background_notification',
  ...(toolUseId ? { data: { kind: 'agent', toolUseId } } : {}),
});
const monitorNotificationMsg = (id: string): SystemMessage => ({
  id,
  role: 'system',
  content: 'Background monitor completed.',
  variant: 'info',
  source: 'background_notification',
  data: { kind: 'monitor' },
});
const describedAgentMsg = (
  id: string,
  description: string,
): ToolGroupMessage => ({
  id,
  role: 'tool_group',
  tools: [
    {
      callId: `call-${id}`,
      toolName: 'Agent',
      status: 'completed',
      args: { subagent_type: 'explore', description, run_in_background: true },
    },
  ],
});
const thinkingMsg = (id: string): ThinkingMessage => ({
  id,
  role: 'thinking',
  content: 'thinking',
});
const planMsg = (id: string): PlanMessage => ({
  id,
  role: 'plan',
  todos: [{ id: 'todo-1', content: 'step one', status: 'pending' }],
});

// 【補足】mount(): MessageList を I18n・カスタマイズ・compact モード・描画モードの
// 各 Provider で包んで document に描画し、外側の container 要素を返すヘルパー。
// opts で MessageList の props（履歴ページング、送信失敗状態、ブランチ作成など）を
// テストごとに差し替えられる。戻り値の container に対して querySelector で検証する。
function mount(
  messages: Message[],
  ref?: RefObject<MessageListHandle | null>,
  opts: {
    frozenViewport?: boolean;
    hideSessionTimeline?: boolean;
    loadingTranscript?: boolean;
    catchingUp?: boolean;
    hasOlderHistory?: boolean;
    loadingOlderHistory?: boolean;
    historyCapacityReached?: boolean;
    historyPaginationError?: boolean;
    onLoadOlderHistory?: (options?: { force?: boolean }) => Promise<void>;
    sessionKey?: string;
    transcriptBlockCount?: number;
    transcriptActivity?: {
      getSnapshot(): {
        lastEventId?: number;
        blocks?: { readonly length: number };
      };
      subscribe(listener: () => void): () => void;
    };
    onReloadTranscript?: (signal: AbortSignal) => Promise<void>;
    isResponding?: boolean;
    transcriptRenderMode?: TranscriptRenderMode;
    hideFirstUserMessage?: boolean;
    firstTurnMetrics?: {
      durationMs?: number;
      inputTokens?: number;
      outputTokens?: number;
      cachedTokens?: number;
    };
    includeSubagentToolUsageInMetrics?: boolean;
    onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
    sourceSessionId?: string;
    onCanScrollToBottomChange?: (canScrollToBottom: boolean) => void;
    customization?: WebShellCustomization;
    compactMode?: boolean;
    pendingApproval?: PermissionRequest | null;
    failedPromptMessageId?: string;
    failedPromptStatus?: 'failed' | 'uncertain';
    onRetryFailedPrompt?: () => void;
    onEditUserMessage?: (turnIndex: number, content: string) => void;
  } = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={opts.customization ?? {}}>
          <CompactModeContext.Provider value={opts.compactMode ?? false}>
            <TranscriptRenderModeProvider
              value={opts.transcriptRenderMode ?? 'interactive'}
            >
              <MessageList
                ref={ref}
                frozenViewport={opts.frozenViewport}
                messages={messages}
                pendingApproval={opts.pendingApproval ?? null}
                hideSessionTimeline={opts.hideSessionTimeline}
                loadingTranscript={opts.loadingTranscript}
                catchingUp={opts.catchingUp}
                hasOlderHistory={opts.hasOlderHistory}
                loadingOlderHistory={opts.loadingOlderHistory}
                historyCapacityReached={opts.historyCapacityReached}
                historyPaginationError={opts.historyPaginationError}
                onLoadOlderHistory={opts.onLoadOlderHistory}
                sessionKey={opts.sessionKey}
                transcriptBlockCount={opts.transcriptBlockCount}
                transcriptActivity={opts.transcriptActivity}
                onReloadTranscript={opts.onReloadTranscript}
                isResponding={opts.isResponding}
                hideFirstUserMessage={opts.hideFirstUserMessage}
                firstTurnMetrics={opts.firstTurnMetrics}
                includeSubagentToolUsageInMetrics={
                  opts.includeSubagentToolUsageInMetrics
                }
                onBranchSession={opts.onBranchSession}
                sourceSessionId={opts.sourceSessionId}
                onCanScrollToBottomChange={opts.onCanScrollToBottomChange}
                failedPromptMessageId={opts.failedPromptMessageId}
                failedPromptStatus={opts.failedPromptStatus}
                onRetryFailedPrompt={opts.onRetryFailedPrompt}
                onEditUserMessage={opts.onEditUserMessage}
              />
            </TranscriptRenderModeProvider>
          </CompactModeContext.Provider>
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({
    root,
    container,
    transcriptRenderMode: opts.transcriptRenderMode ?? 'interactive',
    compactMode: opts.compactMode ?? false,
  });
  return container;
}

// 【補足】既に mount 済みの root に対して、messages などを変えて再描画するヘルパー。
// 「ストリーミングで内容が増えた」「新しいメッセージが届いた」状況を再現するために使う。
// 同じ root で render し直すので、コンポーネントの state（折りたたみ状態など）は保持される。
function rerenderMessages(
  container: HTMLElement,
  messages: Message[],
  opts: {
    loadingTranscript?: boolean;
    catchingUp?: boolean;
    isResponding?: boolean;
    hasOlderHistory?: boolean;
    onLoadOlderHistory?: (options?: { force?: boolean }) => Promise<void>;
    sessionKey?: string;
  } = {},
): void {
  const entry = mounted.find((item) => item.container === container);
  if (!entry) throw new Error('Expected mounted MessageList root');
  act(() => {
    entry.root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={{}}>
          <CompactModeContext.Provider value={entry.compactMode}>
            <TranscriptRenderModeProvider value={entry.transcriptRenderMode}>
              <MessageList
                messages={messages}
                pendingApproval={null}
                loadingTranscript={opts.loadingTranscript}
                catchingUp={opts.catchingUp}
                isResponding={opts.isResponding}
                hasOlderHistory={opts.hasOlderHistory}
                onLoadOlderHistory={opts.onLoadOlderHistory}
                sessionKey={opts.sessionKey}
              />
            </TranscriptRenderModeProvider>
          </CompactModeContext.Provider>
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
}

// 【補足】「Parallel agents」（並列サブエージェントのまとめ表示）ボタンを探すヘルパー。
function parallelAgentsSummary(
  container: HTMLElement,
): HTMLButtonElement | null {
  return (
    Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Parallel agents'),
    ) ?? null
  );
}

// 【補足】呼び出し側が自分で作った root に、Provider を最小限（I18n のみ）にして描画する版。
function renderInto(
  root: Root,
  messages: Message[],
  ref?: RefObject<MessageListHandle | null>,
  opts: {
    loadingTranscript?: boolean;
    catchingUp?: boolean;
    isResponding?: boolean;
    onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
    onCanScrollToBottomChange?: (canScrollToBottom: boolean) => void;
  } = {},
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <MessageList
          ref={ref}
          messages={messages}
          pendingApproval={null}
          loadingTranscript={opts.loadingTranscript}
          catchingUp={opts.catchingUp}
          isResponding={opts.isResponding}
          onBranchSession={opts.onBranchSession}
          onCanScrollToBottomChange={opts.onCanScrollToBottomChange}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】以下は DOM 検索の短縮ヘルパー。has/isCollapsed は行が描画されているか、
// toggle はターン折りたたみの切り替え要素、click/focusIn/focusOut は act() 内でイベントを
// 発火する（act で包むと React の state 更新と再描画が完了してから次に進める）。
// nextFrame は requestAnimationFrame 1 回分待つ。
const has = (c: HTMLElement, id: string) =>
  c.querySelector(`[data-testid="msg-${id}"]`) !== null;
const assistantActions = (c: HTMLElement, id: string) =>
  c
    .querySelector(`[data-testid="msg-${id}"]`)
    ?.getAttribute('data-assistant-actions');
const isCollapsed = (c: HTMLElement, id: string) =>
  c.querySelector(`[data-testid="msg-${id}"]`) === null;
const queryToggle = (c: HTMLElement, turnId: string) =>
  c.querySelector(`[data-testid="toggle-${turnId}"]`) as HTMLElement | null;
const toggle = (c: HTMLElement, turnId: string) =>
  queryToggle(c, turnId) as HTMLElement;
const disclosure = (c: HTMLElement, id: string) =>
  c.querySelector(`[data-testid="disclosure-${id}"]`) as HTMLElement;
const toggleRow = (c: HTMLElement, turnId: string) =>
  toggle(c, turnId).closest('[role="button"]') as HTMLElement;
const click = (el: Element) =>
  act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const focusIn = (el: Element) =>
  act(() => el.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
const focusOut = (el: Element) =>
  act(() => el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
const nextFrame = () =>
  act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
// A fixed frame budget expires early on a loaded CI host: the frames still
// tick, but the effect they were meant to flush is queued behind everything
// else on the box. Poll frames against a wall-clock deadline instead, so the
// wait stretches with the machine rather than with a frame count. The bound
// stays well inside the lane's per-test budget (60s on shared ECS runners,
// vitest's 5s default elsewhere), so a wait that never resolves still fails
// as an assertion.
// 日本語
// 「固定のフレーム数だけ待つ」方式は、負荷の高い CI ホストでは早く打ち切られてしまう。
// フレーム自体は進むが、流し込みたかった effect がマシン上の他の処理の後ろに
// 並んでしまうためだ。そこでフレーム数ではなく実時間の締め切りまでフレームを回して
// ポーリングし、待ち時間がマシンの速さに合わせて伸びるようにする。上限は
// 各レーンのテストごとの時間予算（共有 ECS ランナーでは 60 秒、それ以外は vitest 既定の
// 5 秒）より十分短いので、いつまでも成立しない待ちはアサーション失敗として表に出る。
// 【補足】RUNNER_NAME が ecs-qwen- で始まる環境（社内 CI ランナー）では 10 秒、それ以外は 4 秒。
const FLUSH_DEADLINE_MS = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
  ? 10_000
  : 4_000;
const waitForFrames = async (predicate: () => boolean) => {
  const deadline = Date.now() + FLUSH_DEADLINE_MS;
  while (!predicate() && Date.now() < deadline) {
    await nextFrame();
  }
};
// `handleScroll` only paginates while the reader is at the top
// (MessageList.tsx:4862, `curr <= LOAD_OLDER_HISTORY_THRESHOLD_PX`), and the
// auto-scroll driver keeps snapping the container back to the bottom for as
// long as it is following (MessageList.tsx:5542 -> 4123). jsdom stores
// `scrollTop` rather than recomputing it, so a single commit landing after the
// one-frame `scrollCooldown` releases (4119/4148) parks the list at the bottom
// and silently swallows every later scroll dispatch — and because that position
// reads back as "near bottom", it re-arms the driver, so the state absorbs
// instead of recovering. Whether the cooldown has released by then is a race
// between jsdom's ~16.7ms rAF interval and React `act`'s macrotask yield, which
// an idle host wins and a contended one (load 218-270) loses deterministically.
// Re-assert the reader's position inside the same `act` as the dispatch so no
// commit can slip a re-follow in between.
// 日本語
// `handleScroll` は読者が最上部にいるときだけページング（古い履歴の読み込み）を行う
// （MessageList.tsx:4862 の `curr <= LOAD_OLDER_HISTORY_THRESHOLD_PX`）。一方、
// 自動スクロールの駆動処理は「追従中」の間ずっとコンテナを最下部へ戻し続ける
// （MessageList.tsx:5542 -> 4123）。jsdom は `scrollTop` を再計算せず保存するだけなので、
// 1 フレームの `scrollCooldown`（4119/4148）が解除された後に 1 回でもコミットが入ると、
// リストは最下部に固定され、以降のスクロールイベントはすべて黙って無視される。さらに
// その位置は「最下部付近」と読めるため追従が再開され、状態が回復せず吸い込まれ続ける。
// その時点でクールダウンが解除済みかどうかは、jsdom の約 16.7ms 間隔の rAF と React
// `act` のマクロタスク待ちとの競合で決まり、空いたホストでは勝ち、混んだホスト
// （load 218〜270）では確実に負ける。そこで、スクロールイベント発火と同じ `act` の中で
// 読者の位置を再設定し、その間にコミットが割り込んで追従を再開できないようにする。
// 【注意: 実装との差異】ここで挙げている MessageList.tsx の行番号は、元の英語ソースの
// 時点でも既に古くなっていた（例: 条件 `curr <= LOAD_OLDER_HISTORY_THRESHOLD_PX` は
// 元ソースの 5545 行目付近にあった）。日本語コメント追加後はさらにずれているので、
// 行番号ではなく関数名・識別子（handleScroll、scrollCooldown など）で検索するとよい。
const dispatchTopScroll = async (list: HTMLElement) => {
  await act(async () => {
    list.scrollTop = 0;
    list.dispatchEvent(new Event('scroll'));
    await Promise.resolve();
  });
};
// 【補足】getBoundingClientRect をスパイし、リスト幅を指定値に見せかける。
// data-web-shell-message-row を持つ本文要素は左右 64px ずつ余白がある前提で幅を計算する。
// jsdom は幅を常に 0 と返すため、幅に応じた表示切り替えを試すときに使う。
const mockMessageListWidth = (width: number) =>
  vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      const isContent = this.hasAttribute('data-web-shell-message-row');
      const left = isContent ? 64 : 0;
      const contentWidth = isContent ? Math.max(0, width - 128) : width;
      return {
        width: contentWidth,
        height: 600,
        top: 0,
        right: left + contentWidth,
        bottom: 600,
        left,
        x: left,
        y: 0,
        toJSON: () => ({}),
      };
    });
// 【補足】「ユーザー発言 + アシスタント応答」のターンを count 個並べたメッセージ配列を作る。
const simpleTurns = (count: number): Message[] =>
  Array.from({ length: count }, (_, index) => {
    const turn = index + 1;
    return [userMsg(`u${turn}`), asstMsg(`a${turn}`)] as Message[];
  }).flat();

// 【補足】ロケート（scrollToMessage で特定メッセージへジャンプしハイライトする機能）が
// 使うタイマーの寿命を検証する。ジャンプ後もしばらく位置補正やハイライト解除のタイマーが
// 残るため、アンマウント後や連続ジャンプ時にタイマーが漏れたり誤動作しないことを確認する。
describe('MessageList — locate scroll timer lifecycle', () => {
  // 【補足】ジャンプ直後に読者が自分でスクロールして最下部へ戻った場合、ロケートの処理が
  // 終わる前に起きたリサイズでも最下部追従が働く（scrollTop が新しい最下部 1200 になる）ことを確認。
  // scrollHeight/scrollTop を defineProperties で差し替え、jsdom に無いレイアウトを模擬している。
  it('follows a queued resize when the reader resumes following before locate settles', () => {
    vi.useFakeTimers();
    resizeObserversFireOnObserve = false;
    const ref = createRef<MessageListHandle>();
    const container = mount(simpleTurns(2), ref);
    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    let height = 1200;
    let top = 600;
    Object.defineProperties(list, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 600 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, height - 600);
        },
      },
    });
    act(() => {
      expect(ref.current?.scrollToMessage('u2')).toBe(true);
      list.scrollTop = 400;
      list.dispatchEvent(new Event('scroll'));
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: 195 }));
      list.scrollTop = 595;
      list.dispatchEvent(new Event('scroll'));
    });

    height = 1800;
    act(triggerResizeObservers);
    act(() => vi.advanceTimersByTime(150));

    expect(list.scrollTop).toBe(1200);
  });

  // 【補足】ロケートが落ち着く前にアンマウントしたら、その後 requestAnimationFrame を
  // 一切予約しないこと（アンマウント済みコンポーネントへの処理実行やリークを防ぐ）。
  it('does not schedule scroll work after unmounting before locate settles', () => {
    vi.useFakeTimers();
    const ref = createRef<MessageListHandle>();
    const container = mount(simpleTurns(2), ref);
    act(() => vi.advanceTimersByTime(32));

    act(() => {
      expect(ref.current?.scrollToMessage('u1')).toBe(true);
    });
    act(() => vi.advanceTimersByTime(149));

    const index = mounted.findIndex((entry) => entry.container === container);
    const [{ root }] = mounted.splice(index, 1);
    act(() => root.unmount());
    container.remove();
    const requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame');

    act(() => vi.advanceTimersByTime(200));

    expect(requestFrame).not.toHaveBeenCalled();
  });

  // 【補足】連続でジャンプしたとき、ハイライト（data-locate-flashing）が最新の対象だけに付き、
  // scrollIntoView が中央寄せ（block: 'center'）で毎回呼ばれることを確認。
  it('keeps normal and repeated locate scrolling and highlighting working', () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    const ref = createRef<MessageListHandle>();
    const container = mount(simpleTurns(2), ref);
    act(() => vi.advanceTimersByTime(32));

    act(() => {
      expect(ref.current?.scrollToMessage('u1')).toBe(true);
    });
    act(() => vi.advanceTimersByTime(32));
    expect(
      container
        .querySelector('[data-testid="msg-u1"]')
        ?.getAttribute('data-locate-flashing'),
    ).toBe('true');

    act(() => {
      expect(ref.current?.scrollToMessage('u2')).toBe(true);
    });
    act(() => vi.advanceTimersByTime(32));
    expect(
      container
        .querySelector('[data-testid="msg-u2"]')
        ?.getAttribute('data-locate-flashing'),
    ).toBe('true');
    expect(
      container
        .querySelector('[data-testid="msg-u1"]')
        ?.getAttribute('data-locate-flashing'),
    ).toBeNull();
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'center' });
    act(() => vi.advanceTimersByTime(150));
  });

  // 【補足】複数回ジャンプしてからアンマウントすると、保留中のタイマーが 0 個になること。
  it('clears every pending locate timer after repeated navigation and unmount', () => {
    vi.useFakeTimers();
    const ref = createRef<MessageListHandle>();
    const container = mount(simpleTurns(2), ref);
    act(() => vi.advanceTimersByTime(32));

    for (const id of ['u1', 'u2']) {
      act(() => {
        expect(ref.current?.scrollToMessage(id)).toBe(true);
      });
      act(() => vi.advanceTimersByTime(32));
    }

    const index = mounted.findIndex((entry) => entry.container === container);
    const [{ root }] = mounted.splice(index, 1);
    act(() => root.unmount());
    container.remove();

    expect(vi.getTimerCount()).toBe(0);
  });
});

// 【補足】送信に失敗したプロンプトの表示と再送ボタンの配線を検証する。
describe('MessageList — failed prompt retry', () => {
  // 【補足】failedPromptMessageId に一致するユーザー行だけに失敗マークと状態（'uncertain' =
  // 届いたか不明）が付き、他の行には付かないこと、再送ボタンで onRetryFailedPrompt が呼ばれること。
  it('marks only the matching user message and forwards retry and status', () => {
    const onRetry = vi.fn();
    const container = mount([userMsg('u1'), userMsg('u2')], undefined, {
      failedPromptMessageId: 'u1',
      failedPromptStatus: 'uncertain',
      onRetryFailedPrompt: onRetry,
    });

    expect(
      container
        .querySelector('[data-testid="msg-u1"]')
        ?.getAttribute('data-send-failed'),
    ).toBe('true');
    expect(
      container
        .querySelector('[data-testid="msg-u1"]')
        ?.getAttribute('data-send-failed-status'),
    ).toBe('uncertain');
    expect(
      container
        .querySelector('[data-testid="msg-u2"]')
        ?.getAttribute('data-send-failed'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="msg-u2"]')
        ?.getAttribute('data-send-failed-status'),
    ).toBeNull();

    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="retry-u1"]')
        ?.click(),
    );
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

// 【補足】他セッションへ送った記録（agentMessage 付きのユーザー行）は編集対象にせず、
// 直近の「通常の」ユーザー発言に編集ボタンを付けること。onEditUserMessage には
// ターン番号（0 始まりで 2 番目 = 1）と本文が渡る。
it('keeps Edit on the latest ordinary prompt when send records follow it', () => {
  const sendRecord = (id: string): UserMessage => ({
    ...userMsg(id),
    agentMessage: {
      kind: 'agent_mention',
      sentTo: { sessionId: 'target', workspaceCwd: '/work/b' },
    },
  });
  const onEditUserMessage = vi.fn();
  const container = mount(
    [userMsg('u1'), sendRecord('s1'), userMsg('u2'), sendRecord('s2')],
    undefined,
    { onEditUserMessage },
  );

  expect(container.querySelector('[data-testid="edit-s2"]')).toBeNull();
  const edit = container.querySelector('[data-testid="edit-u2"]');
  expect(edit).not.toBeNull();
  click(edit!);
  expect(onEditUserMessage).toHaveBeenCalledWith(1, 'q');
});

// 【補足】compact モード（ツール呼び出しや思考（thinking）を 1 行の要約にまとめて
// 画面を詰める表示モード）でのまとめ方を検証する。
// 多くのテストで collapseCompletedTurns: false を指定し、ターン折りたたみの影響を外している。
// data-testid="msg-summary-<先頭 id>" は複数行をまとめた要約行を表す。
describe('MessageList — compact mode', () => {
  // 【補足】Generated UI（MCP Apps で表示するカード）が改訂版に置き換えられた場合、
  // 古いカードの「改訂版へ移動」ボタンで、折りたたまれた改訂版の開閉ボタンが開かれ、
  // フォーカス移動とハイライトが行われることを確認する。
  // disclosureStatesAtScroll で「スクロールした時点で既に開いていたか」を記録し、
  // 開く前と開いた後の 2 回スクロールしている（['false', 'true']）ことまで検証する。
  it('opens the folded revision target when navigating from a replaced card', async () => {
    messageItemTestState.renderActualToolGroup = true;
    const originalCardId = `gc_${'a'.repeat(22)}`;
    const card = (
      callId: string,
      cardId: string,
      revises?: string,
    ): ToolGroupMessage => ({
      id: callId,
      role: 'tool_group',
      tools: [
        {
          callId,
          toolName: 'mcp__generated-ui__generated_ui_show',
          status: 'completed',
          rawOutput: {
            type: 'mcp_app',
            requiredFeature: 'generated-ui',
            serverName: 'generated-ui',
            resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
            html: '<main>Plans</main>',
            toolResult: {
              structuredContent: { title: 'Plans', summary: 'Three plans.' },
              _meta: { 'qwen/generated-ui': { cardId, revises } },
            },
            toolArguments: {},
            fallbackText: 'Plans',
          },
        },
      ],
    });
    const container = mount(
      [
        userMsg('first'),
        card('original', originalCardId),
        userMsg('follow-up'),
        card('revision', `gc_${'b'.repeat(22)}`, originalCardId),
      ],
      undefined,
      {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      },
    );
    const replaced = container.querySelector(
      '[data-generated-ui-replaced-by="revision"]',
    );
    expect(replaced?.querySelector('iframe')).toBeNull();
    const target = container.querySelector(
      '[data-transcript-tool-call-id="revision"]',
    )!;
    const disclosure = target
      .closest('[data-index]')!
      .querySelector('button[aria-expanded]')!;
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');

    const disclosureStatesAtScroll: Array<string | null> = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {
      disclosureStatesAtScroll.push(disclosure.getAttribute('aria-expanded'));
    });
    const jump = replaced!.querySelector('button')!;
    act(() => jump.focus());
    click(jump);
    await nextFrame();
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(disclosure);
    expect(target.closest(`.${flashStyles.flash}`)).not.toBeNull();
    expect(disclosureStatesAtScroll).toEqual(['false', 'true']);
  });

  // 【補足】MCP Apps（ツール結果として HTML UI を返す MCP 拡張）の行は要約に
  // まとめず単独行のまま残し、前後の通常ツールは別々の要約に分かれること
  // （['read,edit', 'app', 'shell,glob']）、さらに app へのジャンプでその行だけが
  // ハイライトされることを確認する。
  it('keeps MCP Apps standalone', async () => {
    const scrollIntoView = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(() => {});
    try {
      const mixed: ToolGroupMessage = {
        id: 'mixed',
        role: 'tool_group',
        tools: [
          { callId: 'read', toolName: 'Read', status: 'completed' },
          { callId: 'edit', toolName: 'Edit', status: 'completed' },
          {
            callId: 'app',
            toolName: 'mcp__demo__dashboard',
            status: 'completed',
            rawOutput: {
              type: 'mcp_app',
              serverName: 'demo',
              resourceUri: 'ui://demo/dashboard',
              html: '<main>Dashboard</main>',
              toolResult: { content: [] },
              toolArguments: {},
              fallbackText: 'Dashboard ready',
            },
          },
          { callId: 'shell', toolName: 'Shell', status: 'completed' },
          { callId: 'glob', toolName: 'Glob', status: 'completed' },
        ],
      };
      const ref = createRef<MessageListHandle>();
      const container = mount([mixed], ref, {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      });

      expect(
        Array.from(container.querySelectorAll('[data-tool-ids]')).map((row) =>
          row.getAttribute('data-tool-ids'),
        ),
      ).toEqual(['read,edit', 'app', 'shell,glob']);

      let found = false;
      act(() => {
        found = ref.current!.scrollToMessage('mixed', 'app');
      });
      await nextFrame();
      expect(found).toBe(true);
      const appRow = container.querySelector('[data-tool-ids="app"]');
      expect(
        container
          .querySelector('[data-tool-ids="read,edit"]')
          ?.getAttribute('data-locate-flashing'),
      ).toBeNull();
      expect(appRow?.getAttribute('data-locate-flashing')).toBe('true');
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(
        appRow?.closest('[data-index]'),
      );
    } finally {
      scrollIntoView.mockRestore();
    }
  });

  // 【補足】ストリーミング中の思考行が単独なら要約に入れず、内容が増えても同じ DOM 要素が
  // 更新される（作り直されない）こと。作り直されるとスクロール位置や開閉状態が失われる。
  it('updates a lone streaming thinking tail in place without nesting', () => {
    const user = userMsg('u1');
    const thinking = {
      ...thinkingMsg('t1'),
      content: 'first',
      isStreaming: true,
    };
    const container = mount([user, thinking], undefined, {
      compactMode: true,
      isResponding: true,
    });
    const row = container.querySelector('[data-testid="msg-t1"]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-message-content')).toBe('first');
    // A lone thought stays a standalone row — no summary nesting.
    // 単独の思考は独立した行のまま — 要約の中には入れない。
    expect(
      container.querySelector('[data-testid="msg-summary-t1"]'),
    ).toBeNull();

    rerenderMessages(
      container,
      [user, { ...thinking, content: 'first second' }],
      { isResponding: true },
    );

    expect(container.querySelector('[data-testid="msg-t1"]')).toBe(row);
    expect(row?.getAttribute('data-message-content')).toBe('first second');
  });

  // 【補足】隣にツールがない思考は compact モードでも表示されたままになること。
  it('keeps thinking without adjacent tools visible in compact mode', () => {
    const container = mount(
      [userMsg('u1'), thinkingMsg('t1'), asstMsg('a1')],
      undefined,
      {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      },
    );

    expect(container.querySelector('[data-testid="msg-u1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-t1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-a1"]')).not.toBeNull();

    rerenderMessages(container, [
      userMsg('u1'),
      thinkingMsg('t1'),
      thinkingMsg('t2'),
      asstMsg('a1'),
    ]);
    // With turn collapsing back on, the completed thinking folds behind the
    // turn summary instead of hiding the surrounding transcript.
    // 日本語
    // ターン折りたたみを有効に戻すと、完了済みの思考はターン要約の後ろに畳まれる。
    // その際、周囲の会話（ユーザー発言や応答）まで隠してしまうことはない。
    // 【補足】rerenderMessages はカスタマイズを渡さない（既定 = 折りたたみ有効）ため、
    // ここで折りたたみが有効に戻る。
    expect(container.querySelector('[data-testid="msg-t2"]')).toBeNull();
    expect(container.querySelector('[data-testid="msg-u1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-a1"]')).not.toBeNull();
  });

  // 【補足】思考行が連続するだけ（ツールなし）では要約行を作らないこと。
  it('does not create a tool summary for consecutive thinking only', () => {
    const container = mount(
      [userMsg('u1'), thinkingMsg('t1'), thinkingMsg('t2'), asstMsg('a1')],
      undefined,
      {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      },
    );

    expect(container.querySelector('[data-testid="msg-t1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-t2"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="msg-summary-t1"]'),
    ).toBeNull();
  });

  // 【補足】完了済み思考を挟んだツールグループ同士は 1 つの要約にまとめられ、
  // 要約のタイムスタンプは先頭グループ（1000）のものを使うことを確認する。
  it('merges tool groups separated by completed thinking', () => {
    const container = mount(
      [
        userMsg('u1'),
        { ...toolMsg('g1'), timestamp: 1_000 },
        thinkingMsg('t1'),
        { ...toolMsg('g2'), timestamp: 2_000 },
        asstMsg('a1'),
        userMsg('u2'),
        toolMsg('g3'),
      ],
      undefined,
      {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      },
    );

    expect(
      container.querySelector('[data-testid="msg-summary-g1"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-g2"]')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="msg-summary-g1"]')
        ?.getAttribute('data-timestamp'),
    ).toBe('1000');
    expect(
      container
        .querySelector('[data-testid="msg-summary-g1"]')
        ?.getAttribute('data-tool-ids'),
    ).toBe('call-g1,call-g2');
    expect(container.querySelector('[data-testid="msg-a1"]')).not.toBeNull();
    // The trailing lone tool has no thought or sibling to merge with, so it
    // stays a standalone row like a single tool in non-compact mode.
    // 日本語
    // 末尾の単独ツールにはまとめる相手（思考や隣のツール）がいないので、
    // 通常モードの単一ツールと同じく独立した行のままになる。
    expect(container.querySelector('[data-testid="msg-g3"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="msg-summary-g3"]'),
    ).toBeNull();
  });

  // 【補足】通常モードでは思考とツールグループが元の順序どおりに描画されること。
  it('keeps visible thinking and tool groups in transcript order', () => {
    const container = mount(
      [
        userMsg('u1'),
        toolMsg('g1'),
        thinkingMsg('t1'),
        toolMsg('g2'),
        asstMsg('a1'),
      ],
      undefined,
      { customization: { collapseCompletedTurns: false } },
    );

    expect(container.querySelector('[data-testid="msg-t1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-g1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-g2"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-a1"]')).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll('[data-testid^="msg-"]')).map(
        (element) => element.getAttribute('data-testid'),
      ),
    ).toEqual(['msg-u1', 'msg-g1', 'msg-t1', 'msg-g2', 'msg-a1']);
  });

  // 【補足】並列エージェントだけが続く場合は、通常どおり「Parallel agents」表示になること。
  it('keeps a parallel-agent-only run on its direct path', () => {
    const container = mount(
      [userMsg('u1'), agentMsg('agent-1'), agentMsg('agent-2')],
      undefined,
      {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      },
    );

    expect(parallelAgentsSummary(container)).not.toBeNull();
  });

  // 【補足】単一エージェント呼び出しと隣の思考は 1 つの要約にまとめられること。
  it('folds a single agent and adjacent thinking into one summary', () => {
    const container = mount(
      [userMsg('u1'), thinkingMsg('t1'), agentMsg('agent-1'), asstMsg('a1')],
      undefined,
      {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      },
    );

    expect(
      container
        .querySelector('[data-testid="msg-summary-t1"]')
        ?.getAttribute('data-tool-ids'),
    ).toBe('call-agent-1');
    expect(container.querySelector('[data-testid="msg-t1"]')).toBeNull();
    expect(container.querySelector('[data-testid="msg-agent-1"]')).toBeNull();
  });

  // 【補足】承認待ち（pendingApproval）のエージェントは要約に吸収せず単独表示すること。
  // 承認ボタンが要約の中に隠れるとユーザーが操作できなくなるため。
  it('keeps a folded single-agent summary separate from an approving agent', () => {
    const container = mount(
      [thinkingMsg('t1'), agentMsg('agent-1'), agentMsg('agent-2')],
      undefined,
      {
        compactMode: true,
        pendingApproval: {
          id: 'req-1',
          toolCallId: 'call-agent-2',
          content: [],
          options: [],
        },
        customization: { collapseCompletedTurns: false },
      },
    );

    expect(
      container.querySelector('[data-testid="msg-summary-t1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="msg-agent-2"]'),
    ).not.toBeNull();
    expect(parallelAgentsSummary(container)).toBeNull();
  });

  // 【補足】compact モードでは並列エージェントと後続の思考が 1 つの要約になり、
  // 「Parallel agents」表示は使われないこと。
  it('folds parallel agents and trailing thinking into one compact summary', () => {
    const container = mount(
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        agentMsg('agent-2'),
        thinkingMsg('t1'),
        asstMsg('a1'),
      ],
      undefined,
      {
        compactMode: true,
        customization: { collapseCompletedTurns: false },
      },
    );

    expect(parallelAgentsSummary(container)).toBeNull();
    expect(
      container
        .querySelector('[data-testid="msg-summary-agent-1"]')
        ?.getAttribute('data-tool-ids'),
    ).toBe('call-agent-1,call-agent-2');
    expect(container.querySelector('[data-testid="msg-t1"]')).toBeNull();
    expect(container.querySelector('[data-testid="msg-a1"]')).not.toBeNull();
  });

  // 【補足】compact モードでなければ並列エージェントは「Parallel agents」表示のまま、
  // 思考も独立行として残ること。
  it('does not fold parallel agents with thinking outside compact mode', () => {
    const container = mount(
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        agentMsg('agent-2'),
        thinkingMsg('t1'),
        asstMsg('a1'),
      ],
      undefined,
      { customization: { collapseCompletedTurns: false } },
    );

    expect(parallelAgentsSummary(container)).not.toBeNull();
    expect(container.querySelector('[data-testid="msg-t1"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="msg-summary-agent-1"]'),
    ).toBeNull();
  });

  // 【補足】it.each は引数を変えて同じテストを繰り返す仕組み（JUnit の @ParameterizedTest 相当）。
  // TodoWrite のような特殊ツールも、隠れた思考を挟んで前のツール要約へ合流すること。
  it.each(['TodoWrite'])(
    'folds %s groups into the summary across hidden thinking',
    (toolName) => {
      const container = mount(
        [
          toolMsg('g1'),
          thinkingMsg('t1'),
          standaloneToolMsg('special', toolName),
        ],
        undefined,
        {
          compactMode: true,
          customization: { collapseCompletedTurns: false },
        },
      );

      expect(
        container
          .querySelector('[data-testid="msg-summary-g1"]')
          ?.getAttribute('data-tool-ids'),
      ).toBe('call-g1,call-special');
      expect(container.querySelector('[data-testid="msg-special"]')).toBeNull();
    },
  );

  // 【補足】先頭が TodoWrite やエージェントでも、後続の思考・ツールと 1 つの要約に
  // まとめられ、要約の id は先頭行（special）になること。
  it.each([
    ['TodoWrite', standaloneToolMsg('special', 'TodoWrite')],
    ['agent', agentMsg('special')],
  ])(
    'merges a leading %s group with later thinking and tools',
    (_name, special) => {
      const container = mount(
        [special, thinkingMsg('t1'), toolMsg('g2')],
        undefined,
        {
          compactMode: true,
          customization: { collapseCompletedTurns: false },
        },
      );

      expect(
        container
          .querySelector('[data-testid="msg-summary-special"]')
          ?.getAttribute('data-tool-ids'),
      ).toBe('call-special,call-g2');
      expect(container.querySelector('[data-testid="msg-special"]')).toBeNull();
      expect(container.querySelector('[data-testid="msg-g2"]')).toBeNull();
    },
  );
});

// 【補足】ターン折りたたみ（turn collapse）の検証。完了したターン（ユーザー発言〜最終応答）
// は途中のツール呼び出しや思考を隠し、プロンプトと最終回答＋開閉トグルだけを表示する。
// 加えて、古い履歴のページング（hasOlderHistory/onLoadOlderHistory）との相互作用を
// 多数検証している。用語:
//   - split turn: デーモン（バックエンド）の履歴ページ境界で分断されたターン。
//     最初は末尾（tail）だけ読み込まれ、次のページで先頭（head = ユーザー発言）が届く。
//   - keep-open: ページングで head が届いたとき、既に読んでいる tail を折りたたまずに
//     開いたままにする仕組み（読書中の内容が突然消えるのを防ぐ）。
//   - anchor: 古い履歴を先頭に追加した後もスクロール位置を保つため、読み込み開始時に
//     画面最上部に見えていた行を記録しておく仕組み。
//   - snapshot: 読み込み開始時点の先頭メッセージ等の記録。ページ確定時に比較して
//     「split turn が完成したか」を検出する。
describe('MessageList — turn collapse (DOM)', () => {
  // 【補足】同じセッションで一時的に Mod 用の asker（ModRowAsker）が外れても、
  // 展開済みターンとスクロールコンテナ（DOM 要素）がそのまま保たれること。
  it('preserves an expanded turn and scroll container when the same session temporarily loses its Mod asker', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({
      root,
      container,
      transcriptRenderMode: 'interactive',
      compactMode: false,
    });
    const messages = [userMsg('u1'), toolMsg('g1'), asstMsg('a1')];
    const render = (asker: ModRowAsker | undefined) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ModRowAskerContext.Provider value={asker}>
              <ModRowsProvider messages={messages}>
                <MessageList
                  key="session:live"
                  messages={messages}
                  pendingApproval={null}
                />
              </ModRowsProvider>
            </ModRowAskerContext.Provider>
          </I18nProvider>,
        );
      });
    const ask = async () => ({ status: 'unhooked' as const });
    render(new ModRowAsker(ask));
    expect(isCollapsed(container, 'g1')).toBe(true);
    click(toggleRow(container, 'u1'));
    const selector = '[data-web-shell-message-list]';
    const scroll = container.querySelector<HTMLElement>(selector)!;
    scroll.scrollTop = 240;

    for (const asker of [undefined, new ModRowAsker(ask)]) {
      render(asker);
      expect(container.querySelector(selector)).toBe(scroll);
      expect(scroll.scrollTop).toBe(240);
      expect(isCollapsed(container, 'g1')).toBe(false);
    }
  });

  // 【補足】compact モードの有無 2 パターンで、完了済みの質問（AskUserQuestion）が
  // 折りたたまれた混在ツールグループの中に隠れず、外に表示され続けることを確認する。
  it.each([false, true])(
    'keeps completed questions outside a collapsed mixed tool group (compact=%s)',
    (compactMode) => {
      const question = standaloneToolMsg('ask', 'AskUserQuestion').tools[0];
      const c = mount(
        [
          userMsg('u1'),
          thinkingMsg('thought'),
          {
            ...toolMsg('mixed'),
            tools: [
              toolMsg('before').tools[0],
              question,
              toolMsg('after').tools[0],
            ],
          },
          asstMsg('a1'),
        ],
        undefined,
        { compactMode },
      );
      expect(c.textContent).toContain('2 tool calls');
      expect(c.textContent).not.toContain('3 tool calls');
      const assertAnswerVisible = () => {
        expect(c.querySelectorAll('[data-tool-ids="call-ask"]')).toHaveLength(
          1,
        );
        expect(has(c, 'u1')).toBe(true);
        expect(has(c, 'a1')).toBe(true);
      };
      expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');
      assertAnswerVisible();
      expect(c.querySelector('[data-tool-ids*="call-before"]')).toBeNull();
      expect(c.querySelector('[data-tool-ids*="call-after"]')).toBeNull();
      click(toggleRow(c, 'u1'));
      assertAnswerVisible();
      expect(c.querySelector('[data-tool-ids*="call-before"]')).not.toBeNull();
      expect(c.querySelector('[data-tool-ids*="call-after"]')).not.toBeNull();
      click(toggleRow(c, 'u1'));
      assertAnswerVisible();
    },
  );

  // 【補足】同じ元メッセージから生まれるプロンプト行と折りたたみ行に、別々の行キーが
  // 振られること。キーが重複すると React や仮想スクロールが行を取り違える。
  it('gives prompt and collapse siblings distinct row identities for a shared source', () => {
    const c = mount(
      [
        { ...userMsg('u1'), sourceBlockIds: ['b1'] },
        toolMsg('g1'),
        asstMsg('a1'),
        { ...userMsg('u2'), sourceBlockIds: ['b2'] },
        toolMsg('g2'),
        asstMsg('a2'),
        { ...userMsg('u3'), sourceBlockIds: ['b3'] },
        toolMsg('g3'),
        asstMsg('a3'),
      ],
      undefined,
      { frozenViewport: true },
    );
    expect(
      [...c.querySelectorAll<HTMLElement>('[data-source-block-ids="b2"]')].map(
        (row) => row.dataset.messageRowKey,
      ),
    ).toEqual(['msg:u2', 'tc:tc-u2']);
  });

  // 【補足】ビューポート固定（frozenViewport）中の仮想行へジャンプしても、
  // 中央寄せの対象（recentering target）が後に残らないこと。
  it('locates frozen virtual rows without leaving a recentering target behind', () => {
    const ref = createRef<MessageListHandle>();
    const c = mount(
      Array.from({ length: 220 }, (_, index) => userMsg(`u${index}`)),
      ref,
      { frozenViewport: true },
    );
    virtualizerTestState.scrollToIndex.mockClear();
    const list = c.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
    act(() => {
      expect(ref.current?.scrollToMessage('u210')).toBe(true);
    });
    expect(list.scrollTop).toBe(320);
    expect(virtualizerTestState.scrollToIndex).not.toHaveBeenCalled();
  });

  // 【補足】履歴の端で途切れたターン断片は展開のまま、内部の完全なターンだけ折りたたむこと。
  it('keeps historical edge fragments expanded while collapsing complete interior turns', () => {
    const c = mount(
      [
        userMsg('u1'),
        toolMsg('g1'),
        asstMsg('a1'),
        userMsg('u2'),
        toolMsg('g2'),
        asstMsg('a2'),
        userMsg('u3'),
        toolMsg('g3'),
        asstMsg('a3'),
      ],
      undefined,
      { frozenViewport: true },
    );
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
    expect(toggleRow(c, 'u2').getAttribute('aria-expanded')).toBe('false');
    expect(toggleRow(c, 'u3').getAttribute('aria-expanded')).toBe('true');
    expect(isCollapsed(c, 'g1')).toBe(false);
    expect(isCollapsed(c, 'g2')).toBe(true);
    expect(isCollapsed(c, 'g3')).toBe(false);
  });

  // 【補足】frozenViewport（例: 共有・プレビュー用の固定表示）では、トランスクリプトの
  // 再読み込みも最下部追従も行わないこと。
  it('never reloads or follows the bottom in a frozen viewport', async () => {
    vi.useFakeTimers();
    const onReloadTranscript = vi.fn().mockResolvedValue(undefined);
    const ref = createRef<MessageListHandle>();
    const container = mount([userMsg('u1'), asstMsg('a1')], ref, {
      frozenViewport: true,
      transcriptBlockCount: WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 1,
      onReloadTranscript,
    });
    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    Object.defineProperties(list, {
      scrollHeight: { value: 1200 },
      clientHeight: { value: 400 },
    });
    list.scrollTop = 150;
    act(() => ref.current?.scrollToBottom());
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(onReloadTranscript).not.toHaveBeenCalled();
    expect(list.scrollTop).toBe(150);
  });

  // 【補足】途中までしか読み込まれていない断片については合計値（所要時間・トークン等）を表示しないこと。
  it('omits incomplete history fragment totals', () => {
    const c = mount(
      [
        { ...userMsg('u1'), timestamp: 1_000 },
        { ...toolMsg('g1'), timestamp: 2_000 },
        {
          ...asstMsg('a1'),
          timestamp: 13_400,
          usage: { inputTokens: 3100, outputTokens: 5100, cachedTokens: 2800 },
        },
      ],
      undefined,
      { frozenViewport: true },
    );
    expect(c.textContent).not.toContain('13s');
    expect(c.textContent).not.toContain('↑3.1k');
    expect(c.textContent).not.toContain('1 tool call');
    expect(has(c, 'g1')).toBe(true);
    expect(has(c, 'a1')).toBe(true);
  });

  // 【補足】応答中（isResponding）のトランスクリプトは、明示的な一時停止でない限り再読み込みしないこと。
  it('does not reload a responding transcript when pause is implicit', async () => {
    vi.useFakeTimers();
    const onReloadTranscript = vi.fn().mockResolvedValue(undefined);
    mount([userMsg('u1'), asstMsg('a1')], undefined, {
      transcriptBlockCount: WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 1,
      onReloadTranscript,
      isResponding: true,
    });

    await act(async () => vi.advanceTimersByTimeAsync(15_000));

    expect(onReloadTranscript).not.toHaveBeenCalled();
  });

  // 【補足】ブロック数が上限（WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS）を超えた大きな
  // トランスクリプトは、末尾にいて 15 秒間更新が無ければ onReloadTranscript で
  // 再読み込みすること（メモリ上の肥大化を解消するため【推測】）。
  it('reloads an oversized transcript after 15 quiet seconds at the tail', async () => {
    vi.useFakeTimers();
    const onReloadTranscript = vi.fn().mockResolvedValue(undefined);
    let lastEventId = 10;
    let notifyActivity = () => undefined;
    const transcriptActivity = {
      getSnapshot: () => ({ lastEventId }),
      subscribe: (listener: () => void) => {
        notifyActivity = listener;
        return () => undefined;
      },
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({
      root,
      container,
      transcriptRenderMode: 'interactive',
      compactMode: false,
    });
    const render = (
      transcriptBlockCount: number,
      transcriptReloadPaused = false,
    ) => {
      root.render(
        <I18nProvider language="en">
          <MessageList
            messages={[userMsg('u1'), asstMsg('a1')]}
            pendingApproval={null}
            transcriptBlockCount={transcriptBlockCount}
            transcriptActivity={transcriptActivity}
            onReloadTranscript={onReloadTranscript}
            transcriptReloadPaused={transcriptReloadPaused}
          />
        </I18nProvider>,
      );
    };
    act(() => render(WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 1));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_500);
      lastEventId++;
      notifyActivity();
      await vi.advanceTimersByTimeAsync(7_500);
    });
    expect(onReloadTranscript).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTimeAsync(7_500));

    expect(onReloadTranscript).toHaveBeenCalledOnce();

    act(() => render(WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 2));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(onReloadTranscript).toHaveBeenCalledOnce();

    lastEventId++;
    notifyActivity();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(onReloadTranscript).toHaveBeenCalledTimes(2);

    lastEventId++;
    notifyActivity();
    const clearTimeout = vi
      .spyOn(window, 'clearTimeout')
      .mockImplementation(() => undefined);
    act(() => render(WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 2, true));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(onReloadTranscript).toHaveBeenCalledTimes(2);
    clearTimeout.mockRestore();

    let reloadSignal: AbortSignal | undefined;
    let resolveReload = () => undefined;
    onReloadTranscript.mockImplementationOnce((signal: AbortSignal) => {
      reloadSignal = signal;
      return new Promise<void>((resolve) => {
        resolveReload = resolve;
      });
    });
    act(() => render(WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 2));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(onReloadTranscript).toHaveBeenCalledTimes(3);
    expect(reloadSignal?.aborted).toBe(false);

    act(() => render(WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 2, true));
    expect(reloadSignal?.aborted).toBe(true);
    await act(async () => resolveReload());
  });

  // 【補足】再読み込み中に読者が末尾から離れたら、AbortSignal で読み込みを中断すること。
  it('aborts an in-flight transcript reload when the reader leaves the tail', async () => {
    vi.useFakeTimers();
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      value: 600,
      writable: true,
    });
    let resolveReload = () => undefined;
    let reloadSignal: AbortSignal | undefined;
    const onReloadTranscript = vi.fn((signal: AbortSignal) => {
      reloadSignal = signal;
      return new Promise<void>((resolve) => {
        resolveReload = resolve;
      });
    });
    const container = mount([userMsg('u1'), asstMsg('a1')], undefined, {
      transcriptBlockCount: WEB_SHELL_TRANSCRIPT_RELOAD_BLOCKS + 1,
      onReloadTranscript,
    });

    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(reloadSignal?.aborted).toBe(false);

    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    list.scrollTop = 400;
    act(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(reloadSignal?.aborted).toBe(true);

    await act(async () => resolveReload());
  });

  // 【補足】hideFirstUserMessage で最初のユーザー発言だけを隠し、
  // firstTurnMetrics で最初のターンの計測値（時間・トークン）を上書きできること。
  it('hides only the first user message and overrides first-turn metrics', () => {
    const c = mount(
      [
        { ...userMsg('u1'), content: 'first prompt' },
        toolMsg('g1'),
        asstMsg('a1'),
        { ...userMsg('u2'), content: 'second prompt' },
        toolMsg('g2'),
        asstMsg('a2'),
      ],
      undefined,
      {
        hideFirstUserMessage: true,
        firstTurnMetrics: {
          durationMs: 9_000,
          inputTokens: 1_200,
          outputTokens: 45,
          cachedTokens: 800,
        },
      },
    );

    expect(has(c, 'u1')).toBe(false);
    expect(has(c, 'u2')).toBe(true);
    expect(c.textContent).toContain('9s');
    expect(c.textContent).toContain('↑1.2k (800 cached, 67%) ↓45');
  });

  // 【補足】基本動作: 完了ターンは途中ステップを隠し、プロンプトと回答とトグルを残す。
  it('collapses a completed turn: hides the step, keeps prompt + answer, shows the toggle', () => {
    const c = mount([userMsg('u1'), toolMsg('g1'), asstMsg('a1')]);
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 'a1')).toBe(true);
    expect(isCollapsed(c, 'g1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】tail が先に表示されていたターンの head がページングで届いても、
  // ターンは展開されたまま（keep-open）になること。
  it('keeps a turn expanded when pagination completes its head after its tail was shown', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    // The daemon split turn B: only its tail (t1/a1) is loaded; turn C is
    // complete in the window, so the tail renders as pre-prompt passthrough.
    // 日本語
    // デーモンがターン B を分割した: その末尾（t1/a1）だけが読み込まれている。ターン C は
    // 表示範囲内で完結しているので、B の末尾はプロンプトより前の素通し（passthrough）行として描画される。
    const c = mount(
      [
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    expect(has(c, 't1')).toBe(true);

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // The next page brings turn B's head. The turn must stay expanded instead
    // of collapsing the steps the user is already reading.
    // 日本語
    // 次のページでターン B の先頭が届く。ユーザーが既に読んでいるステップを
    // 折りたたむのではなく、ターンは展開されたままでなければならない。
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
    // The unrelated complete turn still collapses as usual.
    // 無関係な完結済みターンは通常どおり折りたたまれる。
    expect(isCollapsed(c, 't2')).toBe(true);
  });

  // 【補足】ターン全体が 1 ページでまとめて届いた場合は、通常どおり折りたたまれること。
  it('still collapses a turn whose head arrives in one complete page', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const c = mount(
      [userMsg('u2'), thinkingMsg('t2'), asstMsg('a2')],
      undefined,
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    // A head that arrives together with its whole turn was never shown
    // before, so the default collapse behavior applies unchanged.
    // 日本語
    // ターン全体と一緒に届いた先頭は以前に表示されたことがないので、
    // 既定の折りたたみ動作がそのまま適用される。
    expect(has(c, 'u1')).toBe(true);
    expect(isCollapsed(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】keep-open で開いたターンをユーザーが明示的に閉じたら、以後の再描画でも閉じたままになること。
  it('lets an explicit toggle re-collapse a pagination-expanded turn for good', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const c = mount(
      [
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    const completed = [
      userMsg('u1'),
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    rerenderMessages(c, completed, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(has(c, 't1')).toBe(true);

    // The user collapses the turn: the toggle must stick across later
    // re-renders instead of the pagination keep-open re-asserting itself.
    // 日本語
    // ユーザーがターンを折りたたむ: このトグル操作は以後の再描画でも維持されなければ
    // ならず、ページング由来の keep-open が再び開いてしまってはいけない。
    click(toggle(c, 'u1'));
    expect(isCollapsed(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');

    rerenderMessages(c, completed, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(isCollapsed(c, 't1')).toBe(true);
  });

  // 【補足】アンカー行（スクロール位置保持の基準行）が折りたたみで消えた場合、
  // アンカーを捨てずにターンを再展開して位置と内容を保つこと。
  it('re-expands the anchored turn when its collapse hides the anchor row', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rowKey = this.getAttribute('data-message-row-key');
        if (rowKey === 'msg:u1') return rect(800, 50, 50);
        if (rowKey === 'msg:t1') return rect(800, 50, 100);
        if (rowKey === 'msg:a1') return rect(800, 50, 150);
        if (this.hasAttribute('data-web-shell-message-list')) {
          return rect(800, 600, 100);
        }
        return rect(800, 50, 0);
      });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () => new Promise<void>((resolve) => (resolveLoad = resolve)),
    );
    const messages = [userMsg('u1'), thinkingMsg('t1'), asstMsg('a1')];
    // The turn is live (expanded) while a history page is requested; the
    // anchor captures the topmost visible message row (t1).
    // 日本語
    // 履歴ページを要求している間、ターンは進行中（展開状態）。アンカーは
    // 画面最上部に見えているメッセージ行（t1）を記録する。
    const c = mount(messages, undefined, {
      isResponding: true,
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    expect(has(c, 't1')).toBe(true);

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    try {
      // The session ends while the page is still in flight: the turn
      // collapses and the anchored row disappears.
      // 日本語
      // ページの読み込みがまだ終わらないうちにセッション（応答）が終わる: ターンは
      // 折りたたまれ、アンカーにしていた行が消える。
      rerenderMessages(c, messages, { isResponding: false });
      expect(has(c, 't1')).toBe(true);

      // The anchor restore re-expands the turn instead of dropping the
      // anchor, so the reader keeps their position and the content.
      // 日本語
      // アンカー復元はアンカーを捨てる代わりにターンを再展開するので、
      // 読者は位置と内容を失わずに済む。
      await act(async () => {
        resolveLoad();
        await Promise.resolve();
      });
      await nextFrame();
      expect(has(c, 't1')).toBe(true);
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】ユーザー自身がアンカー行のターンを閉じた場合は、再展開せずアンカーを捨てること
  // （ユーザーの明示操作を優先する）。後半ではページング処理が詰まらないことも確認する。
  it('drops the anchor instead of re-expanding when the user collapsed the anchored turn', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rowKey = this.getAttribute('data-message-row-key');
        if (rowKey === 'msg:u1') return rect(800, 50, 50);
        if (rowKey === 'msg:t1') return rect(800, 50, 100);
        if (rowKey === 'msg:a1') return rect(800, 50, 150);
        if (this.hasAttribute('data-web-shell-message-list')) {
          return rect(800, 600, 100);
        }
        return rect(800, 50, 0);
      });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () => new Promise<void>((resolve) => (resolveLoad = resolve)),
    );
    const tail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const completed = [userMsg('u1'), ...tail];
    const c = mount(tail, undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    // Re-drives rather than only ticking frames: when a commit has parked the
    // list at the bottom, the dispatch meant to start this page never reached
    // `loadOlderHistory`, and no number of frames recovers it. Idempotent by
    // construction — `loadOlderHistory` rejects a duplicate at its own
    // in-flight guard (MessageList.tsx:4596), and this page's promise stays
    // pending until the test calls `resolveLoad()`, so re-driving cannot
    // inflate the exact counts asserted below. Exhaustion throws naming the
    // position that caused it, instead of falling through to an assertion that
    // reads like a product bug.
    // 日本語
    // フレームを進めるだけでなく、スクロールを再発火する: コミットがリストを最下部に
    // 固定してしまった場合、このページを開始するはずだったイベントは `loadOlderHistory`
    // に届いておらず、何フレーム待っても回復しない。構造上べき等（idempotent）である —
    // `loadOlderHistory` は自身の実行中ガード（MessageList.tsx:4596）で重複を拒否し、
    // このページの Promise はテストが `resolveLoad()` を呼ぶまで保留のままなので、
    // 再発火しても下で検証する正確な呼び出し回数が水増しされることはない。
    // 試行が尽きたら原因となった位置を示して例外を投げる。そうしないと、製品のバグに
    // 見えるアサーション失敗にまで落ちてしまうからだ。
    const waitForLoadCount = async (count: number) => {
      const deadline = Date.now() + FLUSH_DEADLINE_MS;
      while (onLoadOlderHistory.mock.calls.length < count) {
        await dispatchTopScroll(list);
        if (onLoadOlderHistory.mock.calls.length >= count) return;
        if (Date.now() >= deadline) {
          throw new Error(
            `waitForLoadCount(${count}) exhausted ${FLUSH_DEADLINE_MS}ms at ` +
              `${onLoadOlderHistory.mock.calls.length} call(s), ` +
              `scrollTop=${list.scrollTop}`,
          );
        }
        await nextFrame();
      }
    };

    try {
      // Page 1 completes the split turn's head: the keep-open expands it.
      // ページ 1 で分割ターンの先頭が完成する: keep-open によってターンが展開される。
      await dispatchTopScroll(list);
      rerenderMessages(c, completed, {
        hasOlderHistory: true,
        onLoadOlderHistory,
      });
      await act(async () => {
        resolveLoad();
        await Promise.resolve();
      });
      await nextFrame();
      await nextFrame();
      expect(has(c, 't1')).toBe(true);

      // Page 2 anchors on the now-visible t1 row while the fetch is in flight.
      // ページ 2 は取得中に、いま見えている t1 行をアンカーとして記録する。
      await dispatchTopScroll(list);
      await waitForLoadCount(2);
      expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);

      // The user collapses the turn before the page commits.
      // ページが確定する前に、ユーザーがターンを折りたたむ。
      click(toggle(c, 'u1'));
      expect(isCollapsed(c, 't1')).toBe(true);

      // The commit lands: the explicit collapse wins over the keep-open, so
      // the fallback must drop the anchor instead of re-expanding...
      // 日本語
      // 確定が反映される: 明示的な折りたたみが keep-open より優先されるため、
      // フォールバック処理は再展開せずアンカーを捨てなければならない…
      await act(async () => {
        resolveLoad();
        await Promise.resolve();
      });
      await nextFrame();
      await nextFrame();
      expect(isCollapsed(c, 't1')).toBe(true);

      // ...and pagination is not stuck: a third load still fires.
      // …そしてページングは止まっていない: 3 回目の読み込みもちゃんと発火する。
      await dispatchTopScroll(list);
      await waitForLoadCount(3);
      expect(onLoadOlderHistory).toHaveBeenCalledTimes(3);

      // The superseded load's snapshot must not wedge later detection: page 3
      // lands mid-turn...
      // 日本語
      // 置き換えられた（superseded）読み込みのスナップショットが、以後の検出を詰まらせては
      // いけない: ページ 3 はターンの途中に着地し…
      rerenderMessages(c, [thinkingMsg('tC1'), asstMsg('aC1'), ...completed], {
        hasOlderHistory: true,
        onLoadOlderHistory,
      });
      await act(async () => {
        resolveLoad();
        await Promise.resolve();
      });
      await nextFrame();
      await nextFrame();
      // ...page 4 then completes that turn's head while its tail is already
      // on screen, so it stays expanded. This dispatch already re-topped the
      // container before the other three did; `dispatchTopScroll` is that
      // workaround promoted to the only way this test scrolls.
      // 日本語
      // …続くページ 4 で、末尾が既に画面上にあるターンの先頭が完成するので、ターンは
      // 展開されたままになる。このスクロール発火は、他の 3 回より前から既にコンテナを
      // 最上部に戻していた。`dispatchTopScroll` はその回避策を、このテストで唯一の
      // スクロール手段へ格上げしたものだ。
      await dispatchTopScroll(list);
      await waitForLoadCount(4);
      expect(onLoadOlderHistory).toHaveBeenCalledTimes(4);
      rerenderMessages(
        c,
        [userMsg('uC'), thinkingMsg('tC1'), asstMsg('aC1'), ...completed],
        { hasOlderHistory: true, onLoadOlderHistory },
      );
      expect(has(c, 'tC1')).toBe(true);
      expect(toggleRow(c, 'uC').getAttribute('aria-expanded')).toBe('true');
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】置き換えられた読み込みが失敗しても、split turn の検出が以後も機能し続けること。
  it('keeps split-turn detection alive when a superseded load fails', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rowKey = this.getAttribute('data-message-row-key');
        if (rowKey === 'msg:u1') return rect(800, 50, 50);
        if (rowKey === 'msg:t1') return rect(800, 50, 100);
        if (rowKey === 'msg:a1') return rect(800, 50, 150);
        if (this.hasAttribute('data-web-shell-message-list')) {
          return rect(800, 600, 100);
        }
        return rect(800, 50, 0);
      });
    let rejectLoad!: (error: Error) => void;
    const onLoadOlderHistory = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectLoad = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const tail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const completed = [userMsg('u1'), ...tail];
    const c = mount(tail, undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    try {
      // Page 1 completes the split turn's head; the keep-open expands it.
      // ページ 1 で分割ターンの先頭が完成する。keep-open がターンを展開する。
      await act(async () => {
        list.dispatchEvent(new Event('scroll'));
        await Promise.resolve();
      });
      rerenderMessages(c, completed, {
        hasOlderHistory: true,
        onLoadOlderHistory,
      });
      expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');

      // Page 2 anchors on the visible t1 row; the user collapses the turn
      // before the fetch settles, superseding the load.
      // 日本語
      // ページ 2 は見えている t1 行をアンカーにする。取得が終わる前にユーザーがターンを
      // 折りたたみ、この読み込みは置き換えられる。
      list.scrollTop = 0;
      await act(async () => {
        list.dispatchEvent(new Event('scroll'));
        await Promise.resolve();
      });
      expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);
      click(toggle(c, 'u1'));
      expect(isCollapsed(c, 't1')).toBe(true);

      // The superseded load fails: its snapshot must still be dropped.
      // 置き換えられた読み込みが失敗する: それでもスナップショットは破棄されなければならない。
      await act(async () => {
        rejectLoad(new Error('load failed'));
        await Promise.resolve();
      });

      // Page 3 lands mid-turn...
      // ページ 3 はターンの途中に着地し…
      rerenderMessages(c, [thinkingMsg('tC1'), asstMsg('aC1'), ...completed], {
        hasOlderHistory: true,
        onLoadOlderHistory,
      });
      // ...and page 4 completes turn uC, whose tail page 3 showed: it stays
      // expanded instead of collapsing mid-read behind the orphan snapshot.
      // 日本語
      // …ページ 4 で、ページ 3 が末尾を表示していたターン uC が完成する: 取り残された
      // スナップショットのせいで読書中に折りたたまれることなく、展開されたままになる。
      list.scrollTop = 0;
      await act(async () => {
        list.dispatchEvent(new Event('scroll'));
        await Promise.resolve();
      });
      expect(onLoadOlderHistory).toHaveBeenCalledTimes(3);
      rerenderMessages(
        c,
        [userMsg('uC'), thinkingMsg('tC1'), asstMsg('aC1'), ...completed],
        { hasOlderHistory: true, onLoadOlderHistory },
      );
      expect(has(c, 'tC1')).toBe(true);
      expect(toggleRow(c, 'uC').getAttribute('aria-expanded')).toBe('true');
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】空のメッセージ一覧を挟まずに直接セッションを切り替えたとき、前セッションの
  // ページング状態（keep-open、ユーザーの開閉上書き、アンカー）がすべてリセットされること。
  it('resets pagination state on a direct session switch without empty messages', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rowKey = this.getAttribute('data-message-row-key');
        if (rowKey === 'msg:u1') return rect(800, 50, 50);
        if (rowKey === 'msg:t1') return rect(800, 50, 100);
        if (rowKey === 'msg:a1') return rect(800, 50, 150);
        if (this.hasAttribute('data-web-shell-message-list')) {
          return rect(800, 600, 100);
        }
        return rect(800, 50, 0);
      });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const tail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const c = mount(tail, undefined, {
      sessionKey: 'session-a',
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    try {
      // Page 1 completes the split turn's head: a keep-open entry for u1.
      // ページ 1 で分割ターンの先頭が完成する: u1 の keep-open エントリができる。
      await act(async () => {
        list.dispatchEvent(new Event('scroll'));
        await Promise.resolve();
      });
      rerenderMessages(c, [userMsg('u1'), ...tail], {
        sessionKey: 'session-a',
        hasOlderHistory: true,
        onLoadOlderHistory,
      });
      await act(async () => {
        resolveLoad();
        await Promise.resolve();
      });
      expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');

      // The user expands turn u2 explicitly: an override entry.
      // ユーザーがターン u2 を明示的に展開する: 上書き（override）エントリができる。
      click(toggle(c, 'u2'));
      expect(has(c, 't2')).toBe(true);

      // Load 2 flies with an anchor on the visible t1 row.
      // 読み込み 2 が、見えている t1 行をアンカーにして実行中になる。
      list.scrollTop = 0;
      await act(async () => {
        list.dispatchEvent(new Event('scroll'));
        await Promise.resolve();
      });
      expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);

      // Direct switch to session B, which reuses the same ids, with no empty
      // render in between and load 2 still pending: B's complete turns
      // collapse by default — neither A's keep-open entry, nor A's override,
      // nor A's orphaned anchor may force them open.
      // 日本語
      // 同じ id を再利用するセッション B へ、間に空の描画を挟まず直接切り替える。読み込み 2
      // はまだ保留中。B の完結済みターンは既定どおり折りたたまれる — A の keep-open
      // エントリも、A の上書きも、A の取り残されたアンカーも、それらを強制的に開いてはいけない。
      rerenderMessages(
        c,
        [
          userMsg('u1'),
          thinkingMsg('t1'),
          asstMsg('a1'),
          userMsg('u2'),
          thinkingMsg('t2'),
          asstMsg('a2'),
        ],
        { sessionKey: 'session-b', hasOlderHistory: true, onLoadOlderHistory },
      );
      expect(isCollapsed(c, 't1')).toBe(true);
      expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');
      expect(isCollapsed(c, 't2')).toBe(true);
      expect(toggleRow(c, 'u2').getAttribute('aria-expanded')).toBe('false');
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】前セッションの読み込みが終わらないまま切り替えても、次のセッションで
  // ページングと split turn 検出が独立して動くこと。
  it('lets the next session paginate after switching away from an in-flight load', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const resolvers: Array<() => void> = [];
    const onLoadOlderHistory = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const sessionATail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const c = mount(sessionATail, undefined, {
      sessionKey: 'session-a',
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    // Session A's load never settles: its snapshot is pending at switch time.
    // セッション A の読み込みは決して完了しない: 切り替え時点でスナップショットは保留中のまま。
    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // Direct switch to session B with distinct ids and no empty intermediate.
    // 異なる id を持つセッション B へ、空の中間状態を挟まず直接切り替える。
    rerenderMessages(c, [userMsg('u5'), thinkingMsg('t5'), asstMsg('a5')], {
      sessionKey: 'session-b',
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(isCollapsed(c, 't5')).toBe(true);

    // B paginates: page 1 lands mid-turn u4...
    // B がページングする: ページ 1 はターン u4 の途中に着地し…
    list.scrollTop = 0;
    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvers[1]?.();
      await Promise.resolve();
    });
    rerenderMessages(
      c,
      [
        thinkingMsg('t4'),
        asstMsg('a4'),
        userMsg('u5'),
        thinkingMsg('t5'),
        asstMsg('a5'),
      ],
      { sessionKey: 'session-b', hasOlderHistory: true, onLoadOlderHistory },
    );

    // ...page 2 completes u4's head while its tail is on screen: the turn
    // must stay expanded, detected through B's own snapshot.
    // 日本語
    // …ページ 2 で、末尾が画面上にある u4 の先頭が完成する: ターンは展開されたまま
    // でなければならず、その検出は B 自身のスナップショットによって行われる。
    list.scrollTop = 0;
    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(3);
    await act(async () => {
      resolvers[2]?.();
      await Promise.resolve();
    });
    rerenderMessages(
      c,
      [
        userMsg('u4'),
        thinkingMsg('t4'),
        asstMsg('a4'),
        userMsg('u5'),
        thinkingMsg('t5'),
        asstMsg('a5'),
      ],
      { sessionKey: 'session-b', hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(has(c, 't4')).toBe(true);
    expect(toggleRow(c, 'u4').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】切り替え後に前セッションの読み込みが失敗しても、その失敗による再試行ブロックが
  // 新セッションの自動読み込みを妨げないこと。
  it('does not block the next session when the previous load fails after a switch', async () => {
    let scrollHeight = 1200;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const rejects: Array<(error: Error) => void> = [];
    const onLoadOlderHistory = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejects.push(reject);
        }),
    );
    const c = mount(
      [
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { sessionKey: 'session-a', hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // Switch while A's load is still in flight.
    // A の読み込みがまだ実行中のうちに切り替える。
    rerenderMessages(c, [userMsg('u5'), thinkingMsg('t5'), asstMsg('a5')], {
      sessionKey: 'session-b',
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    // A's load fails only after the switch: its stale failure must not
    // retry-block the new session's pagination.
    // 日本語
    // A の読み込みは切り替えの後で失敗する: この古い失敗が、新しいセッションの
    // ページングを再試行ブロックしてはいけない。
    await act(async () => {
      rejects[0]?.(new Error('session A load failed'));
      await Promise.resolve();
    });

    // B's transcript is short: pagination is underfill-driven. A live update
    // re-renders, and the auto-load must fire.
    // 日本語
    // B のトランスクリプトは短い: ページングは「画面が埋まらない（underfill）」ことで駆動される。
    // ライブ更新で再描画されたら、自動読み込みが発火しなければならない。
    scrollHeight = 600;
    rerenderMessages(
      c,
      [userMsg('u5'), thinkingMsg('t5'), asstMsg('a5'), asstMsg('a5b')],
      { sessionKey: 'session-b', hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);
  });

  // 【補足】前セッションで失敗した読み込みの再試行ブロックは、切り替え時に解除されること。
  it('clears the retry block of a failed previous-session load on switch', async () => {
    let scrollHeight = 1200;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi
      .fn()
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValue(undefined);
    const c = mount(
      [
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { sessionKey: 'session-a', hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // Switch to session B, whose transcript is short (underfill-driven
    // pagination): A's failed load must not block B's auto-load.
    // 日本語
    // トランスクリプトが短い（underfill 駆動のページング）セッション B へ切り替える:
    // A の失敗した読み込みが B の自動読み込みを妨げてはいけない。
    scrollHeight = 600;
    rerenderMessages(c, [userMsg('u5'), thinkingMsg('t5'), asstMsg('a5')], {
      sessionKey: 'session-b',
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);
  });

  // 【補足】取得中にライブのメッセージが末尾に追加されても、split turn 検出用の
  // スナップショットが消費されないこと（先頭は変わっていないため）。
  it('does not let a live message landing mid-fetch consume the split-turn detection', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () => new Promise<void>((resolve) => (resolveLoad = resolve)),
    );
    const tail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const c = mount(tail, undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // A live message appends while the page is in flight; it must not
    // consume the detection snapshot (the head has not changed yet).
    // 日本語
    // ページ取得中にライブのメッセージが末尾へ追加される。これが検出用スナップショットを
    // 消費してはいけない（先頭はまだ変わっていない）。
    rerenderMessages(c, [...tail, asstMsg('live')], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });

    await act(async () => {
      resolveLoad();
      await Promise.resolve();
    });

    // The page then commits the split turn's head; detection still fires and
    // keeps the turn expanded.
    // 日本語
    // その後ページが分割ターンの先頭を確定させる。検出は引き続き発火し、
    // ターンを展開したまま保つ。
    rerenderMessages(c, [userMsg('u1'), ...tail, asstMsg('live')], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】ページング以外の理由で先頭が変わっても（再読み込み等）、スナップショットを保持すること。
  it('keeps the snapshot across a non-pagination head change mid-fetch', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () => new Promise<void>((resolve) => (resolveLoad = resolve)),
    );
    const tail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const c = mount(tail, undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // A non-pagination head change (transcript reload / session switch with
    // fresh ids) lands while the fetch is in flight; it must NOT consume the
    // snapshot, or the page commit below would silently skip detection.
    // 日本語
    // ページング以外による先頭の変化（トランスクリプト再読み込みや、新しい id での
    // セッション切り替え）が取得中に起きる。これはスナップショットを消費しては「いけない」。
    // 消費すると、下のページ確定で検出が黙ってスキップされてしまう。
    rerenderMessages(c, [userMsg('x1'), thinkingMsg('x2'), asstMsg('x3')], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    await act(async () => {
      resolveLoad();
      await Promise.resolve();
    });

    // The real page then commits the split turn's head; detection still
    // fires because the snapshot survived.
    // 日本語
    // その後、本物のページが分割ターンの先頭を確定させる。スナップショットが
    // 残っているので、検出は引き続き発火する。
    rerenderMessages(c, [userMsg('u1'), ...tail], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】/recap による要約メッセージが先頭（index 0）に固定されていても、split turn 検出が働くこと。
  it('keeps split-turn detection alive when a recap message is pinned at the head', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const recap = recapMsg('local-recap-1');
    // A /recap issued after Ctrl+L pins a local recap message at index 0;
    // pagination prepends cannot move it. The daemon split turn u1: only its
    // tail (t1/a1) is loaded, plus a complete turn u2 after it.
    // 日本語
    // Ctrl+L（画面クリア）の後に実行した /recap は、ローカルの要約メッセージを index 0 に
    // 固定する。ページングによる先頭への追加でもこれは動かない。デーモンがターン u1 を
    // 分割しており、その末尾（t1/a1）と、後ろに続く完結済みターン u2 だけが読み込まれている。
    const c = mount(
      [
        recap,
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    expect(has(c, 't1')).toBe(true);

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // The page completes the split turn's head, landing right after the
    // pinned recap; the recap stays at index 0.
    // 日本語
    // ページが分割ターンの先頭を完成させ、それは固定された要約の直後に入る。
    // 要約は index 0 に留まる。
    rerenderMessages(
      c,
      [
        recap,
        userMsg('u1'),
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】/clear でスナップショットと keep-open 集合を両方破棄し、同じ id を使う
  // 次のセッションのターンを誤って展開しないこと。
  it('clears the pagination snapshot and keep-open set on /clear so the next session is not mislabeled', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    // Session A tail; the block ids below are reused verbatim by session B,
    // mirroring the daemon's per-session ordinal id scheme.
    // 日本語
    // セッション A の末尾。下のブロック id はセッション B でもそのまま再利用される。
    // デーモンがセッションごとの連番 id を振る方式を模している。
    const sessionATail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const c = mount(sessionATail, undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });

    // The page completes the split turn's head first, so the keep-open set
    // holds an entry by the time the screen clears.
    // 日本語
    // 先にページが分割ターンの先頭を完成させるので、画面がクリアされる時点で
    // keep-open 集合にはエントリが入っている。
    rerenderMessages(c, [userMsg('u1'), ...sessionATail], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');

    // /clear must drop the snapshot and the keep-open entry alike, or the
    // entry leaks into the next session.
    // 日本語
    // /clear はスナップショットと keep-open エントリの両方を破棄しなければならない。
    // さもないとエントリが次のセッションに漏れる。
    rerenderMessages(c, [], { hasOlderHistory: true, onLoadOlderHistory });

    // Session B arrives with a complete, never-split turn that reuses the
    // same ids; it must collapse by default, not stay expanded off a stale
    // pre-clear snapshot.
    // 日本語
    // セッション B は、同じ id を再利用した、一度も分割されていない完結ターンを持って届く。
    // クリア前の古いスナップショットのせいで展開されたままにならず、既定どおり折りたたまれる必要がある。
    rerenderMessages(c, [userMsg('u1'), thinkingMsg('t1'), asstMsg('a1')], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(has(c, 'u1')).toBe(true);
    expect(isCollapsed(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】末尾がストリーミング中でも、ページングで完成したターンの keep-open が
  // 高速経路のキャッシュに上書きされず展開のままになること。
  it('keeps the pagination-completed turn expanded while the tail streams', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const streamingTail = (content: string): AssistantMessage => ({
      ...asstMsg('a2'),
      content,
      isStreaming: true,
    });
    const tail: Message[] = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      streamingTail('partial'),
    ];
    const c = mount(tail, undefined, {
      isResponding: true,
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // The page commits while the tail is still streaming. The head object is
    // reused verbatim by the later snapshots, mirroring how the daemon reuses
    // message identities and only replaces the streaming tail.
    // 日本語
    // 末尾がまだストリーミング中にページが確定する。先頭のオブジェクトは後続の
    // スナップショットでもそのまま再利用される。デーモンがメッセージの同一性を保ち、
    // ストリーミング中の末尾だけを置き換える挙動を模している。
    const head = userMsg('u1');
    rerenderMessages(c, [head, ...tail], {
      isResponding: true,
      hasOlderHistory: true,
      onLoadOlderHistory,
    });

    // Streaming keeps updating the tail over the same messages; the keep-open
    // added by the detection must not be masked by the streaming-tail
    // fast-path cache serving the page-commit render's collapsed value.
    // 日本語
    // ストリーミングは同じメッセージ群の末尾を更新し続ける。検出によって追加された keep-open が、
    // ストリーミング末尾用の高速経路（fast-path）キャッシュに残った「ページ確定時の
    // 折りたたみ済み」の値によって隠されてはいけない。
    rerenderMessages(
      c,
      [head, ...tail.slice(0, -1), streamingTail('partial answer')],
      { isResponding: true, hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】compact モードで要約行にまとめられた断片が、ページ追加で要約範囲が広がり
  // キーが変わっても（summary-t1 → summary-t0）、ターンが展開のまま保たれること。
  it('keeps a split turn expanded in compact mode when the page extends its aggregated run', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    // Interrupted (assistant-less) turn: only its thinking/tool tail fragment
    // is loaded, aggregated into one summary row in compact mode, plus a
    // newer complete turn.
    // 日本語
    // 中断された（アシスタント応答のない）ターン: その思考/ツールの末尾断片だけが
    // 読み込まれ、compact モードで 1 つの要約行にまとめられる。加えて、より新しい完結ターンがある。
    const c = mount(
      [
        thinkingMsg('t1'),
        toolMsg('g1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { compactMode: true, hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    // Sanity: aggregation is live — the fragment renders as one summary row.
    // 確認: まとめ表示が効いている — 断片は 1 つの要約行として描画される。
    expect(has(c, 'summary-t1')).toBe(true);
    expect(has(c, 't1')).toBe(false);

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // The page prepends the turn's head and extends the aggregated run
    // (summary-t1 re-keys to summary-t0); the turn the user is reading must
    // stay expanded.
    // 日本語
    // ページがターンの先頭を前に追加し、まとめられた範囲を広げる（summary-t1 の
    // キーが summary-t0 に変わる）。ユーザーが読んでいるターンは展開されたままでなければならない。
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        thinkingMsg('t0'),
        toolMsg('g0'),
        thinkingMsg('t1'),
        toolMsg('g1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 'summary-t0')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】アンカーが compact の要約行キーを指していても、そのキーを解決して
  // ターンを再展開できること。
  it('re-expands the anchored turn through a compact aggregate row key', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rowKey = this.getAttribute('data-message-row-key');
        if (rowKey === 'msg:u1') return rect(800, 50, 50);
        if (rowKey === 'msg:summary-t1') return rect(800, 50, 100);
        if (this.hasAttribute('data-web-shell-message-list')) {
          return rect(800, 600, 100);
        }
        return rect(800, 50, 0);
      });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () => new Promise<void>((resolve) => (resolveLoad = resolve)),
    );
    const messages = [userMsg('u1'), thinkingMsg('t1'), toolMsg('g1')];
    // Compact mode aggregates the run into one row; the anchor captures it.
    // compact モードは連続範囲を 1 行にまとめる。アンカーはその行を記録する。
    const c = mount(messages, undefined, {
      compactMode: true,
      isResponding: true,
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    expect(has(c, 'summary-t1')).toBe(true);

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    try {
      // The response completes while the page is still in flight: the turn
      // collapses and the anchored aggregate row disappears.
      // 日本語
      // ページがまだ取得中のうちに応答が完了する: ターンは折りたたまれ、
      // アンカーにしていた要約行が消える。
      rerenderMessages(c, [...messages, asstMsg('a1')], {
        isResponding: false,
      });

      // The anchor restore resolves the aggregate row key and re-expands the
      // turn instead of dropping the anchor.
      // 日本語
      // アンカー復元は要約行のキーを解決し、アンカーを捨てずに
      // ターンを再展開する。
      expect(has(c, 'summary-t1')).toBe(true);
      await act(async () => {
        resolveLoad();
        await Promise.resolve();
      });
      await nextFrame();
      expect(has(c, 'summary-t1')).toBe(true);
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】ページ追加でアンカーの要約範囲が広がった（キーが変わった）場合でも、
  // アンカーが新しいキーを追跡してスクロール位置を正しく補正すること。
  it('restores the scroll position when the page extends the anchored compact run', async () => {
    let scrollHeight = 1200;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    // After the page lands, the prepended history pushes the anchored turn's
    // rows down while the scroll position has not followed yet.
    // 日本語
    // ページが届いた後、先頭に追加された履歴がアンカー対象ターンの行を下へ押し下げるが、
    // スクロール位置はまだそれに追従していない。
    let shifted = false;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const rowKey = this.getAttribute('data-message-row-key');
        const shift = shifted ? 600 : 0;
        if (rowKey === 'msg:summary-t1') return rect(800, 50, 100);
        if (rowKey === 'msg:u1') return rect(800, 50, 100 + shift);
        if (rowKey === 'msg:summary-t0') return rect(800, 50, 150 + shift);
        if (this.hasAttribute('data-web-shell-message-list')) {
          return rect(800, 600, 100);
        }
        return rect(800, 50, 0);
      });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = () => {
            scrollHeight = 1800;
            resolve();
          };
        }),
    );
    // The daemon split turn u1 across pages: only its tail (t1/g1) is loaded,
    // aggregated into one summary row in compact mode, before a newer turn.
    // 日本語
    // デーモンがターン u1 をページ間で分割した: その末尾（t1/g1）だけが読み込まれ、
    // compact モードで 1 つの要約行にまとめられ、その後ろにより新しいターンがある。
    const c = mount(
      [
        thinkingMsg('t1'),
        toolMsg('g1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { compactMode: true, hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    expect(has(c, 'summary-t1')).toBe(true);

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    try {
      // The page completes the split turn and extends its aggregated run: the
      // summary row re-keys from summary-t1 to summary-t0 while the anchor
      // still holds the captured key.
      // 日本語
      // ページが分割ターンを完成させ、まとめ範囲を広げる: 要約行のキーは summary-t1 から
      // summary-t0 に変わるが、アンカーはまだ記録時のキーを保持している。
      shifted = true;
      rerenderMessages(
        c,
        [
          userMsg('u1'),
          thinkingMsg('t0'),
          toolMsg('g0'),
          thinkingMsg('t1'),
          toolMsg('g1'),
          userMsg('u2'),
          thinkingMsg('t2'),
          asstMsg('a2'),
        ],
        { hasOlderHistory: true, onLoadOlderHistory },
      );
      expect(has(c, 'summary-t0')).toBe(true);

      await act(async () => {
        resolveLoad();
        await Promise.resolve();
      });
      await waitForFrames(() => list.scrollTop === 600);
      // The keep-open re-expanded the turn, and the anchor restore followed
      // the re-keyed run to a visible row instead of dropping: the scroll
      // position moved with the prepended history.
      // 日本語
      // keep-open がターンを再展開し、アンカー復元はキーの変わった範囲を追って
      // 見えている行にたどり着いた（捨てられなかった）: スクロール位置は先頭に追加された
      // 履歴の分だけ移動した。
      expect(has(c, 'summary-t0')).toBe(true);
      expect(list.scrollTop).toBe(600);
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】履歴の読み込みが失敗したらスナップショットをリセットすること。
  it('resets the pagination snapshot when a history load fails', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi
      .fn()
      .mockRejectedValueOnce(new Error('load failed'));
    const sessionATail = [
      thinkingMsg('t1'),
      asstMsg('a1'),
      userMsg('u2'),
      thinkingMsg('t2'),
      asstMsg('a2'),
    ];
    const c = mount(sessionATail, undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // Session B reuses the tail ids in a complete, never-split turn: it must
    // collapse by default, not stay expanded off the failed load's snapshot.
    // 日本語
    // セッション B は末尾の id を、一度も分割されていない完結ターンで再利用する: 失敗した
    // 読み込みのスナップショットのせいで展開されたままにならず、既定どおり折りたたまれる必要がある。
    rerenderMessages(c, [userMsg('u1'), thinkingMsg('t1'), asstMsg('a1')], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(has(c, 'u1')).toBe(true);
    expect(isCollapsed(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】ページが split turn を完成させなかった場合でも、スナップショットは消費（破棄）されること。
  it('consumes the pagination snapshot when the page completes no split turn', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const c = mount(
      [userMsg('u2'), thinkingMsg('t2'), asstMsg('a2')],
      undefined,
      {
        hasOlderHistory: true,
        onLoadOlderHistory,
      },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // The page lands a whole turn at once: no split turn, so nothing is
    // marked keep-open and the snapshot is consumed.
    // 日本語
    // ページはターン全体を一度に届ける: 分割ターンが無いので何も keep-open にされず、
    // スナップショットは消費される。
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(isCollapsed(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');

    // A later head change must not be compared against the stale snapshot:
    // reused tail ids alone cannot force a turn open.
    // 日本語
    // 後の先頭変化が古いスナップショットと比較されてはいけない:
    // 末尾の id が再利用されただけでターンが強制的に開いてはならない。
    rerenderMessages(c, [userMsg('u3'), thinkingMsg('t2'), asstMsg('a2')], {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    expect(isCollapsed(c, 't2')).toBe(true);
    expect(toggleRow(c, 'u3').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】前のページの確定と次の読み込みが競合（race）した場合でも、後のページで
  // 完成した split turn が展開のまま保たれること。
  it('keeps a later page split turn expanded when its load raced the earlier page commit', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const resolvers: Array<() => void> = [];
    const onLoadOlderHistory = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    // Turns uC and u1 are both split across pages: only turn u1's tail
    // (t1/a1) is loaded, plus a complete newer turn.
    // 日本語
    // ターン uC と u1 はどちらもページをまたいで分割されている: 読み込まれているのは
    // ターン u1 の末尾（t1/a1）と、より新しい完結ターンだけ。
    const c = mount(
      [
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      undefined,
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    expect(has(c, 't1')).toBe(true);

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    // Load 1 resolves SDK-side before its page commits to the transcript, and
    // the anchor effect clears the in-flight flag while the render commit is
    // still throttled: a fast scroll-up starts load 2 against the same
    // pre-page-1 snapshot.
    // 日本語
    // 読み込み 1 は、そのページがトランスクリプトに確定する前に SDK 側で解決する。さらに
    // 描画コミットがまだ間引き（throttle）されている間に、アンカー用 effect が実行中フラグを
    // 解除する: 素早く上へスクロールすると、同じ「ページ 1 適用前」のスナップショットに対して
    // 読み込み 2 が始まる。
    await act(async () => {
      resolvers[0]?.();
      await Promise.resolve();
    });
    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);

    // Page 1 completes turn u1 and lands mid-turn uC, consuming the pending
    // detection.
    // 日本語
    // ページ 1 がターン u1 を完成させ、ターン uC の途中に着地し、
    // 保留中の検出を消費する。
    rerenderMessages(
      c,
      [
        thinkingMsg('tC1'),
        asstMsg('aC1'),
        thinkingMsg('tC2'),
        asstMsg('aC2'),
        userMsg('u1'),
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(has(c, 't1')).toBe(true);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
    expect(has(c, 'tC2')).toBe(true);

    // Page 2 completes turn uC. Its tail was already on screen, so it must
    // stay expanded even though its load's snapshot raced page 1's commit.
    // 日本語
    // ページ 2 がターン uC を完成させる。その末尾は既に画面上にあったので、
    // 読み込みのスナップショットがページ 1 の確定と競合していても、展開されたままでなければならない。
    await act(async () => {
      resolvers[1]?.();
      await Promise.resolve();
    });
    rerenderMessages(
      c,
      [
        userMsg('uC'),
        thinkingMsg('tC1'),
        asstMsg('aC1'),
        thinkingMsg('tC2'),
        asstMsg('aC2'),
        userMsg('u1'),
        thinkingMsg('t1'),
        asstMsg('a1'),
        userMsg('u2'),
        thinkingMsg('t2'),
        asstMsg('a2'),
      ],
      { hasOlderHistory: true, onLoadOlderHistory },
    );
    expect(has(c, 'tC2')).toBe(true);
    expect(toggleRow(c, 'uC').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】ここから 4000 行台は、バックグラウンドのサブエージェント（Agent ツール）と
  // 「最終回答のアクション（コピー・分岐ボタン等）/フッター」の表示制御を検証する。
  // 実行中のエージェントがいる間は、途中の語り（narration）を最終回答と誤認しないよう
  // アクションを抑止（hold）し、完了通知（background_notification）を受けたら解除する。
  // 通知が失われた場合に備え、一定の猶予（grace、5 秒等）経過後は強制的に解除する。
  // このテスト: 実行中エージェントが後ろに固定表示されても、直前の最新応答は表示されること。
  it('keeps latest assistant content when active agents are pinned after it', () => {
    const activeAgent = agentMsg('agent-1');
    activeAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      activeAgent,
      agentMsg('agent-2'),
      asstMsg('a1'),
    ]);

    expect(assistantActions(c, 'a1')).toBe('false');
    click(toggle(c, 'u1'));
    expect(has(c, 'a1')).toBe(true);
    expect(parallelAgentsSummary(c)).toBeNull();
  });

  // 【補足】エージェントの結果がまとめられる前の語りを「最終回答」扱いしないこと。
  it('does not mark narration as final before agents are summarized', () => {
    const activeAgent = agentMsg('agent-1');
    activeAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      activeAgent,
      agentMsg('agent-2'),
      asstMsg('a1'),
    ]);

    expect(assistantActions(c, 'a1')).toBe('false');

    const awaitingSummaryMessages = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('a1'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      backgroundNotificationMsg('bg-2', 'call-agent-2'),
    ];
    rerenderMessages(c, awaitingSummaryMessages);
    expect(assistantActions(c, 'a1')).toBe('false');

    rerenderMessages(c, [...awaitingSummaryMessages, asstMsg('summary')]);
    expect(assistantActions(c, 'a1')).toBe('false');
    expect(assistantActions(c, 'summary')).toBe('true');
  });

  // 【補足】ユーザーへの質問（AskUserQuestion）の回答待ち中は最終アクションを出さないこと。
  it('does not render final actions while AskUserQuestion is waiting', () => {
    const renderAssistantTurnFooter = vi.fn(() => (
      <span data-testid="assistant-turn-footer">footer</span>
    ));
    const c = mount(
      [
        userMsg('review-request'),
        asstMsg('critical-findings'),
        standaloneToolMsg('ask-user', 'AskUserQuestion'),
      ],
      undefined,
      { customization: { renderAssistantTurnFooter } },
    );

    expect(assistantActions(c, 'critical-findings')).toBe('false');
    expect(renderAssistantTurnFooter).not.toHaveBeenCalled();
    expect(c.querySelector('[data-testid="assistant-turn-footer"]')).toBeNull();
  });

  // 【補足】対応するエージェント完了通知が届いたら、最終アクションを復活させ、途中経過の報告を折りたたむこと。
  it('restores final actions and collapses the intermediate report after matched agent notifications', () => {
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const renderAssistantTurnFooter = vi.fn(() => (
      <span data-testid="assistant-turn-footer">footer</span>
    ));

    const c = mount(
      [
        userMsg('review-request'),
        asstMsg('critical-findings'),
        standaloneToolMsg('ask-user', 'AskUserQuestion'),
        userMsg('ask-user-answer'),
        firstAgent,
        secondAgent,
        asstMsg('report'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
        backgroundNotificationMsg('bg-2', 'call-agent-2'),
        thinkingMsg('late-thinking'),
        asstMsg('final-supplement'),
      ],
      undefined,
      { customization: { renderAssistantTurnFooter } },
    );

    expect(isCollapsed(c, 'report')).toBe(true);
    expect(assistantActions(c, 'final-supplement')).toBe('true');
    expect(renderAssistantTurnFooter.mock.calls.map(([info]) => info)).toEqual(
      expect.arrayContaining([
        {
          turnId: 'ask-user-answer',
          message: {
            id: 'final-supplement',
            content: 'answer',
            isStreaming: undefined,
            timestamp: undefined,
          },
        },
      ]),
    );
    expect(
      renderAssistantTurnFooter.mock.calls.every(
        ([info]) => info.message.id === 'final-supplement',
      ),
    ).toBe(true);
    expect(
      c.querySelectorAll('[data-testid="assistant-turn-footer"]'),
    ).toHaveLength(1);
  });

  // 【補足】遅れて届いた通知でも、対応が取れれば最新ターンの抑止を解除すること。
  it('releases the latest turn after matched delayed agent notifications', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([userMsg('u1'), firstAgent, secondAgent, asstMsg('a1')]);

    expect(assistantActions(c, 'a1')).toBe('false');

    const staleFirstAgent = agentMsg('agent-1');
    const staleSecondAgent = agentMsg('agent-2');
    staleFirstAgent.tools[0]!.status = 'pending';
    staleSecondAgent.tools[0]!.status = 'pending';
    rerenderMessages(c, [
      userMsg('u1'),
      staleFirstAgent,
      staleSecondAgent,
      asstMsg('a1'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      backgroundNotificationMsg('bg-2', 'call-agent-2'),
    ]);

    expect(assistantActions(c, 'a1')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(assistantActions(c, 'a1')).toBe('true');
    expect(parallelAgentsSummary(c)?.textContent).toContain('2/2 done');
  });

  // 【補足】別ターンのエージェント完了で、古いターンの抑止を誤って解除しないこと。
  it('does not release an older turn for another agent completion', () => {
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      firstAgent,
      asstMsg('a1'),
      userMsg('u2'),
      secondAgent,
      backgroundNotificationMsg('bg-2', 'call-agent-2'),
      asstMsg('a2'),
    ]);

    expect(assistantActions(c, 'a1')).toBe('false');
    expect(assistantActions(c, 'a2')).toBe('true');
  });

  // 【補足】状態が古い（stale）エージェントは、終了状態に整合（reconcile）するまで抑止を続けること。
  it('keeps actions suppressed for stale agents until they reconcile terminal', () => {
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const messages = [userMsg('u1'), firstAgent, secondAgent, asstMsg('a1')];
    const c = mount(messages, undefined, {
      catchingUp: true,
      isResponding: false,
    });

    rerenderMessages(c, messages, {
      catchingUp: false,
      isResponding: false,
    });
    expect(assistantActions(c, 'a1')).toBe('false');

    rerenderMessages(
      c,
      [userMsg('u1'), agentMsg('agent-1'), agentMsg('agent-2'), asstMsg('a1')],
      { catchingUp: false, isResponding: false },
    );
    expect(assistantActions(c, 'a1')).toBe('true');
  });

  // 【補足】読み取り専用トランスクリプト（過去ログ表示）では抑止せず最終アクションを出すこと。
  it('shows final actions for stale agents in a readonly transcript', () => {
    const staleAgent = agentMsg('agent-1');
    staleAgent.tools[0]!.status = 'pending';
    const c = mount([userMsg('u1'), staleAgent, asstMsg('a1')], undefined, {
      transcriptRenderMode: 'readonly',
    });

    expect(assistantActions(c, 'a1')).toBe('true');
  });

  // 【補足】読み取り専用の再生中もカスタムフッター（renderAssistantTurnFooter）を表示すること。
  it('restores the custom footer during readonly transcript replay', () => {
    const staleAgent = agentMsg('agent-1');
    staleAgent.tools[0]!.status = 'pending';
    const renderAssistantTurnFooter = vi.fn(() => (
      <span data-testid="assistant-turn-footer">footer</span>
    ));
    const c = mount([userMsg('u1'), staleAgent, asstMsg('a1')], undefined, {
      transcriptRenderMode: 'readonly',
      customization: { renderAssistantTurnFooter },
    });

    expect(assistantActions(c, 'a1')).toBe('true');
    expect(renderAssistantTurnFooter).toHaveBeenCalledWith({
      turnId: 'u1',
      message: {
        id: 'a1',
        content: 'answer',
        isStreaming: undefined,
        timestamp: undefined,
      },
    });
    expect(
      c.querySelectorAll('[data-testid="assistant-turn-footer"]'),
    ).toHaveLength(1);
  });

  // 【補足】フォアグラウンド（同期実行）のエージェントは保留中でも完了ターンのアクションを消さないこと。
  it('keeps final actions for a pending foreground agent in a completed turn', () => {
    const foregroundAgent = agentMsg('agent-1');
    foregroundAgent.tools[0]!.status = 'pending';
    foregroundAgent.tools[0]!.args = {
      subagent_type: 'explore',
      run_in_background: false,
    };
    const c = mount([userMsg('u1'), foregroundAgent, asstMsg('a1')]);

    expect(assistantActions(c, 'a1')).toBe('true');
  });

  // 【補足】前のターンのエージェントが保留中でも、後のターンのアクションには影響しないこと。
  it('keeps turn-2 final actions while a turn-1 agent stays pending', () => {
    const pendingAgent = agentMsg('agent-1');
    pendingAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      pendingAgent,
      asstMsg('a1'),
      userMsg('u2'),
      asstMsg('a2'),
    ]);

    expect(assistantActions(c, 'a2')).toBe('true');
    expect(assistantActions(c, 'a1')).toBe('false');
  });

  // 【補足】兄弟エージェントが通知より先に終了状態になった場合、猶予時間が切れるまで抑止を続け、
  // その後に解除すること（通知が遅れているだけの可能性に備える）。
  it('releases a delayed sibling footer hold only after a bounded grace', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      firstAgent,
      secondAgent,
      asstMsg('launched'),
    ]);

    const secondAgentStillActive = agentMsg('agent-2');
    secondAgentStillActive.tools[0]!.status = 'pending';
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      secondAgentStillActive,
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('waiting'),
    ]);
    expect(assistantActions(c, 'waiting')).toBe('false');

    // The sibling reconciles terminal before its notification arrives: the
    // hold stays until the grace expires, in case the notification is merely
    // delayed.
    // 日本語
    // 兄弟エージェントが、通知が届く前に終了状態へ整合する: 通知が単に遅れているだけの
    // 可能性に備え、猶予（grace）が切れるまで抑止（hold）は続く。
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('waiting'),
    ]);
    expect(assistantActions(c, 'waiting')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(assistantActions(c, 'waiting')).toBe('true');

    // A late notification still re-hides the narration until the summary.
    // 遅れて届いた通知は、要約が出るまで語り（narration）を再び隠す。
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('waiting'),
      backgroundNotificationMsg('bg-2', 'call-agent-2'),
      asstMsg('summary'),
    ]);
    expect(assistantActions(c, 'waiting')).toBe('false');
    expect(assistantActions(c, 'summary')).toBe('true');
  });

  // 【補足】通知が失われた（届かない）場合でも、猶予後には最終アクションが戻ること。
  it('restores final actions when a completed sibling notification is lost', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      firstAgent,
      secondAgent,
      asstMsg('launched'),
    ]);

    const secondAgentStillActive = agentMsg('agent-2');
    secondAgentStillActive.tools[0]!.status = 'pending';
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      secondAgentStillActive,
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('waiting'),
    ]);
    expect(assistantActions(c, 'waiting')).toBe('false');

    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('summary'),
    ]);
    // The hold survives until the grace expires, in case the sibling
    // notification is merely delayed; afterwards the lost notification can
    // no longer hide the final answer.
    // 日本語
    // 兄弟エージェントの通知が単に遅れているだけの可能性に備え、抑止は猶予が切れるまで続く。
    // その後は、失われた通知が最終回答を隠すことはもうできない。
    expect(assistantActions(c, 'summary')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(assistantActions(c, 'summary')).toBe('true');
  });

  // 【補足】エージェント以外の通知（monitor 等）で、未対応完了の猶予タイマーを再始動しないこと。
  // 再始動するといつまでも解除されなくなる。
  it('does not restart the unmatched-completion grace for a non-agent notification', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      firstAgent,
      secondAgent,
      asstMsg('launched'),
    ]);

    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('summary'),
    ]);
    // The sibling's completion notification is lost: the hold is bounded.
    // 兄弟エージェントの完了通知が失われる: 抑止には上限がある。
    expect(assistantActions(c, 'summary')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    // A non-agent notification must not restart the grace timer; the bound
    // still runs from the agent notification.
    // 日本語
    // エージェント以外の通知が猶予タイマーを再始動してはいけない。上限は引き続き
    // エージェント通知の時点から数えられる。
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('summary'),
      monitorNotificationMsg('monitor'),
    ]);
    expect(assistantActions(c, 'summary')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(assistantActions(c, 'summary')).toBe('true');
  });

  // 【補足】キャッチアップ（catch-up: 再接続時などに溜まったイベントを一括受信すること）の後、
  // monitor 通知が来ても一度解除したフッターを再び隠さないこと。
  it('keeps a released footer released for a monitor notification after a catch-up cycle', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      firstAgent,
      secondAgent,
      asstMsg('launched'),
    ]);

    const secondAgentStillActive = agentMsg('agent-2');
    secondAgentStillActive.tools[0]!.status = 'pending';
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      secondAgentStillActive,
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('waiting'),
    ]);
    expect(assistantActions(c, 'waiting')).toBe('false');

    // The second sibling reconciles terminal before its notification arrives;
    // the hold lasts until the bounded grace expires.
    // 日本語
    // 2 つ目の兄弟エージェントが、通知が届く前に終了状態へ整合する。
    // 抑止は上限付きの猶予が切れるまで続く。
    const settled = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('waiting'),
    ];
    rerenderMessages(c, settled);
    expect(assistantActions(c, 'waiting')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(assistantActions(c, 'waiting')).toBe('true');

    // A catch-up cycle re-establishes the notification baseline, so the
    // grace deactivates without any agent notification or turn change.
    // 日本語
    // キャッチアップの 1 サイクルで通知の基準点が設定し直されるので、エージェント通知や
    // ターンの変化が無くても猶予は無効化される。
    rerenderMessages(c, settled, { catchingUp: true });
    rerenderMessages(c, settled, { catchingUp: false });
    expect(assistantActions(c, 'waiting')).toBe('true');

    // A non-agent notification reactivates the coarse grace afterwards but
    // cannot change which agents are unmatched, so it must not re-arm the
    // expired latch and re-hide the already-released footer. The turn stays
    // released: `undefined` means it even collapsed (the narration row is
    // folded away), which is the opposite of a re-hide.
    // 日本語
    // その後エージェント以外の通知が粗い（coarse）猶予を再び有効にするが、どのエージェントが
    // 未対応かは変えられないので、期限切れのラッチ（latch）を再設定して、既に解除された
    // フッターを再び隠してはいけない。ターンは解除されたまま: `undefined` は折りたたまれた
    // （語りの行が畳まれた）ことすら意味し、それは「再び隠す」とは正反対の状態だ。
    rerenderMessages(c, [...settled, monitorNotificationMsg('monitor')], {
      catchingUp: false,
    });
    expect(assistantActions(c, 'waiting')).not.toBe('false');
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(assistantActions(c, 'waiting')).not.toBe('false');

    // A genuine new lost-completion episode in the same turn still receives
    // a full grace window after the catch-up cycle. The model narrates after
    // launching agent-3, so the turn's final footer is gated again.
    // 日本語
    // 同じターン内で本当に新しい「完了通知の喪失」が起きた場合は、キャッチアップ後でも
    // 改めて猶予期間を丸ごと与えられる。モデルが agent-3 を起動した後に語るので、
    // ターンの最終フッターは再び抑止される。
    rerenderMessages(
      c,
      [
        ...settled,
        monitorNotificationMsg('monitor'),
        agentMsg('agent-3'),
        asstMsg('final'),
      ],
      { catchingUp: false },
    );
    expect(assistantActions(c, 'final')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(assistantActions(c, 'final')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(assistantActions(c, 'final')).toBe('true');
  });

  // 【補足】ストリーミング中は猶予時間を消費しないこと（応答終了後に猶予を丸ごと使えるようにする）。
  it('does not consume the unmatched-completion grace while the turn is still streaming', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount(
      [userMsg('u1'), firstAgent, secondAgent, asstMsg('launched')],
      undefined,
      { isResponding: true },
    );

    // Agent-1 completes mid-response while the model keeps streaming.
    // モデルがストリーミングを続けている間に agent-1 が応答途中で完了する。
    const secondAgentStillActive = agentMsg('agent-2');
    secondAgentStillActive.tools[0]!.status = 'pending';
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        secondAgentStillActive,
        asstMsg('launched'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
      ],
      { isResponding: true },
    );

    // Agent-2 reconciles terminal with its notification delayed. isResponding
    // hides the turn anyway, so streaming past the grace window must not
    // consume the budget before the hold can actually gate the footer.
    // 日本語
    // agent-2 は通知が遅れたまま終了状態へ整合する。isResponding（応答中）ならどのみち
    // ターンは隠されているので、ストリーミング中に猶予期間を過ぎても、抑止が実際に
    // フッターを制御できるようになる前に猶予の予算を使い切ってはいけない。
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        agentMsg('agent-2'),
        asstMsg('launched'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
      ],
      { isResponding: true },
    );
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    // When streaming ends, the full grace window must still be available.
    // ストリーミングが終わった時点で、猶予期間はまだ丸ごと残っていなければならない。
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        agentMsg('agent-2'),
        asstMsg('launched'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
      ],
      { isResponding: false },
    );
    expect(assistantActions(c, 'launched')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(assistantActions(c, 'launched')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(assistantActions(c, 'launched')).toBe('true');
  });

  // 【補足】最終の語りが通知より前にある場合でも、猶予後にはフッターを解除すること。
  it('releases the footer after grace when the final narration precedes the notification', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      firstAgent,
      secondAgent,
      asstMsg('launched'),
    ]);

    // The sibling's notification lands after the turn's final narration (the
    // ordinary placement) and agent-2 reconciles terminal without its own
    // notification ever arriving.
    // 日本語
    // 兄弟エージェントの通知がターンの最終の語りの後に届き（通常の位置）、agent-2 は
    // 自身の通知が一度も届かないまま終了状態へ整合する。
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
    ]);
    expect(assistantActions(c, 'launched')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    // Grace expiry must release the footer even though the narration
    // precedes the notification; a truly lost notification cannot hide the
    // final footer forever.
    // 日本語
    // 語りが通知より前にあっても、猶予切れでフッターは解除されなければならない。
    // 本当に失われた通知が最終フッターを永遠に隠すことがあってはならない。
    expect(assistantActions(c, 'launched')).toBe('true');
  });

  // 【補足】前の（対応の取れた）抑止で猶予を使った後でも、新たな通知喪失には猶予を丸ごと与えること。
  it('gives a later lost-completion episode a full grace after an earlier matched hold', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    firstAgent.tools[0]!.status = 'pending';
    const c = mount(
      [userMsg('u1'), firstAgent, asstMsg('launched')],
      undefined,
      {
        isResponding: true,
      },
    );

    // Agent-1 completes mid-turn and its (matched) notification lands while
    // the model keeps working: a benign hold arms the grace timer.
    // 日本語
    // agent-1 がターン途中で完了し、モデルが作業を続けている間に（対応の取れた）通知が届く:
    // 無害な抑止が猶予タイマーを起動する。
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        asstMsg('launched'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
      ],
      { isResponding: true },
    );
    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    // The model launches agent-2 in the same turn and emits the final
    // answer; agent-2 is still active, so the footer stays suppressed.
    // 日本語
    // モデルは同じターンで agent-2 を起動して最終回答を出す。agent-2 はまだ実行中なので、
    // フッターは抑止されたまま。
    const secondAgent = agentMsg('agent-2');
    secondAgent.tools[0]!.status = 'pending';
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        asstMsg('launched'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
        secondAgent,
        asstMsg('final'),
      ],
      { isResponding: false },
    );
    expect(assistantActions(c, 'final')).toBe('false');

    // Agent-2 reconciles terminal but its notification is lost. The genuine
    // unmatched episode must receive a fresh grace window even though the
    // benign mid-turn hold already expired the latch.
    // 日本語
    // agent-2 は終了状態へ整合するが、その通知は失われる。ターン途中の無害な抑止が既に
    // ラッチを期限切れにしていても、本当の未対応エピソードには新しい猶予期間が与えられねばならない。
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        agentMsg('agent-1'),
        asstMsg('launched'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
        agentMsg('agent-2'),
        asstMsg('final'),
      ],
      { isResponding: false },
    );
    expect(assistantActions(c, 'final')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(assistantActions(c, 'final')).toBe('false');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(assistantActions(c, 'final')).toBe('true');
  });

  // 【補足】抑止中に別のエージェント通知が届いたら、猶予タイマーをその時点から再始動すること。
  it('restarts the unmatched-completion grace when another agent notification lands mid-hold', () => {
    vi.useFakeTimers();
    const agents = [
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      agentMsg('agent-3'),
    ];
    for (const agent of agents) {
      agent.tools[0]!.status = 'pending';
    }
    const c = mount([userMsg('u1'), ...agents, asstMsg('launched')]);

    // All three reconcile terminal but only agent-1's notification arrives,
    // so the hold arms a 5s bound from T0.
    // 日本語
    // 3 つとも終了状態に整合するが agent-1 の通知しか届かないので、
    // 抑止は T0 から 5 秒の上限を設定する。
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      agentMsg('agent-3'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      asstMsg('summary'),
    ]);
    expect(assistantActions(c, 'summary')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(4_000);
    });

    // Agent-2's notification lands mid-hold while agent-3 stays unmatched;
    // the bound restarts from the new notification (keep the final narration
    // after it so the ordering rule does not mask the grace state).
    // 日本語
    // 抑止の途中で agent-2 の通知が届き、agent-3 は未対応のまま。上限は新しい通知の
    // 時点から再始動する（最終の語りはその後ろに置いておき、順序のルールが
    // 猶予の状態を覆い隠さないようにする）。
    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      agentMsg('agent-3'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      backgroundNotificationMsg('bg-2', 'call-agent-2'),
      asstMsg('summary'),
    ]);
    expect(assistantActions(c, 'summary')).toBe('false');

    // The original bound (T0+5s) has passed; the restarted one still holds.
    // 元の上限（T0+5 秒）は過ぎたが、再始動した上限はまだ抑止を続けている。
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(assistantActions(c, 'summary')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(assistantActions(c, 'summary')).toBe('true');
  });

  // 【補足】最新ターンがエージェント待ちでも、それ以前の完了ターンのアクションは残すこと。
  it('keeps completed turn actions while the latest turn awaits agents', () => {
    const activeAgent = agentMsg('agent-2');
    activeAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      asstMsg('a1'),
      userMsg('u2'),
      agentMsg('agent-1'),
      activeAgent,
      asstMsg('a2'),
    ]);

    expect(assistantActions(c, 'a1')).toBe('true');
    expect(assistantActions(c, 'a2')).toBe('false');
  });

  // 【補足】自動展開された終了済みグループは、遅延時間が切れるまで DOM に残すこと（急に消えない）。
  it('keeps an automatically expanded terminal group mounted until its delay expires', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const activeMessages = [
      userMsg('u1'),
      firstAgent,
      secondAgent,
      asstMsg('answer'),
    ];
    const c = mount(activeMessages);

    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('answer'),
    ]);

    act(() => vi.advanceTimersByTime(1_499));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');

    act(() => vi.advanceTimersByTime(1));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
    expect(parallelAgentsSummary(c)?.getAttribute('aria-disabled')).toBe(
      'true',
    );
    click(parallelAgentsSummary(c)!);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');

    act(() => vi.advanceTimersByTime(180));
    expect(parallelAgentsSummary(c)).toBeNull();
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】最終回答の前にあるバックグラウンド通知行は折りたたむこと。
  it('collapses a background notification before the final assistant content', () => {
    const c = mount([
      userMsg('u1'),
      backgroundNotificationMsg('bg1'),
      asstMsg('a1'),
    ]);

    expect(has(c, 'bg1')).toBe(false);
    expect(has(c, 'a1')).toBe(true);
    click(toggle(c, 'u1'));
    expect(has(c, 'bg1')).toBe(true);
  });

  // 【補足】初回読み込みの履歴がバックグラウンド通知で終わっていても、ターンを開き直さないこと。
  it('does not reopen an initial history ending in a background notification', () => {
    const c = mount([
      userMsg('u1'),
      asstMsg('a1'),
      backgroundNotificationMsg('bg1'),
    ]);

    expect(has(c, 'a1')).toBe(false);
    expect(has(c, 'bg1')).toBe(true);
    click(toggle(c, 'u1'));
    expect(has(c, 'a1')).toBe(true);
  });

  // 【補足】キャッチアップ後、現在ターンの実行中エージェントは展開表示すること。
  it('expands active agents from the current turn after catch-up', () => {
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const messages = [userMsg('u1'), firstAgent, secondAgent];
    const c = mount(messages, undefined, {
      catchingUp: true,
      isResponding: false,
    });

    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    rerenderMessages(c, messages, {
      catchingUp: false,
      isResponding: false,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    rerenderMessages(c, messages, {
      catchingUp: false,
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  // 【補足】応答途中でキャッチアップが終わった場合も、実行中エージェントを展開すること。
  it('expands active agents when catch-up ends mid-response', () => {
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const messages = [userMsg('u1'), firstAgent, secondAgent];
    const c = mount(messages, undefined, {
      catchingUp: true,
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );

    rerenderMessages(c, messages, {
      catchingUp: false,
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  // 【補足】読み取り専用トランスクリプトではエージェントグループの開閉アニメーション等を行わないこと。
  it('keeps agent groups static in a readonly transcript', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const messages = [userMsg('u1'), firstAgent, secondAgent];
    const c = mount(messages, undefined, {
      transcriptRenderMode: 'readonly',
      isResponding: true,
    });

    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    act(() => vi.advanceTimersByTime(3_000));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  // 【補足】無関係な新しい応答が始まっても、前のターンのグループは折りたたまれたままにすること。
  it('keeps an earlier turn group collapsed when an unrelated response starts', () => {
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const messages = [userMsg('u1'), firstAgent, secondAgent, asstMsg('a1')];
    const c = mount(messages, undefined, { catchingUp: true });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );

    rerenderMessages(c, messages, { catchingUp: false });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );

    rerenderMessages(
      c,
      [...messages, userMsg('u2'), thinkingMsg('u2-thinking')],
      { catchingUp: false, isResponding: true },
    );
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  // 【補足】履歴と一緒に読み込まれた通知でグループを開き直さないこと（新着ではないため）。
  it('does not reopen a background notification loaded with transcript history', () => {
    const c = mount([], undefined, { loadingTranscript: true });

    rerenderMessages(
      c,
      [userMsg('u1'), asstMsg('a1'), backgroundNotificationMsg('bg1')],
      { loadingTranscript: false },
    );

    expect(has(c, 'a1')).toBe(false);
    expect(has(c, 'bg1')).toBe(true);
  });

  // 【補足】キャッチアップで届いた通知では、猶予期間による一瞬の表示（ちらつき）を起こさないこと。
  it('does not flash a grace window when catch-up delivers a notification', () => {
    const initialMessages = [
      userMsg('u1'),
      asstMsg('a1'),
      backgroundNotificationMsg('bg-old'),
    ];
    const c = mount(initialMessages);
    expect(has(c, 'a1')).toBe(false);

    rerenderMessages(c, initialMessages, { catchingUp: true });
    rerenderMessages(
      c,
      [...initialMessages, backgroundNotificationMsg('bg-new')],
      { catchingUp: false },
    );

    expect(has(c, 'a1')).toBe(false);
    expect(has(c, 'bg-new')).toBe(true);
  });

  // 【補足】最初の描画が空（待機中）でも、その後に届いた履歴のエージェントを一瞬開かないこと。
  it('does not briefly reopen agent history after an idle empty first render', () => {
    vi.useFakeTimers();
    const c = mount([]);

    rerenderMessages(c, [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('a1'),
      backgroundNotificationMsg('bg1'),
    ]);

    expect(parallelAgentsSummary(c)).toBeNull();
    act(() => vi.advanceTimersByTime(3_000));
    expect(parallelAgentsSummary(c)).toBeNull();
  });

  // 【補足】新たに追加されたバックグラウンド通知は、アシスタントの回答が続くまで開いたままにすること。
  it('keeps a newly appended background notification open until assistant content follows', () => {
    vi.useFakeTimers();
    const initialMessages = [userMsg('u1'), asstMsg('a1')];
    const c = mount(initialMessages);

    rerenderMessages(c, [...initialMessages, backgroundNotificationMsg('bg1')]);

    expect(has(c, 'a1')).toBe(true);
    expect(has(c, 'bg1')).toBe(true);

    act(() => vi.advanceTimersByTime(3_000));

    expect(has(c, 'a1')).toBe(true);
    expect(has(c, 'bg1')).toBe(true);

    rerenderMessages(c, [
      ...initialMessages,
      backgroundNotificationMsg('bg1'),
      asstMsg('summary'),
    ]);

    expect(has(c, 'a1')).toBe(false);
    expect(has(c, 'bg1')).toBe(false);
    expect(has(c, 'summary')).toBe(true);
  });

  // 【補足】エージェント結果をまとめる思考が始まったら、エージェントグループの折りたたみを開始すること。
  it('starts collapsing when summary thinking begins', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    const thirdAgent = agentMsg('agent-3');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    thirdAgent.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      firstAgent,
      secondAgent,
      thirdAgent,
      asstMsg('launched'),
    ]);
    const completedMessages = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      agentMsg('agent-3'),
      asstMsg('launched'),
      backgroundNotificationMsg('bg1'),
      asstMsg('waiting-2'),
      backgroundNotificationMsg('bg2'),
      asstMsg('waiting-1'),
      backgroundNotificationMsg('bg3'),
    ];

    rerenderMessages(c, completedMessages.slice(0, 5));
    act(() => vi.advanceTimersByTime(1_000));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    rerenderMessages(c, completedMessages);
    act(() => vi.advanceTimersByTime(3_000));

    expect(has(c, 'bg1')).toBe(true);
    expect(has(c, 'bg2')).toBe(true);
    expect(has(c, 'bg3')).toBe(true);
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    rerenderMessages(
      c,
      [...completedMessages, thinkingMsg('summary-thinking')],
      { isResponding: true },
    );
    expect(has(c, 'bg1')).toBe(true);
    expect(has(c, 'bg2')).toBe(true);
    expect(has(c, 'bg3')).toBe(true);
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    act(() => vi.advanceTimersByTime(399));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    act(() => vi.advanceTimersByTime(1));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    act(() => vi.advanceTimersByTime(180));

    const streamingSummary = { ...asstMsg('summary'), isStreaming: true };
    rerenderMessages(c, [...completedMessages, streamingSummary], {
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );

    rerenderMessages(c, [...completedMessages, asstMsg('summary')]);
    expect(has(c, 'bg1')).toBe(false);
    expect(has(c, 'bg2')).toBe(false);
    expect(has(c, 'bg3')).toBe(false);
    expect(has(c, 'summary')).toBe(true);
  });

  // 【補足】無関係な新ターンが来ても、完了済みエージェントグループの折りたたみを延期しないこと。
  it('does not defer a completed agent group for an unrelated new turn', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([userMsg('u1'), firstAgent, secondAgent]);

    const completedTurn = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      backgroundNotificationMsg('bg1', 'call-agent-1'),
      backgroundNotificationMsg('bg2', 'call-agent-2'),
      asstMsg('u1-summary'),
    ];
    rerenderMessages(c, completedTurn);
    // Stay inside the 400ms summary-collapse window so the pending collapse
    // is live when the unrelated turn arrives.
    // 日本語
    // 要約による折りたたみの 400ms の期間内に留まり、無関係なターンが届いた時点で
    // 保留中の折りたたみが有効な状態にしておく。
    act(() => vi.advanceTimersByTime(200));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    rerenderMessages(
      c,
      [...completedTurn, userMsg('u2'), thinkingMsg('u2-thinking')],
      { isResponding: true },
    );
    act(() => vi.advanceTimersByTime(500));

    expect(parallelAgentsSummary(c)).toBeNull();
  });

  // 【補足】折りたたみアニメーション中のグループを、無関係な新ターンで急に開き直さないこと。
  it('does not snap a mid-collapse agent group open for an unrelated new turn', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([userMsg('u1'), firstAgent, secondAgent]);

    const completedTurn = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      backgroundNotificationMsg('bg1', 'call-agent-1'),
      backgroundNotificationMsg('bg2', 'call-agent-2'),
      asstMsg('u1-summary'),
    ];
    rerenderMessages(c, completedTurn);
    // Advance into the 180ms exit animation (the collapse fires at 400ms).
    // 180ms の退出アニメーションの途中まで進める（折りたたみは 400ms で発火する）。
    act(() => vi.advanceTimersByTime(500));
    expect(c.querySelector('[data-agent-collapse-exit="true"]')).not.toBeNull();

    rerenderMessages(
      c,
      [...completedTurn, userMsg('u2'), thinkingMsg('u2-thinking')],
      { isResponding: true },
    );
    act(() => vi.advanceTimersByTime(300));

    expect(parallelAgentsSummary(c)).toBeNull();
  });

  // 【補足】エージェント以外の通知では、エージェントグループの折りたたみを延期しないこと。
  it('does not defer an agent group for a non-agent notification', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([userMsg('u1'), firstAgent, secondAgent]);
    const completedMessages = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      backgroundNotificationMsg('bg1', 'call-agent-1'),
      backgroundNotificationMsg('bg2', 'call-agent-2'),
      asstMsg('agent-summary'),
    ];

    rerenderMessages(c, completedMessages);
    // Stay inside the 400ms summary-collapse window so the pending collapse
    // is live when the monitor notification arrives.
    // 日本語
    // 要約による折りたたみの 400ms の期間内に留まり、monitor 通知が届いた時点で
    // 保留中の折りたたみが有効な状態にしておく。
    act(() => vi.advanceTimersByTime(200));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    rerenderMessages(
      c,
      [...completedMessages, monitorNotificationMsg('monitor')],
      { isResponding: true },
    );
    // Observe between the scheduled 400ms collapse and a restarted window's
    // 600ms collapse: a restarted deferral would still be expanded here.
    // 日本語
    // 予定どおりの 400ms の折りたたみと、もし期間が再始動していたら起きる 600ms の
    // 折りたたみの間で観察する: 延期が再始動していれば、ここではまだ展開されているはず。
    act(() => vi.advanceTimersByTime(300));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    act(() => vi.advanceTimersByTime(200));

    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  // 【補足】前のターンで起動したエージェントが現在ターン中に完了した場合は、その要約が出るまで折りたたみを延期すること。
  it('defers an earlier turn agent group that completes in the current turn', () => {
    vi.useFakeTimers();
    const firstActiveAgent = agentMsg('agent-1');
    const secondActiveAgent = agentMsg('agent-2');
    firstActiveAgent.tools[0]!.status = 'pending';
    secondActiveAgent.tools[0]!.status = 'pending';
    const c = mount(
      [
        userMsg('u1'),
        firstActiveAgent,
        secondActiveAgent,
        asstMsg('u1-summary'),
        userMsg('u2'),
        thinkingMsg('waiting'),
      ],
      undefined,
      { isResponding: true },
    );
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    const completedMessages = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('u1-summary'),
      userMsg('u2'),
      thinkingMsg('waiting'),
      backgroundNotificationMsg('bg1', 'call-agent-1'),
      backgroundNotificationMsg('bg2', 'call-agent-2'),
    ];

    rerenderMessages(c, completedMessages, { isResponding: true });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    act(() => vi.advanceTimersByTime(3_000));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    rerenderMessages(c, [...completedMessages, asstMsg('u2-summary')]);
    act(() => vi.advanceTimersByTime(1_500));
    expect(parallelAgentsSummary(c)).toBeNull();
  });

  // 【補足】待っている通知を持つグループだけを延期し、他のグループは通常どおり折りたたむこと。
  it('defers only the group that owns the awaited agent notification', () => {
    vi.useFakeTimers();
    const agentA1 = describedAgentMsg('agent-a1', 'group A task');
    const agentA2 = describedAgentMsg('agent-a2', 'group A task');
    const agentB1 = describedAgentMsg('agent-b1', 'group B task');
    const agentB2 = describedAgentMsg('agent-b2', 'group B task');
    agentA1.tools[0]!.status = 'pending';
    agentA2.tools[0]!.status = 'pending';
    agentB1.tools[0]!.status = 'pending';
    agentB2.tools[0]!.status = 'pending';
    const c = mount([
      userMsg('u1'),
      agentA1,
      agentA2,
      asstMsg('narration'),
      agentB1,
      agentB2,
    ]);

    const summaries = () =>
      Array.from(c.querySelectorAll('button')).filter((button) =>
        button.textContent?.includes('Parallel agents'),
      );
    expect(summaries()).toHaveLength(2);
    expect(
      summaries().every((b) => b.getAttribute('aria-expanded') === 'true'),
    ).toBe(true);

    rerenderMessages(c, [
      userMsg('u1'),
      describedAgentMsg('agent-a1', 'group A task'),
      describedAgentMsg('agent-a2', 'group A task'),
      asstMsg('narration'),
      describedAgentMsg('agent-b1', 'group B task'),
      describedAgentMsg('agent-b2', 'group B task'),
      backgroundNotificationMsg('bg-a1', 'call-agent-a1'),
      backgroundNotificationMsg('bg-a2', 'call-agent-a2'),
    ]);

    // Past group B's 1500ms collapse plus its 180ms exit; group A stays
    // deferred while the turn awaits its summary.
    // 日本語
    // グループ B の 1500ms の折りたたみと 180ms の退出アニメーションを過ぎた時点。
    // ターンが要約を待っている間、グループ A は延期されたまま。
    act(() => vi.advanceTimersByTime(1_680));
    expect(c.textContent).toContain('group A task');
    expect(c.textContent).not.toContain('group B task');
    expect(summaries().map((b) => b.getAttribute('aria-expanded'))).toEqual([
      'false',
      'true',
    ]);
  });

  // 【補足】応答がエージェント要約を待っている間も、延期されるのは通知の持ち主グループだけであること。
  it('defers only the owner group while the response awaits the agent summary', () => {
    vi.useFakeTimers();
    const agentA1 = describedAgentMsg('agent-a1', 'group A task');
    const agentA2 = describedAgentMsg('agent-a2', 'group A task');
    const agentB1 = describedAgentMsg('agent-b1', 'group B task');
    const agentB2 = describedAgentMsg('agent-b2', 'group B task');
    agentA1.tools[0]!.status = 'pending';
    agentA2.tools[0]!.status = 'pending';
    agentB1.tools[0]!.status = 'pending';
    agentB2.tools[0]!.status = 'pending';
    const c = mount(
      [userMsg('u1'), agentA1, agentA2, asstMsg('narration'), agentB1, agentB2],
      undefined,
      { isResponding: true },
    );
    const summaries = () =>
      Array.from(c.querySelectorAll('button')).filter((button) =>
        button.textContent?.includes('Parallel agents'),
      );
    expect(summaries()).toHaveLength(2);

    const completedMessages = [
      userMsg('u1'),
      describedAgentMsg('agent-a1', 'group A task'),
      describedAgentMsg('agent-a2', 'group A task'),
      asstMsg('narration'),
      describedAgentMsg('agent-b1', 'group B task'),
      describedAgentMsg('agent-b2', 'group B task'),
      backgroundNotificationMsg('bg-a1', 'call-agent-a1'),
      backgroundNotificationMsg('bg-a2', 'call-agent-a2'),
    ];
    rerenderMessages(c, completedMessages, { isResponding: true });

    // Past group B's 1500ms window: only the group owning the awaited
    // notification stays deferred; group B, whose completion is already on
    // screen, collapses to its summary row even while the response streams.
    // 日本語
    // グループ B の 1500ms の期間を過ぎた時点: 待っている通知を持つグループだけが延期されたまま。
    // 完了が既に画面に出ているグループ B は、応答がストリーミング中でも要約行に折りたたまれる。
    act(() => vi.advanceTimersByTime(1_680));
    expect(c.textContent).toContain('group A task');
    expect(c.textContent).not.toContain('group B task');
    expect(summaries().map((b) => b.getAttribute('aria-expanded'))).toEqual([
      'false',
      'true',
    ]);

    // Once the response ends the outcome is unchanged: the collapsed group
    // keeps its launch position while the pinned owner group renders at the
    // turn's tail.
    // 日本語
    // 応答が終わっても結果は変わらない: 折りたたまれたグループは起動した位置に留まり、
    // 固定された持ち主グループはターンの末尾に描画される。
    rerenderMessages(c, completedMessages);
    act(() => vi.advanceTimersByTime(1_680));
    expect(c.textContent).toContain('group A task');
    expect(c.textContent).not.toContain('group B task');
    expect(summaries().map((b) => b.getAttribute('aria-expanded'))).toEqual([
      'false',
      'true',
    ]);
  });

  // 【補足】応答中に monitor 通知が来ても、完了したエージェントグループは折りたたむこと。
  it('collapses a completed agent group despite a monitor notification mid-response', () => {
    vi.useFakeTimers();
    const firstAgent = agentMsg('agent-1');
    const secondAgent = agentMsg('agent-2');
    firstAgent.tools[0]!.status = 'pending';
    secondAgent.tools[0]!.status = 'pending';
    const c = mount([userMsg('u1'), firstAgent, secondAgent], undefined, {
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    const completedMessages = [
      userMsg('u1'),
      agentMsg('agent-1'),
      agentMsg('agent-2'),
      asstMsg('u1-answer'),
      monitorNotificationMsg('monitor'),
    ];

    rerenderMessages(c, completedMessages, { isResponding: true });
    // A non-agent notification does not defer the agent group: it collapses
    // as soon as the agents finish, even while the response is streaming.
    // 日本語
    // エージェント以外の通知はエージェントグループを延期しない: 応答がストリーミング中でも、
    // エージェントが終わり次第グループは折りたたまれる。
    act(() => vi.advanceTimersByTime(1_680));
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );

    rerenderMessages(c, completedMessages, { isResponding: false });
    act(() => vi.advanceTimersByTime(1_500));
    // No exit sequence re-runs for an already-collapsed group, and the turn
    // stays open for the monitor notification's reply, so the summary row
    // remains in place.
    // 日本語
    // 既に折りたたまれたグループで退出シーケンスが再実行されることはなく、ターンは
    // monitor 通知への返答のために開いたままなので、要約行はその場に残る。
    expect(c.querySelector('[data-agent-collapse-exit="true"]')).toBeNull();
    expect(parallelAgentsSummary(c)?.hasAttribute('aria-disabled')).toBe(false);
  });

  // 【補足】キャンセル時のシステム行が持つ経過時間 elapsedMs が妥当な数値ならそれを
  // 「Processed 〜」の表示に使い、文字列・負数・NaN・Infinity など不正な値なら
  // タイムスタンプ差（15000-1000=14 秒）にフォールバックすること。
  it.each([
    [7069, '8s'],
    [59999, '1m 0s'],
    [60000, '1m 0s'],
    [60001, '1m 1s'],
    [397000, '6m 37s'],
    [0, '0s'],
    ['1000', '14s'],
    [-1, '14s'],
    [NaN, '14s'],
    [Infinity, '14s'],
  ] as const)(
    'uses valid cancellation duration %s for the processed summary',
    (elapsedMs, expected) => {
      const c = mount([
        { ...userMsg('u1'), timestamp: 1_000 },
        {
          id: 't1',
          role: 'thinking',
          content: 'thinking before cancel',
          timestamp: 2_000,
        },
        { ...asstMsg('a1'), timestamp: 3_000 },
        { ...systemMsg('c1'), timestamp: 15_000, data: { elapsedMs } },
      ]);
      expect(c.textContent).toContain(`Processed ${expected}`);
    },
  );

  // 【補足】ここからはターンの計測値（経過時間・トークン使用量）とフッター表示の検証。
  // 折りたたみ行に計測値が表示されること。
  it('renders collapse metrics in the standalone turn row', () => {
    const c = mount([
      { ...userMsg('u1'), timestamp: 1_000 },
      { ...toolMsg('g1'), timestamp: 2_000 },
      {
        id: 't1',
        role: 'thinking',
        content: 'checking the tool result',
        timestamp: 2_500,
      },
      {
        ...asstMsg('a1'),
        timestamp: 13_400,
        usage: { inputTokens: 3100, outputTokens: 5100, cachedTokens: 2800 },
      },
    ]);
    const text = c.textContent ?? '';
    expect(text).toContain('Processed');
    expect(text).toContain('13s');
    expect(text).toContain('↑3.1k (2.8k cached, 90%) ↓5.1k');
    expect(text).toContain('1 tool call');
    expect(text).toContain('1 thought');
    expect(text).not.toContain('1 step');
    expect(text.indexOf('↓5.1k')).toBeLessThan(text.indexOf('1 tool call'));
  });

  // 【補足】処理中の行にサブエージェントの最終的な使用量も含めること。
  it('includes final subagent usage in the processing row', () => {
    const agent = agentMsg('summary-agent');
    agent.tools[0]!.rawOutput = {
      type: 'task_execution',
      status: 'completed',
      executionSummary: { inputTokens: 1000, outputTokens: 200 },
    };
    const c = mount(
      [
        userMsg('u1'),
        agent,
        { ...asstMsg('a1'), usage: { inputTokens: 2000, outputTokens: 300 } },
      ],
      undefined,
      { isResponding: true },
    );
    expect(c.textContent).toContain('Processing');
    expect(c.textContent).toContain('↑3.0k ↓500');
  });

  // 【補足】トランスクリプト全体の使用量に既に含まれている場合、ツール要約の使用量を二重加算しないこと。
  it('does not add tool summary usage when full transcript usage includes it', () => {
    const agent = agentMsg('nested');
    agent.tools[0]!.rawOutput = {
      executionSummary: { inputTokens: 100, outputTokens: 20 },
    };
    const c = mount(
      [
        userMsg('u1'),
        agent,
        {
          ...asstMsg('a1'),
          usage: { inputTokens: 100, outputTokens: 20 },
        },
      ],
      undefined,
      { includeSubagentToolUsageInMetrics: false },
    );

    expect(c.textContent).toContain('↑100 ↓20');
    expect(c.textContent).not.toContain('↑200 ↓40');
  });

  // 【補足】途中ステップの無いターンは、トグル無しで計測値だけを表示すること。
  it('renders step-less metrics without a toggle', () => {
    const c = mount([
      { ...userMsg('u1'), timestamp: 1_000 },
      {
        ...asstMsg('a1'),
        timestamp: 1_900,
        usage: { inputTokens: 1200, outputTokens: 45 },
      },
    ]);
    const text = c.textContent ?? '';
    expect(queryToggle(c, 'u1')).toBeNull();
    expect(text).toContain('Processed 1s');
    expect(text).toContain('↑1.2k ↓45');
    expect(text).not.toContain('step');
  });

  // 【補足】トグルが無く経過時間しか無い完了ターンでは、計測値を表示しないこと。
  it('omits elapsed-only completed metrics when there is no toggle', () => {
    const c = mount([
      { ...userMsg('u1'), timestamp: 1_000 },
      { ...asstMsg('a1'), timestamp: 13_400 },
    ]);
    const text = c.textContent ?? '';
    expect(queryToggle(c, 'u1')).toBeNull();
    expect(text).not.toContain('Processed');
    expect(text).not.toContain('13s');
  });

  // 【補足】カスタマイズの renderAssistantTurnFooter が、完了ターンの最終回答に描画されること。
  it('renders custom footer on the completed turn final assistant message', () => {
    const renderAssistantTurnFooter = vi.fn(({ turnId, message }) => (
      <span data-testid="assistant-turn-footer">
        {turnId}:{message.id}:{message.content}
      </span>
    ));

    const c = mount([userMsg('u1'), toolMsg('g1'), asstMsg('a1')], undefined, {
      customization: { renderAssistantTurnFooter },
    });

    expect(renderAssistantTurnFooter).toHaveBeenCalledWith({
      turnId: 'u1',
      message: {
        id: 'a1',
        content: 'answer',
        isStreaming: undefined,
        timestamp: undefined,
      },
    });
    expect(
      c.querySelector('[data-testid="assistant-turn-footer"]')?.textContent,
    ).toBe('u1:a1:answer');
  });

  // 【補足】常時表示のフッターは最新の完了ターンだけに付き、次のプロンプトで解除されること。
  it('keeps only the newest completed turn footer visible and releases it on the next prompt', () => {
    const messages = [
      userMsg('u1'),
      asstMsg('a1'),
      userMsg('u2'),
      asstMsg('a2'),
    ];
    const c = mount(messages);
    c.querySelector<HTMLElement>('[data-web-shell-message-list]')!.scrollTo =
      vi.fn();
    const visible = (id: string) =>
      c
        .querySelector(`[data-testid="msg-${id}"]`)
        ?.getAttribute('data-footer-visible');
    expect(visible('a1')).toBe('false');
    expect(visible('a2')).toBe('true');
    rerenderMessages(c, [...messages, userShellMsg('shell')]);
    expect(visible('a2')).toBe('true');
    rerenderMessages(c, [...messages, userMsg('u3')], { isResponding: true });
    expect(visible('a2')).toBe('false');
    rerenderMessages(c, [...messages, userMsg('u3'), asstMsg('a3')]);
    expect(visible('a2')).toBe('false');
    expect(visible('a3')).toBe('true');
  });

  // 【補足】各ターンのフッターには、そのターン自身の id 情報が渡ること。
  it('maps each completed turn footer to its own turn id', () => {
    const renderAssistantTurnFooter = vi.fn(({ turnId, message }) => (
      <span data-testid={`assistant-turn-footer-${message.id}`}>
        {turnId}:{message.id}
      </span>
    ));

    const c = mount(
      [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2')],
      undefined,
      {
        customization: { renderAssistantTurnFooter },
      },
    );

    expect(renderAssistantTurnFooter).toHaveBeenCalledTimes(2);
    expect(renderAssistantTurnFooter.mock.calls.map(([info]) => info)).toEqual([
      {
        turnId: 'u1',
        message: {
          id: 'a1',
          content: 'answer',
          isStreaming: undefined,
          timestamp: undefined,
        },
      },
      {
        turnId: 'u2',
        message: {
          id: 'a2',
          content: 'answer',
          isStreaming: undefined,
          timestamp: undefined,
        },
      },
    ]);
    expect(
      c.querySelector('[data-testid="assistant-turn-footer-a1"]')?.textContent,
    ).toBe('u1:a1');
    expect(
      c.querySelector('[data-testid="assistant-turn-footer-a2"]')?.textContent,
    ).toBe('u2:a2');
  });

  // 【補足】ストリーミング中のターンにはカスタムフッターを出さないこと。
  it('does not render the custom assistant footer for the active streaming turn', () => {
    const renderAssistantTurnFooter = vi.fn(() => (
      <span data-testid="assistant-turn-footer">footer</span>
    ));

    const c = mount(
      [userMsg('u1'), { ...asstMsg('a1'), isStreaming: true }],
      undefined,
      {
        isResponding: true,
        customization: { renderAssistantTurnFooter },
      },
    );

    expect(renderAssistantTurnFooter).not.toHaveBeenCalled();
    expect(c.querySelector('[data-testid="assistant-turn-footer"]')).toBeNull();
  });

  // 【補足】最終回答が無いターンにはカスタムフッターを出さないこと。
  it('does not render the custom assistant footer when a turn has no final assistant message', () => {
    const renderAssistantTurnFooter = vi.fn(() => (
      <span data-testid="assistant-turn-footer">footer</span>
    ));

    const c = mount([userMsg('u1'), systemMsg('s1')], undefined, {
      customization: { renderAssistantTurnFooter },
    });

    expect(renderAssistantTurnFooter).not.toHaveBeenCalled();
    expect(c.querySelector('[data-testid="assistant-turn-footer"]')).toBeNull();
  });

  // 【補足】実行中の（ステップの無い）ターンでは、経過時間をリアルタイム表示すること。
  it('shows live elapsed time for a running step-less turn', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const c = mount([{ ...userMsg('u1'), timestamp: 7_600 }], undefined, {
      isResponding: true,
    });
    expect(queryToggle(c, 'u1')).toBeNull();
    expect(c.textContent).toContain('Processing 3s');
  });

  // 【補足】実行中は、ストリーミング中の思考もツール要約にまとめること。
  it('folds streaming thinking into the tool summary while it runs', () => {
    const c = mount(
      [
        userMsg('u1'),
        { ...thinkingMsg('t1'), isStreaming: true },
        toolMsg('g1'),
      ],
      undefined,
      { isResponding: true, compactMode: true },
    );
    // Streaming thinking merges into the group like a running tool.
    // ストリーミング中の思考は、実行中のツールと同じようにグループへ合流する。
    expect(
      c
        .querySelector('[data-testid="msg-summary-t1"]')
        ?.getAttribute('data-tool-ids'),
    ).toBe('call-g1');
    expect(c.querySelector('[data-testid="msg-g1"]')).toBeNull();
  });

  // 【補足】compact モードでは、完了した思考も隣のツールと 1 つの要約にまとめること。
  it('folds completed thinking into the merged tool summary in compact mode', () => {
    const c = mount(
      [userMsg('u1'), thinkingMsg('t1'), toolMsg('g1'), asstMsg('a1')],
      undefined,
      { isResponding: true, compactMode: true },
    );
    // The thinking and the adjacent tool collapse into one group carrying
    // the tool; the standalone thinking row is gone.
    // 日本語
    // 思考と隣のツールは、ツールを含む 1 つのグループに畳まれる。
    // 独立した思考の行は無くなる。
    expect(
      c
        .querySelector('[data-testid="msg-summary-t1"]')
        ?.getAttribute('data-tool-ids'),
    ).toBe('call-g1');
    expect(c.querySelector('[data-testid="msg-g1"]')).toBeNull();
  });

  // 【補足】隣にツールが無い完了した思考は、まとめずに単独行で残すこと。
  it('does not fold completed thinking without adjacent tools', () => {
    const c = mount(
      [userMsg('u1'), thinkingMsg('t1'), asstMsg('a1')],
      undefined,
      { isResponding: true, compactMode: true },
    );
    // No adjacent tool group: the thinking stays a standalone row.
    // 隣接するツールグループが無い: 思考は独立した行のまま残る。
    expect(c.querySelector('[data-testid="msg-t1"]')).not.toBeNull();
  });

  // 【補足】トグルを 2 回押すと、途中ステップが表示されてから再び隠れること。
  it('toggle round-trip reveals then re-hides the step', () => {
    const c = mount([userMsg('u1'), toolMsg('g1'), asstMsg('a1')]);
    click(toggle(c, 'u1'));
    expect(has(c, 'g1')).toBe(true);
    expect(isCollapsed(c, 'g1')).toBe(false);
    expect(toggleRow(c, 'u1').getAttribute('aria-expanded')).toBe('true');
    click(toggle(c, 'u1'));
    expect(isCollapsed(c, 'g1')).toBe(true);
  });

  // 【補足】カスタマイズの overscan（画面外に余分に描画する行数）が未指定なら既定 15、
  // 指定があればその値が仮想スクロールへ渡されること。
  it.each([
    [undefined, 15],
    [0, 0],
    [6, 6],
  ])('uses overscan %s as %s virtual rows', (overscan, expected) => {
    mount(simpleTurns(110), undefined, { customization: { overscan } });
    expect(virtualizerTestState.overscan).toHaveBeenLastCalledWith(expected);
  });

  // 【補足】仮想スクロール時、高さ確保用の sizer 要素と行幅の CSS クラスが付くこと。
  it('renders virtual scroll rows with sizer and row width classes', () => {
    const c = mount(simpleTurns(110));

    expect(c.querySelector(`.${styles.virtualSizer}`)).not.toBeNull();
    expect(c.querySelectorAll(`.${styles.virtualRow}`).length).toBeGreaterThan(
      0,
    );
  });

  // 【補足】ここからはセッションタイムライン（左余白に並ぶ、各ターンへ飛ぶためのマーカー列）の検証。
  // タイムラインを表示してもターンが展開されないこと。
  it('renders the session timeline in the left gutter without expanding turns', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const c = mount([
      userMsg('u1'),
      thinkingMsg('think1'),
      asstMsg('mid1'),
      toolMsg('g1'),
      planMsg('plan1'),
      asstMsg('a1'),
      userMsg('u2'),
      asstMsg('a2'),
      userMsg('u3'),
      asstMsg('a3'),
      userMsg('u4'),
      asstMsg('a4'),
    ]);
    await nextFrame();

    const timeline = c.querySelector('[data-testid="session-timeline"]');
    expect(timeline).not.toBeNull();
    const entries = Array.from(
      c.querySelectorAll('[data-testid="session-timeline-entry"]'),
    );
    expect(entries.map((entry) => entry.getAttribute('data-turn-id'))).toEqual([
      'u1',
      'u2',
      'u3',
      'u4',
    ]);
    expect(entries[0]?.getAttribute('data-node-kinds')).toBe(
      'thought,commentary,tool,plan',
    );
    expect(
      document.querySelectorAll('[data-testid="session-timeline-detail"]'),
    ).toHaveLength(0);
    const buttons = Array.from(
      c.querySelectorAll<HTMLButtonElement>(
        '[data-testid="session-timeline-entry"] button',
      ),
    );
    expect(buttons[0]?.getAttribute('aria-label')).toBe(
      'Turn 1: q. Current turn',
    );
    expect(c.querySelector('button')).toBe(buttons[0]);
    expect(buttons[0]?.hasAttribute('title')).toBe(false);
    expect(entries[0]?.getAttribute('data-in-current-range')).toBe('true');
    expect(entries[1]?.getAttribute('data-in-current-range')).toBe('true');
    expect(
      c.querySelector('[data-testid="session-timeline-range"]'),
    ).toBeNull();
    expect(isCollapsed(c, 'g1')).toBe(true);
    expect(c.querySelector('[data-testid="turn-timeline-row"]')).toBeNull();
    rectSpy.mockRestore();
  });

  // 【補足】長いタイムラインはスクロール可能で、先頭エントリの選択状態が保たれること。
  it('keeps a long session timeline scrollable and preserves first-entry selection', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const offsetTopSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetTop', 'get')
      .mockImplementation(function (this: HTMLElement) {
        const index = this.getAttribute('data-timeline-index');
        return index === null ? 0 : 240 + Number(index) * 60;
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-timeline-index') ? 3 : 0;
      });
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('data-testid') === 'session-timeline-viewport'
          ? 220
          : 0;
      });
    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('data-testid') === 'session-timeline-viewport'
          ? 5200
          : 0;
      });
    const scrollIntoView = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(() => {});

    try {
      const c = mount(simpleTurns(80));
      await nextFrame();

      const viewport = c.querySelector<HTMLElement>(
        '[data-testid="session-timeline-viewport"]',
      );
      expect(viewport).not.toBeNull();
      expect(viewport!.scrollTop).toBeGreaterThan(0);
      const entries = Array.from(
        c.querySelectorAll('[data-testid="session-timeline-entry"]'),
      );
      expect(entries).toHaveLength(80);
      expect(entries[0]?.getAttribute('data-turn-id')).toBe('u1');
      expect(entries[0]?.getAttribute('data-timeline-index')).toBe('0');
      expect(entries[79]?.getAttribute('data-turn-id')).toBe('u80');
      expect(entries[79]?.getAttribute('data-timeline-index')).toBe('79');
      expect(
        entries[0]?.closest('[data-testid="session-timeline-viewport"]'),
      ).toBe(viewport);

      click(entries[0]!.querySelector('button')!);

      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    } finally {
      scrollIntoView.mockRestore();
      scrollHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      offsetTopSpy.mockRestore();
      rectSpy.mockRestore();
    }
  });

  // 【補足】タイムラインの詳細はタイムラインの外、body 直下に 1 つのツールチップとして描画すること
  // （親の overflow で切れないようにするため）。
  it('renders timeline details as one body-level tooltip outside the timeline stack', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const c = mount(simpleTurns(4));
    await nextFrame();

    const firstEntryButton = c.querySelector<HTMLButtonElement>(
      '[data-turn-id="u1"] button',
    );
    expect(firstEntryButton).not.toBeNull();
    focusIn(firstEntryButton!);

    const detail = document.querySelector(
      '[data-testid="session-timeline-detail"]',
    );
    expect(detail).not.toBeNull();
    expect(detail?.getAttribute('data-detail')).toBe('answer');
    expect(
      detail?.closest('[data-testid="session-timeline-viewport"]'),
    ).toBeNull();
    expect(detail?.closest('[data-testid="session-timeline"]')).toBeNull();
    expect(detail?.parentElement).toBe(document.body);
    expect(c.contains(detail!)).toBe(false);
    expect(detail?.id).toBe('session-timeline-detail-tooltip');
    expect(firstEntryButton?.getAttribute('aria-describedby')).toBe(
      'session-timeline-detail-tooltip',
    );

    focusOut(firstEntryButton!);

    expect(
      document.querySelector('[data-testid="session-timeline-detail"]'),
    ).toBeNull();
    expect(firstEntryButton?.hasAttribute('aria-describedby')).toBe(false);
    rectSpy.mockRestore();
  });

  // 【補足】詳細ツールチップが画面端からはみ出さないよう位置を制限（clamp）すること。
  it('clamps timeline details to the viewport edge', async () => {
    const originalInnerHeight = window.innerHeight;
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    let detailRect = rect(240, 50, -5, 80);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('data-testid') === 'session-timeline-detail') {
          return detailRect;
        }
        const item = this.closest('[data-testid="session-timeline-entry"]');
        if (item) return rect(58, 16, 20, 12);
        if (this.hasAttribute('data-web-shell-message-row')) {
          return rect(1072, 600, 0, 64);
        }
        return rect(1200, 600, 0);
      });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: 100,
    });
    const c = mount(simpleTurns(4));
    await nextFrame();

    try {
      const firstEntryButton = c.querySelector<HTMLButtonElement>(
        '[data-turn-id="u1"] button',
      );
      expect(firstEntryButton).not.toBeNull();
      focusIn(firstEntryButton!);

      let detail = document.querySelector<HTMLElement>(
        '[data-testid="session-timeline-detail"]',
      );
      expect(detail?.style.top).toBe('45px');
      expect(detail?.style.left).toBe('48px');

      focusOut(firstEntryButton!);
      detailRect = rect(240, 100, 30, 80);
      focusIn(firstEntryButton!);

      detail = document.querySelector<HTMLElement>(
        '[data-testid="session-timeline-detail"]',
      );
      expect(detail?.style.top).toBe('-14px');
    } finally {
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        value: originalInnerHeight,
      });
      rectSpy.mockRestore();
    }
  });

  // 【補足】現在ターンへの中央寄せ（自動スクロール）中は詳細を残し、ユーザーのスクロールでは隠すこと。
  it('keeps timeline details during current-turn centering but hides them on user scroll', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const offsetTopSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetTop', 'get')
      .mockImplementation(function (this: HTMLElement) {
        const index = this.getAttribute('data-timeline-index');
        return index === null ? 0 : 240 + Number(index) * 60;
      });
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-timeline-index') ? 3 : 0;
      });
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('data-testid') === 'session-timeline-viewport'
          ? 220
          : 0;
      });
    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('data-testid') === 'session-timeline-viewport'
          ? 1200
          : 0;
      });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    try {
      renderInto(root, simpleTurns(3));
      await nextFrame();

      renderInto(root, simpleTurns(80));
      const viewport = container.querySelector<HTMLElement>(
        '[data-testid="session-timeline-viewport"]',
      );
      expect(viewport).not.toBeNull();
      expect(viewport!.scrollTop).toBeGreaterThan(0);

      const currentButton = container.querySelector<HTMLButtonElement>(
        '[data-turn-id="u80"] button',
      );
      expect(currentButton).not.toBeNull();
      focusIn(currentButton!);
      expect(
        document.querySelector('[data-testid="session-timeline-detail"]'),
      ).not.toBeNull();

      act(() =>
        viewport!.dispatchEvent(new Event('scroll', { bubbles: true })),
      );
      expect(
        document.querySelector('[data-testid="session-timeline-detail"]'),
      ).not.toBeNull();

      await nextFrame();
      act(() =>
        viewport!.dispatchEvent(new Event('scroll', { bubbles: true })),
      );
      expect(
        document.querySelector('[data-testid="session-timeline-detail"]'),
      ).toBeNull();
    } finally {
      scrollHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      offsetTopSpy.mockRestore();
      rectSpy.mockRestore();
    }
  });

  // 【補足】フォーカス中のマーカーが見えなくなったら詳細を隠すこと。
  it('hides timeline details when the focused marker moves out of view', async () => {
    let markerOffset = 0;
    const rect = (
      width: number,
      height: number,
      top: number,
      left = 0,
    ): DOMRect => ({
      width,
      height,
      top,
      right: left + width,
      bottom: top + height,
      left,
      x: left,
      y: top,
      toJSON: () => ({}),
    });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('data-testid') === 'session-timeline-viewport') {
          return rect(70, 220, 0);
        }
        const item = this.closest('[data-testid="session-timeline-entry"]');
        if (item) {
          const index = Number(item.getAttribute('data-timeline-index'));
          return rect(58, 16, 40 + index * 60 - markerOffset);
        }
        if (this.hasAttribute('data-web-shell-message-row')) {
          return rect(1072, 600, 0, 64);
        }
        return rect(1200, 600, 0);
      });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    try {
      renderInto(root, simpleTurns(4));
      await nextFrame();

      const focusedButton = container.querySelector<HTMLButtonElement>(
        '[data-turn-id="u2"] button',
      );
      expect(focusedButton).not.toBeNull();
      focusIn(focusedButton!);
      expect(
        document.querySelector('[data-testid="session-timeline-detail"]'),
      ).not.toBeNull();

      markerOffset = 700;
      act(() => window.dispatchEvent(new Event('resize')));

      expect(
        document.querySelector('[data-testid="session-timeline-detail"]'),
      ).toBeNull();
      expect(
        container
          .querySelector<HTMLButtonElement>('[data-turn-id="u2"] button')
          ?.hasAttribute('aria-describedby'),
      ).toBe(false);
    } finally {
      rectSpy.mockRestore();
    }
  });

  // 【補足】フォーカス移動によるタイムラインのスクロールでは詳細を残すこと。
  it('keeps timeline details when focus scrolls the timeline viewport', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const c = mount(simpleTurns(4));
    await nextFrame();

    const firstEntryButton = c.querySelector<HTMLButtonElement>(
      '[data-turn-id="u1"] button',
    );
    const viewport = c.querySelector<HTMLElement>(
      '[data-testid="session-timeline-viewport"]',
    );
    expect(firstEntryButton).not.toBeNull();
    expect(viewport).not.toBeNull();
    focusIn(firstEntryButton!);
    expect(
      document.querySelector('[data-testid="session-timeline-detail"]'),
    ).not.toBeNull();

    act(() => viewport!.dispatchEvent(new Event('scroll', { bubbles: true })));

    expect(
      document.querySelector('[data-testid="session-timeline-detail"]'),
    ).not.toBeNull();
    expect(firstEntryButton?.hasAttribute('aria-describedby')).toBe(true);
    rectSpy.mockRestore();
  });

  // 【補足】ユーザーがタイムライン自体をスクロールしたら詳細を隠すこと。
  it('hides timeline details when the user scrolls the timeline viewport', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const c = mount(simpleTurns(4));
    await nextFrame();

    const firstEntryButton = c.querySelector<HTMLButtonElement>(
      '[data-turn-id="u1"] button',
    );
    const viewport = c.querySelector<HTMLElement>(
      '[data-testid="session-timeline-viewport"]',
    );
    expect(firstEntryButton).not.toBeNull();
    expect(viewport).not.toBeNull();
    focusIn(firstEntryButton!);
    expect(
      document.querySelector('[data-testid="session-timeline-detail"]'),
    ).not.toBeNull();

    await nextFrame();
    act(() => viewport!.dispatchEvent(new Event('scroll', { bubbles: true })));

    expect(
      document.querySelector('[data-testid="session-timeline-detail"]'),
    ).toBeNull();
    expect(firstEntryButton?.hasAttribute('aria-describedby')).toBe(false);
    rectSpy.mockRestore();
  });

  // 【補足】スケジュール実行タスク由来のターンには専用マーカーを表示すること。
  it('renders scheduled task marker when source is present', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const c = mount([
      // Source propagation is owned by the metadata adapter PR; this test covers
      // the timeline rendering contract once that source is present.
      // 日本語
      // source（由来情報）の受け渡しはメタデータアダプター側の PR の担当。このテストは、
      // その source が存在する場合のタイムライン描画の約束事（contract）を検証する。
      { ...userMsg('u1'), source: 'cron', content: 'scheduled tracking task' },
      asstMsg('a1'),
      userMsg('u2'),
      asstMsg('a2'),
      userMsg('u3'),
      asstMsg('a3'),
      userMsg('u4'),
      asstMsg('a4'),
    ]);
    await nextFrame();

    const scheduledButton = c.querySelector<HTMLButtonElement>(
      '[data-turn-id="u1"] button',
    );
    expect(scheduledButton).not.toBeNull();
    focusIn(scheduledButton!);

    const scheduledDetail = document.querySelector(
      '[data-testid="session-timeline-detail"]',
    );
    expect(scheduledDetail?.getAttribute('data-scheduled-task')).toBe('true');
    expect(
      scheduledDetail?.querySelector(`.${styles.sessionTimelineDetailsIcon}`),
    ).not.toBeNull();
    expect(scheduledDetail?.textContent).toContain('scheduled tracking task');
    rectSpy.mockRestore();
  });

  // 【補足】ターンが 4 つ未満ならタイムラインを表示しないこと。
  it('hides the session timeline until there are at least four turns', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const c = mount(simpleTurns(3));
    await nextFrame();

    expect(c.querySelector('[data-testid="session-timeline"]')).toBeNull();
    rectSpy.mockRestore();
  });

  // 【補足】タイムラインのエントリをクリックすると、そのターンへジャンプすること。
  it('clicks a session timeline entry to jump to its turn', async () => {
    const rectSpy = mockMessageListWidth(1200);
    const scrollIntoView = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(() => {});
    const c = mount(simpleTurns(4));
    await nextFrame();

    const secondEntryButton = c.querySelector<HTMLButtonElement>(
      '[data-turn-id="u2"] button',
    );
    expect(secondEntryButton).not.toBeNull();
    act(() => {
      secondEntryButton?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    await nextFrame();

    const targetMessage = c.querySelector('[data-testid="msg-u2"]');
    expect(targetMessage?.getAttribute('data-locate-flashing')).toBe('true');
    expect(targetMessage?.closest('[data-index]')?.className).not.toMatch(
      /flash/i,
    );
    scrollIntoView.mockRestore();
    rectSpy.mockRestore();
  });

  // 【補足】並列エージェントのグループ内のツールへジャンプしたとき、行内の該当箇所をハイライトすること。
  it('flashes grouped parallel agents inside the row when locating a tool', async () => {
    const scrollIntoView = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(() => {});
    const ref = createRef<MessageListHandle>();
    const c = mount(
      [userMsg('u1'), agentMsg('g1'), agentMsg('g2'), asstMsg('a1')],
      ref,
    );

    let found = false;
    act(() => {
      found = ref.current!.scrollToMessage('g1', 'call-g1');
    });
    await nextFrame();

    expect(found).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    const parallelAgents = parallelAgentsSummary(c);
    expect(parallelAgents?.closest(`.${flashStyles.flash}`)).not.toBeNull();
    expect(parallelAgents?.closest('[data-index]')?.className).not.toMatch(
      /flash/i,
    );
    scrollIntoView.mockRestore();
  });

  // 【補足】本文幅が最小値未満ならタイムラインを隠すこと（mockMessageListWidth で幅を模擬）。
  it('hides the session timeline below the minimum content width', async () => {
    const rectSpy = mockMessageListWidth(560);

    const c = mount(simpleTurns(4));
    await nextFrame();

    expect(c.querySelector('[data-testid="session-timeline"]')).toBeNull();
    rectSpy.mockRestore();
  });

  // 【補足】本文幅が最小値以上ならタイムラインを表示すること。
  it('shows the session timeline above the minimum content width', async () => {
    const rectSpy = mockMessageListWidth(700);

    const c = mount(simpleTurns(4));
    await nextFrame();

    expect(c.querySelector('[data-testid="session-timeline"]')).not.toBeNull();
    rectSpy.mockRestore();
  });

  // 【補足】トランスクリプトの変更が何度起きても、ナビゲーション用の計測は 1 フレーム 1 回にまとめること（性能対策）。
  it('coalesces transcript mutations into one navigation measurement per frame', async () => {
    const rectSpy = mockMessageListWidth(700);
    const measure = rectSpy.getMockImplementation()!;
    const reads: HTMLElement[] = [];
    rectSpy.mockImplementation(function (this: HTMLElement) {
      reads.push(this);
      return measure.call(this);
    });
    const c = mount([userMsg('u1')]);
    await nextFrame();
    const list = c.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
    reads.length = 0;

    for (let index = 0; index < 3; index++) {
      list.append(document.createElement('span'));
      await Promise.resolve();
    }
    await nextFrame();

    expect(reads.filter((element) => element === list)).toHaveLength(1);
    rectSpy.mockRestore();
  });

  // 【補足】呼び出し側が hideSessionTimeline を指定したらタイムラインを隠すこと。
  it('hides the session timeline when the caller disables it', async () => {
    const rectSpy = mockMessageListWidth(1200);

    const c = mount(simpleTurns(4), undefined, {
      hideSessionTimeline: true,
    });
    await nextFrame();

    expect(c.querySelector('[data-testid="session-timeline"]')).toBeNull();
    rectSpy.mockRestore();
  });

  // 【補足】リスト幅が 0（非表示・未レイアウト）のときはタイムラインを隠すこと。
  it('hides the session timeline when the message list has no width', async () => {
    const rectSpy = mockMessageListWidth(0);

    const c = mount(simpleTurns(4));
    await nextFrame();

    expect(c.querySelector('[data-testid="session-timeline"]')).toBeNull();
    rectSpy.mockRestore();
  });

  // 【補足】折りたたまれたターン内のメッセージへ scrollToMessage すると、そのターンが自動展開されること。
  it('scrollToMessage auto-expands the collapsed turn that holds the target', () => {
    const ref = createRef<MessageListHandle>();
    const c = mount([userMsg('u1'), toolMsg('g1'), asstMsg('a1')], ref);
    expect(isCollapsed(c, 'g1')).toBe(true);
    let found = false;
    act(() => {
      found = ref.current!.scrollToMessage('g1', 'call-g1');
    });
    expect(found).toBe(true);
    expect(has(c, 'g1')).toBe(true);
    expect(isCollapsed(c, 'g1')).toBe(false);
  });

  // 【補足】ここからはスクロール挙動（新規プロンプト時のスムーズスクロール、履歴読み込み、
  // 最下部追従、「最下部へ」ボタンの表示判定）の検証。
  // 新しいチャットプロンプトが現れたら、スムーズスクロールでそこへ移動すること。
  it('smooth-scrolls the page when a new chat prompt appears', async () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    renderInto(root, [userMsg('u1'), asstMsg('a1')]);
    renderInto(root, [userMsg('u1'), asstMsg('a1'), userMsg('u2')]);
    await nextFrame();

    expect(scrollTo).toHaveBeenCalledWith({
      top: 1200,
      behavior: 'smooth',
    });
  });

  // 【補足】初期履歴に既にユーザー発言が含まれている場合はスムーズスクロールしないこと（新着ではないため）。
  it('does not smooth-scroll when initial history already contains a user prompt', () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });

    mount([userMsg('u1'), asstMsg('a1')]);

    expect(scrollTo).not.toHaveBeenCalled();
  });

  // 【補足】トランスクリプト読み込み中はスケルトン（読み込み中の仮表示）を出すこと。
  it('shows a transcript skeleton while loading transcript', () => {
    const c = mount([], undefined, { loadingTranscript: true });

    expect(
      c.querySelector('[data-testid="message-list-loading-skeleton"]'),
    ).not.toBeNull();
    expect(c.querySelector('[role="status"]')?.textContent).toBe(
      'Session is still loading. Try again in a moment.',
    );
  });

  // 【補足】既存メッセージがあっても、読み込み中ならスケルトンを出すこと。
  it('shows the transcript skeleton while loading transcript with existing messages', () => {
    const c = mount([userMsg('u1')], undefined, {
      loadingTranscript: true,
    });

    expect(
      c.querySelector('[data-testid="message-list-loading-skeleton"]'),
    ).not.toBeNull();
  });

  // 【補足】読み込み中でなければスケルトンを出さないこと。
  it('does not show the transcript skeleton outside transcript loading', () => {
    const idle = mount([]);

    expect(
      idle.querySelector('[data-testid="message-list-loading-skeleton"]'),
    ).toBeNull();
  });

  // 【補足】最上部までスクロールしたら、古い履歴の読み込み（onLoadOlderHistory）を 1 回だけ呼ぶこと。
  it('loads earlier history once when the transcript reaches the top', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector('[data-web-shell-message-list]');
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list?.dispatchEvent(new Event('scroll'));
      list?.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
  });

  // 【補足】ホイールで勢いよく最上部に達した場合も、古い履歴を読み込むこと。
  it('loads earlier history after a fast wheel reaches the top', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    await nextFrame();
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 200,
    });

    await act(async () => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -500 }));
      list.scrollTop = 0;
      await Promise.resolve();
    });
    await nextFrame();

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
  });

  // 【補足】古い履歴を先頭に追加した後も、読者が見ていた行の位置（アンカー）が保たれること。
  // 保たないと、追加分だけ表示内容が下にずれて読んでいた場所を見失う。
  it('preserves the scroll anchor after prepending earlier history', async () => {
    let scrollHeight = 1200;
    let scrollTop = 40;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    const onLoadOlderHistory = vi.fn(async () => {
      scrollHeight = 1800;
    });
    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    scrollTop = 40;

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    await nextFrame();

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
    expect(scrollTop).toBe(640);
  });

  // 【補足】読み込み中にトランスクリプトが別物に変わったら、保留中のアンカーを捨てること。
  it('drops a pending history anchor when the transcript changes', async () => {
    resizeObserversFireOnObserve = false;
    const rectSpy = mockMessageListWidth(1000);
    let scrollHeight = 1200;
    let scrollTop = 40;
    const resolveLoads: Array<() => void> = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoads.push(resolve);
        }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });
    const render = (messages: Message[]) =>
      root.render(
        <I18nProvider language="en">
          <MessageList
            messages={messages}
            pendingApproval={null}
            hasOlderHistory
            onLoadOlderHistory={onLoadOlderHistory}
          />
        </I18nProvider>,
      );

    act(() => render([userMsg('old')]));
    const list = container.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(list, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      list.dispatchEvent(new Event('scroll'));
    });
    await Promise.resolve();
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    scrollHeight = 1300;
    act(() => render([userMsg('old'), asstMsg('streaming')]));
    await nextFrame();
    expect(scrollTop).toBe(40);

    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
    });
    await nextFrame();

    scrollHeight = 1800;
    act(() => render([userMsg('new')]));
    await nextFrame();

    expect(scrollTop).toBe(40);
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      list.dispatchEvent(new Event('scroll'));
    });
    await Promise.resolve();
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);

    await act(async () => resolveLoads[0]?.());
    await nextFrame();
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      list.dispatchEvent(new Event('scroll'));
    });
    await Promise.resolve();
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);

    await act(async () => resolveLoads[1]?.());
    await nextFrame();
    rectSpy.mockRestore();
  });

  // 【補足】仮想スクロールでアンカー行がいつまでも描画されない場合でも、ページングが詰まらず解放されること。
  it('releases pagination when a virtual anchor never mounts', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const messages = simpleTurns(110);
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });
    const render = (nextMessages: Message[]) =>
      root.render(
        <I18nProvider language="en">
          <MessageList
            messages={nextMessages}
            pendingApproval={null}
            hasOlderHistory
            onLoadOlderHistory={onLoadOlderHistory}
          />
        </I18nProvider>,
      );

    virtualizerTestState.renderItems = false;
    act(() => render(messages));
    const list = container.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    act(() => {
      list.dispatchEvent(new Event('scroll'));
    });
    for (let frame = 0; frame < 32; frame++) await nextFrame();
    expect(onLoadOlderHistory).not.toHaveBeenCalled();

    virtualizerTestState.renderItems = true;
    act(() => render([...messages]));
    await nextFrame();
    expect(
      container.querySelectorAll('[data-message-row-key]').length,
    ).toBeGreaterThan(0);
    list.scrollTop = 0;
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      list.dispatchEvent(new Event('scroll'));
    });
    await nextFrame();
    await nextFrame();

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
  });

  // 【補足】ストリーミング中の末尾だけが変わる場合の高速経路（streamed-tail fast path）でも、
  // compact の有無にかかわらず最新内容が描画されること。
  it.each([false, true])(
    'renders the latest content through the streamed-tail fast path (compact: %s)',
    (compactMode) => {
      const assistant = {
        ...asstMsg('a1'),
        content: 'first chunk',
        isStreaming: true,
        timestamp: 1_001,
      };
      const messages = [userMsg('u1'), assistant];
      const container = mount(messages, undefined, {
        isResponding: true,
        compactMode,
      });
      const getItemKey = virtualizerTestState.getItemKeys.at(-1);

      rerenderMessages(
        container,
        [
          messages[0],
          {
            ...assistant,
            content: 'first chunk plus delta',
            timestamp: 1_002,
          },
        ],
        { isResponding: true, compactMode },
      );

      expect(
        container
          .querySelector('[data-testid="msg-a1"]')
          ?.getAttribute('data-message-content'),
      ).toBe('first chunk plus delta');
      expect(virtualizerTestState.getItemKeys.at(-1)).toBe(getItemKey);
    },
  );

  // 【補足】サブエージェントの思考（parentToolCallId 付き）は、親のツール呼び出しと同じ compact グループにまとめること。
  it("folds a subagent's thought into a compact group with its parent", () => {
    const thought = (id: string, parentToolCallId?: string): Message => ({
      id,
      role: 'thinking',
      content: id,
      timestamp: 1_001,
      ...(parentToolCallId ? { parentToolCallId } : {}),
    });
    const container = mount(
      [
        userMsg('u1'),
        thought('own'),
        thought('nested', 'agent-1'),
        toolMsg('g1'),
      ],
      undefined,
      { isResponding: false, compactMode: true },
    );

    const summaryRow = container.querySelector('[data-thought-content]');
    expect(summaryRow?.getAttribute('data-thought-content')).toBe('own|nested');
    expect(summaryRow?.getAttribute('data-thought-parents')).toBe('|agent-1');
  });

  // 【補足】展開中のストリーミング思考は、次のツールが始まったら内容が正しく書き換わること。
  it('rewrites an expanded streaming thought when the next tool starts', async () => {
    messageItemTestState.renderActualToolGroup = true;
    const ask = vi.fn(async () => ({
      status: 'answered' as const,
      props: { text: 'Rewritten thought' },
    }));
    const asker = new ModRowAsker(ask);
    const streaming = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        { type: 'user.text.delta', text: 'Question' },
        {
          type: 'tool.update',
          toolCallId: 'first',
          toolName: 'ReadFile',
          status: 'completed',
        },
        {
          type: 'tool.update',
          toolCallId: 'second',
          toolName: 'Glob',
          status: 'completed',
        },
        { type: 'thought.text.delta', text: 'Original thought' },
      ],
    );
    const settled = reduceDaemonTranscriptEvents(streaming, [
      {
        type: 'tool.update',
        toolCallId: 'next',
        toolName: 'ReadFile',
        status: 'in_progress',
      },
    ]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({
      root,
      container,
      transcriptRenderMode: 'interactive',
      compactMode: true,
    });
    const render = async (state: typeof streaming) => {
      const messages = transcriptBlocksToDaemonMessages(state.blocks);
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ModRowAskerContext.Provider value={asker}>
              <ModRowsProvider messages={messages}>
                <CompactModeContext.Provider value={true}>
                  <MessageList
                    messages={messages}
                    pendingApproval={null}
                    isResponding
                  />
                </CompactModeContext.Provider>
              </ModRowsProvider>
            </ModRowAskerContext.Provider>
          </I18nProvider>,
        );
      });
    };
    await render(streaming);
    const summary = container.querySelector<HTMLElement>(
      '[data-message-row-key^="msg:summary-"]',
    )!;
    act(() => summary.querySelector('button')!.click());
    const thoughtHeader = () =>
      summary.querySelector<HTMLButtonElement>(
        '[data-testid="compact-thinking-summary"]',
      )!;
    const openThought = thoughtHeader();
    act(() => openThought.click());
    expect(thoughtHeader().getAttribute('aria-expanded')).toBe('true');
    expect(summary.textContent).toContain('Original thought');
    expect(ask).not.toHaveBeenCalled();

    await render(settled);

    const nextTool = summary.querySelector(
      '[data-transcript-tool-call-id="next"]',
    )!;
    expect(thoughtHeader()).toBe(openThought);
    expect(thoughtHeader().getAttribute('aria-expanded')).toBe('true');
    expect(
      openThought.compareDocumentPosition(nextTool) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(ask).toHaveBeenCalledExactlyOnceWith({
      component: 'Thinking',
      props: { text: 'Original thought' },
    });
    expect(summary.textContent).toContain('Rewritten thought');
  });

  // 【補足】待機中も compact の思考末尾は高速パッチ経路で更新され、グループの tools 配列を作り直さないこと。
  it('keeps the compact thinking tail on the streamed-tail patch path while idle', () => {
    const toolGroup = toolMsg('g1');
    const thinking: Message = {
      id: 't1',
      role: 'thinking',
      content: 'plan',
      isStreaming: true,
      timestamp: 1_001,
    };
    const base: Message[] = [userMsg('u1'), toolGroup, thinking];
    const container = mount(base, undefined, {
      isResponding: false,
      compactMode: true,
    });
    const renderedBefore = messageItemTestState.toolArrays.length;
    const stableTools = messageItemTestState.toolArrays.at(-1);
    expect(stableTools).toBeDefined();

    rerenderMessages(
      container,
      [base[0]!, base[1]!, { ...thinking, content: 'plan delta' }],
      { isResponding: false },
    );
    rerenderMessages(
      container,
      [base[0]!, base[1]!, { ...thinking, content: 'plan delta two' }],
      { isResponding: false },
    );

    // A full re-merge would rebuild the aggregated group's tools array on
    // every tick; the streamed-tail patch reuses it. The idle renders settle
    // the stale streaming flag on the merged summary row's thought.
    // 日本語
    // 全体を再マージすると、ティックごとにまとめたグループの tools 配列を作り直してしまう。
    // ストリーミング末尾のパッチ経路はそれを再利用する。待機中の再描画で、まとめた
    // 要約行の思考に残った古い「ストリーミング中」フラグが落ち着く（false になる）。
    const summaryRow = container.querySelector('[data-thought-content]');
    expect(summaryRow?.getAttribute('data-thought-content')).toBe(
      'plan delta two',
    );
    expect(summaryRow?.getAttribute('data-thought-streaming')).toBe('false');
    const afterTicks = messageItemTestState.toolArrays.slice(renderedBefore);
    expect(afterTicks.length).toBeGreaterThan(0);
    expect(afterTicks.every((tools) => tools === stableTools)).toBe(true);
  });

  // 【補足】ストリーミング中のアシスタント内容が undefined でも、落ちずに安全に描画すること。
  it('falls back safely when streamed assistant content is undefined', () => {
    const assistant = {
      ...asstMsg('a1'),
      content: undefined as unknown as string,
      isStreaming: true,
    };
    const messages = [userMsg('u1'), assistant];
    const container = mount(messages, undefined, { isResponding: true });

    rerenderMessages(container, [messages[0], { ...assistant }], {
      isResponding: true,
    });

    expect(container.querySelector('[data-testid="msg-a1"]')).not.toBeNull();
  });

  // 【補足】末尾以外の行が変わったら、高速経路のキャッシュ（派生結果）を再利用しないこと。
  it('does not reuse streamed-tail derivations when an earlier row changes', () => {
    const assistant = {
      ...asstMsg('a1'),
      content: 'first chunk',
      isStreaming: true,
    };
    const status = { ...systemMsg('s1'), timestamp: 1 };
    const messages = [userMsg('u1'), status, assistant];
    const container = mount(messages, undefined, { isResponding: true });

    const changedStatus = { ...status, timestamp: 2 };
    rerenderMessages(
      container,
      [
        messages[0],
        changedStatus,
        { ...assistant, content: 'first chunk plus delta' },
      ],
      { isResponding: true },
    );

    expect(
      container
        .querySelector('[data-testid="msg-s1"]')
        ?.getAttribute('data-timestamp'),
    ).toBe('2');
    expect(
      container
        .querySelector('[data-testid="msg-a1"]')
        ?.getAttribute('data-message-content'),
    ).toBe('first chunk plus delta');
  });

  // 【補足】React の並行レンダリング（startTransition 等）で破棄された描画が書いたキャッシュを再利用しないこと。
  // 破棄された描画の結果を使うと、実際には確定していない状態が表示されてしまう。
  it('does not reuse caches written by an abandoned concurrent render', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({
      root,
      container,
      transcriptRenderMode: 'interactive',
      compactMode: false,
    });
    const userA = { ...userMsg('u1'), content: 'committed' };
    const assistant = {
      ...asstMsg('a1'),
      content: 'first chunk',
      isStreaming: true,
    };
    const never = new Promise<void>(() => {});
    const Suspend = () => {
      throw never;
    };
    const render = (messages: Message[], suspend = false) =>
      root.render(
        <I18nProvider language="en">
          <Suspense fallback={null}>
            <MessageList
              messages={messages}
              pendingApproval={null}
              isResponding
            />
            {suspend ? <Suspend /> : null}
          </Suspense>
        </I18nProvider>,
      );

    act(() => render([userA, assistant]));
    const committedGetItemKey = virtualizerTestState.getItemKeys.at(-1);
    await act(async () => {
      startTransition(() =>
        render(
          [{ ...userA, id: 'u-abandoned', content: 'abandoned' }, assistant],
          true,
        ),
      );
      await Promise.resolve();
    });
    expect(committedGetItemKey?.(0)).toBe('msg:u1');
    act(() =>
      render([userA, { ...assistant, content: 'latest committed chunk' }]),
    );

    expect(
      container
        .querySelector('[data-testid="msg-u1"]')
        ?.getAttribute('data-message-content'),
    ).toBe('committed');
    expect(
      container
        .querySelector('[data-testid="msg-a1"]')
        ?.getAttribute('data-message-content'),
    ).toBe('latest committed chunk');
  });

  // 【補足】先頭に追加された仮想行は、アンカー行と重ならないよう先にサイズ計測されること。
  it('measures newly prepended virtual rows before they can overlap the anchor', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const currentMessages = simpleTurns(110);
    const earlierMessages = simpleTurns(3).map((message) => ({
      ...message,
      id: `earlier-${message.id}`,
    }));
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });
    const render = (messages: Message[]) =>
      root.render(
        <I18nProvider language="en">
          <MessageList
            messages={messages}
            pendingApproval={null}
            hasOlderHistory
            onLoadOlderHistory={onLoadOlderHistory}
          />
        </I18nProvider>,
      );

    act(() => render(currentMessages));
    const list = container.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });
    await nextFrame();
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    virtualizerTestState.resizeItem.mockClear();
    await nextFrame();
    await nextFrame();
    act(() => render([...earlierMessages, ...currentMessages]));

    expect(virtualizerTestState.resizeItem).toHaveBeenCalled();
  });

  // 【補足】内容が画面を埋めない（スクロールバーが出ない）場合は、自動で古い履歴を読み込むこと。
  it('loads earlier history when the transcript does not overflow', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);

    mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
  });

  // 【補足】画面不足で読み込んだページが何も追加しなかった場合、自動読み込みを繰り返さないこと（無限ループ防止）。
  it('does not auto-load again when an underfill page adds no content', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });
    const render = (loadingOlderHistory: boolean) => {
      root.render(
        <I18nProvider language="en">
          <MessageList
            messages={[userMsg('u1')]}
            pendingApproval={null}
            hasOlderHistory
            loadingOlderHistory={loadingOlderHistory}
            onLoadOlderHistory={onLoadOlderHistory}
          />
        </I18nProvider>,
      );
    };

    await act(async () => {
      render(false);
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
    await nextFrame();

    await act(async () => {
      render(true);
      await Promise.resolve();
    });
    await act(async () => {
      render(false);
      await Promise.resolve();
    });

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    const list = container.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    await act(async () => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      await Promise.resolve();
    });
    await nextFrame();

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);

    for (let frame = 0; frame < 32; frame += 1) await nextFrame();
    await act(async () => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      await Promise.resolve();
    });
    await nextFrame();

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(3);
  });

  // 【補足】画面不足による自動読み込みが失敗したら、ユーザーが再び上へスクロールするまで再試行しないこと。
  it('waits for another upward scroll intent before retrying a failed underfill load', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce(undefined);

    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);

    await act(async () => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      await Promise.resolve();
    });
    await nextFrame();

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(2);
  });

  // 【補足】ウィンドウのリサイズではみ出しが無くなったら、古い履歴を読み込むこと。
  it('loads earlier history when a resize removes the overflow', async () => {
    let clientHeight = 600;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => clientHeight,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);

    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    expect(onLoadOlderHistory).not.toHaveBeenCalled();
    expect(list.scrollHeight).toBe(1200);
    expect(list.clientHeight).toBe(600);

    clientHeight = 1200;
    expect(list.clientHeight).toBe(1200);
    await act(async () => {
      triggerResizeObservers();
      await Promise.resolve();
    });

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
  });

  // 【補足】古い履歴の読み込み中はステータス表示を出すこと。
  it('shows a status while loading earlier history', () => {
    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      loadingOlderHistory: true,
    });

    expect(c.querySelector('[role="status"]')?.textContent).toBe(
      'Loading earlier messages…',
    );
    expect(c.querySelector('button')).toBeNull();
  });

  // 【補足】自動ページング中は読み込みステータスを出さないこと（ちらつき防止）。
  it('suppresses the loading status during automatic pagination', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    let resolveLoad!: () => void;
    const onLoadOlderHistory = vi.fn(
      () => new Promise<void>((resolve) => (resolveLoad = resolve)),
    );

    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      onLoadOlderHistory,
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
    expect(c.querySelector('[role="status"]')).toBeNull();

    await act(async () => {
      resolveLoad();
      await Promise.resolve();
    });
  });

  // 【補足】履歴の表示上限（historyCapacityReached）に達したらその旨を表示すること。
  it('shows when the history display limit is reached', () => {
    const c = mount([userMsg('u1')], undefined, {
      historyCapacityReached: true,
    });

    expect(c.querySelector('[role="status"]')?.textContent).toBe(
      'History display limit reached. Earlier messages remain saved.',
    );
  });

  // 【補足】履歴ページングの失敗時は、消えないエラー表示を出すこと。
  it('shows a persistent error when history pagination fails', () => {
    const c = mount([userMsg('u1')], undefined, {
      historyPaginationError: true,
    });
    expect(c.querySelector('[role="status"]')?.textContent).toBe(
      'Earlier history could not be loaded.',
    );
  });

  // 【補足】ページングエラーがある間は自動読み込みをしないこと（失敗の連打を防ぐ）。
  it('does not auto-load older history when a pagination error is present', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    // historyPaginationError is true, hasOlderHistory is true
    // historyPaginationError が true、hasOlderHistory も true の状態。
    const c = mount([userMsg('u1')], undefined, {
      hasOlderHistory: true,
      historyPaginationError: true,
      onLoadOlderHistory,
    });

    const list = c.querySelector(
      '[data-web-shell-message-list]',
    ) as HTMLElement;
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });

    await act(async () => {
      list.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });

    // It should NOT call loadMore because paginationError blocks it
    // paginationError がブロックするので、loadMore を呼んでは「いけない」。
    expect(onLoadOlderHistory).not.toHaveBeenCalled();
  });

  // 【補足】再試行ボタンを押すと { force: true } 付きで読み込みを再実行すること。
  it('retries loading older history with force when the retry button is clicked', async () => {
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const c = mount([userMsg('u1')], undefined, {
      historyPaginationError: true,
      onLoadOlderHistory,
    });

    const button = Array.from(c.querySelectorAll('button')).find(
      (el) => el.textContent === 'Retry',
    );
    expect(button).toBeDefined();

    await act(async () => {
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
    expect(onLoadOlderHistory).toHaveBeenCalledWith({ force: true });
  });

  // 【補足】トランスクリプトのリサイズ時はレイアウト確定後に 1 回だけ追従し、更新中には計測しないこと
  // （更新中に計測すると強制レイアウトが起きて遅くなる）。
  it('follows a transcript resize once after layout without measuring during the update', async () => {
    resizeObserversFireOnObserve = false;
    const user = userMsg('u1');
    const container = mount([user, asstMsg('a1')], undefined, {
      isResponding: true,
    });
    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    let scrollTop = 600;
    const readHeight = vi.fn(() => 1500);
    const writeScrollTop = vi.fn((top: number) => {
      scrollTop = Math.min(top, 900);
    });
    Object.defineProperties(list, {
      scrollHeight: { get: readHeight },
      clientHeight: { value: 600 },
      scrollTop: { get: () => scrollTop, set: writeScrollTop },
    });
    await nextFrame();
    await nextFrame();
    readHeight.mockClear();
    writeScrollTop.mockClear();

    rerenderMessages(
      container,
      [user, { ...asstMsg('a1'), content: 'a longer reply' }],
      { isResponding: true },
    );

    expect(readHeight).not.toHaveBeenCalled();
    expect(writeScrollTop).not.toHaveBeenCalled();

    act(triggerResizeObservers);
    await nextFrame();

    expect(scrollTop).toBe(900);
    expect(writeScrollTop).toHaveBeenCalledTimes(1);
  });

  // 【補足】仮想トランスクリプトで内容だけの更新があっても、再スクロールしないこと（Mod ログの有無 2 パターン）。
  it.each([false, true])(
    'does not scroll again for a content-only update in a virtual transcript (Mod log=%s)',
    async (withModLog) => {
      let scrollTop = 0;
      const getScrollHeight = vi.fn(() => 20_000);
      const setScrollTop = vi.fn((value: number) => {
        scrollTop = value;
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get: getScrollHeight,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        value: 600,
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: setScrollTop,
      });
      const messages = simpleTurns(101);
      const streamingIndex = messages.length - 1;
      messages[streamingIndex] = {
        ...(messages[streamingIndex] as AssistantMessage),
        isStreaming: true,
      };
      if (withModLog)
        messages.push({
          id: 'log',
          role: 'system',
          variant: 'info',
          source: 'mod_log',
          content: '[Mod translator] finished',
        });
      const container = mount(messages, undefined, { isResponding: true });
      await nextFrame();
      await nextFrame();
      getScrollHeight.mockClear();
      setScrollTop.mockClear();

      const updated = messages.slice();
      updated[streamingIndex] = {
        ...(updated[streamingIndex] as AssistantMessage),
        content: 'answer with one more streamed token',
      };
      rerenderMessages(container, updated, { isResponding: true });
      await nextFrame();

      expect(getScrollHeight).not.toHaveBeenCalled();
      expect(setScrollTop).not.toHaveBeenCalled();
    },
  );

  // 【補足】空描画の後に既存の履歴が読み込まれた場合はスムーズスクロールしないこと。
  it('does not smooth-scroll when existing session history loads after an empty render', () => {
    const scrollTo = vi.fn();
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    renderInto(root, []);
    renderInto(root, [userMsg('u1'), asstMsg('a1')]);

    expect(scrollTop).toBe(1200);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  // 【補足】空描画の後に新規プロンプトが来た場合はスムーズスクロールすること。
  it('smooth-scrolls the first new prompt after an empty render', async () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    renderInto(root, []);
    renderInto(root, [userMsg('u1')]);
    await nextFrame();

    expect(scrollTo).toHaveBeenCalledWith({
      top: 1200,
      behavior: 'smooth',
    });
  });

  // 【補足】復元された履歴がユーザー発言で終わっていても、スムーズスクロールしないこと。
  it('does not smooth-scroll restored history that ends with a user prompt', async () => {
    const scrollTo = vi.fn();
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    renderInto(root, [], undefined, { loadingTranscript: true });
    renderInto(root, [userMsg('u1')], undefined, {
      loadingTranscript: false,
    });
    await nextFrame();

    expect(scrollTop).toBe(1200);
    expect(scrollTo).not.toHaveBeenCalledWith({
      top: 1200,
      behavior: 'smooth',
    });
  });

  // 【補足】ユーザー発言の後に既にアシスタント行がある場合はスムーズスクロールしないこと。
  it('does not smooth-scroll when a user prompt is already followed by an assistant row', async () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    renderInto(root, [userMsg('u1'), asstMsg('a1')]);
    renderInto(root, [
      userMsg('u1'),
      asstMsg('a1'),
      userMsg('u2'),
      asstMsg('a2'),
    ]);
    await nextFrame();

    expect(scrollTo).not.toHaveBeenCalledWith({
      top: 1200,
      behavior: 'smooth',
    });
  });

  // 【補足】キャッチアップ完了時は、スムーズスクロールせず一気に最下部へ移動すること。
  it('snaps to bottom without smooth scrolling when catch-up completes', () => {
    const scrollTo = vi.fn();
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });
    const messages = [userMsg('u1'), asstMsg('a1')];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    renderInto(root, messages, undefined, { catchingUp: true });
    expect(scrollTop).toBe(0);

    renderInto(root, messages, undefined, { catchingUp: false });

    expect(scrollTop).toBe(1200);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  // 【補足】読者が上へスクロールして「読書中の一時停止」に入ったら、再接続前・再生中の
  // どちらで始めた停止でも、キャッチアップ完了後に保たれること（勝手に最下部へ戻さない）。
  it.each(['before reconnect', 'during replay'])(
    'preserves a reading pause started %s after catch-up completes',
    async (timing) => {
      let scrollTop = 600;
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        value: 1200,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        value: 600,
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, 600));
        },
      });
      const messages = [userMsg('u1'), asstMsg('a1')];
      const ref = createRef<MessageListHandle>();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container, transcriptRenderMode: 'interactive' });
      renderInto(root, messages, ref);
      const list = container.querySelector<HTMLElement>(
        '[data-web-shell-message-list]',
      )!;
      if (timing === 'during replay') {
        renderInto(root, messages, ref, { catchingUp: true });
      }
      act(() => {
        list.dispatchEvent(new WheelEvent('wheel', { deltaY: -300 }));
        list.scrollTop = 300;
        list.dispatchEvent(new Event('scroll'));
      });
      if (timing === 'before reconnect') {
        renderInto(root, messages, ref, { catchingUp: true });
      }
      renderInto(root, messages, ref, { catchingUp: false });
      await nextFrame();
      expect(scrollTop).toBe(300);

      renderInto(root, [...messages, asstMsg('a2')], ref, {
        catchingUp: false,
      });
      await nextFrame();
      expect(scrollTop).toBe(300);

      act(() => ref.current?.scrollToBottom('auto'));
      expect(scrollTop).toBe(600);
    },
  );

  // 【補足】一時停止中にセッション切り替えや /clear（再生あり/なし）が起きたら、
  // 最下部追従を再開すること。
  it.each([
    ['session switch', 'with a replay'],
    ['session switch', 'without a replay'],
    ['/clear', 'with a replay'],
    ['/clear', 'without a replay'],
  ])('resumes follow after a %s while paused, %s', async (reset, replay) => {
    let scrollHeight = 1200;
    let scrollTop = 600;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, scrollHeight - 600));
      },
    });
    const transcriptA = [userMsg('u1'), asstMsg('a1')];
    const c = mount(transcriptA, undefined, { sessionKey: 'session-a' });
    const list = c.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -300 }));
      list.scrollTop = 300;
      list.dispatchEvent(new Event('scroll'));
    });
    // A same-session catch-up cycle must keep the pause; this pins that the
    // gesture above actually paused following.
    // 日本語
    // 同じセッション内のキャッチアップ 1 サイクルでは一時停止を保たなければならない。
    // これで、上の操作が本当に追従を一時停止させたことを確定させる。
    rerenderMessages(c, transcriptA, {
      sessionKey: 'session-a',
      catchingUp: true,
    });
    rerenderMessages(c, transcriptA, {
      sessionKey: 'session-a',
      catchingUp: false,
    });
    await nextFrame();
    expect(scrollTop).toBe(300);

    // The /clear leg keeps the session key, so only the empty-transcript
    // effect can drop the pause the gesture armed.
    // 日本語
    // /clear の場合はセッションキーが変わらないので、操作によって設定された一時停止を
    // 解除できるのは「トランスクリプトが空になった」ことに反応する effect だけだ。
    const nextSessionKey = reset === '/clear' ? 'session-a' : 'session-b';
    if (reset === '/clear') {
      rerenderMessages(c, [], { sessionKey: nextSessionKey });
    }
    // Reuse the user id on the /clear leg: a fresh id would let the new-user
    // scroll resume follow on its own and hide a pause the reset failed to
    // drop.
    // 日本語
    // /clear の場合はユーザーの id を再利用する: 新しい id だと「新しいユーザー発言による
    // スクロール」が単独で追従を再開してしまい、リセットが一時停止を解除し損ねたことを隠してしまう。
    const nextTranscript = [
      userMsg(reset === '/clear' ? 'u1' : 'u2'),
      asstMsg('a2'),
    ];
    if (replay === 'with a replay') {
      rerenderMessages(c, nextTranscript, {
        sessionKey: nextSessionKey,
        catchingUp: true,
      });
      rerenderMessages(c, nextTranscript, {
        sessionKey: nextSessionKey,
        catchingUp: false,
      });
    } else {
      rerenderMessages(c, nextTranscript, { sessionKey: nextSessionKey });
    }
    await nextFrame();
    expect(scrollTop).toBe(600);

    scrollHeight = 1800;
    rerenderMessages(c, [...nextTranscript, asstMsg('a3')], {
      sessionKey: nextSessionKey,
    });
    act(triggerResizeObservers);
    await nextFrame();
    expect(scrollTop).toBe(1200);
  });

  // 【補足】開閉ボタンやターントグルの古いコールバックが、セッション切り替え・/clear の前に
  // キューに積まれていても、その後の最下部追従が止まらないこと。
  it.each([
    ['disclosure', 'session switch'],
    ['disclosure', '/clear'],
    ['turn toggle', 'session switch'],
    ['turn toggle', '/clear'],
  ])(
    'keeps following after an old %s callback was queued before a %s',
    (action, reset) => {
      vi.useFakeTimers();
      resizeObserversFireOnObserve = false;
      let scrollHeight = 1200;
      let scrollTop = 600;
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        value: 600,
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, scrollHeight - 600));
        },
      });
      const c = mount(
        action === 'disclosure'
          ? [userMsg('u1'), thinkingMsg('t1')]
          : [userMsg('u1'), toolMsg('g1'), asstMsg('a1')],
        undefined,
        { sessionKey: 'session-a' },
      );
      act(() => vi.advanceTimersByTime(500));
      click(action === 'disclosure' ? disclosure(c, 't1') : toggle(c, 'u1'));
      // Reuse the user id so the new-user scroll cannot bypass the queued
      // recheck and conceal a stale reading pause. The /clear leg keeps the
      // session key, so only the empty-transcript effect can reset it.
      // 日本語
      // ユーザーの id を再利用し、新しいユーザー発言によるスクロールがキュー済みの再確認を
      // すり抜けて、古い「読書中の一時停止」を隠してしまわないようにする。/clear の場合は
      // セッションキーが変わらないので、リセットできるのは空トランスクリプト用の effect だけだ。
      const nextSessionKey = reset === '/clear' ? 'session-a' : 'session-b';
      if (reset === '/clear') {
        rerenderMessages(c, [], { sessionKey: nextSessionKey });
      }
      const nextTranscript = [userMsg('u1'), asstMsg('a2')];
      scrollHeight = 1800;
      rerenderMessages(c, nextTranscript, { sessionKey: nextSessionKey });
      expect(scrollTop).toBe(1200);

      // Content can grow before its next render. An old animation timer
      // must not interpret that geometry as a new user reading pause.
      // 日本語
      // 次の描画より前に内容が増えることがある。古いアニメーション用タイマーが、
      // その形状変化を「ユーザーが新たに読書のため一時停止した」と解釈してはいけない。
      scrollHeight = 2400;
      act(() => vi.advanceTimersByTime(500));
      rerenderMessages(c, [...nextTranscript, asstMsg('a3')], {
        sessionKey: nextSessionKey,
      });
      act(triggerResizeObservers);
      act(() => vi.advanceTimersByTime(500));
      expect(scrollTop).toBe(1800);
    },
  );

  // 【補足】ユーザーが上へスクロールしない限り、クールダウン中の追従を最後までやり切ること。
  it('finishes cooldown following unless the user scrolls up', () => {
    resizeObserversFireOnObserve = false;
    let scrollHeight = 1200;
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, scrollHeight - 600));
      },
    });
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrameId += 1;
      frames.set(nextFrameId, callback);
      return nextFrameId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((frameId) => {
      frames.delete(frameId);
    });
    const messages = [userMsg('u1'), thinkingMsg('t1')];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const ref = createRef<MessageListHandle>();
    mounted.push({ root, container, transcriptRenderMode: 'interactive' });

    renderInto(root, messages, ref, {
      catchingUp: true,
      isResponding: true,
    });
    renderInto(root, messages, ref, {
      catchingUp: false,
      isResponding: true,
    });
    expect(scrollTop).toBe(600);

    scrollHeight = 1800;
    renderInto(
      root,
      [userMsg('u1'), { ...thinkingMsg('t1'), content: 'thinking more' }],
      ref,
      {
        catchingUp: false,
        isResponding: true,
      },
    );
    expect(scrollTop).toBe(600);

    act(() => {
      const pendingFrames = [...frames.values()];
      frames.clear();
      pendingFrames.forEach((callback) => callback(0));
    });
    expect(scrollTop).toBe(1200);

    frames.clear();
    act(() => ref.current?.scrollToBottom('auto'));
    scrollHeight = 2400;
    renderInto(
      root,
      [userMsg('u1'), { ...thinkingMsg('t1'), content: 'thinking even more' }],
      ref,
      {
        catchingUp: false,
        isResponding: true,
      },
    );
    const list = container.querySelector('[data-web-shell-message-list]');
    act(() => {
      list?.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -10 }),
      );
      scrollTop = 900;
      list?.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    act(() => {
      const pendingFrames = [...frames.values()];
      frames.clear();
      pendingFrames.forEach((callback) => callback(0));
    });
    expect(scrollTop).toBe(900);
  });

  // 【補足】user_shell（ユーザーが直接実行したシェルコマンド行）は新しいチャットプロンプト扱いしないこと。
  it('does not treat a user_shell row as a new chat prompt', () => {
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: scrollTo,
    });

    mount([userShellMsg('shell')]);

    expect(scrollTo).not.toHaveBeenCalledWith({
      top: 1200,
      behavior: 'smooth',
    });
  });

  // 【補足】user_shell のターンでも最終回答にはアシスタントのアクションを表示すること。
  it('shows assistant actions on the final answer of a user_shell turn', () => {
    const c = mount([
      userShellMsg('shell'),
      asstMsg('mid'),
      toolMsg('tool'),
      asstMsg('a1'),
    ]);

    expect(has(c, 'mid')).toBe(false);
    expect(assistantActions(c, 'a1')).toBe('true');
  });

  // 【補足】他のエージェント（別セッション）からの返信（agentMessage 付き）は、
  // ターンの最終回答として扱わないこと。最終回答のフッター・分岐ボタンはメインの返信に残す。
  it("never takes an agent's reply as the turn's answer", () => {
    // The agent's record landed after the main reply, inside the same turn.
    // エージェントの記録は、同じターン内でメインの返信の後に届いた。
    const agentReply: AssistantMessage = {
      ...asstMsg('agent'),
      content: 'agent says',
      author: { name: 'claude-B' },
      agentMessage: {
        kind: 'agent_message',
        runId: 'run-1',
        status: 'completed',
        author: { agentId: 'a1', name: 'claude-B' },
      },
      branchRecordId: 'checkpoint-agent',
    };
    const onBranchSession = vi.fn();
    const c = mount(
      [
        userMsg('u1'),
        toolMsg('g1'),
        {
          ...asstMsg('a1'),
          branchRecordId: 'checkpoint-main',
          promptId: 'prompt-1',
        },
        { ...agentReply, promptId: 'prompt-1' },
      ],
      undefined,
      {
        onBranchSession,
        sourceSessionId: 'session-1',
        customization: { assistantFeedback: {} },
      },
    );

    // Collapse folds the step, keeps the main answer and the agent's reply.
    // 折りたたみはステップを畳み、メインの回答とエージェントの返信は残す。
    expect(isCollapsed(c, 'g1')).toBe(true);
    expect(has(c, 'a1')).toBe(true);
    expect(has(c, 'agent')).toBe(true);
    // The main reply keeps the final-answer footer and its branch action.
    // メインの返信は最終回答のフッターと分岐（branch）アクションを保持する。
    expect(assistantActions(c, 'a1')).toBe('true');
    expect(c.querySelector('[data-testid="branch-a1"]')).not.toBeNull();
    expect(
      c
        .querySelector('[data-testid="msg-a1"]')
        ?.getAttribute('data-feedback-prompt'),
    ).toBe('prompt-1');
    // The agent's reply gets copy only: no feedback marks, no branch.
    // エージェントの返信はコピーのみ: フィードバックの印も分岐も付かない。
    expect(assistantActions(c, 'agent')).toBe('true');
    expect(c.querySelector('[data-testid="branch-agent"]')).toBeNull();
    expect(
      c
        .querySelector('[data-testid="msg-agent"]')
        ?.getAttribute('data-feedback-prompt'),
    ).toBeNull();
  });

  // 【補足】折りたたまれたターンでもエージェントの返信は表示したまま、回答としては扱わないこと。
  it("keeps an agent's reply visible in a collapsed turn and out of its answer", () => {
    const agentReply: AssistantMessage = {
      ...asstMsg('agent'),
      agentMessage: { kind: 'agent_message', runId: 'run-1' },
    };
    // The agent replied mid-turn; the main reply comes after more work.
    // エージェントはターン途中で返信した。メインの返信はさらに作業をした後に来る。
    const c = mount([
      userMsg('u1'),
      toolMsg('g1'),
      agentReply,
      toolMsg('g2'),
      asstMsg('a1'),
    ]);
    expect(isCollapsed(c, 'g1')).toBe(true);
    expect(isCollapsed(c, 'g2')).toBe(true);
    expect(has(c, 'agent')).toBe(true);
    expect(has(c, 'a1')).toBe(true);
    expect(assistantActions(c, 'a1')).toBe('true');
  });

  // 【補足】別セッションが開始したターンのカード（background_notification_turn_started）と
  // その直前の回答を、セッション由来かどうかに応じて表示し続けること。
  it.each([
    [true, true],
    [false, false],
  ])(
    'keeps the card of a turn another session started, and the answer before it, in view: from a session %s',
    (fromSession, visible) => {
      const backgroundTurn = {
        turnId: 'turn-b',
        taskId: 'kid',
        kind: 'agent' as const,
        label: 'projB · Kid',
        startedAt: 10,
      };
      const card: SystemMessage = {
        id: 'card',
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: 'projB · Kid',
        data: {
          ...backgroundTurn,
          backgroundTask: {
            status: 'completed',
            ...(fromSession ? { fromSession: { sessionId: 'kid' } } : {}),
          },
        },
        backgroundTurn,
      };
      const c = mount([
        userMsg('u1'),
        asstMsg('a0'),
        card,
        toolMsg('g1'),
        { ...asstMsg('a1'), backgroundTurn },
      ]);
      expect(isCollapsed(c, 'g1')).toBe(true);
      expect(has(c, 'card')).toBe(visible);
      expect(has(c, 'a0')).toBe(visible);
      expect(has(c, 'a1')).toBe(true);
    },
  );

  // 【補足】他セッションからの返信カード（リレー）は、通常メッセージが無い/前にある/間にある
  // どの配置でも消されずに残ること。
  it.each(['none', 'before', 'between'])('keeps relays (%s)', (ordinary) => {
    const replyCard = (id: string, crossSession = true): SystemMessage => {
      const backgroundTurn = {
        turnId: `turn-${id}`,
        taskId: id,
        kind: 'agent' as const,
        label: `projB · ${id}`,
        startedAt: 10,
      };
      return {
        id: `card-${id}`,
        role: 'system',
        variant: 'info',
        source: 'background_notification_turn_started',
        content: backgroundTurn.label,
        data: {
          ...backgroundTurn,
          backgroundTask: {
            status: 'completed',
            ...(crossSession ? { fromSession: { sessionId: id } } : {}),
          },
        },
        backgroundTurn,
      };
    };
    const completed: SystemMessage = {
      id: 'completed-b',
      role: 'system',
      variant: 'info',
      source: 'background_task_completed',
      content: 'b replied',
    };
    const c = mount([
      userMsg('u1'),
      asstMsg('initial-answer'),
      ...(ordinary === 'before'
        ? [replyCard('ordinary', false), toolMsg('ordinary-tool')]
        : []),
      replyCard('a'),
      toolMsg('g1'),
      asstMsg('a1'),
      completed,
      asstMsg('a1-rest'),
      ...(ordinary === 'between'
        ? [
            replyCard('ordinary', false),
            toolMsg('ordinary-tool'),
            asstMsg('ordinary-summary'),
          ]
        : []),
      replyCard('b'),
      toolMsg('g2'),
      asstMsg('a2'),
    ]);
    expect(isCollapsed(c, 'g1')).toBe(true);
    expect(has(c, 'g2')).toBe(false);
    expect(has(c, 'ordinary-summary')).toBe(false);
    expect(has(c, 'initial-answer')).toBe(true);
    for (const id of ['card-a', 'a1', 'a1-rest', 'card-b', 'a2']) {
      expect(has(c, id)).toBe(true);
    }
  });

  // 【補足】エージェント返信だけのターンには最終回答を設定しないこと。
  it('gives a turn of only an agent reply no final answer', () => {
    const c = mount([
      userMsg('u1'),
      {
        ...asstMsg('agent'),
        agentMessage: { kind: 'agent_message', runId: 'run-1' },
      },
    ]);
    expect(has(c, 'agent')).toBe(true);
    // Copy only, through the agent path; the turn has nothing to fold.
    // コピーのみ（エージェント用の経路で付く）。このターンには畳むものが無い。
    expect(assistantActions(c, 'agent')).toBe('true');
    expect(queryToggle(c, 'u1')).toBeNull();
  });

  // 【補足】分岐ボタンは branchRecordId（チェックポイント）を持つ返信にだけ表示し、押すとその id を渡すこと。
  it('shows branch only for anchored replies and forwards the checkpoint', () => {
    const onBranchSession = vi.fn();
    const anchored = {
      ...asstMsg('anchored'),
      branchRecordId: 'checkpoint-1',
    };
    const c = mount(
      [userMsg('u1'), anchored, userMsg('u2'), asstMsg('unanchored')],
      undefined,
      { onBranchSession },
    );

    expect(c.querySelector('[data-testid="branch-unanchored"]')).toBeNull();
    click(c.querySelector('[data-testid="branch-anchored"]')!);
    expect(onBranchSession).toHaveBeenCalledWith('checkpoint-1');
  });

  // 【補足】後のターンが応答中の間は分岐ボタンを隠すこと。
  it('hides branch actions while a later turn is responding', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const onBranchSession = vi.fn();
    const anchored = {
      ...asstMsg('anchored'),
      branchRecordId: 'checkpoint-1',
    };
    const messages = [userMsg('u1'), anchored, userMsg('u2'), asstMsg('live')];

    renderInto(root, messages, undefined, {
      isResponding: false,
      onBranchSession,
    });
    expect(
      container.querySelector('[data-testid="branch-anchored"]'),
    ).not.toBeNull();

    renderInto(root, messages, undefined, {
      isResponding: true,
      onBranchSession,
    });

    expect(
      container.querySelector('[data-testid="branch-anchored"]'),
    ).toBeNull();
  });

  // 【補足】ユーザーが最下部から離れたら onCanScrollToBottomChange(true) で通知すること
  // （「最下部へ」ボタンを表示するため）。
  it('reports when the user has scrolled away from the bottom', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      value: 600,
      writable: true,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    const onCanScrollToBottomChange = vi.fn();

    const container = mount([asstMsg('a1')], undefined, {
      onCanScrollToBottomChange,
    });
    await nextFrame();

    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    list.scrollTop = 600;
    act(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    await nextFrame();

    list.scrollTop = 500;
    act(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(true);

    list.scrollTop = 600;
    act(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】スクロールのクールダウン中でも、少しの上向きホイールで最下部追従を一時停止すること。
  it('pauses bottom follow for a small upward wheel during scroll cooldown', async () => {
    let scrollTop = 600;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, 600));
      },
    });
    const onCanScrollToBottomChange = vi.fn();
    const container = mount([asstMsg('a1')], undefined, {
      isResponding: true,
      onCanScrollToBottomChange,
    });
    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;

    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: -8 }));
      list.scrollTop = 592;
      list.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(true);
  });

  // 【補足】スクロールバーが無いときは「最下部へ」ボタンを不要と通知すること。
  it('reports no scroll-to-bottom affordance when the list has no scrollbar', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    const onCanScrollToBottomChange = vi.fn();

    mount([userMsg('u1')], undefined, { onCanScrollToBottomChange });
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】既に最下部にいるときは「最下部へ」ボタンを不要と通知すること。
  it('reports no scroll-to-bottom affordance when already at the bottom', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      value: 600,
      writable: true,
    });
    const onCanScrollToBottomChange = vi.fn();

    mount([userMsg('u1')], undefined, { onCanScrollToBottomChange });
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】追従中に内容が増えても「最下部へ」ボタンを出さないこと。
  it('keeps the scroll-to-bottom affordance hidden when followed content grows', async () => {
    let scrollHeight = 600;
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, scrollHeight - 600));
      },
    });
    const onCanScrollToBottomChange = vi.fn();

    mount([asstMsg('a1')], undefined, { onCanScrollToBottomChange });
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(false);

    scrollHeight = 1200;
    act(() => triggerResizeObservers());
    await nextFrame();
    await nextFrame();

    expect(scrollTop).toBe(600);
    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】ストリーミング中に開閉要素（aria-expanded ボタン / ネイティブ details）が開いて
  // 大きくなったら、最下部追従を一時停止すること（ユーザーが開いた内容を読めるように）。
  it.each(['aria', 'native'])(
    'pauses follow when a %s disclosure grows during streaming',
    async (kind) => {
      let scrollHeight = 600;
      let scrollTop = 0;
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        value: 600,
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, scrollHeight - 600));
        },
      });
      const onCanScrollToBottomChange = vi.fn();
      const c = mount([thinkingMsg('t1'), asstMsg('a1')], undefined, {
        isResponding: true,
        onCanScrollToBottomChange,
      });
      await nextFrame();

      const target =
        kind === 'native'
          ? c.querySelector<HTMLElement>(
              '[data-testid="native-disclosure-t1"] span',
            )!
          : disclosure(c, 't1');
      click(target);

      scrollHeight = 1200;
      act(() => triggerResizeObservers());
      await nextFrame();
      await nextFrame();

      expect(scrollTop).toBe(0);
      expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(true);
    },
  );

  // 【補足】開閉で大きくなっても最下部付近に留まるなら「最下部へ」ボタンは出さないこと。
  it('keeps the scroll-to-bottom affordance hidden when disclosure growth stays near bottom', async () => {
    let scrollHeight = 600;
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, scrollHeight - 600));
      },
    });
    const onCanScrollToBottomChange = vi.fn();
    const c = mount([thinkingMsg('t1'), asstMsg('a1')], undefined, {
      isResponding: true,
      onCanScrollToBottomChange,
    });
    await nextFrame();

    click(disclosure(c, 't1'));

    scrollHeight = 620;
    act(() => triggerResizeObservers());
    await nextFrame();
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】最下部までスクロールしたら即座に「最下部へ」ボタンを消すこと。
  it('clears the scroll-to-bottom affordance immediately after scrolling to bottom', async () => {
    let scrollTop = 600;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, 600));
      },
    });
    const onCanScrollToBottomChange = vi.fn();
    const ref = createRef<MessageListHandle>();
    const c = mount([asstMsg('a1')], ref, { onCanScrollToBottomChange });
    await nextFrame();
    await nextFrame();

    const list = c.querySelector<HTMLElement>('[data-web-shell-message-list]')!;
    scrollTop = 0;
    act(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(true);

    act(() => ref.current?.scrollToBottom('auto'));

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】内容の展開ではみ出しが生じたら「最下部へ」ボタンが必要と通知すること。
  it('reports scroll-to-bottom affordance when expanding content creates overflow', async () => {
    let scrollHeight = 600;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      value: 0,
      writable: true,
    });
    const onCanScrollToBottomChange = vi.fn();
    const c = mount([userMsg('u1'), toolMsg('g1'), asstMsg('a1')], undefined, {
      onCanScrollToBottomChange,
    });
    await nextFrame();

    click(toggle(c, 'u1'));
    scrollHeight = 1200;
    await nextFrame();
    await nextFrame();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 230)));
    await nextFrame();

    expect(onCanScrollToBottomChange).toHaveBeenLastCalledWith(true);
  });

  // 【補足】自動展開された並列エージェントグループは、メインエージェントが応答中でも、
  // エージェントが終わり次第折りたたまれること。
  it('collapses an automatically expanded parallel-agents group as soon as its agents finish, even while the main agent keeps responding', () => {
    vi.useFakeTimers();
    const active1 = agentMsg('agent-1');
    active1.tools[0]!.status = 'in_progress';
    const active2 = agentMsg('agent-2');
    active2.tools[0]!.status = 'in_progress';
    const c = mount([userMsg('u1'), active1, active2], undefined, {
      isResponding: true,
    });

    // The group auto-expands while the agents are live.
    // エージェントが動いている間、グループは自動で展開される。
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    // Both agents finish while the main agent still streams its answer; the
    // group collapses without waiting for the whole turn to end.
    // 日本語
    // メインエージェントがまだ回答をストリーミングしている間に両エージェントが終わる。
    // グループはターン全体の終了を待たずに折りたたまれる。
    const done1 = agentMsg('agent-1');
    done1.tools[0]!.status = 'completed';
    const done2 = agentMsg('agent-2');
    done2.tools[0]!.status = 'completed';
    rerenderMessages(c, [userMsg('u1'), done1, done2, asstMsg('a1')], {
      isResponding: true,
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(has(c, 'a1')).toBe(true);

    // Once the turn ends, the completed turn folds the summary away.
    // ターンが終わると、完了したターンは要約を畳んで見えなくする。
    rerenderMessages(c, [userMsg('u1'), done1, done2, asstMsg('a1')], {
      isResponding: false,
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(parallelAgentsSummary(c)).toBeNull();
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 'a1')).toBe(true);
  });

  // 【補足】完了した並列エージェントグループは、後続のツールが動いている間も時系列上の元の位置に戻ること。
  it('returns a completed parallel-agents group to its chronological position while later tools run', () => {
    vi.useFakeTimers();
    const active1 = agentMsg('agent-1');
    active1.tools[0]!.status = 'in_progress';
    const active2 = agentMsg('agent-2');
    active2.tools[0]!.status = 'in_progress';
    const c = mount([userMsg('u1'), active1, active2], undefined, {
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    // Agents complete while the main agent continues with a new tool call.
    // メインエージェントが新しいツール呼び出しを続ける間に、エージェントが完了する。
    const done1 = agentMsg('agent-1');
    done1.tools[0]!.status = 'completed';
    const done2 = agentMsg('agent-2');
    done2.tools[0]!.status = 'completed';
    rerenderMessages(c, [userMsg('u1'), done1, done2, toolMsg('g1')], {
      isResponding: true,
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });

    // The group collapsed back to its summary row and returned above the
    // later tool (chronological order) instead of staying pinned at the
    // bottom of the turn.
    // 日本語
    // グループは要約行に折りたたまれ、ターンの末尾に固定されたままにならず、
    // 後のツールより上（時系列順の位置）に戻った。
    const summary = parallelAgentsSummary(c);
    expect(summary?.getAttribute('aria-expanded')).toBe('false');
    const laterTool = c.querySelector('[data-testid="msg-g1"]');
    expect(laterTool).toBeTruthy();
    expect(
      (summary as HTMLElement).compareDocumentPosition(
        laterTool as HTMLElement,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  // 【補足】バックグラウンドエージェントのグループは、要約の語りが届いたら自動で折りたたまれること。
  it('auto-collapses a background-agent group once the summary narration lands', () => {
    vi.useFakeTimers();
    const active1 = agentMsg('agent-1');
    active1.tools[0]!.status = 'in_progress';
    const active2 = agentMsg('agent-2');
    active2.tools[0]!.status = 'in_progress';
    const c = mount([userMsg('u1'), active1, active2], undefined, {
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    // Both agents complete; completion notifications land and the model
    // narrates the summary afterwards.
    // 日本語
    // 両エージェントが完了し、完了通知が届いた後で、
    // モデルが要約を語る。
    const done1 = agentMsg('agent-1');
    done1.tools[0]!.status = 'completed';
    const done2 = agentMsg('agent-2');
    done2.tools[0]!.status = 'completed';
    const settled = [
      userMsg('u1'),
      done1,
      done2,
      asstMsg('launched'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      backgroundNotificationMsg('bg-2', 'call-agent-2'),
      thinkingMsg('t1'),
      asstMsg('summary'),
    ];
    rerenderMessages(c, settled, { isResponding: true });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    rerenderMessages(c, settled, { isResponding: false });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(parallelAgentsSummary(c)).toBeNull();
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 'summary')).toBe(true);
  });

  // 【補足】待っている要約がいつまでも来なくても、猶予期間が切れたらグループを折りたたむこと。
  it('collapses a background-agent group once the awaited summary grace expires', () => {
    vi.useFakeTimers();
    const active1 = agentMsg('agent-1');
    active1.tools[0]!.status = 'in_progress';
    const active2 = agentMsg('agent-2');
    active2.tools[0]!.status = 'in_progress';
    const c = mount([userMsg('u1'), active1, active2], undefined, {
      isResponding: true,
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    // The model already answered before the agents reconciled; their
    // completion notifications land afterwards with no follow-up narration.
    // 日本語
    // エージェントが整合するより前にモデルは既に回答していた。その後で完了通知が届くが、
    // 続く語りは無い。
    const done1 = agentMsg('agent-1');
    done1.tools[0]!.status = 'completed';
    const done2 = agentMsg('agent-2');
    done2.tools[0]!.status = 'completed';
    rerenderMessages(
      c,
      [
        userMsg('u1'),
        done1,
        done2,
        asstMsg('final'),
        backgroundNotificationMsg('bg-1', 'call-agent-1'),
        backgroundNotificationMsg('bg-2', 'call-agent-2'),
      ],
      { isResponding: false },
    );
    // The turn is awaiting the summary the model is expected to narrate, so
    // the group stays expanded through the bounded grace window…
    // 日本語
    // ターンはモデルが語るはずの要約を待っているので、
    // 上限付きの猶予期間の間はグループが展開されたまま…
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );

    // …but a summary that never arrives cannot pin it open forever: once the
    // grace expires the group collapses and the completed turn folds it back
    // into the turn summary (the trailing completion notification stays as
    // the turn's final content, mirroring the pre-notification answer fold).
    // 日本語
    // …しかし、いつまでも来ない要約がグループを永遠に開いたままにはできない: 猶予が
    // 切れるとグループは折りたたまれ、完了したターンがそれをターン要約の中へ畳み直す
    // （末尾の完了通知はターンの最終内容として残る。通知より前の回答を畳む場合と同じ扱い）。
    act(() => {
      vi.advanceTimersByTime(1);
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(parallelAgentsSummary(c)).toBeNull();
    expect(has(c, 'u1')).toBe(true);
    expect(has(c, 'bg-2')).toBe(true);
    expect(has(c, 'final')).toBe(false);
  });

  // 【補足】monitor 通知では要約待ちの猶予（5 秒）を再始動・再設定しないこと。
  it('does not restart the awaited-summary grace for a monitor notification', () => {
    vi.useFakeTimers();
    const active1 = agentMsg('agent-1');
    active1.tools[0]!.status = 'in_progress';
    const active2 = agentMsg('agent-2');
    active2.tools[0]!.status = 'in_progress';
    const c = mount([userMsg('u1'), active1, active2], undefined, {
      isResponding: true,
    });
    const done1 = agentMsg('agent-1');
    done1.tools[0]!.status = 'completed';
    const done2 = agentMsg('agent-2');
    done2.tools[0]!.status = 'completed';
    const settled = [
      userMsg('u1'),
      done1,
      done2,
      asstMsg('final'),
      backgroundNotificationMsg('bg-1', 'call-agent-1'),
      backgroundNotificationMsg('bg-2', 'call-agent-2'),
    ];
    rerenderMessages(c, settled, { isResponding: false });

    // A monitor banner lands mid-wait. It is not the awaited agent summary,
    // so it must neither restart the 5s bound nor re-arm an expired one;
    // the group still collapses when the grace window closes.
    // 日本語
    // 待機中に monitor のバナーが届く。それは待っているエージェント要約ではないので、
    // 5 秒の上限を再始動しても、期限切れの上限を再設定してもいけない。
    // グループは猶予期間が閉じた時点で折りたたまれる。
    rerenderMessages(c, [...settled, monitorNotificationMsg('monitor')], {
      isResponding: false,
    });
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(parallelAgentsSummary(c)?.getAttribute('aria-expanded')).toBe(
      'true',
    );
    act(() => {
      vi.advanceTimersByTime(1);
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(parallelAgentsSummary(c)).toBeNull();
  });
});
