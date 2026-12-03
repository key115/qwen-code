// @vitest-environment jsdom

// 【補足】このファイルの役割: Managed（ホスト型エージェント）モードのセッション画面
// ManagedSessionsPage.tsx のページ単位の結合テスト。App.tsx / ManagedAgentWebShell.tsx から
// 描画されるページを jsdom 上にマウントし、ManagedAgentProvider（バックエンド API クライアント）を
// vi.fn() でモックして、セッション一覧・トランスクリプト（transcript）復元・SSE イベント購読・
// プロンプト送信・キャンセル・承認（approval）・質問・タスク・コンテキスト圧縮・ターミナル等の
// UI 振る舞いと API 呼び出しの対応を検証する。
// 【補足】MessageList / ChatEditor / xterm は重いため軽量なモックに差し替え、ページが渡す props
// （messages など）を mocks 経由で観測する。各テストは beforeEach で作った provider を基準に、
// mocks.client の各メソッドの戻り値をテストごとに上書きしてシナリオを組み立てる。

import { act, useContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isShellResultDisplay } from '@qwen-code/sdk/daemon';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { getManagedClientId } from './managed-session-storage';
import { webcrypto } from 'node:crypto';
import { pendingQuestion } from './managed-question.test-fixtures';
import {
  sideQuery,
  sideQueryContext,
} from './managed-side-query.test-fixtures';
import * as pendingStorage from './managed-pending-storage';
import { I18nProvider } from '../../i18n';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../../customization';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
  ManagedContextCompressionOperation,
  ManagedTask,
} from './managed-agent-provider';
import type { Message } from '../../adapters/types';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { getComposerDraftStorageKey } from '../../hooks/useComposerCore';
import { getSlashCommandCompletionResult } from '../../completions/slashCompletion';
import { createInputAnnotationsFromComposerTags } from '../../utils/composerTag';
import type { ComponentProps } from 'react';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from '../messages/tools/ToolDetailsContext';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される（vi.mock はファイル先頭へ巻き上げ
// られるため）。モック関数や観測用の変数をここで作り、モックファクトリとテスト本体の両方から参照する。
// client は ManagedAgentProvider の各 API（一覧・取得・トランスクリプト・イベント購読・作成・送信・
// キャンセル・キャンセル状態照会）を表すモック。
const mocks = vi.hoisted(() => ({
  useWorkspace: vi.fn(),
  restoreEditorDraft: vi.fn<() => string>(),
  commitAccepted: vi.fn(),
  loadToolDetails: undefined as ToolDetailsLoader | undefined,
  messageListProps: undefined as
    | Pick<
        ComponentProps<(typeof import('../MessageList'))['MessageList']>,
        'messages' | 'showRetryHint' | 'onRetryClick'
      >
    | undefined,
  clearEditor: vi.fn(),
  editorProps: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
  client: {
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: mocks.useWorkspace,
  // The shared approval card asks whether a tool is an agent launch.
  // 共有の承認カード（approval card）が、ツールがエージェント起動かどうかを問い合わせるためのもの。
  isAgentTool: () => false,
}));
// The terminal surface renders xterm, which jsdom cannot host; mock it so the
// panel can mount in the page-level terminal tests.
//
// 日本語
// ターミナル表示は xterm を描画するが jsdom では動かせない。ページ単位のターミナルテストで
// パネルをマウントできるよう、xterm をモックする。
// 【補足】write はコールバックを即時呼び出し、parser.registerCsiHandler は dispose 可能な
// オブジェクトを返すだけの最小実装。
const terminalMock = {
  cols: 80,
  rows: 24,
  loadAddon: vi.fn(),
  open: vi.fn(),
  resize: vi.fn(),
  write: vi.fn((_text: string, callback?: () => void) => callback?.()),
  writeln: vi.fn(),
  focus: vi.fn(),
  blur: vi.fn(),
  refresh: vi.fn(),
  dispose: vi.fn(),
  onData: vi.fn((_listener: (data: string) => void) => ({ dispose: vi.fn() })),
  parser: {
    registerCsiHandler: vi.fn(
      (_id: { final: string }, _handler: () => boolean) => ({
        dispose: vi.fn(),
      }),
    ),
  },
};
vi.mock('@xterm/xterm', () => ({ Terminal: vi.fn(() => terminalMock) }));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(() => ({ fit: vi.fn() })),
}));
// 【補足】ローカルファイル連携（ブラウザのローカルフォルダをエージェントへ公開する橋渡し）フックの
// モック。status を書き換えることで接続状態を切り替えられる。
const localFilesBridge = vi.hoisted(() => ({
  status: { phase: 'idle', blocker: null } as {
    phase: string;
    blocker: null;
    rootName?: string;
    toolCount?: number;
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
}));
vi.mock('../../local-files/useManagedLocalFilesBridge', () => ({
  useManagedLocalFilesBridge: () => localFilesBridge,
}));
// 【補足】MessageList のモック。受け取った messages を JSON として <pre data-testid="messages"> に
// 出力し、テストは文字列一致でページが組み立てたメッセージを検証する。retry 関連 props と
// ToolDetailsContext のローダーも mocks に保存して後から観測できるようにする。
vi.mock('../MessageList', () => ({
  MessageList: ({
    messages,
    hasOlderHistory,
    onLoadOlderHistory,
    onToolResultOpen,
    pendingApproval,
    welcomeHeader,
    showRetryHint,
    onRetryClick,
    tailContent,
  }: {
    messages: ComponentProps<
      (typeof import('../MessageList'))['MessageList']
    >['messages'];
    hasOlderHistory: boolean;
    onLoadOlderHistory: () => Promise<void>;
    onToolResultOpen?: (itemId: string) => void;
    pendingApproval?: unknown;
    welcomeHeader?: ReactNode;
    showRetryHint?: boolean;
    onRetryClick?: () => void;
    tailContent?: ReactNode;
  }) => {
    mocks.messageListProps = { messages, showRetryHint, onRetryClick };
    mocks.loadToolDetails = useContext(ToolDetailsContext);
    // 【補足】下の JSX 内コメントの訳: 実際の MessageList はこの prop（pendingApproval）をもとに
    // 折りたたみを決めるため、両者の結合を観測できるようモックでも公開する必要がある。
    return (
      <>
        {welcomeHeader}
        {tailContent}
        <button onClick={() => onToolResultOpen?.('item-1')}>
          Open tool output
        </button>
        <pre data-testid="messages">{JSON.stringify(messages)}</pre>
        {/* The real MessageList keys its folding off this prop, so the mock has
          to expose it for the join between the two to be observed. */}
        <pre data-testid="message-list-pending-approval">
          {JSON.stringify(pendingApproval ?? null)}
        </pre>
        {hasOlderHistory && (
          <button onClick={() => void onLoadOlderHistory()}>
            Older history
          </button>
        )}
      </>
    );
  },
}));

// 【補足】ChatEditor（入力欄）のモック。textarea と送信/停止ボタンだけの簡易フォームで、
// 実エディタと同じ EditorHandle（setText/clear/getText/focus）を forwardRef + useImperativeHandle で
// 公開する。onSubmit の戻り値が false（送信拒否）なら下書きを保持し、それ以外は入力を空にする。
// 【補足】vi.mock のファクトリ内では外側の import を使えないため、react を動的 import している。
vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle, useRef, useState } = await import(
    'react'
  );
  return {
    ChatEditor: forwardRef<
      EditorHandle,
      ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    >((props, ref) => {
      mocks.editorProps = props;
      const [value, setValue] = useState(
        () => props.composerInput?.text ?? mocks.restoreEditorDraft(),
      );
      const input = useRef<HTMLTextAreaElement>(null);
      const update = (text: string) => {
        setValue(text);
        props.onInputTextChange?.(text);
      };
      useImperativeHandle(
        ref,
        () =>
          ({
            setText: update,
            clearText: () => update(''),
            clear: () => {
              mocks.clearEditor();
              update('');
            },
            getText: () => input.current?.value ?? '',
            focus: () => input.current?.focus(),
          }) as EditorHandle,
      );
      return (
        <form
          data-managed-composer-scope={props.composerScopeKey}
          onSubmit={(event) => {
            event.preventDefault();
            // Matches the real editor: a submit-disabled composer keeps the
            // draft and never reaches the page's submit path.
            // 日本語
            // 実エディタと同じ挙動: 送信不可の入力欄は下書きを保持し、ページの送信処理には到達しない。
            if (props.submitDisabled) return;
            const accepted = props.onSubmit(value, undefined, undefined, () => {
              mocks.commitAccepted();
              update('');
            });
            if (accepted !== false) update('');
          }}
        >
          <textarea
            ref={input}
            aria-label={props.placeholderText}
            value={value}
            disabled={props.disabled}
            onChange={(event) => update(event.target.value)}
          />
          <button
            type="submit"
            disabled={
              props.disabled ||
              props.submitDisabled ||
              props.isPreparing ||
              !value.trim()
            }
          >
            Send
          </button>
          {props.isRunning && (
            <button
              type="button"
              disabled={!props.onCancel || props.isPreparing}
              onClick={props.onCancel}
            >
              Stop managed task
            </button>
          )}
        </form>
      );
    }),
  };
});

// 【補足】テスト対象とフィクスチャの import。ESM の import はファイル先頭へ巻き上げられるが、
// vi.mock も巻き上げられるので、モック適用後のモジュールが読み込まれる。
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { artifact, result } from './managed-tool-result.test-fixtures';
import { task, taskOperation } from './managed-task.test-fixtures';
import {
  diagnosticContext,
  diagnosticResources,
  diagnosticStats,
  diagnosticTrace,
} from './managed-diagnostics.test-fixtures';

// 【補足】セッション一覧/詳細 API が返すセッション要約（ManagedAgentSessionSummary）を作るヘルパー。
// 既定は「完了済み・ランタイム準備済み・送信可・キャンセル不可」。extra で部分的に上書きする。
function summary(
  sessionId = 's1',
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    activeTurnId: 'p1',
    title: `Task ${sessionId}`,
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
    ...extra,
  };
}

// 【補足】assistant_delta（アシスタント応答の差分テキスト）イベントを作るヘルパー。
function event(id: number, text: string): ManagedAgentSessionEvent {
  return {
    id,
    at: id,
    type: 'assistant_delta',
    sessionId: 's1',
    turnId: 'p1',
    data: { text },
  };
}

// 【補足】マイクロタスクキューを数回回して、await チェーンの先にある state 更新を反映させる。
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

// 【補足】ツール実行承認待ち（write_file の Allow/Deny）を表す保留アクションのフィクスチャ。
const pendingAction = {
  actionId: 'tool_approval_1',
  sessionId: 's1',
  turnId: 'p1',
  functionCallId: 'call-1',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: Date.now() + 600_000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
  ],
};

