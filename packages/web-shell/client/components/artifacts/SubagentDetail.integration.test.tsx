// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall, Message } from '../../adapters/types';
import {
  DaemonUnavailableError,
  type DaemonAvailability,
} from '../../daemon/availability.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: SubagentDetail.tsx（親エージェントの Agent ツールで起動されたサブエージェントの
// 実行内容を右パネルで表示するビュー）の結合テスト。呼び出し元は ArtifactPanel.tsx。
// デーモン SDK・メッセージ変換フック・MessageList などをモックしつつ、ファイル変更の分類、デーモンの
// 利用可否（DaemonAvailability）との連携、ポーリングと再試行、成果物の登録など複数の部品の協調を検証する。
// 単純な純粋関数のテストは SubagentDetail.test.tsx 側にある。
// 検証の柱:
// 1. 仮想サブエージェントセッション ID から実際の親セッションを割り出し、worktree 内の編集を分類する。
// 2. デーモン停止中はポーリングを止めて表示を保ち、復帰後に再取得する。読み込みエラーも復帰で解消する。
// 3. サブエージェント内の出力・ネストしたサブエージェントを正しいセッション範囲で開く。
// 4. 実行中ポーリングの再試行回数とバックオフ（3 秒 ×3 回 → 30 秒間隔）、成功時の再試行回数リセット。
// 5. ファイルプレビュー要求中のセッション切替、停止ボタンの提示条件、成果物の登録（R6-1）。

// 【補足】vi.mock のファクトリと各テストで共有するモック状態（vi.hoisted で先に作る）。
// - previewTest / previewCapabilities: MessageList のモック内にファイルプレビューボタンを出すかどうかと、
//   そのワークスペースの機能情報
// - animationFrameBlocks: 子セッションのトランスクリプトのブロック（フレームごとのスナップショット）
// - connection: 子セッションの接続状態（catchingUp は履歴の追いつき中）
// - messagesFromBlocks / messages: ブロック → メッセージ変換の呼び出し記録と、その結果として返すメッセージ
//   （先頭は agent ツール呼び出しを含む tool_group）
// - registrationActions / registrationOwnerGuard / sessionArtifactsState: 成果物登録の処理と状態
// - workspaceActions / workspaceClient: ワークスペースのファイル操作とデーモンのクライアント API
// - latestMessageListProps / latestOpenSubagent: モックした MessageList が受け取った props と、
//   コンテキストから得たネストしたサブエージェントを開く関数

const {
  animationFrameBlocks,
  connection,
  messagesFromBlocks,
  registrationActions,
  registrationOwnerGuard,
  sessionArtifactsState,
  workspaceActions,
  workspaceClient,
  latestMessageListProps,
  latestOpenSubagent,
  messages,
  previewTest,
  previewCapabilities,
} = vi.hoisted(() => ({
  previewTest: { enabled: false },
  previewCapabilities: {
    features: [] as string[],
    workspaceCwd: '/work/project',
    workspaces: [
      { id: 'primary', cwd: '/work/project', trusted: true, primary: true },
    ],
  },
  animationFrameBlocks: [{ id: 'frame-block' }],
  connection: {
    status: 'connected',
    sessionId: 'subagent-session',
    workspaceCwd: '/work/project',
    loadingTranscript: false,
    catchingUp: true,
    capabilities: undefined as { features: string[] } | undefined,
  },
  messagesFromBlocks: vi.fn(),
  registrationActions: {
    addArtifact: vi.fn(async () => ({})),
  },
  registrationOwnerGuard: {
    capture: () => ({ isCurrent: () => true }),
  },
  sessionArtifactsState: {
    artifacts: [] as unknown[],
    hydrated: false,
    refresh: async () => {},
  },
  workspaceActions: {
    readFile: vi.fn(),
    stat: vi.fn().mockResolvedValue({ type: 'file' }),
  },
  workspaceClient: {
    sessionStatus: vi.fn().mockResolvedValue({}),
    workspaceByCwd: vi.fn(),
    resolveSubagentSession: vi.fn(),
    cancelSubagentSession: vi.fn(),
  },
  latestMessageListProps: {
    current: undefined as Record<string, unknown> | undefined,
  },
  latestOpenSubagent: {
    current: undefined as
      | ((tool: ACPToolCall, parentSessionId?: string) => void)
      | undefined,
  },
  messages: [
    {
      id: 'tools-1',
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          toolName: 'agent',
          title: 'agent: investigate',
          status: 'completed',
          kind: 'agent',
          args: { prompt: 'Investigate the failure' },
        },
      ],
    },
  ] as Message[],
}));

