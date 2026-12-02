// @vitest-environment jsdom

import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider, getTranslator } from '../../i18n';

// 【補足】このファイルの役割: SideTaskPanel.tsx（親セッションから派生した子セッション＝「サイドタスク」を
// 右パネル内で作成・表示するタブ。`/btw side` や保留中の質問の「詳細」から開かれる）の単体テスト。
// 呼び出し元は ArtifactPanel.tsx。デーモン SDK のフック群・セッション一覧コントローラー・ChatPane を
// すべてモックし、SideTaskPanel が「何を、いつ、どの引数で」呼ぶかを検証する。
// 検証の柱:
// 1. 子セッションの作成（成功・失敗・アンマウント後の完了・再試行）と clientId の長さ制限。
// 2. 復元された子セッションの ChatPane への props の受け渡し（ワークスペース・モデル管理ポリシー等）。
// 3. 初期プロンプト（/btw の質問や詳細プロンプト）の自動送信と、二重送信・不許可コマンドの防止。
// 4. 最初のプロンプトからのタブ名・セッション名付け（200 コードポイントで切る、再試行は最大 3 回）。
// 5. コマンド一覧（スナップショット）が届くまでの判定保留と 5 秒のタイムアウト通知。

// 【補足】vi.mock のファクトリと各テストで共有するモック状態。
// - connection: useConnection() が返す接続状態（commands が undefined ならコマンド一覧が未取得）
// - providerProps / latestChatPaneProps: モックした DaemonSessionProvider / ChatPane が受け取った props
// - sendPrompt: プロンプト送信。既定ではすぐに onAdmitted（デーモンに受理された通知）を呼ぶ
// - transcript: 会話履歴（blocks）と履歴ページングの状態
// - catalogController: セッション一覧（サイドバー）を更新するためのコントローラー

const {
  connection,
  providerProps,
  latestChatPaneProps,
  renameSession,
  sendPrompt,
  transcript,
  catalogController,
} = vi.hoisted(() => ({
  connection: {
    commands: undefined as Array<{ name: string; source: string }> | undefined,
    status: 'idle',
    sessionId: undefined as string | undefined,
    workspaceCwd: undefined as string | undefined,
    displayName: undefined as string | undefined,
    loadingTranscript: false,
    catchingUp: false,
  },
  providerProps: {
    current: undefined as Record<string, unknown> | undefined,
  },
  latestChatPaneProps: {
    current: undefined as Record<string, unknown> | undefined,
  },
  renameSession: vi.fn().mockResolvedValue(undefined),
  sendPrompt: vi.fn(
    async (
      _prompt: string,
      options?: {
        onAdmitted?: () => void;
      },
    ) => {
      options?.onAdmitted?.();
    },
  ),
  transcript: {
    blocks: [] as Array<{
      kind: string;
      text?: string;
      images?: Array<{ data: string; mimeType: string }>;
    }>,
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: undefined as string | undefined,
  },
  catalogController: {
    invalidateWorkspace: vi.fn(),
    sessionCreated: vi.fn(),
    promptAdmitted: vi.fn(),
    renamed: vi.fn(),
    turnCompleted: vi.fn(),
  },
}));

// 【補足】デーモン SDK のモック。DaemonSessionProvider は受け取った props（sessionId・clientId 等）を
// 記録して子要素をそのまま返すだけにする。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: {
    children: ReactNode;
    [key: string]: unknown;
  }) => {
    providerProps.current = props;
    return props.children;
  },
  useConnection: () => connection,
  useActions: () => ({ renameSession, sendPrompt }),
  useWorkspace: () => ({ client: {}, workspaceCwd: '/work/project' }),
  useTranscriptBlocks: () => transcript.blocks,
  useTranscriptHistory: () => transcript,
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogController,
}));

// 【補足】ChatPane（本物のチャット画面）は重いので、渡された props を記録して目印の div を返すだけにする。
// テストは latestChatPaneProps.current から onFirstPromptAdmitted などのコールバックを取り出して呼ぶ。
vi.mock('../ChatPane', () => ({
  ChatPane: (props: Record<string, unknown>) => {
    latestChatPaneProps.current = props;
    return <div data-testid="side-task-chat" />;
  },
}));