describe('ManagedSessionsPage', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onSelect: ReturnType<typeof vi.fn>;
  let provider: ManagedAgentProvider;

  // 【補足】各テスト前に: モックをリセットし、Storage を空にし、既定のモック応答
  // （セッション s1 は完了済み、トランスクリプトは 'Persisted answer'、イベント購読は abort まで待機）を
  // 設定してから、React ルートを作り直す。
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.messageListProps = undefined;
    mocks.restoreEditorDraft.mockReturnValue('');
    provider = {
      storageKey: 'http://managed-test',
      canCancel: true,
      ...mocks.client,
    };
    sessionStorage.clear();
    localStorage.clear();
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary()],
    });
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [
        event(1, 'Persisted answer'),
        { ...event(2, ''), type: 'completed' },
      ],
      lastEventId: 2,
    });
    // 【補足】async generator（非同期ジェネレーター）で SSE 購読を模す。中断シグナル（AbortSignal）が
    // abort されるまで待ってから何も yield せず終了する＝「接続中だがイベントなし」の状態。
    mocks.client.subscribeEvents.mockImplementation(async function* (
      _id: string,
      opts: { signal: AbortSignal },
    ) {
      await new Promise<void>((resolve) => {
        if (opts.signal.aborted) resolve();
        else
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
      yield* [];
    });
    mocks.client.createSession.mockResolvedValue({
      sessionId: 'created',
      turnId: 'p-new',
    });
    mocks.client.submitPrompt.mockResolvedValue({
      sessionId: 's1',
      turnId: 'p-next',
    });
    mocks.client.cancel.mockResolvedValue({
      sessionId: 's1',
      turnId: 'p1',
      operationId: 'cancel-1',
    });
    mocks.client.queryCancelOperation.mockResolvedValue({
      sessionId: 's1',
      operationId: 'cancel-1',
      type: 'cancel',
      status: 'running',
      replayed: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onSelect = vi.fn();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 【補足】I18nProvider と WebShellCustomizationProvider で包んでページを描画するヘルパー。
  // act() 内で flush まで行うので、初回ロード（一覧・トランスクリプト取得）の反映後に戻る。
  async function render(
    sessionId?: string,
    language: 'en' | 'zh-CN' | 'zh-TW' | 'ru' = 'en',
    managedAgentProvider: ManagedAgentProvider | null = provider,
    navigationTarget?: HTMLElement | null,
    interactive = true,
    extraProps: Partial<ComponentProps<typeof ManagedSessionsPage>> = {},
    customization: WebShellCustomization = {},
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <WebShellCustomizationProvider value={customization}>
            <ManagedSessionsPage
              sessionId={sessionId}
              onSelectSession={onSelect}
              managedAgentProvider={managedAgentProvider ?? undefined}
              navigationTarget={navigationTarget}
              interactive={interactive}
              {...extraProps}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
  }

  // 【補足】Managed 機能一覧（capability inventory）は静的データなので、開いても API 呼び出し回数が
  // 増えないこと、35 個の surface が並ぶことを検証する（セッション未選択/選択の両方）。
  it.each([undefined, 's1'] as const)(
    'opens the static Managed capability inventory from session %s without new requests',
    async (sessionId) => {
      await render(sessionId);
      const calls = Object.values(mocks.client).map(
        (method) => method.mock.calls.length,
      );
      const trigger = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Managed capabilities',
      );
      expect(trigger).toBeDefined();
      await act(async () => trigger!.click());
      expect(document.querySelectorAll('[data-managed-surface]')).toHaveLength(
        35,
      );
      expect(
        Object.values(mocks.client).map((method) => method.mock.calls.length),
      ).toEqual(calls);
    },
  );

  // 【補足】ナビゲーションを外部要素（navigationTarget）に描画するフルシェル配置でも同じ静的一覧が
  // 追加リクエストなしで開けることを検証する。
  it.each([undefined, 's1'])(
    'opens the same static inventory in the full-shell home layout from session %s without new requests',
    async (sessionId) => {
      const navigationTarget = document.createElement('div');
      document.body.appendChild(navigationTarget);
      try {
        await render(sessionId, 'en', provider, navigationTarget);
        const calls = Object.values(mocks.client).map(
          (method) => method.mock.calls.length,
        );
        const trigger = [...container.querySelectorAll('button')].find(
          (button) => button.textContent === 'Managed capabilities',
        );
        expect(trigger).toBeDefined();
        await act(async () => trigger!.click());
        expect(
          document.querySelectorAll('[data-managed-surface]'),
        ).toHaveLength(35);
        expect(
          Object.values(mocks.client).map((method) => method.mock.calls.length),
        ).toEqual(calls);
      } finally {
        navigationTarget.remove();
      }
    },
  );

  // 【補足】hostSessionOnly（ホストが指定した既存セッションのみ表示）でも、一覧取得や作成 API を
  // 呼ばずに静的一覧を開けることを検証する。
  it('exposes the static inventory to an existing host-only Session without catalog or creation requests', async () => {
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    const calls = Object.values(mocks.client).map(
      (method) => method.mock.calls.length,
    );
    const trigger = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Managed capabilities',
    );
    expect(trigger).toBeDefined();
    await act(async () => trigger!.click());
    expect(document.querySelectorAll('[data-managed-surface]')).toHaveLength(
      35,
    );
    expect(
      Object.values(mocks.client).map((method) => method.mock.calls.length),
    ).toEqual(calls);
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
  });

  // 【補足】ロシア語のような長い訳語でも、ツールバーのボタン群が flex-wrap で折り返せることを検証する。
  it('keeps all toolbar actions wrappable when narrow layouts use long translations', async () => {
    await render('s1', 'ru');
    const newButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Новая управляемая задача',
    );
    const actions = container.querySelector(
      '[data-managed-surface-decisions-trigger]',
    );
    expect(newButton).toBeDefined();
    expect(actions).not.toBeNull();
    expect(actions!.textContent).toBe('Возможности Managed');
    expect(newButton!.parentElement!.className).toContain('flex-wrap');
    expect(actions!.parentElement!.className).toContain('flex-wrap');
  });

  // 【補足】メインタスク実行中（canSend: false）でも、/btw と /recap はサイドクエリ（sideQueries.create）
  // として扱われ、ユーザーメッセージキューや submitPrompt・cancel に流れないことを検証する。
  // 冪等キー（idempotencyKey）付きで作成されることも確認する。
  it('intercepts BTW and recap before main-task busy and queue admission', async () => {
    const create = vi.fn().mockImplementation(async (_sessionId, request) => ({
      ...sideQuery,
      queryId: request.kind === 'recap' ? 'recap-1' : 'btw-1',
      kind: request.kind,
      trigger: request.trigger ?? 'manual',
      question: request.question ?? null,
    }));
    const queue = vi.fn();
    provider = {
      ...provider,
      userMessages: {
        query: vi.fn().mockResolvedValue({ paused: false, messages: [] }),
        command: queue,
      },
      sideQueries: {
        context: vi.fn().mockResolvedValue(sideQueryContext),
        list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        create,
        get: vi.fn(),
        stream: vi.fn().mockImplementation(async function* () {}),
        cancel: vi.fn(),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'agent_running',
        capabilities: {
          canSend: false,
          canCancel: true,
          btw: true,
          recap: true,
        },
      }),
    );
    await render('s1');
    await act(async () => {
      mocks.editorProps!.onSubmit(
        '/btw private follow-up',
        undefined,
        undefined,
        mocks.commitAccepted,
      );
      await flush();
    });
    expect(create).toHaveBeenCalledWith(
      's1',
      { kind: 'btw', question: 'private follow-up' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(queue).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    await act(async () => {
      mocks.editorProps!.onSubmit(
        '/recap',
        undefined,
        undefined,
        mocks.commitAccepted,
      );
      await flush();
    });
    expect(create).toHaveBeenLastCalledWith(
      's1',
      { kind: 'recap', trigger: 'manual' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(mocks.commitAccepted).toHaveBeenCalledTimes(2);
    expect(mocks.client.cancel).not.toHaveBeenCalled();
  });

  // 【補足】読み取り専用（interactive=false）セッションでも各言語の診断ダイアログを開けること、
  // 表示対象セッションが変わると診断取得の AbortSignal が abort されダイアログが閉じること、
  // 元のセッションに戻っても勝手に再オープン・再取得しないことを検証する。
  it.each([
    { home: false, language: 'en', title: 'Session diagnostics' },
    { home: true, language: 'zh-CN', title: '会话诊断' },
    { home: false, language: 'zh-TW', title: '會話診斷' },
    { home: true, language: 'ru', title: 'Диагностика сессии' },
  ] as const)(
    'opens $language diagnostics in a read-only Session and closes them on owner change (home: $home)',
    async ({ home, language, title }) => {
      const getContextUsage = vi.fn().mockResolvedValue(diagnosticContext);
      provider = {
        ...provider,
        diagnostics: {
          getContextUsage,
          getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
          getResources: vi.fn().mockResolvedValue(diagnosticResources),
          listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
        },
      };
      mocks.client.getSession.mockImplementation(async (id: string) =>
        summary(id, {
          phase: 'completed',
          capabilities: { canSend: false, canCancel: false, diagnostics: true },
        }),
      );
      const navigation = home ? null : undefined;
      await render('s1', language, provider, navigation, false);
      expect(getContextUsage).not.toHaveBeenCalled();
      const button = [...container.querySelectorAll('button')].find(
        (item) => item.textContent === title,
      );
      expect(button).toBeDefined();
      await act(async () => button!.click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'model-a',
      );
      const signal = getContextUsage.mock.calls[0][1].signal as AbortSignal;
      await render('s2', language, provider, navigation, false);
      expect(signal.aborted).toBe(true);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await render('s1', language, provider, navigation, false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(getContextUsage).toHaveBeenCalledTimes(1);
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】ターミナル入口ボタンは capabilities.terminal === true かつ provider.terminal がある
  // 場合だけ表示されることを、真偽値・null・未定義・provider 無しの組み合わせで検証する。
  it.each([
    { terminal: true, withProvider: true, shown: true },
    { terminal: false, withProvider: true, shown: false },
    { terminal: null, withProvider: true, shown: false },
    { terminal: undefined, withProvider: true, shown: false },
    { terminal: true, withProvider: false, shown: false },
  ])(
    'gates the terminal entry on capabilities.terminal ($terminal, provider: $withProvider)',
    async ({ terminal, withProvider, shown }) => {
      provider = {
        ...provider,
        ...(withProvider
          ? {
              terminal: {
                ticket: vi.fn(),
                webSocketUrl: () => 'ws://managed-test/terminal',
              },
            }
          : {}),
      };
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: {
            canSend: false,
            canCancel: false,
            ...(terminal === undefined ? {} : { terminal }),
          },
        }),
      );
      await render('s1');
      const button = [...container.querySelectorAll('button')].find(
        (item) => item.textContent === 'Terminal',
      );
      expect(button !== undefined).toBe(shown);
    },
  );

  // 【補足】interactive の一時的な false 化や、サマリー再取得で terminal 権限が一時的に消えた場合でも、
  // 稼働中のターミナルパネルをアンマウントしない（＝release フレームを送って PTY を終了させない）ことを
  // 検証する。偽の WebSocket で送信フレームを記録し、resize は送られ release は送られないことを確認する。
  it('keeps the terminal mounted across transient interactive and summary dips', async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    class FakeWs {
      static OPEN = 1;
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onclose: ((event: { code: number }) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(
        public url: string,
        public protocols?: string | string[],
      ) {
        // Open the socket so the cleanup's readyState === OPEN release-frame
        // guard is actually exercised; a never-open fake leaves `sent` empty
        // and makes the no-release assertion below vacuous.
        //
        // 日本語
        // ソケットを OPEN にしておくことで、クリーンアップ時の「readyState === OPEN なら release
        // フレームを送る」ガードが実際に通るようにする。一度も開かない偽物だと sent が空のままになり、
        // 下の「release を送っていない」アサーションが無意味（vacuous）になる。
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: unknown) {
        sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal('WebSocket', FakeWs);
    // The panel only connects inside requestAnimationFrame; fake timers queue
    // that frame but never run it, so without this stub the socket is never
    // constructed and the no-release assertion below stays vacuous.
    //
    // 日本語
    // パネルは requestAnimationFrame 内でしか接続しない。偽タイマーはそのフレームを積むだけで
    // 実行しないため、このスタブが無いとソケットが生成されず、下のアサーションが無意味になる。
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    provider = {
      ...provider,
      terminal: {
        ticket: vi
          .fn()
          .mockResolvedValue({ ticket: 't', expiresInSeconds: 30 }),
        webSocketUrl: () => 'ws://managed-test/terminal',
      },
    };
    // Drive a REAL summary refetch: the hook refreshes the summary on a
    // context_changed event. Without emitting one, the dip mock below is never
    // applied to currentSummary and the survival assertion stays vacuous.
    //
    // 日本語
    // 実際のサマリー再取得を駆動する: フックは context_changed イベントでサマリーを更新する。
    // これを発行しないと、下の「権限が一時的に消える」モックが currentSummary に反映されず、
    // 「生き残る」ことのアサーションが無意味になる。
    let emitContextChanged!: () => void;
    const contextChanged = new Promise<void>((resolve) => {
      emitContextChanged = resolve;
    });
    mocks.client.subscribeEvents.mockImplementation(async function* (
      _id: string,
      opts: { signal: AbortSignal },
    ) {
      await contextChanged;
      if (opts.signal.aborted) return;
      yield {
        id: 3,
        at: 3,
        type: 'context_changed',
        sessionId: 's1',
        turnId: 'p1',
        data: {},
      };
      await new Promise<void>((resolve) => {
        if (opts.signal.aborted) resolve();
        else
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, terminal: true },
      }),
    );
    await render('s1');
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Terminal',
    );
    await act(async () => {
      button!.click();
      await flush();
    });
    await act(async () => vi.dynamicImportSettled());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    // A side panel opens: interactive dips false, but the live terminal must
    // not unmount (that would send the release frame and SIGTERM the PTY).
    //
    // 日本語
    // サイドパネルが開く: interactive が一時的に false になるが、稼働中のターミナルは
    // アンマウントしてはならない（release フレームが送られ PTY に SIGTERM が届いてしまう）。
    await render('s1', 'en', provider, null, false);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    // A real summary refetch applies a capability dip (terminal absent). The
    // panel must stay mounted: unmounting would send the release frame and
    // SIGKILL the live PTY. Emitting context_changed drives refreshSummary so
    // the dip is actually applied to currentSummary, not just mocked.
    //
    // 日本語
    // 実際のサマリー再取得で権限の一時的な欠落（terminal が無い）を適用する。パネルはマウントされた
    // ままでなければならない: アンマウントすると release フレームが送られ、稼働中の PTY が SIGKILL
    // される。context_changed を発行して refreshSummary を動かし、モックしただけでなく
    // currentSummary に実際に反映させる。
    mocks.client.getSession.mockResolvedValue(summary('s1', {}));
    await act(async () => {
      emitContextChanged();
      await flush();
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    // Positive witness that the socket was constructed and opened: the onopen
    // handler sends a resize control frame. Without it the no-release assertion
    // below could pass simply because no socket ever existed.
    //
    // 日本語
    // ソケットが生成・オープンされたことの積極的な証拠: onopen ハンドラーは resize 制御フレームを送る。
    // これが無いと、ソケットが存在しなかっただけで「release 無し」のアサーションが通ってしまう。
    expect(
      sent.some(
        (message) =>
          typeof message === 'string' &&
          message.startsWith('\x00{"type":"resize"'),
      ),
    ).toBe(true);
    expect(sent).not.toContain('\x00{"type":"release"}');
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // 【補足】定期的なセッション再取得（約 3.5 秒後）が 404 になった＝閲覧権限を失った場合、
  // 診断ダイアログと診断ボタンが消え、診断取得のリクエストも abort されることを検証する。
  it('clears diagnostic content when the Session read loses permission', async () => {
    vi.useFakeTimers();
    const getContextUsage = vi.fn().mockResolvedValue(diagnosticContext);
    provider = {
      ...provider,
      diagnostics: {
        getContextUsage,
        getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
        getResources: vi.fn().mockResolvedValue(diagnosticResources),
        listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, diagnostics: true },
      }),
    );
    await render('s1');
    await click('Session diagnostics');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'model-a',
    );
    mocks.client.getSession.mockRejectedValue(
      new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3_500));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).not.toContain('Session diagnostics');
    expect(getContextUsage.mock.calls[0][1].signal.aborted).toBe(true);
  });

  // 【補足】ローカルファイル入口ボタンは capabilities.clientFiles が有効なときだけ、ホーム配置/単独
  // 配置の両方のヘッダーに表示されることを検証する。
  it.each(
    [true, false].flatMap((enabled) =>
      [true, false].map((home) => ({ enabled, home })),
    ),
  )(
    'gates the local files entry on the session capability (enabled: $enabled, home: $home)',
    async ({ enabled, home }) => {
      provider = {
        ...provider,
        clientFiles: {
          transport: () => ({
            baseUrl: 'http://managed-test/api/agent/web-shell/v1',
            fetch: async () => new Response('{}', { status: 200 }),
          }),
        },
      };
      mocks.client.getSession.mockImplementation(async (id: string) =>
        summary(id, {
          capabilities: {
            canSend: false,
            canCancel: false,
            ...(enabled ? { clientFiles: true } : {}),
          },
        }),
      );
      // The entry is inserted into two different headers (the home
      // ChatContextHeader and the standalone session header); render both so
      // neither insertion is unwitnessed.
      //
      // 日本語
      // 入口は 2 つの異なるヘッダー（ホームの ChatContextHeader と単独セッションのヘッダー）に挿入される。
      // どちらの挿入も検証されるよう、両方の配置で描画する。
      await render('s1', 'en', provider, home ? null : undefined);
      const button = container.querySelector(
        'button[aria-label="Local files"]',
      );
      expect(button !== null).toBe(enabled);
    },
  );

  // 【補足】セッションタイトルが ID そのまま（プレースホルダー）の場合は、ローカルファイルパネルに
  // セッション名を表示しないことを検証する。
  it.each([
    { title: 's1', named: false },
    { title: 'My task', named: true },
  ])(
    'suppresses the placeholder session title in the local files panel (title: $title)',
    async ({ title, named }) => {
      const previousStatus = localFilesBridge.status;
      localFilesBridge.status = {
        phase: 'connected',
        blocker: null,
        rootName: 'ai_coding',
        toolCount: 4,
      };
      try {
        provider = {
          ...provider,
          clientFiles: {
            transport: () => ({
              baseUrl: 'http://managed-test/api/agent/web-shell/v1',
              fetch: async () => new Response('{}', { status: 200 }),
            }),
          },
        };
        mocks.client.getSession.mockImplementation(async (id: string) =>
          summary(id, {
            title,
            capabilities: {
              canSend: false,
              canCancel: false,
              clientFiles: true,
            },
          }),
        );
        await render('s1');
        const trigger = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Local files"]',
        );
        expect(trigger).not.toBeNull();
        await act(async () => {
          trigger!.click();
          await flush();
        });
        const panel = document.querySelector(
          '[data-web-shell-local-files-panel]',
        );
        expect(panel).not.toBeNull();
        // Positive control: the connected panel really rendered, so the
        // absence below is the suppression, not a missing panel.
        //
        // 日本語
        // 陽性対照: 接続済みパネルが実際に描画されているので、下で文字列が無いのはパネルが無いからではなく
        // 意図的に表示を抑制した結果である。
        expect(panel!.textContent).toContain('ai_coding');
        expect(panel!.textContent!.includes('Session')).toBe(named);
        if (named) expect(panel!.textContent).toContain('My task');
      } finally {
        localFilesBridge.status = previousStatus;
      }
    },
  );

  // 【補足】hostSessionOnly では、一覧（catalog）・作成・キャンセル・デーモン（useWorkspace）を一切
  // 呼ばずに、指定セッションの取得・トランスクリプト・イベント購読・追加送信だけを行うことを検証する。
  it('opens only the host Session without catalog, creation, cancellation or daemon calls', async () => {
    provider = { ...provider, canCancel: false };
    mocks.client.listSessions.mockRejectedValue(new Error('catalog forbidden'));
    mocks.client.createSession.mockRejectedValue(
      new Error('creation forbidden'),
    );
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    expect(
      container.querySelector('[data-testid="messages"]')?.textContent,
    ).toContain('Persisted answer');
    expect(mocks.client.getSession).toHaveBeenCalledWith(
      's1',
      expect.any(Object),
    );
    expect(mocks.client.getTranscript).toHaveBeenCalledWith(
      's1',
      expect.any(Object),
    );
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's1',
      expect.any(Object),
    );
    expect(container.querySelector('nav')).toBeNull();
    expect(container.textContent).not.toContain('New session');
    expect(mocks.editorProps?.disabled).toBe(false);
    await act(async () => {
      mocks.editorProps!.onSubmit(
        'host follow-up',
        undefined,
        undefined,
        () => {},
      );
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ text: 'host follow-up' }),
      expect.any(Object),
    );
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    expect(mocks.useWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】ホストモードでセッション ID が未指定の間は待機表示のみで API を呼ばず、ID が外されたら
  // ストリームを abort して古い会話を画面から消すことを検証する。
  it('waits for an explicit host ID and clears the old conversation when it is removed', async () => {
    const host = { hostSessionOnly: true };
    await render(undefined, 'en', provider, undefined, true, host);
    expect(
      container.querySelector('[data-managed-host-waiting]'),
    ).not.toBeNull();
    expect(container.querySelector('form')).toBeNull();
    expect(mocks.client.getSession).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    await render('s1', 'en', provider, undefined, true, host);
    const streamSignal = mocks.client.subscribeEvents.mock.calls[0][1]
      .signal as AbortSignal;
    expect(container.textContent).toContain('Persisted answer');
    await render(undefined, 'en', provider, undefined, true, host);
    expect(streamSignal.aborted).toBe(true);
    expect(container.textContent).not.toContain('Persisted answer');
    expect(container.querySelector('form')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
  });

  // 【補足】待機中はペインのサイズ計測（ResizeObserver.observe）をせず、ID が与えられて初めて
  // 1 回だけ計測を開始することを検証する。
  it('measures the pane once the host supplies a session ID', async () => {
    const observed = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class MockResizeObserver {
        observe = observed;
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    try {
      const host = { hostSessionOnly: true };
      await render(undefined, 'en', provider, undefined, true, host);
      expect(
        container.querySelector('[data-managed-host-waiting]'),
      ).not.toBeNull();
      expect(observed).not.toHaveBeenCalled();
      await render('s1', 'en', provider, undefined, true, host);
      expect(observed).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】provider（テナント/アクターのスコープ）だけが変わったとき、旧スコープの要求を abort し、
  // 遅れて届いた旧トランスクリプトを表示しないこと、入力欄のスコープキーが新しくなることを検証する。
  it('tears down the old host scope and ignores its late transcript', async () => {
    let resolveOld!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getTranscript.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionTranscript>((resolve) => {
          resolveOld = resolve;
        }),
    );
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    const oldSignal = mocks.client.getSession.mock.calls[0][1]
      .signal as AbortSignal;
    // Only the provider changes: a session switch alone would abort the old
    // signal and filter the late transcript by id, so it could not pin the
    // provider teardown a short-lived token refresh depends on.
    //
    // 日本語
    // provider だけを変える: セッション切替だけだと旧シグナルの abort と ID によるフィルタで遅延
    // トランスクリプトが弾かれてしまい、短命トークンの更新が依存する provider の破棄処理を
    // 固定（pin）するテストにならないため。
    const next = { ...provider, storageKey: 'tenant-b:actor-b' };
    await render('s1', 'en', next, undefined, true, { hostSessionOnly: true });
    expect(oldSignal.aborted).toBe(true);
    await act(async () => {
      resolveOld({ events: [event(1, 'Private old scope')], lastEventId: 1 });
      await flush();
    });
    expect(container.textContent).not.toContain('Private old scope');
    expect(mocks.editorProps?.composerScopeKey).toBe(
      'managed:tenant-b:actor-b:s1',
    );
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
  });

  // 【補足】送信中にホストがセッションを切り替えると送信の AbortController が中断され、その送信は
  // 自分で busy を解除できない。切替後の復元処理が送信ロック（latch）を解除し、入力欄が再び
  // 有効になることを検証する。
  it('clears the send latch when a host session switch aborts an in-flight submit', async () => {
    // R7-7: the pending key embeds the session id in host mode, so switching
    // re-runs the restore effect and aborts the controller the in-flight send
    // captured; that send never reaches its own `setBusy(false)`.
    //
    // 日本語
    // R7-7: ホストモードでは保留キーにセッション ID が埋め込まれるため、切り替えると復元 effect が
    // 再実行され、送信中の処理が保持していたコントローラーが abort される。その送信は自身の
    // `setBusy(false)` に到達しない。
    mocks.client.submitPrompt.mockReturnValue(new Promise(() => {}));
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    await act(async () => {
      mocks.editorProps!.onSubmit('in flight', undefined, undefined, () => {});
      await flush();
    });
    expect(mocks.editorProps?.disabled).toBe(true);

    // A host switch hands the page a new session id (and so a new pending key).
    // ホストの切替でページに新しいセッション ID（したがって新しい保留キー）が渡される。
    await render('s2', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    await act(async () => {
      await flush();
    });
    // The aborted send can no longer clear its own latch, so the restore must.
    // 中断された送信は自分のロックを解除できないので、復元処理が解除しなければならない。
    expect(mocks.editorProps?.disabled).toBe(false);
  });

  // 【補足】実ページのラッパー要素に data-web-shell-focus-region と tabindex=-1 が付いていること
  // （どこでもタイプすると入力欄へフォーカスが移る機能の前提）を検証する。
  it('marks the real page wrapper as the composer keydown focus region', async () => {
    await render('s1');
    // useComposerCore keys "type anywhere" off this attribute plus a
    // non-interactive tabIndex; the dOM tests build their own region, so only a
    // render of the real page pins the pair.
    //
    // 日本語
    // useComposerCore は「どこでもタイプ」をこの属性と非インタラクティブな tabIndex の組で判定する。
    // DOM テストは自前で領域を作るため、実ページを描画するこのテストだけがこの組を固定（pin）できる。
    const region = container.querySelector('[data-web-shell-focus-region]');
    expect(region).not.toBeNull();
    expect(region?.getAttribute('tabindex')).toBe('-1');
  });

  // 【補足】待機状態の後に ID が渡されたら幅を再計測し、広い画面ではタスクパネルがモーダルではなく
  // サイドパネル（data-managed-task-panel="side"）として開くことを検証する。
  it('measures the host page after waiting for an explicit Session ID', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const host = { hostSessionOnly: true };
    try {
      await render(undefined, 'en', provider, undefined, true, host);
      expect(
        container.querySelector('[data-managed-host-waiting]'),
      ).not.toBeNull();
      width.mockReturnValue({ width: 1400 } as DOMRect);
      await render('s1', 'en', provider, undefined, true, host);
      // The waiting state renders no page wrapper, so the measurement must run
      // again once the host supplies an ID; otherwise wideTasks stays false and
      // the task panel opens as a blocking dialog on a wide host.
      //
      // 日本語
      // 待機状態ではページのラッパーを描画しないため、ホストが ID を渡したら計測を再実行しなければならない。
      // さもないと wideTasks が false のままになり、広いホスト画面でもタスクパネルが操作を塞ぐダイアログとして開く。
      expect(width).toHaveBeenCalled();
      provider = {
        ...provider,
        tasks: {
          ...provider.tasks!,
          list: vi.fn().mockResolvedValue({ data: [task], hasMore: false }),
        },
      };
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: true, canCancel: false, tasks: true },
        }),
      );
      await render('s1', 'en', provider, undefined, true, host);
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-environment-toggle]',
          )!
          .click();
        await flush();
      });
      expect(
        container.querySelector('[data-managed-task-panel="side"]'),
      ).not.toBeNull();
    } finally {
      width.mockRestore();
    }
  });

  // 【補足】provider.canCancel=false かつ canSend=false のホストセッションは読み取り専用となり、
  // 入力無効・キャンセル不可・モデル選択非表示で、Escape や送信をしても API を呼ばないことを検証する。
  // sessionStorage に古いキャンセル記録があっても cancel 照会をしないことも確認する。
  it('uses the host capability to keep a single-turn session read-only', async () => {
    sessionStorage.setItem(
      `qwen-managed-turn-cancel:${JSON.stringify([provider.storageKey, 's1'])}`,
      JSON.stringify({
        sessionId: 's1',
        turnId: 'p1',
        idempotencyKey: 'old-cancel',
      }),
    );
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        agentId: 'qwen-code',
        phase: 'runtime_starting',
        capabilities: { canSend: false, canCancel: true },
        workspace: { workspaceId: 'host-workspace', cwdRelative: '.' },
        runtimeReady: false,
        runtimeState: 'unknown',
      }),
    );
    await render(
      's1',
      'en',
      { ...provider, canCancel: false },
      undefined,
      true,
      { hostSessionOnly: true },
    );
    expect(container.textContent).toContain('Persisted answer');
    expect(mocks.editorProps?.disabled).toBe(true);
    expect(mocks.editorProps?.isRunning).toBe(false);
    expect(mocks.editorProps?.onCancel).toBeUndefined();
    expect(mocks.editorProps?.currentModel).toBe('');
    expect(mocks.editorProps?.visibleToolbarActions).not.toContain('model');
    expect(container.textContent).not.toContain('The model is fixed');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      mocks.editorProps!.onSubmit('blocked', undefined, undefined, () => {});
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    expect(mocks.client.queryCancelOperation).not.toHaveBeenCalled();
  });

  // 【補足】ワークツリー（git worktree）準備中の空セッションは定期的（約 3 秒）にサマリーを再取得して
  // ready を待つこと、準備中は添付やファイル参照が使えないこと、ホーム配置ではブランチ詳細を
  // 出さないことを検証する。トランスクリプトは 1 回しか取得しない。
  it.each([false, true])(
    'refreshes a preparing empty worktree session until ready (home: %s) and keeps attachments unavailable during preparation',
    async (home) => {
      vi.useFakeTimers();
      const worktree = {
        id: 'worktree-a',
        sessionId: 's1',
        workspaceId: 'ws-a',
        state: 'preparing' as const,
        branch: 'worktree-managed-a',
        baseCommit: 'a'.repeat(40),
        cwdRelative: '.qwen-managed-session-worktrees/a',
        operationId: 'op-a',
        revision: 1,
      };
      let current = summary('s1', {
        phase: 'created',
        activeTurnId: undefined,
        worktree,
        workspace: {
          workspaceId: 'ws-a',
          cwdRelative: worktree.cwdRelative,
          state: 'changing',
        },
        capabilities: {
          canSend: false,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
      });
      mocks.client.getSession.mockImplementation(async () => current);
      mocks.client.getTranscript.mockResolvedValue({
        events: [],
        lastEventId: 0,
      });
      await render('s1', 'en', provider, home ? null : undefined);
      expect(container.textContent).toContain('Preparing worktree');
      if (home) {
        expect(container.textContent).not.toContain(worktree.branch);
        expect(container.textContent).not.toContain('Base commit');
      }
      expect(mocks.editorProps!.attachmentsEnabled).toBe(false);
      expect(mocks.editorProps!.fileReferenceActions).toBeUndefined();
      current = {
        ...current,
        worktree: { ...worktree, state: 'ready', revision: 2 },
        workspace: { ...current.workspace!, state: 'ready' },
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
        await flush();
      });
      if (home) {
        expect(container.querySelector('[data-managed-worktree]')).toBeNull();
        expect(container.textContent).not.toContain(worktree.branch);
      } else {
        expect(container.textContent).toContain('Worktree ready');
        expect(container.textContent).toContain(worktree.branch);
      }
      expect(mocks.editorProps!.attachmentsEnabled).toBe(true);
      expect(mocks.client.getTranscript).toHaveBeenCalledOnce();
    },
  );

  // 【補足】ワークツリーが blocked/failed のときはホーム配置でも注意表示とエラーコードを出し、
  // ブランチ名やベースコミットは出さず、入力欄を無効にすることを検証する。
  it.each(['blocked', 'failed'] as const)(
    'keeps %s worktree attention visible in Home without branch details',
    async (state) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: false, canCancel: false },
          worktree: {
            id: 'worktree-a',
            sessionId: 's1',
            workspaceId: 'ws-a',
            state,
            branch: 'worktree-managed-a',
            baseCommit: 'a'.repeat(40),
            cwdRelative: '.qwen-managed-worktrees/a',
            operationId: 'operation-a',
            revision: 1,
            errorCode: 'worktree_identity_conflict',
          },
        }),
      );
      await render('s1', 'en', provider, null);
      const status = container.querySelector(
        `[data-managed-worktree="${state}"]`,
      )!;
      expect(status.textContent).toContain(
        state === 'blocked'
          ? 'Worktree needs attention'
          : 'Worktree preparation failed',
      );
      expect(status.textContent).toContain('worktree_identity_conflict');
      expect(status.textContent).not.toContain('worktree-managed-a');
      expect(status.textContent).not.toContain('Base commit');
      expect(mocks.editorProps!.disabled).toBe(true);
    },
  );

  // 【補足】MCP 管理はセッションメニューに出さない（Plugins 画面の担当）こと、セッションが非対話に
  // なると旧スコープの loadMcpStatus が 'MCP Session changed' で失敗し、戻ると新しいスコープで
  // MCP カタログを再取得すること、その間入力欄の下書きが保たれることを検証する。
  it('leaves MCP management to Plugins and refreshes the selected composer catalog on return', async () => {
    const query = vi.fn();
    const list = vi.fn(async (id: string) => ({
      object: 'agent.mcp_catalog' as const,
      session_id: id,
      servers: [],
    }));
    provider = {
      ...provider,
      renameSession: vi.fn(),
      mcpManagement: { query, submit: vi.fn(), operation: vi.fn() },
      mcp: { list },
    };
    const current = summary('s1', {
      workspace: { workspaceId: 'project', cwdRelative: '.' },
      capabilities: {
        canSend: true,
        canCancel: false,
        canRename: true,
        workspaceTurns: true,
      },
    });
    mocks.client.getSession.mockResolvedValue(current);
    mocks.client.listSessions.mockResolvedValue({ sessions: [current] });
    mocks.restoreEditorDraft.mockReturnValue('Keep this MCP draft');
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    const hasManageMcp = () =>
      [...document.querySelectorAll('button, [role="menuitem"]')].some(
        (item) => item.textContent === 'Manage MCP',
      );
    try {
      await render('s1', 'en', provider, slot);
      expect(hasManageMcp()).toBe(false);
      await act(async () => {
        slot
          .querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
          );
      });
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      expect(hasManageMcp()).toBe(false);
      expect(
        [...document.querySelectorAll('[role="menuitem"]')].some(
          (item) => item.textContent === 'Rename',
        ),
      ).toBe(true);
      const before = mocks.editorProps!.fileReferenceActions!;
      await before.loadMcpStatus!();
      await render('s1', 'en', provider, slot, false);
      await expect(before.loadMcpStatus!()).rejects.toThrow(
        'MCP Session changed',
      );
      await render('s1', 'en', provider, slot);
      const after = mocks.editorProps!.fileReferenceActions!;
      expect(after.scopeKey).not.toBe(before.scopeKey);
      await after.loadMcpStatus!();
      expect(list.mock.calls.map(([id]) => id)).toEqual(['s1', 's1']);
      expect(container.querySelector('textarea')?.value).toBe(
        'Keep this MCP draft',
      );
      await render('s1');
      expect(hasManageMcp()).toBe(false);
      expect(query).not.toHaveBeenCalled();
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    } finally {
      slot.remove();
    }
  });

  // 【補足】選択中のアーカイブ解除済みセッションがアーカイブ一覧に混ざらないこと、listSessions が
  // archiveState='unarchived' → 'archived' の順で呼ばれることを、ワークスペースバインディングの
  // 有無（別スロットへのアーカイブ一覧表示/同一ナビ内の切替）で検証する。
  it.each([false, true])(
    'keeps the selected unarchived session out of archived navigation (workspaceBinding=%s)',
    async (withWorkspaceBinding) => {
      const active = summary('s1', {
        lifecycleStatus: 'active',
        title: 'Unarchived selected session',
      });
      const archived = summary('s2', {
        lifecycleStatus: 'archived',
        title: 'Archived session',
      });
      provider = {
        ...provider,
        lifecycle: {
          submit: vi.fn(),
          unarchive: vi.fn(),
          query: vi.fn(),
        },
      };
      mocks.client.getSession.mockResolvedValue(active);
      mocks.client.listSessions.mockImplementation(
        async (options: { archiveState?: string }) => ({
          sessions: options.archiveState === 'archived' ? [archived] : [active],
        }),
      );
      if (withWorkspaceBinding) {
        provider.workspaceBinding = {
          agentId: 'agent',
          list: vi.fn().mockResolvedValue({ data: [], supported: true }),
          get: vi.fn(),
          createEmpty: vi.fn(),
        };
      }
      const slot = document.createElement('aside');
      container.appendChild(slot);
      await render(
        's1',
        'en',
        provider,
        withWorkspaceBinding ? slot : undefined,
      );
      const nav = (withWorkspaceBinding ? slot : container).querySelector(
        'nav[aria-label="Managed sessions"]',
      )!;
      expect(nav.textContent).toContain(active.title);
      expect(nav.textContent).not.toContain(archived.title);
      const archiveSlot = document.createElement('aside');
      container.appendChild(archiveSlot);
      if (withWorkspaceBinding) {
        expect(nav.querySelector('[aria-pressed]')).toBeNull();
        expect(mocks.client.listSessions).toHaveBeenCalledOnce();
        await render('s1', 'en', provider, slot, true, {
          archivedNavigationTarget: archiveSlot,
        });
      } else {
        await act(async () => {
          [...nav.querySelectorAll('button')]
            .find((button) => button.textContent === 'Archived')!
            .click();
          await flush();
        });
      }
      expect(
        mocks.client.listSessions.mock.calls.map(
          ([options]) => options.archiveState,
        ),
      ).toEqual(['unarchived', 'archived']);
      if (withWorkspaceBinding) {
        expect(archiveSlot.textContent).toContain(archived.title);
        expect(archiveSlot.textContent).not.toContain(active.title);
        expect(nav.textContent).toContain(active.title);
        expect(nav.textContent).not.toContain(archived.title);
      } else {
        expect(nav.textContent).toContain(archived.title);
        expect(nav.textContent).not.toContain(active.title);
      }
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  // 【補足】単独表示でアーカイブ一覧を見た後、ホーム（ナビゲーション別スロット）に戻ると
  // アクティブなセッション一覧に戻ることを検証する。
  it('restores the active list when returning home from standalone archived history', async () => {
    provider = {
      ...provider,
      lifecycle: { submit: vi.fn(), unarchive: vi.fn(), query: vi.fn() },
    };
    mocks.client.listSessions.mockImplementation(
      async ({ archiveState }: { archiveState?: string }) => ({
        sessions: [
          summary(archiveState === 'archived' ? 'archived' : 'active', {
            lifecycleStatus:
              archiveState === 'archived' ? 'archived' : 'active',
          }),
        ],
      }),
    );
    await render();
    await click('Archived');
    expect(container.querySelector('nav')?.textContent).toContain(
      'Task archived',
    );
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render(undefined, 'en', provider, slot);
      expect(slot.textContent).toContain('Task active');
      expect(slot.textContent).not.toContain('Task archived');
    } finally {
      slot.remove();
    }
  });

  // 【補足】closed/archived のセッションは、ネイティブ復旧（recovery）が ready でも読み取り専用のままで、
  // 送信もセッション作成もしないことを検証する。
  it.each(['closed', 'archived'])(
    'keeps %s history read only when native recovery is ready',
    async (lifecycleStatus) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          lifecycleStatus,
          capabilities: { canSend: false, canCancel: false },
          recovery: {
            state: 'ready',
            reasonCode: 'native_settled',
            nextTurnAllowed: true,
            actions: {
              recheck: false,
              cancel: false,
              continueInNewSession: false,
            },
          },
        }),
      );

      await render('s1');
      expect(container.textContent).toContain('Persisted answer');
      expect(container.querySelector('textarea')?.disabled).toBe(true);
      await act(async () => {
        await mocks.editorProps!.onSubmit('Another turn');
        await flush();
      });
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(mocks.client.createSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】レプリカで復旧証跡が 1 回だけ見つからない（未確認の miss）場合は、オペレーター対応パネルを
  // 出さず、直前の ready 判定に従って入力欄を使える状態に保つことを検証する。
  it('keeps the composer usable while one replica miss is unconfirmed', async () => {
    const ready = {
      state: 'ready' as const,
      reasonCode: 'native_settled',
      turnId: 'p1',
      nextTurnAllowed: true,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
      },
    };
    const miss = {
      state: 'operator_required' as const,
      reasonCode: 'recovery_evidence_unavailable',
      turnId: 'p1',
      nextTurnAllowed: false,
      actions: { recheck: true, cancel: false, continueInNewSession: true },
    };
    let report!: () => void;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield { ...event(2, ''), type: 'completed' };
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { recovery: ready }),
    );
    const query = vi.fn().mockResolvedValue({ ...ready });
    provider = {
      ...provider,
      recovery: { query, recheck: vi.fn() },
    };
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    const reads = mocks.client.getSession.mock.calls.length;
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: miss,
      }),
    );
    await act(async () => {
      report();
      await flush();
    });
    await vi.waitFor(() =>
      expect(mocks.client.getSession.mock.calls.length).toBeGreaterThan(reads),
    );
    // The single miss is not confirmed, so the panel stays hidden and the
    // composer follows the held ready verdict instead of the raw summary.
    //
    // 日本語
    // 1 回きりの miss は確定していないので、パネルは隠したまま、入力欄は生のサマリーではなく
    // 保持している ready 判定に従う。
    expect(container.textContent).not.toContain('needs operator attention');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(container.textContent).not.toContain('Start a new task');
  });

  // 【補足】終了済み（session_not_active）セッションは、キュー送信（userMessages）に対応していても
  // 読み取り専用で、submitPrompt もキューコマンドも呼ばないことを検証する。
  it('keeps a terminated Session read-only even when queued messages are supported', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'operator_required',
          reasonCode: 'session_not_active',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: false,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    const command = vi.fn();
    provider = {
      ...provider,
      userMessages: {
        query: vi.fn().mockResolvedValue({ paused: false, messages: [] }),
        command,
      },
    };
    await render('s1');
    expect(messageErrorTexts()).toEqual([
      'The original Session is closed. Review the retained records, or continue in a new Session.',
    ]);
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    await act(async () => {
      await mocks.editorProps!.onSubmit('Another turn');
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  // 【補足】初回の未確認 miss では、入力欄を開かずに状況説明を表示することを検証する。
  it('explains a first unconfirmed replica miss without opening the composer', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'operator_required',
          reasonCode: 'recovery_evidence_unavailable',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: true,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    provider = {
      ...provider,
      recovery: {
        query: vi.fn().mockReturnValue(new Promise<never>(() => undefined)),
        recheck: vi.fn(),
      },
    };
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    // No verdict was ever published, so the disabled composer would otherwise
    // have nothing on the page explaining it.
    //
    // 日本語
    // 判定（verdict）が一度も公開されていないため、これが無いと無効化された入力欄の理由を
    // 説明するものがページ上に何もなくなる。
    expect(messageErrorTexts()).toContain(
      'The original Turn is being reconciled. New input will be available after its outcome is confirmed.',
    );
    await act(async () => {
      await mocks.editorProps!.onSubmit('Another turn');
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】復旧状態が awaiting_evidence（証跡待ち）のターンでは、「元のコマンドが実行された可能性が
  // あり、確認しても再実行はしない」旨を表示し、入力欄を無効にすることを検証する。
  it('explains a blocked Turn that is still awaiting evidence', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'awaiting_evidence',
          reasonCode: 'input_unsettled',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: true,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    await render('s1');
    expect(messageErrorTexts()).toEqual([
      'The original command may have run. Checking its outcome will not run it again.',
    ]);
    expect(container.querySelector('textarea')?.disabled).toBe(true);
  });

  // 【補足】モデル API 由来の失敗コード（402/401/403/429/タイムアウト等）ごとに、各言語で HTTP ステータスと
  // 対処ガイダンスを表示し、自動で再送信しないことを検証する。
  it.each([
    ['en', 'model_payment_required', 'HTTP 402', 'billing'],
    ['zh-CN', 'model_payment_required', 'HTTP 402', '余额'],
    ['zh-TW', 'model_payment_required', 'HTTP 402', '餘額'],
    ['ru', 'model_payment_required', 'HTTP 402', 'баланс'],
    ['zh-CN', 'model_authentication_failed', 'HTTP 401', '鉴权'],
    ['zh-TW', 'model_authentication_failed', 'HTTP 401', '鑑權'],
    ['zh-TW', 'model_access_denied', 'HTTP 403', '拒絕訪問'],
    ['zh-TW', 'model_request_timeout', '模型介面', '請求超時'],
    ['zh-TW', 'model_rate_limited', 'HTTP 429', '觸發限流'],
    ['zh-TW', 'model_request_rejected', '模型介面', '拒絕了請求'],
    ['zh-TW', 'model_service_unavailable', '模型介面', '服務暫不可用'],
    ['zh-TW', 'model_request_failed', '模型介面', '檢查服務日誌'],
    ['zh-TW', 'hosted_turn_failed', '本輪執行失敗', '定位具體原因'],
  ] as const)(
    '%s: explains a %s failure without submitting another prompt',
    async (language, code, status, guidance) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          phase: 'failed',
          failure: { code, message: code },
        }),
      );
      await render('s1', language);
      expect(container.textContent).toContain(status);
      expect(container.textContent).toContain(guidance);
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】未知の失敗コードでは翻訳キー（managed.failure.xxx）ではなくサーバーのメッセージを
  // そのまま表示することを検証する。
  it('preserves an unknown failure message rather than showing a translation key', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'failed',
        failure: {
          code: 'custom_failure',
          message: 'A product-specific failure',
        },
      }),
    );
    await render('s1');
    expect(container.textContent).toContain('A product-specific failure');
    expect(container.textContent).not.toContain(
      'managed.failure.custom_failure',
    );
  });

  // 【補足】共有の名前変更ダイアログで、前後の空白を除いた名前を冪等キー付きで送ること、確定前は
  // 旧タイトルのまま、確定後はサーバーが確定した名前で一覧・ヘッダーを更新すること、遅れて届いた
  // 古い一覧応答で上書きされないこと、入力欄から送信しないことを検証する。
  // 【補足】React 管理下の input の値は、プロトタイプの value セッターを直接呼んでから input イベントを
  // 発火させないと onChange に反映されないため、getOwnPropertyDescriptor を使っている。
  it('uses the shared rename dialog and synchronizes the confirmed title without submitting the composer', async () => {
    let resolve!: (value: { displayName: string }) => void;
    const renameSession = vi.fn().mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    provider = { ...provider, renameSession };
    const canRename = (title: string) =>
      summary('s1', {
        title,
        capabilities: { canSend: true, canCancel: false, canRename: true },
      });
    mocks.client.getSession.mockResolvedValue(canRename('Original'));
    let oldList!: (value: { sessions: ManagedAgentSessionSummary[] }) => void;
    mocks.client.listSessions
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            oldList = done;
          }),
      )
      .mockResolvedValue({ sessions: [canRename('Stored name')] });
    await render('s1');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Rename')!
        .click();
    });
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Rename"]',
    )!;
    expect(input.value).toBe('Original');
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '  Requested name  ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await flush();
    });
    expect(renameSession).toHaveBeenCalledWith(
      's1',
      'Requested name',
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(container.textContent).toContain('Original');
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    mocks.client.getSession.mockResolvedValue(canRename('Stored name'));
    await act(async () => {
      resolve({ displayName: 'Stored name' });
      await flush();
    });
    await act(async () => {
      oldList({ sessions: [canRename('Original')] });
      await flush();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('nav')?.textContent).toContain(
      'Stored name',
    );
    expect(container.textContent).not.toContain('Original');
    expect(mocks.client.getTranscript).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】サイドバーのメニューから非選択（バックグラウンド）セッションの名前を変更しても、選択を
  // 切り替えず、入力欄の下書きを保ち、名前変更前に開始していた古いポーリング（getSession）を
  // abort してその結果で上書きしないことを検証する。
  it('renames a background Session from its sidebar menu without selecting it or accepting an old poll', async () => {
    vi.useFakeTimers();
    const selected = summary('s1', {
      capabilities: { canSend: true, canCancel: false, canRename: true },
    });
    const other = summary('s2', {
      title: 'Background session',
      phase: 'agent_running',
      capabilities: { canSend: false, canCancel: true, canRename: true },
    });
    const renamed = { ...other, title: 'Renamed background session' };
    const renameSession = vi
      .fn()
      .mockResolvedValue({ displayName: renamed.title });
    provider = { ...provider, renameSession };
    mocks.restoreEditorDraft.mockReturnValue('Keep this draft');
    mocks.client.listSessions.mockResolvedValue({
      sessions: [selected, other],
    });
    let oldPoll!: (value: ManagedAgentSessionSummary) => void;
    let oldSignal: AbortSignal | undefined;
    mocks.client.getSession.mockImplementation(
      (id: string, options: { signal: AbortSignal }) => {
        if (id === other.sessionId) {
          oldSignal = options.signal;
          return new Promise((resolve) => {
            oldPoll = resolve;
          });
        }
        return Promise.resolve(selected);
      },
    );
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render('s1', 'en', provider, slot);
      expect(
        [...container.querySelectorAll('button')].some(
          (button) => button.textContent === 'Rename',
        ),
      ).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
        await flush();
      });
      expect(oldSignal?.aborted).toBe(false);
      await act(async () => {
        slot
          .querySelector<HTMLButtonElement>(
            '[data-managed-session-id="s2"] button[aria-haspopup="menu"]',
          )!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
          );
      });
      const rename = [
        ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ].find((item) => item.textContent === 'Rename');
      expect(rename).toBeDefined();
      await act(async () => rename!.click());
      const input = document.querySelector<HTMLInputElement>(
        'input[aria-label="Rename"]',
      )!;
      expect(input.value).toBe(other.title);
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, renamed.title);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      mocks.client.listSessions.mockResolvedValue({
        sessions: [selected, renamed],
      });
      await act(async () => {
        input.form!.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
        await flush();
      });
      expect(renameSession).toHaveBeenCalledWith(
        's2',
        renamed.title,
        expect.anything(),
      );
      expect(oldSignal?.aborted).toBe(true);
      await act(async () => {
        oldPoll({ ...other, updatedAt: 100 });
        await flush();
      });
      expect(
        slot.querySelector('[data-managed-session-id="s2"]')?.textContent,
      ).toContain(renamed.title);
      expect(container.textContent).toContain(selected.title);
      expect(container.textContent).not.toContain(renamed.title);
      expect(container.querySelector('textarea')?.value).toBe(
        'Keep this draft',
      );
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(onSelect).not.toHaveBeenCalled();
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    } finally {
      slot.remove();
    }
  });

  // 【補足】名前変更には「canRename 権限」「provider.renameSession」「interactive」の 3 つが全て必要で、
  // どれか欠けるとサイドバーメニューに Rename が出ないことを検証する。
  it.each(['permission', 'provider', 'interactivity'] as const)(
    'hides sidebar Rename without %s',
    async (missing) => {
      const session = summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          canRename: missing !== 'permission',
        },
      });
      provider = {
        ...provider,
        ...(missing === 'provider' ? {} : { renameSession: vi.fn() }),
        exportSnapshot: vi.fn(),
      };
      mocks.client.getSession.mockResolvedValue(session);
      mocks.client.listSessions.mockResolvedValue({ sessions: [session] });
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      try {
        await render('s1', 'en', provider, slot, missing !== 'interactivity');
        const trigger = slot.querySelector<HTMLButtonElement>(
          'button[aria-haspopup="menu"]',
        );
        expect(trigger).not.toBeNull();
        await act(async () => {
          trigger!.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
          );
        });
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        expect(
          [...document.querySelectorAll('[role="menuitem"]')].some(
            (item) => item.textContent === 'Rename',
          ),
        ).toBe(false);
      } finally {
        slot.remove();
      }
    },
  );

  // 【補足】一覧（catalog）がまだ旧タイトルでも、詳細取得で確定したタイトルで検索がヒットすることを
  // 検証する。
  it('searches the confirmed session title while the catalog still has its previous title', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { title: 'Confirmed name' }),
    );
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1', { title: 'Previous name' })],
    });
    await render('s1', 'en', provider, undefined, true, {
      navigationSearch: 'Confirmed name',
    });
    expect(container.querySelector('nav')?.textContent).toContain(
      'Confirmed name',
    );
  });

  // 【補足】provider.titleSearch が有効なら、共有サイドバーの検索語を titleQuery としてサーバーに
  // 問い合わせて全履歴から検索し、ページ側では検索入力や見出し・更新ボタンを重複表示しないこと、
  // 検索語を空にすると通常一覧に戻ることを検証する。
  it('queries complete history from the shared sidebar search without duplicate controls', async () => {
    provider = { ...provider, titleSearch: true };
    mocks.client.listSessions.mockImplementation(
      async ({ titleQuery }: { titleQuery?: string }) => ({
        sessions: [
          titleQuery
            ? summary('remote', { title: 'Remote history' })
            : summary('recent', { title: 'Recent task' }),
        ],
      }),
    );
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render(undefined, 'en', provider, slot, true, {
        navigationSearch: 'Remote history',
      });
      expect(mocks.client.listSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ titleQuery: 'Remote history' }),
      );
      expect(slot.querySelector('nav')).not.toBeNull();
      expect(slot.textContent).toContain('Remote history');
      expect(slot.textContent).not.toContain('Recent task');
      expect(slot.querySelector('input')).toBeNull();
      expect(slot.textContent).not.toContain('Managed sessions');
      expect(slot.textContent).not.toContain('Refresh');

      await render(undefined, 'en', provider, slot, true, {
        navigationSearch: '',
      });
      expect(
        mocks.client.listSessions.mock.calls.at(-1)?.[0],
      ).not.toHaveProperty('titleQuery');
      expect(slot.textContent).toContain('Recent task');
    } finally {
      slot.remove();
    }
  });

  // 【補足】ヘッダーの Rename ボタンも、権限なし・非対話のどちらでも表示されないことを検証する。
  it('does not expose rename when permission or interactivity is missing', async () => {
    provider = { ...provider, renameSession: vi.fn() };
    await render('s1');
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Rename',
      ),
    ).toBe(false);
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, canRename: true },
      }),
    );
    await render('s1', 'en', provider, null, false);
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Rename',
      ),
    ).toBe(false);
  });

  // 【補足】既存の会話の上にワークスペース作成ダイアログを開き、閉じても会話・セッション選択が
  // 維持され、ワークスペース作成 API が呼ばれないことを検証する。
  it('opens shared workspace creation above an existing conversation and keeps its session when canceled', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      list: vi.fn().mockResolvedValue({
        data: [],
        supported: true,
        canCreateWorkspace: true,
      }),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createWorkspace: vi.fn(),
    };
    const onWorkspaceCreationOpenChange = vi.fn();
    const extra = {
      workspaceCreationOpen: true,
      onWorkspaceCreationOpenChange,
      onOpenLocalWorkspace: vi.fn(),
    };
    await render('s1', 'en', provider, undefined, false, extra);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.textContent).toContain('Persisted answer');
    const close = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((item) => item.textContent === 'Close');
    expect(close).toBeDefined();
    await act(async () => close!.click());
    expect(onWorkspaceCreationOpenChange).toHaveBeenCalledWith(false);
    await render('s1', 'en', provider, undefined, false, {
      ...extra,
      workspaceCreationOpen: false,
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain('Persisted answer');
    expect(onSelect).not.toHaveBeenCalled();
    expect(provider.workspaceBinding.createWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース情報を持たない旧来（legacy）セッションを解決したら null（未バインド）を報告し、
  // 取得失敗時や未選択時は報告しない（ワークスペース下書きを消さない）ことを検証する。
  it('reports a resolved legacy session as unbound without clearing a workspace draft', async () => {
    const reportWorkspace = vi.fn();
    await render(undefined, 'en', provider, undefined, true, {
      onSessionWorkspaceChange: reportWorkspace,
      workspaceId: 'draft-workspace',
    });
    expect(reportWorkspace).not.toHaveBeenCalled();
    await render('legacy', 'en', provider, undefined, true, {
      onSessionWorkspaceChange: reportWorkspace,
    });
    expect(reportWorkspace).toHaveBeenLastCalledWith(null);
    reportWorkspace.mockClear();
    mocks.client.getSession.mockRejectedValue(new Error('unavailable'));
    await render('different', 'en', provider, undefined, true, {
      onSessionWorkspaceChange: reportWorkspace,
    });
    expect(reportWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】ToolDetailsContext のローダーが選択セッションに束縛され（セッションが変わると別関数になる）、
  // 'p1:item-1' 形式の ID から item ID を取り出して toolDetails.get を呼ぶこと、記録済みの空出力（''）と
  // 出力なし（null → undefined）を区別することを検証する。
  it('binds tool detail reads to the selected Session and distinguishes recorded empty output from missing output', async () => {
    const get = vi.fn().mockResolvedValue({
      input: { command: 'true' },
      output: '',
      truncated: false,
    });
    provider = { ...provider, toolDetails: { get } };
    await render('s1');
    expect(get).not.toHaveBeenCalled();
    const first = mocks.loadToolDetails;
    expect(first).toBeDefined();
    const abort = new AbortController();
    expect(await first!('p1:item-1', abort.signal)).toEqual({
      args: { command: 'true' },
      rawOutput: '',
    });
    expect(get).toHaveBeenLastCalledWith('s1', 'item-1', {
      clientId: getManagedClientId(provider.storageKey),
      signal: abort.signal,
    });
    get.mockResolvedValue({ input: null, output: null, truncated: false });
    await render('s2');
    const second = mocks.loadToolDetails;
    expect(second).not.toBe(first);
    expect(await second!('p2:item-2', abort.signal)).toEqual({
      args: undefined,
      rawOutput: undefined,
    });
    expect(get).toHaveBeenLastCalledWith('s2', 'item-2', {
      clientId: getManagedClientId(provider.storageKey),
      signal: abort.signal,
    });
  });

  // 【補足】保存済みの構造化シェル結果（shellResult）があれば、旧形式のテキスト出力ではなくそれを
  // rawOutput として共有デーモンレンダラーへ渡すことを検証する。
  it('passes saved structured Shell results to the shared daemon renderer', async () => {
    const shellResult = {
      type: 'shell_result',
      version: 1,
      text: 'saved display text',
      output: 'saved stdout',
      directory: '/workspace/project',
      exitCode: 7,
      signal: null,
      pid: 123,
      error: 'saved failure',
      outcome: 'failed',
      notices: ['saved notice'],
      truncated: true,
      outputFiles: ['/tmp/saved.log'],
    };
    const get = vi.fn().mockResolvedValue({
      input: { command: 'exit 7' },
      output: 'legacy text',
      truncated: true,
      shellResult,
    });
    provider = { ...provider, toolDetails: { get } };
    await render('s1');
    expect(get).not.toHaveBeenCalled();
    const detail = await mocks.loadToolDetails!(
      'p1:item-1',
      new AbortController().signal,
    );
    expect(detail.args).toEqual({ command: 'exit 7' });
    expect(detail.rawOutput).toBe(shellResult);
    expect(isShellResultDisplay(detail.rawOutput)).toBe(true);
  });

  // 【補足】スキル一覧はメニューを開いたときに初めて取得（遅延ロード）され、スラッシュコマンド補完に
  // /review として現れること（自動送信はしない）、他のワークスペース機能は有効化しないことを検証する。
  it('connects the Session Skill catalog to the composer without enabling other Workspace features', async () => {
    const skills = [{ name: 'review', description: 'Pinned review.' }];
    const list = vi.fn().mockResolvedValue({ skills });
    provider = { ...provider, skills: { list } };
    await render('s1');
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    expect(mocks.editorProps?.workspaceFeaturesEnabled).toBe(false);
    expect(list).not.toHaveBeenCalled();
    await act(async () => mocks.editorProps?.onSkillsOpenChange?.(true));
    expect(list).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ clientId: expect.any(String) }),
    );
    expect(mocks.editorProps?.skills).toEqual(skills);
    expect(mocks.editorProps?.skillsLoaded).toBe(true);
    const completion = getSlashCommandCompletionResult(
      '/rev',
      4,
      mocks.editorProps?.commands ?? [],
    );
    expect(completion?.items).toMatchObject([
      { label: '/review', apply: '/review ' },
    ]);
    expect(completion?.items[0]?.autoSubmit).not.toBe(true);
  });

  // 【補足】MCP カタログ取得はファイル添付機能とは独立して接続され、loadMcpStatus 呼び出し時に
  // 初めて mcp.list を呼ぶことを検証する。
  it('connects MCP independently of file attachments without enabling daemon features', async () => {
    const list = vi.fn().mockResolvedValue({
      object: 'agent.mcp_catalog',
      session_id: 's1',
      servers: [],
    });
    provider = { ...provider, mcp: { list } };
    await render('s1');
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    expect(mocks.editorProps?.workspaceFeaturesEnabled).toBe(false);
    expect(list).not.toHaveBeenCalled();
    await expect(
      mocks.editorProps!.fileReferenceActions!.loadMcpStatus!(),
    ).resolves.toEqual({ servers: [] });
    expect(list).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ clientId: expect.any(String) }),
    );
  });

  // 【補足】選択セッションが変わると、入力欄側の MCP キャッシュのスコープキーが変わることを検証する。
  it('invalidates the composer MCP cache scope when the selected Session changes without file actions', async () => {
    const list = vi.fn(async (sessionId: string) => ({
      object: 'agent.mcp_catalog' as const,
      session_id: sessionId,
      servers: [],
    }));
    provider = { ...provider, mcp: { list } };
    await render('s1');
    const first = mocks.editorProps!.fileReferenceActions!;
    expect(first.scopeKey).toBeTruthy();
    await first.loadMcpStatus!();

    await render('s1');
    expect(mocks.editorProps!.fileReferenceActions!.scopeKey).toBe(
      first.scopeKey,
    );

    await render('s2');
    const second = mocks.editorProps!.fileReferenceActions!;
    expect(second.scopeKey).not.toBe(first.scopeKey);
    await second.loadMcpStatus!();
    expect(list.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      's1',
      's2',
    ]);
  });

  // 【補足】ワークスペースにバインドされたセッションでは、ファイル参照（workspaceFiles.query）・MCP・
  // 固定スキル一覧が同時に使え、ファイル参照が下書きに保存（persistFileReferences）されることを検証する。
  it('keeps Workspace file references available alongside MCP and the pinned Skill catalog', async () => {
    const skills = [{ name: 'review', description: 'Pinned review.' }];
    const list = vi.fn().mockResolvedValue({ skills });
    const query = vi.fn().mockResolvedValue({
      scopeRevision: 'registered',
      directory: '.',
      entries: [],
      truncated: false,
    });
    provider = {
      ...provider,
      skills: { list },
      mcp: {
        list: vi.fn().mockResolvedValue({ session_id: 's1', servers: [] }),
      },
      workspaceFiles: { query, read: vi.fn() },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
        workspace: { workspaceId: 'ws', cwdRelative: '.' },
      }),
    );
    await render('s1');
    expect(mocks.editorProps?.fileReferenceActions).toBeDefined();
    expect(
      mocks.editorProps?.fileReferenceActions?.loadMcpStatus,
    ).toBeDefined();
    expect(mocks.editorProps?.persistFileReferences).toBe(true);
    expect(mocks.editorProps?.workspaceFeaturesEnabled).toBe(false);
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    await act(async () => mocks.editorProps?.onSkillsOpenChange?.(true));
    expect(mocks.editorProps?.skills).toEqual(skills);
    expect(mocks.editorProps?.fileReferenceActions).toBeDefined();
    expect(query).toHaveBeenCalledWith(
      { sessionId: 's1', directory: '.', query: '' },
      expect.objectContaining({ clientId: expect.any(String) }),
    );
  });

  // 【補足】ワークスペースへアップロード済みのファイル参照タグを含めて送信すると、ファイル本文を
  // 読み込まずに「Uploaded Workspace files ...」というパス情報の input_text として永続的なターン入力に
  // 載せることを検証する（非 ASCII ファイル名 '报告.bin' も扱う）。
  it('keeps prepared upload path context in the durable Turn input without a text attachment', async () => {
    provider = {
      ...provider,
      workspaceFiles: {
        query: vi.fn(async () => ({
          scopeRevision: 'registered',
          directory: '.',
          entries: [],
          truncated: false,
          maxUploadBytes: 8 * 1024 * 1024,
        })),
        read: vi.fn(),
        upload: vi.fn(async (request, data) => ({
          scopeRevision: 'registered',
          uploadId: request.uploadId,
          path: request.path,
          sizeBytes: data.size,
          sha256: 'a'.repeat(64),
        })),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
        workspace: { workspaceId: 'ws', cwdRelative: '.' },
      }),
    );
    await render('s1');
    const target = mocks.editorProps!.fileUploadTarget!;
    const result = await target.client!.uploadWorkspaceFile({
      path: '报告.bin',
      data: new Blob(['binary']),
    });
    const tag = target.createReference(result.path);
    const text = tag.serialized!;
    await act(async () => {
      mocks.editorProps!.onSubmit(text, undefined, undefined, vi.fn(), {
        inputAnnotations: createInputAnnotationsFromComposerTags(text, [tag]),
      });
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt.mock.calls[0][1]).toMatchObject({
      text,
      input: [
        {
          type: 'input_text',
          text: expect.stringContaining(
            'Uploaded Workspace files (paths relative to the working directory):',
          ),
        },
      ],
    });
    expect(provider.workspaceFiles!.read).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース未バインドのセッションでも、インライン添付は有効だがワークスペースへの
  // アップロード先（fileUploadTarget）は提供しないことを検証する。
  it('enables inline attachments on an unbound Session without Workspace upload', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: false,
        },
      }),
    );
    await render('s1');
    expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    expect(mocks.editorProps?.fileUploadTarget).toBeUndefined();
  });

  // 【補足】承認モード変更に非対応のセッションでは、保存済みの承認ポリシーを固定表示（選択肢 1 つ・
  // 操作無効）し、非対話時はツールバー項目自体を出さないことを検証する。
  it.each(['default', 'auto-edit', 'yolo'] as const)(
    'shows persisted policy as fixed even on an unbound Session (%s)',
    async (approvalMode) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', { approvalMode }),
      );
      await render('s1');
      expect(mocks.editorProps?.currentMode).toBe(approvalMode);
      expect(mocks.editorProps?.availableModes).toEqual([approvalMode]);
      expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
      expect(mocks.editorProps?.onSelectMode).toBeUndefined();
      expect(mocks.editorProps?.visibleToolbarActions).toEqual([
        'approvalMode',
        'contextUsage',
      ]);
      expect(container.textContent).toContain(
        'This session does not support changing its approval policy',
      );
      await render('s1', 'en', provider, undefined, false);
      expect(mocks.editorProps?.visibleToolbarActions).toEqual([]);
    },
  );

  // 【補足】古いセッションのメタデータに approvalMode が無い場合、承認ポリシーを推測して表示しないことを
  // 検証する。
  it('does not claim an approval policy when older Session metadata omits it', async () => {
    await render('s1');
    expect(mocks.editorProps?.currentMode).toBe('');
    expect(mocks.editorProps?.availableModes).toEqual([]);
    expect(mocks.editorProps?.visibleToolbarActions).toEqual(['contextUsage']);
    expect(container.textContent).not.toContain(
      'This session does not support changing its approval policy',
    );
  });

  // 【補足】手動リフレッシュでサマリー取得中も添付可否を保持（入力欄を作り直さない）し、新しい
  // サマリーで inputAttachments が無くなったら明示的な取り消しとして無効化することを検証する。
  it('retains attachment support while refreshing and applies an explicit revocation', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
        },
      }),
    );
    await render('s1');
    const composer = container.querySelector('form');
    expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
    let resolveSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementation(
      () => new Promise((resolve) => (resolveSummary = resolve)),
    );
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Refresh')!
        .click();
      await flush();
    });
    expect(container.querySelector('form')).toBe(composer);
    expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
    await act(async () => {
      resolveSummary(summary('s1'));
      await flush();
    });
    expect(mocks.editorProps?.attachmentsEnabled).toBe(false);
  });

  // 【補足】別セッション/別 provider へ切り替えて読み込み中の間は、前の添付可否を引き継がないことを検証する。
  it.each(['session', 'provider'] as const)(
    'does not carry attachment support into a different %s while loading',
    async (change) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: {
            canSend: true,
            canCancel: false,
            inputAttachments: true,
          },
        }),
      );
      await render('s1');
      expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
      mocks.client.getSession.mockImplementation(() => new Promise(() => {}));
      await render(
        change === 'session' ? 's2' : 's1',
        'en',
        change === 'provider'
          ? { ...provider, storageKey: 'other-provider' }
          : provider,
      );
      expect(mocks.editorProps?.attachmentsEnabled).toBe(false);
    },
  );

  // 【補足】モデル変更非対応のセッションでは、実際に観測されたモデル ID とトークン使用量
  // （modelContext）を固定表示し、再マウント後も同じ値を表示することを検証する。
  it('shows the actual model and context in the fixed composer and retains them after refresh', async () => {
    const observation = {
      modelId: 'actual-old-revision',
      inputTokens: 250,
      contextWindowSize: 1000,
      observedAt: 12,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { agentId: 'agent-a', modelContext: observation }),
    );
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('actual-old-revision');
    expect(mocks.editorProps?.availableModels).toEqual([
      { id: 'actual-old-revision', label: 'actual-old-revision' },
    ]);
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    expect(mocks.editorProps?.onSelectModel).toBeUndefined();
    expect(mocks.editorProps?.tokenCount).toBe(250);
    expect(mocks.editorProps?.contextWindow).toBe(1000);
    expect(mocks.editorProps?.contextUsageKnown).toBe(true);
    expect(mocks.editorProps?.contextUsageAlwaysVisible).toBe(true);
    expect(mocks.editorProps?.onOpenContextUsage).toBeUndefined();
    expect(mocks.editorProps?.contextUsageControls).toBeUndefined();
    expect(container.textContent).toContain('The model is fixed for this task');
    await act(async () => root.unmount());
    root = createRoot(container);
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('actual-old-revision');
    expect(mocks.editorProps?.tokenCount).toBe(250);
  });

  // 【補足】modelContext が無い古いセッションでは、現在のモデルプリセット名を当てはめず Agent ID を
  // 表示し、コンテキスト使用量は不明扱いにすることを検証する。
  it('uses Agent identity without claiming the current preset label is an older Session model', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'today-new-model' }],
      list: vi.fn(),
      get: vi.fn(),
      createEmpty: vi.fn(),
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { agentId: 'agent-a' }),
    );
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('agent-a');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.tokenCount).toBe(0);
    expect(container.textContent).not.toContain('today-new-model');
  });

  // 【補足】モデル変更可能・ワークスペースバインド済みのセッション要約を作るヘルパー。
  function switchableSession(extra: Partial<ManagedAgentSessionSummary> = {}) {
    return summary('s1', {
      agentId: 'agent-a',
      workspace: {
        workspaceId: 'ws',
        cwdRelative: '.',
        contextRevision: 1,
        state: 'ready',
      },
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        modelChange: true,
      },
      modelContext: {
        modelId: 'A',
        inputTokens: 250,
        contextWindowSize: 1000,
        observedAt: 12,
      },
      ...extra,
    });
  }
  // 【補足】provider.modelChange（モデル選択肢の照会と変更送信）をモックし、getSession が常に
  // current() の最新状態を返すようにするヘルパー。submit は expectedRevision+1 を返す（楽観的排他制御の模擬）。
  function modelApi(current: () => ManagedAgentSessionSummary) {
    provider.modelChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        modelSelection: current().modelSelection ?? { revision: 0 },
        models: [
          { modelId: 'A', label: 'Published A' },
          { modelId: 'B', label: 'Published B' },
        ],
      })),
      submit: vi.fn(
        async (
          sessionId: string,
          request: { modelId: string; expectedRevision: number },
        ) => ({
          sessionId,
          modelSelection: {
            modelId: request.modelId,
            revision: request.expectedRevision + 1,
          },
          replayed: false,
        }),
      ),
    };
    mocks.client.getSession.mockImplementation(async () => current());
  }

  // 【補足】コンテキスト圧縮はターンを作らずに実行され、圧縮中は同じフレームで行われた送信・モデル変更・
  // 承認モード変更・プラン切替をすべて無視（入力欄・設定を無効化）すること、完了後は下書きが残り、
  // トークン使用量が不明（再観測待ち）になることを検証する。
  it('compresses without a Turn, preserves the draft, and excludes same-frame composer and settings changes', async () => {
    let session = switchableSession({
      compactionRevision: 0,
      approvalMode: 'default',
      approvalRevision: 0,
      planModeSupported: true,
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        modelChange: true,
        approvalModeChange: true,
        contextCompression: true,
      },
    });
    modelApi(() => session);
    provider.approvalChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        approvalMode: 'default',
        approvalRevision: 0,
        availableApprovalModes: ['default', 'yolo'],
        planModeSupported: true,
      })),
      submit: vi.fn(),
    };
    let finish!: (value: ManagedContextCompressionOperation) => void;
    provider.contextCompression = {
      submit: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
      query: vi.fn(),
    };
    await render('s1');
    await input('Keep my draft');
    const before = mocks.editorProps!;
    expect(before.contextUsageControls?.canCompress).toBe(true);
    await act(async () => {
      void before.contextUsageControls!.compress();
      before.onSubmit('Keep my draft', undefined, undefined, vi.fn());
      before.onSelectModel!('B');
      before.onSelectMode!('yolo');
      before.onTogglePlan!();
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();
    expect(provider.approvalChange.submit).not.toHaveBeenCalled();
    expect(mocks.editorProps?.disabled).toBe(true);
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
    expect(mocks.editorProps?.planControlsDisabled).toBe(true);
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Change directory',
      ),
    ).toBeUndefined();
    session = { ...session, compactionRevision: 9, modelContext: undefined };
    await act(async () => {
      finish({
        sessionId: 's1',
        operationId: 'op',
        type: 'context_compression',
        status: 'completed',
        expectedCompactionRevision: 0,
        compactionRevision: 9,
        outcome: 'compressed',
        replayed: false,
      });
      await flush();
    });
    expect(mocks.editorProps?.contextUsageControls?.result).toEqual({
      kind: 'compressed',
    });
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.tokenCount).toBe(0);
    expect(container.querySelector('textarea')?.value).toBe('Keep my draft');
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
    expect(mocks.editorProps?.disabled).toBe(false);
  });

  // 【補足】同じフレームでモデル変更が始まっていたら、圧縮要求を送らない（競合させない）ことを検証する。
  it('does not race a model change that began in the same render frame', async () => {
    const session = switchableSession({
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        modelChange: true,
        contextCompression: true,
      },
    });
    modelApi(() => session);
    vi.mocked(provider.modelChange!.submit).mockImplementation(
      () => new Promise(() => {}),
    );
    provider.contextCompression = { submit: vi.fn(), query: vi.fn() };
    await render('s1');
    const before = mocks.editorProps!;
    await act(async () => {
      before.onSelectModel!('B');
      await before.contextUsageControls!.compress();
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    expect(provider.contextCompression.submit).not.toHaveBeenCalled();
  });

  // 【補足】別タブで開始された圧縮操作（contextCompressionOperationId）を検出したら、操作照会の
  // 応答を待たずに送信をブロックすることを検証する。
  it('observes another tab compression and blocks sends before the first operation query returns', async () => {
    const session = switchableSession({
      compactionRevision: 0,
      contextCompressionOperationId: 'other-tab-op',
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        contextCompression: true,
      },
    });
    mocks.client.getSession.mockResolvedValue(session);
    provider.contextCompression = {
      submit: vi.fn(),
      query: vi.fn(() => new Promise(() => {})),
    };
    await render('s1');
    expect(provider.contextCompression.query).toHaveBeenCalledWith(
      's1',
      'other-tab-op',
      expect.anything(),
    );
    expect(mocks.editorProps?.disabled).toBe(true);
    await act(async () => {
      mocks.editorProps!.onSubmit('A prompt', undefined, undefined, vi.fn());
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(provider.contextCompression.submit).not.toHaveBeenCalled();
  });

  // 【補足】権限ルールの再描画が何度起きても入力欄は 1 つのまま同じ DOM 要素で下書きを保持し、
  // セッションが変わったときだけ作り直されることを検証する。
  it('keeps one composer and its draft when permission rules rerender', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        approvalMode: 'default',
        approvalRevision: 0,
        capabilities: {
          canSend: true,
          canCancel: false,
          approvalModeChange: true,
        },
      }),
    );
    provider.approvalChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        approvalMode: 'default',
        approvalRevision: 0,
        availableApprovalModes: ['default'],
        permissionRulesSupported: true,
        permissionRules: { allow: ['Read'], ask: [], deny: [] },
      })),
      submit: vi.fn(),
    };

    await render('s1');
    const composer = container.querySelector('textarea');
    await input('Keep the permission draft');
    for (let i = 0; i < 3; i++) await render('s1');

    expect(
      container.querySelectorAll('[data-managed-composer-scope]'),
    ).toHaveLength(1);
    expect(container.querySelector('textarea')).toBe(composer);
    expect(composer?.value).toBe('Keep the permission draft');

    await render('s2');
    expect(
      container.querySelectorAll('[data-managed-composer-scope]'),
    ).toHaveLength(1);
    expect(container.querySelector('textarea')).not.toBe(composer);
  });

  // 【補足】承認モード変更は、送信→サーバー応答→再取得（readback）で確認されてから表示に反映され、
  // 変更中は同じフレームでの送信・モデル変更を無視し、下書きを保持することを検証する。
  it.each(['qwen-code', `agent_${'a'.repeat(32)}`])(
    'switches approval for %s after readback while preserving the draft and excluding same-frame send and model changes',
    async (agentId) => {
      let session = switchableSession({
        agentId,
        approvalMode: 'default',
        initialApprovalMode: 'default',
        approvalRevision: 0,
        capabilities: {
          canSend: true,
          canCancel: false,
          workspaceTurns: true,
          modelChange: true,
          approvalModeChange: true,
        },
      });
      modelApi(() => session);
      let acknowledge!: (value: {
        sessionId: string;
        approvalMode: 'yolo';
        approvalRevision: number;
        replayed: boolean;
      }) => void;
      provider.approvalChange = {
        queryOptions: vi.fn(async () => ({
          supported: true,
          approvalMode: session.approvalMode!,
          approvalRevision: session.approvalRevision!,
          availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        })),
        submit: vi.fn(
          () =>
            new Promise((resolve) => {
              acknowledge = resolve;
            }),
        ),
      };
      await render('s1');
      await input('Keep the approval draft');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(false);
      expect(mocks.editorProps?.availableModes).toEqual([
        'default',
        'auto-edit',
        'yolo',
      ]);
      const send = mocks.editorProps!.onSubmit;
      const model = mocks.editorProps!.onSelectModel!;
      await act(async () => {
        mocks.editorProps!.onSelectMode!('yolo');
        send('Keep the approval draft', undefined, undefined, vi.fn());
        model('B');
        await flush();
      });
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(provider.modelChange!.submit).not.toHaveBeenCalled();
      expect(mocks.editorProps?.currentMode).toBe('default');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
      expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
      session = { ...session, approvalMode: 'yolo', approvalRevision: 1 };
      await act(async () => {
        acknowledge({
          sessionId: 's1',
          approvalMode: 'yolo',
          approvalRevision: 1,
          replayed: false,
        });
        await flush();
      });
      expect(mocks.editorProps?.currentMode).toBe('yolo');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(false);
      expect(container.querySelector('textarea')?.value).toBe(
        'Keep the approval draft',
      );
      expect(mocks.commitAccepted).not.toHaveBeenCalled();
    },
  );

  // 【補足】実行中ターンでも liveSupported なら承認モードは変更できるが、プランモードの切替は無効で、
  // 下書きは保持され、プロンプト送信は起きないことを検証する。
  it('changes approval during a live Turn without enabling Plan or changing the draft', async () => {
    let session = switchableSession({
      approvalMode: 'default',
      approvalRevision: 0,
      phase: 'agent_running',
      planModeSupported: true,
      capabilities: {
        canSend: true,
        canCancel: true,
        workspaceTurns: true,
        approvalModeChange: true,
      },
    });
    mocks.client.getSession.mockImplementation(async () => session);
    provider.approvalChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        liveSupported: true,
        approvalMode: session.approvalMode!,
        approvalRevision: session.approvalRevision!,
        availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        planModeSupported: true,
      })),
      submit: vi.fn(async () => {
        session = { ...session, approvalMode: 'yolo', approvalRevision: 1 };
        return {
          sessionId: 's1',
          approvalMode: 'yolo',
          approvalRevision: 1,
          replayed: false,
        };
      }),
    };
    await render('s1');
    await input('Keep my next message');
    expect(mocks.editorProps?.modeControlsDisabled).toBe(false);
    expect(mocks.editorProps?.planControlsDisabled).toBe(true);
    await act(async () => {
      mocks.editorProps!.onTogglePlan!();
    });
    expect(provider.approvalChange.submit).not.toHaveBeenCalled();
    await act(async () => {
      mocks.editorProps!.onSelectMode!('yolo');
      await flush();
    });
    expect(provider.approvalChange.submit).toHaveBeenCalledOnce();
    expect(mocks.editorProps?.currentMode).toBe('yolo');
    expect(container.querySelector('textarea')?.value).toBe(
      'Keep my next message',
    );
    expect(container.textContent).not.toContain(
      'subsequent tool calls in this turn',
    );
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】liveSupported でないサーバーでは、実行中/キャンセル中のターンでは承認モード変更の
  // コールバックを拒否し、submit を呼ばないことを検証する。
  it.each(['agent_running', 'cancelling'] as const)(
    'refuses approval callbacks during a %s Turn',
    async (phase) => {
      const session = switchableSession({
        approvalMode: 'default',
        approvalRevision: 0,
        phase,
        capabilities: {
          canSend: true,
          canCancel: true,
          workspaceTurns: true,
          approvalModeChange: true,
        },
      });
      mocks.client.getSession.mockResolvedValue(session);
      provider.approvalChange = {
        queryOptions: vi.fn().mockResolvedValue({
          supported: true,
          approvalMode: 'default',
          approvalRevision: 0,
          availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        }),
        submit: vi.fn(),
      };
      await render('s1');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
      await act(async () => {
        mocks.editorProps!.onSelectMode!('yolo');
      });
      expect(provider.approvalChange.submit).not.toHaveBeenCalled();
    },
  );

  // 【補足】ホストモードの保留リクエスト（未確認の送信記録）は sessionStorage キーに `:host:<id>` が
  // 付くため、別セッション s2 では表示されず、s1 に戻ると表示されることを検証する。
  it('keeps one host session pending request out of another session', async () => {
    const host = { hostSessionOnly: true };
    const clientId = getManagedClientId(provider.storageKey);
    const key = `qwen-managed-pending:${provider.storageKey}:${clientId}:host:s1`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'host-pending',
        text: 'queued in s1',
        sessionId: 's1',
      }),
    );
    await render('s2', 'en', provider, undefined, true, host);
    // s2 must not adopt s1's unconfirmed request: without the `:host:<id>`
    // key suffix it would surface here as a foreign pending banner.
    //
    // 日本語
    // s2 は s1 の未確認リクエストを引き取ってはならない: キーに `:host:<id>` の接尾辞が無ければ、
    // ここに他会話の保留バナーとして表示されてしまう。
    expect(container.textContent).not.toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(container.textContent).not.toContain(
      'was not confirmed as submitted',
    );
    await render('s1', 'en', provider, undefined, true, host);
    expect(container.textContent).toContain('was not confirmed as submitted');
  });

  // 【補足】別会話（s2）に保留リクエストがある場合の「元の会話を開く」ボタンが、共有ナビゲーション経路で
  // セッション ID とワークスペース ID の両方を渡して onSelectSession を呼ぶことを検証する。
  it('opens the pending owner with its workspace through the shared navigation path', async () => {
    const owner = summary('s2', {
      workspace: { workspaceId: 'ws-2', cwdRelative: '.' },
    });
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary(), owner],
    });
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'pending-owner',
        text: 'queued elsewhere',
        sessionId: 's2',
      }),
    );
    await render('s1');
    const open = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Open the original conversation',
    );
    expect(open).toBeTruthy();
    await act(async () => {
      open!.click();
      await flush();
    });
    // Without the workspace id the host-side handler clears the managed
    // workspace selection the owner session belongs to.
    //
    // 日本語
    // ワークスペース ID が無いと、ホスト側のハンドラーが所有セッションの属する managed ワークスペースの
    // 選択を解除してしまう。
    expect(onSelect).toHaveBeenCalledWith('s2', 'ws-2');
  });

  // 【補足】所有セッションが一覧ページに含まれない場合でも、保留記録に保存した workspaceId を使って
  // 開けることを検証する。
  it('opens a pending owner that the served session page does not contain', async () => {
    // Filtered, paginated and host-only pages can all omit the owner, so the
    // workspace has to come from the request captured at submit time.
    //
    // 日本語
    // フィルター済み・ページング済み・ホスト限定のページはどれも所有セッションを含まない可能性があるため、
    // ワークスペースは送信時に記録したリクエストから取得する必要がある。
    mocks.client.listSessions.mockResolvedValue({ sessions: [summary()] });
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'pending-owner-absent',
        text: 'queued elsewhere',
        sessionId: 's2',
        workspaceId: 'ws-2',
      }),
    );
    await render('s1');
    const open = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Open the original conversation',
    );
    expect(open).toBeTruthy();
    await act(async () => {
      open!.click();
      await flush();
    });
    expect(onSelect).toHaveBeenCalledWith('s2', 'ws-2');
  });

  // 【補足】改ざん等で workspaceId が文字列でない保留記録は無視（保留なし扱い）することを検証する。
  it('ignores a pending record whose workspaceId is not a string', async () => {
    // Rejecting the tampered record means the page behaves as if nothing was
    // queued. Restoring it would hand the host a number where `workspaceId?:
    // string` is contracted and clear the wrong selection.
    //
    // 日本語
    // 改ざんされた記録を拒否するので、ページは何もキューされていないかのように振る舞う。復元してしまうと、
    // `workspaceId?: string` と約束された箇所でホストに数値を渡し、誤った選択を解除してしまう。
    mocks.client.listSessions.mockResolvedValue({ sessions: [summary()] });
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'pending-owner-tampered',
        text: 'queued elsewhere',
        sessionId: 's2',
        workspaceId: 7,
      }),
    );
    await render('s1');
    expect(
      [...container.querySelectorAll('button')].find(
        (item) => item.textContent === 'Open the original conversation',
      ),
    ).toBeUndefined();
    expect(onSelect).not.toHaveBeenCalled();
  });

  // 【補足】送信時に saveManagedPending へ渡す保留記録に、セッションの workspaceId が含まれることを検証する。
  it('persists the submitted workspace on the pending record', async () => {
    // The read side alone is not enough: a filtered, paginated or host-only
    // page only recovers the workspace from what was written here.
    //
    // 日本語
    // 読み出し側だけでは不十分: フィルター済み・ページング済み・ホスト限定のページは、ここで書き込まれた
    // 内容からしかワークスペースを復元できない。
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        activeTurnId: undefined,
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
        capabilities: { canSend: true, canCancel: false, workspaceTurns: true },
      }),
    );
    mocks.client.submitPrompt.mockResolvedValue({
      sessionId: 'bound',
      turnId: 'p2',
    });
    const saved = vi.spyOn(pendingStorage, 'saveManagedPending');
    await render('bound');
    await input('Run it again');
    await click('Send');
    const record = saved.mock.calls
      .map(([, value]) => value)
      .find((value) => value?.sessionId === 'bound');
    expect(record).toMatchObject({ sessionId: 'bound', workspaceId: 'ws-a' });
  });

  // 【補足】保留記録が復元できない（IndexedDB 側の実体が無い/JSON 破損）場合は「送信済みかもしれない」と
  // 表示して送信をブロックし、ユーザーが明示的に破棄するまで送信できないこと、破棄の保存に失敗したら
  // エラーを出して記録を残すことを検証する。
  it.each([
    JSON.stringify({ storage: 'indexeddb', pendingId: 'missing' }),
    '{',
  ])(
    'requires explicit discard before sending after a pending record cannot be restored (%s)',
    async (stored) => {
      const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
      sessionStorage.setItem(key, stored);
      await render('s1');
      expect(container.textContent).toContain(
        'may already have been submitted',
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      vi.spyOn(pendingStorage, 'saveManagedPending').mockResolvedValueOnce(
        false,
      );
      await act(async () => {
        const discard = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === 'Discard this request',
        );
        discard!.click();
        await flush();
      });
      expect(container.textContent).toContain(
        'Could not discard this request.',
      );
      expect(sessionStorage.getItem(key)).toBe(stored);
      await act(async () => {
        mocks.editorProps!.onSubmit(
          'blocked request',
          undefined,
          undefined,
          vi.fn(),
        );
        await flush();
      });
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      await act(async () => {
        const discard = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === 'Discard this request',
        );
        discard!.click();
        await flush();
      });
      expect(sessionStorage.getItem(key)).toBeNull();
      expect(container.textContent).not.toContain(
        'Could not discard this request.',
      );
      expect(container.textContent).not.toContain(
        'may already have been submitted',
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      await act(async () => {
        mocks.editorProps!.onSubmit(
          'new explicit request',
          undefined,
          undefined,
          vi.fn(),
        );
        await flush();
      });
      expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    },
  );

  // 【補足】送信内容を保留記録として永続化している最中に 2 回目の送信をしても、保存は 1 回だけで、
  // 保存完了後に最初の送信だけが submitPrompt に渡る（送信の直列化）ことを検証する。
  it('keeps submissions serialized while the frozen request is being persisted', async () => {
    await render('s1');
    let acknowledge!: (saved: boolean) => void;
    const save = vi
      .spyOn(pendingStorage, 'saveManagedPending')
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            acknowledge = resolve;
          }),
      );
    const send = mocks.editorProps!.onSubmit;
    await act(async () => {
      send('first draft', undefined, undefined, vi.fn());
      await flush();
      send('second draft', undefined, undefined, vi.fn());
      await flush();
    });
    expect(save).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    await act(async () => {
      acknowledge(true);
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt.mock.calls[0]?.[1]).toMatchObject({
      text: 'first draft',
    });
    save.mockRestore();
  });

  // 【補足】既存セッションではモデルピッカーの範囲に、UI で選択中のワークスペースではなく
  // セッション自身のワークスペースを使うことを検証する。
  it('uses the current managed session workspace for model picker content', async () => {
    const session = switchableSession({
      workspace: { workspaceId: 'session-workspace', cwdRelative: 'src' },
    });
    modelApi(() => session);
    await render('s1', 'en', provider, undefined, true, {
      workspaceId: 'selected-workspace',
    });
    expect(mocks.editorProps?.modelPickerScope).toEqual({
      sessionId: 's1',
      workspaceId: 'session-workspace',
    });
    expect(mocks.editorProps?.sessionId).toBeUndefined();
  });

  // 【補足】セッション未作成（下書き）時は、選択中のワークスペースをモデルピッカーの範囲に使うことを検証する。
  it('uses the selected managed draft workspace for model picker content', async () => {
    await render(undefined, 'en', provider, undefined, true, {
      workspaceId: 'selected-workspace',
    });
    expect(mocks.editorProps?.modelPickerScope).toEqual({
      sessionId: undefined,
      workspaceId: 'selected-workspace',
    });
  });

  // 【補足】モデル変更は成功応答（受領）で表示を切り替え、再取得が古い値を返しても戻さないこと、
  // 変更中の同フレーム送信はブロックし下書きを保持すること、変更後のコンテキスト使用量は不明扱いに
  // なることを検証する。
  it('switches on the successful receipt despite stale readback, preserving the draft and blocking a same-frame send', async () => {
    const session = switchableSession();
    modelApi(() => session);
    let acknowledge!: (value: {
      sessionId: string;
      modelSelection: { modelId: string; revision: number };
      replayed: boolean;
    }) => void;
    vi.mocked(provider.modelChange!.submit).mockImplementation(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
    );
    await render('s1');
    await input('Keep my draft');
    expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
    expect(mocks.editorProps?.availableModels).toEqual([
      { id: 'A', label: 'Published A' },
      { id: 'B', label: 'Published B' },
    ]);
    const submit = mocks.editorProps!.onSubmit;
    await act(async () => {
      mocks.editorProps!.onSelectModel!('B');
      submit('Keep my draft', undefined, undefined, vi.fn());
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.editorProps?.currentModel).toBe('A');
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    await act(async () => {
      acknowledge({
        sessionId: 's1',
        modelSelection: { modelId: 'B', revision: 1 },
        replayed: false,
      });
      await flush();
    });
    expect(mocks.editorProps?.currentModel).toBe('B');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.contextWindow).toBe(0);
    expect(container.querySelector('textarea')?.value).toBe('Keep my draft');
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
    expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
  });

  // 【補足】ターン実行中でも「次ターン以降のモデル」は選択でき、expectedRevision 付きで送ることを検証する。
  it.each(['agent_running', 'tool_running'] as const)(
    'allows selecting a future model during a %s Turn',
    async (phase) => {
      const session = switchableSession({
        phase,
        capabilities: {
          canSend: false,
          canCancel: true,
          workspaceTurns: true,
          modelChange: true,
        },
      });
      modelApi(() => session);
      await render('s1');
      expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
      await act(async () => {
        mocks.editorProps?.onSelectModel?.('B');
      });
      expect(provider.modelChange!.submit).toHaveBeenCalledWith(
        's1',
        { modelId: 'B', expectedRevision: 0 },
        expect.anything(),
      );
      expect(mocks.editorProps?.currentModel).toBe('B');
    },
  );

  // 【補足】プロンプトの受付（admission）待ちの間でも、モデル選択は受け付けることを検証する。
  it('accepts a future model selection while a prompt admission is in flight', async () => {
    const session = switchableSession();
    modelApi(() => session);
    let admit!: (value: { sessionId: string; turnId: string }) => void;
    mocks.client.submitPrompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          admit = resolve;
        }),
    );
    await render('s1');
    await act(async () => {
      mocks.editorProps!.onSubmit(
        'Current draft',
        undefined,
        undefined,
        vi.fn(),
      );
      mocks.editorProps!.onSelectModel!('B');
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    await act(async () => {
      admit({ sessionId: 's1', turnId: 'next' });
      await flush();
    });
  });

  // 【補足】ツール承認待ちがあってもモデル選択はできることを検証する。
  it('allows a future model selection while an existing tool approval is pending', async () => {
    const session = switchableSession();
    modelApi(() => session);
    provider.actions = {
      listPending: vi.fn().mockResolvedValue([pendingAction]),
      respond: vi.fn(),
    };
    mocks.client.getSession.mockResolvedValue({
      ...session,
      capabilities: { ...session.capabilities, actions: true },
    });
    await render('s1');
    expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('B');
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    expect(mocks.editorProps?.currentModel).toBe('B');
  });

  // 【補足】モデル変更が失敗したらアラートを表示し、次の試行で応答が失われても再取得で書き込みが
  // 反映済みと分かればアラートを消して新モデルを表示することを検証する。
  it('shows the failure message and retires it once a read proves the write landed', async () => {
    let session = switchableSession({
      modelSelection: { modelId: 'B', revision: 1 },
    });
    modelApi(() => session);
    vi.mocked(provider.modelChange!.submit).mockRejectedValueOnce(
      new TypeError('rejected'),
    );
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('B');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('A');
      await flush();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not change the model. Check the current selection and try again.',
    );
    expect(mocks.editorProps?.currentModel).toBe('B');
    // The server commits A while the response is lost; the refresh proves it,
    // so the failure alert must not keep contradicting the switched model.
    //
    // 日本語
    // サーバーは A を確定したが応答が失われた。再取得でそれが証明されるので、失敗アラートが
    // 切り替わったモデルと矛盾し続けてはならない。
    vi.mocked(provider.modelChange!.submit).mockImplementationOnce(async () => {
      session = {
        ...session,
        modelSelection: { modelId: 'A', revision: 2 },
        modelContext: undefined,
      };
      throw new TypeError('lost ACK');
    });
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('A');
      await flush();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(provider.modelChange!.submit).toHaveBeenCalledTimes(2);
    expect(mocks.editorProps?.currentModel).toBe('A');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.disabled).toBe(false);
  });

  // 【補足】Managed が非表示（interactive=false）の間は、モデル選択肢を取得せず、変更も送らないことを検証する。
  it('never exposes server model choices or mutates an existing Session while Managed is hidden', async () => {
    const session = switchableSession();
    modelApi(() => session);
    await render('s1', 'en', provider, undefined, false);
    expect(provider.modelChange!.queryOptions).not.toHaveBeenCalled();
    expect(mocks.editorProps?.visibleToolbarActions).toEqual([]);
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('B');
    });
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();
  });

  // 【補足】観測済みの 0 トークンと「不明」を区別し、別セッションへ観測値を持ち越さないことを検証する。
  it('keeps observed zero distinct from unknown and never carries an observation into another Session', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        agentId: `agent-${id}`,
        ...(id === 's1'
          ? {
              modelContext: {
                modelId: 'first-model',
                inputTokens: 0,
                contextWindowSize: 1000,
                observedAt: 12,
              },
            }
          : {}),
      }),
    );
    await render('s1');
    expect(mocks.editorProps?.contextUsageKnown).toBe(true);
    expect(mocks.editorProps?.tokenCount).toBe(0);
    await render('s2');
    expect(mocks.editorProps?.currentModel).toBe('agent-s2');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.contextWindow).toBe(0);
    await render('s2', 'en', provider, undefined, false);
    expect(mocks.editorProps?.visibleToolbarActions).toEqual([]);
  });

  // 【補足】セッション履歴ナビをシェル側のスロットへ移しても会話部分は再マウントされず、スロットが
  // 消えて非対話になっても同じ textarea 要素と下書きが保たれることを検証する。
  it('moves history into the shell slot without remounting conversation or losing its draft when the slot disappears', async () => {
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render('s1', 'en', provider, slot);
      expect(
        slot.querySelector('nav[aria-label="Managed sessions"]'),
      ).not.toBeNull();
      expect(container.querySelector('nav')).toBeNull();
      expect(container.textContent).not.toContain('New managed task');
      expect(container.textContent).toContain('Persisted answer');
      const input = container.querySelector('textarea')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!;
        setter.call(input, 'Managed draft');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await render('s1', 'en', provider, null, false);
      expect(input.disabled).toBe(true);
      expect(input.value).toBe('Managed draft');
      await render('s1', 'en', provider, slot);
      expect(input.disabled).toBe(false);
      expect(container.querySelector('textarea')).toBe(input);
      expect(input.value).toBe('Managed draft');
      expect(mocks.client.listSessions).toHaveBeenCalledTimes(1);
      expect(mocks.client.getTranscript).toHaveBeenCalledTimes(1);
      expect(slot.textContent).toContain('Task s1');
    } finally {
      slot.remove();
    }
  });

  // 【補足】Local（ローカルデーモン）側が表示中（navigationActive=false）でも共有ワークスペース履歴を
  // 表示し、ワークスペース一覧とセッション一覧のページング（cursor）を別々に扱うこと、行クリックは
  // onOpenSession(セッション ID, ワークスペース ID) を呼び onSelectSession は呼ばないこと、検索時に
  // 該当ワークスペースだけを表示することを検証する。
  it('shows shared workspace history while Local is active and keeps workspace and session pagination separate', async () => {
    const first = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    const second = summary('s2', {
      workspace: { workspaceId: 'ws-b', cwdRelative: '.' },
    });
    mocks.client.getSession.mockResolvedValue(first);
    mocks.client.listSessions
      .mockResolvedValueOnce({ sessions: [first], nextCursor: 'sessions-next' })
      .mockResolvedValueOnce({ sessions: [second] });
    const listWorkspaces = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          {
            workspaceId: 'ws-a',
            displayName: 'Project A',
            state: 'active',
            canCreateSession: true,
          },
        ],
        nextCursor: 'workspaces-next',
        supported: true,
      })
      .mockResolvedValue({
        data: [
          {
            workspaceId: 'ws-b',
            displayName: 'Project B',
            state: 'active',
            canCreateSession: true,
          },
        ],
        supported: true,
      });
    provider.workspaceBinding = {
      agentId: 'agent',
      list: listWorkspaces,
      get: vi.fn(),
      createEmpty: vi.fn(),
    };
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    const selectWorkspace = vi.fn();
    const reportWorkspace = vi.fn();
    const openSession = vi.fn();
    try {
      await render('s1', 'en', provider, slot, false, {
        navigationActive: false,
        onSelectWorkspace: selectWorkspace,
        onSessionWorkspaceChange: reportWorkspace,
        onOpenSession: openSession,
      });
      expect(slot.querySelector('[aria-current]')).toBeNull();
      expect(reportWorkspace).toHaveBeenCalledWith('ws-a');
      expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      await act(async () =>
        slot
          .querySelector<HTMLButtonElement>(
            '[aria-label="Load more Workspace"]',
          )!
          .click(),
      );
      expect(listWorkspaces).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: 'workspaces-next' }),
      );
      expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      await act(async () =>
        slot
          .querySelector<HTMLButtonElement>(
            '[aria-label="New session: Project B"]',
          )!
          .click(),
      );
      expect(selectWorkspace).toHaveBeenCalledWith('ws-b');
      await act(async () =>
        slot
          .querySelector<HTMLButtonElement>(
            '[aria-label="Load more Managed sessions"]',
          )!
          .click(),
      );
      expect(mocks.client.listSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: 'sessions-next' }),
      );
      await act(async () =>
        slot
          .querySelector<HTMLElement>('[data-managed-session-id="s2"]')!
          .click(),
      );
      expect(openSession).toHaveBeenCalledWith('s2', 'ws-b');
      expect(onSelect).not.toHaveBeenCalled();
      await render('s1', 'en', provider, slot, false, {
        navigationActive: false,
        navigationSearch: 's2',
      });
      expect(slot.querySelector('[data-managed-workspace="ws-a"]')).toBeNull();
      expect(
        slot.querySelector('[data-managed-workspace="ws-b"]')?.textContent,
      ).toContain('Task s2');
      expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
    } finally {
      slot.remove();
    }
  });

  // 【補足】選択を切り替えても前のセッションの状態表示（ホバー詳細）を保持し、バックグラウンドの
  // ポーリングで完了/失敗/キャンセルを検出したら実行中マークを外すこと、追加読み込みした行を失わないこと、
  // 終了状態に達したらそれ以上ポーリングしないことを検証する。
  it.each([
    ['completed', 'Completed'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
  ] as const)(
    'retains selected status after switching and clears a background %s task without losing paged rows',
    async (phase, statusLabel) => {
      vi.useFakeTimers();
      const bound = { workspaceId: 'ws-a', cwdRelative: '.' };
      let first = summary('s1', { phase: 'tool_running', workspace: bound });
      const second = summary('s2', { workspace: bound });
      const paged = summary('s3', { workspace: bound });
      mocks.client.getSession.mockImplementation(async (id: string) =>
        id === 's1' ? first : second,
      );
      mocks.client.listSessions
        .mockResolvedValueOnce({
          sessions: [{ ...first, phase: 'admitted', updatedAt: 19 }, second],
          nextCursor: 'next',
        })
        .mockResolvedValue({ sessions: [paged] });
      provider.workspaceBinding = {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      };
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      const row = (id: string) =>
        slot.querySelector(`[data-managed-session-id="${id}"]`)!;
      try {
        await render('s1', 'en', provider, slot);
        await act(async () => {
          row('s1').dispatchEvent(new Event('pointerover', { bubbles: true }));
          await vi.advanceTimersByTimeAsync(300);
        });
        const details = () =>
          document.querySelector('[data-web-shell-session-details-content]')!;
        expect(details().textContent).toContain('Executing tool');
        await render('s2', 'en', provider, slot);
        expect(details().textContent).toContain('Executing tool');
        expect(
          row('s1').querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        await act(async () =>
          slot
            .querySelector<HTMLButtonElement>(
              '[aria-label="Load more Managed sessions"]',
            )!
            .click(),
        );
        first = { ...first, phase, updatedAt: 30 };
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
          await flush();
        });
        expect(
          row('s1').querySelector('[data-web-shell-session-running]'),
        ).toBeNull();
        expect(details().textContent).toContain(statusLabel);
        expect(row('s3')).not.toBeNull();
        expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
        const firstReads = mocks.client.getSession.mock.calls.filter(
          ([id]) => id === 's1',
        ).length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(6000);
          await flush();
        });
        expect(
          mocks.client.getSession.mock.calls.filter(([id]) => id === 's1'),
        ).toHaveLength(firstReads);
        expect(
          mocks.client.getSession.mock.calls.some(([id]) => id === 's3'),
        ).toBe(false);
      } finally {
        slot.remove();
      }
    },
  );

  // 【補足】バックグラウンドで読み込み中のセッションが選択された時点で古い読み込みを abort し、
  // 遅れて届いた古い結果（実行中）で新しい状態（完了）を上書きしないことを検証する。
  it('discards an old background read when that session becomes selected', async () => {
    vi.useFakeTimers();
    const active = summary('s1', { phase: 'agent_running' });
    const complete = { ...active, phase: 'completed' as const, updatedAt: 30 };
    mocks.client.listSessions.mockResolvedValue({
      sessions: [active, summary('s2')],
    });
    let resolve!: (value: ManagedAgentSessionSummary) => void;
    let oldSignal: AbortSignal | undefined;
    mocks.client.getSession.mockImplementation(
      (id: string, options: { signal: AbortSignal }) => {
        if (id === 's1') {
          oldSignal = options.signal;
          return new Promise((done) => {
            resolve = done;
          });
        }
        return Promise.resolve(summary(id));
      },
    );
    await render('s2');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(oldSignal?.aborted).toBe(false);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      id === 's1' ? complete : summary(id),
    );
    await render('s1');
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => {
      resolve(active);
      await flush();
    });
    const nav = container.querySelector('nav')!;
    expect(nav.textContent).toContain('Task s1Completed');
    expect(nav.textContent).not.toContain('Thinking / responding');
  });

  // 【補足】ポーリングで確定した実行中フェーズは、タイムスタンプが同じか古い遅延一覧応答
  // （phase: created）で上書きされないことを検証する。
  it.each([19, 20])(
    'keeps a confirmed background phase when a late catalog has timestamp %s',
    async (updatedAt) => {
      vi.useFakeTimers();
      const bound = { workspaceId: 'ws-a', cwdRelative: '.' };
      let first = summary('s1', { phase: 'agent_running', workspace: bound });
      const second = summary('s2', { workspace: bound });
      let resolveList!: (value: {
        sessions: ManagedAgentSessionSummary[];
        nextCursor?: string;
      }) => void;
      mocks.client.listSessions
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveList = resolve;
            }),
        )
        .mockResolvedValue({
          sessions: [{ ...first, phase: 'created', updatedAt }],
        });
      mocks.client.getSession.mockImplementation(async (id: string) =>
        id === 's1' ? first : second,
      );
      provider.workspaceBinding = {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      };
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      const row = () => slot.querySelector('[data-managed-session-id="s1"]')!;
      try {
        await render('s1', 'en', provider, slot);
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        await render('s2', 'en', provider, slot);
        await act(async () => {
          resolveList({
            sessions: [{ ...first, phase: 'created', updatedAt }, second],
            nextCursor: 'older',
          });
          await flush();
        });
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        await act(async () =>
          slot
            .querySelector<HTMLButtonElement>(
              '[aria-label="Load more Managed sessions"]',
            )!
            .click(),
        );
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        first = { ...first, phase: 'completed', updatedAt: 30 };
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
          await flush();
        });
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).toBeNull();
      } finally {
        slot.remove();
      }
    },
  );

  // 【補足】非表示のフラットナビゲーションでは現在行の強調（aria-current）をせず、行クリック時は
  // onOpenSession があればそれを、無ければ onSelectSession を 1 回だけ呼ぶことを検証する。
  it.each([false, true])(
    'keeps hidden flat navigation separate from results with a dedicated open callback (%s)',
    async (dedicatedOpen) => {
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      const openSession = vi.fn();
      try {
        await render('s1', 'en', provider, slot, false, {
          navigationActive: false,
          onOpenSession: dedicatedOpen ? openSession : undefined,
        });
        expect(slot.querySelector('[aria-current]')).toBeNull();
        await act(async () =>
          slot
            .querySelector<HTMLElement>('[data-managed-session-id="s1"]')!
            .click(),
        );
        expect(
          dedicatedOpen ? openSession : onSelect,
        ).toHaveBeenCalledExactlyOnceWith('s1');
        expect(dedicatedOpen ? onSelect : openSession).not.toHaveBeenCalled();
        expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      } finally {
        slot.remove();
      }
    },
  );

  // 【補足】「New workspace」ダイアログで空のワークスペースを作ると、セッションを作らずにナビゲーションを
  // 更新して新ワークスペースを表示し、onSessionWorkspaceChange で報告することを検証する。
  it('refreshes shared workspace navigation after an empty workspace is created without creating a session', async () => {
    const original = {
      workspaceId: 'ws-a',
      displayName: 'Project A',
      state: 'active',
      canCreateSession: true,
    };
    const created = {
      ...original,
      workspaceId: 'ws-new',
      displayName: 'New project',
    };
    const workspaces = [original];
    const listWorkspaces = vi.fn(async () => ({
      data: [...workspaces],
      defaultWorkspace: original,
      supported: true,
      canCreateWorkspace: true,
    }));
    const createWorkspace = vi.fn(async () => {
      workspaces.push(created);
      return created;
    });
    provider.workspaceBinding = {
      agentId: 'agent',
      list: listWorkspaces,
      get: vi.fn(),
      createEmpty: vi.fn(),
      createWorkspace,
    };
    mocks.client.listSessions.mockResolvedValue({ sessions: [] });
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    const selectWorkspace = vi.fn();
    const reportWorkspace = vi.fn();
    const openSession = vi.fn();
    try {
      await render(undefined, 'en', provider, slot, true, {
        onSelectWorkspace: selectWorkspace,
        onSessionWorkspaceChange: reportWorkspace,
        onOpenSession: openSession,
      });
      expect(
        slot.querySelector('[data-managed-workspace="ws-new"]'),
      ).toBeNull();
      await act(async () =>
        [...container.querySelectorAll('button')]
          .find((item) => item.textContent === 'New workspace')!
          .click(),
      );
      await act(async () => {
        const input = document.querySelector<HTMLInputElement>(
          '#managed-new-workspace-name',
        )!;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, 'New project');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () =>
        [...document.querySelectorAll('button')]
          .find((item) => item.textContent === 'Create workspace')!
          .click(),
      );
      expect(createWorkspace).toHaveBeenCalledOnce();
      expect(
        slot.querySelector('[data-managed-workspace="ws-new"]')?.textContent,
      ).toContain('New project');
      expect(provider.workspaceBinding.createEmpty).not.toHaveBeenCalled();
      expect(mocks.client.createSession).not.toHaveBeenCalled();
      expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      expect(reportWorkspace).toHaveBeenCalledWith('ws-new');
      expect(selectWorkspace).not.toHaveBeenCalled();
      expect(openSession).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      slot.remove();
    }
  });

  // 【補足】送信後に画面が非表示になってから作成/送信が完了した場合、ユーザー操作としての
  // onOpenSession は呼ばず、onSelectSession で結果を記録するだけであることを検証する。
  it.each(['create', 'submit', 'workspace-create'] as const)(
    'records a background %s result without issuing a user navigation callback',
    async (operation) => {
      let complete!: (result: { sessionId: string; turnId: string }) => void;
      const accepted = new Promise<{ sessionId: string; turnId: string }>(
        (resolve) => {
          complete = resolve;
        },
      );
      const initialSession = operation === 'submit' ? 's1' : undefined;
      const createdSession = initialSession ?? 'created';
      const openSession = vi.fn();
      if (operation === 'workspace-create') {
        const workspace = {
          workspaceId: 'ws-a',
          displayName: 'A',
          state: 'active',
          canCreateSession: true,
        };
        provider.workspaceBinding = {
          agentId: 'agent',
          list: vi.fn().mockResolvedValue({
            data: [workspace],
            defaultWorkspace: workspace,
            supported: true,
          }),
          get: vi.fn().mockResolvedValue(workspace),
          createEmpty: vi.fn(),
          createSession: vi.fn().mockReturnValue(accepted),
        };
        mocks.client.getSession.mockImplementation(async (id: string) =>
          summary(id, {
            agentId: 'agent',
            workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
          }),
        );
      } else {
        (operation === 'submit'
          ? mocks.client.submitPrompt
          : mocks.client.createSession
        ).mockReturnValueOnce(accepted);
      }
      await render(initialSession, 'en', provider, undefined, true, {
        onOpenSession: openSession,
      });
      await input('Complete in the background');
      await click('Send');
      await render(initialSession, 'en', provider, undefined, false, {
        onOpenSession: openSession,
      });
      await act(async () => {
        complete({ sessionId: createdSession, turnId: 'next-turn' });
        await flush();
      });
      if (operation === 'workspace-create')
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(
          createdSession,
          'ws-a',
        );
      else expect(onSelect).toHaveBeenCalledExactlyOnceWith(createdSession);
      expect(openSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】入力欄の標準停止ボタンが Managed のキャンセル権限（canCancel）に従い、押すと冪等キー付きで
  // cancel(sessionId, turnId) を呼ぶことを検証する。
  it.each(['agent_running', 'failed'] as const)(
    'uses the standard composer stop action with Managed cancel authority in phase %s',
    async (phase) => {
      mocks.client.getSession.mockImplementation(async () =>
        summary('s1', {
          phase,
          capabilities: { canSend: false, canCancel: true },
        }),
      );
      await render('s1', 'en', provider, null);
      const stop = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Stop managed task',
      );
      expect(stop?.disabled).toBe(false);
      await act(async () => {
        stop!.click();
        await flush();
      });
      expect(mocks.client.cancel).toHaveBeenCalledWith(
        's1',
        'p1',
        expect.objectContaining({ idempotencyKey: expect.any(String) }),
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】送信処理中は停止ボタンを隠し、送信完了後に再表示することを検証する。
  it('hides the composer stop action while a submit is in flight so it matches canCancel authority', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        phase: 'agent_running',
        capabilities: { canSend: true, canCancel: true },
      }),
    );
    let finishSubmit!: (value: { sessionId: string; turnId: string }) => void;
    mocks.client.submitPrompt.mockImplementationOnce(
      () =>
        new Promise<{ sessionId: string; turnId: string }>((resolve) => {
          finishSubmit = resolve;
        }),
    );
    await render('s1', 'en', provider, null);
    const findStop = () =>
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Stop managed task',
      );
    expect(findStop()).toBeDefined();

    await input('Steer while running');
    await click('Send');
    expect(findStop()).toBeUndefined();

    await act(async () => {
      finishSubmit({ sessionId: 's1', turnId: 'p1' });
      await flush();
    });
    expect(findStop()).toBeDefined();
  });

  // 【補足】Escape によるキャンセルは、IME 変換中（isComposing）や非表示時には発動せず、表示中の
  // Managed 会話でのみ 1 回発動することを検証する。
  it('handles Escape only for the visible Managed conversation after composition and other controls', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    await render('s1', 'en', provider, null);
    const input = container.querySelector('textarea')!;
    const escape = async (
      options: KeyboardEventInit = {},
      target: HTMLElement = input,
    ) =>
      act(async () => {
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            ...options,
          }),
        );
        await flush();
      });
    await escape({ isComposing: true });
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    await render('s1', 'en', provider, null, false);
    await escape({}, document.body);
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    await render('s1', 'en', provider, null);
    await escape({}, document.body);
    expect(mocks.client.cancel).toHaveBeenCalledOnce();
  });

  // 【補足】子エージェント（child agent）の承認要求は、タスクパネルを閉じたままでも includeChildren 付きで
  // 取得・表示されること、子セッションを閲覧専用ダイアログで開いて戻っても親の入力欄（同じ DOM 要素）と
  // 下書きが保持されることを、ライフサイクル機能の有無の両方で検証する。
  it.each([false, true])(
    'reads child approvals with the panel closed and preserves the parent draft with lifecycle support %s',
    async (lifecycleEnabled) => {
      const childId = 'child-1';
      const childTask: ManagedTask = {
        ...task,
        childSessionId: childId,
        approvalMode: 'default',
      };
      mocks.client.getSession.mockImplementation(async (id: string) =>
        summary(id, {
          capabilities:
            id === 's1'
              ? {
                  canSend: true,
                  canCancel: false,
                  tasks: true,
                  actions: true,
                  childAgents: true,
                  ...(lifecycleEnabled ? { sessionClose: true } : {}),
                }
              : { canSend: false, canCancel: false },
        }),
      );
      mocks.client.getTranscript.mockImplementation(async (id: string) => ({
        events: [
          {
            ...event(1, id === childId ? 'Child result' : 'Parent answer'),
            sessionId: id,
          },
          { ...event(2, ''), sessionId: id, type: 'completed' },
        ],
        lastEventId: 2,
      }));
      const childAction = { ...pendingAction, sessionId: childId };
      const listPending = vi.fn().mockResolvedValue([childAction]);
      const respond = vi.fn().mockResolvedValue(undefined);
      const lifecycle = {
        submit: vi.fn(),
        unarchive: vi.fn(),
        query: vi.fn(),
      };
      provider = {
        ...provider,
        ...(lifecycleEnabled ? { lifecycle } : {}),
        actions: { listPending, respond },
        tasks: {
          list: vi.fn().mockResolvedValue({
            data: [childTask],
            hasMore: false,
            activeChildCount: 1,
          }),
          get: vi.fn().mockResolvedValue(childTask),
          listEvents: vi.fn().mockResolvedValue({ data: [], hasMore: false }),
        },
      };
      await render('s1');
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(listPending).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ includeChildren: true }),
      );
      expect(container.textContent).toContain('Child session request');
      const composer = container.querySelector('textarea')!;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      await act(async () => {
        setter.call(composer, 'Keep the parent draft');
        composer.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const click = async (text: string) =>
        act(async () => {
          [...document.querySelectorAll('button')]
            .find((button) => button.textContent === text)!
            .click();
          await flush();
        });
      await click('Session tasks');
      await click('Child Agent · 01234567');
      await click('View child Session');
      expect(mocks.client.getTranscript).toHaveBeenCalledWith(
        childId,
        expect.anything(),
      );
      const childDialog = [
        ...document.querySelectorAll('[role="dialog"]'),
      ].find((dialog) =>
        dialog.textContent?.includes('Back to parent Session'),
      )!;
      expect(childDialog.textContent).toContain('Child result');
      expect(childDialog.querySelector('textarea')).toBeNull();
      expect(container.querySelector('textarea')).toBe(composer);
      await click('Back to parent Session');
      await click('Close tasks');
      expect(container.querySelector('textarea')).toBe(composer);
      expect(composer.value).toBe('Keep the parent draft');
      expect(container.textContent).toContain('Parent answer');
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(lifecycle.submit).not.toHaveBeenCalled();
    },
  );

  // 【補足】タスクパネルを開閉・非表示化しても下書きと履歴（トランスクリプト再取得なし）を失わず、
  // タスクのキャンセル応答が失われて結果不明でも、メイン会話への送信は可能なままであること、
  // パネルを閉じたらフォーカスが「Session tasks」ボタンに戻ることを検証する。
  it('opens child tasks without losing drafts or history and leaves sending available during uncertain cancellation', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, tasks: true },
      }),
    );
    provider = {
      ...provider,
      tasks: {
        list: vi.fn().mockResolvedValue({ data: [task], hasMore: false }),
        get: vi.fn().mockResolvedValue(task),
        listEvents: vi
          .fn()
          .mockResolvedValue({ data: [], hasMore: false, nextCursor: 'floor' }),
        cancel: {
          submit: vi.fn().mockRejectedValue(new TypeError('lost response')),
          query: vi.fn(),
        },
      },
    };
    await render('s1');
    const composer = container.querySelector('textarea')!;
    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      valueSetter.call(composer, 'draft remains');
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const transcriptReads = mocks.client.getTranscript.mock.calls.length;
    const click = async (text: string) =>
      act(async () => {
        [...document.querySelectorAll('button')]
          .find((button) => button.textContent === text)!
          .click();
      });
    await click('Session tasks');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await render('s1', 'en', provider, undefined, false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(composer.value).toBe('draft remains');
    await render('s1');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await click('Request cancellation');
    await click('Confirm cancellation');
    expect(document.body.textContent).toContain(
      'Cancellation result is unconfirmed.',
    );
    await click('Close tasks');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(composer.value).toBe('draft remains');
    expect(composer.disabled).toBe(false);
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    )!;
    expect(send.disabled).toBe(false);
    expect(container.textContent).toContain('Persisted answer');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(transcriptReads);
    expect(container.textContent).toContain(
      'Cancellation result is unconfirmed.',
    );
    expect(document.activeElement?.textContent).toBe('Session tasks');
  });

  // 【補足】タスクのキャンセル確定（cancelled）を、遅いパネル更新より先に表示に反映し、遅れて届いた
  // 古い一覧でキャンセルボタンが復活しないことを、一覧表示/詳細表示の両方で検証する。
  it.each([false, true])(
    'publishes cancellation settlement before delayed panel refreshes (detail=%s)',
    async (detail) => {
      mocks.client.getSession.mockImplementation(async () =>
        summary('s1', {
          capabilities: { canSend: true, canCancel: false, tasks: true },
        }),
      );
      const settled: ManagedTask = {
        ...task,
        state: 'cancelled',
        settledAt: 5,
        actionCapabilities: [],
      };
      let slow = false;
      let release!: (value: { data: ManagedTask[]; hasMore: boolean }) => void;
      provider = {
        ...provider,
        tasks: {
          list: vi.fn().mockImplementation(() =>
            slow
              ? new Promise((resolve) => {
                  release = resolve;
                })
              : Promise.resolve({ data: [task], hasMore: false }),
          ),
          get: vi.fn().mockImplementation(async () => (slow ? settled : task)),
          listEvents: vi.fn().mockResolvedValue({
            data: [],
            hasMore: false,
            nextCursor: 'floor',
          }),
          cancel: {
            submit: vi.fn().mockResolvedValue(taskOperation),
            query: vi.fn(),
          },
        },
      };
      await render('s1');
      const click = async (text: string) =>
        act(async () => {
          [...document.querySelectorAll('button')]
            .find((button) => button.textContent === text)!
            .click();
          await flush();
        });
      await click('Session tasks');
      if (detail) {
        await click('Child Agent · 01234567');
        expect(document.body.textContent).toContain('Back to tasks');
      }
      await click('Request cancellation');
      slow = true;
      await click('Confirm cancellation');
      expect(document.body.textContent).toContain('Cancelled');
      expect(
        [...document.querySelectorAll('button')].some(
          (button) => button.textContent === 'Request cancellation',
        ),
      ).toBe(false);
      expect(provider.tasks!.cancel!.submit).toHaveBeenCalledOnce();
      expect(document.body.textContent).not.toContain(
        'Cancellation request failed.',
      );
      // A delayed stale page must not restore the old action either.
      // 遅れて届いた古いページも、古いアクション（キャンセルボタン）を復活させてはならない。
      await act(async () => {
        release({ data: [task], hasMore: false });
        await flush();
      });
      if (detail) await click('Back to tasks');
      expect(document.body.textContent).toContain('Cancelled');
      expect(
        [...document.querySelectorAll('button')].some(
          (button) => button.textContent === 'Request cancellation',
        ),
      ).toBe(false);
    },
  );

  // 【補足】サーバーが tasks 機能を公開していなければ、タスク一覧を取得せず入口も表示しないことを検証する。
  it('does not query tasks or show an entry when the server lacks its capability', async () => {
    provider = {
      ...provider,
      tasks: { list: vi.fn(), get: vi.fn(), listEvents: vi.fn() },
    };
    await render('s1');
    expect(container.textContent).not.toContain('Session tasks');
    expect(container.textContent).not.toContain('Resume task cancellation');
    expect(provider.tasks!.list).not.toHaveBeenCalled();
  });

  // 【補足】sessionStorage に記録済みのタスクキャンセル操作は、tasks 機能が無効になっていても
  // 再送（submit）せず照会（query）で再開することを検証する。
  it('resumes known task cancellation even when the task capability is no longer true', async () => {
    sessionStorage.setItem(
      `qwen-managed-task-cancel:${JSON.stringify([provider.storageKey, 's1'])}`,
      JSON.stringify({
        [task.taskId]: {
          sessionId: 's1',
          taskId: task.taskId,
          idempotencyKey: 'original',
          operationId: taskOperation.operationId,
        },
      }),
    );
    provider = {
      ...provider,
      tasks: {
        list: vi.fn(),
        get: vi
          .fn()
          .mockResolvedValue({ ...task, state: 'cancelled', settledAt: 5 }),
        listEvents: vi.fn(),
        cancel: {
          submit: vi.fn(),
          query: vi.fn().mockResolvedValue(taskOperation),
        },
      },
    };
    await render('s1');
    expect(provider.tasks!.cancel!.query).toHaveBeenCalledOnce();
    expect(provider.tasks!.cancel!.submit).not.toHaveBeenCalled();
  });

  // 【補足】未確定のキャンセル意図（intent）が残っている間だけ、パネルを閉じたままタスク一覧を
  // ポーリングし、スナップショットで確定したら意図を sessionStorage から消すことを検証する。
  it('polls tasks with the panel closed only while a cancellation is unsettled', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, tasks: true },
      }),
    );
    const settled: ManagedTask = {
      ...task,
      state: 'cancelled',
      settledAt: 5,
      actionCapabilities: [],
    };
    const list = vi.fn().mockResolvedValue({ data: [task], hasMore: false });
    provider = {
      ...provider,
      tasks: {
        list,
        get: vi.fn().mockResolvedValue(settled),
        listEvents: vi
          .fn()
          .mockResolvedValue({ data: [], hasMore: false, nextCursor: 'floor' }),
        cancel: {
          submit: vi.fn().mockResolvedValue(taskOperation),
          // The operation never reports settlement, so only a task snapshot
          // can retire the intent.
          //
          // 日本語
          // この操作は確定を一切報告しないので、意図を取り下げられるのはタスクのスナップショットだけである。
          query: vi
            .fn()
            .mockResolvedValue({ ...taskOperation, status: 'running' }),
        },
      },
    };
    const intentKey = `qwen-managed-task-cancel:${JSON.stringify([provider.storageKey, 's1'])}`;
    await render('s1');
    // Control: with no outstanding intent the closed panel reads nothing.
    // 対照: 未処理の意図が無ければ、閉じたパネルは何も読み込まない。
    expect(list).not.toHaveBeenCalled();
    sessionStorage.setItem(
      intentKey,
      JSON.stringify({
        [task.taskId]: {
          sessionId: 's1',
          taskId: task.taskId,
          idempotencyKey: 'original',
          operationId: taskOperation.operationId,
          accepted: true,
        },
      }),
    );
    list.mockResolvedValue({ data: [settled], hasMore: false });
    await render('s1', 'en', {
      ...provider,
      tasks: { ...provider.tasks!, list },
    });
    // The chip renders with the panel closed and only a task snapshot can
    // retire the intent, so the list must be read without opening the panel.
    //
    // 日本語
    // チップはパネルを閉じたまま表示され、意図を取り下げられるのはタスクのスナップショットだけなので、
    // パネルを開かずに一覧を読み込まなければならない。
    expect(container.textContent).not.toContain('Back to tasks');
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(sessionStorage.getItem(intentKey)).toBeNull(),
    );
  });

  // 【補足】古いバックエンドが cwdChange を公開していても、作業ディレクトリは読み取り専用表示で
  // 「Change directory」操作を出さないことを検証する。
  it('keeps the Workspace directory read-only even when an older backend advertises cwd changes', async () => {
    const capabilities = {
      canSend: true,
      canCancel: false,
      cwdChange: true,
      workspaceTurns: true,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        workspace: {
          workspaceId: 'ws',
          cwdRelative: 'services/api',
          contextRevision: 1,
          state: 'ready',
        },
        capabilities,
      }),
    );
    mocks.restoreEditorDraft.mockReturnValue('Keep this draft');
    await render('s1');
    expect(container.textContent).toContain('services/api');
    expect(container.textContent).not.toContain('Change directory');
    expect(
      document.querySelector('[data-testid="managed-cwd-control"]'),
    ).toBeNull();
    expect(container.querySelector('textarea')?.value).toBe('Keep this draft');
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】リロード中でセッション要約がまだ返っていない（権限が不明な）間は、表示中の承認カードを
  // 残し、保留アクションの再取得もしないことを検証する。
  it('keeps the shown approval while a reload has not returned the Session yet', async () => {
    let hold = false;
    let release: (() => void) | undefined;
    mocks.client.getSession.mockImplementation(async (id: string) => {
      if (hold) await new Promise<void>((resolve) => (release = resolve));
      return summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      });
    });
    const listPending = vi.fn().mockResolvedValue([pendingAction]);
    provider = { ...provider, actions: { listPending, respond: vi.fn() } };

    await render('s1');
    await act(async () => flush());
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();

    hold = true;
    const refresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Refresh',
    );
    await act(async () => {
      refresh!.click();
      await flush();
    });
    // The reload has not returned the Session summary, so the capability is
    // unknown: the card stays and nothing is read yet.
    //
    // 日本語
    // リロードがまだセッション要約を返していないので権限は不明: カードは残り、まだ何も読み込まない。
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(listPending).toHaveBeenCalledTimes(1);

    hold = false;
    await act(async () => {
      release?.();
      await flush();
    });
  });

  // 【補足】ホスト型の承認カードを表示し、選んだ選択肢で respond を呼ぶこと、1 回目の失敗時は
  // 「同じ選択肢で再試行」を促し、再試行では同じ冪等キー（actionId:optionId）を使うこと、回答後は
  // カード・警告・MessageList の pendingApproval が消えることを検証する。アクセシビリティ
  // （aria-describedby による注意書きの関連付け）も確認する。
  it('shows a pending Hosted approval and answers it with the chosen option', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    const action = pendingAction;
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([action])
      .mockResolvedValue([]);
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined);
    provider = { ...provider, actions: { listPending, respond } };

    await render('s1');
    await act(async () => flush());

    const card = container.querySelector('[data-testid="managed-approval"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('Tool arguments are unavailable');
    // The caveat sits beside the panel, so the panel has to be told about it:
    // the description a screen-reader user hears must reach it.
    //
    // 日本語
    // 注意書きはパネルの横に置かれるので、パネルにそれを関連付ける必要がある: スクリーンリーダー利用者が
    // 聞く説明がパネルに届かなければならない。
    const dialog = card!.querySelector('[role="alertdialog"]')!;
    const caveatId = card!
      .querySelector('p[role="status"]')!
      .getAttribute('id') as string;
    expect(caveatId).toBeTruthy();
    expect(dialog.getAttribute('aria-describedby')).toContain(caveatId);
    // The transcript row that carries the tool call keeps the approval card
    // reachable: MessageList folds turns by this prop.
    //
    // 日本語
    // ツール呼び出しを含むトランスクリプト行が承認カードへ到達可能な状態を保つ: MessageList は
    // この prop をもとにターンを折りたたむ。
    expect(
      container.querySelector('[data-testid="message-list-pending-approval"]')
        ?.textContent,
    ).toContain('tool_approval_1');
    const allow = Array.from(card!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Yes, allow once'),
    );
    expect(allow).toBeDefined();
    await act(async () => {
      allow!.click();
      await flush();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Retry the same option',
    );
    const retry = Array.from(
      container.querySelectorAll('[data-testid="managed-approval"] button'),
    ).find((button) => button.textContent?.includes('Yes, allow once'));
    await act(async () => {
      (retry as HTMLButtonElement).click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenCalledWith(
      action,
      'allow',
      expect.objectContaining({
        clientId: expect.any(String),
        idempotencyKey: 'tool_approval_1:allow',
      }),
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
    // The answered Action left, so the warning that described it leaves too.
    // 回答済みのアクションが消えたので、それを説明していた警告も消える。
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="message-list-pending-approval"]')
        ?.textContent,
    ).toBe('null');
  });

  // 【補足】別々の子セッションの承認要求が同じ actionId を持っていても、セッション単位で区別して
  // 順番に両方へ回答できることを検証する。
  it('answers both child permissions when their Action IDs are identical', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: {
          canSend: false,
          canCancel: true,
          actions: true,
          childAgents: true,
        },
      }),
    );
    const first = { ...pendingAction, sessionId: 'child-a', createdAt: 1 };
    const second = { ...pendingAction, sessionId: 'child-b', createdAt: 2 };
    let listed = [first, second];
    const listPending = vi.fn(async () => listed);
    const respond = vi.fn(async (action: { sessionId: string }) => {
      listed = listed.filter((item) => item.sessionId !== action.sessionId);
    });
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const allow = () => {
      const button = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="managed-approval"] button',
        ),
      ].find((item) => item.textContent?.includes('Yes, allow once'));
      expect(button).toBeDefined();
      expect(button!.disabled).toBe(false);
      return button!;
    };
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      first,
      'allow',
      expect.objectContaining({
        clientId: expect.any(String),
        idempotencyKey: 'tool_approval_1:allow',
      }),
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]')?.textContent,
    ).toContain('Child session request · child-b');
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenLastCalledWith(
      second,
      'allow',
      expect.objectContaining({
        clientId: expect.any(String),
        idempotencyKey: 'tool_approval_1:allow',
      }),
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
  });

  // 【補足】期限切れ（expiresAt が過去）の承認カードは、マウント時・表示中の期限到来時のどちらでも
  // ボタンを無効化して「Expired」を表示し、クリックしても respond を呼ばないことを検証する。
  it('disables an expired permission card with an expired status notice on mount and on live expiry', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    let currentPerm = {
      ...pendingAction,
      actionId: 'perm-expired-1',
      sessionId: 's1',
      expiresAt: Date.now() - 1,
    };
    const listPending = vi.fn(async () => [currentPerm]);
    const respond = vi.fn(async () => undefined);
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const card = () =>
      container.querySelector('[data-testid="managed-approval"]')!;
    const allowButton = () =>
      [
        ...card().querySelectorAll<HTMLButtonElement>(
          '[data-testid="approval-overlay"] button',
        ),
      ].find((button) => button.textContent?.includes('Yes, allow once'))!;
    expect(allowButton().disabled).toBe(true);
    expect(
      [...card().querySelectorAll('[role="status"]')].some((node) =>
        node.textContent?.includes('Expired'),
      ),
    ).toBe(true);
    await act(async () => {
      allowButton().click();
      await flush();
    });
    expect(respond).not.toHaveBeenCalled();

    // Live expiry timer flips an open permission card to disabled + Expired status.
    // 表示中の承認カードは、期限到来タイマーで無効化され Expired 状態に切り替わる。
    vi.useFakeTimers();
    try {
      currentPerm = {
        ...pendingAction,
        actionId: 'perm-live-expiring',
        sessionId: 's2',
        expiresAt: Date.now() + 250,
      };
      await render('s2');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(allowButton().disabled).toBe(false);
      expect(
        [...card().querySelectorAll('[role="status"]')].some((node) =>
          node.textContent?.includes('Expired'),
        ),
      ).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(allowButton().disabled).toBe(true);
      expect(
        [...card().querySelectorAll('[role="status"]')].some((node) =>
          node.textContent?.includes('Expired'),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】質問（AskUserQuestion 型のアクション）は承認ボタンではなく質問パネルとして表示され、
  // 回答送信が未確認（失敗）なら入力した回答を保持して「同じ回答で再試行」を促し、再試行では
  // 同じ回答内容・同じ clientId/冪等キーを送ることを検証する。
  // 【補足】crypto を Node の webcrypto に差し替えるのは、冪等キー生成（randomUUID 等）を jsdom 上で
  // 動かすため【推測】。
  it('shows a question without approval buttons and retains its answers until confirmed', async () => {
    vi.stubGlobal('crypto', webcrypto);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    const question = { ...pendingQuestion(), sessionId: 's1' };
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error('unconfirmed'))
      .mockResolvedValue(undefined);
    const listPending = vi.fn().mockResolvedValue([question]);
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const card = container.querySelector('[data-testid="managed-approval"]')!;
    expect(
      container.querySelector('[data-testid="chat-surface"]'),
    ).not.toBeNull();
    expect(mocks.client.getSession).toHaveBeenCalledTimes(1);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledTimes(1);
    expect(listPending).toHaveBeenCalledTimes(1);
    expect(card.querySelector('[role="alertdialog"]')).toBeNull();
    expect(card.querySelector('[data-web-shell-ask-panel]')).not.toBeNull();
    expect(card.querySelector('form')).toBeNull();
    expect(card.textContent).not.toContain('Yes, allow once');
    expect(card.textContent).not.toContain('Tool arguments are unavailable');
    expect(
      Array.from(card.querySelectorAll('button')).find(
        (button) => button.textContent === 'Ignore',
      ),
    ).toBeUndefined();
    const askOptions = () =>
      card.querySelectorAll<HTMLButtonElement>('[data-web-shell-ask-option]');
    const nextQuestion = () =>
      Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'next',
      )!;
    const submitButton = () =>
      card.querySelector<HTMLButtonElement>(
        '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
      )!;
    const fillCustom = async (value: string) => {
      await act(async () => {
        askOptions()[2]!.click();
      });
      const input = card.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await fillCustom('Custom answer 0');
    await act(async () => {
      nextQuestion().click();
    });
    await fillCustom('Custom answer 1');
    await act(async () => {
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    await act(async () => flush());
    expect(
      card.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )?.value,
    ).toBe('Custom answer 1');
    expect(container.textContent).toContain('Retry the same answers');
    await act(async () => {
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    await act(async () => flush());
    expect(respond.mock.calls[0][0]).toEqual(respond.mock.calls[1][0]);
    expect(respond.mock.calls[0][1]).toEqual(respond.mock.calls[1][1]);
    expect({
      clientId: respond.mock.calls[0][2]?.clientId,
      idempotencyKey: respond.mock.calls[0][2]?.idempotencyKey,
    }).toEqual({
      clientId: respond.mock.calls[1][2]?.clientId,
      idempotencyKey: respond.mock.calls[1][2]?.idempotencyKey,
    });
    expect(respond.mock.calls[0][1]).toEqual({
      kind: 'question',
      answers: [
        { questionId: 'q1', text: 'Custom answer 0' },
        { questionId: 'q2', text: 'Custom answer 1' },
      ],
    });
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
  });

  // 【補足】自セッションと子セッションの保留リクエストを一覧（Pending requests）で切り替えられ、
  // 切り替えても各リクエストの回答下書き（複数行を含む）が個別に保持されること、1 件回答すると
  // 一覧から消えて残りの下書きが残ることを検証する。
  it('lists root and child requests and preserves each draft while answering any child', async () => {
    vi.stubGlobal('crypto', webcrypto);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: {
          canSend: false,
          canCancel: true,
          actions: true,
          childAgents: true,
        },
      }),
    );
    const first = {
      ...pendingQuestion(),
      sessionId: 'child-a',
      createdAt: 1,
    };
    const second = { ...first, sessionId: 'child-b', createdAt: 2 };
    const permission = { ...pendingAction, createdAt: 3 };
    const listPending = vi.fn().mockResolvedValue([permission, second, first]);
    const respond = vi.fn().mockResolvedValue(undefined);
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const card = () =>
      container.querySelector('[data-testid="managed-approval"]')!;
    const selector = () =>
      card().querySelector('[aria-label="Pending requests"]')!;
    const askOptions = () =>
      card().querySelectorAll<HTMLButtonElement>('[data-web-shell-ask-option]');
    const nextQuestion = () =>
      Array.from(card().querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'next',
      )!;
    const submitButton = () =>
      card().querySelector<HTMLButtonElement>(
        '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
      )!;
    const choose = async (text: string) => {
      await act(async () => {
        [...selector().querySelectorAll('button')]
          .find((button) => button.textContent?.includes(text))!
          .click();
      });
    };
    const fillCustom = async (text: string) => {
      await act(async () => {
        askOptions()[2]!.click();
      });
      const input = card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    expect(listPending).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ includeChildren: true }),
    );
    expect(selector().querySelectorAll('button')).toHaveLength(3);
    expect(selector().textContent).toContain('This session · Permission');
    expect(selector().textContent).toContain('Expires');
    expect(
      selector().querySelector('[aria-pressed="true"]')?.textContent,
    ).toContain('child-a');
    await fillCustom('Keep child A\nline 2');
    await choose('child-b');
    expect(askOptions()[2]!.textContent).toBe('Other answer');
    await fillCustom('Child B answer');
    await act(async () => {
      nextQuestion().click();
    });
    await fillCustom('Child B details');
    await choose('This session');
    expect(card().querySelector('[role="alertdialog"]')).not.toBeNull();
    await choose('child-a');
    expect(askOptions()[2]!.textContent).toBe('Keep child A\nline 2');
    await act(async () => {
      askOptions()[2]!.click();
    });
    expect(
      card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )?.value,
    ).toBe('Keep child A\nline 2');
    await choose('child-b');
    expect(askOptions()[2]!.textContent).toBe('Child B answer');
    await act(async () => {
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    await act(async () => flush());
    expect(respond).toHaveBeenCalledWith(
      second,
      {
        kind: 'question',
        answers: [
          { questionId: 'q1', text: 'Child B answer' },
          { questionId: 'q2', text: 'Child B details' },
        ],
      },
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^question:/),
      }),
    );
    expect(selector().querySelectorAll('button')).toHaveLength(2);
    expect(
      selector().querySelector('[aria-pressed="true"]')?.textContent,
    ).toContain('child-a');
    expect(askOptions()[2]!.textContent).toBe('Keep child A\nline 2');
  });

  // 【補足】共有 AskUserQuestion パネルの総合テスト。以下を順に検証する:
  // 1. 32 KiB（UTF-8 バイト数）上限超過で送信ボタンを無効化しつつ入力は可能
  // 2. 複数選択を逆順に押しても送信時は選択肢の定義順に正規化され、前後の空白・改行を含む自由入力を
  //    トリムせずに送る
  // 3. ストリーミング中の差分・期限延長・questions の複製（structuredClone）による再取得でも
  //    現在の設問位置と下書きをリセットしない
  // 4. 送信中の二重送信は 1 回に抑止（fencing）する
  // 5. 期限切れの質問は表示時・タイマー到来時・送信時の時刻チェックのいずれでも送信できない
  it('preserves option order, untrimmed text, draft across cloned refreshes, 32 KiB guard, duplicate-submit fencing, and live expiry on shared AskUserQuestion', async () => {
    vi.stubGlobal('crypto', webcrypto);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    let triggerActionUpdate!: () => void;
    const actionUpdated = new Promise<void>((resolve) => {
      triggerActionUpdate = resolve;
    });
    mocks.client.subscribeEvents.mockImplementation(async function* (
      id: string,
      opts: { signal: AbortSignal },
    ) {
      if (id === 's1') {
        await actionUpdated;
        if (opts.signal.aborted) return;
        yield event(4, 'Streamed message delta');
        yield {
          id: 5,
          at: 5,
          type: 'action_updated',
          sessionId: 's1',
          data: {},
        };
      }
      await new Promise<void>((resolve) => {
        if (opts.signal.aborted) resolve();
        else
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
    });
    let currentQuestion = { ...pendingQuestion(), sessionId: 's1' };
    let resolveRespond!: () => void;
    const respond = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRespond = resolve;
        }),
    );
    const listPending = vi.fn().mockImplementation(async () => [
      {
        ...currentQuestion,
        questions: structuredClone(currentQuestion.questions),
      },
    ]);
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const card = () =>
      container.querySelector('[data-testid="managed-approval"]')!;
    const askOptions = () =>
      card().querySelectorAll<HTMLButtonElement>('[data-web-shell-ask-option]');
    const nextQuestion = () =>
      Array.from(card().querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'next',
      )!;
    const prevQuestion = () =>
      Array.from(card().querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'previous',
      )!;
    const submitButton = () =>
      card().querySelector<HTMLButtonElement>(
        '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
      )!;
    const fillCustom = async (value: string) => {
      await act(async () => {
        askOptions()[2]!.click();
      });
      const input = card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!;
      expect(input.maxLength).toBe(8192);
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    // 32 KiB UTF-8 byte cap disables Submit while keeping input editable.
    // UTF-8 で 32 KiB のバイト数上限により送信ボタンは無効になるが、入力欄は編集可能なまま。
    await fillCustom('界'.repeat(8192));
    await act(async () => nextQuestion().click());
    await fillCustom('界'.repeat(8192));
    expect(card().querySelector('[role="alert"]')?.textContent).toContain(
      '32 KiB',
    );
    expect(submitButton().disabled).toBe(true);
    expect(
      card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!.disabled,
    ).toBe(false);

    // Replace with valid multi-select (clicked in reverse order) + untrimmed multi-line text.
    // 有効な複数選択（逆順にクリック）と、前後に空白を含む複数行テキストに置き換える。
    await act(async () => {
      askOptions()[1]!.click();
      askOptions()[0]!.click();
    });
    const q2Input = card().querySelector<HTMLTextAreaElement>(
      '[data-web-shell-ask-panel] textarea',
    );
    if (q2Input) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(q2Input, '  also: review\npublish  ');
        q2Input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    } else {
      await fillCustom('  also: review\npublish  ');
    }
    // Streaming message delta + sliding expiresAt + cloned questions refresh while on Q2
    // must NOT reset step or draft.
    //
    // 日本語
    // Q2 を表示中に、ストリーミングのメッセージ差分・expiresAt の延長・複製された questions による
    // 再取得が起きても、設問の位置や下書きをリセットしてはならない。
    const readsBefore = listPending.mock.calls.length;
    currentQuestion = {
      ...currentQuestion,
      expiresAt: currentQuestion.expiresAt + 120_000,
    };
    await act(async () => {
      triggerActionUpdate();
      await flush();
    });
    await vi.waitFor(() =>
      expect(listPending.mock.calls.length).toBeGreaterThan(readsBefore),
    );
    await act(async () => flush());
    expect(
      mocks.messageListProps?.messages.some((message) =>
        message.content.includes('Streamed message delta'),
      ),
    ).toBe(true);
    expect(card().textContent).toContain('2/2 questions');
    expect(
      card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )?.value ?? askOptions()[2]?.textContent,
    ).toBe('  also: review\npublish  ');
    await act(async () => prevQuestion().click());
    // Selecting duplicate-label option 1 on Q1 clears custom text.
    // Q1 で同じラベルを持つ選択肢 1 を選ぶと、自由入力テキストはクリアされる。
    await act(async () => askOptions()[1]!.click());
    expect(card().querySelector('[role="alert"]')).toBeNull();
    expect(submitButton().disabled).toBe(false);

    // Trigger duplicate submit while in flight: fenced to 1 call, canonicalized option order.
    // 送信中に二重送信を発生させる: 呼び出しは 1 回に抑止され、選択肢の順序は正規化される。
    await act(async () => {
      submitButton().click();
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(submitButton().disabled).toBe(true);
    expect(respond.mock.calls[0][1]).toEqual({
      kind: 'question',
      answers: [
        { questionId: 'q1', optionIds: ['q1o2'] },
        {
          questionId: 'q2',
          optionIds: ['q2o1', 'q2o2'],
          text: '  also: review\npublish  ',
        },
      ],
    });
    await act(async () => {
      resolveRespond();
      await flush();
    });

    // Expired question shows role="status" expired notice and disables controls.
    // 期限切れの質問は role="status" の期限切れ通知を表示し、操作を無効にする。
    currentQuestion = {
      ...pendingQuestion(),
      actionId: 'expired-q',
      sessionId: 's2',
      expiresAt: Date.now() - 1,
    };
    respond.mockClear();
    await render('s2');
    await act(async () => flush());
    expect(card().querySelector('[role="status"]')?.textContent).toContain(
      'expired',
    );
    expect(submitButton().disabled).toBe(true);
    expect(askOptions()[0]!.disabled).toBe(true);
    await act(async () => {
      submitButton().click();
      await flush();
    });
    expect(respond).not.toHaveBeenCalled();

    // Live expiry timer flips an open question to expired without a reload;
    // submit-time clock check also blocks submission if wall clock passes expiresAt
    // before the timer fires.
    //
    // 日本語
    // 表示中の質問は、期限到来タイマーによりリロードなしで期限切れに切り替わる。また、タイマーが
    // 発火する前に壁時計が expiresAt を過ぎた場合も、送信時の時刻チェックが送信をブロックする。
    vi.useFakeTimers();
    try {
      const baseNow = Date.now();
      currentQuestion = {
        ...pendingQuestion(),
        actionId: 'clock-jump-q',
        sessionId: 's3',
        expiresAt: baseNow + 60_000,
      };
      await render('s3');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => nextQuestion().click());
      await act(async () => askOptions()[0]!.click());
      expect(submitButton().disabled).toBe(false);
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockReturnValue(currentQuestion.expiresAt + 1);
      await act(async () => {
        submitButton().click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(respond).not.toHaveBeenCalled();
      nowSpy.mockRestore();

      currentQuestion = {
        ...pendingQuestion(),
        actionId: 'live-expiring-q',
        sessionId: 's4',
        expiresAt: Date.now() + 250,
      };
      await render('s4');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(card().querySelector('[role="status"]')).toBeNull();
      expect(askOptions()[0]!.disabled).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(card().querySelector('[role="status"]')?.textContent).toContain(
        'expired',
      );
      expect(askOptions()[0]!.disabled).toBe(true);
      expect(submitButton().disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】トランスクリプトの tool_requested イベントにツール引数（write_file/edit）があれば承認カード内に
  // 表示し、「引数が利用できない」注意書きを出さないこと、aria-describedby が存在しない ID を
  // 参照しないことを検証する。
  it.each([
    ['write_file', { file_path: 'notes.md', content: 'approval-write-body' }],
    [
      'edit',
      {
        file_path: 'notes.md',
        old_string: 'approval-old-body',
        new_string: 'approval-new-body',
      },
    ],
  ])(
    'shows available %s arguments inside the approval card',
    async (toolName, input) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: false, canCancel: false, actions: true },
        }),
      );
      mocks.client.getTranscript.mockResolvedValue({
        events: [
          {
            ...event(1, ''),
            type: 'tool_requested',
            data: { itemId: 'item-1', toolCallId: 'call-1', toolName, input },
          },
        ],
        lastEventId: 1,
      });
      provider = {
        ...provider,
        actions: {
          listPending: vi
            .fn()
            .mockResolvedValue([{ ...pendingAction, toolName }]),
          respond: vi.fn(),
        },
      };

      await render('s1');
      const card = container.querySelector('[data-testid="managed-approval"]')!;
      const shownInput = card.querySelector('pre')?.textContent ?? '';
      for (const value of Object.values(input)) {
        expect(shownInput).toContain(value);
      }
      expect(card.textContent).not.toContain('Tool arguments are unavailable');
      // Without the caveat there is no extra description to point at, and no
      // ARIA IDREF is left dangling.
      //
      // 日本語
      // 注意書きが無ければ参照すべき追加の説明も無く、宙に浮いた（参照先の無い）ARIA IDREF も残らない。
      const describedBy =
        card
          .querySelector('[role="alertdialog"]')!
          .getAttribute('aria-describedby') ?? '';
      const referenced = describedBy.split(' ').filter(Boolean);
      expect(referenced.length).toBeGreaterThan(0);
      for (const id of referenced) {
        expect(document.getElementById(id)).not.toBeNull();
      }
    },
  );

  // 【補足】アクションの inputPreview（入力プレビュー）をトリムやHTML解釈をせずにそのまま表示し、
  // バイト数・切り詰め有無をアクセシブルな通知として各言語で表示することを検証する。
  it.each([
    ['en', false, 'Input preview: 9000 bytes.'],
    ['en', true, 'Input preview truncated. Full input: 9000 bytes.'],
    ['zh-CN', false, '输入预览：9000 字节。'],
    ['zh-CN', true, '输入预览已截断，完整输入共 9000 字节。'],
  ] as const)(
    'shows a literal Action preview and accessible notice (%s, truncated=%s)',
    async (language, truncated, notice) => {
      // Leading space: the card must not trim the preview it renders.
      // 先頭の空白: カードは表示するプレビューをトリムしてはならない。
      const text = ' {"toolName":"run_shell_command","input":{"command":"<b>😀';
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: false, canCancel: false, actions: true },
        }),
      );
      provider = {
        ...provider,
        actions: {
          listPending: vi.fn().mockResolvedValue([
            {
              ...pendingAction,
              toolName: 'run_shell_command',
              inputPreview: { text, truncated, byteLength: 9000 },
            },
          ]),
          respond: vi.fn(),
        },
      };
      await render('s1', language);
      const card = container.querySelector('[data-testid="managed-approval"]')!;
      expect(card.querySelector('pre')?.textContent).toBe(text);
      expect(card.querySelector('pre b')).toBeNull();
      expect(card.textContent).toContain(notice);
      expect(card.textContent).not.toContain('Tool arguments are unavailable');
      const status = card.querySelector('p[role="status"]')!;
      expect(status.textContent).toBe(notice);
      expect(
        card
          .querySelector('[role="alertdialog"]')!
          .getAttribute('aria-describedby')
          ?.split(' '),
      ).toContain(status.id);
      expect(document.getElementById(status.id)).toBe(status);
    },
  );

  // 【補足】保留アクション一覧の取得が 503 で失敗したらアラートと「再読み込み」ボタンを出し、
  // 押すと再取得して承認カードを表示し、アラートが消えることを検証する。
  it('offers a direct retry when pending approvals could not be loaded', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const listPending = vi
      .fn()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(503, 'unavailable', 'Busy'),
      )
      .mockResolvedValue([pendingAction]);
    const respond = vi.fn();
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Pending requests could not be loaded',
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry loading requests',
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.click();
      await flush();
    });
    expect(listPending).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】一度読み込めた後のバックグラウンド再取得（action_updated イベント起因）が失敗した場合は、
  // 「読み込めなかった」ではなく「更新できなかった」と表示し、表示中のカードは残すことを検証する。
  it('names a failed background re-read as a refresh while the loaded card stays', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [event(1, 'Persisted answer')],
      lastEventId: 1,
    });
    // The transcript reports an approval change, which re-reads the list. The
    // report is held back until the first read has landed, so the re-read is
    // what is being observed rather than the initial load.
    //
    // 日本語
    // トランスクリプトが承認の変化を報告すると一覧を再取得する。最初の読み込みが完了するまで
    // 報告を保留するので、観測対象は初回ロードではなく再取得になる。
    let report: (() => void) | undefined;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield {
        ...event(2, ''),
        type: 'action_updated',
        data: { actionId: 'tool_approval_1', state: 'requested' },
      };
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pendingAction])
      // A Session deleted while the tab is open: the re-read can never succeed.
      // タブを開いている間にセッションが削除された: 再取得は決して成功しない。
      .mockRejectedValue(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      );
    provider = { ...provider, actions: { listPending, respond: vi.fn() } };

    await render('s1');
    await act(async () => flush());
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(listPending).toHaveBeenCalledTimes(1);

    await act(async () => {
      report?.();
      await flush();
    });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    // The approvals were loaded and one is on screen; only the refresh failed.
    // 承認は読み込み済みで 1 件が画面に出ている。失敗したのは更新だけである。
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    const alert = container.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alert).toContain('Pending requests could not be refreshed');
    expect(alert).not.toContain('could not be loaded');
  });

  // 【補足】閲覧者が役割ベースの承認に回答して 403（action_forbidden）を受けたら、所有者/オペレーター
  // のみ回答可能と説明し、以後のクリックで 403 を繰り返し送らないようボタンを無効化することを検証する。
  it('explains that a reader cannot answer a role-based approval', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = {
      ...provider,
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond,
      },
    };
    await render('s1');
    const allow = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    // The refusal is final for this viewer, so the card stops offering the
    // answer instead of sending one 403 per click.
    //
    // 日本語
    // この拒否はこの閲覧者にとって確定的なので、クリックのたびに 403 を送る代わりに、カードは回答の
    // 提示をやめる。
    expect(allow().disabled).toBe(true);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(1);
  });

  // 【補足】役割ベースの拒否で無効化された後も「再読み込み」操作で再確認でき、ページ表示中に
  // 権限が付与されれば再び回答できることを検証する。
  it('re-probes a role-based refusal through the check-again affordance', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = {
      ...provider,
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond,
      },
    };
    await render('s1');
    const allow = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(allow().disabled).toBe(true);
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert?.textContent).toContain(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    // The latched refusal got its own re-probe affordance, rendered with no
    // `loadError` in play, so a grant raised while the page is open can stick.
    //
    // 日本語
    // 保持（latch）された拒否には専用の再確認操作があり、loadError が無い状態でも表示される。
    // そのため、ページを開いている間に付与された権限が反映される。
    const again = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Retry loading requests'),
    ) as HTMLButtonElement;
    expect(again).toBeTruthy();
    await act(async () => {
      again.click();
      await flush();
    });
    expect(allow().disabled).toBe(false);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  // 【補足】役割ベースの拒否は「閲覧者とセッション」についての事実なので、同じセッションの次の承認も
  // 回答不可のままにし、理由を role="status" と aria-describedby で伝え続けることを検証する。
  it('keeps the next approval of the same Session unanswerable after a role-based refusal', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const second = {
      ...pendingAction,
      actionId: 'tool_approval_2',
      functionCallId: 'call-2',
    };
    // A transcript report of an approval change is what re-reads the list;
    // hold it back until the first read has landed.
    //
    // 日本語
    // 承認の変化を知らせるトランスクリプトの報告が一覧の再取得を引き起こす。最初の読み込みが完了するまで
    // それを保留する。
    let report: (() => void) | undefined;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield {
        ...event(3, ''),
        type: 'action_updated',
        data: { actionId: 'tool_approval_2', state: 'requested' },
      };
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pendingAction])
      .mockResolvedValue([second]);
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = { ...provider, actions: { listPending, respond } };

    await render('s1');
    await act(async () => flush());
    expect(listPending).toHaveBeenCalledTimes(1);
    const allow = () =>
      Array.from(
        container.querySelectorAll('[data-testid="managed-approval"] button'),
      ).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    expect(allow().disabled).toBe(true);

    // The refused Action left and the next one arrived: the refusal is a fact
    // about the viewer and the Session, so the new card is just as dead
    // instead of offering one more guaranteed 403.
    //
    // 日本語
    // 拒否されたアクションが消え、次のアクションが届いた: 拒否は閲覧者とセッションについての事実なので、
    // 確実に 403 になる回答をもう一度提示するのではなく、新しいカードも同様に操作不能にする。
    await act(async () => {
      report?.();
      await flush();
    });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(
      container.querySelector('[data-testid="message-list-pending-approval"]')
        ?.textContent,
    ).toContain('tool_approval_2');
    expect(allow().disabled).toBe(true);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(1);
    // The per-Action alert left with the Action it described, but a dead card
    // with no stated reason is indistinguishable from a stuck one — and the
    // disabled options also drop out of sequential focus navigation — so the
    // latch keeps the reason on screen. It is a status line, not a second
    // alert, because it restates what the viewer was already told.
    //
    // 日本語
    // アクション単位のアラートは説明対象のアクションと一緒に消えたが、理由の無い操作不能カードは
    // 固まったカードと見分けがつかない（しかも無効化された選択肢は順次フォーカス移動からも外れる）。
    // そのため latch が理由を画面に残す。閲覧者が既に伝えられた内容の再掲なので、2 つ目のアラートでは
    // なく status 行にする。
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('[role="status"]')).map(
        (node) => node.textContent,
      ),
    ).toContain(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    // On screen is not enough: the reason is a sibling of the dialog, and a
    // polite region that mounts with its text already in place announces
    // nothing, so the dialog's own description is what carries the cause to a
    // screen-reader user. Widening it must not drop the arguments caveat.
    //
    // 日本語
    // 画面に出ているだけでは不十分: 理由はダイアログの兄弟要素であり、テキストが最初から入った状態で
    // マウントされた polite 領域は何も読み上げない。したがって原因をスクリーンリーダー利用者に
    // 届けるのはダイアログ自身の説明（aria-describedby）である。これを広げても引数に関する注意書きを
    // 落としてはならない。
    const card = container.querySelector('[data-testid="managed-approval"]')!;
    const described = (
      card
        .querySelector('[role="alertdialog"]')!
        .getAttribute('aria-describedby') ?? ''
    )
      .split(' ')
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' | ');
    expect(described).toContain(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    expect(described).toContain('Tool arguments are unavailable');
  });

  // 【補足】拒否されたアクションが解決され、残りの承認が無くなったら、拒否理由の説明も消すことを検証する。
  it('stops explaining a role-based refusal once the Session has no approval left', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    // A transcript report of an approval change is what re-reads the list;
    // hold it back until the first read has landed.
    //
    // 日本語
    // 承認の変化を知らせるトランスクリプトの報告が一覧の再取得を引き起こす。最初の読み込みが完了するまで
    // それを保留する。
    let report: (() => void) | undefined;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield {
        ...event(3, ''),
        type: 'action_updated',
        data: { actionId: 'tool_approval_1', state: 'resolved' },
      };
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pendingAction])
      .mockResolvedValue([]);
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = { ...provider, actions: { listPending, respond } };
    const refusal =
      "Only the Session's owner or a Workspace operator can answer this approval.";

    await render('s1');
    await act(async () => flush());
    const allow = () =>
      Array.from(
        container.querySelectorAll('[data-testid="managed-approval"] button'),
      ).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.textContent).toContain(refusal);

    // The refused Action leaves and nothing replaces it. The latch outlives it,
    // but the reason describes a card, so it leaves with the last one instead
    // of explaining an approval that is not on screen.
    //
    // 日本語
    // 拒否されたアクションが消え、代わりのものは来ない。latch 自体は残るが、理由はカードについての説明なので、
    // 画面に無い承認を説明し続けるのではなく、最後のカードと一緒に消える。
    await act(async () => {
      report?.();
      await flush();
    });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain(refusal);
  });

  // 【補足】エラーコード付きでも再試行可能な失敗（503）は確定的な拒否とみなさず、回答ボタンを
  // 有効なまま再試行できることを検証する。
  it('keeps a coded but retryable answer failure answerable', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    // Every HTTP failure the Managed client builds carries a string code, so
    // carrying a code is not what marks a refusal final: only the
    // role-based refusal is.
    //
    // 日本語
    // Managed クライアントが生成する HTTP 失敗はすべて文字列のコードを持つので、コードの有無で拒否が
    // 確定的かどうかは決まらない: 確定的なのは役割ベースの拒否だけである。
    const respond = vi
      .fn()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(503, 'unavailable', 'Busy'),
      )
      .mockResolvedValue(undefined);
    provider = {
      ...provider,
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond,
      },
    };
    await render('s1');
    const allow = () =>
      Array.from(
        container.querySelectorAll('[data-testid="managed-approval"] button'),
      ).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'The approval answer could not be confirmed. Retry the same option or refresh to check its status.',
    );
    expect(allow().disabled).toBe(false);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  // 【補足】セッションに actions 機能が無ければ、保留アクションを取得しないことを検証する。
  it('does not read approvals for a Session without the actions capability', async () => {
    const listPending = vi.fn().mockResolvedValue([]);
    provider = {
      ...provider,
      actions: { listPending, respond: vi.fn() },
    };

    await render('s1');

    expect(listPending).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
  });

  // 【補足】成果物（Outputs）ボタンは capabilities.artifacts が有効な場合のみ表示され、押したときに
  // 初めて成果物一覧を取得する（成果物イベントが無くても発見できる）こと、内容の範囲読み込みは
  // しないことを検証する。
  it('gates result transport on the server capability and can discover output without its event', async () => {
    const listArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    provider = {
      ...provider,
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts,
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    await render('s1');
    expect(
      [...container.querySelectorAll('button')].some(
        (node) => node.textContent === 'Outputs',
      ),
    ).toBe(false);
    expect(listArtifacts).not.toHaveBeenCalled();
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, artifacts: true },
      }),
    );
    await render(undefined);
    await render('s1');
    const button = [...container.querySelectorAll('button')].find(
      (node) => node.textContent === 'Outputs',
    );
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
      await flush();
    });
    expect(listArtifacts).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ limit: 50, signal: expect.any(AbortSignal) }),
    );
    expect(provider.toolResults!.readRange).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペースグループの見出しから成果物ライブラリを開くと、そのワークスペースの成果物一覧を
  // 取得してダイアログを表示し、Close で閉じられることを検証する。
  it('opens the workspace artifact library from the workspace group header', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.listSessions.mockResolvedValue({ sessions: [bound] });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot);
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    expect(entry).toBeTruthy();
    expect(listWorkspaceArtifacts).not.toHaveBeenCalled();
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(listWorkspaceArtifacts).toHaveBeenCalledWith(
      'ws-a',
      expect.objectContaining({ limit: 50, signal: expect.any(AbortSignal) }),
    );
    expect(document.body.textContent).toContain('Artifact library · Project');
    const close = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === 'Close',
    );
    expect(close).toBeTruthy();
    await act(async () => {
      close!.click();
      await flush();
    });
    expect(document.body.textContent).not.toContain(
      'Artifact library · Project',
    );
  });

  // 【補足】非対話時は成果物ライブラリの入口を隠して取得もせず、対話に戻ると入口が現れる
  // （自動では開かない）ことを検証する。
  it('hides the artifact library entry while the page is not interactive', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.listSessions.mockResolvedValue({ sessions: [bound] });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot, false);
    expect(
      slot.querySelector('button[aria-label="Artifact library: Project"]'),
    ).toBeNull();
    expect(listWorkspaceArtifacts).not.toHaveBeenCalled();
    await render('s1', 'en', provider, slot, true);
    expect(document.body.textContent).not.toContain(
      'Artifact library · Project',
    );
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    expect(entry).toBeTruthy();
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(document.body.textContent).toContain('Artifact library · Project');
  });

  // 【補足】成果物ライブラリを開いたままナビゲーションで別セッションを選んでも、ダイアログは閉じず
  // 再取得もしないこと（ライブラリはワークスペース単位でセッションに依存しない）を検証する。
  it('keeps the workspace library open across session selection', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = (id: string) =>
      summary(id, {
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
        capabilities: { canSend: true, canCancel: false, artifacts: true },
      });
    mocks.client.getSession.mockResolvedValue(bound('s1'));
    mocks.client.listSessions.mockResolvedValue({
      sessions: [bound('s1'), bound('s2')],
    });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot);
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(document.body.textContent).toContain('Artifact library · Project');
    expect(listWorkspaceArtifacts).toHaveBeenCalledTimes(1);
    const sessionRow = slot.querySelector<HTMLElement>(
      '[data-managed-session-id="s2"]',
    );
    expect(sessionRow).toBeTruthy();
    await act(async () => {
      sessionRow!.click();
      await flush();
    });
    expect(onSelect).toHaveBeenCalledWith('s2', 'ws-a');
    // Feed the selection back into the page: the content is keyed by
    // provider identity alone, so this re-render changes sessionId without
    // remounting — only a sessionId-sensitive clear would close the dialog.
    //
    // 日本語
    // 選択結果をページへ戻す: 内容は provider の同一性だけをキーにしているので、この再描画は
    // 再マウントせずに sessionId だけを変える。ダイアログが閉じるとすれば sessionId に反応するクリア
    // 処理だけである。
    mocks.client.getSession.mockImplementation(async (id: string) =>
      id === 's2' ? bound('s2') : bound('s1'),
    );
    await render('s2', 'en', provider, slot);
    expect(document.body.textContent).toContain('Artifact library · Project');
    expect(listWorkspaceArtifacts).toHaveBeenCalledTimes(1);
  });

  // 【補足】provider オブジェクトが差し替わったら（storageKey が同じでも）成果物ライブラリを閉じる
  // ことを検証する。
  it('clears the workspace library when the provider identity changes', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.listSessions.mockResolvedValue({ sessions: [bound] });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot);
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(document.body.textContent).toContain('Artifact library · Project');
    // A fresh provider object with the SAME storageKey: the content key does
    // not remount, so only the [provider] effect can clear the dialog.
    //
    // 日本語
    // storageKey が同じ新しい provider オブジェクト: コンテンツのキーは変わらず再マウントされないので、
    // ダイアログを閉じられるのは [provider] を依存に持つ effect だけである。
    const otherProvider = { ...provider };
    await render('s1', 'en', otherProvider, slot);
    expect(document.body.textContent).not.toContain(
      'Artifact library · Project',
    );
  });

  // 【補足】成果物ライブラリの行タイトルを、アクティブ一覧に無いセッションでもアーカイブ一覧から
  // 解決して表示（短縮 ID にフォールバックしない）することを検証する。
  it('resolves library row titles beyond the loaded session list', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    // The artifact fixture belongs to session-1, which only the archived
    // list knows: the active list is empty and no session is open, so the
    // page list alone would fall back to the shortened id.
    //
    // 日本語
    // 成果物フィクスチャは session-1 に属し、それを知っているのはアーカイブ一覧だけである: アクティブ一覧は
    // 空で開いているセッションも無いので、ページの一覧だけでは短縮 ID にフォールバックしてしまう。
    const archived = summary('session-1', {
      lifecycleStatus: 'archived',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    mocks.client.listSessions.mockImplementation(
      async (options: { archiveState?: string }) => ({
        sessions: options.archiveState === 'archived' ? [archived] : [],
      }),
    );
    provider = {
      ...provider,
      lifecycle: { submit: vi.fn(), unarchive: vi.fn(), query: vi.fn() },
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    const archiveSlot = document.createElement('aside');
    container.appendChild(archiveSlot);
    await render(undefined, 'en', provider, slot, true, {
      archivedNavigationTarget: archiveSlot,
    });
    expect(archiveSlot.textContent).toContain('Task session-1');
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    await act(async () => {
      entry!.click();
      await flush();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Artifact library · Project');
    const row = dialog?.querySelector('button[aria-pressed]');
    expect(row?.textContent).toContain('Task session-1');
    expect(row?.textContent).not.toContain('Session session-');
  });

  // 【補足】明示的に渡された Java 版 provider だけで動作し、ローカルデーモン（useWorkspace）や
  // workspaceCwd 指定を使わないことを検証する。
  it('uses an explicit Java provider without daemon Managed capabilities', async () => {
    const listSessions = vi.fn().mockResolvedValue({
      sessions: [summary('java-session')],
    });
    const provider: ManagedAgentProvider = {
      storageKey: 'https://java.example/agent',
      canCancel: true,
      listSessions,
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    };

    await render(undefined, 'en', provider);

    expect(container.textContent).toContain('Task java-session');
    expect(listSessions.mock.calls[0][0]).not.toHaveProperty('workspaceCwd');
    expect(mocks.useWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
  });

  // 【補足】送信権限の無い空のバインド済みセッションは、ワークスペース情報と「送信できない」旨を
  // 表示し、進捗表示や入力欄は出さないことを検証する。
  it('shows an existing empty bound Session without execution controls', async () => {
    const bound = summary('bound', {
      activeTurnId: undefined,
      phase: 'created',
      runtimeReady: false,
      runtimeState: 'unknown',
      workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      capabilities: { canSend: false, canCancel: false },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('bound');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('ws-a');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('services/api');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('You cannot send messages in this Session');
    expect(container.querySelector('[data-managed-progress]')).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).not.toContain('Preparing environment');
  });

  // 【補足】ホーム配置ではワークスペースのメタデータ行を表示しないことを検証する。
  it('omits the bound Workspace metadata row in the home layout', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      }),
    );
    const target = document.createElement('div');
    document.body.appendChild(target);
    try {
      await render('bound', 'en', provider, target);
      expect(
        container.querySelector('[data-managed-workspace-binding]'),
      ).toBeNull();
    } finally {
      target.remove();
    }
  });

  // 【補足】単独配置ではラベル付きのワークスペース行（折りたたみなし）を表示することを検証する。
  it('keeps the labeled Workspace lines in the standalone layout', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      }),
    );
    await render('bound');
    const binding = container.querySelector('[data-managed-workspace-binding]');
    expect(binding?.textContent).toContain('Bound Workspace');
    expect(binding?.textContent).toContain('Relative directory');
    expect(binding?.textContent).toContain('ws-a');
    expect(binding?.textContent).toContain('services/api');
    expect(binding?.querySelector('summary')).toBeNull();
  });

  // 【補足】作成者は workspaceTurns 権限でバインド済みセッションに後続ターンを送れることを検証する。
  it('lets the creator send a later Turn to a bound Session', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        activeTurnId: undefined,
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
        capabilities: { canSend: true, canCancel: false, workspaceTurns: true },
      }),
    );
    mocks.client.submitPrompt.mockResolvedValue({
      sessionId: 'bound',
      turnId: 'p2',
    });
    await render('bound');

    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('ws-a');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).not.toContain('You cannot send messages in this Session');
    expect(container.querySelector('textarea')).not.toBeNull();
    await input('Run it again');
    await click('Send');

    expect(mocks.client.submitPrompt).toHaveBeenCalledWith(
      'bound',
      { text: 'Run it again' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  // 【補足】workspaceTurns の有無にかかわらず、実行中ターンを「Cancel turn」でキャンセルできることを検証する。
  it.each([true, false])(
    'lets the creator cancel a running bound Turn when workspaceTurns is %s',
    async (workspaceTurns) => {
      mocks.client.getSession.mockResolvedValue(
        summary('bound', {
          phase: 'tool_running',
          workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
          capabilities: {
            canSend: false,
            canCancel: true,
            ...(workspaceTurns ? { workspaceTurns: true } : {}),
          },
        }),
      );
      await render('bound');

      // Without workspaceTurns the composer stays hidden, but Cancel does not.
      // workspaceTurns が無ければ入力欄は隠れたままだが、キャンセルボタンは隠れない。
      expect(container.querySelector('textarea') !== null).toBe(workspaceTurns);
      await click('Cancel turn');

      expect(mocks.client.cancel).toHaveBeenCalledWith(
        'bound',
        'p1',
        expect.objectContaining({ clientId: expect.any(String) }),
      );
    },
  );

  // 【補足】以下はテスト用ヘルパー群。messageErrors/messageErrorTexts は MessageList モックが受け取った
  // メッセージからエラー種別のシステムメッセージを抽出する。Extract<Message, {...}> は
  // ユニオン型から条件に合う型だけを取り出す TypeScript のユーティリティ型で、戻り値の
  // `message is ...` は型ガード（Java の instanceof による絞り込みに近い）。
  function messageErrors() {
    expect(mocks.messageListProps).toBeDefined();
    return mocks.messageListProps!.messages.filter(
      (message): message is Extract<Message, { role: 'system' }> =>
        message.role === 'system' && message.variant === 'error',
    );
  }

  function messageErrorTexts() {
    return messageErrors().map((message) => message.content);
  }

  // 【補足】再試行可能なエラーが表示されていることを確認してから、MessageList の再試行クリックを模擬する。
  async function retryMessage() {
    expect(mocks.messageListProps?.showRetryHint).toBe(true);
    expect(messageErrors().some((message) => message.retryable)).toBe(true);
    expect(mocks.messageListProps?.onRetryClick).toEqual(expect.any(Function));
    await act(async () => {
      mocks.messageListProps!.onRetryClick!();
      await flush();
    });
  }

  // 【補足】表示テキストが一致するボタンを探してクリックする。関数宣言は巻き上げ（hoisting）されるため、
  // これより前に書かれたテストからも呼べる。
  async function click(label: string) {
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  // 【補足】入力欄（textarea）に React が検知できる形で値を設定する。
  async function input(text: string) {
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  // 【補足】セッションを開くと永続化済みトランスクリプト（最大 100 件）を表示し、その最終イベント ID
  // （watermark）以降から SSE を購読すること、ランタイムの作成・復元や送信はしないことを検証する。
  it('opens durable history without creating or restoring a Runtime and subscribes after its watermark', async () => {
    await render('s1');
    expect(container.textContent).toContain('Persisted answer');
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ lastEventId: 2 }),
    );
    expect(mocks.client.getTranscript).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ limit: 100 }),
    );
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】会話が空のときだけ標準のウェルカム表示を出すことを検証する。
  it.each([true, false])(
    'shows the standard welcome only for an empty conversation (empty=%s)',
    async (empty) => {
      if (empty)
        mocks.client.getTranscript.mockResolvedValue({
          events: [],
          lastEventId: 0,
        });
      await render('s1');
      expect(container.textContent?.includes('Welcome to')).toBe(empty);
    },
  );

  // 【補足】カスタマイズ alignManagedChatWithHost が有効なら、入力欄のプレースホルダーを通常会話と
  // 同じ文言にし、Managed 固有の能力説明文（モデル固定・承認ポリシー変更不可）を表示しないことを検証する。
  it('aligns managed composer copy with the host when asked', async () => {
    const observation = {
      modelId: 'actual-model',
      inputTokens: 250,
      contextWindowSize: 1000,
      observedAt: 12,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        agentId: 'agent-a',
        modelContext: observation,
        approvalMode: 'default',
        capabilities: { canSend: false, canCancel: false },
      }),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    // Baseline: without the flag the hints render, so the suppression below is
    // what removes them — not an empty fixture.
    //
    // 日本語
    // 基準: フラグが無ければ説明文が表示される。したがって下で消えるのは抑制のためであり、
    // フィクスチャが空だからではない。
    await render('s1', 'en', provider, null, true, {}, {});
    const label = container
      .querySelector('textarea')
      ?.getAttribute('aria-label');
    expect(label).toContain('Message the managed agent');
    expect(container.textContent).toContain('model is fixed');
    expect(container.textContent).toContain(
      'does not support changing its approval policy',
    );

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
      },
    );
    // 与普通会话同一个 placeholder（idle 态默认），不再是 managed 专属文案
    // （中国語コメントの訳）通常会話と同じプレースホルダー（idle 状態の既定値）で、Managed 専用の文言ではなくなる。
    const alignedLabel = container
      .querySelector('textarea')
      ?.getAttribute('aria-label');
    expect(alignedLabel).not.toContain('Message the managed agent');
    expect(alignedLabel).toContain('Type a message');
    // 能力解释文案按宿主口径不渲染（控件仍由 capabilities 静默禁用）
    // （中国語コメントの訳）能力の説明文はホスト側の方針に合わせて描画しない（操作は capabilities によって黙って無効化される）。
    expect(container.textContent).not.toContain('model is fixed');
    expect(container.textContent).not.toContain(
      'does not support changing its approval policy',
    );
  });

  // 【補足】実行中のプレースホルダーもホスト基準に揃え、ホストが composerPlaceholders で上書きした
  // 文言を優先することを検証する。
  it('aligns the running-state placeholder and honors host overrides', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { phase: 'running' }),
    );
    // Queue support decides whether a running turn can promise the
    // "processing" copy; without it the page resolves the idle copy instead.
    //
    // 日本語
    // キュー対応の有無で、実行中ターンが「処理中」の文言を約束できるかが決まる。対応が無ければ、
    // ページは代わりに idle の文言を採用する。
    provider.userMessages = {
      query: vi.fn(async () => ({ paused: false, messages: [] })),
      command: vi.fn(),
    } as never;
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
        composerPlaceholders: {
          idle: 'Ask about this repo',
          processing: 'Working on it…',
        },
      },
    );
    // 宿主 override 优先于默认对齐文案；运行态也走同一解析，不停留在队列提示。
    // （中国語コメントの訳）ホストの上書きは既定の揃えた文言より優先される。実行中も同じ解決処理を通り、キューの案内文に留まらない。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Working on it…');

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      { alignManagedChatWithHost: true },
    );
    // 无 override 的运行态：与普通会话同一个 processing 文案，而不是托管队列提示。
    // （中国語コメントの訳）上書きが無い実行中状態: 通常会話と同じ processing の文言であり、Managed のキュー案内文ではない。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toContain('Processing. New messages will be queued.');
  });

  // 【補足】キュー API が無くても、実行中ターンではホストの processing 上書き文言を使うことを検証する。
  it('resolves the host override as processing for a running turn without the queue API', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { phase: 'running' }),
    );
    // No userMessages provider: supported stays false while the turn runs.
    // The override must classify the state exactly like the fallback does.
    //
    // 日本語
    // userMessages provider が無い: ターン実行中も supported は false のまま。上書きは、フォールバックと
    // 全く同じように状態を分類しなければならない。
    provider.userMessages = undefined as never;
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
        composerPlaceholders: {
          idle: 'Ask about this repo',
          processing: 'Working on it…',
        },
      },
    );
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Working on it…');
  });

  // 【補足】キュー API も上書きも無い場合は、キューに入るという文言を出さないことを検証する。
  it('does not promise queueing without the queue API when no override is set', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { phase: 'running' }),
    );
    // Without the user-messages API submit() sends a fresh prompt, so the
    // aligned default must not render the queueing copy.
    //
    // 日本語
    // user-messages API が無いと submit() は新しいプロンプトとして送るので、揃えた既定値は
    // キューイングの文言を描画してはならない。
    provider.userMessages = undefined as never;
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      { alignManagedChatWithHost: true },
    );
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Message the managed agent');
  });

  // 【補足】customization.showManagedSessionHeader=false のとき、ヘッダー自体は残しつつ、セッションの
  // 識別情報（タイトル・ワークスペースアイコン・フェーズバッジ）を表示しないことを検証する。
  it('hides the managed session header when the host already shows identity', async () => {
    const target = document.createElement('div');
    // Default: the header row carries the session identity.
    // 既定: ヘッダー行にセッションの識別情報が表示される。
    await render('s1', 'en', provider, target);
    expect(container.textContent).toContain('Task s1');
    // Host-provided identity: no second header row.
    // ホストが識別情報を表示する場合: 2 つ目のヘッダー行は出さない。
    await render(
      's1',
      'en',
      provider,
      target,
      true,
      {},
      {
        showManagedSessionHeader: false,
      },
    );
    expect(container.textContent).not.toContain('Task s1');
    // Hiding the identity must not unmount the header itself: its action
    // cluster and panel toggles are the only surfaces that carry them.
    //
    // 日本語
    // 識別情報を隠しても、ヘッダー自体をアンマウントしてはならない: アクション群とパネル切替ボタンを
    // 載せているのはヘッダーだけだからである。
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header).not.toBeNull();
    // The option hides all three identity surfaces, not only the title:
    // the workspace icon and the phase badge go with it.
    //
    // 日本語
    // このオプションはタイトルだけでなく 3 つの識別表示すべてを隠す: ワークスペースアイコンと
    // フェーズバッジも一緒に消える。
    expect(
      header?.querySelector('[data-testid="chat-header-workspace"]'),
    ).toBeNull();
    expect(header?.textContent).not.toContain('Completed');
  });

  // 【補足】カスタマイズ無しの既定では Managed 固有のプレースホルダー文言を使い続ける（単独ページの
  // 見た目を変えない）ことを検証する。
  it('keeps managed copy by default so the standalone page is unchanged', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('s1', 'en', provider, null, true, {}, {});
    // placeholder 落在 textarea 的 aria-label（ChatEditor 的可访问性口径）
    // （中国語コメントの訳）プレースホルダーは textarea の aria-label に反映される（ChatEditor のアクセシビリティ上の扱い）。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toContain('Message the managed agent');
  });

  // 【補足】customization の renderWelcomeHeader/renderWelcomeFooter が与えられたら、実際のセッション値
  // （cwd・承認モード）を渡して呼び出し、組み込みのウェルカム文言を出さないことを検証する。
  it('renders the host welcome header when customization provides one', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        approvalMode: 'yolo',
        workspace: {
          workspaceId: 'ws-a',
          cwdRelative: 'services/api',
          state: 'ready',
          contextRevision: 1,
        },
      }),
    );
    const renderWelcomeHeader = vi.fn(() => <div>HOST-WELCOME</div>);
    const renderWelcomeFooter = vi.fn(() => <div>HOST-WELCOME-FOOTER</div>);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        renderWelcomeHeader,
        renderWelcomeFooter,
      },
    );
    expect(renderWelcomeHeader).toHaveBeenCalled();
    // Host renderers get real session values, not literal placeholders.
    // ホストのレンダラーには、文字通りのプレースホルダーではなく実際のセッションの値が渡される。
    expect(renderWelcomeHeader).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: 'services/api',
        currentMode: 'yolo',
      }),
    );
    expect(container.textContent).toContain('HOST-WELCOME');
    // The footer slot pairs with the header on the empty state, like App.
    // フッタースロットは App と同様、空状態でヘッダーと対になって表示される。
    expect(renderWelcomeFooter).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: 'services/api' }),
    );
    expect(container.textContent).toContain('HOST-WELCOME-FOOTER');
    // 宿主接管后不再叠加内置欢迎文案。
    // （中国語コメントの訳）ホストが引き継いだ後は、組み込みのウェルカム文言を重ねて表示しない。
    expect(container.textContent).not.toContain('Welcome to');
  });

  // 【補足】ワークスペースバインドのセッション作成画面にもホストのカスタマイズ（ウェルカムヘッダー・
  // 文言の揃え）が伝わることを検証する。
  it('passes host customization through to the workspace-binding creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createSession: vi.fn(async () => ({ sessionId: 's-created' }) as never),
    };
    const renderWelcomeHeader = vi.fn(() => <div>HOST-CREATION-WELCOME</div>);
    await render(
      undefined,
      'en',
      provider,
      null,
      true,
      {},
      {
        renderWelcomeHeader,
        alignManagedChatWithHost: true,
      },
    );
    expect(renderWelcomeHeader).toHaveBeenCalled();
    expect(container.textContent).toContain('HOST-CREATION-WELCOME');
    expect(container.textContent).not.toContain('Welcome to');
    // The aligned composer copy reaches the creation screen too: with no host
    // override it falls back to the ordinary placeholder, same as App.
    //
    // 日本語
    // 揃えた入力欄の文言は作成画面にも届く: ホストの上書きが無ければ、App と同じく通常の
    // プレースホルダーにフォールバックする。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toContain('Type a message');
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).not.toContain('Message the managed agent');
  });

  // 【補足】作成画面でもホストのウェルカムフッターがヘッダーと対で表示され、現在のモデル等が渡されることを
  // 検証する。
  it('pairs the host welcome footer with the header on the creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createSession: vi.fn(async () => ({ sessionId: 's-created' }) as never),
    };
    const renderWelcomeHeader = vi.fn(() => <div>HOST-CREATION-WELCOME</div>);
    const renderWelcomeFooter = vi.fn(() => (
      <div>HOST-CREATION-WELCOME-FOOTER</div>
    ));
    await render(
      undefined,
      'en',
      provider,
      null,
      true,
      {},
      {
        renderWelcomeHeader,
        renderWelcomeFooter,
      },
    );
    expect(renderWelcomeHeader).toHaveBeenCalled();
    expect(renderWelcomeFooter).toHaveBeenCalledWith(
      expect.objectContaining({ currentModel: 'agent-a' }),
    );
    expect(container.textContent).toContain('HOST-CREATION-WELCOME');
    expect(container.textContent).toContain('HOST-CREATION-WELCOME-FOOTER');
  });

  // 【補足】作成画面でもホストの composerPlaceholders 上書きを使うことを検証する。
  it('uses the host composerPlaceholders override on the creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createSession: vi.fn(async () => ({ sessionId: 's-created' }) as never),
    };
    await render(
      undefined,
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
        composerPlaceholders: { idle: 'Ask about this repo' },
      },
    );
    // 创建屏同样走宿主 override，而不是退回内置默认。
    // （中国語コメントの訳）作成画面も同様にホストの上書きを使い、組み込みの既定値には戻らない。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Ask about this repo');
  });

  // 【補足】揃えた作成画面で上書きが無ければ、通常会話のプレースホルダーを使うことを検証する。
  it('falls back to the ordinary composer placeholder on the aligned creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createSession: vi.fn(async () => ({ sessionId: 's-created' }) as never),
    };
    await render(
      undefined,
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
      },
    );
    // No host override: the aligned creation composer resolves the ordinary
    // placeholder, not the managed-only copy.
    //
    // 日本語
    // ホストの上書きが無い: 揃えた作成画面の入力欄は、Managed 専用の文言ではなく通常のプレースホルダーになる。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Type a message or @ file path');
  });

  // 【補足】保留記録の復元に失敗しても「処理中」表示のままにせず、ただし送信は破棄されるので入力欄は
  // 無効化して見せることを検証する。
  it('clears the restore busy flag when a pending record cannot be restored', async () => {
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(key, '{');
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
      },
    );
    expect(container.textContent).toContain('may already have been submitted');
    // The failed restore must not hold the composer in the processing state.
    // 復元に失敗しても、入力欄を処理中の状態に留めてはならない。
    expect(mocks.editorProps?.placeholderText).toBe(
      'Type a message or @ file path',
    );
    // submit() drops every send in this state, so the composer must read
    // disabled instead of silently discarding input.
    //
    // 日本語
    // この状態では submit() があらゆる送信を捨てるので、入力を黙って破棄するのではなく、入力欄を
    // 無効として見せなければならない。
    expect(mocks.editorProps?.disabled).toBe(true);
  });

  // 【補足】ホストの renderComposerFooter があれば、Managed の「モデル固定/承認ポリシー固定」の
  // 説明文の代わりにそれを表示することを検証する。
  it('renders the host composer footer instead of managed fixed-model hints', async () => {
    const observation = {
      modelId: 'actual-model',
      inputTokens: 250,
      contextWindowSize: 1000,
      observedAt: 12,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        agentId: 'agent-a',
        modelContext: observation,
        approvalMode: 'default',
        capabilities: { canSend: false, canCancel: false },
      }),
    );
    const CustomFooter = vi.fn(() => <div>HOST-FOOTER</div>);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      { renderComposerFooter: CustomFooter },
    );
    expect(CustomFooter).toHaveBeenCalled();
    expect(container.textContent).toContain('HOST-FOOTER');
    // 宿主接管该区域后，托管默认「模型已固定 / 审批策略固定」提示不再叠加。
    // （中国語コメントの訳）ホストがこの領域を引き継いだ後は、Managed 既定の「モデル固定／承認ポリシー固定」の案内を重ねて表示しない。
    expect(container.textContent).not.toContain('model is fixed');
    expect(container.textContent).not.toContain(
      'does not support changing its approval policy',
    );
  });

  // 【補足】ホストのカスタマイズが無ければ組み込みのウェルカム表示を使うことを検証する。
  it('falls back to the built-in welcome header without host customization', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('s1');
    expect(container.textContent).toContain('Welcome to');
  });

  // 【補足】空で失敗したセッションでは、ウェルカム表示の代わりに失敗をシステムエラーメッセージとして
  // メッセージ一覧に出す（別のアラートは出さない）ことを検証する。
  it('replaces the welcome with a system error for an empty failed Session', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        failure: { code: 'runtime_lost', message: 'Runtime lost' },
      }),
    );
    await render('s1');
    expect(messageErrorTexts()).toEqual(['Runtime lost']);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('Welcome to');
  });

  // 【補足】トランスクリプト読み込み中は空状態マーカー（data-managed-empty）を付けないことを検証する。
  it('does not mark a selected Session empty while its transcript is loading', async () => {
    let resolveTranscript!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getTranscript.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionTranscript>((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    try {
      await render('s1', 'en', provider, navigationTarget);
      // The transcript is still in flight: centering here would snap back to a
      // full-height top-aligned list once the history lands.
      //
      // 日本語
      // トランスクリプトはまだ取得中: ここで中央寄せにすると、履歴が届いた時点で全高・上揃えの一覧へ
      // 跳ね戻ってしまう。
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBeNull();
      await act(async () => {
        resolveTranscript({ events: [], lastEventId: 0 });
        await flush();
      });
      expect(container.textContent).toContain('Welcome to');
    } finally {
      navigationTarget.remove();
    }
  });

  // 【補足】ホストモードでは保留記録をセッションごとに分離し、切り替え時に前セッションの通知を消す
  // （記録自体は消さない）ことを検証する。
  it('isolates host pending records per Session and clears notices on a switch', async () => {
    const host = { hostSessionOnly: true };
    const base = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: false,
          canCancel: false,
        },
      }),
    );
    sessionStorage.setItem(
      `${base}:host:s1`,
      JSON.stringify({
        idempotencyKey: 'host-s1',
        sessionId: 's1',
        text: 'Only for session A',
      }),
    );
    await render('s1', 'en', provider, undefined, true, host);
    expect(container.textContent).toContain('not confirmed as submitted');
    expect(container.textContent).not.toContain(
      'Another conversation has an unconfirmed request',
    );

    await render('s2', 'en', provider, undefined, true, host);
    // A per-Session key keeps session A's pending send out of session B
    // entirely; a shared key would disable B behind a foreign-request banner.
    //
    // 日本語
    // セッション単位のキーにより、セッション A の保留送信はセッション B から完全に切り離される。
    // 共有キーだと、B が他会話のリクエストのバナーで無効化されてしまう。
    expect(container.textContent).not.toContain('not confirmed as submitted');
    expect(container.textContent).not.toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(sessionStorage.getItem(`${base}:host:s1`)).not.toBeNull();
  });

  // 【補足】復元した保留記録の workspaceId が文字列でなければ、検証失敗として記録を採用しないことを検証する。
  it('rejects a restored pending record whose workspaceId is not a string', async () => {
    const host = { hostSessionOnly: true };
    const base = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: false,
          canCancel: false,
        },
      }),
    );
    sessionStorage.setItem(
      `${base}:host:s1`,
      JSON.stringify({
        idempotencyKey: 'host-s1',
        sessionId: 's1',
        text: 'Corrupt workspace reference',
        workspaceId: 42,
      }),
    );
    await render('s1', 'en', provider, undefined, true, host);
    // A non-string workspaceId must fail validation like its sibling fields:
    // accepting it would hand a number to the host's workspace selection
    // instead of falling back to the session's own workspace.
    //
    // 日本語
    // 文字列でない workspaceId は、兄弟フィールドと同様に検証で弾かなければならない: 受け入れると、
    // セッション自身のワークスペースにフォールバックする代わりに、ホストのワークスペース選択へ数値を
    // 渡してしまう。
    expect(container.textContent).not.toContain('not confirmed as submitted');
  });

  // 【補足】破棄失敗のエラー通知はセッション A についてのものなので、ホストが別セッションへ
  // 切り替えたら消えることを検証する。
  it('drops a host notice when the host switches to another Session', async () => {
    const host = { hostSessionOnly: true };
    const base = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      `${base}:host:s1`,
      JSON.stringify({ storage: 'indexeddb', pendingId: 'missing' }),
    );
    await render('s1', 'en', provider, undefined, true, host);
    expect(container.textContent).toContain('may already have been submitted');
    vi.spyOn(pendingStorage, 'saveManagedPending').mockResolvedValueOnce(false);
    await click('Discard this request');
    expect(container.textContent).toContain('Could not discard this request.');

    await render('s2', 'en', provider, undefined, true, host);
    // `error` describes session A and no list/detail read depends on sessionId
    // here, so only the switch effect can retire it.
    //
    // 日本語
    // `error` はセッション A についての説明で、ここでは sessionId に依存する一覧/詳細の読み込みも無いため、
    // それを消せるのは切り替え時の effect だけである。
    expect(container.textContent).not.toContain(
      'Could not discard this request.',
    );
  });

  // 【補足】ホーム配置で、メッセージも失敗も無いときだけ空状態マーカーとウェルカムヘッダーを付け、
  // 失敗があればメッセージ一覧にエラーを出してマーカーを外すことを検証する。
  it('marks the managed home conversation as empty only without messages or failure', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    await render(undefined, 'en', provider, navigationTarget);
    expect(
      container
        .querySelector('[data-managed-home]')
        ?.getAttribute('data-managed-empty'),
    ).toBe('true');
    expect(container.querySelector('[data-welcome-header]')).not.toBeNull();
    navigationTarget.remove();

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      id === 's1'
        ? {
            ...summary(id),
            failure: { code: 'runtime_lost', message: 'Runtime lost' },
          }
        : summary(id),
    );
    const failureTarget = document.createElement('nav');
    document.body.appendChild(failureTarget);
    await render('s1', 'en', provider, failureTarget);
    expect(container.textContent).toContain('Runtime lost');
    expect(
      container
        .querySelector('[data-managed-home]')
        ?.getAttribute('data-managed-empty'),
    ).toBeNull();
    // 失败已进入消息流，不再叠加欢迎内容。
    // （中国語コメントの訳）失敗は既にメッセージの流れに入っているので、ウェルカム内容を重ねて表示しない。
    expect(container.querySelector('[data-welcome-header]')).toBeNull();
    expect(messageErrorTexts()).toContain('Runtime lost');
    failureTarget.remove();
  });

  // 【補足】保留記録の復元失敗バナーが出ていても、空のホームとしての空状態マーカーは維持することを検証する。
  it('keeps the empty-state marker when a pending record cannot be restored', async () => {
    sessionStorage.setItem(
      `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}:host:s1`,
      JSON.stringify({ storage: 'indexeddb', pendingId: 'missing' }),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    expect(container.textContent).toContain('may already have been submitted');
    // The failed restore keeps the composer blocked until Discard, but the
    // pane is still an empty home — the marker (and the centring/overflow
    // rule it drives) must not disappear while the banner is up.
    //
    // 日本語
    // 復元に失敗すると Discard されるまで入力欄はブロックされるが、ペインはまだ空のホームである。
    // バナー表示中にマーカー（とそれが制御する中央寄せ/オーバーフローのルール）を消してはならない。
    expect(
      container
        .querySelector('[data-managed-home]')
        ?.getAttribute('data-managed-empty'),
    ).toBe('true');
  });

  // 【補足】保留記録の復元（readManagedPending）が完了するまでは空状態マーカーを付けないことを検証する。
  it('holds the empty-state marker back until the pending restore settles', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    let settle!: (value: unknown) => void;
    const restore = vi
      .spyOn(pendingStorage, 'readManagedPending')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
    try {
      await render('s1', 'en', provider, undefined, true, {
        hostSessionOnly: true,
      });
      // The restore window is not an empty home yet: a pending record may
      // still land and fill the pane.
      //
      // 日本語
      // 復元処理の間はまだ空のホームではない: 保留記録が届いてペインを埋める可能性がある。
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBeNull();
      await act(async () => {
        settle(undefined);
        await flush();
      });
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBe('true');
    } finally {
      restore.mockRestore();
    }
  });

  // 【補足】zh-CN では Managed のラベル・状態が中国語で表示され、英語のフォールバックで上書きされない
  // ことを検証する。
  it('renders Chinese Managed labels and states without English fallback overriding them', async () => {
    await render('s1', 'zh-CN');
    expect(container.querySelector('nav')?.getAttribute('aria-label')).toBe(
      '托管会话',
    );
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('向托管 Agent 发送消息');
    expect(container.textContent).toContain('新建托管任务');
    expect(container.textContent).toContain('执行环境: 已就绪');
    expect(container.textContent).toContain('已完成');
    expect(container.textContent).not.toContain('Completed');
  });

  // 【補足】セッション作成がネットワークエラーで結果不明になった場合、再試行はメッセージ内の操作から
  // 行い、同じ内容・同じ冪等キー（idempotencyKey）・同じ clientId で再送することを検証する
  // （サーバー側で二重作成を防ぐため）。
  it('keeps creation payload, correlation and idempotency key on an uncertain retry', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Do the work');
    await click('Send');
    expect(messageErrorTexts()).toContain('Network failed');
    // Retry lives in the message, not in a box beside the composer; Discard
    // stays reachable because a permanent failure cannot be retried away.
    //
    // 日本語
    // 再試行は入力欄横のボックスではなくメッセージ内にある。恒久的な失敗は再試行では解消できないので、
    // Discard は引き続き操作できる。
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Retry the same request',
      ),
    ).toHaveLength(0);
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Discard this request',
      ),
    ).toBe(true);
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    await retryMessage();
    const [first, retry] = mocks.client.createSession.mock.calls;
    expect(first?.[0]).toEqual({
      text: 'Do the work',
    });
    expect(retry?.[0]).toEqual(first?.[0]);
    expect(retry?.[1].idempotencyKey).toBe(first?.[1].idempotencyKey);
    expect(retry?.[1].clientId).toBe(first?.[1].clientId);
    expect(onSelect).toHaveBeenLastCalledWith('created');
  });

  // 【補足】結果不明の作成リクエストは元のページ（新規作成画面）に紐付いたままで、別セッションを
  // 見ている間は「別の会話に未確認リクエストあり」と表示して送信だけをブロックし、元に戻れば
  // 同じ内容で再試行できることを検証する。
  it('keeps an uncertain create with its original page when viewing another session', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('CHECK_CREATE');
    await click('Send');
    const original = mocks.client.createSession.mock.calls[0];

    await render('s1');
    expect(messageErrorTexts()).toEqual([]);
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(container.textContent).toContain('Retry the same request');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    // A foreign pending blocks submission only: the draft stays editable and
    // the send control is inert until the record is resolved.
    //
    // 日本語
    // 他会話の保留がブロックするのは送信だけ: 下書きは編集可能なままで、記録が解決されるまで
    // 送信操作は効かない。
    await input('Draft while blocked');
    expect(container.querySelector('textarea')?.value).toBe(
      'Draft while blocked',
    );
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Send',
      )?.disabled,
    ).toBe(true);
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    await click('Open the original conversation');
    expect(onSelect).toHaveBeenLastCalledWith(undefined);

    await render();
    await retryMessage();
    expect(mocks.client.createSession.mock.calls[1]).toEqual(original);
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】他セッション（s1）の保留プロンプトを、別セッション（s2）からリセット操作した場合も、
  // まず所有セッションへ移動してから記録を処理することを検証する。
  it('resolves a foreign pending prompt through its owning session', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValue(
      new TypeError('Network failed'),
    );
    await render('s1');
    await input('For session A only');
    await click('Send');
    expect(messageErrorTexts()).toEqual(['Network failed']);

    await click('Task s2Completed');
    await render('s2');
    expect(messageErrorTexts()).toEqual([]);
    // The pending belongs to s1: the foreign session keeps its composer
    // editable but offers the same Reset escapes, which redirect to the owner
    // before acting on the record.
    //
    // 日本語
    // 保留は s1 のもの: 別セッション側は入力欄を編集可能に保つが、同じリセットの逃げ道を提示し、
    // 記録を処理する前に所有セッションへリダイレクトする。
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.textContent === 'Open the original conversation',
      ),
    ).toBe(true);
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.textContent === 'Discard this request',
      ),
    ).toBe(true);
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.textContent === 'Retry the same request',
      ),
    ).toBe(true);
    expect(container.querySelector('textarea')?.disabled).toBe(false);

    // Discarding from the foreign banner navigates first, then lets the owning
    // session restore its own draft.
    //
    // 日本語
    // 他会話のバナーから破棄すると、まず所有セッションへ移動し、そのセッションが自分の下書きを復元する。
    await click('Discard this request');
    expect(onSelect).toHaveBeenLastCalledWith('s1');
    await render('s1');
    await act(async () => {
      await flush();
    });
    expect(messageErrorTexts()).toEqual([]);
    expect(container.querySelector('textarea')?.value).toBe(
      'For session A only',
    );
  });

  // 【補足】別セッションから「同じリクエストを再試行」すると所有セッションへ移動し、そこで元と
  // 全く同じ引数で submitPrompt を再送することを検証する。
  it('retries a foreign pending prompt from its owner with the same request', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('Retry me elsewhere');
    await click('Send');
    expect(messageErrorTexts()).toEqual(['Lost response']);
    const original = mocks.client.submitPrompt.mock.calls[0];

    await render('s2');
    expect(messageErrorTexts()).toEqual([]);
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );
    await click('Retry the same request');
    expect(onSelect).toHaveBeenLastCalledWith('s1');

    await render('s1');
    await act(async () => {
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(2);
    expect(mocks.client.submitPrompt.mock.calls[1]).toEqual(original);
    expect(messageErrorTexts()).toEqual([]);
  });

  // 【補足】sessionStorage に保留記録（未確認の送信）を直接仕込むヘルパー。キーは
  // qwen-managed-pending:<storageKey>:<clientId> 形式。
  function seedPending(record: {
    idempotencyKey: string;
    text: string;
    draftText?: string;
    sessionId?: string;
  }) {
    const clientId = getManagedClientId(provider.storageKey);
    sessionStorage.setItem(
      `qwen-managed-pending:${provider.storageKey}:${clientId}`,
      JSON.stringify(record),
    );
  }

  // 【補足】「Discard this request」ボタンにフォーカスしてからクリックするヘルパー。ボタンが
  // アンマウントされた後のフォーカス移動先を検証するために使う。
  async function focusAndClickDiscard() {
    const discard = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Discard this request',
    );
    expect(discard).toBeDefined();
    discard!.focus();
    await act(async () => {
      discard!.click();
      await flush();
    });
  }

  // 【補足】恒久的に失敗する保留プロンプトを破棄すると、エラーが消え、入力欄が有効化されて下書きが
  // 戻り、フォーカスが入力欄へ移ること、サーバー側で作成済みかもしれないので一覧を再取得すること、
  // 永続化記録も消えて再マウントで復活しないことを検証する。
  it('discards a permanently failing pending prompt and restores the draft', async () => {
    mocks.client.createSession.mockRejectedValue(
      new TypeError('Network failed'),
    );
    await render();
    await input('Do the work');
    await click('Send');
    expect(messageErrorTexts()).toContain('Network failed');
    const textarea = () => container.querySelector('textarea');
    expect(textarea()?.disabled).toBe(true);

    // Retry alone cannot resolve a permanent failure: without this escape the
    // composer stays wedged and the only copy of the draft is unreachable.
    //
    // 日本語
    // 再試行だけでは恒久的な失敗を解消できない: この逃げ道が無いと入力欄は固まったままになり、
    // 下書きの唯一の写しに到達できなくなる。
    await focusAndClickDiscard();
    expect(messageErrorTexts()).toEqual([]);
    expect(textarea()?.disabled).toBe(false);
    expect(textarea()?.value).toBe('Do the work');
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
    // A create that committed server-side before the unconfirmed failure
    // re-surfaces in the session list.
    //
    // 日本語
    // 未確認の失敗の前にサーバー側で確定していた作成は、セッション一覧に再び現れる。
    expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(textarea());

    // The persisted record is gone too: a real remount does not return it.
    // 永続化された記録も消えている: 実際に再マウントしても戻ってこない。
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(messageErrorTexts()).toEqual([]);
  });

  // 【補足】破棄後に編集して送り直した下書きは、新しい冪等キーで送られる（古いリクエストの再試行と
  // みなされない）ことを検証する。
  it('sends the edited draft under a fresh idempotency key after a discard', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Do the work');
    await click('Send');
    const originalKey =
      mocks.client.createSession.mock.calls[0]?.[1].idempotencyKey;

    await click('Discard this request');
    await input('Do the other work');
    await click('Send');

    expect(mocks.client.createSession).toHaveBeenCalledTimes(2);
    expect(mocks.client.createSession.mock.calls[1]?.[0]).toEqual({
      text: 'Do the other work',
    });
    expect(
      mocks.client.createSession.mock.calls[1]?.[1].idempotencyKey,
    ).not.toBe(originalKey);
  });

  // 【補足】再マウント後（メモリ上の状態が消えた後）でも、永続化された保留記録から下書きを復元し、
  // 破棄後も入力欄に残ることを検証する。
  it('restores the draft from storage when a remounted pending prompt is discarded', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Keep this prompt');
    await click('Send');

    // A real remount empties the text state: the composer is fed from the
    // persisted pending record alone.
    //
    // 日本語
    // 実際の再マウントでテキスト状態は空になる: 入力欄は永続化された保留記録だけから供給される。
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');

    await click('Discard this request');
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(messageErrorTexts()).toEqual([]);
  });

  // 【補足】破棄後も入力欄が無効（送信不可）なら、フォーカスを body に落とさずセッション一覧の nav へ
  // 移すことを検証する。
  it('moves focus to the session list when a discard leaves the composer disabled', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, { capabilities: { canSend: false, canCancel: false } }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);

    await focusAndClickDiscard();

    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(container.querySelector('nav'));
  });

  // 【補足】破棄時に読み込み中で入力欄が無効なら一旦 nav にフォーカスし、読み込みが終わって入力欄が
  // 有効になったら入力欄へフォーカスを移す（latch による遅延フォーカス）ことを検証する。
  it('moves focus to the composer once a discard’s loading window ends', async () => {
    let releaseSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          releaseSummary = resolve;
        }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Restore me',
      sessionId: 's1',
    });
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);

    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    await act(async () => {
      releaseSummary(summary('s1'));
      await flush();
    });
    expect(container.querySelector('textarea')?.value).toBe('Restore me');
    expect(document.activeElement).toBe(container.querySelector('textarea'));
  });

  // 【補足】入力欄にフォーカスできない場合でも、常設の視覚的に隠れた status 領域で破棄結果を
  // 読み上げることを検証する。
  it('announces the discard where the composer cannot take focus', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, { capabilities: { canSend: false, canCancel: false } }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');

    await focusAndClickDiscard();

    // The action unmounted with the click; the persistent visually hidden
    // status region still announces the outcome.
    //
    // 日本語
    // アクションはクリックと同時にアンマウントされたが、常設の視覚的に隠れた status 領域が
    // 結果を読み上げる。
    expect(
      Array.from(
        container.querySelectorAll('[role="status"], [aria-live]'),
      ).map((node) => node.textContent),
    ).toContain('Request discarded. The draft is back in the composer.');
  });

  // 【補足】ホストモード（セッション一覧 nav が無い）で入力欄にもフォーカスできない場合、ページの
  // ラッパー要素内にフォーカスを留めることを検証する。
  it('keeps focus inside the host page when a discard has no composer to focus', async () => {
    provider = { ...provider, canCancel: false };
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}:host:s1`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'host-pending',
        sessionId: 's1',
        text: 'Host request',
      }),
    );
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { capabilities: { canSend: false, canCancel: false } }),
    );
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    expect(messageErrorTexts()).toContain(
      'The previous message was not confirmed as submitted. Retrying reuses the same request and will not run twice.',
    );
    await focusAndClickDiscard();
    // Host mode renders no session-list nav, so the focus fallback must land on
    // the page wrapper rather than dropping to <body>.
    //
    // 日本語
    // ホストモードではセッション一覧の nav を描画しないので、フォーカスのフォールバック先は <body> ではなく
    // ページのラッパーでなければならない。
    expect(document.activeElement).not.toBe(document.body);
    expect(container.contains(document.activeElement)).toBe(true);
  });

  // 【補足】s1 での破棄で仕掛けたフォーカスの latch が、ユーザーが移動した別セッション s2 の入力欄に
  // フォーカスを奪わないことを検証する。
  it('does not steal another session’s composer when a discard’s loading window ends', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.getSession.mockImplementation(
      (_id: string) => new Promise<ManagedAgentSessionSummary>(() => {}),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    // s1's summary never lands: the discard can only park focus on the list.
    // s1 のサマリーは届かない: 破棄はフォーカスを一覧に一時退避させることしかできない。
    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id),
    );
    await click('Task s2Completed');
    await render('s2');
    // The latch was armed by s1's discard: s2's composer becoming focusable
    // must not pull focus into a session the user navigated to.
    //
    // 日本語
    // latch は s1 の破棄で仕掛けられた: s2 の入力欄がフォーカス可能になっても、ユーザーが移動した先の
    // セッションへフォーカスを引き込んではならない。
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(document.activeElement).not.toBe(
      container.querySelector('textarea'),
    );
  });

  // 【補足】Shadow DOM 内に描画され、ナビゲーションはホスト側スロットにある構成でも、破棄後に
  // 下書きが戻った入力欄へフォーカスを移すことを検証する。
  it('moves focus to the composer after a discard inside a shadow root with a host nav slot', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    const shadowRoot = createRoot(shadowContainer);
    try {
      seedPending({
        idempotencyKey: 'key-1',
        text: 'Session draft',
        sessionId: 's1',
      });
      await act(async () => {
        shadowRoot.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={onSelect}
              managedAgentProvider={provider}
              navigationTarget={navigationTarget}
              interactive={true}
            />
          </I18nProvider>,
        );
        await flush();
      });
      const discard = [...shadowContainer.querySelectorAll('button')].find(
        (item) => item.textContent === 'Discard this request',
      );
      expect(discard).toBeDefined();
      discard!.focus();
      await act(async () => {
        discard!.click();
        await flush();
      });
      // In Chromium the discard button's unmount leaves document.activeElement
      // at body and shadow.activeElement null; the latch must treat that as
      // unclaimed and land focus on the composer that just got the draft back,
      // not drop the latch. jsdom keeps the detached button as the shadow
      // root's activeElement, so assert only the outcome, not the browser's
      // exact blur state.
      //
      // 日本語
      // Chromium では破棄ボタンのアンマウント後、document.activeElement は body、shadow.activeElement は
      // null になる。latch はこれを「未取得」とみなし、latch を捨てずに下書きが戻った入力欄へ
      // フォーカスを移さなければならない。jsdom は切り離されたボタンを shadow root の activeElement として
      // 保持し続けるので、ブラウザの正確な blur 状態ではなく結果だけを検証する。
      expect(shadow.activeElement).toBe(
        shadowContainer.querySelector('textarea'),
      );
      expect(shadowContainer.querySelector('textarea')?.value).toBe(
        'Session draft',
      );
    } finally {
      await act(async () => shadowRoot.unmount());
      navigationTarget.remove();
      host.remove();
    }
  });

  // 【補足】読み込み中にユーザーが自分で別のコントロールへフォーカスを移したら latch は解除され、
  // 読み込み完了後もフォーカスを奪い返さないことを検証する。
  it('leaves focus alone when the user moved on during a discard’s loading window', async () => {
    let releaseSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          releaseSummary = resolve;
        }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    // The user moves on to another control while the summary is still
    // loading.
    // サマリーの読み込み中に、ユーザーが別のコントロールへ移動する。
    const refresh = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Refresh',
    );
    expect(refresh).toBeDefined();
    await act(async () => {
      refresh!.focus();
      await flush();
    });

    await act(async () => {
      releaseSummary(summary('s1'));
      await flush();
    });
    // The composer is focusable again, but the latch died with the user's
    // own focus move: it must not be stolen back.
    //
    // 日本語
    // 入力欄は再びフォーカス可能になったが、latch はユーザー自身のフォーカス移動で消えた: 奪い返してはならない。
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(document.activeElement).toBe(refresh);
  });

  // 【補足】Shadow DOM 構成で、ユーザーが shadow root の外（ホストページ）のボタンへ移動した場合も、
  // フォーカスを奪い返さないことを検証する。
  it('leaves focus alone when the user moved on to a host-page control during a discard in a shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    const hostButton = document.createElement('button');
    hostButton.textContent = 'Host toolbar';
    document.body.appendChild(hostButton);
    const shadowRoot = createRoot(shadowContainer);
    let releaseSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          releaseSummary = resolve;
        }),
    );
    try {
      seedPending({
        idempotencyKey: 'key-1',
        text: 'Session draft',
        sessionId: 's1',
      });
      await act(async () => {
        shadowRoot.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={onSelect}
              managedAgentProvider={provider}
              navigationTarget={navigationTarget}
              interactive={true}
            />
          </I18nProvider>,
        );
        await flush();
      });
      const discard = [...shadowContainer.querySelectorAll('button')].find(
        (item) => item.textContent === 'Discard this request',
      );
      expect(discard).toBeDefined();
      discard!.focus();
      await act(async () => {
        discard!.click();
        await flush();
      });

      // The user moves on to a control in the host page — outside the shadow
      // root — while the summary is still loading.
      //
      // 日本語
      // サマリーの読み込み中に、ユーザーがホストページ（shadow root の外）のコントロールへ移動する。
      await act(async () => {
        hostButton.focus();
        await flush();
      });

      await act(async () => {
        releaseSummary(summary('s1'));
        await flush();
      });
      // ShadowRoot.activeElement is null both for "nothing focused inside"
      // and "focus outside the root"; the composer must not steal focus from
      // a host-page element the user demonstrably moved to.
      //
      // 日本語
      // ShadowRoot.activeElement は「内部で何もフォーカスされていない」場合も「root の外にフォーカスがある」
      // 場合も null になる。ユーザーが明らかに移動したホストページの要素から、入力欄がフォーカスを
      // 奪ってはならない。
      expect(shadowContainer.querySelector('textarea')?.disabled).toBe(false);
      expect(shadow.activeElement).not.toBe(
        shadowContainer.querySelector('textarea'),
      );
      expect(document.activeElement).toBe(hostButton);
    } finally {
      await act(async () => shadowRoot.unmount());
      hostButton.remove();
      navigationTarget.remove();
      host.remove();
    }
  });

  // 【補足】破棄時は送信不可で nav にフォーカスしたが、後続のサマリー（ストリームの正常終了時の再取得）
  // で送信可能になったら入力欄へフォーカスを移すことを検証する。
  it('moves focus to the composer when a later summary lifts the send gate', async () => {
    let releaseStream!: () => void;
    mocks.client.getSession.mockImplementationOnce(async (id: string) =>
      summary(id, { capabilities: { canSend: false, canCancel: false } }),
    );
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      yield* [];
    });
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    // The summary says the session cannot send: the discard parks focus on
    // the session list, with the latch armed for as long as the gate can
    // still lift.
    //
    // 日本語
    // サマリーはこのセッションが送信不可だと言っている: 破棄はフォーカスをセッション一覧に一時退避させ、
    // 送信可否のゲートが解除されうる間は latch を仕掛けたままにする。
    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    // The stream's clean pass delivers the summary that lifts the gate.
    // ストリームの正常な一巡が、ゲートを解除するサマリーを届ける。
    await act(async () => {
      releaseStream();
      await flush();
    });
    expect(container.querySelector('textarea')?.value).toBe('Session draft');
    expect(document.activeElement).toBe(container.querySelector('textarea'));
  });

  // 【補足】保留リクエストの再試行ショートカット Ctrl+Y は、検索欄ではやり直し（redo）として扱い
  // 再送しないこと、入力欄では再試行として働くことを検証する。
  it('leaves Ctrl+Y to the session search box instead of resubmitting', async () => {
    provider = { ...provider, titleSearch: true };
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    const search = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    expect(search).not.toBeNull();
    search!.focus();
    await act(async () => {
      search!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    // Ctrl+Y is redo in this field: firing the pending request from it would
    // silently mutate the conversation while the user edits their search.
    //
    // 日本語
    // このフィールドでは Ctrl+Y はやり直し（redo）: ここから保留リクエストを発火させると、ユーザーが
    // 検索語を編集している間に会話を黙って変更してしまう。
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();

    // The composer itself still retries with the same chord.
    // 入力欄自体では、同じキー操作で引き続き再試行できる。
    const composer = container.querySelector('textarea')!;
    composer.focus();
    await act(async () => {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】復旧状態の照会に失敗したら、古い判定を現在のものとして表示せず「確認できなかった」と
  // 表示し、それを再試行可能なエラーとして扱わないことを検証する。
  it('says the recovery state could not be confirmed instead of showing a stale verdict as current', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'awaiting_evidence',
          reasonCode: 'input_unsettled',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: true,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    provider = {
      ...provider,
      recovery: {
        query: vi.fn().mockRejectedValue(new Error('503')),
        recheck: vi.fn(),
      },
    };
    await render('s1');
    expect(messageErrorTexts()).toContain(
      'The latest recovery state could not be confirmed. Existing restrictions remain in effect.',
    );
    // A recovery read failure is not a request the user can retry away.
    // 復旧状態の読み込み失敗は、ユーザーが再試行で解消できるリクエストではない。
    expect(messageErrors().some((message) => message.retryable)).toBe(false);
  });

  // 【補足】復旧判定が無く単にサーバーが送信を拒否しているだけなら、「照合後に使える」等の
  // 説明を出さないことを検証する。
  it('does not claim reconciliation for a Session the server simply refuses to send to', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
      }),
    );
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    // No recovery verdict exists at all: this restriction is the server's own
    // send policy, so promising an outcome after reconciliation is a lie.
    //
    // 日本語
    // 復旧判定はそもそも存在しない: この制限はサーバー自身の送信ポリシーなので、照合（reconciliation）後の
    // 結果を約束するのは誤りである。
    expect(messageErrorTexts()).toEqual([]);
  });

  // 【補足】トランスクリプトも入力欄も無いワークスペースバインド作成画面でも保留記録を破棄でき、
  // フォーカスが nav に移ることを検証する。
  it('offers discard on the binding creation page that renders no transcript', async () => {
    const bindingProvider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent-a',
        list: vi.fn().mockResolvedValue({ data: [], supported: true }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    seedPending({ idempotencyKey: 'key-1', text: 'Bind this draft' });
    await render(undefined, 'en', bindingProvider);
    // The workspace-binding creator replaces the composer form entirely.
    // ワークスペースバインド作成画面は入力欄のフォームを丸ごと置き換える。
    expect(container.querySelector('textarea')).toBeNull();

    await focusAndClickDiscard();

    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(container.querySelector('nav'));
  });

  // 【補足】バインド作成画面でセッション作成が結果不明になった場合、画面のアクションの横に説明を出し、
  // 下書きを保持することを検証する。
  it('explains the unconfirmed prompt beside the binding page actions and keeps the draft', async () => {
    const workspace = {
      workspaceId: 'ws-a',
      displayName: 'Project A',
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
    };
    const createSession = vi
      .fn()
      .mockRejectedValue(new TypeError('Network failed'));
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent-a',
        list: vi.fn().mockResolvedValue({ data: [workspace], supported: true }),
        get: vi.fn(),
        createEmpty: vi.fn(),
        createSession,
      },
    } as unknown as ManagedAgentProvider;
    seedPending({ idempotencyKey: 'key-1', text: 'Bind this draft' });
    await render();
    const notice = container.querySelector('[data-managed-unconfirmed]');
    expect(notice).not.toBeNull();
    // A bare button would leave the user guessing what is unconfirmed and
    // that retry exists at all.
    //
    // 日本語
    // ボタンだけだと、何が未確認なのか、そもそも再試行できるのかをユーザーが推測するしかなくなる。
    expect(notice!.textContent).toContain(
      'The previous message was not confirmed as submitted',
    );
    expect(
      [...notice!.querySelectorAll('button')].map((item) => item.textContent),
    ).toEqual(['Retry the same request', 'Discard this request']);

    await focusAndClickDiscard();

    expect(container.querySelector('[data-managed-unconfirmed]')).toBeNull();
    // The creator's editor is the only one mounted here: the draft has to
    // land in it, not in a page composer that does not exist.
    //
    // 日本語
    // ここでマウントされているエディターは作成画面のものだけ: 下書きは、存在しないページの入力欄ではなく
    // そこに戻らなければならない。
    expect(mocks.editorProps?.composerScopeKey).toBe(
      'managed:http://managed-test:new',
    );
    expect(container.querySelector('textarea')?.value).toBe('Bind this draft');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(createSession).not.toHaveBeenCalled();
  });

  // 【補足】バインド作成画面からの再試行はページ自身の送信経路が担い、保存済みの冪等キーを再利用して
  // createSession を呼ぶ（作成画面側で 2 回目の作成を始めない）ことを検証する。
  it('retries the unconfirmed prompt from the binding page under the same idempotency key', async () => {
    const workspace = {
      workspaceId: 'ws-a',
      displayName: 'Project A',
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
    };
    const createSession = vi
      .fn()
      .mockResolvedValue({ sessionId: 'created-bound' });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent-a',
        list: vi.fn().mockResolvedValue({ data: [workspace], supported: true }),
        get: vi.fn(),
        createEmpty: vi.fn(),
        createSession,
      },
    } as unknown as ManagedAgentProvider;
    seedPending({ idempotencyKey: 'bind-key', text: 'Bind this draft' });
    await render();
    const notice = container.querySelector('[data-managed-unconfirmed]')!;
    const retry = [...notice.querySelectorAll('button')].find(
      (item) => item.textContent === 'Retry the same request',
    )!;
    await act(async () => {
      retry.click();
      await flush();
    });
    // The page's own submit path owns the retry: it must reuse the persisted
    // key rather than let the creator start a second creation.
    //
    // 日本語
    // 再試行はページ自身の送信経路が担う: 作成画面に 2 回目の作成を始めさせるのではなく、
    // 永続化されたキーを再利用しなければならない。
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.client.createSession.mock.calls[0]?.[0]).toEqual({
      text: 'Bind this draft',
    });
    expect(mocks.client.createSession.mock.calls[0]?.[1].idempotencyKey).toBe(
      'bind-key',
    );
    expect(createSession).not.toHaveBeenCalled();
  });

  // 【補足】Storage への書き込み/削除が例外（容量超過）で失敗した場合、メモリ上の記録だけ消して
  // 唯一の永続コピーを失うことがないよう、記録を残してエラーを表示することを検証する。
  it('keeps the durable pending record when its discard cannot be persisted', async () => {
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Only durable copy',
      sessionId: 's1',
    });
    const stored = sessionStorage.getItem(key);
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota');
      });
    const removeItem = vi
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation(() => {
        throw new Error('quota');
      });
    try {
      await render('s1');
      await focusAndClickDiscard();
      // Clearing the in-memory record alone would destroy the only durable
      // copy while telling the user the draft is back.
      //
      // 日本語
      // メモリ上の記録だけを消すと、下書きが戻ったとユーザーに伝えながら、唯一の永続コピーを破壊してしまう。
      expect(sessionStorage.getItem(key)).toBe(stored);
      expect(container.querySelector('textarea')?.disabled).toBe(true);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Could not discard this request',
      );
    } finally {
      setItem.mockRestore();
      removeItem.mockRestore();
    }
  });

  // 【補足】サイドバーから別セッションのエクスポートに失敗した場合、ページのアラートとして表示し、
  // 現在表示中のセッションのトランスクリプトに失敗として混ぜないことを検証する。
  it('reports an export failure for another Session without blaming this conversation', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    provider = {
      ...provider,
      exportSnapshot: vi
        .fn()
        .mockRejectedValue(new Error('invalid_export_snapshot')),
    };
    await render('s1');
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render('s1', 'en', provider, slot);
      const triggers = slot.querySelectorAll<HTMLButtonElement>(
        'button[aria-haspopup="menu"]',
      );
      expect(triggers.length).toBeGreaterThan(1);
      await act(async () => {
        triggers[1]!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      const exportItem = [
        ...document.querySelectorAll('[role="menuitem"]'),
      ].find((item) =>
        item.textContent?.includes('Export HTML'),
      ) as HTMLElement;
      expect(exportItem).toBeDefined();
      await act(async () => {
        exportItem.click();
        await flush();
      });
      // The sidebar can export any Session: the refusal must be visible while
      // viewing s1, and must not read as a failed turn in s1's transcript.
      //
      // 日本語
      // サイドバーはどのセッションでもエクスポートできる: 拒否は s1 を表示中でも見えなければならず、
      // かつ s1 のトランスクリプトの失敗ターンのように読めてはならない。
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'no longer available',
      );
      expect(messageErrorTexts()).toEqual([]);
    } finally {
      slot.remove();
    }
  });

  // 【補足】非対話時（サイドパネル表示中）でも、別セッションのエクスポート失敗をアラートで
  // 表示することを検証する。
  it('reports another Session’s export failure while the page is not interactive', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    provider = {
      ...provider,
      exportSnapshot: vi
        .fn()
        .mockRejectedValue(new Error('invalid_export_snapshot')),
    };
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      // A side panel keeps the sidebar mounted with interactive=false; neither
      // the owner-filtered list channel nor an interactive-gated alert would
      // show this refusal.
      //
      // 日本語
      // サイドパネルは interactive=false のままサイドバーをマウントし続ける。所有者で絞り込んだ一覧経路も、
      // interactive に依存するアラートも、この拒否を表示しない。
      await render('s1', 'en', provider, slot, false);
      const triggers = slot.querySelectorAll<HTMLButtonElement>(
        'button[aria-haspopup="menu"]',
      );
      expect(triggers.length).toBeGreaterThan(1);
      await act(async () => {
        triggers[1]!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      const exportItem = [
        ...document.querySelectorAll('[role="menuitem"]'),
      ].find((item) =>
        item.textContent?.includes('Export HTML'),
      ) as HTMLElement;
      expect(exportItem).toBeDefined();
      await act(async () => {
        exportItem.click();
        await flush();
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'no longer available',
      );
    } finally {
      slot.remove();
    }
  });

  // 【補足】復元した保留プロンプトの所有セッションを開く操作は移動だけで、再送せず、
  // 現在のセッションの下書きも保持することを検証する。
  it('preserves another session draft when opening the owner of a restored pending prompt', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [
        summary('s1', {
          workspace: { workspaceId: 'workspace-a', cwdRelative: '.' },
        }),
        summary('s2'),
      ],
    });
    seedPending({
      idempotencyKey: 'restored-a',
      sessionId: 's1',
      text: 'For session A',
    });
    mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
    await render('s2');
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    await click('Open the original conversation');
    // Redirecting only navigates to the owning session; it does not resubmit
    // from the foreign session, and the foreign draft stays intact.
    //
    // 日本語
    // リダイレクトは所有セッションへ移動するだけ: 他のセッションから再送はせず、そちらの下書きも
    // そのまま残る。
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    expect(onSelect).toHaveBeenLastCalledWith('s1', 'workspace-a');
  });

  // 【補足】送信中に結果不明となった保留記録にワークスペース ID が保存され、別セッションから元の会話を
  // 開くとそのワークスペース付きで移動し、戻ると元の下書きと未確認エラーが表示されることを検証する。
  it('preserves a live pending owner workspace and the foreign draft after switching away', async () => {
    const pendingKey = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: true,
          canCancel: false,
          workspaceTurns: true,
        },
        workspace: { workspaceId: `workspace-${id}`, cwdRelative: '.' },
      }),
    );
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('For workspace A');
    await click('Send');
    expect(sessionStorage.getItem(pendingKey)).toContain(
      '"workspaceId":"workspace-s1"',
    );
    mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
    await render('s2');
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );

    await click('Open the original conversation');

    expect(onSelect).toHaveBeenLastCalledWith('s1', 'workspace-s1');
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    await render('s1');
    expect(messageErrorTexts()).toEqual([
      expect.stringContaining('not confirmed as submitted'),
    ]);
    expect(container.querySelector('textarea')?.value).toBe('For workspace A');
  });

  // 【補足】他セッションから所有セッションを開いても、両方の下書き（localStorage）を変更しないことを
  // 検証する。所有側の下書きの照合は、そこで再試行したときにだけ行われる。
  it.each(['  For session A  ', 'A newer different draft'])(
    'leaves both drafts untouched when opening the pending owner from a foreign session: %s',
    async (storedDraft) => {
      seedPending({
        idempotencyKey: 'restored-a',
        sessionId: 's1',
        text: 'For session A',
        draftText: '  For session A  ',
      });
      const ownerKey = getComposerDraftStorageKey(
        undefined,
        `managed:${provider.storageKey}:s1`,
      )!;
      const foreignKey = getComposerDraftStorageKey(
        undefined,
        `managed:${provider.storageKey}:s2`,
      )!;
      localStorage.setItem(ownerKey, storedDraft);
      localStorage.setItem(foreignKey, 'Saved draft for session B');
      mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
      await render('s2');

      await click('Open the original conversation');

      // A redirect is not a retry: nothing is submitted and neither draft is
      // cleared; the owner's draft is only reconciled when it retries there.
      //
      // 日本語
      // リダイレクトは再試行ではない: 何も送信せず、どちらの下書きも消さない。所有側の下書きは、
      // そこで再試行したときにだけ照合される。
      expect(localStorage.getItem(ownerKey)).toBe(storedDraft);
      expect(localStorage.getItem(foreignKey)).toBe(
        'Saved draft for session B',
      );
      expect(container.querySelector('textarea')?.value).toBe(
        'Saved draft for session B',
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(onSelect).toHaveBeenLastCalledWith('s1');
    },
  );

  // 【補足】送信失敗のシステムエラーは発生元の会話のものなので、ホストが別セッションへ切り替えたら
  // 引き継がないことを検証する。
  it('drops a foreign system error when the host switches sessions', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new Error('Submit exploded'),
    );
    const host = { hostSessionOnly: true };
    await render('s1', 'en', provider, undefined, true, host);
    await input('For session A');
    await click('Send');
    expect(messageErrorTexts()).toContain('Submit exploded');
    // The notice describes the conversation it came from; session B must not
    // inherit it.
    //
    // 日本語
    // この通知は発生元の会話についての説明である: セッション B がそれを引き継いではならない。
    await render('s2', 'en', provider, undefined, true, host);
    expect(messageErrorTexts()).toEqual([]);
  });

  // 【補足】結果不明の送信の後でエディターが再マウントされても、再試行が受理されたら新しいエディターの
  // 入力をクリアすること（clear は 1 回だけ）を検証する。
  it('clears accepted input after the owning editor remounts during an uncertain retry', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('For session A');
    const originalEditor = container.querySelector('textarea');
    await click('Send');
    await render('s2');
    await render('s1');
    expect(container.querySelector('textarea')).not.toBe(originalEditor);
    expect(container.querySelector('textarea')?.value).toBe('For session A');

    await retryMessage();

    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(2);
    expect(mocks.client.submitPrompt.mock.calls[1]).toEqual(
      mocks.client.submitPrompt.mock.calls[0],
    );
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Send',
      )?.disabled,
    ).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith('s1');
    expect(mocks.clearEditor).toHaveBeenCalledOnce();
  });

  // 【補足】保留中のコミットを持つ所有セッションを開いても、再試行はせず、表示中の他セッションの
  // 下書きを保持することを検証する。
  it('preserves the visible foreign draft when opening the owner of a live retained commit', async () => {
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('For session A');
    await click('Send');
    mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
    await render('s2');

    await click('Open the original conversation');

    // Only the original send was submitted; the redirect does not retry, and
    // the foreign draft stays visible.
    //
    // 日本語
    // 送信されたのは元の送信だけ: リダイレクトは再試行せず、他セッションの下書きも表示されたまま。
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    expect(onSelect).toHaveBeenLastCalledWith('s1');
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
  });

  // 【補足】復元した保留プロンプトの再試行が受理されたら、所有セッションの入力欄をクリアすることを検証する。
  it('clears the owning editor after a restored pending prompt is accepted', async () => {
    seedPending({
      idempotencyKey: 'restored-a',
      sessionId: 's1',
      text: 'For session A',
    });
    await render('s1');
    expect(container.querySelector('textarea')?.value).toBe('For session A');
    await retryMessage();
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(onSelect).toHaveBeenLastCalledWith('s1');
  });

  // 【補足】ツール実行中は送信を無効化し、キャンセルは取得済みのターン ID（p1）に対して送ること、
  // キャンセル要求の受理だけでは終了（Cancelled）扱いにしないことを検証する。
  it('gates sending and cancels the captured Prompt without treating acceptance as terminal', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'tool_running',
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    await click('Cancel turn');
    expect(mocks.client.cancel).toHaveBeenCalledWith(
      's1',
      'p1',
      expect.objectContaining({ clientId: expect.any(String) }),
    );
    expect(container.textContent).toContain('Executing tool');
    expect(container.textContent).not.toContain('Cancelled');
  });

  // 【補足】最初のモデルイベントが届く前でも、送信中（Submitting…）→読み込み中（Loading…）→
  // 受理・実行中、と進捗表示が切り替わり、作成は 1 回だけであることを検証する。
  it('shows submission and loading feedback before the first model event', async () => {
    let accept!: (value: { sessionId: string; turnId: string }) => void;
    mocks.client.createSession.mockImplementationOnce(
      () => new Promise((resolve) => (accept = resolve)),
    );
    await render();
    await input('Inspect the workspace');
    await click('Send');
    expect(
      container.querySelector('[data-managed-progress] span[role="status"]')
        ?.textContent,
    ).toBe('Submitting…');

    let load!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'admitted',
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    mocks.client.getTranscript.mockImplementationOnce(
      () => new Promise((resolve) => (load = resolve)),
    );
    await act(async () => {
      accept({ sessionId: 's1', turnId: 'p1' });
      await flush();
    });
    await render('s1');
    expect(
      container.querySelector('[data-managed-progress]')?.textContent,
    ).toBe('Loading…');
    await act(async () => {
      load({
        events: [
          {
            ...event(1, ''),
            type: 'accepted',
            data: { prompt: [{ type: 'text', text: 'Inspect the workspace' }] },
          },
          { ...event(2, ''), type: 'agent_started' },
        ],
        lastEventId: 2,
      });
      await flush();
    });
    expect(
      container.querySelector('[data-managed-progress]')?.textContent,
    ).toContain('Accepted');
    expect(
      container.querySelector('[data-managed-progress]')?.textContent,
    ).toContain('This turn is running');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
  });

  // 【補足】イベントが無い沈黙期間でも経過時間の表示を進め続け、ターンが完了/失敗/キャンセルに
  // なったら進捗表示を消して入力欄を有効化することを検証する。
  it.each(['completed', 'failed', 'cancelled'] as const)(
    'keeps elapsed progress during silent intervals and removes it on %s',
    async (phase) => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          admittedAt: 8000,
          phase: 'agent_running',
          capabilities: { canSend: false, canCancel: true },
        }),
      );
      mocks.client.getTranscript.mockResolvedValue({
        events: [],
        lastEventId: 0,
      });
      await render('s1', 'zh-CN');
      expect(
        container.querySelector('[data-managed-progress]')?.textContent,
      ).toContain('已用时 2 秒');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(
        container.querySelector('[data-managed-progress]')?.textContent,
      ).toContain('已用时 7 秒');
      expect(
        container.querySelector('[data-managed-progress]')?.textContent,
      ).toContain('本轮执行中');
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          phase,
          runtimeState: 'starting',
          runtimeReady: false,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(container.querySelector('[data-managed-progress]')).toBeNull();
      expect(container.querySelector('textarea')?.disabled).toBe(false);
    },
  );

  // 【補足】結果不明の作成要求は再マウント後も残り、再試行で同じ冪等キーを使うこと、確定的な拒否
  // （400）を受けたら下書きを入力欄に戻して編集可能にすることを検証する。
  it('preserves an uncertain attempt across a remount and restores its text after a definitive rejection', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Keep this prompt');
    await click('Send');
    const originalKey =
      mocks.client.createSession.mock.calls[0]?.[1].idempotencyKey;
    await act(async () => root.unmount());
    root = createRoot(container);
    mocks.client.createSession.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(400, 'invalid_request', 'Invalid request'),
    );
    await render();
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');
    await retryMessage();
    expect(mocks.client.createSession.mock.calls[1]?.[1].idempotencyKey).toBe(
      originalKey,
    );
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
  });

  // 【補足】provider が無ければ「利用不可」表示を出し、一切の取得を行わないことを検証する。
  it('renders the unavailable fallback and no fetching when no provider is supplied', async () => {
    await render('s1', 'en', null);
    expect(container.textContent).toContain('unavailable');
    expect(mocks.useWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.getSession).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
  });

  // 【補足】古いセッションでの送信結果（受理/拒否）が、選択を切り替えた後の新しいセッションの表示に
  // 反映されないことを検証する。
  it.each(['accepted', 'rejected'] as const)(
    'does not apply an old submission to the new selection when it is %s',
    async (outcome) => {
      mocks.client.listSessions.mockResolvedValue({
        sessions: [summary('s1'), summary('s2')],
      });
      let resolveSubmission!: (value: {
        sessionId: string;
        turnId: string;
      }) => void;
      let rejectSubmission!: (error: Error) => void;
      mocks.client.submitPrompt.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveSubmission = resolve;
            rejectSubmission = reject;
          }),
      );
      await render('s1');
      await input('Old session prompt');
      await click('Send');
      await click('Task s2Completed');
      await render('s2');
      expect(container.querySelector('[data-managed-progress]')).toBeNull();
      await act(async () => {
        if (outcome === 'accepted')
          resolveSubmission({ sessionId: 's1', turnId: 'p2' });
        else
          rejectSubmission(
            new JavaManagedAgentHttpError(
              400,
              'invalid_request',
              'Old session rejection',
            ),
          );
        await flush();
      });
      expect(onSelect).toHaveBeenCalledExactlyOnceWith('s2');
      expect(container.querySelector('textarea')?.value).toBe('');
      expect(container.textContent).not.toContain('Old session rejection');
      expect(container.textContent).toContain('Task s2');
    },
  );

  // 【補足】ターン完了後にランタイム準備が失敗した場合、詳細のポーリングで検出して環境状態を更新し、
  // 会話内容は保持することを検証する。
  it('updates late Runtime failure after a completed turn through detail polling', async () => {
    vi.useFakeTimers();
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { runtimeState: 'starting', runtimeReady: false }),
    );
    await render('s1');
    expect(container.textContent).toContain('Environment: Preparing');
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        updatedAt: 30,
        runtimeState: 'failed',
        runtimeReady: false,
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(container.textContent).toContain('Environment: Preparation failed');
    expect(container.textContent).toContain('Completed');
    expect(container.textContent).toContain('Persisted answer');
  });

  // 【補足】「Older history」で古いトランスクリプトのページを before カーソル付きで取得し、現在の
  // メッセージの前に連結する（差分テキストも結合される）ことを検証する。
  it('prepends older transcript pages without losing current messages', async () => {
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(3, 'Recent')],
        olderCursor: '3',
        lastEventId: 3,
      })
      .mockResolvedValue({
        events: [
          {
            ...event(1, ''),
            type: 'accepted',
            data: { prompt: [{ type: 'text', text: 'Original question' }] },
          },
          event(2, 'Earlier '),
        ],
        lastEventId: 3,
      });
    await render('s1');
    await click('Older history');
    expect(container.textContent).toContain('Original question');
    expect(container.textContent).toContain('Earlier Recent');
    expect(mocks.client.getTranscript).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ before: '3', limit: 100 }),
    );
  });

  // 【補足】選択切替後に遅れて届いた前セッションのトランスクリプト応答を無視することを検証する。
  it('ignores delayed snapshot responses after selection switches', async () => {
    let resolveFirst!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getTranscript.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    await render('s1');
    mocks.client.getTranscript.mockResolvedValue({
      events: [{ ...event(1, 'Second answer'), sessionId: 's2' }],
      lastEventId: 1,
    });
    await render('s2');
    await act(async () => {
      resolveFirst({
        events: [event(1, 'Stale first answer')],
        lastEventId: 1,
      });
      await flush();
    });
    expect(container.textContent).toContain('Second answer');
    expect(container.textContent).not.toContain('Stale first answer');
  });

  // 【補足】初回のトランスクリプト取得が一時的に失敗したら約 3 秒後に再試行し、成功してから SSE を
  // 購読すること、その間プロンプトを再送しないことを検証する（履歴が無いまま購読すると欠落が生じるため）。
  it('retries a transient initial history failure before subscribing without resubmitting a prompt', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript.mockRejectedValueOnce(
      new TypeError('Temporary history failure'),
    );
    await render('s1');
    expect(container.textContent).toContain('Temporary history failure');
    expect(mocks.client.subscribeEvents).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(container.textContent).toContain('Persisted answer');
    expect(container.textContent).not.toContain('Temporary history failure');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(2);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ lastEventId: 2 }),
    );
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】初回スナップショットの再試行待ち中に選択が変わったら、その再試行を中止し、新しいセッション
  // だけを購読することを検証する。
  it('aborts a waiting initial snapshot retry when the selection changes', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript.mockRejectedValueOnce(
      new TypeError('Temporary history failure'),
    );
    await render('s1');
    await render('s2');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(mocks.client.getTranscript.mock.calls.map(([id]) => id)).toEqual([
      's1',
      's2',
    ]);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledTimes(1);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's2',
      expect.objectContaining({ lastEventId: 2 }),
    );
  });

  // 【補足】SSE が stream_gap（イベントの欠落）を通知した際の復旧用トランスクリプト取得が失敗したら、
  // 同じ範囲を連打せず約 3 秒バックオフしてから再取得・再購読することを検証する。
  it('backs off when gap recovery fails instead of repeatedly requesting the same missing range', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(1, 'Before gap')],
        lastEventId: 1,
      })
      .mockRejectedValueOnce(new TypeError('Recovery temporarily unavailable'))
      .mockResolvedValue({
        events: [event(1, 'Restored history')],
        lastEventId: 1,
      });
    const gapStream = async function* () {
      yield { ...event(2, ''), type: 'stream_gap' };
    };
    mocks.client.subscribeEvents
      .mockImplementationOnce(gapStream)
      .mockImplementationOnce(gapStream);
    await render('s1');
    expect(container.textContent).toContain('Recovery temporarily unavailable');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2999);
      await flush();
    });
    expect(mocks.client.subscribeEvents).toHaveBeenCalledTimes(1);
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await flush();
    });
    expect(container.textContent).toContain('Restored history');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(3);
  });

  // 【補足】終了理由（セッション 404）は、後から起きた一時的なストリームエラー（502）より優先して表示し、
  // 一時的エラーが解消した後も残り続けることを検証する。
  it('prefers the terminal stop reason over a later transient error and keeps it after the transient clears', async () => {
    // Pin the poller's first-rung failure delay to its maximum so the
    // recovering read lands after both positional alert checks.
    //
    // 日本語
    // ポーラーの最初の段の失敗時遅延を最大値に固定し、回復する読み込みが両方の位置でのアラート確認の
    // 後に届くようにする。
    // 【補足】Math.random を固定するのは、バックオフのジッター（ランダムなゆらぎ）を決定的にするため。
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999999);
    vi.useFakeTimers();
    try {
      mocks.client.getSession
        .mockResolvedValueOnce(summary('s1'))
        .mockRejectedValueOnce(
          new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
        )
        .mockResolvedValue(summary('s1'));
      mocks.client.subscribeEvents
        .mockImplementationOnce(async function* () {
          yield event(3, 'still streaming');
          await new Promise((resolve) => setTimeout(resolve, 3_500));
          throw new JavaManagedAgentHttpError(
            502,
            'bad_gateway',
            'Bad gateway',
          );
        })
        .mockImplementationOnce(async function* (
          _id: string,
          opts: { signal: AbortSignal },
        ) {
          yield event(4, 'resumed after the stop');
          await new Promise<void>((resolve) => {
            if (opts.signal.aborted) resolve();
            else
              opts.signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
          });
        });
      await render('s1');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
        await flush();
      });
      expect(messageErrorTexts()).toContain('Not found');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
        await flush();
      });
      expect(messageErrorTexts()).toContain('Not found');
      expect(
        container.querySelector('[data-testid="messages"]')?.textContent,
      ).toContain('resumed after the stop');
    } finally {
      random.mockRestore();
    }
  });

  // 【補足】セッション一覧の取得失敗は、対話/非対話にかかわらずナビ内のアラート 1 つだけで知らせ、
  // 生のエラーメッセージは表示しないことを検証する。
  it.each([false, true])(
    'announces a list failure once when interactive is %s',
    async (interactive) => {
      mocks.client.listSessions.mockRejectedValue(
        new Error('History unavailable'),
      );
      await render('s1', 'en', provider, undefined, interactive);
      // The alert wraps both the sentence and its retry button, so its
      // textContent carries the button label too; assert the sentence and the
      // single-alert property separately rather than the concatenation.
      //
      // 日本語
      // アラートは文と再試行ボタンの両方を包むので、textContent にはボタンのラベルも含まれる。連結結果ではなく、
      // 文の内容とアラートが 1 つであることを別々に検証する。
      const alerts = [...container.querySelectorAll('[role="alert"]')];
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.textContent).toContain(
        'Managed sessions could not be loaded.',
      );
      expect(alerts[0]!.textContent).not.toContain('History unavailable');
      expect(container.textContent).not.toContain('History unavailable');
      expect(container.querySelector('nav [role="alert"]')).not.toBeNull();
    },
  );

  // 【補足】HTTP エラーによる一覧取得失敗を「タスクがまだ無い」と誤表示せず、HTTP ステータス・
  // エラーコード・リクエスト ID を出して再試行可能にすることを検証する。
  it('keeps an HTTP list failure retryable and does not present it as an empty list', async () => {
    mocks.client.listSessions
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          500,
          'internal',
          'Managed Agent request failed (500)',
          'request-list-500',
        ),
      )
      .mockResolvedValueOnce({ sessions: [] });

    await render(undefined);

    const alert = container.querySelector<HTMLElement>('nav [role="alert"]');
    expect(alert?.textContent).toContain(
      'Managed sessions could not be loaded.',
    );
    expect(alert?.textContent).toContain(
      'HTTP 500 · internal · Request ID: request-list-500',
    );
    expect(container.textContent).not.toContain('No managed tasks yet.');

    await click('Retry loading sessions');

    expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain(
      'Managed sessions could not be loaded.',
    );
    expect(container.textContent).toContain('No managed tasks yet.');
  });

  // 【補足】非対話時のナビのアラートとは別に、詳細取得のエラーはメッセージ一覧のエラーとして
  // 表示されることを（同じ文言でも重複統合しないことを含めて）検証する。
  it.each(['History unavailable', 'Not found'])(
    'keeps distinct detail errors alongside an inactive navigation alert: %s',
    async (detailError) => {
      mocks.client.listSessions.mockRejectedValue(
        new Error('History unavailable'),
      );
      mocks.client.getSession.mockRejectedValue(
        new JavaManagedAgentHttpError(404, 'session_not_found', detailError),
      );
      await render('s1', 'en', provider, undefined, false);
      // The list-failure alert also wraps its retry button, so match the
      // sentences it must carry instead of the concatenated textContent.
      //
      // 日本語
      // 一覧失敗のアラートも再試行ボタンを包んでいるので、連結された textContent ではなく、含むべき文で照合する。
      const alertTexts = [...container.querySelectorAll('[role="alert"]')].map(
        (element) => element.textContent ?? '',
      );
      expect(alertTexts).toHaveLength(1);
      expect(alertTexts.join('\n')).toContain(
        'Managed sessions could not be loaded.',
      );
      expect(messageErrorTexts()).toEqual([detailError]);
    },
  );

  // 【補足】確定した終了理由（Not found）と、新たな操作エラー（409 Turn already active）を並べて表示し、
  // 読み込みが回復して終了理由が消えても操作エラーのメッセージ ID が安定していることを検証する。
  it('shows a fresh action error alongside a sticky terminal stop', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(409, 'turn_active', 'Turn already active'),
    );
    await input('Is anything there?');
    await click('Send');
    await act(async () => {
      await flush();
    });
    const alerts = messageErrorTexts();
    expect(alerts).toEqual(['Not found', 'Turn already active']);
    const actionId = messageErrors().find(
      (message) => message.content === 'Turn already active',
    )!.id;
    // 读取恢复后移除停止原因，但仍存在的操作错误保留稳定消息 ID。
    // （中国語コメントの訳）読み込みが回復したら停止理由は消えるが、残っている操作エラーは安定したメッセージ ID を保つ。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await flush();
    });
    expect(messageErrorTexts()).toEqual(['Turn already active']);
    expect(messageErrors()[0].id).toBe(actionId);
  });

  // 【補足】古い履歴ページの取得失敗も、確定した終了理由と並べて表示することを検証する。
  it('shows a failed older-page fetch alongside a sticky terminal stop', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(1, 'Persisted answer')],
        olderCursor: '1',
        lastEventId: 1,
      })
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(500, 'internal', 'History unavailable'),
      );
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    await click('Older history');
    const alerts = messageErrorTexts();
    expect(alerts).toContain('Not found');
    expect(alerts).toContain('History unavailable');
  });

  // 【補足】操作エラーが既存の判定と同じ内容なら 1 つのシステムエラーにまとめ、回復後も同じ
  // メッセージ ID を保つ（重複追加しない）ことを検証する。
  it('renders one system error when the action error repeats the standing verdict', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    // The same server condition fails the page action: the message must
    // not be announced twice.
    //
    // 日本語
    // 同じサーバー側の状態がページの操作も失敗させる: メッセージを 2 回知らせてはならない。
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
    );
    await input('Is anything there?');
    await click('Send');
    const alerts = messageErrorTexts();
    expect(alerts).toEqual(['Not found']);
    // 后续读取恢复时，同一错误保留消息 ID，避免重复追加消息。
    // （中国語コメントの訳）後続の読み込みが回復したときも同じエラーはメッセージ ID を保ち、メッセージの重複追加を避ける。
    const standingId = messageErrors()[0].id;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await flush();
    });
    const healed = messageErrorTexts();
    expect(healed).toEqual(['Not found']);
    expect(messageErrors()[0].id).toBe(standingId);
  });

  // 【補足】古いページ取得の失敗が既存の判定と同じ内容なら、1 つのエラーにまとめることを検証する。
  it('renders one system error when the failed older-page fetch repeats the standing verdict', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(1, 'Persisted answer')],
        olderCursor: '1',
        lastEventId: 1,
      })
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      );
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    // The failed page fetch carries the same message the verdict already
    // shows: it must not be announced twice.
    //
    // 日本語
    // 失敗したページ取得は、判定が既に表示しているのと同じメッセージを持つ: 2 回知らせてはならない。
    await click('Older history');
    const alerts = messageErrorTexts();
    expect(alerts).toEqual(['Not found']);
  });

  // 【補足】送信エラーがストリーム側で既に表示中の失敗と同じ内容なら、1 つのエラーにまとめることを検証する。
  it('renders one system error when the action error repeats the standing stream failure', async () => {
    vi.useFakeTimers();
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      yield event(3, 'still streaming');
      throw new JavaManagedAgentHttpError(502, 'bad_gateway', 'Bad gateway');
    });
    await render('s1');
    await act(async () => {
      await flush();
    });
    expect(messageErrorTexts()).toContain('Bad gateway');
    // The user's Send fails with the same message the stream leg already
    // shows: it must not be announced twice.
    //
    // 日本語
    // ユーザーの送信は、ストリーム側が既に表示しているのと同じメッセージで失敗する: 2 回知らせてはならない。
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(502, 'bad_gateway', 'Bad gateway'),
    );
    await input('Is anything there?');
    await click('Send');
    const alerts = messageErrorTexts();
    expect(alerts).toEqual(['Bad gateway']);
  });

  // 【補足】stream_gap からの再同期でスナップショットを取り直しても、既に読み込んだ古いページを
  // 捨てずにマージし、「Older history」も引き続き使えることを検証する。
  it('merges a gapped stream with a durable snapshot and keeps paged history', async () => {
    vi.useFakeTimers();
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(3, 'Recent')],
        olderCursor: '3',
        lastEventId: 3,
      })
      .mockResolvedValueOnce({
        events: [
          {
            ...event(1, ''),
            type: 'accepted',
            data: { prompt: [{ type: 'text', text: 'Original question' }] },
          },
          event(2, 'Earlier '),
        ],
        olderCursor: '1',
        lastEventId: 3,
      })
      // The gap resync's snapshot window sits right above the paged page,
      // and older events still exist below it.
      //
      // 日本語
      // ギャップ再同期のスナップショットの範囲はページングで読み込んだページのすぐ上にあり、その下には
      // まだ古いイベントが存在する。
      .mockResolvedValue({
        events: [event(3, 'Recent'), event(4, ' New')],
        olderCursor: '3',
        lastEventId: 4,
      });
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await gapGate;
      yield { ...event(3, ''), type: 'stream_gap' };
    });
    await render('s1');
    await click('Older history');
    expect(container.textContent).toContain('Original question');
    await act(async () => {
      deliverGap();
      await vi.advanceTimersByTimeAsync(1);
      await flush();
    });
    // The paged page survives the gap resync; wholesale replacement would
    // drop it.
    //
    // 日本語
    // ページングで読み込んだページはギャップ再同期後も残る。丸ごと置き換えるとそれが失われてしまう。
    expect(container.textContent).toContain('Original question');
    expect(container.textContent).toContain('Earlier');
    expect(container.textContent).toContain('Recent New');
    expect(
      [...document.body.querySelectorAll('button')].some(
        (n) => n.textContent === 'Older history',
      ),
    ).toBe(true);
  });

  // 【補足】SSE が既知のイベントを再送（replay）しても重複表示せず、ギャップ後はスナップショットで
  // 置き換え（追記ではなく）、最終イベント ID 3 から再購読することを検証する。
  it('deduplicates replay and merges a gapped stream with a durable snapshot', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript
      .mockResolvedValueOnce({ events: [event(1, 'First')], lastEventId: 1 })
      .mockResolvedValue({
        events: [event(1, 'First'), event(2, ' second'), event(3, ' restored')],
        lastEventId: 3,
      });
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      yield event(1, 'First');
      yield event(2, ' second');
      yield { ...event(3, ''), type: 'stream_gap' };
    });
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await flush();
    });
    const rendered =
      container.querySelector('[data-testid="messages"]')?.textContent ?? '';
    expect(rendered).toContain('First second restored');
    // Count/sensitive: an append-instead-of-replace snapshot yields
    // `First secondFirst second restored` and still satisfies a plain
    // toContain — so does a replayed prefix with the gap guard removed.
    //
    // 日本語
    // 個数に敏感な検証: スナップショットを置き換えではなく追記すると `First secondFirst second restored` に
    // なり、単純な toContain は通ってしまう。ギャップ対策を外して先頭部分が再送された場合も同様である。
    expect(rendered.split('First second').length - 1).toBe(1);
    expect(container.textContent).not.toContain('FirstFirst');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(2);
    for (const [, options] of mocks.client.getTranscript.mock.calls) {
      expect(options.limit).toBe(100);
    }
    expect(mocks.client.subscribeEvents).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ lastEventId: 3 }),
    );
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });
  // 【補足】成果物パネルを開いたままリフレッシュしても、サマリー取得中はパネルを維持して再取得もしないこと、
  // 新しいサマリーで artifacts 権限が無くなったら閉じ、以後は勝手に再オープンしないことを検証する。
  it('keeps an open output panel mounted while refreshing the session', async () => {
    const ready = summary('s1', {
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(ready);
    const listArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: true } }],
      hasMore: false,
      nextCursor: null,
    });
    const readRange = vi
      .fn()
      .mockResolvedValue(new TextEncoder().encode('hello'));
    provider = {
      ...provider,
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts,
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: true } }),
        readRange,
        downloadArtifact: vi.fn(),
      },
    };
    await render('s1');
    const click = async (label: string) => {
      const button = [...document.body.querySelectorAll('button')].find(
        (n) => n.textContent === label,
      );
      expect(button).toBeTruthy();
      await act(async () => {
        button!.click();
        await flush();
      });
    };
    await click('Outputs');
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    let complete!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          complete = resolve;
        }),
    );
    await click('Refresh');
    const during = document.body.querySelector('[role="dialog"]') !== null;
    await act(async () => {
      complete(ready);
      await flush();
    });
    expect(during).toBe(true);
    expect(listArtifacts).toHaveBeenCalledTimes(1);
    expect(readRange).toHaveBeenCalledTimes(1);
    mocks.client.getSession.mockResolvedValueOnce(summary('s1'));
    await click('Refresh');
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          complete = resolve;
        }),
    );
    await click('Refresh');
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      complete(ready);
      await flush();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });
  // 【補足】メッセージ内のツール出力を開く操作が、該当アイテム ID（item-1）で getResult を呼ぶことを検証する。
  it('forwards a message tool-result selection to its exact item', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, artifacts: true },
      }),
    );
    const getResult = vi.fn().mockResolvedValue({
      result: { ...result, session_id: 's1', artifacts: [] },
      access: { can_read_content: false },
    });
    provider = {
      ...provider,
      toolResults: {
        canDownload: false,
        getResult,
        getArtifact: vi.fn(),
        listArtifacts: vi.fn(),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    await render('s1');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((n) => n.textContent === 'Open tool output')!
        .click();
      await flush();
    });
    expect(getResult).toHaveBeenCalledWith(
      's1',
      'item-1',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  // 【補足】診断機能（capabilities.diagnostics）の有無でトークン使用量バーとコンテキスト使用量の
  // 入口を出し分け、それぞれ対応するタブ（Statistics/Context）で診断ダイアログを開くこと、
  // セッション切替で進行中の統計取得を abort することを検証する。
  it('gates ComposerUsageStats and onOpenContextUsage on diagnostics capability, opens the matching tab, and aborts in-flight reads on session switch', async () => {
    // 1) Without capabilities.diagnostics: neither usage bar nor context opener mounts.
    // 1) capabilities.diagnostics が無い場合: 使用量バーもコンテキストを開く入口もマウントされない。
    const getContextUsage = vi.fn().mockResolvedValue(diagnosticContext);
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    provider = {
      ...provider,
      diagnostics: {
        getContextUsage,
        getStatistics,
        getResources: vi.fn().mockResolvedValue(diagnosticResources),
        listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s0', {
        capabilities: { canSend: true, canCancel: false, diagnostics: false },
      }),
    );
    await render('s0');
    expect(
      container.querySelector('[data-web-shell-composer-usage]'),
    ).toBeNull();
    expect(mocks.editorProps?.onOpenContextUsage).toBeUndefined();
    expect(getStatistics).not.toHaveBeenCalled();

    // 2) With capabilities.diagnostics=true: ComposerUsageStats renders real
    // usage and opens Statistics tab; onOpenContextUsage opens Context tab.
    //
    // 日本語
    // 2) capabilities.diagnostics=true の場合: ComposerUsageStats は実際の使用量を表示し Statistics タブを開く。
    // onOpenContextUsage は Context タブを開く。
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, diagnostics: true },
      }),
    );
    await render('s1');
    await act(async () => {
      await flush();
    });
    const usageBar = container.querySelector('[data-web-shell-composer-usage]');
    expect(usageBar).not.toBeNull();
    expect(usageBar?.textContent).toContain('110 tok');
    expect(usageBar?.textContent).toContain('20% cache hit');
    expect(usageBar?.textContent).toContain('11 tok/s');
    expect(usageBar?.textContent).not.toContain('turn');
    expect(mocks.editorProps?.onOpenContextUsage).toBeTypeOf('function');

    await act(async () => {
      usageBar!.querySelector('button')!.click();
      await flush();
    });
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const statsTab = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((tab) => tab.textContent === 'Statistics');
    expect(statsTab?.getAttribute('aria-selected')).toBe('true');
    expect(getContextUsage).not.toHaveBeenCalled();

    // Close dialog via Escape, then open via onOpenContextUsage -> Context tab.
    // Escape でダイアログを閉じ、onOpenContextUsage で開き直す → Context タブ。
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flush();
    });
    await act(async () => {
      mocks.editorProps?.onOpenContextUsage?.();
      await flush();
    });
    const contextTab = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((tab) => tab.textContent === 'Context');
    expect(contextTab?.getAttribute('aria-selected')).toBe('true');
    expect(getContextUsage).toHaveBeenCalledTimes(1);

    // 3) Switching sessions aborts an in-flight getStatistics request and hides
    // the usage bar when the target session does not advertise diagnostics.
    //
    // 日本語
    // 3) セッションを切り替えると進行中の getStatistics 要求が abort され、切替先のセッションが
    // 診断機能を公開していなければ使用量バーも隠れる。
    let capturedSignal: AbortSignal | undefined;
    getStatistics.mockImplementationOnce((_id, options) => {
      capturedSignal = options.signal;
      return new Promise(() => {});
    });
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: true,
          canCancel: false,
          diagnostics: id === 's2',
        },
      }),
    );
    await render('s2');
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    await render('s3');
    expect(capturedSignal?.aborted).toBe(true);
    expect(
      container.querySelector('[data-web-shell-composer-usage]'),
    ).toBeNull();
    expect(mocks.editorProps?.onOpenContextUsage).toBeUndefined();
  });
});
