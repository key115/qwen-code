// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

// 【補足】このファイルの役割: ManagedWorkspaceNavigation.tsx（サイドバーで Managed セッションを Workspace ごとに
// グループ化して表示するナビゲーション。呼び出し元は ManagedSessionsPage.tsx）のテスト。主な検証内容:
// 1. サーバーが返す Workspace ID でのグループ化（空・既定・一覧のページ外・未割り当ての各グループ）
// 2. 実行中インジケーター、選択状態（aria-current）、行内アクションと行選択の独立性
// 3. 検索による絞り込み、Workspace 一覧のページング（ID 重複排除）、一覧取得失敗時の扱い
// 4. 成果物ライブラリ（artifact library）ボタンの表示条件、開閉状態の保存キーがプロバイダー単位であること
// いずれもセッション一覧の再取得（provider.listSessions）は行わず、親から渡された sessions を使う。

// 【補足】テスト用のセッション要約を作るヘルパー。workspaceId を省略すると Workspace 未割り当てになる。
// `...(cond ? {...} : {})` は条件付きでプロパティを足すイディオム（cond が偽ならプロパティ自体を持たない）。
function session(
  sessionId: string,
  workspaceId?: string,
): ManagedAgentSessionSummary {
  return {
    sessionId,
    title: `Task ${sessionId}`,
    ...(workspaceId ? { workspace: { workspaceId, cwdRelative: '.' } } : {}),
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
  };
}

// 【補足】基準となる Workspace（ID 'a'、表示名 'Project'、新規セッション作成可）。
const workspace = {
  workspaceId: 'a',
  displayName: 'Project',
  state: 'active',
  canCreateSession: true,
};