// 【補足】モック登録後に被テストモジュールを動的 import する（トップレベル await）。
const { SideTaskPanel } = await import('./SideTaskPanel');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】既に子セッション（side-session-1）が確定している状態のサイドタスクを描画する。
// props で個別の値を上書きできる。act() は呼び出し側で包む。
function renderSideTask(
  props: Partial<ComponentProps<typeof SideTaskPanel>> = {},
) {
  root!.render(
    <I18nProvider language="en">
      <SideTaskPanel
        tabId="side-task:side-session-1"
        sessionId="side-session-1"
        parentSessionId="parent-session"
        workspaceCwd="/work/project"
        title="Side task"
        createSession={vi.fn()}
        onCreated={vi.fn()}
        onTitleChange={vi.fn()}
        {...props}
      />
    </I18nProvider>,
  );
}

// 【補足】テスト間で共有モック状態が漏れないよう、すべて初期値に戻す。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  connection.commands = undefined;
  vi.useRealTimers();
  connection.status = 'idle';
  connection.sessionId = undefined;
  connection.workspaceCwd = undefined;
  connection.displayName = undefined;
  connection.loadingTranscript = false;
  connection.catchingUp = false;
  providerProps.current = undefined;
  latestChatPaneProps.current = undefined;
  transcript.blocks = [];
  transcript.hasMore = false;
  transcript.loading = false;
  transcript.capacityReached = false;
  transcript.paginationError = undefined;
  renameSession.mockClear();
  renameSession.mockResolvedValue(undefined);
  sendPrompt.mockClear();
  catalogController.invalidateWorkspace.mockClear();
  catalogController.promptAdmitted.mockClear();
  catalogController.renamed.mockClear();
});

// 【補足】sessionId 未確定（下書き）のタブを描画すると createSession(タブID, 親セッションID, タイトル) が呼ばれ、
// 作成後に onCreated で新しいセッション ID、onTitleChange で表示名が親へ通知される。
it('creates a side task and reports the new session id', async () => {
  const onCreated = vi.fn();
  const onTitleChange = vi.fn();
  const createSession = vi.fn().mockResolvedValue({
    sessionId: 'side-session-1',
    displayName: 'Side task',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          createSession={createSession}
          onCreated={onCreated}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(createSession).toHaveBeenCalledWith(
    'side-task:draft:1',
    'parent-session',
    'Side task',
  );
  expect(onCreated).toHaveBeenCalledWith('side-task:draft:1', 'side-session-1');
  expect(onTitleChange).toHaveBeenCalledWith('side-task:draft:1', 'Side task');
});

// 【補足】UUID を含む長いタブ ID と UUID の親セッション ID でも、DaemonSessionProvider に渡す
// clientId（side-task:<親>:<タブ>）が 128 文字以内に収まることを確認する。
it('keeps the derived clientId within the daemon limit for a details tab', async () => {
  // The daemon rejects client ids over 128 chars (MAX_CLIENT_ID_LENGTH).
  // A details tab id carries a uuid request id; with a uuid parent session
  // the derived `side-task:<parent>:<tabId>` must still fit. A longer id
  // 400s the pane's load and the initial prompt is never sent.
  //
  // 日本語
  // デーモンは 128 文字を超える client id を拒否する（MAX_CLIENT_ID_LENGTH）。
  // 詳細タブの ID には UUID の要求 ID が含まれる。親セッションも UUID の場合でも、導出した
  // `side-task:<parent>:<tabId>` は上限に収まらなければならない。長すぎる ID ではペインの読み込みが
  // 400 エラーになり、初期プロンプトが送信されない。
  const parentId = 'da424824-c6a7-4ce5-a5fd-9b12c9255bef';
  const requestId = '06a69fb6-7293-4f61-a279-e7b3963b1cd3';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({
      tabId: `side-task:details:${requestId}`,
      parentSessionId: parentId,
      sessionId: 'side-session-1',
    });
    await Promise.resolve();
  });

  const clientId = providerProps.current?.['clientId'];
  expect(typeof clientId).toBe('string');
  expect((clientId as string).length).toBeLessThanOrEqual(128);
});