// 【補足】デーモン SDK のモック。Provider は子要素をそのまま返し、各フックは共有モック状態を返す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  useConnection: () => connection,
  useActions: () => registrationActions,
  useDaemonSessionOwnerGuard: () => registrationOwnerGuard,
  useWorkspace: () => ({
    client: workspaceClient,
    status: 'connected',
    capabilities: previewCapabilities,
  }),
  useWorkspaceActions: () => workspaceActions,
}));

// 【補足】ブロック → メッセージ変換をモックし、引数を記録して固定の messages を返す。
vi.mock('../../hooks/useMessages', () => ({
  useMessagesFromBlocks: (translator: unknown, blocks: readonly unknown[]) => {
    messagesFromBlocks(translator, blocks);
    return messages;
  },
}));

vi.mock('../../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({
    blocks: animationFrameBlocks,
  }),
}));

vi.mock('../../hooks/useSessionArtifacts', () => ({
  useSessionArtifacts: () => sessionArtifactsState,
}));

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return { CompactModeContext: createContext(false) };
});

// 【補足】MessageList（トランスクリプト表示）のモック。受け取った props と、useSubagentDetails() から得た
// ネスト用の onOpen を記録し、コンパクトモードの値を data 属性に出す。previewTest.enabled のときは
// 本物の ToolFilePreviewButton（read_file の結果ファイルを開くボタン）を WorkspaceRuntimeContext 付きで描画し、
// MessageList に渡された onTurnOutputOpen がプレビューを開く経路として使われるかを検証できるようにする。
// ファクトリ内で import しているのは、vi.mock のファクトリが巻き上げられて外側の import を参照できないため。
vi.mock('../MessageList', async () => {
  const React = await import('react');
  const { ToolFilePreviewButton } = await import(
    '../messages/ToolFilePreviewButton'
  );
  const { WorkspaceRuntimeContext } = await import(
    '../../utils/workspace-context.js'
  );
  const { CompactModeContext } = await import('../../WebShellContexts');
  const { useSubagentDetails } = await import('../../subagentDetailsContext');
  return {
    MessageList: (props: Record<string, unknown>) => {
      latestMessageListProps.current = props;
      latestOpenSubagent.current = useSubagentDetails()?.onOpen;
      const compactMode = React.useContext(CompactModeContext);
      return React.createElement(
        'div',
        {
          'data-testid': 'subagent-transcript',
          'data-compact-mode': String(compactMode),
        },
        previewTest.enabled
          ? React.createElement(
              WorkspaceRuntimeContext.Provider,
              {
                value: {
                  client: workspaceClient,
                  status: 'connected',
                  capabilities: previewCapabilities,
                  actions: workspaceActions,
                } as never,
              },
              React.createElement(ToolFilePreviewButton, {
                tool: {
                  callId: 'read-1',
                  toolName: 'read_file',
                  status: 'completed',
                  args: { file_path: '/work/project/note.txt' },
                },
                workspaceCwd: props['workspaceCwd'] as string,
                onOpen: props['onTurnOutputOpen'] as Parameters<
                  typeof ToolFilePreviewButton
                >[0]['onOpen'],
              }),
            )
          : null,
      );
    },
  };
});

// 【補足】モック登録後に被テストモジュールを動的 import する。
const { SubagentDetail } = await import('./SubagentDetail');
const { CompactModeContext } = await import('../../WebShellContexts');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】共有モック状態をテストごとに初期値へ戻す。messages.splice(1) / animationFrameBlocks.splice(1) は
// 先頭要素（既定のフィクスチャ）だけ残してテストで追加した分を消す。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  latestMessageListProps.current = undefined;
  latestOpenSubagent.current = undefined;
  messagesFromBlocks.mockClear();
  previewTest.enabled = false;
  connection.status = 'connected';
  connection.sessionId = 'subagent-session';
  workspaceActions.stat.mockReset().mockResolvedValue({ type: 'file' });
  workspaceClient.resolveSubagentSession.mockReset();
  workspaceClient.sessionStatus.mockReset().mockResolvedValue({});
  workspaceClient.workspaceByCwd.mockReset();
  previewCapabilities.features = [];
  messages.splice(1);
  connection.catchingUp = true;
  connection.capabilities = undefined;
  sessionArtifactsState.hydrated = false;
  animationFrameBlocks.splice(1);
  registrationActions.addArtifact.mockClear();
  vi.useRealTimers();
});

