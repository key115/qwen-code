// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ChatPane（1 つのデーモンセッションに対応するチャット画面ペイン）の単体テスト。
// ChatPane 本体は components/ChatPane.tsx で、SplitView.tsx（分割ビューの各ペイン）、
// artifacts/SessionPanel.tsx、artifacts/SideTaskPanel.tsx（サイドタスク表示）から使われる。
// テストの基本構造:
//   1. デーモン SDK のフック（useConnection / useActions / useStreamingState 等）を vi.mock で差し替え、
//      ファイル先頭のモジュール変数（connectionState・streamingStateValue・pendingPermission など）を
//      各テストが書き換えることで「接続中/応答中/承認待ち」などの状態を自由に作る。
//   2. ChatEditor・TranscriptViewport・ToolApproval などの子コンポーネントも軽量なスタブに置き換え、
//      受け取った props を latestXxxProps 変数に記録する。テストはその props（コールバック）を直接呼んで
//      「ユーザーが送信した」「承認ボタンを押した」などの操作を再現する。
//   3. デーモンへの呼び出し（sendPrompt・setApprovalMode・controlGoal 等）は vi.fn() で、
//      呼ばれたか・どの引数か・呼ばれていないかを検証する。
// 主な検証テーマ: プロンプト送信とキュー、/goal 制御、/plan とプランモード、承認モード/モデル切替、
// 承認ダイアログ表示中の入力欄の扱い、失敗プロンプトの再送表示、セッション切替時の古い非同期結果の破棄 など。
import * as messageDeletion from '../utils/message-deletion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, forwardRef, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DAEMON_APPROVAL_MODES } from '../test/sidebarHarness';
import { DAEMON_COMPOSER_INTEGRATIONS } from './composer/daemon-composer-integrations';
import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';
import { DAEMON_STATUS_CARD_RENDERERS } from './messages/daemon-status-cards';
import {
  useDaemonStatusCards,
  type DaemonStatusCardRenderers,
} from './messages/daemon-status-cards-context';
import {
  DaemonHttpError,
  GOAL_PAUSE_REASON_COMMAND,
} from '@qwen-code/sdk/daemon';
import type { ContextUsageControls } from '../hooks/useContextUsageControls';
import { I18nProvider } from '../i18n';
import { formatDateTime } from '../utils/formatDateTime';
import {
  WebShellCustomizationProvider,
  type WebShellComposerToolbarRenderInfo,
  type WebShellCustomization,
} from '../customization';

// 【補足】React の act() を警告なしで使うための jsdom 向けフラグ。テスト環境であることを React に伝える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted() は、vi.mock のファクトリ（ファイル先頭へ巻き上げ=hoist される）から参照できるよう
// 変数自体も巻き上げて初期化するための仕組み。ここではセッションカタログ（サイドバーのセッション一覧）の
// コントローラをモックし、プロンプト受理やターン完了の通知が届くかを後で検証する。
const catalogController = vi.hoisted(() => ({
  invalidateWorkspace: vi.fn(),
  sessionCreated: vi.fn(),
  promptAdmitted: vi.fn(),
  promptAdmissionUncertain: vi.fn(),
  renamed: vi.fn(),
  turnCompleted: vi.fn(),
}));

// 【補足】以下はモック関数から参照される「可変のテスト状態」。beforeEach で毎回初期化され、
// 各テストがここを書き換えてから render() することで ChatPane が読む接続状態・ストリーミング状態・
// 承認待ちリクエストなどを再現する。latestXxx 系はスタブ子コンポーネントが最後に受け取った props の記録。
// （直下の eslint-disable は、テスト用モックの型を緩く書くために any を許可している）
/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let streamingStateValue: string;
let pendingPermission: any;
let blocksState: any[] = [];
let sessionHasActivePromptValue: boolean;
let queuedPromptDispatchError:
  | ((text: string) => string | undefined)
  | undefined;
let queuedPromptStreamingState: string | undefined;
let queuedPromptSessionHasActivePrompt: boolean | undefined;
let latestOnSubmit:
  | ((
      text: string,
      images?: unknown,
      files?: unknown,
      commitAccepted?: () => void,
      metadata?: unknown,
    ) => boolean)
  | undefined;
let latestChatEditorProps: any;
type ToolApprovalTestProps = Parameters<
  typeof import('./messages/ToolApproval').ToolApproval
>[0];
let latestToolApprovalProps: ToolApprovalTestProps | undefined;
let latestAskUserQuestionProps: any;
let renderRealChatEditor: boolean;
let renderRealAskUserQuestion: boolean;
const transcriptScrollToBottom = vi.fn();
let latestFollowupAccept: ((suggestion: string) => void) | undefined;
let latestMonitorDetailsOnOpen:
  | ((tool: {
      callId: string;
      toolName: string;
      status: 'completed';
    }) => Promise<boolean>)
  | undefined;
// 【補足】sendPrompt に渡された onAdmitted（デーモンがプロンプトを受理した時のコールバック）を保存しておき、
// テストが任意のタイミングで「受理された」を再現できるようにする。
let sendPromptAdmit: (() => void) | undefined;
const clearFollowup = vi.fn();
const insertText = vi.fn();
const transcriptDispatch = vi.fn();
const appendLocalUserMessage = vi.fn();
const sendPrompt = vi.fn(async () => ({}) as any);
const submitPermission = vi.fn(async () => true);
const respondToPermission = vi.fn(async () => true);
const cancel = vi.fn(async () => {});
const setApprovalMode = vi.fn(async (mode: string) => ({ mode }));
const setModel = vi.fn(async () => ({}) as any);
const setReasoningEffort = vi.fn(async () => {});
const setWorkflowMode = vi.fn(async (_requested: boolean) => {});
const loadArtifacts = vi.fn(async () => ({ artifacts: [] }));
const addArtifact = vi.fn(async () => ({}) as any);
const getTasks = vi.fn();
const getWorkflowTasks = vi.fn();
const getGoal = vi.fn();
const controlGoal = vi.fn();
const readAttachment = vi.fn();
const getContextUsage = vi.fn();
const loadSession = vi.fn(async () => {});
// 【補足】useActions() が返すデーモン操作一式のモック。ChatPane はこのオブジェクト経由でデーモンに
// プロンプト送信・承認応答・キャンセル・モード/モデル変更・ゴール制御などを要求する。
const daemonActions = {
  getContext: vi.fn(),
  refreshModels: vi.fn().mockResolvedValue(undefined),
  loadSession,
  sendPrompt,
  submitPermission,
  respondToPermission,
  cancel,
  setApprovalMode,
  setModel,
  setReasoningEffort,
  setWorkflowMode,
  loadArtifacts,
  addArtifact,
  getTasks,
  getWorkflowTasks,
  getGoal,
  controlGoal,
  readAttachment,
  getContextUsage,
};
// 【補足】useQueuedPrompts（応答中に送られたプロンプトを溜めるキュー）のモック関数群。
const enqueuePrompt = vi.fn(() => true);
const removeQueuedPrompt = vi.fn();
const editQueuedPrompt = vi.fn();
const sendQueuedPromptNow = vi.fn();
const editLastQueuedPrompt = vi.fn(() => false);
const clearQueuedPrompts = vi.fn(() => false);
let queuedPromptsMock: any[] = [];
let queuedTextsMock: string[] = [];
// 【補足】ownerVersion はセッション所有者（owner）の世代番号。下の ownerGuard.capture() で取った世代と
// 現在の世代を比べ、テストが ownerVersion を進めると「セッションが入れ替わった」状態を再現できる。
let ownerVersion = 0;

const latestComposerCoreOptions = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));

// 【補足】ワークスペース設定 API（承認モードの許可リストなどを読む）と、サブスクリプション（ログイン）関連の
// 操作のモック。分割ペインは自分のワークスペース（workspaceCwd）の設定を読むため workspaceByCwd を経由する。
const paneSettings = vi.fn(async () => ({ v: 1, settings: [] }));
const workspaceByCwd = vi.fn(() => ({ workspaceSettings: paneSettings }));
const paneWorkspaceClient = { workspaceByCwd, sessionStatus: vi.fn() };
const subscriptionActions = {
  getSubscriptionConfig: vi.fn().mockResolvedValue({ enabled: false }),
  loadProviders: vi.fn().mockResolvedValue({ current: null }),
  signOutSubscription: vi.fn().mockResolvedValue(undefined),
};
const ownerGuard = {
  capture: () => {
    const captured = ownerVersion;
    return { isCurrent: () => ownerVersion === captured };
  },
};

// 【補足】デーモン React SDK 全体のモック。各フックは上で定義したテスト状態をそのまま返すので、
// テストは変数を書き換えるだけで ChatPane に見える世界を変えられる。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useActions: () => daemonActions,
  useConnection: () => connectionState,
  useDaemonFollowupSuggestion: (options: any) => {
    latestFollowupAccept = options?.onAccept;
    return {
      followupState: { suggestion: 'next idea', isVisible: true },
      onAcceptFollowup: vi.fn(),
      onDismissFollowup: vi.fn(),
      clear: clearFollowup,
    };
  },
  useStreamingState: () => streamingStateValue,
  useTranscriptBlocks: () => blocksState,
  useTranscriptHistory: () => ({
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: false,
    loadMore: vi.fn(),
    release: vi.fn(),
  }),
  useTranscriptStore: () => ({
    dispatch: transcriptDispatch,
    appendLocalUserMessage,
    getSnapshot: () => ({ blocks: blocksState }),
  }),
  usePromptStatus: () => 'idle',
  useOptionalWorkspace: () => undefined,
  useWorkspaceActions: () => subscriptionActions,
  useWorkspace: () => ({
    baseUrl: 'https://pane.example/daemon/proxy',
    capabilities: connectionState.capabilities,
    client: paneWorkspaceClient,
    status: connectionState.status,
    workspaceCwd: '/primary',
  }),
  useWorkspaceEventSignals: () => ({ artifactsVersion: 0 }),
  useDaemonSessionOwnerGuard: () => ownerGuard,
}));

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogController,
  useDaemonActivePromptBridge: () => sessionHasActivePromptValue,
}));

// 【補足】キューフックのモック。ChatPane から渡された引数（ディスパッチ可否判定、ストリーミング状態、
// アクティブプロンプト有無）を変数に記録し、テストで「正しい状態が渡っているか」を検証できるようにする。
vi.mock('../hooks/useQueuedPrompts', () => ({
  useQueuedPrompts: (args: {
    getPromptDispatchError?: (text: string) => string | undefined;
    streamingState: string;
    sessionHasActivePrompt?: boolean;
  }) => {
    queuedPromptDispatchError = args.getPromptDispatchError;
    queuedPromptStreamingState = args.streamingState;
    queuedPromptSessionHasActivePrompt = args.sessionHasActivePrompt;
    return {
      queuedPrompts: queuedPromptsMock,
      queuedTexts: queuedTextsMock,
      enqueuePrompt,
      removeQueuedPrompt,
      sendQueuedPromptNow,
      editQueuedPrompt,
      editLastQueuedPrompt,
      clearQueuedPrompts,
    };
  },
}));

let messagesState: any[];
vi.mock('../hooks/useMessages', () => ({
  useMessages: () => messagesState,
  useMessagesFromBlocks: () => messagesState,
}));

let transcriptBlocksMock: any[] = [];
vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  // Fresh array per call, like the previous inline literal: consumers memo
  // on `blocks` identity, and the mocked extractPendingPermission reads a
  // mutable test variable that must be re-read on every render.
  // 日本語
  // 以前のインライン配列リテラルと同様、呼び出しごとに新しい配列を返す。利用側は `blocks` の参照同一性で
  // メモ化しており、モック化した extractPendingPermission はテストの可変変数を読むので、
  // 描画のたびに読み直させる必要がある。
  useAnimationFrameTranscriptSnapshot: () => ({
    blocks: (transcriptBlocksMock.length > 0
      ? transcriptBlocksMock
      : blocksState
    ).slice(),
  }),
}));

// 【補足】トランスクリプトから「承認待ちのリクエスト」を取り出す関数を、テスト変数 pendingPermission を
// 返すだけのモックにする。これで承認ダイアログの表示/非表示をテストから直接切り替えられる。
vi.mock('../adapters/transcriptAdapter', () => ({
  extractPendingPermission: () => pendingPermission,
}));

// 【補足】モニター詳細コンテキストのプロバイダーをモックし、ChatPane が渡す onOpen コールバックを取得する。
vi.mock('../monitorDetailsContext', async () => {
  const React = await import('react');
  return {
    MonitorDetailsProvider: (props: {
      onOpen: typeof latestMonitorDetailsOnOpen;
      children: React.ReactNode;
    }) => {
      latestMonitorDetailsOnOpen = props.onOpen;
      return React.createElement(React.Fragment, null, props.children);
    },
  };
});

// 【補足】トランスクリプト表示のスタブ。受け取った props を記録し、data-* 属性（承認有無・応答中・
// ファイル変更一覧など）として DOM に出す。ボタンはターン出力・添付・レビューを開く操作を模擬する。
// forwardRef + useImperativeHandle で、ChatPane が ref 経由で呼ぶ scrollToBottom を差し替えている。
let latestTranscriptViewportProps: Record<string, any> = {};
let latestDaemonStatusCards: DaemonStatusCardRenderers | undefined;
vi.mock('./TranscriptViewport', () => ({
  TranscriptViewport: forwardRef(function MockTranscriptViewport(
    props: any,
    ref: any,
  ) {
    latestTranscriptViewportProps = props;
    latestDaemonStatusCards = useDaemonStatusCards();
    useImperativeHandle(ref, () => ({
      scrollToBottom: transcriptScrollToBottom,
    }));
    return (
      <div
        data-testid="pane-messages"
        data-approval={props.pendingApproval ? 'yes' : 'no'}
        data-responding={String(Boolean(props.isResponding))}
        data-session-viewport={String(Boolean(props.sessionViewportEnabled))}
        data-file-changes={JSON.stringify(
          [...(props.turnFileChanges?.values() ?? [])].flat(),
        )}
      >
        {props.messages.length}
        {props.failedPromptMessageId ? (
          <button
            data-testid="pane-failed-prompt-retry"
            data-failed-status={props.failedPromptStatus}
            type="button"
            onClick={props.onRetryFailedPrompt}
          >
            {props.failedPromptMessageId}
          </button>
        ) : null}
        <button
          data-testid="pane-open-turn-output"
          type="button"
          onClick={() =>
            props.onTurnOutputOpen?.({
              id: 'artifact:turn-artifact',
              kind: 'artifact',
              title: 'Turn artifact',
              turnId: 'turn-1',
              artifactId: 'turn-artifact',
              artifact: { id: 'turn-artifact', title: 'Turn artifact' },
              workspaceCwd: '/w',
            })
          }
        />
        <button
          data-testid="pane-open-attachment"
          type="button"
          onClick={() =>
            props.onAttachmentPreview?.({
              name: 'data.json',
              attachmentId: 'attachment-1',
            })
          }
        />
        <button
          data-testid="pane-open-review"
          type="button"
          onClick={() =>
            props.onTurnOutputOpen?.({
              id: 'review',
              kind: 'review',
              title: 'Turn review',
              turnId: 'turn-1',
              changes: [
                {
                  path: '/w/source.ts',
                  status: 'modified',
                  toolCallId: 'write-0',
                  isArtifact: false,
                  diffs: [],
                },
              ],
            })
          }
        />
      </div>
    );
  }),
}));
// 【補足】ストリーミング状態表示のスタブ。経過時間の起点（startedAt）とアクティブプロンプト有無を属性で出す。
vi.mock('./StreamingStatus', () => ({
  StreamingStatus: (props: any) => (
    <div
      data-testid="pane-streaming"
      data-started-at={
        props.startedAt === undefined ? 'none' : String(props.startedAt)
      }
      data-has-active-prompt={String(props.hasActivePrompt === true)}
    />
  ),
}));
// 【補足】入力欄のコアフック useComposerCore のモック。importOriginal で本物のモジュールを読み込み、
// フック本体だけを差し替える。Proxy（JavaScript の動的プロキシ。Java の java.lang.reflect.Proxy に近い）を
// 使い、定義していないプロパティにアクセスされたら何もしない関数（noop）を返すので、
// ChatPane が使う多数のメソッドを個別に書かずに済む。渡されたオプションは latestComposerCoreOptions に記録。
vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: (...args: Parameters<typeof actual.useComposerCore>) => {
      latestComposerCoreOptions.current = args[0] as Record<string, unknown>;
      const noop = vi.fn();
      const fallback: ProxyHandler<object> = {
        get(target, property) {
          return Reflect.has(target, property)
            ? Reflect.get(target, property)
            : noop;
        },
      };
      return new Proxy(
        {
          containerRef: { current: null },
          viewRef: { current: null },
          handle: new Proxy({ hasAttachments: () => false }, fallback),
          searchState: new Proxy(
            {
              searchMode: false,
              searchInputRef: { current: null },
              searchUiRef: { current: null },
            },
            fallback,
          ),
          imageTransferHandlers: {},
          pastedImages: [],
          composerTags: [],
          hasAttachments: false,
          hasContent: false,
          canSubmit: false,
          pendingImageBatchCount: 0,
          imageDragActive: false,
          mobileComposer: null,
          shellMode: false,
          currentMode: 'default',
          showShortcutHints: false,
          disabled: false,
          followupState: { isVisible: false, suggestion: '' },
          slashMenu: null,
          atMenu: null,
        },
        fallback,
      );
    },
  };
});

// 【補足】入力欄 ChatEditor のスタブ。onSubmit 等の props を latestOnSubmit / latestChatEditorProps に記録し、
// ボタンで送信・キャンセル・モード/モデル選択を模擬、span で props の値（応答中か、現在モードなど）を表示する。
// renderRealChatEditor が true のテストでは本物の ChatEditor を描画する。
vi.mock('./ChatEditor', () => ({
  ChatEditor: forwardRef(function MockChatEditor(props: any, ref: any) {
    latestOnSubmit = props.onSubmit;
    latestChatEditorProps = props;
    useImperativeHandle(ref, () => ({
      insertText,
    }));
    if (renderRealChatEditor) {
      return <RealChatEditor {...props} visibleToolbarActions={[]} />;
    }
    return (
      <div data-web-shell-composer>
        <button
          data-testid="pane-submit"
          onClick={() => props.onSubmit('hello there')}
        >
          send
        </button>
        <button data-testid="pane-cancel" onClick={props.onCancel}>
          cancel
        </button>
        <button
          data-testid="pane-pick-mode"
          onClick={() => props.onSelectMode?.('yolo')}
        >
          mode
        </button>
        <button
          data-testid="pane-pick-badmode"
          onClick={() => props.onSelectMode?.('totally-bogus')}
        >
          badmode
        </button>
        <button
          data-testid="pane-pick-model"
          onClick={() => props.onSelectModel?.('gpt-x')}
        >
          model
        </button>
        <span data-testid="pane-running">{String(props.isRunning)}</span>
        <span data-testid="pane-dialogopen">{String(props.dialogOpen)}</span>
        <span data-testid="pane-toolbar">
          {JSON.stringify(props.visibleToolbarActions ?? null)}
        </span>
        <span data-testid="pane-commands">
          {String((props.commands ?? []).length)}
        </span>
        <span data-testid="pane-mode">{String(props.currentMode)}</span>
        <span data-testid="pane-model">{String(props.currentModel)}</span>
        <span data-testid="pane-models">
          {JSON.stringify(props.availableModels ?? null)}
        </span>
        <span data-testid="pane-queued-messages">
          {JSON.stringify(props.queuedMessages ?? null)}
        </span>
        <span data-testid="pane-followup">
          {String(props.followupState?.suggestion ?? '')}
        </span>
      </div>
    );
  }),
}));
// 【補足】キュー表示のスタブ。途中ターンでの操作可否フラグを data-* 属性で出す。
vi.mock('./QueuedPromptDisplay', () => ({
  QueuedPromptDisplay: (props: any) => (
    <div
      data-testid="pane-queue"
      data-can-mutate-mid-turn={String(props.canMutateMidTurn)}
      data-can-insert-mid-turn={String(props.canInsertMidTurn)}
      data-can-send-mid-turn-now={String(props.canSendMidTurnNow)}
      onClick={() => props.onSendNow?.(1)}
    >
      {String(props.prompts.length)}
    </div>
  ),
}));
// 【補足】ツール承認ダイアログのスタブ。props を記録し、クリックで「proceed（続行）」を選んだことにする。
vi.mock('./messages/ToolApproval', () => ({
  ToolApproval: (props: ToolApprovalTestProps) => {
    latestToolApprovalProps = props;
    return (
      <button
        data-testid="tool-approval"
        disabled={props.disabled}
        data-keyboard-active={String(props.keyboardActive)}
        data-plan-todos={JSON.stringify(
          props.planTodos?.map((todo) => todo.id) ?? [],
        )}
        onClick={() => props.onConfirm(props.request.id, 'proceed')}
      >
        approve
      </button>
    );
  },
}));
// 【補足】AskUserQuestion（モデルからユーザーへの質問カード）のスタブ。renderRealAskUserQuestion が true なら本物を描画。
vi.mock('./messages/AskUserQuestion', () => ({
  AskUserQuestion: (props: any) => {
    latestAskUserQuestionProps = props;
    if (renderRealAskUserQuestion) {
      return <RealAskUserQuestion {...props} />;
    }
    return (
      <button
        data-testid="ask-approval"
        data-keyboard-active={String(props.keyboardActive)}
        onClick={() => props.onConfirm(props.request.id, 'opt')}
      >
        ask
      </button>
    );
  },
}));

// 【補足】vi.importActual でモックを通さない本物のコンポーネントを取得しておく（上のスタブから切り替えて使う）。
// ChatPane 本体は、全モックの登録後に動的 import（トップレベル await）で読み込む。
const RealChatEditor = (
  await vi.importActual<typeof import('./ChatEditor')>('./ChatEditor')
).ChatEditor;
const RealAskUserQuestion = (
  await vi.importActual<typeof import('./messages/AskUserQuestion')>(
    './messages/AskUserQuestion',
  )
).AskUserQuestion;
const { ChatPane } = await import('./ChatPane');

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const EMPTY_CUSTOMIZATION: WebShellCustomization = {};