// 【補足】作成中にタブを閉じた（アンマウント）後で作成が失敗しても、onError を呼ばない（閉じたタブのエラーを出さない）。
it('does not report a failed creation after the draft unmounts', async () => {
  let rejectCreation: ((error: Error) => void) | undefined;
  const createSession = vi.fn(
    () =>
      new Promise<never>((_resolve, reject) => {
        rejectCreation = reject;
      }),
  );
  const onError = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          createSession={createSession}
          onCreated={vi.fn()}
          onTitleChange={vi.fn()}
          onError={onError}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });
  act(() => root!.unmount());
  root = null;

  await act(async () => {
    rejectCreation?.(new Error('create failed'));
    await Promise.resolve();
  });

  expect(onError).not.toHaveBeenCalled();
});

// 【補足】作成中にタブを閉じても、作成に成功した場合は onCreated で親に通知する（作られた子セッションを
// 見失わないため）。ただし表示中のタブは無いのでタイトル変更は通知しない。
it('reports a successful creation after the draft unmounts', async () => {
  let resolveCreation:
    | ((value: { sessionId: string; displayName?: string }) => void)
    | undefined;
  const createSession = vi.fn(
    () =>
      new Promise<{ sessionId: string; displayName?: string }>((resolve) => {
        resolveCreation = resolve;
      }),
  );
  const onCreated = vi.fn();
  const onTitleChange = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          createSession={createSession}
          onCreated={onCreated}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });
  act(() => root!.unmount());
  root = null;

  await act(async () => {
    resolveCreation?.({
      sessionId: 'side-session-1',
      displayName: 'Created side task',
    });
    await Promise.resolve();
  });

  expect(onCreated).toHaveBeenCalledWith('side-task:draft:1', 'side-session-1');
  expect(onTitleChange).not.toHaveBeenCalled();
});