// 【補足】サブエージェントの仮想セッション ID（`subagent.<base64url(親ID)>.<base64url(agentId)>`）から実際の親セッションを
// 割り出し、その親の worktree パスを sessionStatus で取得して、worktree 内の書き込みを相対パス（src/app.ts）で
// git の ignore 判定に掛けることを確認する。recovery=true では最初の sessionStatus が失敗するが、
// 接続の切断→再接続を経て再取得し、最終的に同じ結果になる。
it.each([false, true])(
  'uses a virtual subagent real parent to classify worktree edits (recovery=%s)',
  async (recover) => {
    const virtual = `subagent.${btoa('parent-session').replace(/=+$/, '')}.YWdlbnQ`;
    connection.sessionId = virtual;
    const cwd = '/work/project/.qwen/worktrees/one';
    previewCapabilities.features = ['workspace_git_check_ignore'];
    workspaceClient.sessionStatus.mockImplementation(async (id: string) => {
      if (id !== 'parent-session')
        throw new Error('virtual session has no status');
      return { worktree: { path: cwd } };
    });
    if (recover)
      workspaceClient.sessionStatus.mockRejectedValueOnce(new Error('offline'));
    const ignored = vi.fn().mockResolvedValue({ v: 1, ignoredPaths: [] });
    workspaceClient.workspaceByCwd.mockReturnValue({
      workspaceGitIgnoredPaths: ignored,
    });
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: virtual,
      status: 'completed',
    });
    messages.push(
      { id: 'turn', role: 'user', content: 'edit' },
      {
        id: 'write',
        role: 'tool_group',
        tools: [
          {
            callId: 'write-file',
            toolName: 'write_file',
            status: 'completed',
            args: { file_path: `${cwd}/src/app.ts`, content: 'source' },
          },
        ],
      },
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDetail = () =>
      root!.render(
        <I18nProvider language="en">
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="agent-1"
            initialRootTool={
              (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
            }
            workspaceCwd="/work/project"
          />
        </I18nProvider>,
      );
    await act(async () => renderDetail());
    if (recover) {
      expect(ignored).not.toHaveBeenCalled();
      connection.status = 'disconnected';
      await act(async () => renderDetail());
      connection.status = 'connected';
      await act(async () => renderDetail());
    }
    expect(workspaceClient.sessionStatus).toHaveBeenCalledWith(
      'parent-session',
    );
    expect(ignored).toHaveBeenCalledWith(['src/app.ts'], cwd, 'parent-session');
    const changes = latestMessageListProps.current?.[
      'turnFileChanges'
    ] as ReadonlyMap<string, readonly { path: string }[]>;
    expect(changes.get('turn')?.[0].path).toBe(`${cwd}/src/app.ts`);
  },
);

// 【補足】DaemonAvailabilityContext（デーモンの利用可否を配信するコンテキスト）付きで SubagentDetail を
// マウントする。デーモン停止・復帰をまたぐテストで使う。
async function mountRecoveringDetail(
  availability: DaemonAvailability,
  workspaceCwd?: string,
) {
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <DaemonAvailabilityContext.Provider value={availability}>
        <I18nProvider language="en">
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="agent-1"
            initialRootTool={
              (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
            }
            workspaceCwd={workspaceCwd}
          />
        </I18nProvider>
      </DaemonAvailabilityContext.Provider>,
    );
  });
  return container;
}