// 【補足】各テストの前に全テスト状態とモックを既定値へ戻す。既定は「接続済み・sess-1・アイドル・承認待ちなし・
// ユーザーメッセージ 1 件」。テスト間で状態が漏れると結果が順序依存になるため、ここで網羅的に初期化している。
beforeEach(() => {
  subscriptionActions.getSubscriptionConfig.mockReset();
  subscriptionActions.getSubscriptionConfig.mockResolvedValue({
    enabled: false,
  });
  subscriptionActions.loadProviders.mockReset();
  subscriptionActions.loadProviders.mockResolvedValue({ current: null });
  subscriptionActions.signOutSubscription.mockReset();
  subscriptionActions.signOutSubscription.mockResolvedValue(undefined);
  paneSettings.mockReset();
  paneSettings.mockResolvedValue({ v: 1, settings: [] });
  workspaceByCwd.mockClear();
  paneWorkspaceClient.sessionStatus.mockReset().mockResolvedValue({});
  connectionState = {
    status: 'connected',
    sessionId: 'sess-1',
    displayName: 'Refactor core',
    workspaceCwd: '/w',
    loadingTranscript: false,
    catchingUp: false,
    // A loaded session normally carries a Goal snapshot; tests that exercise
    // the hydration window set it back to undefined.
    // 日本語
    // 読み込み済みセッションは通常ゴール（Goal）のスナップショットを持つ。ハイドレーション（読み込み途中）の
    // 期間を検証するテストは、これを undefined に戻して使う。
    goalState: { v: 2, activity: 'idle', goal: null },
  };
  streamingStateValue = 'idle';
  pendingPermission = null;
  blocksState = [];
  messagesState = [{ id: 'm1', role: 'user', content: 'hi' }];
  latestOnSubmit = undefined;
  latestChatEditorProps = undefined;
  latestTranscriptViewportProps = {};
  latestDaemonStatusCards = undefined;
  latestToolApprovalProps = undefined;
  latestAskUserQuestionProps = undefined;
  renderRealChatEditor = false;
  renderRealAskUserQuestion = false;
  transcriptScrollToBottom.mockClear();
  sessionHasActivePromptValue = false;
  queuedPromptStreamingState = undefined;
  queuedPromptSessionHasActivePrompt = undefined;
  latestComposerCoreOptions.current = null;
  latestFollowupAccept = undefined;
  latestMonitorDetailsOnOpen = undefined;
  sendPromptAdmit = undefined;
  queuedPromptsMock = [];
  queuedTextsMock = [];
  ownerVersion = 0;
  sendPrompt.mockReset();
  loadArtifacts.mockReset();
  loadArtifacts.mockResolvedValue({ artifacts: [] });
  addArtifact.mockReset();
  addArtifact.mockResolvedValue({} as any);
  transcriptBlocksMock = [];
  getTasks.mockReset();
  getWorkflowTasks.mockReset();
  getGoal.mockReset();
  controlGoal.mockReset();
  readAttachment.mockReset();
  readAttachment.mockResolvedValue({
    data: 'eyJoaSI6IuS9oOWlvSJ9',
    mimeType: 'application/json',
  });
  getContextUsage.mockReset();
  getContextUsage.mockResolvedValue({
    usage: { totalTokens: 1200, contextWindowSize: 8192 },
  });
  sendPrompt.mockImplementation(async (_text: string, options?: any) => {
    sendPromptAdmit = options?.onAdmitted;
    return {} as any;
  });
  clearFollowup.mockClear();
  insertText.mockClear();
  submitPermission.mockClear();
  respondToPermission.mockClear();
  cancel.mockClear();
  setApprovalMode.mockClear();
  setModel.mockClear();
  setReasoningEffort.mockClear();
  setWorkflowMode.mockReset().mockResolvedValue(undefined);
  enqueuePrompt.mockClear();
  enqueuePrompt.mockReturnValue(true);
  removeQueuedPrompt.mockClear();
  editQueuedPrompt.mockClear();
  editLastQueuedPrompt.mockClear();
  clearQueuedPrompts.mockClear();
  transcriptDispatch.mockClear();
  appendLocalUserMessage.mockClear();
  catalogController.invalidateWorkspace.mockClear();
  catalogController.promptAdmitted.mockClear();
  catalogController.promptAdmissionUncertain.mockClear();
  catalogController.turnCompleted.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

// 【補足】ChatPane をカスタマイズ設定（WebShellCustomizationProvider）と i18n（英語）で包んで新規描画するヘルパー。
// rerender は同じ root に props を変えて再描画する（テスト変数を書き換えた後の再評価に使う）。
function render(
  props: Record<string, unknown> = {},
  customization: WebShellCustomization = EMPTY_CUSTOMIZATION,
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellCustomizationProvider value={customization}>
        <I18nProvider language="en">
          <ChatPane {...props} />
        </I18nProvider>
      </WebShellCustomizationProvider>,
    ),
  );
}

function rerender(
  props: Record<string, unknown> = {},
  customization: WebShellCustomization = EMPTY_CUSTOMIZATION,
): void {
  act(() =>
    root!.render(
      <WebShellCustomizationProvider value={customization}>
        <I18nProvider language="en">
          <ChatPane {...props} />
        </I18nProvider>
      </WebShellCustomizationProvider>,
    ),
  );
}

// 【補足】ペイン内での /logout（サブスクリプションのサインアウト）の扱い。ACP プロンプトとしてモデルに送らず、
// ペイン自身のワークスペースでローカルに処理されることを検証する。
describe('pane subscription logout', () => {
  // 【補足】サインイン済みで /logout を送ると、sendPrompt やキューを使わずにサインアウトとモデル一覧の再読み込みが走ること。
  it('handles logout in the pane workspace without sending an ACP prompt', async () => {
    daemonActions.getContext.mockResolvedValue({
      state: { _meta: { authType: 'qwen-subscription' } },
    });
    subscriptionActions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
      signedIn: true,
    });
    subscriptionActions.loadProviders.mockResolvedValue({
      current: { authType: 'qwen-subscription' },
    });
    render({ workspaceCwd: '/secondary' });
    await act(async () => {
      latestOnSubmit!('/logout');
    });
    expect(daemonActions.getContext).toHaveBeenCalled();
    expect(subscriptionActions.signOutSubscription).toHaveBeenCalledOnce();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
    expect(daemonActions.refreshModels).toHaveBeenCalledWith(undefined, {
      reloadProviders: false,
    });
    expect(transcriptDispatch).not.toHaveBeenCalledWith([
      expect.objectContaining({ type: 'status' }),
    ]);
  });

  // 【補足】応答中（busy）のペインでは /logout を受け付けず（false を返し）、サインアウトもキュー投入もしないこと。
  it('keeps a busy pane from signing out or queuing logout', async () => {
    streamingStateValue = 'responding';
    render();
    await act(async () => {
      expect(latestOnSubmit!('/logout')).toBe(false);
    });
    expect(subscriptionActions.signOutSubscription).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】`/plan /logout` は「プランモードで '/logout' という本文を送る」意味であり、アカウント操作と誤認しないこと。
  it('does not treat a plan prompt as an account command', async () => {
    subscriptionActions.getSubscriptionConfig.mockResolvedValue({
      enabled: true,
    });
    subscriptionActions.loadProviders.mockResolvedValue({
      current: { authType: 'qwen-subscription' },
    });
    render();
    await act(async () => {
      latestOnSubmit!('/plan /logout');
    });
    expect(subscriptionActions.signOutSubscription).not.toHaveBeenCalled();
    expect(sendPrompt).toHaveBeenCalled();
  });
});

// 【補足】data-testid で要素を取るヘルパーと、外から resolve/reject できる Promise（deferred）を作るヘルパー。
// deferred は「非同期処理が完了する前」の状態を作り、途中でセッション切替などを起こすテストで多用する。
function testid(id: string): HTMLElement | null {
  return container!.querySelector(`[data-testid="${id}"]`);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, reject, resolve };
}