// 【補足】作成が失敗した後、props（タイトル）が変わっただけでは自動で再作成しない。ユーザーが「Try again」を
// 押したときにだけ、最新のタイトルで再作成する（意図しない子セッションの重複作成を防ぐ）。
it('does not retry creation after a prop change until the user requests it', async () => {
  const createSession = vi
    .fn()
    .mockRejectedValueOnce(new Error('create failed'))
    .mockResolvedValue({
      sessionId: 'side-session-1',
      displayName: 'Renamed task',
    });
  const onCreated = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const renderDraft = (title: string) => (
    <I18nProvider language="en">
      <SideTaskPanel
        tabId="side-task:draft:1"
        parentSessionId="parent-session"
        workspaceCwd="/work/project"
        title={title}
        createSession={createSession}
        onCreated={onCreated}
        onTitleChange={vi.fn()}
      />
    </I18nProvider>
  );

  await act(async () => {
    root!.render(renderDraft('Side task'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(createSession).toHaveBeenCalledOnce();

  await act(async () => {
    root!.render(renderDraft('Renamed task'));
    await Promise.resolve();
  });
  expect(createSession).toHaveBeenCalledOnce();

  await act(async () => {
    const retryButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Try again',
    );
    expect(retryButton).not.toBeUndefined();
    retryButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(createSession).toHaveBeenCalledTimes(2);
  expect(createSession).toHaveBeenLastCalledWith(
    'side-task:draft:1',
    'parent-session',
    'Renamed task',
  );
  expect(onCreated).toHaveBeenCalledWith('side-task:draft:1', 'side-session-1');
});

// 【補足】復元されたサイドタスク（既存の子セッション）を、メインと同じワークスペースでも別のワークスペースでも
// 正しく描画できること。ChatPane にはデーモン側の表示名・ワークスペース・埋め込みモード・各コールバックを渡し、
// 既にプロンプトがあるので名前付け用の onFirstPromptAdmitted は渡さない。Provider は自動接続する。
it.each(['/work/project', '/work/secondary'])(
  'renders a restored side task in its workspace %s',
  (workspaceCwd) => {
    connection.sessionId = 'side-session-1';
    connection.workspaceCwd = workspaceCwd;
    connection.displayName = 'Investigate flaky tests';
    connection.status = 'connected';
    transcript.blocks = [{ kind: 'user' }];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onTitleChange = vi.fn();
    const onRightPanelOpen = vi.fn();
    const onArtifactsChange = vi.fn();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SideTaskPanel
            tabId="side-task:side-session-1"
            sessionId="side-session-1"
            parentSessionId="parent-session"
            workspaceCwd={workspaceCwd}
            title="Side task"
            createSession={vi.fn()}
            onCreated={vi.fn()}
            onTitleChange={onTitleChange}
            onRightPanelOpen={onRightPanelOpen}
            onArtifactsChange={onArtifactsChange}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="side-task-chat"]'),
    ).not.toBeNull();
    expect(latestChatPaneProps.current).toMatchObject({
      title: 'Investigate flaky tests',
      workspaceCwd,
      embedded: true,
      onRightPanelOpen,
      onPaneArtifactsChange: onArtifactsChange,
    });
    expect(
      latestChatPaneProps.current?.['onFirstPromptAdmitted'],
    ).toBeUndefined();
    expect(providerProps.current).toMatchObject({
      sessionId: 'side-session-1',
      workspaceCwd,
      autoConnect: true,
    });
  },
);

// 【補足】利用不可のモデル一覧とそのツールチップ描画関数を ChatPane にそのまま渡すことを確認する。
it('threads unavailable models to its chat pane', () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const unavailableModels = [{ id: 'qwen-max', tooltip: 'Need Pro' }];
  const mountUnavailableModelTooltip = () => undefined;
  act(() => {
    renderSideTask({ unavailableModels, mountUnavailableModelTooltip });
  });
  expect(latestChatPaneProps.current?.unavailableModels).toEqual(
    unavailableModels,
  );
  expect(latestChatPaneProps.current?.mountUnavailableModelTooltip).toBe(
    mountUnavailableModelTooltip,
  );
});

// 【補足】ホストが指定したモデル管理ポリシー（追加・削除の可否）を ChatPane にそのまま渡す。
it('threads model management policy to its chat pane', () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const modelManagement = { allowAdd: false, allowDelete: false };
  act(() => {
    renderSideTask({ modelManagement });
  });
  expect(latestChatPaneProps.current?.modelManagement).toEqual(modelManagement);
});

// 【補足】モデル追加が禁止されている（allowAdd: false）とき、初期プロンプトがモデル設定コマンド（組み込みの /auth）なら
// 送信せず、警告を 1 回だけ出し、onInitialPromptRefused で親にプロンプトの破棄を依頼する。
// 開き直し（再マウント）後も警告や送信が繰り返されないことも確認する。
it('does not send a disabled model setup command as the initial side-task prompt', async () => {
  connection.commands = [{ name: 'auth', source: 'builtin-command' }];
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onImageIngestionNotice = vi.fn();
  const onInitialPromptRefused = vi.fn();
  await act(async () => {
    renderSideTask({
      initialPrompt: '/auth',
      modelManagement: { allowAdd: false },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(onImageIngestionNotice).toHaveBeenCalledTimes(1);
  expect(onImageIngestionNotice).toHaveBeenCalledWith(
    'warning',
    'Adding models is disabled by the host.',
  );
  // The refusal must be terminal for the tab: the parent is told to drop the
  // stored prompt, so a later remount neither re-toasts nor replays it.
  // 日本語: 拒否はタブにとって最終的なものでなければならない。親には保存済みプロンプトの破棄が伝えられるので、
  // 後で再マウントしてもトースト通知を繰り返したり、プロンプトを再実行したりしない。
  expect(onInitialPromptRefused).toHaveBeenCalledWith(
    'side-task:side-session-1',
  );

  await act(async () => root!.unmount());
  root = createRoot(container);
  await act(async () => {
    renderSideTask({
      initialPrompt: undefined,
      modelManagement: { allowAdd: false },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(onImageIngestionNotice).toHaveBeenCalledTimes(1);
  expect(sendPrompt).not.toHaveBeenCalled();
});

// 【補足】一度拒否した初期プロンプトは、後からホストがモデル追加を許可しても再送しない（拒否は確定的）。
it('does not replay a refused initial prompt after the host re-allows adds', async () => {
  connection.commands = [{ name: 'auth', source: 'builtin-command' }];
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onImageIngestionNotice = vi.fn();
  const onInitialPromptRefused = vi.fn();
  await act(async () => {
    renderSideTask({
      initialPrompt: '/auth',
      modelManagement: { allowAdd: false },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(onInitialPromptRefused).toHaveBeenCalledWith(
    'side-task:side-session-1',
  );
  expect(sendPrompt).not.toHaveBeenCalled();

  await act(async () => root!.unmount());
  root = createRoot(container);
  await act(async () => {
    renderSideTask({
      initialPrompt: undefined,
      modelManagement: { allowAdd: true },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(sendPrompt).not.toHaveBeenCalled();
});

// 【補足】セッションワークフロー機能の有効フラグを ChatPane に渡す。
it('threads sessionWorkflowEnabled to its chat pane', () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Investigate flaky tests';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask({ sessionWorkflowEnabled: true });
  });

  expect(latestChatPaneProps.current?.sessionWorkflowEnabled).toBe(true);
});

// 【補足】復元された空の（まだプロンプトが無い）子セッションでは、最初のプロンプトが受理されたときに
// その本文でセッション名を変更し（renameSession）、セッション一覧とタブ名にも反映する。
it('names a restored empty side task from its first prompt', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Investigate restored task');
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledWith('Investigate restored task');
  expect(catalogController.renamed).toHaveBeenCalledWith(
    '/work/project',
    'side-session-1',
    'Investigate restored task',
  );
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    'Investigate restored task',
    true,
  );
});

// 【補足】画像だけのプロンプト（本文なし）しか無い場合は、まだ名前の元になる本文が無いので、
// 最初の本文で名前を付ける仕組み（onFirstPromptAdmitted）を有効なままにする。
it('keeps first-text naming available after an image-only user prompt', () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  transcript.blocks = [
    {
      kind: 'user',
      images: [{ data: 'Ym1w', mimeType: 'image/bmp' }],
    },
  ];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask();
  });

  expect(latestChatPaneProps.current?.['onFirstPromptAdmitted']).toEqual(
    expect.any(Function),
  );
});

// 【補足】タイトルは先頭 200 文字で切るが、UTF-16 のコード単位ではなくコードポイント単位で数える。
// 絵文字（サロゲートペア＝2 コード単位）を途中で切って壊さないことを確認する（199 文字 + 絵文字 = 200）。
it('truncates the first-prompt title by code point, not code unit', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  const longPrompt = `${'a'.repeat(199)}\u{1F600} trailing`;
  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )(longPrompt);
    await Promise.resolve();
  });

  const expected = `${'a'.repeat(199)}\u{1F600}`;
  expect(renameSession).toHaveBeenCalledWith(expected);
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    expected,
    true,
  );
});

// 【補足】/btw の質問（initialPrompt）を最初のプロンプトとして自動送信し、受理されたらセッション一覧へ通知し、
// その質問でセッション名・タブ名を付ける。
it('sends the /btw question as the first side-task prompt', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  await act(async () => {
    renderSideTask({
      initialPrompt: 'Explain the current implementation',
      modelManagement: { allowAdd: false },
      onTitleChange,
    });
    await Promise.resolve();
  });

  expect(sendPrompt).toHaveBeenCalledWith(
    'Explain the current implementation',
    expect.objectContaining({ onAdmitted: expect.any(Function) }),
  );
  expect(renameSession).toHaveBeenCalledWith(
    'Explain the current implementation',
  );
  expect(catalogController.promptAdmitted).toHaveBeenCalledWith(
    '/work/project',
    'side-session-1',
  );
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    'Explain the current implementation',
    true,
  );
});

// 【補足】子セッションに既にユーザーのプロンプトがある（前回送信済み）場合、保持されている初期プロンプトを再送しない。
it('does not re-send a retained initial prompt to a child that already has a user prompt', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user', text: 'the explanation already ran' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the pending question' });
    await Promise.resolve();
  });

  expect(sendPrompt).not.toHaveBeenCalled();
});