describe('Managed workspace navigation', () => {
  let container: HTMLDivElement;
  let root: Root;
  let provider: ManagedAgentProvider;
  let props: ComponentProps<typeof ManagedWorkspaceNavigation>;
  const list = vi.fn();
  const selectSession = vi.fn();
  const selectWorkspace = vi.fn();

  // 【補足】ManagedAgentProvider の最小モックを組み立てる。Workspace 一覧取得（workspaceBinding.list）が主な入力。
  // subscribeEvents は何も流さない非同期ジェネレーター（async *）。localStorage は開閉状態の保存先なので毎回クリアする。
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    list.mockResolvedValue({ data: [workspace], supported: true });
    provider = {
      storageKey: 'provider:a',
      canCancel: true,
      workspaceBinding: {
        agentId: 'agent',
        list,
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      listSessions: vi.fn(),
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
    props = {
      provider,
      clientId: 'client',
      sessions: [session('one', 'a')],
      sessionId: 'one',
      active: true,
      search: '',
      revision: 0,
      onSelectWorkspace: selectWorkspace,
      onSelectSession: selectSession,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  // 【補足】props の一部を上書きして（再）描画する。Partial<T> は T の全プロパティを省略可能にした型。
  // 同じ root への再描画は props 更新として扱われるので、状態変化（実行中→完了など）を再現できる。
  async function render(overrides: Partial<typeof props> = {}) {
    props = { ...props, ...overrides };
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedWorkspaceNavigation {...props} />
        </I18nProvider>,
      ),
    );
  }

  // 【補足】data-managed-workspace 属性で Workspace グループ要素を取得する（'' は未割り当てグループ）。
  function group(id: string) {
    return container.querySelector<HTMLElement>(
      `[data-managed-workspace="${id}"]`,
    )!;
  }

  // 【補足】Workspace 'a'（セッションあり）・'b'（空で「No sessions」）・既定 Workspace・一覧に無い
  // Workspace 'unpaged'（セッションから推定したグループ）・未割り当て（''）の 5 グループが出ること、
  // 'b' の新規作成ボタンで onSelectWorkspace('b') が呼ばれ、一覧外の 'unpaged' では作成ボタンが無効なこと、
  // セッション選択時に Workspace ID も渡されることを検証。
  it('groups by server identity, including empty, default, unpaged and unbound workspaces', async () => {
    list.mockResolvedValue({
      data: [workspace, { ...workspace, workspaceId: 'b' }],
      defaultWorkspace: {
        ...workspace,
        workspaceId: 'default',
        displayName: 'Default',
      },
      supported: true,
    });
    await render({
      sessions: [
        session('one', 'a'),
        session('outside', 'unpaged'),
        session('old'),
      ],
    });
    expect(group('a').textContent).toContain('Task one');
    expect(group('b').textContent).toContain('No sessions');
    expect(group('default').textContent).toContain('Default');
    expect(group('unpaged').textContent).toContain('Task outside');
    expect(group('').textContent).toContain('Task old');
    expect(container.querySelectorAll('[data-managed-workspace]')).toHaveLength(
      5,
    );
    expect(provider.listSessions).not.toHaveBeenCalled();
    await act(async () =>
      group('b')
        .querySelector<HTMLButtonElement>('button[title="New session"]')!
        .click(),
    );
    expect(selectWorkspace).toHaveBeenCalledWith('b');
    expect(
      group('unpaged').querySelector<HTMLButtonElement>(
        'button[title="New session"]',
      )!.disabled,
    ).toBe(true);
    await act(async () =>
      group('unpaged')
        .querySelector<HTMLElement>('[data-managed-session-id="outside"]')!
        .click(),
    );
    expect(selectSession).toHaveBeenCalledWith('outside', 'unpaged');
  });

  // 【補足】ナビゲーションが非アクティブ（会話が裏に隠れている）ときは aria-current を付けないがクリックは可能、
  // アクティブになったら選択中セッションに aria-current="page" が付くことを検証。
  it('keeps background navigation clickable without marking a hidden conversation current', async () => {
    await render({ active: false });
    expect(container.querySelector('[aria-current]')).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-managed-session-id="one"]')!
        .click(),
    );
    expect(selectSession).toHaveBeenCalledWith('one', 'a');
    await render({ active: true });
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe(
      'Task one',
    );
  });

  // 【補足】セッションのフェーズ（phase）ごとに、daemon 版と同じ「実行中」インジケーター（データ属性と
  // role="status" の両方）を出すかどうかを検証。created（受付前）と終了系（completed / failed / cancelled）は
  // 実行中扱いしない。インジケーターがあっても行のクリックで選択できることも確認する。
  it.each([
    ['created', false],
    ['admitted', true],
    ['runtime_starting', true],
    ['agent_running', true],
    ['waiting_runtime', true],
    ['tool_running', true],
    ['cancelling', true],
    ['completed', false],
    ['failed', false],
    ['cancelled', false],
  ] as const)(
    'uses daemon running indicators for %s',
    async (phase, running) => {
      await render({
        sessions: [{ ...session('one', 'a'), phase }],
        active: false,
      });
      const row = container.querySelector('[data-managed-session-id="one"]')!;
      expect(
        Boolean(row.querySelector('[data-web-shell-session-running]')),
      ).toBe(running);
      expect(
        Boolean(row.querySelector('[role="status"][aria-label="Running"]')),
      ).toBe(running);
      expect(row.getAttribute('aria-current')).toBeNull();
      await act(async () => (row as HTMLElement).click());
      expect(selectSession).toHaveBeenCalledWith('one', 'a');
    },
  );

  // 【補足】実行中から完了に変わったら 2 種類のインジケーターが両方消え、選択状態は維持されることを検証。
  it('removes both running indicators when a task settles without changing selection', async () => {
    await render({
      sessions: [{ ...session('one', 'a'), phase: 'agent_running' }],
    });
    expect(
      group('a').querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    await render({ sessions: [session('one', 'a')] });
    expect(
      group('a').querySelector('[data-web-shell-session-running]'),
    ).toBeNull();
    expect(
      group('a').querySelector('[role="status"][aria-label="Running"]'),
    ).toBeNull();
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe(
      'Task one',
    );
  });

  // 【補足】renderSessionActions で行内に差し込んだアクション（アーカイブ）ボタンのクリックは
  // 行の選択（onSelectSession）を引き起こさず、行自体のクリックでは選択されることを検証。
  it('keeps lifecycle actions independent from selecting a running session', async () => {
    const archive = vi.fn();
    await render({
      sessions: [{ ...session('one', 'a'), phase: 'agent_running' }],
      renderSessionActions: (item) => (
        <button onClick={archive} aria-label={`Archive ${item.sessionId}`}>
          Archive
        </button>
      ),
    });
    const row = container.querySelector<HTMLElement>(
      '[data-managed-session-id="one"]',
    )!;
    const action = container.querySelector<HTMLButtonElement>(
      '[aria-label="Archive one"]',
    )!;
    expect(
      row.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    expect(row.contains(action)).toBe(true);
    await act(async () => action.click());
    expect(archive).toHaveBeenCalledOnce();
    expect(selectSession).not.toHaveBeenCalled();
    await act(async () => row.click());
    expect(selectSession).toHaveBeenCalledWith('one', 'a');
  });

  // 【補足】検索語はセッション名（'two'）にも Workspace 名（'project'、大文字小文字無視）にも一致し、
  // 一致しないグループは非表示になること、検索のたびに Workspace 一覧を再取得しない（list は 1 回）ことを検証。
  it('filters by common workspace or session search without reloading the catalog', async () => {
    list.mockResolvedValue({
      data: [
        workspace,
        { ...workspace, workspaceId: 'b', displayName: 'Other' },
      ],
      supported: true,
    });
    await render({
      sessions: [session('one', 'a'), session('two', 'b')],
      search: 'two',
    });
    expect(container.querySelector('[data-managed-workspace="a"]')).toBeNull();
    expect(group('b').textContent).toContain('Task two');
    await render({ search: 'project' });
    expect(group('a').textContent).toContain('Task one');
    expect(container.querySelector('[data-managed-workspace="b"]')).toBeNull();
    expect(list).toHaveBeenCalledOnce();
  });

  // 【補足】Workspace 一覧は「さらに読み込む」を押したときだけ次カーソルで取得し、同じ ID（'a'）は
  // 新しい情報（表示名 'Updated'）で上書きして重複させないこと、onWorkspacesChange に統合後の一覧が渡ることを検証。
  it('loads workspace pages explicitly and deduplicates IDs without fetching sessions again', async () => {
    const onWorkspacesChange = vi.fn();
    list
      .mockResolvedValueOnce({
        data: [workspace],
        nextCursor: 'next',
        supported: true,
      })
      .mockResolvedValueOnce({
        data: [
          { ...workspace, displayName: 'Updated' },
          { ...workspace, workspaceId: 'c', displayName: 'Third' },
        ],
        supported: true,
      });
    await render({ onWorkspacesChange });
    expect(container.querySelector('[data-managed-workspace="c"]')).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Load more Workspace"]')!
        .click(),
    );
    expect(list).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: 'next' }),
    );
    expect(group('a').textContent).toContain('Updated');
    expect(group('c').textContent).toContain('Third');
    expect(
      container.querySelectorAll('[data-managed-workspace="a"]'),
    ).toHaveLength(1);
    expect(provider.listSessions).not.toHaveBeenCalled();
    expect(onWorkspacesChange).toHaveBeenLastCalledWith([
      { ...workspace, displayName: 'Updated' },
      { ...workspace, workspaceId: 'c', displayName: 'Third' },
    ]);
  });

  // 【補足】一覧取得が成功（supported）なら既定 Workspace も含めて onWorkspacesChange に渡し、
  // revision 変更による再取得が失敗したとき、または supported: false のときは空配列を渡して
  // タスク作成先の選択肢を消すことを検証。
  it('projects the supported default catalog and removes task choices after discovery fails', async () => {
    const onWorkspacesChange = vi.fn();
    const defaultWorkspace = {
      ...workspace,
      workspaceId: 'default',
      displayName: 'Default',
    };
    list
      .mockResolvedValueOnce({
        data: [workspace],
        defaultWorkspace,
        supported: true,
      })
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ data: [workspace], supported: false });
    await render({ onWorkspacesChange });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith([
      workspace,
      defaultWorkspace,
    ]);
    await render({ revision: 1 });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith([]);
    await render({ revision: 2 });
    expect(onWorkspacesChange).toHaveBeenLastCalledWith([]);
  });

  // 【補足】Workspace 一覧取得が失敗してもエラー（role="alert"）を出しつつ既存セッションの履歴は表示し続け、
  // 新規作成ボタンは無効にすること、revision が増えた（作成後の更新）ら再取得してエラーが消えることを検証。
  it('retains reachable history when workspace discovery fails and refreshes after creation', async () => {
    list
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce({
        data: [workspace, { ...workspace, workspaceId: 'new' }],
        supported: true,
      });
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Permission denied',
    );
    expect(group('a').textContent).toContain('Task one');
    expect(
      group('a').querySelector<HTMLButtonElement>(
        'button[title="New session"]',
      )!.disabled,
    ).toBe(true);
    await render({ revision: 1 });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(group('new')).not.toBeNull();
  });

  // 【補足】サーバーが artifactLibrary を示し、プロバイダーが workspaceArtifacts と toolResults を持つ場合に
  // 成果物ライブラリボタンが出て、押すと Workspace ID と表示名で onOpenArtifactLibrary が呼ばれ、
  // Workspace 選択は起きないことを検証。`as never` は型チェックを通すための強制キャスト。
  it('opens the artifact library with the workspace identity and label', async () => {
    const openLibrary = vi.fn();
    list.mockResolvedValue({
      data: [workspace],
      supported: true,
      artifactLibrary: true,
    });
    await render({
      provider: {
        ...provider,
        workspaceArtifacts: { listArtifacts: vi.fn() },
        toolResults: { canDownload: false } as never,
      },
      onOpenArtifactLibrary: openLibrary,
    });
    await act(async () =>
      group('a')
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Artifact library: Project"]',
        )!
        .click(),
    );
    expect(openLibrary).toHaveBeenCalledWith('a', 'Project');
    expect(selectWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】成果物ライブラリボタンの表示に必要な 3 条件（サーバーの artifactLibrary、プロバイダーの
  // workspaceArtifacts、toolResults）のどれか 1 つでも欠けるとボタンを出さないことを検証。
  it.each([
    ['the page omits the capability', false, true, true],
    ['the provider lacks the workspace reader', true, false, true],
    ['the provider lacks the session reader', true, true, false],
  ] as const)(
    'hides the artifact library entry when %s',
    async (_name, artifactLibrary, workspaceArtifacts, toolResults) => {
      list.mockResolvedValue({
        data: [workspace],
        supported: true,
        artifactLibrary,
      });
      await render({
        provider: {
          ...provider,
          ...(workspaceArtifacts
            ? { workspaceArtifacts: { listArtifacts: vi.fn() } }
            : {}),
          ...(toolResults
            ? { toolResults: { canDownload: false } as never }
            : {}),
        },
        onOpenArtifactLibrary: vi.fn(),
      });
      expect(
        group('a').querySelector(
          'button[aria-label="Artifact library: Project"]',
        ),
      ).toBeNull();
    },
  );

  // 【補足】Workspace の開閉状態の保存はプロバイダー（storageKey）単位であることを検証。
  // provider:a で閉じた Workspace 'a' も、provider:b に切り替えると既定の展開状態に戻る。
  it('scopes expansion preferences to the provider even for the same workspace ID', async () => {
    await render({ active: false });
    await act(async () =>
      group('a').querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
    );
    expect(
      group('a')
        .querySelector('[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    await render({ provider: { ...provider, storageKey: 'provider:b' } });
    expect(
      group('a')
        .querySelector('[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
  });
});