// 【補足】ChatPane のメインテスト群。表示・ゴール制御・送信/キュー・承認・モード/モデル切替などを網羅する。
describe('ChatPane', () => {
  // 【補足】ファイル変更一覧が「実行スコープ（ワークツリーやワークスペース）」内のファイルだけに絞られることを検証。
  // summary: sessionSummary から worktree を得る / metadata: sessionStatus API で取得する /
  // withheld-cwd: cwd が伏せられている場合、の 3 パターン。スコープ外のファイルが混ざると誤ったレビュー対象になる。
  it.each(['summary', 'metadata', 'withheld-cwd'])(
    'keeps file changes in their execution scope (%s)',
    async (mode) => {
      connectionState.capabilities = { features: [] };
      const worktree = '/repo/.qwen/worktrees/one';
      connectionState.workspaceCwd =
        mode === 'withheld-cwd' ? undefined : '/repo/packages/web';
      paneWorkspaceClient.sessionStatus.mockResolvedValue({
        worktree: { path: worktree },
      });
      const paths =
        mode === 'withheld-cwd'
          ? ['/conversations/report.md']
          : [`${worktree}/source.ts`, '/repo/packages/web/base.ts'];
      messagesState = [
        { id: 'turn', role: 'user', content: 'write' },
        {
          id: 'tools',
          role: 'tool_group',
          tools: paths.map((file_path, index) => ({
            callId: `write-${index}`,
            toolName: 'write_file',
            status: 'completed',
            args: { file_path, content: 'source' },
          })),
        },
      ];
      render({
        showSessionDetails: false,
        sessionSummary:
          mode === 'summary'
            ? { sessionId: 'sess-1', worktree: { path: worktree } }
            : undefined,
      });
      await act(async () => {});
      const changes = JSON.parse(
        testid('pane-messages')!.dataset['fileChanges']!,
      ) as Array<{ path: string }>;
      expect(changes.map((change) => change.path)).toEqual([paths[0]]);
      if (mode === 'metadata')
        expect(paneWorkspaceClient.sessionStatus).toHaveBeenCalledWith(
          'sess-1',
        );
      else expect(paneWorkspaceClient.sessionStatus).not.toHaveBeenCalled();
    },
  );

  // 【補足】レビューパネルを開く時、スコープで絞った changes とは別に、絞る前の全変更（unfilteredChanges）も渡すこと。
  it('keeps the unfiltered review snapshot when opening a filtered review', async () => {
    connectionState.workspaceCwd = '/w';
    messagesState = [
      { id: 'turn-1', role: 'user', content: 'write' },
      {
        id: 'tools',
        role: 'tool_group',
        tools: [
          {
            callId: 'write-0',
            toolName: 'write_file',
            status: 'completed',
            args: { file_path: '/w/source.ts', content: 'source' },
          },
          {
            callId: 'write-1',
            toolName: 'write_file',
            status: 'completed',
            args: { file_path: '/outside/notes.md', content: 'notes' },
          },
        ],
      },
    ];
    const onRightPanelOpen = vi.fn();
    render({ onRightPanelOpen });
    await act(async () => testid('pane-open-review')!.click());
    expect(onRightPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'review',
        changes: [expect.objectContaining({ path: '/w/source.ts' })],
        unfilteredChanges: [
          expect.objectContaining({ path: '/w/source.ts' }),
          expect.objectContaining({ path: '/outside/notes.md' }),
        ],
      }),
    );
  });

  // 【補足】showSessionDetails=false の時、タイトルは表示するが詳細ツールチップ（popover）の起点にしないこと。
  it('keeps the title without a details tooltip when details are disabled', () => {
    render({
      title: 'Hidden details',
      showSessionDetails: false,
      sessionSummary: {
        sessionId: 'sess-1',
        workspaceCwd: '/w',
        createdAt: '2026-01-01T00:00:00Z',
      },
    });
    expect(container!.textContent).toContain('Hidden details');
    const anchors = Array.from(
      container!.querySelectorAll('[data-slot="popover-anchor"]'),
    );
    expect(anchors.map((anchor) => anchor.textContent)).not.toContain(
      'Hidden details',
    );
  });

  // 【補足】コンテキスト使用量の操作（圧縮可否など）をペインの所有者単位で親に登録し、承認待ち中や応答中は
  // canCompress=false に更新され、再登録時/アンマウント時に古い登録を解除（cleanup）することを検証。
  it('publishes owner-specific context controls and withdraws them on unmount', () => {
    connectionState.commands = [
      { name: 'compress', source: 'builtin-command' },
    ];
    const cleanups: ReturnType<typeof vi.fn>[] = [];
    const registerContextUsageControls = vi.fn(
      (_controls: ContextUsageControls) => {
        const cleanup = vi.fn();
        cleanups.push(cleanup);
        return cleanup;
      },
    );
    render({ registerContextUsageControls, onOpenContextUsage: vi.fn() });
    expect(latestChatEditorProps.contextUsageControls).toBe(
      registerContextUsageControls.mock.calls.at(-1)![0],
    );
    expect(registerContextUsageControls).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: connectionState.sessionId,
        canCompress: true,
      }),
    );
    pendingPermission = {
      id: 'perm-1',
      toolName: 'write_file',
      rawInput: {},
    };
    rerender({ registerContextUsageControls });
    expect(testid('pane-approval')).not.toBeNull();
    expect(registerContextUsageControls).toHaveBeenLastCalledWith(
      expect.objectContaining({ canCompress: false }),
    );
    pendingPermission = null;
    rerender({ registerContextUsageControls });
    expect(registerContextUsageControls).toHaveBeenLastCalledWith(
      expect.objectContaining({ canCompress: true }),
    );
    sessionHasActivePromptValue = true;
    rerender({ registerContextUsageControls });
    expect(registerContextUsageControls).toHaveBeenLastCalledWith(
      expect.objectContaining({ canCompress: false }),
    );
    expect(cleanups[0]).toHaveBeenCalledOnce();
    act(() => root!.unmount());
    root = null;
    expect(cleanups.at(-1)).toHaveBeenCalledOnce();
  });

  // 【補足】コンテキスト圧縮（/compress 送信）の前に、前回のフォローアップ提案をクリアし onBeforeContextCompress を
  // 呼ぶこと。invocationCallOrder で呼び出し順序まで確認している。
  it('clears the previous follow-up before submitting context compression', async () => {
    connectionState.commands = [
      { name: 'compress', source: 'builtin-command' },
    ];
    const registerContextUsageControls = vi.fn(
      (_controls: ContextUsageControls) => vi.fn(),
    );
    const command = deferred<{ stopReason: 'cancelled' }>();
    const onBeforeContextCompress = vi.fn();
    sendPrompt.mockReturnValue(command.promise);
    render({ registerContextUsageControls, onBeforeContextCompress });
    let pending!: Promise<void>;
    act(() => {
      pending = registerContextUsageControls.mock.calls.at(-1)![0].compress();
    });
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith('/compress', {
      suppressInputHistory: true,
    });
    expect(clearFollowup).toHaveBeenCalledOnce();
    expect(onBeforeContextCompress).toHaveBeenCalledExactlyOnceWith(
      connectionState.sessionId,
    );
    expect(clearFollowup.mock.invocationCallOrder[0]).toBeLessThan(
      sendPrompt.mock.invocationCallOrder[0],
    );
    expect(onBeforeContextCompress.mock.invocationCallOrder[0]).toBeLessThan(
      sendPrompt.mock.invocationCallOrder[0],
    );
    await act(async () => {
      command.resolve({ stopReason: 'cancelled' });
      await pending;
    });
  });

  // 【補足】isActive（選択中ペイン）は data-pane-active / aria-current で表し、「実行中かどうか」とは独立していること。
  it('exposes the selected pane without confusing it with a running session', () => {
    const props = { isActive: true };
    render(props);
    expect(testid('chat-pane')?.hasAttribute('data-pane-active')).toBe(true);
    expect(testid('chat-pane')?.getAttribute('aria-current')).toBe('location');
    sessionHasActivePromptValue = true;
    rerender(props);
    expect(testid('chat-pane')?.hasAttribute('data-pane-active')).toBe(true);
    expect(testid('chat-pane')?.getAttribute('aria-current')).toBe('location');
    rerender();
    expect(testid('chat-pane')?.hasAttribute('data-pane-active')).toBe(false);
    expect(testid('chat-pane')?.hasAttribute('aria-current')).toBe(false);
  });

  // 【補足】非表示（hidden）のペインでも、ツール承認や質問の待ち状態を onApprovalChange で親に通知し、
  // アンマウント時に false で取り消すこと。親はこれで「どのペインが入力待ちか」を示せる。
  it('reports tool and question waiting state while hidden and clears it on unmount', () => {
    const onApprovalChange = vi.fn();
    const props = { hidden: true, onApprovalChange };
    render(props);
    expect(onApprovalChange).toHaveBeenLastCalledWith(
      connectionState.sessionId,
      false,
    );
    pendingPermission = { id: 'perm-1', toolName: 'write_file', rawInput: {} };
    rerender(props);
    expect(onApprovalChange).toHaveBeenLastCalledWith(
      connectionState.sessionId,
      true,
    );
    pendingPermission = null;
    rerender(props);
    expect(onApprovalChange).toHaveBeenLastCalledWith(
      connectionState.sessionId,
      false,
    );
    pendingPermission = {
      id: 'ask-1',
      rawInput: { questions: [{ question: 'pick', options: [] }] },
    };
    rerender(props);
    expect(onApprovalChange).toHaveBeenLastCalledWith(
      connectionState.sessionId,
      true,
    );
    expect(submitPermission).not.toHaveBeenCalled();
    act(() => root!.unmount());
    root = null;
    expect(onApprovalChange).toHaveBeenLastCalledWith(
      connectionState.sessionId,
      false,
    );
  });

  // 【補足】タイトルにホバーすると詳細ポップオーバー（ワークスペース名・ブランチ・実行中・更新日時）を出し、
  // 入力欄のフォーカスを奪わず、ペインが非表示になったら閉じることを検証。偽タイマー（vi.useFakeTimers）で
  // ホバー遅延 300ms を進めている。
  it.each([
    [false, '2026-01-02T00:00:00Z'],
    [true, '2026-01-02T00:00:00Z'],
    [false, undefined],
  ] as const)(
    'reuses title details without including actions and dismisses them when hidden (multiple workspaces: %s, updatedAt: %s)',
    async (multiWorkspace, updatedAt) => {
      vi.useFakeTimers();
      try {
        const props = {
          title: 'Pane details',
          workspaceCwd: '/work/split-project',
          sessionSummary: {
            sessionId: 'session-details',
            workspaceCwd: '/work/split-project',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt,
            hasActivePrompt: false,
            branch: { name: 'codex/split', baseBranch: 'main' },
          },
          onToggleMaximize: vi.fn(),
        };
        if (multiWorkspace) {
          connectionState.capabilities = {
            features: [],
            workspaces: [
              {
                id: 'w0',
                cwd: '/work/web-shell',
                primary: true,
                trusted: true,
              },
              {
                id: 'w1',
                cwd: '/work/split-project',
                displayName: 'Payments API',
                primary: false,
                trusted: true,
              },
            ],
          };
        }
        sessionHasActivePromptValue = true;
        render(props);
        const title = container!.querySelector('[data-slot="popover-anchor"]')!;
        expect(title.textContent).toBe('Pane details');
        expect(title.querySelector('button')).toBeNull();
        const composerFocus = document.createElement('input');
        container!.append(composerFocus);
        composerFocus.focus();
        await act(async () => {
          title.dispatchEvent(new Event('pointerover', { bubbles: true }));
          vi.advanceTimersByTime(300);
        });
        expect(
          document.querySelector('[role="dialog"]')?.textContent,
        ).toContain(multiWorkspace ? 'Payments API' : 'split-project');
        expect(
          document.querySelector('[role="dialog"]')?.textContent,
        ).toContain('codex/split');
        expect(
          document.querySelector('[role="dialog"]')?.textContent,
        ).toContain('Running');
        expect(
          document.querySelector('[role="dialog"]')?.textContent,
        ).toContain(formatDateTime(updatedAt ?? '2026-01-01T00:00:00Z'));
        expect(document.activeElement).toBe(composerFocus);
        rerender({ ...props, hidden: true });
        expect(document.querySelector('[role="dialog"]')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】ワークフロータスクのポーリング可否は、UI 設定（sessionWorkflowEnabled）ではなくデーモンが
  // 対応しているか（supportedCommands.workflowsEnabled）で決まること。
  it('polls workflow tasks from the daemon capability, not the UI setting', async () => {
    connectionState.supportedCommands = { workflowsEnabled: true };
    messagesState = [
      {
        id: 'workflow-group',
        role: 'tool_group',
        tools: [
          {
            callId: 'workflow-call',
            toolName: 'workflow',
            status: 'in_progress',
            args: {},
          },
        ],
      },
    ];
    getWorkflowTasks.mockResolvedValue({
      v: 1,
      sessionId: 'sess-1',
      now: 1_000,
      tasks: [],
    });

    render({ sessionWorkflowEnabled: false });
    await act(async () => Promise.resolve());

    expect(getWorkflowTasks).toHaveBeenCalledWith({ silent: true });
    expect(getTasks).not.toHaveBeenCalled();
  });

  // 【補足】/goal は添付（画像・ファイル・入力注釈）を扱えないので、添付付きならエラーにして下書きを残す（false を返す）こと。
  it.each([
    [
      'images',
      [{ data: 'image-data', media_type: 'image/png' }],
      undefined,
      undefined,
    ],
    ['files', undefined, [{ name: 'notes.txt' }], undefined],
    [
      'input annotations',
      undefined,
      undefined,
      {
        inputAnnotations: [
          {
            start: 15,
            end: 22,
            text: '@notes',
            type: 'file',
            data: { path: 'notes.txt' },
          },
        ],
      },
    ],
  ])(
    'rejects /goal with %s and preserves the draft',
    (_kind, images, files, metadata) => {
      const onError = vi.fn();
      render({ onError });
      let returned: boolean | undefined;

      act(() => {
        returned = latestOnSubmit!(
          '/goal set inspect the attachment',
          images,
          files,
          undefined,
          metadata,
        );
      });

      expect(returned).toBe(false);
      expect(onError).toHaveBeenCalledWith(
        expect.any(Error),
        'Remove attachments before using /goal.',
      );
      expect(controlGoal).not.toHaveBeenCalled();
      expect(transcriptDispatch).not.toHaveBeenCalled();
    },
  );

  // 【補足】ホスト（埋め込み先アプリ）のスラッシュコマンドハンドラが /goal を横取りできること。
  it('lets the host slash handler intercept /goal before the control plane', () => {
    // The prop contract says the host handler runs before Web Shell handles a
    // slash command; the main composer honours that for /goal, so the pane has
    // to as well or an override silently applies on one surface only.
    // ホストのハンドラは Web Shell がスラッシュコマンドを処理する前に実行される、というのが props の契約。
    // メイン入力欄は /goal でもそれに従うので、ペインも従わないと、上書き処理が片方の画面にだけ黙って効くことになる。
    const onSlashCommand = vi.fn(() => true);
    render({ onSlashCommand, onOpenGoals: vi.fn() });
    let returned: boolean | undefined;

    act(() => {
      returned = latestOnSubmit!('/goal pause');
    });

    expect(returned).toBe(true);
    expect(onSlashCommand).toHaveBeenCalled();
    expect(getGoal).not.toHaveBeenCalled();
    expect(controlGoal).not.toHaveBeenCalled();
  });

  it('does not swallow a bare /goal when the pane has no goals view', () => {
    // The side-task pane passes no `onOpenGoals`; consuming the text there
    // opens nothing and shows nothing.
    // サイドタスクのペインは `onOpenGoals` を渡さない。そこでテキストを消費しても、何も開かず何も表示されない。
    // （だから引数なしの /goal は消費せず、エラーを報告して false を返す）
    const onError = vi.fn();
    render({ onError });
    let returned: boolean | undefined;

    act(() => {
      returned = latestOnSubmit!('/goal');
    });

    expect(returned).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'The goals view is not available on this surface.',
    );
  });

  // 【補足】目的（objective）なしの `/goal set` はエラー報告し、入力を消費しないこと。
  it('reports an objective-less /goal set without consuming it', () => {
    const onError = vi.fn();
    render({ onError, onOpenGoals: vi.fn() });
    let returned: boolean | undefined;

    act(() => {
      returned = latestOnSubmit!('/goal set');
    });

    expect(returned).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      '/goal set requires an objective.',
    );
    expect(controlGoal).not.toHaveBeenCalled();
  });

  it('offers Insert only while a turn is running', () => {
    // `insertQueuedPrompt` no-ops at idle, so the affordance has to disappear
    // with it rather than render a button that does nothing.
    // `insertQueuedPrompt` はアイドル時には何もしないので、その操作ボタンも一緒に消えなければならない。
    // 押しても何も起きないボタンを描画してはいけない。
    queuedPromptsMock = [{ id: 1, text: 'held while the Goal runs' } as never];
    connectionState.goalState = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'ship it',
        status: 'active',
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    streamingStateValue = 'idle';
    render();

    expect(testid('pane-queue')?.dataset['canInsertMidTurn']).toBe('false');

    act(() => {
      sessionHasActivePromptValue = true;
      rerender();
    });

    expect(testid('pane-queue')?.dataset['canInsertMidTurn']).toBe('true');

    act(() => {
      sessionHasActivePromptValue = false;
      streamingStateValue = 'responding';
      rerender();
    });

    expect(testid('pane-queue')?.dataset['canInsertMidTurn']).toBe('true');
  });

  it('preserves a /goal command the pane connection cannot deliver', () => {
    // App.tsx applies the broken-connection guard before any slash handling and
    // keeps the text in the composer. Without the same ordering here the branch
    // consumes the text, writes a transcript entry, and only then fails inside
    // `requireSessionForAction` — the typed control is gone.
    // App.tsx はスラッシュコマンド処理より前に「接続が壊れている」ガードを適用し、テキストを入力欄に残す。
    // ここで同じ順序にしないと、分岐がテキストを消費してトランスクリプトに記録し、その後で
    // `requireSessionForAction` の中で失敗する — ユーザーが入力した操作が失われてしまう。
    const onError = vi.fn();
    connectionState = { ...connectionState, status: 'error' };
    render({ onError });
    let returned: boolean | undefined;

    act(() => {
      returned = latestOnSubmit!('/goal pause');
    });

    expect(returned).toBe(false);
    expect(controlGoal).not.toHaveBeenCalled();
    expect(getGoal).not.toHaveBeenCalled();
    expect(appendLocalUserMessage).not.toHaveBeenCalled();
  });

  // 【補足】ゴール制御（一時停止など）の実行中に別クライアントがゴールを置き換えても、制御ボタンはロックされたままで
  // 二重送信できないこと。完了後にロックが外れることも確認する。
  it('keeps goal controls locked when the goal is replaced mid-control', async () => {
    const goalA = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 5,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const goalB = {
      ...goalA,
      goal: {
        ...goalA.goal,
        goalId: 'goal-b',
        revision: 1,
        objective: 'replaced by another client',
        updatedAt: 2,
      },
    };
    const pendingControl = deferred<{ snapshot: typeof goalA }>();
    connectionState.goalState = goalA;
    getGoal.mockResolvedValue({ snapshot: goalA });
    controlGoal.mockReturnValueOnce(pendingControl.promise);
    render();

    const pause = container!.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('pause control was not rendered');
    act(() => pause.click());
    await vi.waitFor(() => expect(controlGoal).toHaveBeenCalledOnce());

    // Another client replaces the goal while the pause is still in flight.
    // 一時停止の要求がまだ処理中の間に、別のクライアントがゴールを置き換える。
    act(() => {
      connectionState = { ...connectionState, goalState: goalB };
      rerender();
    });
    const pauseAfterReplace = container!.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    expect(pauseAfterReplace?.disabled).toBe(true);
    act(() => pauseAfterReplace?.click());
    expect(controlGoal).toHaveBeenCalledOnce();

    await act(async () => pendingControl.resolve({ snapshot: goalB }));
    expect(
      container!.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
      )?.disabled,
    ).toBe(false);
  });

  // 【補足】ゴール制御の前に行う最新スナップショット取得（getGoal）が進行中の間も、制御ボタンをロックすること。
  it('locks goal controls while the current snapshot refresh is in flight', async () => {
    const current = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 5,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    connectionState.goalState = current;
    let resolveGoal:
      | ((value: { snapshot: typeof current }) => void)
      | undefined;
    getGoal.mockReturnValue(
      new Promise((resolve) => {
        resolveGoal = resolve;
      }),
    );
    controlGoal.mockResolvedValue({ snapshot: current });
    render();

    const pause = container!.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('pause control was not rendered');
    act(() => pause.click());

    expect(pause.disabled).toBe(true);
    act(() => pause.click());
    expect(getGoal).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveGoal?.({ snapshot: current });
    });
    expect(controlGoal).toHaveBeenCalledTimes(1);
  });

  // 【補足】onOpenGoals が渡されていればゴール表示ストリップに「Goals ページを開く」ボタンを出すこと。
  it('renders the Goals-page affordance in the pane strip when wired', () => {
    // Split-view panes reach the Goals page through this forward; deleting
    // the `onOpenGoals={onOpenGoals}` line must turn this case red.
    // 分割ビューのペインは、この受け渡しを通じて Goals ページへ行ける。`onOpenGoals={onOpenGoals}` の行を
    // 消したら、このケースは失敗しなければならない。
    const onOpenGoals = vi.fn();
    connectionState.goalState = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    render({ onOpenGoals });

    const openGoals = container!.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] [data-testid="goal-open-goals"]',
    );
    if (!openGoals) throw new Error('goals-page affordance was not rendered');
    act(() => openGoals.click());
    expect(onOpenGoals).toHaveBeenCalledOnce();
  });

  // 【補足】Goals 画面を持たないペインでは移動ボタンを出さないが、ストリップ自体と制御ボタンは残すこと。
  it('hides the Goals-page affordance in a pane without the Goals surface', () => {
    connectionState.goalState = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    render();

    expect(
      container!.querySelector('[data-testid="goal-open-goals"]'),
    ).toBeNull();
    // The strip itself still renders — only the navigation affordance is
    // absent, so the pane keeps its controls.
    // ストリップ自体は描画される — 無いのはナビゲーション用のボタンだけなので、ペインは制御ボタンを保てる。
    expect(
      container!.querySelector('[data-testid="goal-status-strip"]'),
    ).not.toBeNull();
  });

  it('builds the control request from the freshly fetched Goal', async () => {
    // `expectedGoalId`/`expectedRevision` must come from the getGoal round trip,
    // not from the possibly-stale snapshot in connection state, or every
    // control races the daemon's CAS.
    // `expectedGoalId`/`expectedRevision` は getGoal で取り直した値から作らなければならない。接続状態に
    // ある古いかもしれないスナップショットから作ると、すべての制御がデーモン側の CAS（Compare-And-Swap:
    // 期待値と一致した時だけ更新する楽観的排他制御）と競合してしまう。
    const stale = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 5,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const fresh = {
      ...stale,
      goal: { ...stale.goal, revision: 9 },
    };
    connectionState.goalState = stale;
    getGoal.mockResolvedValue({ snapshot: fresh });
    controlGoal.mockResolvedValue({ snapshot: fresh });
    render({ onOpenGoals: vi.fn() });

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
        )!
        .click();
    });
    await vi.waitFor(() => expect(controlGoal).toHaveBeenCalledTimes(1));

    expect(controlGoal).toHaveBeenCalledWith({
      action: 'pause',
      expectedGoalId: 'goal-1',
      expectedRevision: 9,
      reason: GOAL_PAUSE_REASON_COMMAND,
    });

    // `/goal set` maps to a versioned replace against the same fresh snapshot.
    // `/goal set` も同じ最新スナップショットに対する、リビジョン付きの置き換え要求になる。
    act(() => {
      latestOnSubmit!('/goal set ship the other thing');
    });
    await vi.waitFor(() => expect(controlGoal).toHaveBeenCalledTimes(2));
    expect(controlGoal).toHaveBeenLastCalledWith({
      action: 'replace',
      objective: 'ship the other thing',
      expectedGoalId: 'goal-1',
      expectedRevision: 9,
    });
    expect(appendLocalUserMessage).toHaveBeenCalledWith(
      '/goal set ship the other thing',
      undefined,
      { localCommandId: expect.stringMatching(/^local-command:/) },
    );
  });

  // 【補足】ゴール編集ダイアログを開いたままセッションが変わったら、ダイアログを閉じること。
  it('closes the pane Goal edit dialog when its session changes', async () => {
    // Left open, the dialog re-syncs its textarea from the new session's
    // objective and the user edits that Goal believing it is the old one.
    // 開いたままだと、ダイアログは新しいセッションの目的でテキストエリアを再同期し、ユーザーは
    // 古いゴールを編集しているつもりで別のゴールを編集してしまう。
    const goalA = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 5,
        objective: 'session A objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    connectionState.goalState = goalA;
    getGoal.mockResolvedValue({ snapshot: goalA });
    render();

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
        )!
        .click();
    });
    expect(document.querySelector('textarea')).not.toBeNull();

    act(() => {
      connectionState = {
        ...connectionState,
        goalState: {
          ...goalA,
          goal: { ...goalA.goal, goalId: 'goal-b', objective: 'goal B' },
        },
      };
      rerender();
    });

    expect(document.querySelector('textarea')).toBeNull();
  });

  // 【補足】最新スナップショット取得中にペインのセッションが変わったら（ownerVersion を進めて再現）、
  // 取得完了後もゴール制御を送らず、エラーも報告しないこと。
  it('does not dispatch a Goal control after the pane session changes during refresh', async () => {
    const current = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 5,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const pendingGoal = deferred<{ snapshot: typeof current }>();
    const onError = vi.fn();
    connectionState.goalState = current;
    getGoal.mockReturnValueOnce(pendingGoal.promise);
    render({ onError });

    const pause = container!.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('pause control was not rendered');
    act(() => pause.click());
    act(() => {
      ownerVersion += 1;
      connectionState = { ...connectionState, sessionId: 'sess-2' };
      rerender({ onError });
    });
    await act(async () => pendingGoal.resolve({ snapshot: current }));

    expect(controlGoal).not.toHaveBeenCalled();
    // The operation was dropped on purpose; reporting it would show a failure
    // toast for a control the user's own session switch cancelled.
    // この操作は意図的に破棄されたもの。報告すると、ユーザー自身のセッション切替で取り消された操作に対して
    // 失敗のトースト通知を出してしまう。
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】同じセッションへ再接続（reattach）した場合は、処理中（busy）状態がきちんと解除されること。
  it('releases Goal control busy state after a same-session reattach', async () => {
    const current = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 5,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const pendingControl = deferred<{ snapshot: typeof current }>();
    connectionState.goalState = current;
    getGoal.mockResolvedValue({ snapshot: current });
    controlGoal.mockReturnValueOnce(pendingControl.promise);
    render();

    const pause = container!.querySelector<HTMLButtonElement>(
      '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
    );
    if (!pause) throw new Error('pause control was not rendered');
    act(() => pause.click());
    await vi.waitFor(() => expect(controlGoal).toHaveBeenCalledOnce());
    act(() => {
      ownerVersion += 1;
      rerender();
    });
    await act(async () => pendingControl.resolve({ snapshot: current }));

    expect(
      container!.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Pause goal"]',
      )?.disabled,
    ).toBe(false);
  });

  // 【補足】編集中にゴールが消えた場合、「ゴールはもう存在しない」という具体的なエラーを報告すること。
  it('reports an edit failure after the edited Goal disappears', async () => {
    const current = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 5,
        objective: 'ship it',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const pendingGoal = deferred<{
      snapshot: { v: 2; activity: 'idle'; goal: null };
    }>();
    const onError = vi.fn();
    connectionState.goalState = current;
    getGoal.mockReturnValueOnce(pendingGoal.promise);
    render({ onError });

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
        )
        ?.click();
    });
    const save = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Save');
    if (!save) throw new Error('save control was not rendered');
    act(() => save.click());
    act(() => {
      connectionState = {
        ...connectionState,
        goalState: { v: 2, activity: 'idle', goal: null },
      };
      rerender({ onError });
    });
    await act(async () =>
      pendingGoal.resolve({
        snapshot: { v: 2, activity: 'idle', goal: null },
      }),
    );

    expect(onError).toHaveBeenCalledWith(
      // The guard that produces this message is the only protection the
      // pause/resume/clear flows have against dereferencing a null goal, so
      // pin the message rather than "some Error".
      // このメッセージを出すガードは、一時停止/再開/消去の各フローが null のゴールを参照してしまうのを防ぐ唯一の
      // 防御なので、「何らかの Error」ではなくメッセージそのものを固定する。
      expect.objectContaining({ message: 'The goal is no longer available.' }),
      'Failed to edit the goal',
    );
  });

  // 【補足】セッション変更後に古いゴール編集が成功（resolve）/失敗（reject）しても、結果を無視すること。
  it.each(['resolve', 'reject'] as const)(
    'ignores a stale Goal edit %s after the pane session changes',
    async (outcome) => {
      const goalA = {
        v: 2 as const,
        activity: 'running' as const,
        goal: {
          goalId: 'goal-a',
          revision: 5,
          objective: 'session A objective',
          status: 'active' as const,
          evidenceCursor: { recordId: 'record-a' },
          turnCount: 1,
          activeTimeMs: 10,
          createdAt: 1,
          updatedAt: 1,
        },
      };
      const goalB = {
        ...goalA,
        goal: {
          ...goalA.goal,
          goalId: 'goal-b',
          revision: 1,
          objective: 'session B objective',
        },
      };
      let resolveEdit!: (value: { snapshot: typeof goalA }) => void;
      let rejectEdit!: (error: Error) => void;
      const edit = new Promise<{ snapshot: typeof goalA }>(
        (resolve, reject) => {
          resolveEdit = resolve;
          rejectEdit = reject;
        },
      );
      connectionState.goalState = goalA;
      getGoal.mockResolvedValue({ snapshot: goalA });
      controlGoal.mockReturnValueOnce(edit);
      render();

      const editA = container!.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
      );
      if (!editA) throw new Error('session A edit control was not rendered');
      act(() => editA.click());
      const saveA = [
        ...document.querySelectorAll<HTMLButtonElement>('button'),
      ].find((button) => button.textContent === 'Save');
      if (!saveA) throw new Error('session A save control was not rendered');
      act(() => saveA.click());
      await vi.waitFor(() => expect(controlGoal).toHaveBeenCalledTimes(1));

      act(() => {
        ownerVersion += 1;
        connectionState = {
          ...connectionState,
          sessionId: 'sess-2',
          goalState: goalB,
        };
        rerender();
      });
      const editB = container!.querySelector<HTMLButtonElement>(
        '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
      );
      if (!editB) throw new Error('session B edit control was not rendered');
      expect(editB.disabled).toBe(false);
      act(() => editB.click());
      expect(document.querySelector('textarea')).not.toBeNull();

      await act(async () => {
        if (outcome === 'resolve') resolveEdit({ snapshot: goalA });
        else rejectEdit(new Error('session A edit failed'));
        await Promise.resolve();
      });

      expect(document.querySelector('textarea')).not.toBeNull();
      expect(document.querySelector('[role="alert"]')).toBeNull();
    },
  );

  // 【補足】同じセッション内でゴールが置き換えられた場合、古いゴールに対する編集は拒否されること。
  it('rejects a Goal edit when the same session replaces the goal', async () => {
    const goalA = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 5,
        objective: 'goal A',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-a' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    const goalB = {
      ...goalA,
      goal: { ...goalA.goal, goalId: 'goal-b', objective: 'goal B' },
    };
    const pendingGoal = deferred<{ snapshot: typeof goalB }>();
    const onError = vi.fn();
    connectionState.goalState = goalA;
    getGoal.mockReturnValueOnce(pendingGoal.promise);
    render({ onError });

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="goal-status-strip"] button[aria-label="Edit goal"]',
        )
        ?.click();
    });
    const save = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Save');
    if (!save) throw new Error('save control was not rendered');
    act(() => save.click());
    act(() => {
      connectionState = { ...connectionState, goalState: goalB };
      rerender({ onError });
    });
    await act(async () => pendingGoal.resolve({ snapshot: goalB }));

    expect(controlGoal).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'Failed to edit the goal',
    );
  });

  // 【補足】読み取り専用（readOnly）では、ツール承認は可能だがキューの編集操作は隠すこと。
  it('read-only allows tool approvals and hides queue mutations', () => {
    pendingPermission = { id: 'perm-1', toolName: 'write_file', rawInput: {} };
    queuedPromptsMock = [
      {
        id: 1,
        text: 'queued next',
        midTurnState: 'queued',
        midTurnMessageId: '1',
      },
    ];
    render({ readOnly: true });
    expect(latestChatEditorProps).toBeUndefined();
    expect(testid('pane-approval')).not.toBeNull();
    expect(testid('pane-queue')).toBeNull();
  });

  // 【補足】読み取り専用では停止状態の表示は保ちつつ、「再開」ボタンは出さないこと。
  it('read-only keeps the stopped status without offering resume', () => {
    connectionState.runtimeStopped = true;
    render({ readOnly: true });
    const stopped = testid('workspace-runtime-stopped');
    expect(stopped).not.toBeNull();
    expect(stopped?.querySelector('button')).toBeNull();
  });

  // 【補足】ペイン内のモニター詳細を、共有の右パネルで開けること。
  it('opens a pane monitor in the shared right panel', async () => {
    connectionState.capabilities = {
      features: ['session_monitor_tool_correlation'],
    };
    const monitor = {
      kind: 'monitor',
      id: 'monitor-1',
      label: 'monitor-label',
      description: 'watch pane logs',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      command: 'tail -f pane.log',
      eventCount: 1,
      droppedLines: 0,
      toolUseId: 'monitor-call',
    };
    getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'sess-1',
      now: 11,
      tasks: [monitor],
    });
    const onOpenMonitor = vi.fn();

    render({ onOpenMonitor });

    let opened = false;
    await act(async () => {
      opened =
        (await latestMonitorDetailsOnOpen?.({
          callId: 'monitor-call',
          toolName: 'monitor',
          status: 'completed',
        })) ?? false;
    });

    expect(opened).toBe(true);
    expect(getTasks).toHaveBeenCalledOnce();
    expect(onOpenMonitor).toHaveBeenCalledWith(
      monitor,
      'sess-1',
      daemonActions,
    );
  });

  // 【補足】別ペインのセッション向けに返ってきたモニターは開かないこと（セッションの取り違え防止）。
  it('does not open a monitor returned for another pane session', async () => {
    connectionState.capabilities = {
      features: ['session_monitor_tool_correlation'],
    };
    getTasks.mockResolvedValue({
      v: 1,
      sessionId: 'other-session',
      now: 11,
      tasks: [],
    });
    const onOpenMonitor = vi.fn();

    render({ onOpenMonitor });

    let opened = true;
    await act(async () => {
      opened =
        (await latestMonitorDetailsOnOpen?.({
          callId: 'monitor-call',
          toolName: 'monitor',
          status: 'completed',
        })) ?? false;
    });

    expect(opened).toBe(false);
    expect(onOpenMonitor).not.toHaveBeenCalled();
  });

  // 【補足】カスタマイズで指定した入力欄フッターが、ペインのエディタ直後に描画されること。
  it('renders the custom composer footer directly after the pane editor', () => {
    const footerProps: WebShellComposerToolbarRenderInfo[] = [];
    const ComposerFooter = (props: WebShellComposerToolbarRenderInfo) => {
      footerProps.push(props);
      return <div data-testid="pane-composer-footer">pane footer</div>;
    };

    render({}, { renderComposerFooter: ComposerFooter });

    const composer = container!.querySelector('[data-web-shell-composer]');
    const footer = testid('pane-composer-footer');
    expect(composer?.nextElementSibling).toBe(footer);
    expect(footer?.parentElement).toBe(composer?.parentElement);
    expect(footerProps.at(-1)).toEqual({
      disabled: false,
      isRunning: false,
      currentMode: 'default',
      currentModel: '',
      sessionName: 'Refactor core',
    });
  });

  // 【補足】フッターがペイン単位の状態（応答中など）の変化に合わせて更新されること。
  it('updates the custom composer footer with pane-scoped state', () => {
    const footerProps: WebShellComposerToolbarRenderInfo[] = [];
    const ComposerFooter = (props: WebShellComposerToolbarRenderInfo) => {
      footerProps.push(props);
      return <div data-testid="pane-composer-footer" />;
    };
    const customization = { renderComposerFooter: ComposerFooter };
    render({}, customization);

    streamingStateValue = 'responding';
    connectionState.catchingUp = true;
    connectionState.currentMode = 'plan';
    connectionState.currentModel = 'qwen-next';
    connectionState.displayName = 'Pane Two';
    rerender({}, customization);

    expect(footerProps.at(-1)).toEqual({
      disabled: false,
      isRunning: true,
      currentMode: 'plan',
      currentModel: 'qwen-next',
      sessionName: 'Pane Two',
    });

    connectionState.catchingUp = false;
    pendingPermission = {
      id: 'perm-1',
      toolName: 'write_file',
      rawInput: {},
    };
    rerender({}, customization);

    expect(latestChatEditorProps.disabled).toBe(true);
    expect(footerProps.at(-1)?.disabled).toBe(true);
  });

  // 【補足】承認待ちの間はペインの入力欄（エディタとストリーミング表示）を隠すこと。
  it('hides the pane composer while an approval is pending', () => {
    pendingPermission = { id: 'perm-1', toolName: 'write_file', rawInput: {} };
    render();
    expect(testid('pane-approval')).not.toBeNull();
    expect(latestToolApprovalProps?.showBrowserNotifications).toBe(true);
    // The streaming status and the editor share the approval-hidden wrapper,
    // so neither lingers below the dialog.
    // ストリーミング表示とエディタは「承認中は隠す」ラッパーを共有しているので、どちらもダイアログの下に残らない。
    expect(testid('pane-streaming')?.parentElement?.className).toContain(
      'composerHidden',
    );
    expect(
      container!.querySelector('[data-web-shell-composer]')?.parentElement
        ?.className,
    ).toContain('composerHidden');
  });

  // 【補足】プラン承認時は、デーモンが報告したプラン実行ポリシー（planExecutionMode）だけを使うこと。
  it.each([undefined, 'yolo'])(
    'uses only the reported Plan execution policy for approval: %s',
    (planExecutionMode) => {
      connectionState.currentMode = 'plan';
      connectionState.planExecutionMode = planExecutionMode;
      pendingPermission = {
        id: 'plan-approval',
        toolName: 'exit_plan_mode',
        toolKind: 'switch_mode',
        options: [],
      };
      render();
      expect(latestToolApprovalProps?.planExecutionMode).toBe(
        planExecutionMode,
      );
    },
  );

  // 【補足】プラン承認中は入力欄を隠し、承認が解決したら元に戻すこと。
  it('hides the composer during plan approval and restores it after resolution', () => {
    connectionState.currentMode = 'plan';
    connectionState.planExecutionMode = 'default';
    pendingPermission = {
      id: 'perm-plan',
      toolName: 'exit_plan_mode',
      toolKind: 'switch_mode',
      options: [{ id: 'restore_previous', kind: 'allow_once' }],
      content: [],
    };
    render();
    const composerWrapper = () =>
      container!.querySelector('[data-web-shell-composer]')?.parentElement;
    expect(composerWrapper()?.className).toContain('composerHidden');
    expect(testid('pane-approval')).not.toBeNull();
    expect(submitPermission).not.toHaveBeenCalled();

    pendingPermission = null;
    rerender();
    expect(composerWrapper()?.className).not.toContain('composerHidden');
    expect(testid('pane-approval')).toBeNull();
  });

  // 【補足】承認が解決した後にペインの入力欄が復帰すること。
  it('restores the pane composer after the approval resolves', () => {
    pendingPermission = { id: 'perm-1', toolName: 'write_file', rawInput: {} };
    render();
    expect(
      container!.querySelector('[data-web-shell-composer]')?.parentElement
        ?.className,
    ).toContain('composerHidden');

    pendingPermission = null;
    rerender();
    expect(testid('pane-approval')).toBeNull();
    expect(
      container!.querySelector('[data-web-shell-composer]')?.parentElement
        ?.className,
    ).not.toContain('composerHidden');
  });

  // 【補足】フッターが未指定、または null を返す場合は余計な DOM を追加しないこと。
  it('adds no composer footer DOM when omitted or returning null', () => {
    render();
    const composer = container!.querySelector('[data-web-shell-composer]');
    const children = Array.from(composer?.parentElement?.children ?? []);
    expect(composer?.nextElementSibling).toBeNull();
    expect(latestChatEditorProps.disabled).toBe(false);

    rerender({}, { renderComposerFooter: () => null });

    const nullComposer = container!.querySelector('[data-web-shell-composer]');
    expect(nullComposer?.nextElementSibling).toBeNull();
    expect(
      Array.from(nullComposer?.parentElement?.children ?? []),
    ).toHaveLength(children.length);
  });

  // 【補足】ここからはヘッダー・ツールバー・ワークスペース表示・音声入力（Voice）の紐付けなど表示系のテスト。
  // セッションのトランスクリプトとヘッダーのラベルが描画されること。
  it('renders the session transcript and header label', () => {
    render({ title: 'Refactor core' });
    expect(testid('pane-messages')?.textContent).toBe('1');
    expect(container!.textContent).toContain('Refactor core');
  });

  // 【補足】他のパネルに埋め込まれた（embedded）場合は自分のヘッダー枠を出さないこと。
  it('omits its frame header when embedded in another panel', () => {
    render({ title: 'Side task', embedded: true });
    expect(container!.querySelector('header')).toBeNull();
    expect(testid('pane-messages')).not.toBeNull();
  });

  // 【補足】利用できないモデル一覧を入力欄（モデルピッカー）へ渡すこと。
  it('threads unavailable models onto its composer', () => {
    const unavailableModels = [
      { id: 'qwen-max', label: 'Qwen Max', tooltip: 'Need Pro' },
    ];
    const mountUnavailableModelTooltip = () => null;
    render({ unavailableModels, mountUnavailableModelTooltip });
    expect(latestChatEditorProps.unavailableModels).toEqual(unavailableModels);
    expect(latestChatEditorProps.mountUnavailableModelTooltip).toBe(
      mountUnavailableModelTooltip,
    );
  });

  // 【補足】モデルピッカーの内容は、そのペインと接続中のデーモンに限定されること。
  it('scopes model picker content to its own pane and connected daemon', () => {
    connectionState.currentModel = 'pane-model';
    render({ workspaceCwd: '/pane-workspace' });
    expect(latestChatEditorProps.modelPickerScope).toEqual({
      sessionId: 'sess-1',
      workspaceCwd: '/pane-workspace',
      daemonBaseUrl: 'https://pane.example/daemon/proxy',
    });
    expect(latestChatEditorProps.currentModel).toBe('pane-model');

    const initialScope = latestChatEditorProps.modelPickerScope;
    messagesState = [
      ...messagesState,
      { id: 'm2', role: 'assistant', content: 'Streaming delta' },
    ];
    rerender({ workspaceCwd: '/pane-workspace' });
    expect(latestChatEditorProps.modelPickerScope).toBe(initialScope);

    connectionState.sessionId = 'other-pane-session';
    rerender({ workspaceCwd: '/other-pane-workspace' });
    expect(latestChatEditorProps.modelPickerScope).toEqual({
      sessionId: 'other-pane-session',
      workspaceCwd: '/other-pane-workspace',
      daemonBaseUrl: 'https://pane.example/daemon/proxy',
    });
  });

  // 【補足】Plan の項目は明示的に有効化された時だけ表示し、無効化されたら消すこと。
  it('shows the Plan entry only when explicitly enabled and hides it on removal', () => {
    render();
    expect(latestChatEditorProps.visibleToolbarActions).not.toContain('plan');
    rerender({ planControlVisible: true });
    expect(latestChatEditorProps.visibleToolbarActions).toContain('plan');
    rerender();
    expect(latestChatEditorProps.visibleToolbarActions).not.toContain('plan');
  });

  // 【補足】ワークスペースが 1 つだけのデーモンでは、ツールバーにワークスペースチップを出さないこと。
  it('adds no workspace toolbar chip on a single-workspace daemon', () => {
    render({ title: 'Refactor core', workspaceCwd: '/w' });
    expect(latestChatEditorProps.visibleToolbarActions).toContain('addMenu');
    expect(latestChatEditorProps.visibleToolbarActions).not.toContain(
      'workspace',
    );
    expect(latestChatEditorProps.workspaceName).toBeUndefined();
  });

  // 【補足】ホストの @ メンション用 props を ChatEditor へそのまま流さないこと。
  it('does not thread host at mention props onto ChatEditor', () => {
    render(
      { title: 'Refactor core' },
      {
        atProviders: [
          {
            id: 'tables',
            label: 'Tables',
            async search() {
              return [];
            },
          },
        ],
        builtinAtProviders: { exclude: ['extensions'] },
      },
    );
    expect(latestChatEditorProps.atProviders).toBeUndefined();
    expect(latestChatEditorProps.builtinAtProviders).toBeUndefined();
  });

  // 【補足】分割表示ではワークスペースをヘッダーに出し、ツールバーのチップは埋め込み時だけ出すこと。
  it('keeps the workspace in the split header and only shows the toolbar chip when embedded', () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/work/web-shell',
      workspaces: [
        { id: 'w0', cwd: '/work/web-shell', primary: true, trusted: true },
        {
          id: 'w1',
          cwd: '/work/api',
          displayName: 'Payments API',
          primary: false,
          trusted: true,
        },
      ],
    };
    // The split view hands each pane its own workspace explicitly.
    // 分割ビューは各ペインに、それぞれのワークスペースを明示的に渡す。
    render({ title: 'Add pagination', workspaceCwd: '/work/api' });
    expect(latestChatEditorProps.visibleToolbarActions).not.toContain(
      'workspace',
    );
    expect(
      container!.querySelector('[data-web-shell-pane-workspace]')?.textContent,
    ).toContain('Payments API');

    rerender({
      title: 'Add pagination',
      workspaceCwd: '/work/api',
      embedded: true,
    });
    expect(container!.querySelector('header')).toBeNull();
    expect(latestChatEditorProps.visibleToolbarActions).toContain('workspace');
    expect(latestChatEditorProps.workspaceName).toBe('Payments API');
    expect(latestChatEditorProps.workspaceTitle).toBe('/work/api');
    // The chip carries the pane's stable accent color (api is the 2nd workspace
    // → the 2nd palette color) so it stays distinct when it collapses to an icon.
    // チップにはペイン固有の安定したアクセント色が付く（api は 2 番目のワークスペース → パレットの 2 番目の色）。
    // これにより、チップがアイコンに縮んでも区別がつく。
    expect(latestChatEditorProps.workspaceColor).toBe('green');
  });

  // 【補足】分割ペインの音声入力（Voice）は、接続中のセカンダリワークスペースとそのリビジョンに紐付けること。
  // 以下の Voice 系テストは、音声入力の結果が別のワークスペースへ送られないことを保証する。
  it('binds split Voice to the connected secondary workspace and revision', () => {
    connectionState.workspaceCwd = '/work/api';
    connectionState.capabilities = {
      features: ['workspace_qualified_voice'],
      workspaceCwd: '/work/web-shell',
      workspaces: [
        { id: 'w0', cwd: '/work/web-shell', primary: true, trusted: true },
        { id: 'w1', cwd: '/work/api', primary: false, trusted: true },
      ],
    };

    render({
      workspaceCwd: '/work/api',
      voiceUserRevision: 3,
      voiceWorkspaceRevisions: {
        '["workspace-qualified","id","w1","/work/api"]': 5,
      },
    });

    expect(latestChatEditorProps.voiceTarget).toMatchObject({
      route: 'workspace-qualified',
      cwd: '/work/api',
      selector: { kind: 'id', value: 'w1' },
      sessionId: 'sess-1',
      streamPath: 'workspaces/w1/voice/stream',
    });
    expect(latestChatEditorProps.voiceStatusRevision).toEqual({
      user: 3,
      workspace: 5,
    });
    expect(latestChatEditorProps.composerIntegrations).toBe(
      DAEMON_COMPOSER_INTEGRATIONS,
    );
    expect(latestTranscriptViewportProps.sessionViewportComponent).toBe(
      DaemonTranscriptViewport,
    );
  });

  // 【補足】ワークスペース一覧が無い旧来の構成では、Voice をプライマリワークスペースに紐付けること。
  it('binds split Voice to the legacy primary workspace without a workspace list', () => {
    connectionState.capabilities = {
      features: ['voice_transcribe'],
      workspaceCwd: '/w',
    };

    render({ workspaceCwd: '/w' });

    expect(latestChatEditorProps.voiceTarget).toMatchObject({
      route: 'legacy-primary',
      cwd: '/w',
      sessionId: 'sess-1',
      streamPath: 'voice/stream',
    });
  });

  // 【補足】承認待ちの間も、動作中の Voice の所有者（owner）を変えないこと。
  it('keeps an active split Voice owner stable while approval is pending', () => {
    connectionState.capabilities = {
      features: ['voice_transcribe'],
      workspaceCwd: '/w',
    };
    render({ workspaceCwd: '/w' });
    const voiceTarget = latestChatEditorProps.voiceTarget;
    const voiceStatusRevision = latestChatEditorProps.voiceStatusRevision;
    expect(voiceTarget).toBeDefined();

    pendingPermission = { id: 'perm-1', toolName: 'write_file', rawInput: {} };
    rerender({ workspaceCwd: '/w' });

    expect(latestChatEditorProps.dialogOpen).toBe(true);
    expect(latestChatEditorProps.disabled).toBe(true);
    expect(latestChatEditorProps.voiceTarget).toBe(voiceTarget);
    expect(latestChatEditorProps.voiceStatusRevision).toBe(voiceStatusRevision);
  });

  // 【補足】Voice は、マージ済みの登録ワークスペース一覧を使うこと。
  it('uses the merged registered workspace list for split Voice', () => {
    connectionState.workspaceCwd = '/work/locked';
    connectionState.capabilities = {
      features: ['workspace_qualified_voice'],
      workspaceCwd: '/work/web-shell',
      workspaces: [
        { id: 'w0', cwd: '/work/web-shell', primary: true, trusted: true },
      ],
    };

    render({
      workspaceCwd: '/work/locked',
      voiceWorkspaces: [
        { id: 'w0', cwd: '/work/web-shell', primary: true, trusted: true },
        {
          id: 'locked',
          cwd: '/work/locked',
          primary: false,
          trusted: true,
        },
      ],
    });

    expect(latestChatEditorProps.voiceTarget).toMatchObject({
      route: 'workspace-qualified',
      cwd: '/work/locked',
      selector: { kind: 'id', value: 'locked' },
      streamPath: 'workspaces/locked/voice/stream',
    });
  });

  // 【補足】ワークスペースが一致しない時や非表示の時は、Voice を無効にする（fail closed: 安全側に倒す）こと。
  it('fails closed on split workspace mismatch and while hidden', () => {
    connectionState.workspaceCwd = '/work/api';
    connectionState.capabilities = {
      features: ['workspace_qualified_voice'],
      workspaceCwd: '/work/web-shell',
      workspaces: [
        { id: 'w0', cwd: '/work/web-shell', primary: true, trusted: true },
        { id: 'w1', cwd: '/work/api', primary: false, trusted: true },
      ],
    };

    render({ workspaceCwd: '/work/other' });
    expect(latestChatEditorProps.voiceTarget).toBeUndefined();

    rerender({ workspaceCwd: '/work/api', hidden: true });
    expect(latestChatEditorProps.voiceTarget).toBeUndefined();
  });

  // 【補足】複数ワークスペースのデーモンでは、ペインのヘッダーにワークスペース名タグを出すこと。
  it('surfaces the workspace in the pane header on a multi-workspace daemon', () => {
    connectionState.capabilities = {
      features: [],
      workspaceCwd: '/work/web-shell',
      workspaces: [
        { id: 'w0', cwd: '/work/web-shell', primary: true, trusted: true },
        {
          id: 'w1',
          cwd: '/work/api',
          displayName: 'Payments API',
          primary: false,
          trusted: true,
        },
      ],
    };
    render({ title: 'Add pagination', workspaceCwd: '/work/api' });
    // The header tag (always visible at the top, unlike the composer chip that
    // collapses on a narrow split) names the workspace and carries its full cwd
    // in a hover tooltip.
    // ヘッダーのタグ（狭い分割表示で縮む入力欄のチップと違い、常に上部に表示される）はワークスペース名を示し、
    // ホバー時のツールチップに完全な cwd を持つ。
    const tag = container!.querySelector('[data-web-shell-pane-workspace]');
    expect(tag).not.toBeNull();
    expect(tag!.textContent).toContain('Payments API');
    expect(tag!.getAttribute('title')).toBe('/work/api');
  });

  // 【補足】ワークスペースが 1 つだけならヘッダーのタグを出さないこと。
  it('omits the header workspace tag on a single-workspace daemon', () => {
    render({ title: 'Refactor core', workspaceCwd: '/w' });
    expect(
      container!.querySelector('[data-web-shell-pane-workspace]'),
    ).toBeNull();
  });

  // 【補足】ペインで読み込んだ成果物（artifacts）を、外側のパネルの所有者へ報告すること。
  it('reports loaded pane artifacts to the outer panel owner', async () => {
    const onPaneArtifactsChange = vi.fn();
    connectionState.capabilities = { features: ['session_artifacts'] };
    const artifact = {
      id: 'artifact-1',
      title: 'Report',
      kind: 'html',
      storage: 'workspace',
      workspacePath: 'reports/a.html',
      updatedAt: '2026-07-10T00:00:00Z',
    };
    loadArtifacts.mockResolvedValueOnce({ artifacts: [artifact] });

    render({ onPaneArtifactsChange });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onPaneArtifactsChange).toHaveBeenLastCalledWith('sess-1', [
      artifact,
    ]);
  });

  // 【補足】ターン出力を開く要求に、ペイン自身のセッション識別情報を付けること（どのセッションの出力か判別するため）。
  it('stamps its session identity on turn-output open requests', () => {
    const onRightPanelOpen = vi.fn();
    render({ onRightPanelOpen });

    act(() => {
      testid('pane-open-turn-output')?.click();
    });

    expect(onRightPanelOpen).toHaveBeenCalledWith({
      id: 'artifact:turn-artifact',
      kind: 'artifact',
      title: 'Turn artifact',
      turnId: 'turn-1',
      artifactId: 'turn-artifact',
      artifact: { id: 'turn-artifact', title: 'Turn artifact' },
      workspaceCwd: '/w',
      sourceSessionId: 'sess-1',
    });
  });

  // 【補足】添付のプレビュー前に、ペインのセッション経由でデーモンの添付を読み込むこと。
  it('reads daemon attachments through the pane session before previewing', async () => {
    const onRightPanelOpen = vi.fn();
    render({ onRightPanelOpen });

    await act(async () => {
      testid('pane-open-attachment')?.click();
      await Promise.resolve();
    });

    expect(readAttachment).toHaveBeenCalledWith('attachment-1');
    expect(onRightPanelOpen).toHaveBeenCalledWith({
      id: 'attachment:attachment-1',
      kind: 'attachment',
      title: 'data.json',
      turnId: 'sess-1',
      attachmentId: 'attachment-1',
      mimeType: 'application/json',
      data: expect.any(Blob),
      workspaceCwd: '/w',
      sourceSessionId: 'sess-1',
    });
  });

  // 【補足】ここからはプロンプト送信の経路（直接送信/キュー投入/スラッシュコマンド）のテスト。
  // アイドル時は直接送信し、ペインがすぐ読み込み中状態に入ること。
  it('sends an idle prompt directly so the pane enters loading immediately', () => {
    render();
    act(() =>
      testid('pane-submit')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt).toHaveBeenCalledWith('hello there', {
      submittedPrompt: 'hello there',
      idempotencyKey: expect.any(String),
      onAdmissionStarted: expect.any(Function),
      onAdmitted: expect.any(Function),
    });
    expect(clearFollowup).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】ゴール状態がまだハイドレーション中でも、アイドルなら直接送信すること。
  it('sends an idle prompt while the Goal state is still hydrating', () => {
    connectionState = { ...connectionState, goalState: undefined };
    render();

    act(() =>
      testid('pane-submit')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】ハイドレーション中でもセッションがアクティブ（実行中）ならキューに入れること。
  it('inserts a hydrating prompt while the session is active', () => {
    connectionState = { ...connectionState, goalState: undefined };
    streamingStateValue = 'responding';
    render();

    act(() =>
      testid('pane-submit')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );

    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).toHaveBeenCalled();
    expect(queuedPromptStreamingState).toBe('responding');
    expect(queuedPromptSessionHasActivePrompt).toBe(false);
  });

  // 【補足】最初のストリームイベントがペインに届く前（送信直後）でも、次のプロンプトはキューに入れること。
  it('inserts a prompt before the first stream event reaches the pane', () => {
    sessionHasActivePromptValue = true;
    render();

    act(() =>
      testid('pane-submit')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );

    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).toHaveBeenCalled();
    expect(queuedPromptStreamingState).toBe('idle');
    expect(queuedPromptSessionHasActivePrompt).toBe(true);

    sendPrompt.mockClear();
    enqueuePrompt.mockClear();
    act(() => {
      sessionHasActivePromptValue = false;
      rerender();
    });
    act(() =>
      testid('pane-submit')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );

    expect(queuedPromptStreamingState).toBe('idle');
    expect(queuedPromptSessionHasActivePrompt).toBe(false);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】アクティブなゴールが既知でも、アイドル時は直接送信すること。
  it('sends an idle prompt when an active Goal is known', () => {
    connectionState.goalState = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'ship it',
        status: 'active',
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 1,
        activeTimeMs: 10,
        createdAt: 1,
        updatedAt: 1,
      },
    };
    render();

    act(() =>
      testid('pane-submit')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(enqueuePrompt).not.toHaveBeenCalled();

    sendPrompt.mockClear();
    let accepted: boolean | undefined;
    act(() => {
      accepted = latestOnSubmit!('/deploy production');
    });
    expect(accepted).toBe(false);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】ゴール状態のハイドレーション中は、転送されるスラッシュコマンドをブロックすること（アイドル/応答中の両方）。
  it.each(['idle', 'responding'] as const)(
    'blocks a forwarded slash command while Goal state is hydrating (%s)',
    (streamingState) => {
      streamingStateValue = streamingState;
      connectionState = { ...connectionState, goalState: undefined };
      render();

      let accepted: boolean | undefined;
      act(() => {
        accepted = latestOnSubmit!('/deploy production');
      });

      expect(accepted).toBe(false);
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(enqueuePrompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】ホストがスラッシュコマンドを処理した場合、ペインは何もしないこと。
  it('lets the host handle a slash command', () => {
    const onSlashCommand = vi.fn(() => true);
    render({ onSlashCommand });
    let returned: boolean | undefined;

    act(() => {
      returned = latestOnSubmit!('/deploy production');
    });

    expect(returned).toBe(true);
    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'deploy',
      args: 'production',
      input: '/deploy production',
    });
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】ホストが処理しなかったスラッシュコマンドはデーモンへ転送すること。
  it('forwards a slash command the host does not handle', () => {
    const onSlashCommand = vi.fn();
    render({ onSlashCommand });

    act(() => {
      latestOnSubmit!('/deploy staging');
    });

    expect(onSlashCommand).toHaveBeenCalledTimes(1);
    expect(sendPrompt).toHaveBeenCalledWith('/deploy staging', {
      submittedPrompt: '/deploy staging',
      idempotencyKey: expect.any(String),
      onAdmissionStarted: expect.any(Function),
      onAdmitted: expect.any(Function),
    });
  });

  // 【補足】実行中のペインでは、転送するスラッシュコマンドをキューに入れること。
  it('queues a forwarded slash command while the pane is running', () => {
    streamingStateValue = 'responding';
    const onSlashCommand = vi.fn();
    render({ onSlashCommand });

    act(() => {
      latestOnSubmit!('/deploy staging');
    });

    expect(onSlashCommand).toHaveBeenCalledTimes(1);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).toHaveBeenCalledWith(
      '/deploy staging',
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      '/deploy staging',
    );
  });

  // 【補足】切断中でもホストはスラッシュコマンドを処理できること。
  it('lets the host handle a slash command while the pane is disconnected', () => {
    connectionState.status = 'disconnected';
    const onSlashCommand = vi.fn(() => true);
    render({ onSlashCommand });

    act(() => {
      latestOnSubmit!('/deploy staging');
    });

    expect(onSlashCommand).toHaveBeenCalledTimes(1);
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】ホストのスラッシュハンドラが例外を投げたら報告し、既定の処理を続けること。
  it('reports a host slash command error and continues default handling', () => {
    const error = new Error('host handler exploded');
    const onSlashCommand = vi.fn(() => {
      throw error;
    });
    const onError = vi.fn();
    render({ onSlashCommand, onError });

    act(() => {
      latestOnSubmit!('/deploy staging');
    });

    expect(onError).toHaveBeenCalledWith(
      error,
      'onSlashCommand callback failed',
    );
    expect(sendPrompt).toHaveBeenCalledWith('/deploy staging', {
      submittedPrompt: '/deploy staging',
      idempotencyKey: expect.any(String),
      onAdmissionStarted: expect.any(Function),
      onAdmitted: expect.any(Function),
    });
  });

  // 【補足】`/usr/...` のような絶対パスをスラッシュコマンドとして扱わないこと。
  it('does not treat an absolute path as a slash command', () => {
    const onSlashCommand = vi.fn(() => true);
    render({ onSlashCommand });

    act(() => {
      latestOnSubmit!('/usr/local/bin/tool');
    });

    expect(onSlashCommand).not.toHaveBeenCalled();
    expect(sendPrompt).toHaveBeenCalledWith('/usr/local/bin/tool', {
      submittedPrompt: '/usr/local/bin/tool',
      idempotencyKey: expect.any(String),
      onAdmissionStarted: expect.any(Function),
      onAdmitted: expect.any(Function),
    });
  });

  // 【補足】アイドル時の送信は、デーモンが受理（admission）して初めて確定（commit: 入力欄クリアなど）すること。
  it('commits an idle prompt only after daemon admission', () => {
    render();
    const commit = vi.fn();
    let returned: boolean | undefined;
    act(() => {
      returned = latestOnSubmit!('hi', undefined, undefined, commit);
    });
    expect(returned).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    act(() => sendPromptAdmit!());
    expect(catalogController.promptAdmitted).toHaveBeenCalledWith(
      '/w',
      'sess-1',
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(clearFollowup).toHaveBeenCalledTimes(1);
  });

  // 【補足】ワークスペースが一致しない場合、プロンプト受理をカタログ（セッション一覧）に帰属させないこと。
  it('does not attribute prompt admission across a workspace mismatch', () => {
    connectionState.workspaceCwd = '/other';
    render({ workspaceCwd: '/w' });

    act(() => {
      latestOnSubmit!('hi');
      sendPromptAdmit!();
    });

    expect(catalogController.promptAdmitted).not.toHaveBeenCalled();
  });

  // 【補足】所有するワークスペースが無い場合はカタログを更新しないこと。
  it('does not update a catalog without an owning workspace', () => {
    connectionState.workspaceCwd = undefined;
    render();

    act(() => {
      latestOnSubmit!('hi');
      sendPromptAdmit!();
    });

    expect(catalogController.promptAdmitted).not.toHaveBeenCalled();

    streamingStateValue = 'responding';
    rerender();
    act(() => {
      latestOnSubmit!('queued next');
    });
    expect(catalogController.invalidateWorkspace).not.toHaveBeenCalled();

    streamingStateValue = 'idle';
    rerender();
    expect(catalogController.turnCompleted).not.toHaveBeenCalled();
  });

  // 【補足】アイドル時の送信で画像も一緒に転送すること。
  it('forwards images with an idle prompt', () => {
    const images = [{ data: 'image-data', media_type: 'image/png' }];
    render();
    act(() => {
      latestOnSubmit!('with image', images);
    });
    expect(sendPrompt).toHaveBeenCalledWith('with image', {
      submittedPrompt: 'with image',
      idempotencyKey: expect.any(String),
      images,
      onAdmissionStarted: expect.any(Function),
      onAdmitted: expect.any(Function),
    });
  });

  // 【補足】画像だけのプロンプトも送信でき、最初のテキストでセッション名を付ける資格は保たれること。
  it('submits image-only prompts and preserves first-text naming eligibility', () => {
    const images = [{ data: 'image-data', media_type: 'image/png' }];
    const onFirstPromptAdmitted = vi.fn();
    render({ onFirstPromptAdmitted });

    act(() => {
      latestOnSubmit!('', images);
    });
    expect(sendPrompt).toHaveBeenCalledWith('', {
      submittedPrompt: '',
      idempotencyKey: expect.any(String),
      images,
      onAdmissionStarted: expect.any(Function),
      onAdmitted: expect.any(Function),
    });
    act(() => sendPromptAdmit!());
    expect(onFirstPromptAdmitted).not.toHaveBeenCalled();

    act(() => {
      latestOnSubmit!('name this task');
    });
    act(() => sendPromptAdmit!());
    expect(onFirstPromptAdmitted).toHaveBeenCalledOnce();
    expect(onFirstPromptAdmitted).toHaveBeenCalledWith('name this task');
  });

  // 【補足】アイドル時の送信で入力注釈（@ メンション等）も転送すること。
  it('forwards composer annotations with an idle prompt', () => {
    const inputAnnotations = [
      {
        start: 6,
        end: 14,
        text: '@.husky/',
        type: 'file',
        data: { path: '.husky/' },
      },
    ];
    render();
    act(() => {
      latestOnSubmit!('check @.husky/', undefined, undefined, undefined, {
        inputAnnotations,
      });
    });
    expect(sendPrompt).toHaveBeenCalledWith('check @.husky/', {
      submittedPrompt: 'check @.husky/',
      idempotencyKey: expect.any(String),
      inputAnnotations,
      onAdmissionStarted: expect.any(Function),
      onAdmitted: expect.any(Function),
    });
  });

  // 【補足】ペインが実行中ならプロンプトをキューに入れること。
  it('queues a prompt while the pane is already running', () => {
    streamingStateValue = 'responding';
    render();
    const commit = vi.fn();
    let returned: boolean | undefined;
    act(() => {
      returned = latestOnSubmit!('queued next', undefined, undefined, commit);
    });
    expect(returned).toBe(true);
    expect(enqueuePrompt).toHaveBeenCalledWith(
      'queued next',
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      'queued next',
    );
    expect(catalogController.invalidateWorkspace).toHaveBeenCalledWith('/w');
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】サイドタスクの最初のテキストプロンプトがキューから受理された時に、名前を付けること。
  it('names a side task when its first text prompt is admitted from the queue', () => {
    streamingStateValue = 'responding';
    const onFirstPromptAdmitted = vi.fn();
    render({ onFirstPromptAdmitted });

    act(() => {
      latestOnSubmit!('name this queued task');
    });

    const onAdmitted = enqueuePrompt.mock.calls[0]?.[5] as
      | (() => void)
      | undefined;
    expect(onAdmitted).toEqual(expect.any(Function));
    act(() => onAdmitted?.());
    expect(onFirstPromptAdmitted).toHaveBeenCalledOnce();
    expect(onFirstPromptAdmitted).toHaveBeenCalledWith('name this queued task');
  });

  // 【補足】ペインのターンが完了したら、所有カタログを再同期すること。
  it('resynchronizes the owning catalog when a pane turn completes', () => {
    streamingStateValue = 'responding';
    render();

    streamingStateValue = 'idle';
    rerender();

    expect(catalogController.turnCompleted).toHaveBeenCalledWith(
      '/w',
      'sess-1',
    );
  });

  // 【補足】外側のセッションが担当しているターン完了を、ペインが重複して通知しないこと。
  it('does not duplicate turn completion owned by the outer session', () => {
    streamingStateValue = 'responding';
    render({ reportCatalogTurnCompletion: false });

    streamingStateValue = 'idle';
    rerender({ reportCatalogTurnCompletion: false });

    expect(catalogController.turnCompleted).not.toHaveBeenCalled();
  });

  // 【補足】別ワークスペースのターン完了をこのペインに帰属させないこと。
  it('does not attribute a completed pane turn to a different workspace', () => {
    streamingStateValue = 'responding';
    render();

    connectionState.workspaceCwd = '/other';
    streamingStateValue = 'idle';
    rerender();

    expect(catalogController.turnCompleted).not.toHaveBeenCalled();
  });

  // 【補足】ターン途中でペインの識別情報が判明した場合も、それを取り込むこと。
  it('captures a pane identity that becomes available mid-turn', () => {
    connectionState.sessionId = undefined;
    streamingStateValue = 'responding';
    render();

    connectionState.sessionId = 'sess-late';
    rerender();
    streamingStateValue = 'idle';
    rerender();

    expect(catalogController.turnCompleted).toHaveBeenCalledWith(
      '/w',
      'sess-late',
    );
  });

  // 【補足】ターン途中でペインのワークスペースが判明した場合も、それを取り込むこと。
  it('captures a pane workspace that becomes available mid-turn', () => {
    connectionState.workspaceCwd = undefined;
    streamingStateValue = 'responding';
    render();

    connectionState.workspaceCwd = '/secondary';
    rerender();
    streamingStateValue = 'idle';
    rerender();

    expect(catalogController.turnCompleted).toHaveBeenCalledTimes(1);
    expect(catalogController.turnCompleted).toHaveBeenCalledWith(
      '/secondary',
      'sess-1',
    );
    expect(catalogController.turnCompleted).not.toHaveBeenCalledWith(
      '/primary',
      'sess-1',
    );
  });

  // 【補足】キュー投入時にも入力注釈を転送すること。
  it('forwards composer annotations with a queued prompt', () => {
    streamingStateValue = 'responding';
    const inputAnnotations = [
      {
        start: 6,
        end: 14,
        text: '@.husky/',
        type: 'file',
        data: { path: '.husky/' },
      },
    ];
    render();
    act(() => {
      latestOnSubmit!('queue @.husky/', undefined, undefined, undefined, {
        inputAnnotations,
      });
    });
    expect(enqueuePrompt).toHaveBeenCalledWith(
      'queue @.husky/',
      undefined,
      undefined,
      undefined,
      inputAnnotations,
      expect.any(Function),
      'queue @.husky/',
    );
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】キュー投入時にも画像を転送すること。
  it('forwards images with a queued prompt', () => {
    streamingStateValue = 'responding';
    const images = [{ data: 'image-data', media_type: 'image/png' }];
    render();
    act(() => {
      latestOnSubmit!('queued image', images);
    });
    expect(enqueuePrompt).toHaveBeenCalledWith(
      'queued image',
      images,
      undefined,
      undefined,
      undefined,
      expect.any(Function),
      'queued image',
    );
  });

  // 【補足】実行中なら画像だけのプロンプトもキューに入れること。
  it('queues an image-only prompt while the pane is already running', () => {
    streamingStateValue = 'responding';
    const images = [{ data: 'image-data', media_type: 'image/bmp' }];
    render();

    act(() => {
      latestOnSubmit!('', images);
    });

    expect(enqueuePrompt).toHaveBeenCalledWith(
      '',
      images,
      undefined,
      undefined,
      undefined,
      undefined,
      '',
    );
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】切断中でもセッションがあれば送信すること（再接続処理に任せる）。
  it('submits while disconnected when a session exists', () => {
    connectionState.status = 'disconnected';
    render();
    act(() => {
      latestOnSubmit!('hi');
    });

    expect(sendPrompt).toHaveBeenCalledWith(
      'hi',
      expect.objectContaining({ onAdmitted: expect.any(Function) }),
    );
  });

  // 【補足】切断中かつセッションが無ければ送信しないこと。
  it('does not submit without a session while disconnected', () => {
    connectionState.status = 'disconnected';
    connectionState.sessionId = undefined;
    render();

    act(() => {
      latestOnSubmit!('hi');
    });

    expect(sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】ここからは送信失敗時の扱い。送信結果が不確か（受理開始後に切断など）な場合、ペインをロックせず、
  // メッセージ単位の「再送」表示を付けること。
  it('marks an uncertain idle prompt for message-level resend without locking the pane', async () => {
    const onError = vi.fn();
    const onImageIngestionNotice = vi.fn();
    const confirm = vi.spyOn(window, 'confirm');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sendPrompt.mockImplementationOnce(async (_text, options) => {
      blocksState = [{ id: 'u-uncertain', kind: 'user', text: 'hi' }];
      options?.onAdmissionStarted?.();
      throw new Error('disconnected');
    });
    connectionState.commands = [
      { name: 'compress', source: 'builtin-command' },
    ];
    const registerContextUsageControls = vi.fn(
      (_controls: ContextUsageControls) => vi.fn(),
    );
    render({ onError, onImageIngestionNotice, registerContextUsageControls });
    expect(registerContextUsageControls).toHaveBeenLastCalledWith(
      expect.objectContaining({ canCompress: true }),
    );
    const commit = vi.fn();
    await act(async () => {
      latestOnSubmit!('hi', undefined, undefined, commit);
      await Promise.resolve();
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(clearFollowup).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Message may not have sent'),
    );
    expect(testid('pane-prompt-admission-unknown')).toBeNull();
    expect(latestChatEditorProps.disabled).toBe(false);
    expect(registerContextUsageControls).toHaveBeenLastCalledWith(
      expect.objectContaining({ canCompress: true }),
    );
    expect(catalogController.promptAdmissionUncertain).toHaveBeenCalledWith(
      '/w',
    );
    expect(catalogController.promptAdmitted).not.toHaveBeenCalled();

    const retry = testid('pane-failed-prompt-retry');
    expect(retry).not.toBeNull();
    expect(retry?.textContent).toBe('u-uncertain');
    expect(retry?.getAttribute('data-failed-status')).toBe('uncertain');
    const firstKey = sendPrompt.mock.calls[0]?.[1]?.idempotencyKey;
    expect(typeof firstKey).toBe('string');

    await act(async () => {
      retry?.click();
      sendPromptAdmit?.();
      await Promise.resolve();
    });
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenLastCalledWith(
      'hi',
      expect.objectContaining({
        optimisticUserMessage: false,
        bindBlockId: 'u-uncertain',
        idempotencyKey: firstKey,
      }),
    );
    expect(catalogController.promptAdmitted).toHaveBeenCalledWith(
      '/w',
      'sess-1',
    );
    confirm.mockRestore();
    warn.mockRestore();
  });

  // 【補足】再送表示はストリーミング中は隠し、アシスタントの返信や promptId（デーモン受理の印）が届いたら自動で消すこと。
  it('hides the resend indicator during streaming and auto-clears on reply or promptId', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sendPrompt.mockImplementationOnce(async (_text, options) => {
      blocksState = [{ id: 'u-stream', kind: 'user', text: 'hi' }];
      options?.onAdmissionStarted?.();
      throw new Error('response lost');
    });
    render();

    await act(async () => {
      latestOnSubmit!('hi');
      await Promise.resolve();
    });
    expect(testid('pane-failed-prompt-retry')).not.toBeNull();

    // Background notification must not clear the indicator.
    // バックグラウンド通知では再送表示を消してはいけない。
    blocksState = [
      { id: 'u-stream', kind: 'user', text: 'hi' },
      {
        id: 'bg-1',
        kind: 'assistant',
        text: 'Background notice',
        meta: { source: 'background_notification' },
      },
    ];
    rerender();
    expect(testid('pane-failed-prompt-retry')).not.toBeNull();

    streamingStateValue = 'responding';
    rerender();
    expect(testid('pane-failed-prompt-retry')).toBeNull();
    expect(latestChatEditorProps.disabled).toBe(false);

    streamingStateValue = 'idle';
    rerender();
    expect(testid('pane-failed-prompt-retry')).not.toBeNull();

    blocksState = [
      { id: 'u-stream', kind: 'user', text: 'hi', promptId: 'daemon-1' },
    ];
    rerender();
    expect(testid('pane-failed-prompt-retry')).toBeNull();

    // Also auto-clears when an assistant reply lands.
    // アシスタントの返信が届いた時にも自動で消える。
    sendPrompt.mockImplementationOnce(async (_text, options) => {
      blocksState = [{ id: 'u-reply', kind: 'user', text: 'hi again' }];
      options?.onAdmissionStarted?.();
      throw new Error('response lost');
    });
    await act(async () => {
      latestOnSubmit!('hi again');
      await Promise.resolve();
    });
    expect(testid('pane-failed-prompt-retry')).not.toBeNull();
    blocksState = [
      { id: 'u-reply', kind: 'user', text: 'hi again' },
      { id: 'a-reply', kind: 'assistant', text: 'ok' },
    ];
    rerender();
    expect(testid('pane-failed-prompt-retry')).toBeNull();
    warn.mockRestore();
  });

  // 【補足】受理後に起きたターンエラーは「結果不明」扱いにしないこと。
  it('does not mark a turn error unknown after admission', async () => {
    const onError = vi.fn();
    let rejectTurn!: (error: unknown) => void;
    sendPrompt.mockImplementationOnce((_text, options) => {
      options?.onAdmissionStarted?.();
      sendPromptAdmit = options?.onAdmitted;
      return new Promise((_resolve, reject) => {
        rejectTurn = reject;
      });
    });
    render({ onError });
    const commit = vi.fn();

    act(() => {
      latestOnSubmit!('hi', undefined, undefined, commit);
      sendPromptAdmit?.();
    });
    await act(async () => {
      rejectTurn(new Error('turn failed'));
      await Promise.resolve();
    });

    expect(commit).toHaveBeenCalledOnce();
    expect(testid('pane-failed-prompt-retry')).toBeNull();
    expect(latestChatEditorProps.disabled).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'turn failed' }),
      'Failed to send prompt',
    );
  });

  // 【補足】413（リクエストが大きすぎる）など明確な拒否の後は、ペインを編集可能なまま保つこと。
  it('keeps the pane editable after a definite 413 rejection', async () => {
    const onError = vi.fn();
    sendPrompt.mockImplementationOnce(async () => {
      blocksState = [{ id: 'u-413', kind: 'user', text: 'hi' }];
      throw new DaemonHttpError(413, undefined, 'Too large');
    });
    render({ onError });
    const commit = vi.fn();

    await act(async () => {
      latestOnSubmit!('hi', undefined, undefined, commit);
      await Promise.resolve();
    });

    expect(commit).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(
      expect.any(DaemonHttpError),
      'Failed to send prompt',
    );
    expect(latestChatEditorProps.disabled).toBe(false);
    const retry = testid('pane-failed-prompt-retry');
    expect(retry).not.toBeNull();
    expect(retry?.getAttribute('data-failed-status')).toBe('failed');
  });

  // 【補足】トランスクリプトにブロックが追加されないまま拒否された場合、下書きを入力欄に残すこと。
  it('keeps the draft in the composer when rejection occurs without an appended block', async () => {
    const onError = vi.fn();
    sendPrompt.mockRejectedValueOnce(
      new DaemonHttpError(413, undefined, 'Too large'),
    );
    render({ onError });
    const commit = vi.fn();

    await act(async () => {
      latestOnSubmit!('hi', undefined, undefined, commit);
      await Promise.resolve();
    });

    expect(commit).not.toHaveBeenCalled();
    expect(testid('pane-failed-prompt-retry')).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.any(DaemonHttpError),
      'Failed to send prompt',
    );
    expect(latestChatEditorProps.disabled).toBe(false);
  });

  // 【補足】ここからは承認ダイアログ関連。ペインの承認はクリック操作のみで、グローバルなキーボードショートカットを
  // 奪わないこと（複数ペインが同時に表示されるため）。
  it('keeps pane approvals click-only (no global keyboard shortcuts)', () => {
    pendingPermission = { id: 'perm-1', toolName: 'write_file', rawInput: {} };
    render();
    expect(testid('tool-approval')?.getAttribute('data-keyboard-active')).toBe(
      'false',
    );
  });

  // 【補足】プラン終了（exit-plan）の承認に、このペインのワークフロー設定を渡すこと。
  it('passes this pane workflow to its exit-plan approval', () => {
    messagesState = [
      {
        id: 'plan-update',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-call-1',
            toolName: 'todo_write',
            status: 'completed',
            rawOutput: {
              entries: [
                {
                  content: 'Prepare',
                  status: 'completed',
                  _meta: { qwenTodo: { id: 'prepare' } },
                },
                {
                  content: 'Ship',
                  status: 'pending',
                  _meta: {
                    qwenTodo: { id: 'ship', blockedBy: ['prepare'] },
                  },
                },
              ],
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
      {
        id: 'plan-update-newer',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-call-2',
            toolName: 'todo_write',
            status: 'completed',
            rawOutput: {
              entries: [
                {
                  content: 'Ship v2',
                  status: 'pending',
                  _meta: { qwenTodo: { id: 'ship-v2' } },
                },
              ],
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    messagesState.push({
      id: 'revision',
      role: 'user',
      content: 'Revise the wording',
    });
    pendingPermission = {
      id: 'perm-plan',
      toolKind: 'switch_mode',
      toolName: 'exit_plan_mode',
      todoPlan: { planId: 'plan-1', sourceCallId: 'todo-call-1' },
      rawInput: {},
    };

    render({ sessionWorkflowEnabled: true });

    expect(testid('tool-approval')?.getAttribute('data-plan-todos')).toBe(
      '["prepare","ship"]',
    );
  });

  // 【補足】Session Workflow が無効なら、プラン終了承認はテキストのみ（ワークフロー選択なし）にすること。
  it('keeps the exit-plan approval text-only when Session Workflow is off', () => {
    messagesState = [
      {
        id: 'plan-update',
        role: 'tool_group',
        tools: [
          {
            callId: 'todo-call-1',
            toolName: 'todo_write',
            status: 'completed',
            rawOutput: {
              entries: [{ content: 'Ship', status: 'pending' }],
              plan: { id: 'plan-1' },
            },
          },
        ],
      },
    ];
    pendingPermission = {
      id: 'perm-plan',
      toolKind: 'switch_mode',
      toolName: 'exit_plan_mode',
      todoPlan: { planId: 'plan-1', sourceCallId: 'todo-call-1' },
      rawInput: {},
    };

    render();

    expect(testid('tool-approval')?.getAttribute('data-plan-todos')).toBe('[]');
  });

  // 【補足】ストリーミング状態が入力欄の isRunning に反映されること。
  it('reflects streaming state on the composer', () => {
    streamingStateValue = 'responding';
    render();
    expect(testid('pane-running')?.textContent).toBe('true');
  });

  // 【補足】ツール承認を描画し、承認操作が submitPermission で解決されること。
  it('renders a tool approval and resolves it via submitPermission', () => {
    pendingPermission = {
      id: 'perm-1',
      toolName: 'write_file',
      rawInput: {},
      options: [{ id: 'proceed', kind: 'allow_once' }],
    };
    render();
    expect(testid('tool-approval')).not.toBeNull();
    expect(testid('pane-messages')?.getAttribute('data-approval')).toBe('yes');
    expect(testid('pane-dialogopen')?.textContent).toBe('true');
    act(() =>
      testid('tool-approval')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(submitPermission).toHaveBeenCalledWith('perm-1', 'proceed');
  });

  // 【補足】AskUserQuestion 型の許可要求は、ツール承認ではなく質問カードに振り分けること。
  it('routes an AskUserQuestion permission to the AskUserQuestion overlay', () => {
    pendingPermission = {
      id: 'ask-1',
      rawInput: { questions: [{ question: 'pick', options: [] }] },
    };
    render();
    expect(testid('ask-approval')).not.toBeNull();
    // Like the tool-approval path, a pane's question must not auto-grab focus —
    // several panes can show at once and stealing focus would yank it from the
    // pane the user is in.
    // ツール承認と同様、ペインの質問は自動でフォーカスを奪ってはいけない — 複数のペインが同時に表示されうるので、
    // フォーカスを奪うとユーザーが操作中のペインから引きはがしてしまう。
    expect(testid('ask-approval')?.getAttribute('data-keyboard-active')).toBe(
      'false',
    );
    // AskUserQuestion is not a tool approval, so MessageList gets no inline one.
    // AskUserQuestion はツール承認ではないので、MessageList にインラインの承認は渡らない。
    expect(testid('pane-messages')?.getAttribute('data-approval')).toBe('no');
  });

  // 【補足】ヘッダーの閉じるボタンで onClose が呼ばれること。
  it('invokes onClose from the header close button', () => {
    const onClose = vi.fn();
    render({ onClose });
    const closeBtn = container!.querySelector('[data-testid="pane-close"]');
    act(() =>
      closeBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】ペイン所有者の承認モードを入力欄に渡し、ターン実行中でも変更できること。
  it('passes this pane owner mode and allows changing it while a turn is active', async () => {
    connectionState.workflowMode = {
      requested: true,
      available: false,
      effective: false,
    };
    connectionState.workflowModeStatus = 'ready';
    streamingStateValue = 'responding';
    sessionHasActivePromptValue = true;
    render();
    expect(latestChatEditorProps.workflowMode).toBe(
      connectionState.workflowMode,
    );
    expect(latestChatEditorProps.workflowModeStatus).toBe('ready');
    expect(latestChatEditorProps.visibleToolbarActions).toContain(
      'workflowMode',
    );
    await act(async () => latestChatEditorProps.onWorkflowModeChange(false));
    expect(setWorkflowMode).toHaveBeenCalledExactlyOnceWith(false);
    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  // 【補足】ペインの所有者が変わった後に、失敗したモード変更を報告しないこと。
  it('does not publish a failed mode action after the pane owner changes', async () => {
    const failure = deferred<void>();
    setWorkflowMode.mockReturnValueOnce(failure.promise);
    const onError = vi.fn();
    render({ onError });
    act(() => latestChatEditorProps.onWorkflowModeChange(true));
    ownerVersion += 1;
    await act(async () => failure.reject(new Error('Old owner disconnected')));
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】推論強度（reasoning effort）の保存（persist）は、スタンドアロンのセッションでは行わないこと。
  it.each([false, true])(
    'keeps reasoning persistence scoped with standalone=%s',
    async (standalone) => {
      connectionState.sessionContext = standalone
        ? { kind: 'standalone' }
        : undefined;
      render();
      await act(async () => {
        await latestChatEditorProps.onSelectReasoningEffort('medium');
      });
      expect(setReasoningEffort).toHaveBeenCalledWith('medium', {
        persist: !standalone,
      });
    },
  );

  // 【補足】ここからはヘッダーの最大化/復元ボタン、ホスト提供のヘッダー操作、キャンセル、キュー操作の受け渡しなど。
  // onToggleMaximize が無ければ最大化ボタンを出さないこと。
  it('renders no maximize toggle without onToggleMaximize', () => {
    render({ onClose: () => {} });
    expect(container!.querySelector('[aria-label="Maximize pane"]')).toBeNull();
    expect(container!.querySelector('[aria-label="Restore pane"]')).toBeNull();
  });

  // 【補足】最大化ボタンで onToggleMaximize が呼ばれ、aria-pressed（押下状態）が付くこと。
  it('invokes onToggleMaximize from the header maximize button', () => {
    const onToggleMaximize = vi.fn();
    render({ onToggleMaximize });
    const maximizeBtn = container!.querySelector(
      '[aria-label="Maximize pane"]',
    );
    expect(maximizeBtn).not.toBeNull();
    expect(maximizeBtn!.querySelector('.lucide-expand')).not.toBeNull();
    // A toggle button always exposes its pressed state; not maximized here.
    // トグルボタンは常に押下状態を公開する。ここでは最大化されていない。
    expect(maximizeBtn!.getAttribute('aria-pressed')).toBe('false');
    act(() =>
      maximizeBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(onToggleMaximize).toHaveBeenCalledTimes(1);
  });

  // 【補足】最大化中は「復元」ボタンを表示すること。
  it('shows the restore affordance while maximized', () => {
    render({ onToggleMaximize: () => {}, isMaximized: true });
    const restoreBtn = container!.querySelector('[aria-label="Restore pane"]');
    expect(restoreBtn).not.toBeNull();
    expect(restoreBtn!.querySelector('.lucide-shrink')).not.toBeNull();
    expect(restoreBtn!.getAttribute('aria-pressed')).toBe('true');
    // The label flips to "restore" — no stale "maximize" affordance remains.
    // ラベルが「restore」に切り替わり、古い「maximize」ボタンは残らない。
    expect(container!.querySelector('[aria-label="Maximize pane"]')).toBeNull();
  });

  // 【補足】ホストが提供するヘッダー操作が、ペインのセッションを対象に描画されること。
  it('renders host header actions scoped to the pane session', () => {
    const renderHeaderActions = vi.fn(
      (info: { sessionId: string; workspaceCwd?: string }) => (
        <button type="button" data-testid="host-pane-action">
          {info.sessionId}:{info.workspaceCwd ?? ''}
        </button>
      ),
    );
    render({
      title: 'Refactor core',
      workspaceCwd: '/work/api',
      renderHeaderActions,
    });
    expect(renderHeaderActions).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      workspaceCwd: '/work/api',
      sessionActions: daemonActions,
    });
    expect(testid('host-pane-action')?.textContent).toBe('sess-1:/work/api');
    expect(testid('pane-header-actions')).not.toBeNull();
  });

  // 【補足】入力欄のキャンセル操作で、実行中のターンを取り消すこと。
  it('cancels the active turn via the composer cancel action', () => {
    render();
    act(() =>
      testid('pane-cancel')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  // 【補足】空白だけのプロンプトは送信しないこと。
  it('does not send a whitespace-only prompt', () => {
    render();
    let returned: boolean | undefined;
    act(() => {
      returned = latestOnSubmit!('   ', undefined, undefined, vi.fn());
    });
    expect(returned).toBe(false);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】キュー済みプロンプトとその編集操作を、ペインのエディタへ渡すこと。
  it('passes queued prompts and queue editing controls to the pane editor', () => {
    queuedPromptsMock = [{ id: 1, text: 'queued next' }];
    queuedTextsMock = ['queued next'];
    render();
    expect(testid('pane-queue')?.textContent).toBe('1');
    expect(testid('pane-queued-messages')?.textContent).toBe(
      JSON.stringify(['queued next']),
    );
    expect(latestChatEditorProps.onPopQueuedMessages()).toBe(false);
    expect(latestChatEditorProps.onClearQueuedMessages()).toBe(false);
    expect(editLastQueuedPrompt).toHaveBeenCalledTimes(1);
    expect(clearQueuedPrompts).toHaveBeenCalledTimes(1);
  });

  // 【補足】途中ターンでのキュー変更は、デーモンが対応を公開している時だけ有効にすること。
  it('enables mid-turn queue mutations only when advertised', () => {
    queuedPromptsMock = [{ id: 1, text: 'queued next' }];
    connectionState.capabilities = {
      features: ['session_mid_turn_message_mutation'],
    };
    render();

    expect(testid('pane-queue')?.dataset.canMutateMidTurn).toBe('true');
  });

  // 【補足】対応が公開されていなければ、途中ターンでのキュー変更を無効にすること。
  it('disables mid-turn queue mutations when not advertised', () => {
    queuedPromptsMock = [{ id: 1, text: 'queued next' }];
    render();
    expect(testid('pane-queue')?.dataset.canMutateMidTurn).toBe('false');
  });

  // 【補足】キューの「今すぐ送信」は、対応が公開されている時だけ提供すること。
  it('offers send-now on queued rows only when advertised', () => {
    queuedPromptsMock = [{ id: 1, text: 'queued next' }];
    render();
    expect(testid('pane-queue')?.dataset.canSendMidTurnNow).toBe('false');
    connectionState.capabilities = {
      features: ['session_mid_turn_send_now'],
    };
    rerender();
    expect(testid('pane-queue')?.dataset.canSendMidTurnNow).toBe('true');
    act(() => testid('pane-queue')?.click());
    expect(sendQueuedPromptNow).toHaveBeenCalledWith(1);
  });

  // 【補足】フォローアップ提案（次の入力候補）をペインのエディタへ渡すこと。
  it('passes follow-up suggestions to the pane editor', () => {
    render();
    expect(testid('pane-followup')?.textContent).toBe('next idea');
    expect(latestChatEditorProps.onAcceptFollowup).toBeTypeOf('function');
    expect(latestChatEditorProps.onDismissFollowup).toBeTypeOf('function');
    expect(latestFollowupAccept).toBeTypeOf('function');
    act(() => latestFollowupAccept!('test suggestion'));
    expect(insertText).toHaveBeenCalledWith('test suggestion');
  });

  // 【補足】ペインの接続が切れたら、接続喪失のバナーを出すこと。
  it('surfaces a connection-loss banner when the pane connection drops', () => {
    connectionState.error = 'socket closed';
    render();
    expect(container!.textContent).toContain('Connection lost');
    expect(container!.textContent).toContain('socket closed');
  });

  // 【補足】接続が正常なら接続バナーを出さないこと。
  it('shows no connection banner when the connection is healthy', () => {
    render();
    expect(container!.textContent).not.toContain('Connection lost');
  });

  // 【補足】ストリーミングの経過時間は、アクティブなターン（最後のユーザーメッセージ時刻）を起点にすること。
  it('anchors the streaming timer to the active turn (last user message time)', () => {
    streamingStateValue = 'responding';
    messagesState = [
      { id: 'u1', role: 'user', content: 'first', timestamp: 1000 },
      { id: 'a1', role: 'assistant', content: '…', timestamp: 1500 },
      { id: 'u2', role: 'user', content: 'second', timestamp: 2000 },
    ];
    render();
    // The most recent user turn (2000), not "now" or an earlier one.
    // 最新のユーザーターン（2000）が起点。「現在時刻」や、それより前のターンではない。
    expect(testid('pane-streaming')?.getAttribute('data-started-at')).toBe(
      '2000',
    );
  });

  // 【補足】アイドル時は明示的な開始時刻を渡さないこと。
  it('passes no explicit start time while idle', () => {
    streamingStateValue = 'idle';
    render();
    expect(testid('pane-streaming')?.getAttribute('data-started-at')).toBe(
      'none',
    );
  });

  // 【補足】サーバーからユーザーメッセージのエコーがまだ届いていない間は、ローカルの送信時刻を起点にすること。
  it('uses this local send clock while the server user echo has not arrived', () => {
    streamingStateValue = 'waiting';
    messagesState = [
      { id: 'old-user', role: 'user', content: 'old', timestamp: 1000 },
    ];
    Object.assign(connectionState, {
      localPrompt: { sessionId: connectionState.sessionId, startedAt: 9000 },
    });
    render();
    expect(testid('pane-streaming')?.getAttribute('data-started-at')).toBe(
      '9000',
    );
  });

  // 【補足】ここからは入力欄の機能やコンテキスト使用量の表示。対話用の入力欄コントロールを有効にすること。
  it('enables the interactive composer controls', () => {
    connectionState.tokenCount = 1200;
    connectionState.contextWindow = 8192;
    render();
    expect(testid('pane-toolbar')?.textContent).toBe(
      JSON.stringify([
        'addMenu',
        'approvalMode',
        'workflowMode',
        'contextUsage',
        'model',
        'voice',
      ]),
    );
    expect(latestChatEditorProps.tokenCount).toBe(1200);
    expect(latestChatEditorProps.contextWindow).toBe(8192);
    expect(latestChatEditorProps.onShowContextUsage).toEqual(
      expect.any(Function),
    );
  });

  // 【補足】ペインのセッションが利用不能になったら、古いコンテキスト情報とその操作を出さないこと。
  it('suppresses stale context and its action after a pane session becomes unavailable', () => {
    connectionState.status = 'disconnected';
    connectionState.sessionId = null;
    connectionState.tokenCount = 23_000;
    connectionState.contextWindow = 131_072;
    render();
    expect(latestChatEditorProps.tokenCount).toBe(0);
    expect(latestChatEditorProps.contextWindow).toBe(0);
    expect(latestChatEditorProps.onShowContextUsage).toBeUndefined();
  });

  // 【補足】接続がエラー状態の間も、古いコンテキスト情報を出さないこと。
  it('suppresses stale context while the pane connection is in error', () => {
    connectionState.status = 'error';
    connectionState.sessionId = 'sess-1';
    connectionState.tokenCount = 23_000;
    connectionState.contextWindow = 131_072;
    render();
    expect(latestChatEditorProps.tokenCount).toBe(0);
    expect(latestChatEditorProps.contextWindow).toBe(0);
    expect(latestChatEditorProps.onShowContextUsage).toBeUndefined();
  });

  // 【補足】入力欄の詳細表示を、ペインのセッションと操作で開くこと（スナップショットは追加しない）。
  it('opens composer details with the pane session and actions without adding a snapshot', () => {
    const onOpenContextUsage = vi.fn();
    render({ onOpenContextUsage });
    act(() => latestChatEditorProps.onOpenContextUsage());
    expect(onOpenContextUsage).toHaveBeenCalledExactlyOnceWith(
      connectionState.sessionId,
      daemonActions,
    );
    expect(appendLocalUserMessage).not.toHaveBeenCalled();
    expect(getContextUsage).not.toHaveBeenCalled();
    const opener = latestChatEditorProps.onOpenContextUsage;
    rerender({ onOpenContextUsage });
    expect(latestChatEditorProps.onOpenContextUsage).toBe(opener);
    connectionState.status = 'error';
    rerender({ onOpenContextUsage });
    expect(latestChatEditorProps.onOpenContextUsage).toBeUndefined();
    expect(latestChatEditorProps.contextUsageControls.canCompress).toBe(false);
  });

  // 【補足】埋め込まれたサイドタスクのコンテキストは読み取り専用で、詳細の復旧経路を持たないこと。
  it('keeps embedded side-task context read-only without a detail recovery path', () => {
    connectionState.commands = [
      { name: 'compress', source: 'builtin-command' },
    ];
    render({ embedded: true });
    expect(latestChatEditorProps.onShowContextUsage).toBeTypeOf('function');
    expect(latestChatEditorProps.onOpenContextUsage).toBeUndefined();
    expect(latestChatEditorProps.contextUsageControls).toBeUndefined();
  });

  // 【補足】ローカルのコンテキストグループは、結果が確定するまで削除できない状態に保つこと。
  it('keeps the local context group unavailable for deletion until its result settles', async () => {
    let resolve!: (value: unknown) => void;
    getContextUsage.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const begin = vi.spyOn(messageDeletion, 'beginLocalCommand');
    render();
    act(() => latestChatEditorProps.onShowContextUsage());
    expect(begin).toHaveBeenCalledTimes(1);
    const [store] = begin.mock.calls[0]!;
    expect(messageDeletion.hasPendingLocalCommands(store)).toBe(true);
    transcriptDispatch.mockImplementationOnce(() => {
      expect(messageDeletion.hasPendingLocalCommands(store)).toBe(false);
    });
    await act(async () => {
      resolve({ usage: {} });
    });
    expect(messageDeletion.hasPendingLocalCommands(store)).toBe(false);
    begin.mockRestore();
  });

  // 【補足】アイドル/応答中のどちらでも、このペインのセッションのコンテキスト使用量を表示すること。
  it.each(['idle', 'responding'])(
    'shows context usage for this pane session while %s',
    async (state) => {
      streamingStateValue = state;
      render();

      await act(async () => {
        latestChatEditorProps.onShowContextUsage();
      });

      if (state === 'idle')
        expect(appendLocalUserMessage).toHaveBeenCalledWith(
          '/context',
          undefined,
          { localCommandId: expect.stringMatching(/^local-command:/) },
        );
      else expect(appendLocalUserMessage).not.toHaveBeenCalled();
      expect(getContextUsage).toHaveBeenCalledWith({ detail: false });
      expect(transcriptDispatch).toHaveBeenCalledWith([
        expect.objectContaining({
          type: 'status',
          clearActiveText: false,
          text: 'Context Usage',
          data: {
            type: 'web-shell:context-usage:v1:',
            status: { usage: { totalTokens: 1200, contextWindowSize: 8192 } },
          },
        }),
      ]);
    },
  );

  // 【補足】ここからはモデル管理ポリシー（ホストがモデル追加を禁止する設定など）のテスト。
  // モデル設定コマンドを動的に隠しつつ、モデル選択やセッション系のコマンドは残すこと。
  it('hides model setup dynamically while preserving model and session commands', () => {
    connectionState.commands = [
      { name: 'auth', description: 'Configure models' },
      { name: 'model', description: 'Select model' },
      { name: 'delete', description: 'Delete session' },
    ];
    render();
    const names = () =>
      latestChatEditorProps.commands.map(
        (command: { name: string }) => command.name,
      );
    expect(names()).toContain('auth');
    rerender({ modelManagement: { allowAdd: false } });
    expect(names()).not.toContain('auth');
    expect(names()).toContain('model');
    expect(names()).toContain('delete');
    rerender({ modelManagement: { allowDelete: false } });
    expect(names()).toContain('auth');
  });

  // 【補足】モデル設定コマンドの拒否は、ホストのハンドラが処理を断った後にだけ行うこと（busy の有無の両方）。
  it.each([false, true])(
    'refuses model setup only after the host handler declines (busy=%s)',
    (busy) => {
      sessionHasActivePromptValue = busy;
      const onSlashCommand = vi.fn(() => false);
      const onImageIngestionNotice = vi.fn();
      render({
        modelManagement: { allowAdd: false },
        onSlashCommand,
        onImageIngestionNotice,
      });
      let accepted;
      act(() => {
        accepted = latestOnSubmit!('/auth');
      });
      expect(accepted).toBe(true);
      expect(onSlashCommand).toHaveBeenCalledWith({
        command: 'auth',
        args: '',
        input: '/auth',
      });
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(enqueuePrompt).not.toHaveBeenCalled();
      expect(onImageIngestionNotice).toHaveBeenCalledWith(
        'warning',
        'Adding models is disabled by the host.',
      );
    },
  );

  // 【補足】無効化されたモデル設定コマンドでも、ホストが引き受けて処理できること。
  it.each([false, true])(
    'lets the host take over a disabled model setup command (busy=%s)',
    (busy) => {
      sessionHasActivePromptValue = busy;
      const onSlashCommand = vi.fn(() => true);
      const onImageIngestionNotice = vi.fn();
      render({
        modelManagement: { allowAdd: false },
        onSlashCommand,
        onImageIngestionNotice,
      });
      let accepted;
      act(() => {
        accepted = latestOnSubmit!('/auth');
      });
      expect(accepted).toBe(true);
      expect(onSlashCommand).toHaveBeenCalledWith({
        command: 'auth',
        args: '',
        input: '/auth',
      });
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(enqueuePrompt).not.toHaveBeenCalled();
      expect(onImageIngestionNotice).not.toHaveBeenCalled();
    },
  );

  // 【補足】保持された（古い）送信コールバックからでも、現在のモデル管理ポリシーが使われること。
  it('uses current model management policy in a retained submit callback', () => {
    const onSlashCommand = vi.fn(() => false);
    render({ onSlashCommand });
    const retainedSubmit = latestOnSubmit!;
    const retainedDispatchPolicy = queuedPromptDispatchError!;
    expect(retainedDispatchPolicy('/auth')).toBeUndefined();
    rerender({ onSlashCommand, modelManagement: { allowAdd: false } });
    expect(retainedDispatchPolicy('/auth')).toBe(
      'Adding models is disabled by the host.',
    );
    expect(retainedDispatchPolicy('/model')).toBeUndefined();
    act(() => {
      expect(retainedSubmit('/auth')).toBe(true);
    });
    // The host saw the command first and declined; the policy refused it.
    // ホストが先にコマンドを見て処理を断り、その後ポリシーが拒否した。
    expect(onSlashCommand).toHaveBeenCalledWith({
      command: 'auth',
      args: '',
      input: '/auth',
    });
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(enqueuePrompt).not.toHaveBeenCalled();
  });

  // 【補足】スラッシュメニューに、ペインのセッション自身のコマンドを並べること。
  it("lists the pane session's own commands in the slash menu", () => {
    connectionState.commands = [
      { name: 'clear', description: 'Clear', source: 'builtin-command' },
      { name: 'compress', description: 'Compress', source: 'builtin-command' },
    ];
    render();
    // Local commands are merged with daemon commands; 'clear' is deduplicated,
    // 'compress' is daemon-only — so the count is localCount + 1.
    // ローカルコマンドはデーモンのコマンドとマージされる。'clear' は重複排除され、'compress' はデーモン側のみに
    // あるので、件数は「ローカルの件数 + 1」になる。
    const count = Number(testid('pane-commands')?.textContent);
    expect(count).toBeGreaterThan(30);
  });

  // 【補足】ペインのセッションのスキル一覧を、追加メニューへ渡すこと。
  it("passes the pane session's skills to the add menu", () => {
    connectionState.skills = ['review'];
    connectionState.commands = [
      {
        name: 'review',
        description: 'Review code',
        argumentHint: '[path]',
        source: 'skill',
      },
    ];
    render();

    expect(latestChatEditorProps.skills).toEqual([
      {
        name: 'review',
        description: 'Review changed code for bugs, security, and quality',
        argumentHint: '[path]',
      },
    ]);
  });

  // 【補足】内部用のモデルは入力欄から隠し、それ以外にはラベルを付けること。
  it('hides internal composer models and labels the rest', () => {
    connectionState.models = [
      { id: 'coder-model(qwen-oauth)', label: 'Coder' },
      { id: 'qwen-max', label: 'qwen-max' },
    ];
    render();
    const models = JSON.parse(testid('pane-models')!.textContent!);
    expect(models.map((m: { id: string }) => m.id)).toEqual(['qwen-max']);
  });

  // 【補足】ここからはプランモード（Plan: 実行前に計画を立てて承認を受けるモード）と承認モードの連携。
  // Plan がアクティブな間も実行時の承認モード（%s）を選択状態に保ち、完了後に復元すること。
  it.each(['default', 'auto-edit', 'auto', 'yolo'])(
    'keeps %s selected while Plan is active and restores it on completion',
    (mode) => {
      connectionState.currentMode = 'plan';
      connectionState.planExecutionMode = mode;
      render({ planControlVisible: true });
      expect(latestChatEditorProps.currentMode).toBe(mode);
      expect(latestChatEditorProps.planMode).toBe(true);
      expect(latestChatEditorProps.visibleToolbarActions).toContain('plan');
      connectionState.currentMode = mode;
      rerender();
      expect(latestChatEditorProps.currentMode).toBe(mode);
      expect(latestChatEditorProps.planMode).toBe(false);
    },
  );

  // 【補足】モード変更要求の処理中は、同じティック（同期処理の同じ周回）でのプラン引き継ぎ承認をブロックし、
  // 要求が確定した後は承認できること。モード変更とプラン承認が競合すると、意図しないモードで実行されうるため。
  it('blocks same-tick plan handoff during a mode request and permits approval after it settles', async () => {
    connectionState.currentMode = 'plan';
    pendingPermission = {
      id: 'plan-approval',
      toolName: 'exit_plan_mode',
      toolKind: 'switch_mode',
      options: [{ id: 'restore_previous', kind: 'allow_once' }],
      content: [],
    };
    const mode = deferred<{ mode: string }>();
    setApprovalMode.mockReturnValueOnce(mode.promise);
    render();
    await act(async () => {
      latestChatEditorProps.onSelectMode('yolo');
      await expect(
        latestToolApprovalProps!.onConfirm('plan-approval', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(submitPermission).not.toHaveBeenCalled();
    expect(latestToolApprovalProps!.disabled).toBe(true);
    await act(async () => {
      mode.resolve({ mode: 'plan' });
    });
    expect(latestToolApprovalProps!.disabled).toBe(false);
    await act(async () =>
      latestToolApprovalProps!.onConfirm('plan-approval', 'restore_previous'),
    );
    expect(submitPermission).toHaveBeenCalledOnce();
  });

  // 【補足】デーモンが正式にプランモード終了を報告するまでプラン引き継ぎを保留し、その間は許可応答や Plan の変更をブロックすること。
  it('holds plan handoff until authoritative mode exit, blocking permission and Plan changes', async () => {
    connectionState.currentMode = 'plan';
    connectionState.planExecutionMode = 'yolo';
    pendingPermission = {
      id: 'plan-approval',
      toolName: 'exit_plan_mode',
      toolKind: 'switch_mode',
      options: [{ id: 'restore_previous', kind: 'allow_once' }],
      content: [],
    };
    const permission = deferred<boolean>();
    respondToPermission.mockReturnValueOnce(permission.promise);
    render();
    let submitted: void | Promise<void>;
    act(() => {
      submitted = latestToolApprovalProps!.onConfirm(
        'plan-approval',
        'restore_previous',
      );
      latestChatEditorProps.onSelectMode('default');
      latestChatEditorProps.onTogglePlan();
    });
    expect(respondToPermission).toHaveBeenCalledWith('plan-approval', {
      outcome: { outcome: 'selected', optionId: 'restore_previous' },
      expectedPlanExecutionMode: 'yolo',
    });
    expect(setApprovalMode).not.toHaveBeenCalled();
    await act(async () => {
      permission.resolve(true);
      await submitted;
    });
    pendingPermission = null;
    rerender();
    expect(latestChatEditorProps.modeControlsDisabled).toBe(true);
    pendingPermission = {
      id: 'background-approval',
      toolName: 'write_file',
      toolKind: 'edit',
      options: [],
    };
    rerender();
    expect(latestChatEditorProps.modeControlsDisabled).toBe(true);
    connectionState.currentMode = 'yolo';
    rerender();
    expect(latestChatEditorProps.modeControlsDisabled).toBe(false);
    await act(async () => latestChatEditorProps.onTogglePlan());
    expect(setApprovalMode).toHaveBeenCalledWith('yolo', { planMode: true });
  });

  // 【補足】失敗時や所有者の入れ替え時には、プラン引き継ぎのロックを解放すること。
  it('releases plan handoff on failure and owner replacement', async () => {
    connectionState.currentMode = 'plan';
    pendingPermission = {
      id: 'plan-approval',
      toolName: 'exit_plan_mode',
      toolKind: 'switch_mode',
      options: [{ id: 'restore_previous', kind: 'allow_once' }],
      content: [],
    };
    render();
    submitPermission.mockRejectedValueOnce(new Error('permission failed'));
    await act(async () => {
      await expect(
        latestToolApprovalProps!.onConfirm('plan-approval', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(latestChatEditorProps.modeControlsDisabled).toBe(false);
    await act(async () =>
      latestToolApprovalProps!.onConfirm('plan-approval', 'restore_previous'),
    );
    expect(latestChatEditorProps.modeControlsDisabled).toBe(true);
    ownerVersion += 1;
    rerender();
    expect(latestChatEditorProps.modeControlsDisabled).toBe(false);
    setApprovalMode.mockRejectedValueOnce(new Error('mode failed'));
    await act(async () => latestChatEditorProps.onTogglePlan());
    expect(latestChatEditorProps.modeControlsDisabled).toBe(false);
  });

  // 【補足】Plan 中に実行時の権限（承認モード）を変えても、保留中のプランを承認したことにはならないこと。
  it('changes execution permission during Plan without approving the pending plan', async () => {
    connectionState.currentMode = 'plan';
    connectionState.planExecutionMode = 'default';
    pendingPermission = {
      id: 'plan-approval',
      toolName: 'exit_plan_mode',
      toolKind: 'switch_mode',
      options: [{ id: 'restore_previous', kind: 'allow_once' }],
      content: [],
    };
    render();
    await act(async () => latestChatEditorProps.onSelectMode('yolo'));
    expect(setApprovalMode).toHaveBeenCalledWith('yolo', { planMode: true });
    expect(submitPermission).not.toHaveBeenCalled();
  });

  // 【補足】モード変更要求の処理中は /plan 系コマンドを入力欄に保持し、完了後に受け付けること。
  it.each(['/plan', '/plan on', '/plan off', '/plan exit'])(
    'retains %s during a pending mode request and accepts it after completion',
    async (command) => {
      connectionState.currentMode = 'yolo';
      const pendingMode = deferred<{ mode: string }>();
      setApprovalMode.mockReturnValueOnce(pendingMode.promise);
      const onError = vi.fn();
      render({ onError });
      act(() => {
        latestChatEditorProps.onSelectMode('yolo');
      });
      expect(latestChatEditorProps.modeControlsDisabled).toBe(true);

      let accepted: boolean | undefined;
      act(() => {
        accepted = latestOnSubmit!(command);
      });
      expect(accepted).toBe(false);
      expect(setApprovalMode).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalled();
      expect(sendPrompt).not.toHaveBeenCalled();

      await act(async () => {
        pendingMode.resolve({ mode: 'yolo' });
      });
      await act(async () => {
        accepted = latestOnSubmit!(command);
      });
      expect(accepted).toBe(true);
      expect(setApprovalMode).toHaveBeenCalledTimes(2);
      expect(setApprovalMode).toHaveBeenLastCalledWith('yolo', {
        planMode: command === '/plan' || command === '/plan on',
      });
    },
  );

  // 【補足】切断中かつセッションが無い時は、/plan 系コマンドを消費しないこと。
  it.each(['/plan', '/plan on', '/plan off'])(
    'does not consume %s while disconnected without a session',
    (command) => {
      connectionState.status = 'disconnected';
      connectionState.sessionId = undefined;
      render();
      let accepted: boolean | undefined;
      act(() => {
        accepted = latestOnSubmit!(command);
      });
      expect(accepted).toBe(false);
      expect(setApprovalMode).not.toHaveBeenCalled();
    },
  );

  // 【補足】/plan プロンプトの準備中はコンテキスト圧縮をブロックし、成功・失敗・所有者交代のいずれでもゲートを解放すること。
  it.each(['success', 'failure', 'replacement'])(
    'blocks compression while preparing a /plan prompt and releases the gate after %s',
    async (outcome) => {
      connectionState.commands = [
        { name: 'compress', source: 'builtin-command' },
      ];
      const prepared = deferred<{ mode: string }>();
      setApprovalMode.mockReturnValueOnce(prepared.promise);
      let controls!: ContextUsageControls;
      const registerContextUsageControls = (value: ContextUsageControls) => {
        controls = value;
        return () => {};
      };
      render({ registerContextUsageControls });
      expect(controls.canCompress).toBe(true);
      const staleCompress = controls.compress;
      act(() => {
        latestOnSubmit!('/plan explain the migration');
      });
      expect(setApprovalMode).toHaveBeenCalledOnce();
      expect(controls.canCompress).toBe(false);
      await act(async () => staleCompress());
      expect(sendPrompt).not.toHaveBeenCalled();
      if (outcome === 'replacement') {
        ownerVersion++;
        connectionState.sessionId = 'replacement';
        rerender({ registerContextUsageControls });
        expect(controls.canCompress).toBe(true);
      }
      await act(async () => {
        if (outcome === 'failure') prepared.reject(new Error('mode failed'));
        else prepared.resolve({ mode: 'plan' });
      });
      expect(controls.canCompress).toBe(true);
      if (outcome === 'success') {
        expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(
          'explain the migration',
          expect.any(Object),
        );
      } else expect(sendPrompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】Plan の適用後、/plan プロンプトを通常の受理コールバック経由で送ること。
  it('sends /plan prompts through normal admission callbacks after applying Plan', async () => {
    const firstPrompt = vi.fn();
    const commit = vi.fn();
    connectionState.currentMode = 'yolo';
    render({ onFirstPromptAdmitted: firstPrompt });
    await act(async () => {
      latestOnSubmit!(
        '/plan explain the migration',
        undefined,
        undefined,
        commit,
      );
    });
    expect(setApprovalMode).toHaveBeenCalledWith('yolo', { planMode: true });
    expect(sendPrompt).toHaveBeenCalledWith(
      'explain the migration',
      expect.objectContaining({
        onAdmissionStarted: expect.any(Function),
        onAdmitted: expect.any(Function),
      }),
    );
    expect(commit).not.toHaveBeenCalled();
    act(() => sendPromptAdmit!());
    expect(commit).toHaveBeenCalledOnce();
    expect(firstPrompt).toHaveBeenCalledWith('explain the migration');
    expect(catalogController.promptAdmitted).toHaveBeenCalledWith(
      '/w',
      'sess-1',
    );
  });

  // 【補足】/plan プロンプトの受理が不確かな場合も、ロックせずメッセージの再送表示へ回復すること。
  it('recovers an uncertain /plan prompt admission onto the message resend indicator without locking', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sendPrompt.mockImplementationOnce(async (_text, options) => {
      blocksState = [
        { id: 'u-plan', kind: 'user', text: 'explain the migration' },
      ];
      options?.onAdmissionStarted?.();
      throw new Error('disconnected');
    });
    render();
    await act(async () => {
      latestOnSubmit!('/plan explain the migration');
    });
    expect(testid('pane-prompt-admission-unknown')).toBeNull();
    expect(latestChatEditorProps.disabled).toBe(false);
    expect(catalogController.promptAdmissionUncertain).toHaveBeenCalledWith(
      '/w',
    );
    const retry = testid('pane-failed-prompt-retry');
    expect(retry?.textContent).toBe('u-plan');
    expect(retry?.getAttribute('data-failed-status')).toBe('uncertain');
    const planKey = sendPrompt.mock.calls[0]?.[1]?.idempotencyKey;

    await act(async () => {
      retry?.click();
      await Promise.resolve();
    });
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenLastCalledWith(
      'explain the migration',
      expect.objectContaining({
        optimisticUserMessage: false,
        bindBlockId: 'u-plan',
        idempotencyKey: planKey,
      }),
    );
    warn.mockRestore();
  });

  // 【補足】準備済みの /plan プロンプトを、入れ替わった別の所有者へ送らないこと。
  it('does not send a prepared /plan prompt into a replacement owner', async () => {
    const prepared = deferred<{ mode: string }>();
    setApprovalMode.mockReturnValueOnce(prepared.promise);
    render();
    act(() => {
      latestOnSubmit!('/plan explain');
    });
    ownerVersion += 1;
    connectionState.sessionId = 'replacement';
    rerender();
    await act(async () => {
      prepared.resolve({ mode: 'plan' });
    });
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】選んだ承認モードが「このペイン」のセッションに適用されること（他ペインには影響しない）。
  it("drives THIS pane's approval mode when one is picked", () => {
    render();
    act(() =>
      testid('pane-pick-mode')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(setApprovalMode).toHaveBeenCalledWith('yolo', { planMode: false });
  });

  // 【補足】選んだモデルが「このペイン」のセッションに適用されること。
  it("switches THIS pane's model when one is picked", () => {
    render();
    act(() =>
      testid('pane-pick-model')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(setModel).toHaveBeenCalledWith('gpt-x');
  });

  // 【補足】ペインのセッションの現在モードと現在モデルを入力欄に反映すること。
  it("reflects the pane session's current mode and model", () => {
    connectionState.currentMode = 'auto-edit';
    connectionState.currentModel = 'qwen-max';
    render();
    expect(testid('pane-mode')?.textContent).toBe('auto-edit');
    expect(testid('pane-model')?.textContent).toBe('qwen-max');
  });

  // 【補足】未設定なら既定モードと空のモデルにフォールバックすること。
  it('falls back to the default mode and empty model when unset', () => {
    render();
    expect(testid('pane-mode')?.textContent).toBe('default');
    expect(testid('pane-model')?.textContent).toBe('');
  });

  // 【補足】モデル切替の失敗を onError で報告すること。
  it('reports a failed model switch to onError', async () => {
    const onError = vi.fn();
    setModel.mockRejectedValueOnce(new Error('switch failed'));
    render({ onError });
    await act(async () => {
      testid('pane-pick-model')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalled();
  });

  // 【補足】承認モード切替の失敗を onError で報告すること。
  it('reports a failed approval mode switch to onError', async () => {
    const onError = vi.fn();
    setApprovalMode.mockRejectedValueOnce(new Error('mode switch failed'));
    render({ onError });
    await act(async () => {
      testid('pane-pick-mode')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalled();
  });

  // 【補足】不正な承認モードはデーモンを呼ばずに拒否すること。
  it('rejects an invalid approval mode without calling the daemon', () => {
    const onError = vi.fn();
    render({ onError });
    act(() =>
      testid('pane-pick-badmode')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      ),
    );
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
  });

  // 【補足】ペインを yolo（全自動承認）に切り替えたら、保留中のツール呼び出しを自動承認すること。
  it('auto-approves a pending tool call when the pane switches to yolo', async () => {
    pendingPermission = {
      id: 'perm-yolo',
      toolName: 'write_file',
      toolKind: 'edit',
      options: [{ id: 'allow-1', label: 'Allow once', kind: 'allow_once' }],
      rawInput: {},
    };
    render();
    await act(async () => {
      testid('pane-pick-mode')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setApprovalMode).toHaveBeenCalledWith('yolo', { planMode: false });
    expect(submitPermission).toHaveBeenCalledWith('perm-yolo', 'allow-1');
  });

  // 【補足】名前付きサブセッションの承認は、yolo に切り替えても保留のままにすること。
  it('keeps a named sub-session approval pending when switching to yolo', async () => {
    pendingPermission = {
      id: 'perm-sub-session',
      toolName: 'create_sub_session',
      toolKind: 'other',
      options: [{ id: 'allow-1', label: 'Allow once', kind: 'allow_once' }],
      rawInput: { workspace: '/repos/b' },
    };
    render();
    await act(async () => {
      testid('pane-pick-mode')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(setApprovalMode).toHaveBeenCalledWith('yolo', { planMode: false });
    expect(submitPermission).not.toHaveBeenCalled();
  });

  // 【補足】ホストの @ メンション候補プロバイダーが、ペインの ChatEditor（本物）から解決されること。
  it('resolves host at mention providers through a pane ChatEditor', () => {
    renderRealChatEditor = true;
    const atProviders = [
      {
        id: 'tables',
        label: 'Tables',
        async search() {
          return [];
        },
      },
    ];
    const builtinAtProviders = { exclude: ['extensions'] as const };

    render({}, { atProviders, builtinAtProviders });

    expect(latestComposerCoreOptions.current?.atProviders).toBe(atProviders);
    expect(latestComposerCoreOptions.current?.builtinAtProviders).toBe(
      builtinAtProviders,
    );
  });
});

// 【補足】デーモンのキープアライブ（#9487）: ストリームが一時的に無音でも、デーモン側にアクティブな
// プロンプトがあれば「実行中」として扱うことの検証。
describe('ChatPane daemon keep-alive (#9487)', () => {
  // 【補足】デーモンのアクティブプロンプトフラグを、ストリーミング表示と入力欄の両方へ渡すこと。
  it('passes the daemon active-prompt flag to the indicator and composer', () => {
    streamingStateValue = 'idle';
    sessionHasActivePromptValue = true;
    render({ onError: vi.fn() });

    const status = testid('pane-streaming');
    expect(status).not.toBeNull();
    expect(status!.getAttribute('data-has-active-prompt')).toBe('true');
    // The stop/cancel affordance stays available during the silent gap:
    // the daemon still has an active prompt, so cancel genuinely works.
    // 停止/キャンセルのボタンは無音の間も使える状態にする。デーモンにはまだアクティブなプロンプトがあるので、
    // キャンセルは実際に効く。
    expect(testid('pane-running')!.textContent).toBe('true');
  });

  // 【補足】デーモンにアクティブなプロンプトが無ければ、ペインはアイドルのままであること。
  it('keeps the pane idle without a daemon active prompt', () => {
    streamingStateValue = 'idle';
    sessionHasActivePromptValue = false;
    render({ onError: vi.fn() });

    const status = testid('pane-streaming');
    expect(status!.getAttribute('data-has-active-prompt')).toBe('false');
    expect(testid('pane-running')!.textContent).toBe('false');
  });
});

// 【補足】会話の継続（中断されたプロンプトの再開）に失敗した時のエラー表示。本物の
// createDaemonSessionActions を使い、SDK のリクエストとフックの状態配信だけを模擬する。
describe('ChatPane continuation errors', () => {
  // 【補足】現在の所有者の継続失敗はバナーとインラインエラーで見せ、所有者が入れ替わった後の古い失敗は
  // 報告しない（エラーが別セッションへ漏れない）ことを、所有者の入れ替えあり/なしで検証。
  it.each([false, true])(
    'keeps a current continuation failure visible and isolates old owners (replace owner: %s)',
    async (replaceOwner) => {
      const { createDaemonSessionActions } = await import(
        '../daemon/session/actions'
      );
      const request = deferred<never>();
      const continueRequest = vi.fn(() => request.promise);
      const addNotice = vi.fn();
      const onError = vi.fn();
      const requestError = new TypeError('Failed to fetch continuation');
      const sessionRef = {
        current: {
          sessionId: 'sess-1',
          clientId: 'pane-client',
          continueSession: continueRequest,
        },
      };
      connectionState.context = {
        v: 1,
        sessionId: 'sess-1',
        workspaceCwd: '/w',
        state: {},
        recovery: { kind: 'interrupted_prompt', canContinue: true },
      };
      // Actual action + actual ChatPane/Banner; only SDK request and hook state
      // delivery are simulated. No SSE frames or provider replay are invented.
      // 日本語
      // 実際のアクション（actions）と実際の ChatPane/バナーを使う。模擬するのは SDK のリクエストとフックの状態配信だけ。
      // SSE フレームやプロバイダーの再生などは捏造しない。
      const actions = createDaemonSessionActions({
        getPromptStatus: () => 'idle',
        store: { getSnapshot: () => ({ activeAssistantBlockId: undefined }) },
        sessionRef,
        activePromptsRef: { current: new Map() },
        settledPromptsRef: { current: new Map() },
        pendingSessionLoadIdRef: { current: 0 },
        sessionRecoveryGeneration: new WeakMap(),
        passiveAssistantDoneTimerRef: { current: undefined },
        getConnection: () => connectionState,
        hasSessionActivePrompt: () => false,
        setConnection: (next: unknown) => {
          connectionState =
            typeof next === 'function' ? next(connectionState) : next;
        },
        setPromptStatus: vi.fn(),
        addNotice,
      } as unknown as Parameters<typeof createDaemonSessionActions>[0]);
      const continueAction = vi.fn(actions.continueSession);
      Object.assign(daemonActions, { continueSession: continueAction });
      try {
        render({ onError });
        const button = testid('session-recovery-banner')?.querySelector(
          'button',
        );
        expect(button).toBeTruthy();
        act(() => {
          button!.click();
          button!.click();
        });
        rerender({ onError });
        expect(continueRequest).toHaveBeenCalledOnce();
        expect(connectionState.context.recovery.canContinue).toBe(false);
        expect(
          testid('session-recovery-banner')?.querySelector('button'),
        ).toBeFalsy();
        if (replaceOwner) {
          ownerVersion += 1;
          sessionRef.current = { ...sessionRef.current, sessionId: 'sess-2' };
          connectionState = {
            ...connectionState,
            sessionId: 'sess-2',
            context: { ...connectionState.context, sessionId: 'sess-2' },
          };
          rerender({ onError });
        }
        await act(async () => {
          request.reject(requestError);
          await Promise.resolve();
        });
        await expect(continueAction.mock.results[0]!.value).rejects.toBe(
          requestError,
        );
        rerender({ onError });
        const inlineErrors = Array.from(
          container!.querySelectorAll('[role="alert"]'),
        )
          .map((alert) => alert.textContent)
          .filter(Boolean);
        expect(continueRequest).toHaveBeenCalledOnce();
        expect(connectionState.context.recovery.canContinue).toBe(false);
        expect(
          testid('session-recovery-banner')?.querySelector('button'),
        ).toBeFalsy();
        if (replaceOwner) {
          expect(onError).not.toHaveBeenCalled();
          expect(inlineErrors).toEqual([]);
          expect(addNotice).not.toHaveBeenCalled();
        } else {
          expect(addNotice).toHaveBeenCalledOnce();
          expect(inlineErrors).toEqual([
            'Could not continue the conversation.',
          ]);
        }
      } finally {
        Reflect.deleteProperty(daemonActions, 'continueSession');
      }
    },
  );
});

// 【補足】以下はトップレベルのテスト（describe の外）。ワークスペースのランタイム停止時の扱いなど。
// 停止したペインは自動で再読み込みせず、ユーザーが明示的に「再開」を押した時だけ loadSession すること。
it('requires an explicit resume for a stopped pane', async () => {
  connectionState.runtimeStopped = true;
  connectionState.status = 'disconnected';
  connectionState.sessionId = 'stopped';
  connectionState.sessionContext = { kind: 'workspace', cwd: '/workspace' };
  loadSession.mockClear();
  render();
  expect(testid('workspace-runtime-stopped')).not.toBeNull();
  expect(loadSession).not.toHaveBeenCalled();
  await act(async () => {
    [...container!.querySelectorAll('button')]
      .find((node) => node.textContent === 'Resume conversation')!
      .click();
  });
  expect(loadSession).toHaveBeenCalledWith('stopped', {
    sessionContext: { kind: 'workspace', cwd: '/workspace' },
  });
});

// 【補足】履歴の読み込み中もエディタは編集可能に保ち、送信（submit）だけを読み込み完了まで保留すること。
it('keeps the pane editor available while deferring sends until history loads', async () => {
  connectionState.loadingTranscript = true;
  render();

  expect(latestChatEditorProps?.disabled).toBe(false);
  expect(latestChatEditorProps?.submitDisabled).toBe(true);
  expect(latestOnSubmit!('pane draft')).toBe(false);
  expect(sendPrompt).not.toHaveBeenCalled();

  connectionState.loadingTranscript = false;
  rerender();
  expect(latestChatEditorProps?.submitDisabled).toBe(false);
  await act(async () => {
    latestOnSubmit!('pane draft');
  });
  expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(
    'pane draft',
    expect.objectContaining({ submittedPrompt: 'pane draft' }),
  );
});

// 【補足】ランタイム停止中は送信を遮断し、その理由（ACP の容量確保のため停止した）を通知すること。
it('fences pane submits while the runtime is stopped and says why', async () => {
  connectionState.runtimeStopped = true;
  connectionState.status = 'disconnected';
  // The parked state retains sessionId, so the status-based submit guard
  // alone does not catch this.
  // 停止（parked）状態でも sessionId は保持されるので、ステータスに基づく送信ガードだけではこれを防げない。
  connectionState.sessionId = 'stopped';
  const notice = vi.fn();
  render({ onImageIngestionNotice: notice });
  await act(async () => {
    testid('pane-submit')!.click();
  });
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledWith(
    'warning',
    'This workspace was stopped to free ACP capacity. Resume this conversation when needed.',
  );
});

// 【補足】/plan のモード切替を待っている間にランタイムが停止したら、保留していたプロンプトを送らないこと。
it('does not submit a deferred /plan prompt after the runtime stops', async () => {
  const prepared = deferred<{ mode: string }>();
  setApprovalMode.mockReturnValueOnce(prepared.promise);
  render();
  act(() => {
    latestOnSubmit!('/plan explain the migration');
  });
  expect(setApprovalMode).toHaveBeenCalledOnce();
  // The runtime stops while the plan-mode switch is still in flight; the
  // deferred continuation must re-check the fence before submitting.
  // プランモードへの切替がまだ処理中の間にランタイムが停止する。保留していた続き処理は、送信前に
  // この遮断（fence）を再確認しなければならない。
  connectionState = {
    ...connectionState,
    runtimeStopped: true,
    status: 'disconnected',
  };
  rerender();
  await act(async () => prepared.resolve({ mode: 'plan' }));
  expect(sendPrompt).not.toHaveBeenCalled();
});

// 【補足】`/plan /auth` のように書き換えられたアカウント系コマンドは、モードを変更する前にブロックすること。
it.each(['/auth', '/login', '/connect'])(
  'blocks rewritten /plan %s before changing mode',
  (command) => {
    const notice = vi.fn();
    connectionState.commands = [
      {
        name: 'auth',
        source: 'builtin-command',
        altNames: ['login', 'connect'],
      },
    ];
    render({
      modelManagement: { allowAdd: false },
      onImageIngestionNotice: notice,
    });
    act(() => {
      expect(latestOnSubmit!(`/plan ${command}`)).toBe(true);
    });
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(
      'warning',
      'Adding models is disabled by the host.',
    );
  },
);
// 【補足】非同期のプラン準備が終わった後に、モデル管理ポリシーを再チェックすること。
it('rechecks model policy after asynchronous plan preparation', async () => {
  const prepared = deferred<{ mode: string }>();
  setApprovalMode.mockReturnValueOnce(prepared.promise);
  const notice = vi.fn();
  render({ onImageIngestionNotice: notice });
  act(() => {
    latestOnSubmit!('/plan /auth');
  });
  expect(setApprovalMode).toHaveBeenCalledOnce();
  rerender({
    modelManagement: { allowAdd: false },
    onImageIngestionNotice: notice,
  });
  await act(async () => {
    prepared.resolve({ mode: 'yolo' });
  });
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledWith(
    'warning',
    'Adding models is disabled by the host.',
  );
});
// 【補足】モデル設定が無効でも、停止したペインの下書きは保持すること。
it('preserves a stopped pane draft even when model setup is disabled', () => {
  connectionState.runtimeStopped = true;
  const notice = vi.fn();
  render({
    modelManagement: { allowAdd: false },
    onImageIngestionNotice: notice,
  });
  act(() => {
    expect(latestOnSubmit!('/auth')).toBe(false);
  });
  expect(notice).toHaveBeenCalledExactlyOnceWith(
    'warning',
    'This workspace was stopped to free ACP capacity. Resume this conversation when needed.',
  );
  expect(sendPrompt).not.toHaveBeenCalled();
});
// 【補足】/auth の表示と実行可否は、読み込まれたコマンドの出所（builtin/project/存在しない）で決まること。
// project 由来の auth だけが表示される。
it.each(['builtin-command', 'project', 'missing'])(
  'uses loaded %s identity for the auth menu and dispatch',
  async (source) => {
    connectionState.commands = [
      { name: 'clear', source: 'builtin-command' },
      // A ready snapshot without any auth entry (disabled list, SSH
      // whitelist) must fail closed exactly like the builtin identity does.
      // 準備済みのスナップショットに auth のエントリが一切無い場合（無効化リストや SSH のホワイトリスト）も、
      // 組み込み（builtin）の識別情報と全く同じく、安全側に倒して拒否（fail closed）しなければならない。
      ...(source === 'missing' ? [] : [{ name: 'auth', source }]),
    ];
    render({ modelManagement: { allowAdd: false } });
    const names = latestChatEditorProps.commands.map(
      (command: { name: string }) => command.name,
    );
    expect(names.includes('auth')).toBe(source === 'project');
    await act(async () => {
      latestOnSubmit!('/auth');
    });
    expect(sendPrompt).toHaveBeenCalledTimes(source === 'project' ? 1 : 0);
  },
);

// 【補足】承認モードの許可リスト（ホストやワークスペース設定で選べるモードを制限する機能）のテスト。
// beforeEach でワークスペース単位の設定 API を使える能力（capabilities）を有効にしている。
describe('pane approval mode allowlist', () => {
  beforeEach(() => {
    connectionState.capabilities = {
      features: ['workspace_qualified_rest_core', 'workspace_settings'],
    };
  });

  // 【補足】ホストの許可リストが、分割ペインと埋め込みサイドタスクの入力欄に適用されること。
  it('applies host choices to split and embedded side-task composers', async () => {
    connectionState.currentMode = 'yolo';
    render({ embedded: true }, { allowedApprovalModes: ['default', 'auto'] });
    expect(latestChatEditorProps.availableModes).toEqual(['default', 'auto']);
    act(() => latestChatEditorProps.onSelectMode('yolo'));
    expect(setApprovalMode).not.toHaveBeenCalled();
    act(() => latestChatEditorProps.onCycleMode());
    await act(async () => {
      await Promise.resolve();
    });
    expect(setApprovalMode).toHaveBeenCalledWith('default', {
      planMode: false,
    });
    expect(workspaceByCwd).not.toHaveBeenCalled();
    rerender({ embedded: true }, { allowedApprovalModes: [] });
    setApprovalMode.mockClear();
    act(() => latestChatEditorProps.onCycleMode());
    expect(latestChatEditorProps.availableModes).toEqual([]);
    expect(setApprovalMode).not.toHaveBeenCalled();
  });

  // 【補足】直接選んだモードが許可リストに無ければ、onError で報告すること。
  it('reports when a directly selected mode is not offered', () => {
    const onError = vi.fn();
    render({ onError }, { allowedApprovalModes: ['default', 'auto'] });
    act(() => latestChatEditorProps.onSelectMode('yolo'));
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('not offered here: yolo'),
      }),
      expect.any(String),
    );
  });

  // 【補足】許可リストがあっても、plan は非対応として報告し続けること。
  it('keeps reporting plan as unsupported when an allowlist is set', async () => {
    const onError = vi.fn();
    render({ onError }, { allowedApprovalModes: ['auto'] });
    await act(async () => {
      latestChatEditorProps.onSelectMode('plan');
      await Promise.resolve();
    });
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          'Unsupported execution approval mode: plan',
        ),
      }),
      expect.any(String),
    );
  });

  // 【補足】ペインは自分のワークスペースの設定を読み、ワークスペースが変わったら古い選択肢を捨てること。
  it('reads its own workspace settings and drops old choices on workspace change', async () => {
    paneSettings.mockResolvedValueOnce({
      v: 1,
      settings: [
        { key: 'ui.allowedApprovalModes', values: { effective: ['auto'] } },
      ],
    } as never);
    render({ workspaceCwd: '/secondary' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(latestChatEditorProps.availableModes).toEqual(['auto']);
    paneSettings.mockResolvedValueOnce({
      v: 1,
      settings: [
        { key: 'ui.allowedApprovalModes', values: { effective: ['default'] } },
      ],
    } as never);
    rerender({ workspaceCwd: '/third' });
    expect(latestChatEditorProps.availableModes).toEqual([
      'default',
      'auto-edit',
      'auto',
      'yolo',
    ]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceByCwd).toHaveBeenLastCalledWith('/third');
    expect(latestChatEditorProps.availableModes).toEqual(['default']);
  });

  // 【補足】ペインが別ワークスペースへ移った後に届いた古い応答は無視すること（非同期の競合対策）。
  it('ignores an older workspace response after the pane has moved', async () => {
    const old = deferred<Awaited<ReturnType<typeof paneSettings>>>();
    paneSettings.mockReturnValueOnce(old.promise);
    render({ workspaceCwd: '/old' });
    paneSettings.mockResolvedValueOnce({
      v: 1,
      settings: [
        { key: 'ui.allowedApprovalModes', values: { effective: ['auto'] } },
      ],
    } as never);
    rerender({ workspaceCwd: '/new' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latestChatEditorProps.availableModes).toEqual(['auto']);
    await act(async () => {
      old.resolve({
        v: 1,
        settings: [
          { key: 'ui.allowedApprovalModes', values: { effective: ['yolo'] } },
        ],
      } as never);
      await old.promise;
    });
    expect(latestChatEditorProps.availableModes).toEqual(['auto']);
  });

  // 【補足】スタンドアロンのペインではプライマリの設定を読まず、ワークスペース指定の読み込みが失敗したら選択肢を空にすること。
  it('does not read primary settings for standalone panes or failed qualified reads', async () => {
    connectionState.sessionContext = { kind: 'standalone' };
    render();
    expect(workspaceByCwd).not.toHaveBeenCalled();
    connectionState.sessionContext = undefined;
    paneSettings.mockRejectedValueOnce(new Error('workspace unavailable'));
    rerender({ workspaceCwd: '/missing' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceByCwd).toHaveBeenCalledOnce();
    // A failed scoped read fails closed rather than offering every mode.
    // ワークスペース指定の読み込みが失敗したら、全モードを提示するのではなく安全側（空）に倒す。
    expect(latestChatEditorProps.availableModes).toEqual([]);
  });
});

// 【補足】ペインで報告された成果物（artifacts）の登録（R6-1）。
describe('pane reported-artifact registration (R6-1)', () => {
  it('registers reported artifacts for the pane session under its own provider', async () => {
    // Split panes and side tasks render ChatPane under their own
    // DaemonSessionProvider, so App's single registration mount (main
    // session only) must not be the only registration site.
    // 分割ペインやサイドタスクは、それぞれ専用の DaemonSessionProvider の下で ChatPane を描画する。
    // そのため App の単一の登録マウント（メインセッション専用）だけを登録箇所にしてはいけない。
    connectionState.sessionId = 'sess-pane';
    connectionState.capabilities = { features: ['session_artifacts'] };
    transcriptBlocksMock = [
      {
        kind: 'assistant',
        meta: {
          source: 'slash_command',
          sessionArtifacts: [
            {
              title: 'report',
              workspacePath: 'report.html',
              kind: 'html',
              storage: 'workspace',
            },
          ],
        },
      },
    ];
    render();
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(addArtifact).toHaveBeenCalledTimes(1);
    expect(addArtifact).toHaveBeenCalledWith({
      title: 'report',
      workspacePath: 'report.html',
      kind: 'html',
      storage: 'workspace',
    });
  });
});

// 【補足】ChatSurface への統合（slice 4）。ChatPane が共通の chat-core/ChatSurface を通して描画・操作を
// 委譲していること（質問への回答/却下、応答中フラグ、送信時のスクロール、キャンセル、エラー報告）を検証する。
describe('ChatPane ChatSurface convergence (slice 4)', () => {
  // 【補足】ChatSurface 経由で描画し、AskUserQuestion の回答と却下が正しいコントローラ経路で送られ、
  // isResponding が伝わり、送信時にトランスクリプトが最下部へスクロールすること。
  it('renders through ChatSurface, routes AskUserQuestion submit and dismiss, forwards isResponding, and scrolls transcript on submit', async () => {
    streamingStateValue = 'responding';
    pendingPermission = {
      id: 'ask-1',
      options: [
        { id: 'allow-once', label: 'Submit', kind: 'allow_once' },
        { id: 'reject-once', label: 'Ignore', kind: 'reject_once' },
      ],
      rawInput: {
        questions: [{ question: 'Pick one', options: [{ label: 'Alpha' }] }],
      },
    };
    render();
    const surface = testid('chat-surface');
    expect(surface).not.toBeNull();
    expect(surface?.className).toContain('surface');
    expect(testid('pane-messages')?.parentElement?.className).toContain('body');
    expect(testid('pane-messages')?.getAttribute('data-responding')).toBe(
      'true',
    );
    expect(testid('pane-messages')?.getAttribute('data-session-viewport')).toBe(
      'true',
    );
    expect(testid('pane-messages')?.getAttribute('data-approval')).toBe('no');
    expect(latestChatEditorProps.workspaceFeaturesEnabled).toBe(true);

    // Submit answers through ChatSurface -> controller.respondQuestion.
    // 回答の送信は ChatSurface -> controller.respondQuestion を通る。
    await act(async () => {
      const ok = await latestAskUserQuestionProps.onConfirm(
        'ask-1',
        'allow-once',
        { '0': 'Alpha' },
      );
      expect(ok).toBe(true);
    });
    expect(submitPermission).toHaveBeenCalledWith('ask-1', 'allow-once', {
      '0': 'Alpha',
    });

    // Dismissing a fresh question routes through controller.respondApproval.
    // 新しい質問の却下は controller.respondApproval を通る。
    pendingPermission = {
      id: 'ask-2',
      options: [
        { id: 'allow-once', label: 'Submit', kind: 'allow_once' },
        { id: 'reject-once', label: 'Ignore', kind: 'reject_once' },
      ],
      rawInput: {
        questions: [{ question: 'Pick two', options: [{ label: 'Beta' }] }],
      },
    };
    rerender();
    await act(async () => {
      const ok = await latestAskUserQuestionProps.onConfirm(
        'ask-2',
        'reject-once',
      );
      expect(ok).toBe(true);
    });
    expect(submitPermission).toHaveBeenCalledWith('ask-2', 'reject-once');

    // Submitting a prompt calls scrollToBottom through ChatSurface.transcriptRef.
    // プロンプト送信時は ChatSurface.transcriptRef 経由で scrollToBottom が呼ばれる。
    pendingPermission = null;
    streamingStateValue = 'idle';
    rerender();
    await act(async () => {
      latestOnSubmit?.('hello pane');
    });
    expect(transcriptScrollToBottom).toHaveBeenCalledTimes(1);
  });

  // 【補足】読み取り専用ではエディタを隠すが、入力欄の状態表示（status chrome）はマウントしたまま承認中の非表示制御も保つこと。
  it('keeps composer status chrome mounted and approval-hidden while hiding the editor in readOnly mode', () => {
    connectionState.runtimeStopped = true;
    render({ readOnly: true });
    expect(testid('chat-surface')).not.toBeNull();
    expect(container!.querySelector('[data-web-shell-composer]')).toBeNull();
    expect(testid('pane-streaming')).not.toBeNull();
    expect(testid('workspace-runtime-stopped')).not.toBeNull();
    expect(testid('pane-streaming')?.parentElement?.className).not.toContain(
      'composerHidden',
    );

    pendingPermission = {
      id: 'perm-ro',
      toolName: 'write_file',
      rawInput: {},
      options: [{ id: 'proceed', kind: 'allow_once' }],
    };
    rerender({ readOnly: true });
    expect(testid('pane-approval')).not.toBeNull();
    expect(testid('pane-streaming')?.parentElement?.className).toContain(
      'composerHidden',
    );
  });

  // 【補足】respondToPermission が false を返したら、ExitPlanMode の引き継ぎロックを解放すること。
  it('releases ExitPlanMode handoff lock when respondToPermission returns false', async () => {
    connectionState.currentMode = 'plan';
    connectionState.planExecutionMode = 'yolo';
    pendingPermission = {
      id: 'plan-unapplied',
      toolName: 'exit_plan_mode',
      toolKind: 'switch_mode',
      options: [{ id: 'restore_previous', kind: 'allow_once' }],
      content: [],
    };
    respondToPermission.mockResolvedValueOnce(false);
    render();
    await act(async () => {
      await expect(
        latestToolApprovalProps!.onConfirm(
          'plan-unapplied',
          'restore_previous',
        ),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(latestChatEditorProps.modeControlsDisabled).toBe(false);
  });

  // 【補足】許可応答の失敗やモードロックの原因を、onError へ元の原因のまま 1 回だけ報告する（二重報告しない）こと。
  it('preserves original permission failure and mode-lock causes in onError without double reporting', async () => {
    const onError = vi.fn();
    connectionState.currentMode = 'plan';
    connectionState.planExecutionMode = 'yolo';
    pendingPermission = {
      id: 'plan-diag',
      toolName: 'exit_plan_mode',
      toolKind: 'switch_mode',
      options: [{ id: 'restore_previous', kind: 'allow_once' }],
      content: [],
    };
    const modeDeferred = deferred<void>();
    setApprovalMode.mockReturnValueOnce(modeDeferred.promise);
    render({ onError });

    // Same-tick mode lock surfaces the localized mode.changePending error once.
    // 同じティックのモードロックは、ローカライズされた mode.changePending エラーとして 1 回だけ表に出る。
    await act(async () => {
      latestChatEditorProps.onSelectMode('yolo');
      await expect(
        latestToolApprovalProps!.onConfirm('plan-diag', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error)?.message).toContain(
      'A mode change or plan confirmation is pending',
    );
    expect(onError.mock.calls[0]?.[1]).toBe(
      'Failed to submit permission choice',
    );

    await act(async () => {
      modeDeferred.resolve(undefined);
      await Promise.resolve();
    });
    onError.mockClear();

    // Transport failure surfaces the original daemon error once.
    // 通信（transport）の失敗は、デーモンの元のエラーとして 1 回だけ表に出る。
    const transportErr = new Error('daemon says: plan mode changed');
    respondToPermission.mockRejectedValueOnce(transportErr);
    await act(async () => {
      await expect(
        latestToolApprovalProps!.onConfirm('plan-diag', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      transportErr,
      'Failed to submit permission choice',
    );

    // Mount the real AskUserQuestion card: a failed dismissal must report the
    // original cause exactly once (no double report from card + pane) and leave
    // no stale record for a subsequent tool-approval refusal.
    // 本物の AskUserQuestion カードをマウントする。却下に失敗したら元の原因をちょうど 1 回だけ報告し
    // （カードとペインの両方から二重に報告しない）、後続のツール承認の拒否に古い記録を残さないこと。
    onError.mockClear();
    renderRealAskUserQuestion = true;
    pendingPermission = {
      id: 'ask-diag',
      options: [
        { id: 'allow-once', label: 'Submit', kind: 'allow_once' },
        { id: 'reject-once', label: 'Ignore', kind: 'reject_once' },
      ],
      rawInput: {
        questions: [{ question: 'Pick', options: [{ label: 'One' }] }],
      },
    };
    rerender({ onError });
    const dismissErr = new Error('dismiss failed');
    submitPermission.mockRejectedValueOnce(dismissErr);
    const ignoreBtn = [...container!.querySelectorAll('button')].find((btn) =>
      /ignore/i.test(btn.textContent ?? ''),
    );
    expect(ignoreBtn).toBeDefined();
    await act(async () => {
      ignoreBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      dismissErr,
      'Failed to submit permission choice',
    );

    // Next tool-approval refusal (returning false with no thrown cause) must
    // surface the generic approval-rejection fallback, not the stale dismissErr.
    // 次のツール承認の拒否（例外なしで false を返す）は、古い dismissErr ではなく汎用の「承認拒否」の
    // フォールバックメッセージを出さなければならない。
    onError.mockClear();
    renderRealAskUserQuestion = false;
    pendingPermission = {
      id: 'perm-after-dismiss',
      toolName: 'write_file',
      rawInput: {},
      options: [{ id: 'proceed', kind: 'allow_once' }],
    };
    rerender({ onError });
    submitPermission.mockResolvedValueOnce(false);
    await act(async () => {
      await expect(
        latestToolApprovalProps!.onConfirm('perm-after-dismiss', 'proceed'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'Approval was not accepted',
    );
  });

  // 【補足】停止ボタンは ChatSurface の controller.cancel() を通り、キャンセル失敗の原因を 1 回だけ報告し、
  // アンマウント後に遅れて届いたエラーは報告しないこと。
  it('routes Stop through ChatSurface controller.cancel(), preserving the cancel cause once and suppressing late errors after unmount', async () => {
    const onError = vi.fn();
    streamingStateValue = 'responding';
    const cancelErr = new Error('daemon cancel boom');
    cancel.mockRejectedValueOnce(cancelErr);
    render({ onError });
    expect(latestTranscriptViewportProps.isResponding).toBe(true);

    await act(async () => {
      testid('pane-cancel')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(cancelErr, 'Failed to cancel request');

    // Controller phase returns to idle when streaming stops.
    // ストリーミングが止まると、コントローラのフェーズはアイドルに戻る。
    streamingStateValue = 'idle';
    rerender({ onError });
    expect(latestTranscriptViewportProps.isResponding).toBe(false);

    // A late cancel failure settling after unmount must not report an error.
    // アンマウント後に遅れて確定したキャンセル失敗では、エラーを報告してはいけない。
    onError.mockClear();
    streamingStateValue = 'responding';
    rerender({ onError });
    let rejectLateCancel!: (reason: unknown) => void;
    cancel.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectLateCancel = reject;
      }),
    );
    await act(async () => {
      testid('pane-cancel')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    act(() => root!.unmount());
    root = null;
    await act(async () => {
      rejectLateCancel(new Error('late cancel boom'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】停止が成功した場合、キャンセルはちょうど 1 回だけ送られ、エラーは報告されないこと。
  it('sends exactly one cancel and reports no error when Stop resolves', async () => {
    const onError = vi.fn();
    streamingStateValue = 'responding';
    render({ onError });

    await act(async () => {
      testid('pane-cancel')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】同じティックで 2 回の停止がどちらも失敗した場合、それぞれの原因を FIFO（先入れ先出し）順で報告すること。
  it('preserves FIFO error causes when two concurrent Stop attempts reject in the same tick', async () => {
    const onError = vi.fn();
    streamingStateValue = 'responding';
    let rejectA!: (reason: unknown) => void;
    let rejectB!: (reason: unknown) => void;
    cancel
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectA = reject;
        }),
      )
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectB = reject;
        }),
      );
    render({ onError });

    await act(async () => {
      testid('pane-cancel')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      testid('pane-cancel')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });

    const errA = new Error('stop A boom');
    const errB = new Error('stop B boom');
    await act(async () => {
      rejectA(errA);
      rejectB(errB);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(cancel).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenNthCalledWith(
      1,
      errA,
      'Failed to cancel request',
    );
    expect(onError).toHaveBeenNthCalledWith(
      2,
      errB,
      'Failed to cancel request',
    );
  });

  // 【補足】テストごとに TranscriptViewport のキャプチャがリセットされ、DaemonTranscriptViewport と
  // DAEMON_STATUS_CARD_RENDERERS が TranscriptViewport に配線されていること。
  it('resets viewport captures between tests and wires DaemonTranscriptViewport and DAEMON_STATUS_CARD_RENDERERS into TranscriptViewport', () => {
    expect(
      latestTranscriptViewportProps.sessionViewportComponent,
    ).toBeUndefined();
    expect(latestDaemonStatusCards).toBeUndefined();

    render();
    expect(latestTranscriptViewportProps.sessionViewportComponent).toBe(
      DaemonTranscriptViewport,
    );
    expect(latestDaemonStatusCards).toBe(DAEMON_STATUS_CARD_RENDERERS);
  });
});