// 【補足】子セッションの唯一のプロンプトが画像・ファイル・リソースリンクだけ（本文は空）の場合も、
// 空のセッションではないとみなして初期プロンプトを再送しない。
it.each([
  ['image', { images: [{ data: 'AQID', mimeType: 'image/png' }] }],
  ['file', { files: [{ name: 'notes.txt', mimeType: 'text/plain' }] }],
  [
    'resource link',
    {
      resourceLinks: [
        {
          type: 'resource_link',
          uri: 'file:///tmp/notes.txt',
          name: 'notes.txt',
        },
      ],
    },
  ],
])(
  'does not re-send a retained initial prompt to a child whose only user prompt is %s-only',
  async (_label, media) => {
    connection.sessionId = 'side-session-1';
    connection.displayName = 'Side task';
    connection.status = 'connected';
    // Media-only prompts submit with empty text; the child is not empty.
    // 日本語: メディアだけのプロンプトは本文が空で送信されるが、その子セッションは空ではない。
    transcript.blocks = [{ kind: 'user', text: '', ...media }];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      renderSideTask({ initialPrompt: 'Explain the pending question' });
      await Promise.resolve();
    });

    expect(sendPrompt).not.toHaveBeenCalled();
  },
);

// 【補足】保留中の質問の「詳細」から開いた子セッションの名前が、定型の指示文ではなく質問の内容から付くことを
// 英語・簡体字中国語の両方で確認する（getTranslator で実際の詳細プロンプト文面を生成して使う）。
it.each([
  ['en', 'The main session is waiting'],
  ['zh-CN', '主会话正在等我'],
])(
  'names a details child from the question, not the instruction boilerplate (%s)',
  async (language, boilerplatePrefix) => {
    // R1-1 / R2-4: both the EN and zh-CN details prompts lead with the question
    // snapshot so the generic first-prompt naming (first 200 code points) yields
    // a question-derived title rather than the identical instruction prefix.
    //
    // 日本語
    // R1-1 / R2-4: 英語版・zh-CN 版のどちらの詳細プロンプトも質問のスナップショットを先頭に置く。
    // そのため汎用の「最初のプロンプトによる名前付け」（先頭 200 コードポイント）は、毎回同じ指示文の
    // 冒頭ではなく、質問から導かれたタイトルになる。
    connection.sessionId = 'side-session-1';
    connection.displayName = 'Side task';
    connection.status = 'connected';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const question = 'Which cache backend should the session use?';
    const questions = `1. ${question}\n   - SQLite: local file database\n   - Redis: in-memory store`;
    const detailsPrompt = getTranslator(language as 'en' | 'zh-CN')(
      'askUser.detailsPrompt',
      { questions },
    );

    await act(async () => {
      renderSideTask({
        initialPrompt: detailsPrompt,
        modelManagement: { allowAdd: false },
      });
      await Promise.resolve();
    });

    expect(sendPrompt).toHaveBeenCalledWith(
      detailsPrompt,
      expect.objectContaining({ onAdmitted: expect.any(Function) }),
    );
    const title = renameSession.mock.calls[0]?.[0] as string;
    expect(title).toContain(question);
    expect(title.startsWith(boilerplatePrefix)).toBe(false);
  },
);