// 【補足】デーモン停止・復帰をまたぐポーリングのテスト（offlineDaemon は fetch をモックした DaemonAvailability）:
// 1. 初回の解決で running → 3 秒後に 2 回目の要求（応答を保留させる）
// 2. その間にデーモンが停止（check で unavailable）→ 60 秒進めても新たな要求はせず、トランスクリプト表示は保つ
// 3. デーモン復帰後、保留していた要求が DaemonUnavailableError で失敗すると、復帰時の再取得
//    （refreshOnRecovery）が実行され 3 回目の要求で completed になる。「Loading」には戻らない。
it('keeps the transcript while paused and refreshes after an in-flight request crosses recovery', async () => {
  vi.useFakeTimers();
  const { server, availability } = offlineDaemon();
  let rejectRequest!: (reason: unknown) => void;
  const pending = new Promise((_, reject) => {
    rejectRequest = reject;
  });
  workspaceClient.resolveSubagentSession
    .mockResolvedValueOnce({ sessionId: 'subagent-session', status: 'running' })
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ sessionId: 'subagent-session', status: 'completed' });
  try {
    const container = await mountRecoveringDetail(
      availability,
      '/work/project',
    );
    server.healthy = true;
    await act(async () => {
      await availability.check(true);
      await availability.check(true);
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(1);
    server.healthy = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);
    await act(async () => {
      await availability.check(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="subagent-transcript"]'),
    ).not.toBeNull();
    server.healthy = true;
    await act(async () => {
      await availability.check(true);
    });
    await act(async () => {
      rejectRequest(new DaemonUnavailableError());
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(3);
    expect(container.textContent).not.toContain('Loading');
  } finally {
    act(() => availability.dispose());
  }
});

// 【補足】初回の解決が 404 で失敗し続け、3 秒間隔の再試行 3 回（計 4 回）を使い切ると読み込みエラーを表示する。
// その後デーモンが停止→自動復帰すると、まだ一度も解決できていないので再取得し、成功すればエラー表示を消して
// トランスクリプトを表示する。
it('clears an exhausted initial load error after automatic recovery', async () => {
  vi.useFakeTimers();
  const { server, availability } = offlineDaemon();
  workspaceClient.resolveSubagentSession.mockRejectedValue(
    Object.assign(new Error('Not found'), { status: 404 }),
  );
  try {
    const container = await mountRecoveringDetail(availability);
    await act(async () => vi.advanceTimersByTimeAsync(9_000));
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain('Failed to load agent details');
    await act(async () => availability.check(true));
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent-session',
      status: 'completed',
    });
    server.healthy = true;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(5);
    expect(availability.getSnapshot()).toBe('available');
    expect(container.textContent).not.toContain('Failed to load agent details');
    expect(
      container.querySelector('[data-testid="subagent-transcript"]'),
    ).not.toBeNull();
  } finally {
    act(() => availability.dispose());
  }
});

// 【補足】MessageList に、実行中ターンの開始時刻・追いつき中フラグ・ターンごとのファイル変更と成果物の Map を渡すこと、
// サブエージェントのプロンプトはメインエージェントと同様に最初のユーザー吹き出しとして表示することを確認する。
// さらにトランスクリプト内の出力（レビュー）を開くと、出所のセッション（sourceSessionId = 子セッション）を
// 付けて右パネルのタブとして開くことを確認する（unfilteredChanges も補われる）。
it('opens subagent and fork transcript outputs in source-scoped panel tabs', async () => {
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'running',
  });
  const onRightPanelOpen = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            {
              ...(messages[0] as Extract<Message, { role: 'tool_group' }>)
                .tools[0],
              startTime: 40_000,
            } as ACPToolCall
          }
          workspaceCwd="/work/project"
          onRightPanelOpen={onRightPanelOpen}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  expect(latestMessageListProps.current).toMatchObject({
    activeTurnStartedAt: 40_000,
    catchingUp: true,
    turnFileChanges: expect.any(Map),
    turnArtifacts: expect.any(Map),
  });
  // The subagent prompt renders as the transcript's own user bubble (like the
  // main agent), not as a separate overview block: the first user message is
  // not hidden and no standalone prompt panel is shown.
  //
  // 日本語
  // サブエージェントのプロンプトは、（メインエージェントと同様に）トランスクリプト自身のユーザー吹き出しとして
  // 表示し、別枠の概要ブロックにはしない。つまり最初のユーザーメッセージは隠さず、独立したプロンプト欄も出さない。
  expect(latestMessageListProps.current?.['hideFirstUserMessage']).toBe(
    undefined,
  );
  expect(container.querySelector('pre[class*="prompt"]')).toBeNull();
  expect(messagesFromBlocks).toHaveBeenCalledWith(
    expect.any(Function),
    animationFrameBlocks,
  );

  const openOutput = latestMessageListProps.current?.[
    'onTurnOutputOpen'
  ] as (request: {
    id: 'review';
    kind: 'review';
    title: string;
    turnId: string;
    changes: [];
    workspaceCwd: string;
    workspaceId: string;
  }) => void;
  act(() => {
    openOutput({
      id: 'review',
      kind: 'review',
      title: 'Review',
      turnId: 'turn-1',
      changes: [],
      workspaceCwd: '/work/project',
      workspaceId: 'project-id',
    });
  });

  expect(onRightPanelOpen).toHaveBeenCalledWith({
    id: 'review',
    kind: 'review',
    title: 'Review',
    turnId: 'turn-1',
    changes: [],
    unfilteredChanges: [],
    sourceSessionId: 'subagent-session',
    workspaceCwd: '/work/project',
    workspaceId: 'project-id',
  });
});