// 【補足】詳細プロンプト（askUser.detailsPrompt）の文面自体のテスト。ページ全体の言語指定が含まれ、
// それが HTML 生成指示の直後に置かれていること、質問が先頭にあること、ASD-STE100（簡潔な技術英語の規格）や
// 出力先 .qwen/tmp/ の指示が残っていることを確認する。
it.each([
  [
    'en',
    'every heading, body sentence, list item, and label must be in English',
    'self-contained single-file HTML (inline CSS, no external resources). Language requirement: write the entire page in English',
  ],
  [
    'zh-CN',
    '整页必须用简体中文写作',
    '（内联 CSS，不引用外部资源）。语言要求：整页必须用简体中文写作',
  ],
])(
  'details prompt carries a whole-page language requirement (%s)',
  (language, requirement, placement) => {
    const prompt = getTranslator(language as 'en' | 'zh-CN')(
      'askUser.detailsPrompt',
      { questions: '1. Which cache backend?' },
    );
    expect(prompt).toContain(requirement);
    // Pin placement, not just presence: the language requirement must sit
    // immediately after the HTML instruction, not buried late in the prompt.
    // 日本語: 存在だけでなく位置も固定する。言語指定は HTML 指示の直後に置かれていなければならず、
    // プロンプトの後半に埋もれてはならない。
    expect(prompt).toContain(placement);
    // The question snapshot still leads (question-derived naming) and the
    // instruction tokens survive the language strengthening.
    // 日本語: 質問のスナップショットは引き続き先頭にあり（質問由来の名前付けのため）、
    // 言語指定を強化しても指示のキーワードは残っている。
    expect(prompt.startsWith('1. Which cache backend?')).toBe(true);
    expect(prompt).toContain('ASD-STE100');
    expect(prompt).toContain('.qwen/tmp/');
  },
);

// 【補足】履歴の読み込み中は「空のセッションか」を判断できないので送信を待ち、読み込み完了後に 1 回だけ送信する。
it('sends a retained initial prompt once transcript loading completes', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  connection.loadingTranscript = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the pending question' });
    await Promise.resolve();
  });
  expect(sendPrompt).not.toHaveBeenCalled();

  connection.loadingTranscript = false;
  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the pending question' });
    await Promise.resolve();
  });
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  expect(sendPrompt).toHaveBeenCalledWith(
    'Explain the pending question',
    expect.objectContaining({ onAdmitted: expect.any(Function) }),
  );
});

// 【補足】接続先のワークスペースがタブのワークスペースと異なる場合は、受理後のセッション一覧の更新
// （promptAdmitted / renamed）を行わない（別ワークスペースの一覧を誤って書き換えない）。
it('does not patch a different workspace after side-task admission', async () => {
  connection.sessionId = 'side-session-1';
  connection.workspaceCwd = '/work/other';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the current implementation' });
    await Promise.resolve();
  });

  expect(catalogController.promptAdmitted).not.toHaveBeenCalled();
  expect(catalogController.renamed).not.toHaveBeenCalled();
});

// 【補足】さらに古い履歴がある（hasMore）復元セッションは空ではないので、名前付けを無効にする。
it('does not rename a restored side task when older history exists', () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Existing task';
  connection.status = 'connected';
  transcript.hasMore = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask({ title: 'Existing task' });
  });

  expect(
    latestChatPaneProps.current?.['onFirstPromptAdmitted'],
  ).toBeUndefined();
});

// 【補足】履歴が不完全（読み込み中・保持上限に到達・ページング失敗）なときは空かどうか判断できないので、
// 名前付けを無効にする（既存セッションを誤って改名しない）。
it.each([
  ['loading', { loading: true }],
  ['capacity reached', { capacityReached: true }],
  ['pagination failed', { paginationError: 'history unavailable' }],
])('does not rename when transcript history is incomplete: %s', (_, state) => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  Object.assign(transcript, state);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask();
  });

  expect(
    latestChatPaneProps.current?.['onFirstPromptAdmitted'],
  ).toBeUndefined();
});

// 【補足】新規作成したサイドタスク（shouldNameFromFirstPrompt=true）は最初のプロンプトで名前を付ける。
// その後、名前付け済み（false）で開き直すと名前付けが無効になることも確認する。
it('names a newly created side task from its first prompt', async () => {
  connection.sessionId = 'side-session-1';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          sessionId="side-session-1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          shouldNameFromFirstPrompt
          createSession={vi.fn()}
          onCreated={vi.fn()}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Investigate cache invalidation');
    await Promise.resolve();
  });

  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:draft:1',
    'Investigate cache invalidation',
    true,
  );
  expect(renameSession).toHaveBeenCalledWith('Investigate cache invalidation');

  act(() => {
    root!.render(null);
  });
  transcript.blocks = [{ kind: 'user' }];
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          sessionId="side-session-1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Investigate cache invalidation"
          shouldNameFromFirstPrompt={false}
          createSession={vi.fn()}
          onCreated={vi.fn()}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
  });

  expect(
    latestChatPaneProps.current?.['onFirstPromptAdmitted'],
  ).toBeUndefined();
});