// 【補足】パネル側のコンパクトモード（CompactModeContext）がサブエージェントのトランスクリプトにも伝わる。
it('renders the subagent transcript with compact mode when the panel provides it', async () => {
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'running',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <CompactModeContext.Provider value={true}>
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="agent-1"
            initialRootTool={
              {
                ...(messages[0] as Extract<Message, { role: 'tool_group' }>)
                  .tools[0],
                startTime: 40_000,
              } as ACPToolCall
            }
            workspaceCwd="/work/project"
          />
        </CompactModeContext.Provider>
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  const transcript = container.querySelector(
    '[data-testid="subagent-transcript"]',
  );
  expect(transcript?.getAttribute('data-compact-mode')).toBe('true');
});

// 【補足】サブエージェントの中でさらに起動されたサブエージェント（ネスト）を開くと、onOpenSubagent に
// 親セッション ID とワークスペースが渡る。呼び出し側が元のチャット ID を指定した場合はそれが優先される。
it('opens a nested subagent within the parent session scope', async () => {
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'completed',
  });
  const onOpenSubagent = vi.fn();
  container = document.createElement('div');
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
          workspaceCwd="/work/project"
          onOpenSubagent={onOpenSubagent}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  const nestedTool = {
    callId: 'nested-agent-1',
    toolName: 'agent',
    title: 'agent: nested',
    status: 'completed',
  } as ACPToolCall;
  act(() => latestOpenSubagent.current?.(nestedTool));
  expect(onOpenSubagent).toHaveBeenCalledWith(
    nestedTool,
    'parent-session',
    '/work/project',
  );
  act(() => latestOpenSubagent.current?.(nestedTool, 'original-chat-a'));
  expect(onOpenSubagent).toHaveBeenLastCalledWith(
    nestedTool,
    'original-chat-a',
    '/work/project',
  );
});

// 【補足】running を受け取った後に失敗が続く場合のバックオフ: 3 秒間隔で 3 回再試行（15 秒で計 5 回）した後は、
// 30 秒間隔に落として再試行を続ける（6 回目、7 回目）。
it('backs off polling after repeated failures following a running result', async () => {
  vi.useFakeTimers();
  workspaceClient.resolveSubagentSession
    .mockResolvedValueOnce({
      sessionId: 'subagent-session',
      status: 'running',
    })
    .mockRejectedValue(new Error('session unavailable'));
  container = document.createElement('div');
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(5);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(6);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(7);
});