// 【補足】名前変更（renameSession）が一時的に失敗しても再試行し、成功してから「名前付け完了」
// （onTitleChange の第 3 引数 true）を通知する。エラーは報告しない。
it('retries the first-prompt title before marking it complete', async () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  renameSession
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockResolvedValueOnce(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  const onError = vi.fn();
  act(() => {
    renderSideTask({
      tabId: 'side-task:draft:1',
      shouldNameFromFirstPrompt: true,
      onTitleChange,
      onError,
    });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Retry this title');
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledTimes(2);
  expect(renameSession).toHaveBeenNthCalledWith(1, 'Retry this title');
  expect(renameSession).toHaveBeenNthCalledWith(2, 'Retry this title');
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:draft:1',
    'Retry this title',
    true,
  );
  expect(onError).not.toHaveBeenCalled();
});

// 【補足】名前変更の再試行は最大 3 回（FIRST_PROMPT_RENAME_ATTEMPTS）までで、すべて失敗したら完了扱いにせず、
// 最後のエラーを onError で報告する。
it('bounds first-prompt title retries and reports the final failure', async () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  const failure = new Error('persistent failure');
  renameSession.mockRejectedValue(failure);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  const onError = vi.fn();
  act(() => {
    renderSideTask({
      tabId: 'side-task:draft:1',
      shouldNameFromFirstPrompt: true,
      onTitleChange,
      onError,
    });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Keep this title');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledTimes(3);
  expect(onTitleChange).not.toHaveBeenCalledWith(
    'side-task:draft:1',
    'Keep this title',
    true,
  );
  expect(onError).toHaveBeenCalledWith(failure, 'Failed to name side task');
});

// 【補足】コマンド一覧が届く前は /auth が組み込みのモデル設定コマンドかどうか判定できないので、送信も拒否もせず待つ。
// 一覧が届き、auth がプロジェクト独自のコマンド（組み込みを上書き）と分かったら通常どおり送信する。
it('waits for the command snapshot before classifying an initial project auth command', async () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const props = {
    initialPrompt: '/auth acme',
    modelManagement: { allowAdd: false },
    onInitialPromptRefused: vi.fn(),
  };
  await act(async () => {
    renderSideTask(props);
  });
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
  connection.commands = [
    { name: 'clear', source: 'builtin-command' },
    { name: 'auth', source: 'project' },
  ];
  await act(async () => {
    renderSideTask(props);
  });
  expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(
    '/auth acme',
    expect.anything(),
  );
  expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
});

// 【補足】偽タイマーで、コマンド一覧が 5 秒経っても届かない場合に「プロンプトは保持して後で確認する」旨の警告を
// ちょうど 1 回出す（4,999ms では出ない）。拒否も送信もしない。その後一覧が届くと、間に別のプロンプトが
// 送られていなければ（interveningPrompt=false）保持していた初期プロンプトを送り、送られていれば送らない。
// 警告がそれ以上繰り返されないことも確認する。
it.each([false, true])(
  'keeps an unresolved initial prompt after the metadata timeout (intervening prompt=%s)',
  async (interveningPrompt) => {
    vi.useFakeTimers();
    connection.sessionId = 'side-session-1';
    connection.status = 'connected';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const props = {
      initialPrompt: '/auth acme',
      modelManagement: { allowAdd: false },
      onInitialPromptRefused: vi.fn(),
      onImageIngestionNotice: vi.fn(),
    };
    await act(async () => {
      renderSideTask(props);
    });
    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(props.onImageIngestionNotice).not.toHaveBeenCalled();
    await act(async () => {
      renderSideTask({ ...props });
      vi.advanceTimersByTime(1);
    });
    expect(props.onImageIngestionNotice).toHaveBeenCalledExactlyOnceWith(
      'warning',
      'Command information is still unavailable. Your side-task prompt has been kept and will be checked when it loads.',
    );
    expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    if (interveningPrompt)
      transcript.blocks = [{ kind: 'user', text: 'another question' }];
    connection.commands = [
      { name: 'clear', source: 'builtin-command' },
      { name: 'auth', source: 'project' },
    ];
    await act(async () => {
      renderSideTask(props);
    });
    expect(sendPrompt).toHaveBeenCalledTimes(interveningPrompt ? 0 : 1);
    expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(props.onImageIngestionNotice).toHaveBeenCalledTimes(1);
  },
);