// 【補足】失敗が 4 回続いて 30 秒間隔に落ちた後、ポーリングが成功（running）すると再試行回数がリセットされ、
// 次の失敗では再び 3 秒間隔で再試行する（42 秒で 6 回目が成功 → 48 秒までに 8 回）。
it('resets the retry budget after a running poll recovers', async () => {
  vi.useFakeTimers();
  const running = { sessionId: 'subagent-session', status: 'running' as const };
  workspaceClient.resolveSubagentSession
    .mockResolvedValueOnce(running)
    .mockRejectedValueOnce(new Error('outage 1'))
    .mockRejectedValueOnce(new Error('outage 2'))
    .mockRejectedValueOnce(new Error('outage 3'))
    .mockRejectedValueOnce(new Error('outage 4'))
    .mockResolvedValueOnce(running)
    .mockRejectedValue(new Error('new outage'));
  container = document.createElement('div');
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  await act(async () => vi.advanceTimersByTimeAsync(12_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(5);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(6);
  await act(async () => vi.advanceTimersByTimeAsync(6_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(8);
});

// 【補足】ファイルプレビューボタンを押して stat が保留中の間に再描画する。セッションが変わらなければ
// 保留していた結果で 1 回だけ右パネルにプレビュー（attachment）を開き、子セッションが別のものに
// 変わっていれば古い要求の結果ではプレビューを開かない（別セッションのファイルを誤って開かない）。
it.each([false, true])(
  'handles a pending file preview across a subagent rerender with session change=%s',
  async (changeSession) => {
    previewTest.enabled = true;
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent-session',
      status: 'running',
    });
    const onRightPanelOpen = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDetail = async () => {
      await act(async () => {
        root!.render(
          <I18nProvider language="en">
            <SubagentDetail
              sessionId="parent-session"
              rootToolCallId="agent-1"
              initialRootTool={
                (messages[0] as Extract<Message, { role: 'tool_group' }>)
                  .tools[0]
              }
              workspaceCwd="/work/project"
              onRightPanelOpen={onRightPanelOpen}
            />
          </I18nProvider>,
        );
      });
    };
    await renderDetail();
    const button = container.querySelector<HTMLButtonElement>(
      'button[title="View the current file"]',
    );
    expect(button).not.toBeNull();
    let resolveStat!: (value: { type: string }) => void;
    workspaceActions.stat.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStat = resolve;
      }),
    );
    await act(async () => button!.click());
    if (changeSession) connection.sessionId = 'another-subagent-session';
    await renderDetail();
    expect(workspaceActions.stat).toHaveBeenCalledTimes(2);
    await act(async () => resolveStat({ type: 'file' }));
    if (changeSession) {
      expect(onRightPanelOpen).not.toHaveBeenCalled();
    } else {
      expect(onRightPanelOpen).toHaveBeenCalledTimes(1);
      expect(onRightPanelOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'attachment',
          workspacePath: '/work/project/note.txt',
          workspaceCwd: '/work/project',
          sourceSessionId: 'subagent-session',
        }),
      );
    }
  },
);

// 【補足】停止（Stop）ボタンは単独のエージェントにだけ出し、ワークフロー（workflowRunId を持つ）配下のエージェントには
// 出さない（ワークフロー側の制御と衝突させないため【推測】）。押すと cancelSubagentSession(親ID, ツール呼び出しID) を呼ぶ。
it.each([true, false])(
  'only offers standalone agent cancellation (workflow=%s)',
  async (workflow) => {
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent-session',
      status: 'running',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="workflow-agent"
            initialRootTool={{
              callId: 'workflow-agent',
              toolName: 'agent',
              status: 'in_progress',
              rawOutput: {
                type: 'task_execution',
                ...(workflow ? { workflowRunId: 'wf-1' } : {}),
              },
            }}
          />
        </I18nProvider>,
      );
    });
    const stop = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    expect(Boolean(stop)).toBe(!workflow);
    if (stop) {
      workspaceClient.cancelSubagentSession.mockResolvedValue({
        cancelled: true,
      });
      await act(async () => stop.click());
      expect(workspaceClient.cancelSubagentSession).toHaveBeenCalledWith(
        'parent-session',
        'workflow-agent',
      );
    }
  },
);

// 【補足】サブエージェントのトランスクリプト内でスラッシュコマンドが報告した成果物（sessionArtifacts）を、
// 子セッションの成果物として addArtifact で 1 回だけ登録することを確認する。
it('registers reported artifacts for the subagent session (R6-1)', async () => {
  // The detail view runs under its own DaemonSessionProvider for the
  // subagent session; App's registration mount only covers the main session.
  // 日本語: 詳細ビューはサブエージェントのセッション用に独自の DaemonSessionProvider の下で動く。
  // App 側の登録処理のマウントはメインセッションしか対象にしていない。
  connection.catchingUp = false;
  connection.capabilities = { features: ['session_artifacts'] };
  sessionArtifactsState.hydrated = true;
  animationFrameBlocks.push({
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
  });
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'completed',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
          workspaceCwd="/work/project"
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(registrationActions.addArtifact).toHaveBeenCalledTimes(1);
  expect(registrationActions.addArtifact).toHaveBeenCalledWith({
    title: 'report',
    workspacePath: 'report.html',
    kind: 'html',
    storage: 'workspace',
  });
});
