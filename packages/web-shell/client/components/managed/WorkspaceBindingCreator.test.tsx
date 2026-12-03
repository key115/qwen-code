// @vitest-environment jsdom

// 【補足】このファイルの役割: WorkspaceBindingCreator.tsx（Managed エージェントの「新規セッション作成画面」）の
// コンポーネントテスト。Workspace（作業対象のプロジェクト領域）の選択・作業ディレクトリ（cwd）の上書き、
// 最初のプロンプト付きのセッション作成、モデル（Agent）・承認モード（approval mode / policy）の選択、
// Git worktree（独立した作業ツリー）での作成、Skills の取り込み、リモート（SSH）Workspace の登録、
// 引き継ぎ（handoff）下書きなどを検証する。
// - 本番の呼び出し元: ManagedSessionsPage.tsx が <WorkspaceBindingCreator> を描画する。
// - 中心となるテーマは「不確実（uncertain）な作成要求の回復」: 応答が失われた（ネットワーク断など）場合でも、
//   sessionStorage（managed-pending-storage.ts）に保存した「凍結（freeze）された要求」と冪等性キー
//   （idempotency key：同じ要求の再送をサーバーが重複処理しないための ID）を使い、再描画・リロード後に
//   同一内容で再送または結果の読み戻し（read-back）だけを行うこと。
// - ChatEditor（共通の入力欄）は vi.mock で軽量な代替に置き換え、渡された props を editorMocks.props に記録して
//   テストから onSubmit などを直接呼べるようにしている。
// - provider（ManagedAgentProvider）はサーバー API の代わりとなる vi.fn() の集合で、beforeEach で毎回作り直す。
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../../customization';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedSessionOptions,
  ManagedSessionWorktree,
  ManagedSessionWorktreeOptions,
} from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import * as pendingStorage from './managed-pending-storage';
import type { ManagedCreationSkillsSource } from './managed-creation-skills';
import { getSlashCommandCompletionResult } from '../../completions/slashCompletion';

// 【補足】vi.hoisted() の中身は vi.mock() より前（モジュール読み込み時）に評価されるため、
// モックファクトリーから参照する値はここで用意する（AGENTS.md のテストの注意点どおり）。
// props: モック ChatEditor が最後に受け取った props。clear/setText/getText: エディタの命令的ハンドル（ref）の代替。
const editorMocks = vi.hoisted(() => ({
  props: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
  clear: vi.fn(),
  setText: vi.fn(),
  getText: vi.fn(() => ''),
}));

// 【補足】ChatEditor を差し替えるモック。本物のリッチエディタの代わりに、Workspace 選択 UI
// （本物の WorkspaceSelector）と gitContextControl（worktree 選択チップなど）だけを描画する。
// forwardRef + useImperativeHandle で、親が ref 経由で呼ぶ clear/setText/getText をモック関数に繋ぐ。
vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  const { WorkspaceSelector } = await import('../WorkspaceSelector');
  return {
    ChatEditor: forwardRef<
      EditorHandle,
      ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    >((props, ref) => {
      editorMocks.props = props;
      useImperativeHandle(
        ref,
        () =>
          ({
            clear: editorMocks.clear,
            setText: editorMocks.setText,
            getText: editorMocks.getText,
          }) as EditorHandle,
      );
      return (
        <div data-testid="shared-editor">
          <WorkspaceSelector
            workspaces={props.workspaces ?? []}
            selectedWorkspaceCwd={props.selectedWorkspaceCwd}
            alwaysVisible={props.workspaceSelectorAlwaysVisible}
            disabled={props.workspaceSelectionDisabled}
            busy={props.workspaceMutationBusy}
            scratchSupported={props.scratchWorkspaceSupported ?? false}
            existingFolderSupported={
              props.existingFolderWorkspaceSupported ?? false
            }
            onSelectWorkspace={props.onSelectWorkspace ?? (() => {})}
            onCreateScratch={props.onCreateScratchWorkspace ?? (() => {})}
            onOpenExistingFolder={props.onOpenExistingWorkspace ?? (() => {})}
            menuItems={props.workspaceMenuItems}
          />
          {props.gitContextControl}
        </div>
      );
    }),
  };
});

// 【補足】既定のテスト用 Workspace（有効で、セッション作成が許可されている）。
const workspace = {
  workspaceId: 'ws-a',
  displayName: 'A',
  state: 'active',
  canCreateSession: true,
};

describe('WorkspaceBindingCreator', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createEmpty: ReturnType<typeof vi.fn>;
  let getSession: ReturnType<typeof vi.fn>;
  let onCreated: ReturnType<typeof vi.fn>;
  let onAbandoned: ReturnType<typeof vi.fn>;
  let onSelectWorkspace: ReturnType<typeof vi.fn>;
  let onWorkspaceCreated: ReturnType<typeof vi.fn>;
  let provider: ManagedAgentProvider;
  let creationSkills: ManagedCreationSkillsSource | undefined;

  // 【補足】マイクロタスク（Promise の then）を 8 回ぶん消化し、連鎖した非同期処理を進めるヘルパー。
  async function flush() {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  }

  // 【補足】WorkspaceBindingCreator を描画するヘルパー。
  // interactive: 操作可能な状態か（false は画面が隠れている／Local モード中などを表す）。
  // strict: React StrictMode で包むか（開発時に effect が 2 回実行されても壊れないかを確認する）。
  // workspaceId: 外部（ナビゲーション）から指定された Workspace。extra: 追加 props。customization: ホストの UI カスタマイズ。
  async function render(
    interactive = true,
    strict = false,
    workspaceId?: string,
    extra: Partial<ComponentProps<typeof WorkspaceBindingCreator>> = {},
    customization: WebShellCustomization = {},
  ) {
    await act(async () => {
      const content = (
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={customization}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              onCreated={onCreated}
              onAbandoned={onAbandoned}
              workspaceId={workspaceId}
              onSelectWorkspace={onSelectWorkspace}
              onWorkspaceCreated={onWorkspaceCreated}
              interactive={interactive}
              creationSkills={creationSkills}
              {...extra}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>
      );
      root.render(strict ? <StrictMode>{content}</StrictMode> : content);
      await flush();
    });
    await act(flush);
  }

  // 【補足】表示テキストが label と一致するボタンを探してクリックするヘルパー（見つからなければ失敗）。
  async function click(label: string) {
    const button = [...document.querySelectorAll('button')].find(
      (item) => item.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  // 【補足】Workspace のセレクトを開き、表示名 label の選択肢（role="option"）を選ぶヘルパー。
  async function chooseWorkspace(label: string) {
    await act(async () => {
      container
        .querySelector<HTMLElement>('#managed-workspace-select')!
        .click();
    });
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((item) => item.textContent === label);
    expect(option).toBeDefined();
    await act(async () => option!.click());
  }

  // 【補足】「Workspace」メニューボタンを開いて（Radix のメニューは click ではなく pointerdown で開く）、
  // label のメニュー項目（role="menuitem"）を実行するヘルパー。
  async function workspaceAction(label: string) {
    await act(async () => {
      container
        .querySelector<HTMLElement>('button[aria-label="Workspace"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    const item = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((entry) => entry.textContent === label);
    expect(item).toBeDefined();
    await act(async () => {
      item!.click();
      await flush();
    });
  }

  // 【補足】作業ディレクトリ編集ダイアログを開いて入力欄の値が value であることを確認し、キャンセルで閉じる。
  async function expectWorkingDirectory(value: string) {
    await workspaceAction('Working directory');
    expect(
      document.querySelector<HTMLInputElement>('#managed-workspace-cwd')?.value,
    ).toBe(value);
    await click('cancel');
  }

  // 【補足】各テスト前に、モック・sessionStorage（回復用の保存領域）・provider を初期状態に戻し、新しい React ルートを作る。
  // provider は最小構成（Workspace 一覧・取得・空作成のみ）。直接作成や worktree などは各テストで
  // directCreation() などのヘルパーを使って機能（capability）を足していく。
  beforeEach(() => {
    creationSkills = undefined;
    vi.clearAllMocks();
    editorMocks.props = undefined;
    editorMocks.getText.mockReturnValue('');
    sessionStorage.clear();
    createEmpty = vi.fn();
    getSession = vi.fn();
    onCreated = vi.fn();
    onAbandoned = vi.fn();
    onSelectWorkspace = vi.fn();
    onWorkspaceCreated = vi.fn();
    provider = {
      storageKey: 'host:scope-a:agent-a:workspace-v1',
      canCancel: false,
      workspaceBinding: {
        agentId: 'agent-a',
        list: vi.fn().mockResolvedValue({
          data: [workspace],
          defaultWorkspace: workspace,
          supported: true,
        }),
        get: vi.fn().mockResolvedValue(workspace),
        createEmpty,
      },
      listSessions: vi.fn(),
      getSession,
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  // 【補足】アンマウントと DOM 片付けに加え、偽タイマー（vi.useFakeTimers）を使ったテストの後始末として実タイマーに戻す。
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  // 【補足】リモート（SSH）登録で作られる想定の Workspace。スプレッド構文 `...workspace` で既定値を複製して一部を上書きする。
  const remoteWorkspace = {
    ...workspace,
    workspaceId: 'ws-remote',
    displayName: 'Remote project',
  };

  // 【補足】引き継ぎ（handoff：別セッションの内容を新規セッションの下書きとして渡す）の検証。
  // it.each で「引き継ぎ元の Agent がプリセットにある／無い」2 パターンを実行する。
  // 下書きテキストがエディタに 1 回だけ入り、Workspace・cwd・Agent が引き継がれ、切り詰め（truncated）の
  // 注意（32 KiB）が表示される一方、セッション作成や送信は一切行われない（ユーザーが確認・編集してから送る）ことを確認する。
  it.each([
    { handoffAgent: 'agent-b', presetAgents: ['agent-a', 'agent-b'] },
    { handoffAgent: 'agent-a', presetAgents: ['agent-b'] },
  ])(
    'prepares an editable handoff with the permitted Workspace, cwd and Agent $handoffAgent without creating or sending',
    async ({ handoffAgent, presetAgents }) => {
      const createSession = directCreation();
      provider.workspaceBinding!.modelPresets = presetAgents.map((agentId) => ({
        agentId,
        label: agentId,
      }));
      await render(true, true, undefined, {
        handoff: {
          sourceSessionId: 'original',
          workspaceId: 'ws-a',
          cwdRelative: 'project',
          agentId: handoffAgent,
          text: 'Historical reference',
          truncated: true,
        },
      });
      expect(editorMocks.setText).toHaveBeenCalledTimes(1);
      expect(editorMocks.setText).toHaveBeenCalledWith('Historical reference');
      expect(editorMocks.props?.composerScopeKey).toContain(
        ':new:handoff:original',
      );
      expect(editorMocks.props?.currentModel).toBe(handoffAgent);
      expect(provider.workspaceBinding!.get).toHaveBeenCalledWith(
        'ws-a',
        expect.anything(),
      );
      expect(container.textContent).toContain('Review and edit this handoff');
      expect(container.textContent).toContain('32 KiB');
      await expectWorkingDirectory('project');
      expect(createSession).not.toHaveBeenCalled();
      expect(createEmpty).not.toHaveBeenCalled();
      expect(onCreated).not.toHaveBeenCalled();
    },
  );

  // 【補足】引き継ぎ先 Workspace へのアクセス権が失われていた（get が拒否）場合、エラーを表示し、
  // 送信を試みてもセッション作成が行われない（通常の受付制御がそのまま効く）ことを検証する。
  it('keeps a lost Workspace grant behind the existing admission controls for handoff drafts', async () => {
    const createSession = directCreation();
    vi.mocked(provider.workspaceBinding!.get).mockRejectedValue(
      new Error('access denied'),
    );
    await render(true, false, 'ws-private', {
      handoff: {
        sourceSessionId: 'original',
        workspaceId: 'ws-private',
        cwdRelative: '.',
        text: 'Review this',
        truncated: false,
      },
    });
    expect(container.textContent).toContain('access denied');
    await act(async () => {
      editorMocks.props!.onSubmit(
        'Attempt after lost grant',
        undefined,
        undefined,
        vi.fn(),
      );
      await flush();
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(createEmpty).not.toHaveBeenCalled();
  });

  // 【補足】リモート Workspace 登録機能（registration）を provider に追加するヘルパー。
  // listNodes: 登録先マシン（ノード）一覧、checkDirectory: ディレクトリの事前確認（正規化パスを返す）、
  // create: 登録操作の開始（非同期操作 ID を返す）、query: 操作状態の問い合わせ。
  function enableRegistration() {
    const registration = {
      listNodes: vi.fn().mockResolvedValue({
        supported: true,
        data: [{ nodeId: 'mac', displayName: 'Remote Mac' }],
      }),
      checkDirectory: vi.fn().mockResolvedValue({
        nodeId: 'mac',
        canonicalPath: '/projects/example',
        platform: 'darwin',
      }),
      create: vi.fn().mockResolvedValue({
        operationId: 'registration-a',
        type: 'workspace_create',
        status: 'completed',
        workspaceId: 'ws-remote',
        replayed: false,
      }),
      query: vi.fn().mockResolvedValue({
        operationId: 'registration-a',
        type: 'workspace_create',
        status: 'completed',
        workspaceId: 'ws-remote',
        replayed: false,
      }),
    };
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      registration,
    };
    vi.mocked(provider.workspaceBinding.get).mockResolvedValue(remoteWorkspace);
    return registration;
  }

  // 【補足】input 要素に値を入力するヘルパー。React が差し替えた setter を回避するため、プロトタイプの
  // 本来の value setter を直接呼んでから input イベントを発火し、React の onChange を確実に動かす。
  async function typeInput(id: string, value: string) {
    await act(async () => {
      const input = document.getElementById(id) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  // 【補足】リモート登録ダイアログを開き、マシン「Remote Mac」を選び、ディレクトリと表示名を入力して
  // 「Check directory」まで進めるヘルパー。direct=true ならエディタの onOpenExistingWorkspace から直接開く。
  async function openRegistration(direct = false) {
    if (direct)
      await act(async () => editorMocks.props!.onOpenExistingWorkspace!());
    else await click('Add Workspace');
    await act(async () =>
      document.getElementById('managed-runtime-node')!.click(),
    );
    const machine = [...document.querySelectorAll('[role="option"]')].find(
      (item) => item.textContent === 'Remote Mac',
    );
    expect(machine).toBeDefined();
    await act(async () => (machine as HTMLElement).click());
    await typeInput('managed-runtime-directory', '/projects/link');
    await typeInput('managed-runtime-name', 'Remote project');
    await click('Check directory');
  }

  // 【補足】ノード一覧取得が 401/403/404（未認証・権限なし・未対応）で失敗したら、リモート登録の入口自体を隠すことを検証。
  it.each([401, 403, 404])(
    'hides remote registration when node discovery returns %s',
    async (status) => {
      const registration = enableRegistration();
      registration.listNodes.mockRejectedValue(
        new JavaManagedAgentHttpError(status, 'unavailable', 'Unavailable'),
      );
      directCreation();
      await render();
      expect(editorMocks.props!.existingFolderWorkspaceSupported).toBe(false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(registration.create).not.toHaveBeenCalled();
    },
  );

  // 【補足】サーバーが登録機能を未対応（supported: false）またはノードが 0 件なら「Add Workspace」を表示しないことを検証。
  it('keeps the registration entry hidden when disabled or no nodes are authorized', async () => {
    const registration = enableRegistration();
    registration.listNodes.mockResolvedValue({ supported: false, data: [] });
    await render();
    expect(container.textContent).not.toContain('Add Workspace');
    expect(registration.create).not.toHaveBeenCalled();
  });

  // 【補足】リモート Workspace 登録の正常系。ディレクトリ確認 → 冪等性キー付きで登録 → 作成された Workspace を
  // 読み戻して選択する。事前に上書きした作業ディレクトリ（local-project）は捨てられ、新 Workspace の既定 cwd
  // （remote-project）になる。登録だけではセッションは作られないことも確認する。
  it('registers and selects a remote Workspace without creating a Session', async () => {
    const registration = enableRegistration();
    const createSession = directCreation();
    vi.mocked(provider.workspaceBinding!.get).mockResolvedValue({
      ...remoteWorkspace,
      defaultCwdRelative: 'remote-project',
    });
    await render();
    await workspaceAction('Working directory');
    await typeInput('managed-workspace-cwd', 'local-project');
    await click('save');
    expect(editorMocks.props!.existingFolderWorkspaceSupported).toBe(true);
    await openRegistration(true);
    expect(registration.checkDirectory).toHaveBeenCalledWith(
      { nodeId: 'mac', path: '/projects/link' },
      expect.objectContaining({ clientId: 'client-a' }),
    );
    await click('Register Workspace');
    expect(registration.create).toHaveBeenCalledWith(
      {
        nodeId: 'mac',
        path: '/projects/example',
        displayName: 'Remote project',
      },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(provider.workspaceBinding!.get).toHaveBeenCalledWith(
      'ws-remote',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-remote');
    await expectWorkingDirectory('remote-project');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    expect(createEmpty).not.toHaveBeenCalled();
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-remote');
    expect(onWorkspaceCreated).toHaveBeenCalledOnce();
  });

  // 【補足】確認済みのパスを変更したら確認結果は無効になり、再確認するまで登録ボタンが無効になることを検証。
  it('requires a new directory check after changing the machine path', async () => {
    const registration = enableRegistration();
    await render();
    await openRegistration();
    await typeInput('managed-runtime-directory', '/different/path');
    const register = [...document.querySelectorAll('button')].find(
      (item) => item.textContent === 'Register Workspace',
    );
    expect(register!.disabled).toBe(true);
    await click('Register Workspace');
    expect(registration.create).not.toHaveBeenCalled();
  });

  // 【補足】ディレクトリ確認がサーバーの権限チェック（403）で拒否されたら、権限エラーを表示して登録しないことを検証。
  it('does not register a directory rejected by server authorization', async () => {
    const registration = enableRegistration();
    registration.checkDirectory.mockRejectedValue(
      new JavaManagedAgentHttpError(403, 'forbidden', 'Forbidden'),
    );
    await render();
    await openRegistration();
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toContain('does not have permission');
    await click('Register Workspace');
    expect(registration.create).not.toHaveBeenCalled();
  });

  // 【補足】登録要求の応答が失われた（TypeError＝ネットワーク断を模擬）後に再マウント（ページ再読み込み相当）しても、
  // ダイアログが入力ロック状態で復元され、「確認を続ける」で同じ内容・同じ冪等性キーで再送されることを検証。
  // 同じキーなのでサーバー側で二重登録にならない。
  it('replays a lost registration response using the frozen key after a refresh', async () => {
    const registration = enableRegistration();
    registration.create.mockRejectedValueOnce(new TypeError('Lost response'));
    await render();
    await openRegistration();
    await click('Register Workspace');
    const original = registration.create.mock.calls[0];
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      (document.getElementById('managed-runtime-directory') as HTMLInputElement)
        .disabled,
    ).toBe(true);
    await click('Continue confirming registration');
    expect(registration.create).toHaveBeenCalledTimes(2);
    expect(registration.create.mock.calls[1][0]).toEqual(original[0]);
    expect(registration.create.mock.calls[1][1].idempotencyKey).toBe(
      original[1].idempotencyKey,
    );
    expect(provider.workspaceBinding!.get).toHaveBeenCalledWith(
      'ws-remote',
      expect.objectContaining({ clientId: 'client-a' }),
    );
  });

  // 【補足】登録が受理され running（実行中）になった後、状態問い合わせ（query）の応答が失われた場合の検証。
  // 偽タイマーで 1 秒進めると「未確認」警告が出る。再マウント後は、新規登録が無効化されていても
  // 受理済みの操作 ID だけを問い合わせ続け、create は再送しない。
  it('polls only the accepted operation after a lost read, including when new registrations are disabled', async () => {
    vi.useFakeTimers();
    const registration = enableRegistration();
    registration.create.mockResolvedValue({
      operationId: 'registration-a',
      type: 'workspace_create',
      status: 'running',
      replayed: false,
    });
    registration.query.mockRejectedValueOnce(new TypeError('Lost read'));
    await render();
    await openRegistration();
    await click('Register Workspace');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'unconfirmed',
    );
    await act(async () => root.unmount());
    registration.listNodes.mockResolvedValue({ supported: false, data: [] });
    root = createRoot(container);
    await render();
    expect(registration.create).toHaveBeenCalledOnce();
    expect(registration.query).toHaveBeenCalledTimes(2);
    expect(registration.query.mock.calls[1][0]).toBe('registration-a');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】登録自体は完了したが、作成された Workspace を読み戻すと権限が無い（canCreateSession: false）場合、
  // ダイアログを閉じずに元の操作を保持し、再確認では create を再送せず同じ操作 ID を query することを検証。
  it('keeps the original operation when completed Workspace read-back denies access', async () => {
    const registration = enableRegistration();
    vi.mocked(provider.workspaceBinding!.get).mockResolvedValue({
      ...remoteWorkspace,
      canCreateSession: false,
    });
    await render();
    await openRegistration();
    await click('Register Workspace');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toContain('does not have permission');
    vi.mocked(provider.workspaceBinding!.get).mockResolvedValue(
      remoteWorkspace,
    );
    await click('Continue confirming registration');
    expect(registration.create).toHaveBeenCalledOnce();
    expect(registration.query).toHaveBeenCalledWith(
      'registration-a',
      expect.objectContaining({ clientId: 'client-a' }),
    );
  });

  // The server reconciles a blocked registration from its machine (D7-2),
  // so the dialog keeps querying it: a button while it stays open, and a
  // fresh query each time it opens, without remounting or a discarded draft.
  //
  // 日本語
  // サーバーはブロックされた登録をマシン側から調停（reconcile）する（設計ドキュメントの D7-2）。
  // そのためダイアログはその登録を問い合わせ続ける。開いている間はボタンで、開くたびに新しい問い合わせで行い、
  // 再マウントや下書きの破棄は必要としない。
  // 【補足】recovery_blocked は「サーバーが自動回復できず止まっている」状態。後の query で completed に変われば
  // Workspace を読み戻して選択し、sessionStorage の回復記録を消してダイアログを閉じる。
  it('completes a blocked registration from a later query without remounting', async () => {
    const registration = enableRegistration();
    const blocked = {
      operationId: 'registration-blocked',
      type: 'workspace_create',
      status: 'recovery_blocked',
      failureCode: 'workspace_registration_failed',
      replayed: false,
    };
    registration.create.mockResolvedValueOnce(blocked);
    registration.query.mockResolvedValueOnce({
      ...blocked,
      status: 'completed',
      workspaceId: 'ws-remote',
    });
    const storageKey = `qwen-managed-ssh-workspace-registration:${provider.storageKey}`;
    await render();
    await openRegistration();
    await click('Register Workspace');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'has not confirmed',
    );
    await click('Continue confirming registration');
    expect(registration.query).toHaveBeenCalledWith(
      'registration-blocked',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(provider.workspaceBinding!.get).toHaveBeenCalledWith(
      'ws-remote',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(sessionStorage.getItem(storageKey)).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】ブロック中にダイアログを閉じても問い合わせは走らず、再度開いたときに 1 回問い合わせる。
  // 結果が failed なら失敗を表示し、回復記録を消して入力を再び編集可能にすることを検証。
  it('queries a blocked registration again when the dialog reopens', async () => {
    const registration = enableRegistration();
    const blocked = {
      operationId: 'registration-blocked',
      type: 'workspace_create',
      status: 'recovery_blocked',
      failureCode: 'workspace_registration_failed',
      replayed: false,
    };
    registration.create.mockResolvedValueOnce(blocked);
    registration.query.mockResolvedValueOnce({ ...blocked, status: 'failed' });
    const storageKey = `qwen-managed-ssh-workspace-registration:${provider.storageKey}`;
    await render();
    await openRegistration();
    await click('Register Workspace');
    await click('Close');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(registration.query).not.toHaveBeenCalled();
    await click('Add Workspace');
    expect(registration.query).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Registration failed',
    );
    expect(sessionStorage.getItem(storageKey)).toBeNull();
    expect(
      (document.getElementById('managed-runtime-directory') as HTMLInputElement)
        .disabled,
    ).toBe(false);
  });

  // 【補足】管理者の確認が必要なブロック（ssh_runtime_version_conflict）の場合の検証。
  // 1. 回復記録（操作 ID と冪等性キー）が sessionStorage に保存され、再マウント後も問い合わせで状態を確認する。
  // 2. 「Start another registration」を押すと、確認済みのブラウザ側下書きだけを消し、入力を編集可能に戻す。
  // 3. 新しいパスでの再登録は新しい冪等性キーで送られ、古い操作は再問い合わせしない。
  it('clears only a confirmed blocked browser draft before starting another registration', async () => {
    const registration = enableRegistration();
    const blocked = {
      operationId: 'registration-blocked',
      type: 'workspace_create',
      status: 'recovery_blocked',
      failureCode: 'ssh_runtime_version_conflict',
      replayed: false,
    };
    registration.create.mockResolvedValueOnce(blocked);
    registration.query.mockResolvedValueOnce(blocked);
    const storageKey = `qwen-managed-ssh-workspace-registration:${provider.storageKey}`;
    await render();
    await openRegistration();
    await click('Register Workspace');
    const originalKey = registration.create.mock.calls[0][1].idempotencyKey;
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'administrator review',
    );
    expect(JSON.parse(sessionStorage.getItem(storageKey)!)).toMatchObject({
      operationId: 'registration-blocked',
      idempotencyKey: originalKey,
    });
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(registration.query).toHaveBeenCalledWith(
      'registration-blocked',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(
      (document.getElementById('managed-runtime-directory') as HTMLInputElement)
        .disabled,
    ).toBe(true);
    await click('Start another registration');
    expect(sessionStorage.getItem(storageKey)).toBeNull();
    expect(registration.create).toHaveBeenCalledOnce();
    expect(registration.query).toHaveBeenCalledOnce();
    expect(provider.workspaceBinding!.get).not.toHaveBeenCalledWith(
      'ws-remote',
      expect.anything(),
    );
    expect(
      (document.getElementById('managed-runtime-directory') as HTMLInputElement)
        .disabled,
    ).toBe(false);
    await typeInput('managed-runtime-directory', '/projects/another');
    registration.checkDirectory.mockResolvedValue({
      nodeId: 'mac',
      canonicalPath: '/projects/another',
      platform: 'darwin',
    });
    await click('Check directory');
    await click('Register Workspace');
    expect(registration.create).toHaveBeenCalledTimes(2);
    expect(registration.create.mock.calls[1][0].path).toBe('/projects/another');
    expect(registration.create.mock.calls[1][1].idempotencyKey).not.toBe(
      originalKey,
    );
    expect(registration.query).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(storageKey)).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】sessionStorage に回復記録がある状態で StrictMode（effect が 2 回実行される）で描画しても、
  // create を再送せず query だけで回復し、登録済み Workspace が選択されることを検証。
  it('recovers the original registration under React StrictMode effect replay', async () => {
    const registration = enableRegistration();
    sessionStorage.setItem(
      `qwen-managed-ssh-workspace-registration:${provider.storageKey}`,
      JSON.stringify({
        nodeId: 'mac',
        path: '/projects/example',
        displayName: 'Remote project',
        idempotencyKey: 'original',
        operationId: 'registration-a',
      }),
    );
    directCreation();
    await render(true, true);
    expect(registration.create).not.toHaveBeenCalled();
    expect(registration.query).toHaveBeenCalled();
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-remote');
    expect(editorMocks.props!.existingFolderWorkspaceSupported).toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】送信前に回復記録を保存できない（sessionStorage.setItem が例外）なら、登録要求を送らないことを検証。
  // 応答が失われた場合に回復できなくなるため「保存できなければ送らない」設計。
  // Storage のプロトタイプをスパイして例外を投げさせ、finally で必ず元に戻している。
  it('does not send a registration when its recovery record cannot be persisted', async () => {
    const registration = enableRegistration();
    await render();
    await openRegistration();
    const storage = vi
      .spyOn(Object.getPrototypeOf(sessionStorage) as Storage, 'setItem')
      .mockImplementation(() => {
        throw new Error('Storage unavailable');
      });
    try {
      await click('Register Workspace');
      expect(registration.create).not.toHaveBeenCalled();
      expect(
        document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
      ).toContain('session storage is unavailable');
    } finally {
      storage.mockRestore();
    }
  });

  // 【補足】「最初の入力付きで直接セッションを作成する」機能（workspaceBinding.createSession）とモデルプリセットを
  // provider に追加するヘルパー。getSession は作成後の読み戻し（read-back）で返るセッション情報。
  // 戻り値の createSession モックで、作成要求の内容や回数を検証できる。
  function directCreation() {
    const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-a' });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      createSession,
      modelPresets: [
        { agentId: 'agent-a', label: 'Model A' },
        { agentId: 'agent-b', label: 'Model B' },
      ],
    };
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    return createSession;
  }

  // 【補足】worktree 付きで作成されたときにサーバーが割り当てる worktree 情報（preparing＝準備中）のフィクスチャ。
  const createdWorktree: ManagedSessionWorktree = {
    id: 'worktree-a',
    sessionId: 'session-a',
    workspaceId: 'ws-a',
    state: 'preparing',
    branch: 'worktree-managed-a',
    baseCommit: 'a'.repeat(40),
    cwdRelative: '.qwen-managed-session-worktrees/a',
    operationId: 'operation-a',
    revision: 1,
  };

  // 【補足】worktree 付き作成を可能にするヘルパー。directCreation に加え、承認モード選択・セッションオプション・
  // worktree の選択肢（sessionWorktrees.options：ブランチ一覧や現在ブランチ）を設定し、読み戻し結果に worktree を含める。
  function worktreeCreation() {
    const createSession = directCreation();
    provider.workspaceBinding!.list = vi.fn().mockResolvedValue({
      data: [workspace],
      defaultWorkspace: workspace,
      supported: true,
      supportsApprovalModeSelection: true,
    });
    provider.workspaceBinding!.getSessionOptions = vi.fn().mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      inputAttachments: true,
    });
    const options = vi.fn().mockResolvedValue({
      supported: true,
      baseCommit: 'a'.repeat(40),
      branches: ['main', 'topic'],
      currentBranch: 'main',
    });
    provider.sessionWorktrees = {
      options,
      list: vi.fn().mockResolvedValue({ data: [] }),
      inspect: vi.fn(),
      cleanup: vi.fn(),
    };
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      initialApprovalMode: 'default',
      workspace: {
        workspaceId: 'ws-a',
        cwdRelative: createdWorktree.cwdRelative,
      },
      worktree: createdWorktree,
    });
    return { createSession, options };
  }

  // 【補足】入力欄の worktree チップを開き「Worktree」のラジオを選ぶヘルパー。偽タイマーで 200ms 進めて
  // ポップオーバーの遅延処理を完了させる（呼び出し側で vi.useFakeTimers() が必要）。
  async function selectWorktree() {
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="managed-worktree-chip"]',
        )!
        .click();
    });
    const option = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((button) => button.textContent?.startsWith('Worktree'));
    expect(option).toBeDefined();
    await act(async () => option!.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
  }

  // 【補足】worktree の選択 UI が、画面上部の独立したフォーム（fieldset/ラジオ）ではなく共通入力欄内のチップとして
  // 表示され、現在ブランチ（main）が表示されることを検証。選択肢の取得は Workspace と cwd を指定して行われる。
  it('puts Managed worktree selection in the shared composer instead of a top-level fieldset', async () => {
    vi.useFakeTimers();
    const { options } = worktreeCreation();
    options.mockResolvedValue({
      supported: true,
      baseCommit: 'a'.repeat(40),
      branches: ['topic', 'main'],
      currentBranch: 'main',
    });
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    const editor = container.querySelector('[data-testid="shared-editor"]');
    expect(
      editor?.querySelector('[data-testid="managed-worktree-chip"]')
        ?.textContent,
    ).toContain('main');
    expect(
      container.querySelector('input[name="managed-worktree-mode"]'),
    ).toBeNull();
    expect(container.querySelector('legend')).toBeNull();
    expect(options).toHaveBeenLastCalledWith(
      { workspaceId: 'ws-a', cwdRelative: '.' },
      expect.objectContaining({ clientId: 'client-a' }),
    );
  });

  // 【補足】worktree を選ばずにピッカーを開いただけでも、実際の現在ブランチを再取得して表示を更新する
  // （ブランチ名が renamed に変わっていたら反映）ことを検証。再取得時に baseRef（起点ブランチ）は送らない。
  it('refreshes the actual branch when opening the picker without selecting worktree', async () => {
    vi.useFakeTimers();
    const { options } = worktreeCreation();
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    options.mockResolvedValue({
      supported: true,
      branches: ['main'],
      currentBranch: 'renamed',
    });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="managed-worktree-chip"]',
        )!
        .click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(
      container.querySelector('[data-testid="managed-worktree-chip"]')
        ?.textContent,
    ).toContain('renamed');
    expect(document.querySelector('[role="radio"]')?.textContent).toContain(
      'renamed',
    );
    expect(options.mock.calls.at(-1)?.[0]).not.toHaveProperty('baseRef');
  });

  // 【補足】worktree が未対応（submodule を含むなど）でも、現在のディレクトリでの作成は妨げない
  // （入力欄は有効のまま、未対応理由は表示しない）ことを検証。
  it('does not block current-directory use when only worktree preparation is unsupported', async () => {
    vi.useFakeTimers();
    const { options } = worktreeCreation();
    options.mockResolvedValue({
      supported: false,
      reason: 'worktree_submodule_unsupported',
      branches: [],
      currentBranch: 'main',
    });
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(
      container.querySelector('[data-testid="managed-worktree-chip"]')
        ?.textContent,
    ).toContain('main');
    expect(editorMocks.props!.disabled).toBe(false);
    expect(container.textContent).not.toContain(
      'worktree_submodule_unsupported',
    );
  });

  // 【補足】非同期応答の競合（race condition）の検証。ws-a のブランチ取得が保留中に ws-b へ切り替え、
  // その後で ws-a の古い応答が届いても無視し、ws-b のブランチ（feature/b）を表示し続けることを確認する。
  // resolveFirst に Promise の resolve を取り出しておき、任意のタイミングで古い応答を返している。
  it('ignores a previous workspace branch response after selecting another workspace', async () => {
    vi.useFakeTimers();
    const { options } = worktreeCreation();
    const other = { ...workspace, workspaceId: 'ws-b', displayName: 'B' };
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace, other],
      defaultWorkspace: workspace,
      supported: true,
      supportsApprovalModeSelection: true,
    });
    provider.workspaceBinding!.get = vi
      .fn()
      .mockImplementation(async (id) => (id === 'ws-b' ? other : workspace));
    let resolveFirst!: (value: ManagedSessionWorktreeOptions) => void;
    options.mockImplementation(({ workspaceId }) =>
      workspaceId === 'ws-a'
        ? new Promise<ManagedSessionWorktreeOptions>((resolve) => {
            resolveFirst = resolve;
          })
        : Promise.resolve({
            supported: true,
            branches: [],
            currentBranch: 'feature/b',
          }),
    );
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    await act(async () => {
      editorMocks.props!.onSelectWorkspace!('ws-b');
      await flush();
    });
    await act(async () => vi.advanceTimersByTimeAsync(200));
    await act(async () => {
      resolveFirst({
        supported: true,
        branches: ['main'],
        currentBranch: 'main',
      });
      await flush();
    });
    const label = container.querySelector(
      '[data-testid="managed-worktree-chip"]',
    )?.textContent;
    expect(label).toContain('feature/b');
    expect(label).not.toContain('main');
  });

  // 【補足】worktree を選んで最初の入力を送ると、HEAD から worktree を作る指定（worktree: {}）付きで
  // セッション作成され、読み戻した割り当て先で作成完了となることを検証。
  // worktree 選択中は元 Workspace のファイル参照・アップロード機能を無効化し（独立したコピーになるため）、
  // 元 Workspace のファイル検索（workspaceFiles.query）も行わない。通常の添付は有効のまま。
  it('creates a worktree from HEAD and reads back the allocated target without accessing source files', async () => {
    vi.useFakeTimers();
    const { createSession, options } = worktreeCreation();
    provider.workspaceFiles = { query: vi.fn(), read: vi.fn() };
    await render();
    vi.mocked(provider.workspaceFiles.query).mockClear();
    await selectWorktree();
    expect(options).toHaveBeenLastCalledWith(
      { workspaceId: 'ws-a', cwdRelative: '.' },
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(editorMocks.props!.dialogOpen).toBe(false);
    expect(editorMocks.props!.disabled).toBe(false);
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(document.getElementById('managed-worktree-base')).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    expect(createEmpty).not.toHaveBeenCalled();
    expect(editorMocks.props!.fileReferenceActions).toBeUndefined();
    expect(editorMocks.props!.fileUploadTarget).toBeUndefined();
    expect(editorMocks.props!.attachmentsEnabled).toBe(true);
    await sendInitial('Work independently');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-a',
        cwdRelative: '.',
        worktree: {},
      }),
      expect.anything(),
    );
    expect(provider.workspaceFiles.query).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】worktree 準備前でも、通常のメッセージ添付（ファイル内容をメッセージに埋め込む input_file）は
  // そのまま作成要求の input に含めて送れることを検証。
  it('keeps ordinary message attachments available before worktree preparation', async () => {
    vi.useFakeTimers();
    const { createSession } = worktreeCreation();
    await render();
    await selectWorktree();
    await act(async () => {
      editorMocks.props!.onSubmit(
        'Read the attachment',
        undefined,
        [
          {
            name: 'notes.txt',
            media_type: 'text/plain',
            text: 'Message context',
          },
        ],
        vi.fn(),
      );
      await flush();
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        worktree: {},
        input: expect.arrayContaining([
          {
            type: 'input_file',
            name: 'notes.txt',
            mime_type: 'text/plain',
            text: 'Message context',
          },
        ]),
      }),
      expect.anything(),
    );
  });

  // 【補足】worktree 選択をクリアボタンで解除すると、現在ブランチ表示に戻り、セッションは作られないことを検証。
  // その後の送信では worktree プロパティを含めずに作成要求が送られる。
  it('clears worktree isolation back to the current branch without creating a session', async () => {
    vi.useFakeTimers();
    const { createSession } = worktreeCreation();
    await render();
    await selectWorktree();
    expect(
      container.querySelector('[data-testid="managed-worktree-chip"]')
        ?.textContent,
    ).toContain('Worktree');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="managed-worktree-clear"]',
        )!
        .click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(
      container.querySelector('[data-testid="managed-worktree-chip"]')
        ?.textContent,
    ).toContain('main');
    expect(
      container.querySelector('[data-testid="managed-worktree-clear"]'),
    ).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      initialApprovalMode: 'default',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await sendInitial('Use the current branch');
    expect(createSession.mock.calls[0]![0]).not.toHaveProperty('worktree');
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】worktree ピッカーはラジオ 2 つ（worktree／現在ブランチで直接作業）だけの簡素な UI で、
  // 起点コミットなどの入力欄を持たないことを検証。ピッカー表示中は入力欄を無効化する。
  // また「Session worktrees」から既存（保持されている）worktree の管理ダイアログを開けることも確認する。
  it('keeps the simple picker and retained-worktree manager without creation fields', async () => {
    vi.useFakeTimers();
    const { createSession } = worktreeCreation();
    await render();
    await selectWorktree();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="managed-worktree-chip"]',
        )!
        .click(),
    );
    const popup = document.querySelector('[data-slot="popover-content"]')!;
    expect(popup.querySelectorAll('[role="radio"]')).toHaveLength(2);
    expect(popup.textContent).toContain(
      'Creates an isolated copy when you send your first message',
    );
    expect(popup.textContent).toContain('Develop directly on main');
    expect(popup.querySelector('input, fieldset, datalist')).toBeNull();
    expect(popup.textContent).not.toContain('Base commit');
    expect(editorMocks.props!.dialogOpen).toBe(true);
    expect(editorMocks.props!.disabled).toBe(true);
    await click('Session worktrees');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'No session worktrees',
    );
    expect(provider.sessionWorktrees!.list).toHaveBeenCalledWith(
      'ws-a',
      expect.anything(),
    );
    expect(createSession).not.toHaveBeenCalled();
  });

  // 【補足】worktree 付き作成の応答が失われた後に再マウントしても、worktree 選択が凍結（チップ・クリアとも無効）され、
  // 「Retry the same request」で同じ要求本文・同じ冪等性キーで再送されることを検証。
  it('freezes the HEAD worktree request and idempotency key across a restored creation retry', async () => {
    vi.useFakeTimers();
    const { createSession } = worktreeCreation();
    createSession.mockRejectedValueOnce(new TypeError('Lost response'));
    await render();
    await selectWorktree();
    await sendInitial('Frozen worktree input');
    const first = createSession.mock.calls[0]!;
    expect(first[0].worktree).toEqual({});
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-worktree-chip"]',
    )!;
    expect(chip.textContent).toContain('Worktree');
    expect(chip.disabled).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="managed-worktree-clear"]',
      )!.disabled,
    ).toBe(true);
    await click('Retry the same request');
    expect(createSession.mock.calls[1]![0]).toEqual(first[0]);
    expect(createSession.mock.calls[1]![1].idempotencyKey).toBe(
      first[1].idempotencyKey,
    );
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】後方互換性の検証。ピッカー簡素化前の旧形式で保存された保留要求（起点ブランチ baseRef: topic を明示）が
  // sessionStorage にある場合、自動送信せず、再試行時にその内容と冪等性キーを変えずにそのまま再送する。
  it('replays a legacy pending explicit base ref unchanged after simplifying the picker', async () => {
    const { createSession } = worktreeCreation();
    sessionStorage.setItem(
      `qwen-managed-workspace-create:${provider.storageKey}`,
      JSON.stringify({
        agentId: 'agent-a',
        workspaceId: 'ws-a',
        cwdRelative: '.',
        worktree: { baseRef: 'topic' },
        input: [{ type: 'input_text', text: 'Original input' }],
        clientId: 'client-a',
        idempotencyKey: 'legacy-worktree-key',
      }),
    );
    await render();
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="managed-worktree-clear"]',
      )!.disabled,
    ).toBe(true);
    expect(createSession).not.toHaveBeenCalled();
    await click('Retry the same request');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        worktree: { baseRef: 'topic' },
        text: 'Original input',
      }),
      expect.objectContaining({ idempotencyKey: 'legacy-worktree-key' }),
    );
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】worktree を選んだのにサーバーが未対応（layout 非対応）と返した場合、黙って現在ディレクトリで作成せず
  // （ユーザーの意図と違う場所で作業しないよう）送信をブロックし理由を表示する。
  // ユーザーが明示的に「Current directory」を選び直すとブロックが解除されることも確認する。
  it('keeps unsupported worktree creation blocked and does not silently use the current directory', async () => {
    vi.useFakeTimers();
    const { createSession, options } = worktreeCreation();
    options.mockResolvedValue({
      supported: false,
      reason: 'worktree_layout_unsupported',
      branches: [],
    });
    await render();
    await selectWorktree();
    expect(container.textContent).toContain('worktree_layout_unsupported');
    expect(editorMocks.props!.disabled).toBe(true);
    await sendInitial('Do not fall back');
    expect(createSession).not.toHaveBeenCalled();
    expect(createEmpty).not.toHaveBeenCalled();
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-worktree-chip"]',
    )!;
    expect(chip.disabled).toBe(false);
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(editorMocks.props!.dialogOpen).toBe(false);
    expect(container.textContent).toContain('worktree_layout_unsupported');
    await act(async () => chip.click());
    const current = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ].find((button) => button.textContent?.startsWith('Current directory'));
    await act(async () => current!.click());
    expect(editorMocks.props!.disabled).toBe(false);
    expect(container.textContent).not.toContain('worktree_layout_unsupported');
  });

  // 【補足】元 Workspace のファイルを指す参照注釈（@source.ts）を含む入力は、独立した worktree に切り替えた後は
  // 受け付けず（参照先が worktree 内に無い可能性があるため）、ファイルの選び直しを促すことを検証。
  it('rejects source workspace file annotations after switching to an independent worktree', async () => {
    vi.useFakeTimers();
    const { createSession } = worktreeCreation();
    await render();
    await selectWorktree();
    await act(async () => {
      editorMocks.props!.onSubmit(
        'Read @source.ts',
        undefined,
        undefined,
        vi.fn(),
        {
          inputAnnotations: [
            {
              type: 'reference',
              start: 5,
              end: 15,
              text: '@source.ts',
              reference: {
                id: 'source',
                kind: 'file',
                label: 'source.ts',
                metadata: {
                  managedFile: { version: 1, source: 'previous-workspace' },
                },
              },
            },
          ],
        },
      );
      await flush();
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain('select the file again');
  });

  // 【補足】最初の入力 text をエディタの onSubmit から送るヘルパー。worktree ピッカーが開いていれば先に閉じる。
  // onSubmit が false を返す（エディタ側で入力を即クリアしない）ことを確認し、commit コールバックのモックを返す。
  // 【推測】commit は作成が受理されたときに呼ばれ、エディタの入力確定（クリア）を行うためのもの。
  async function sendInitial(text: string) {
    const commit = vi.fn();
    const worktreeChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="managed-worktree-chip"][aria-expanded="true"]',
    );
    if (worktreeChip) await act(async () => worktreeChip.click());
    await act(async () => {
      expect(
        editorMocks.props!.onSubmit(text, undefined, undefined, commit),
      ).toBe(false);
      await flush();
    });
    return commit;
  }

  // 【補足】空の Workspace を新規作成する機能（createWorkspace、canCreateWorkspace: true）を provider に追加するヘルパー。
  function workspaceCreation() {
    directCreation();
    const createWorkspace = vi.fn().mockResolvedValue({
      ...workspace,
      workspaceId: 'ws-created',
      displayName: 'Created',
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      createWorkspace,
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
        canCreateWorkspace: true,
      }),
    };
    return createWorkspace;
  }

  // 【補足】実行モード（Managed / Local(daemon)）のコンボボックスを開いて label を選ぶヘルパー。
  // Workspace 選択用のコンボボックス（managed-workspace-label）以外のものを対象にする。
  async function selectExecution(label: string) {
    const trigger = [
      ...document.querySelectorAll<HTMLElement>('[role="combobox"]'),
    ].find(
      (item) =>
        item.getAttribute('aria-labelledby') !== 'managed-workspace-label',
    );
    expect(trigger).toBeDefined();
    await act(async () => trigger!.click());
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((item) => item.textContent === label);
    expect(option).toBeDefined();
    await act(async () => option!.click());
  }

  // 【補足】会話画面が非表示（interactive=false, creationOnly）でも Workspace 作成ダイアログを開けること、
  // そこで実行モードを Local(daemon) に切り替えると Local 側へ移り、Managed の Workspace は作成しないことを検証。
  it('opens workspace creation over a hidden conversation and switches to Local without creating a workspace', async () => {
    const createWorkspace = workspaceCreation();
    const onOpenLocalWorkspace = vi.fn();
    const onWorkspaceCreationOpenChange = vi.fn();
    await render(false, false, undefined, {
      creationOnly: true,
      workspaceCreationOpen: true,
      onOpenLocalWorkspace,
      onWorkspaceCreationOpenChange,
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Managed (Managed Agent)');
    await selectExecution('Local (daemon)');
    expect(onOpenLocalWorkspace).toHaveBeenCalledOnce();
    expect(onWorkspaceCreationOpenChange).toHaveBeenCalledWith(false);
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onSelectWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】会話画面が非表示のまま共通ダイアログから Workspace を作成でき、作成通知とダイアログを閉じる通知が出る一方、
  // セッションは作成しないことを検証。
  it('creates a workspace from the shared dialog while the Managed conversation is hidden', async () => {
    const createWorkspace = workspaceCreation();
    const onWorkspaceCreationOpenChange = vi.fn();
    await render(false, false, undefined, {
      creationOnly: true,
      workspaceCreationOpen: true,
      onWorkspaceCreationOpenChange,
    });
    await nameWorkspace('Created');
    await click('Create workspace');
    expect(createWorkspace).toHaveBeenCalledOnce();
    expect(onWorkspaceCreated).toHaveBeenCalledWith('ws-created');
    expect(onWorkspaceCreationOpenChange).toHaveBeenCalledWith(false);
    expect(provider.workspaceBinding!.createSession).not.toHaveBeenCalled();
  });

  // 【補足】Managed の Workspace 作成の応答が失われて結果が不確実な間は、実行モード（Managed/Local）の切り替えを
  // ロックし、要求内容（名前 Frozen）が回復用に sessionStorage へ保存されていることを検証。
  it('locks the execution mode for an uncertain Managed workspace operation', async () => {
    const createWorkspace = workspaceCreation().mockRejectedValue(
      new TypeError('Lost response'),
    );
    await render(true, false, undefined, { onOpenLocalWorkspace: vi.fn() });
    await openWorkspaceCreation();
    await nameWorkspace('Frozen');
    await click('Create workspace');
    const execution = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="combobox"]'),
    ].find((item) => item.textContent?.includes('Managed (Managed Agent)'));
    expect(execution?.disabled).toBe(true);
    expect(createWorkspace).toHaveBeenCalledOnce();
    expect(
      sessionStorage.getItem(
        `qwen-managed-workspace-registration:${provider.storageKey}`,
      ),
    ).toContain('Frozen');
  });

  // 【補足】エディタの onCreateScratchWorkspace（空 Workspace 作成）から作成ダイアログを開くヘルパー。
  async function openWorkspaceCreation() {
    await act(async () => {
      editorMocks.props!.onCreateScratchWorkspace!();
    });
  }

  // 【補足】新規 Workspace 名の入力欄に name を入力するヘルパー（typeInput と同じ setter 呼び出しの手法）。
  async function nameWorkspace(name: string) {
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>(
        '#managed-new-workspace-name',
      )!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  // 【補足】「既存ディレクトリを選ぶ」に切り替え、パスを入力してダイアログのフォームを submit するヘルパー。
  async function submitDirectory(path: string) {
    await click('Choose existing directory');
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>(
        '#add-workspace-path',
      )!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, path);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flush();
    });
  }

  // 【補足】承認モード（approval mode：ツール実行の承認方針。default＝都度確認、auto-edit＝編集は自動承認など）の
  // 選択を可能にするヘルパー。サーバーが supportsApprovalModeSelection を返し、getSessionOptions で
  // 利用可能なモード一覧を返すように設定する。
  function approvalSelection() {
    const createSession = directCreation();
    const getSessionOptions = vi.fn().mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default', 'auto-edit'],
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      getSessionOptions,
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
        supportsApprovalModeSelection: true,
      }),
    };
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      approvalMode: 'default',
      initialApprovalMode: 'default',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    return { createSession, getSessionOptions };
  }

  // 【補足】カタログのモデル（modelId 付きプリセット）の選択が承認モードと独立していることを、3 つのモードそれぞれで検証。
  // 選んだモデル・モードがそのまま作成要求に入り、読み戻しが一致すれば commit と作成完了通知が 1 回ずつ呼ばれる。
  // `as const` で配列要素をリテラル型（'default' | 'auto-edit' | 'yolo'）に固定している。
  it.each(['default', 'auto-edit', 'yolo'] as const)(
    'selects a catalog model independently of the %s approval policy',
    async (approvalMode) => {
      const { createSession, getSessionOptions } = approvalSelection();
      provider.workspaceBinding = {
        ...provider.workspaceBinding!,
        agentId: 'qwen-code',
        modelPresets: [
          { agentId: 'qwen-code', modelId: 'model-a', label: 'A' },
          { agentId: 'qwen-code', modelId: 'model-b', label: 'B' },
        ],
      };
      getSessionOptions.mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        modelSelectionSupported: true,
      });
      getSession.mockResolvedValue({
        sessionId: 'session-a',
        agentId: 'qwen-code',
        approvalMode,
        initialApprovalMode: approvalMode,
        modelSelection: { modelId: 'model-b', revision: 1 },
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      });
      await render();
      expect(editorMocks.props?.availableModes).toEqual([
        'default',
        'auto-edit',
        'yolo',
      ]);
      await act(async () => editorMocks.props!.onSelectMode!(approvalMode));
      await act(async () => editorMocks.props!.onSelectModel!('model-b'));
      expect(editorMocks.props?.currentMode).toBe(approvalMode);
      expect(editorMocks.props?.currentModel).toBe('model-b');
      const commit = await sendInitial('Use chosen model and policy');
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'qwen-code',
          modelId: 'model-b',
          approvalMode,
        }),
        expect.any(Object),
      );
      expect(commit).toHaveBeenCalledOnce();
      expect(onCreated).toHaveBeenCalledOnce();
    },
  );

  // 【補足】作成結果が不明（応答エラー）のまま再マウントした後に別の下書きを送っても、最初に凍結した要求
  // （モデル・承認モード yolo・最初のプロンプト）と同じ冪等性キーで再送されることを検証。
  it('freezes the model and permission after an unknown creation across remount', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      agentId: 'qwen-code',
      modelPresets: [{ agentId: 'qwen-code', modelId: 'model-a', label: 'A' }],
    };
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default', 'yolo'],
      modelSelectionSupported: true,
    });
    createSession.mockRejectedValueOnce(new Error('Unknown delivery'));
    await render();
    await act(async () => editorMocks.props!.onSelectMode!('yolo'));
    await sendInitial('Frozen first prompt');
    const [request, command] = createSession.mock.calls[0];
    await act(async () => root.unmount());
    root = createRoot(container);
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'qwen-code',
      approvalMode: 'yolo',
      initialApprovalMode: 'yolo',
      modelSelection: { modelId: 'model-a', revision: 1 },
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    await sendInitial('Changed draft');
    expect(createSession).toHaveBeenLastCalledWith(
      request,
      expect.objectContaining({ idempotencyKey: command.idempotencyKey }),
    );
    expect(request).toMatchObject({
      modelId: 'model-a',
      approvalMode: 'yolo',
      text: 'Frozen first prompt',
    });
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】プリセットが modelId を指定しているのに、サーバーが初期モデル選択に未対応（modelSelectionSupported なし）なら、
  // 黙って既定モデルで作成せず、作成を拒否することを検証。
  it('refuses catalog creation when the host lacks the initial-model capability', async () => {
    const { createSession } = approvalSelection();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      modelPresets: [{ agentId: 'agent-a', modelId: 'model-a', label: 'A' }],
    };
    await render();
    await sendInitial('Do not silently use the default model');
    expect(createSession).not.toHaveBeenCalled();
  });

  // 【補足】サーバーから実際の承認モード一覧を取得して表示し、モードを変えてもモデル・Workspace・入力欄のスコープや
  // 下書きが変わらない（クリアされない）こと、選んだモードで作成要求が送られることを検証。
  it('loads actual policy options and selects a mode without changing model, Workspace or draft', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    await render();
    const scope = editorMocks.props?.composerScopeKey;
    expect(getSessionOptions).toHaveBeenCalledWith(
      'agent-a',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(editorMocks.props?.availableModes).toEqual(['default', 'auto-edit']);
    expect(editorMocks.props?.currentMode).toBe('default');
    expect(editorMocks.props?.modeControlsDisabled).toBe(false);
    await act(async () => editorMocks.props!.onSelectMode!('auto-edit'));
    expect(editorMocks.props?.currentModel).toBe('agent-a');
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-a');
    expect(editorMocks.props?.composerScopeKey).toBe(scope);
    expect(editorMocks.clear).not.toHaveBeenCalled();
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      approvalMode: 'auto-edit',
      initialApprovalMode: 'auto-edit',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    const commit = await sendInitial('Write a file');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalMode: 'auto-edit',
        text: 'Write a file',
      }),
      expect.any(Object),
    );
    expect(commit).toHaveBeenCalledOnce();
  });

  // 【補足】保存済みの保留要求を復元できない（IndexedDB 側の実体が無い・JSON が壊れている）場合の検証。
  // 「送信済みかもしれない」と警告し、ユーザーが明示的に破棄するまで新しい作成をブロックする。
  // 破棄の保存に失敗したら記録を残したままエラー表示し、成功して初めて新しい要求を送れる。
  it.each([
    JSON.stringify({ storage: 'indexeddb', pendingId: 'missing' }),
    '{',
  ])(
    'requires explicit discard before creating after a pending record cannot be restored (%s)',
    async (stored) => {
      const { createSession } = approvalSelection();
      const key = `qwen-managed-workspace-create:${provider.storageKey}`;
      sessionStorage.setItem(key, stored);
      await render();
      expect(container.textContent).toContain(
        'may already have been submitted',
      );
      expect(createSession).not.toHaveBeenCalled();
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
      await sendInitial('blocked request');
      expect(createSession).not.toHaveBeenCalled();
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
      expect(createSession).not.toHaveBeenCalled();
      await sendInitial('new explicit request');
      expect(createSession).toHaveBeenCalledOnce();
    },
  );

  // 【補足】凍結した要求の保存（saveManagedPending）が完了するまで次の送信を受け付けない（直列化）ことを検証。
  // 保存中に 2 回目の送信をしても保存は 1 回だけで、保存完了後に最初の下書きだけが送られる。
  it('keeps initial submissions serialized while the frozen request is being persisted', async () => {
    const { createSession } = approvalSelection();
    await render();
    let acknowledge!: (saved: boolean) => void;
    const save = vi
      .spyOn(pendingStorage, 'saveManagedPending')
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            acknowledge = resolve;
          }),
      );
    const send = editorMocks.props!.onSubmit;
    await act(async () => {
      send('first draft', undefined, undefined, vi.fn());
      await flush();
      send('second draft', undefined, undefined, vi.fn());
      await flush();
    });
    expect(save).toHaveBeenCalledOnce();
    expect(createSession).not.toHaveBeenCalled();
    await act(async () => {
      acknowledge(true);
      await flush();
    });
    expect(createSession).toHaveBeenCalledOnce();
    expect(createSession.mock.calls[0]?.[0]).toMatchObject({
      text: 'first draft',
    });
    save.mockRestore();
  });

  // 【補足】添付ファイルだけの入力と Plan モード（計画のみ行うモード）を、ファイルの非同期読み込み（arrayBuffer）より前に
  // 凍結することを検証。読み込み中にモデル・モード・Plan を変更しても、送られる要求は送信時点の値のまま。
  // 読み込んだバイト列は UTF-8 テキスト（中国語を含む）として input_file に入る。
  it('freezes attachment-only input and Plan before asynchronous file reading', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default', 'auto-edit'],
      planModeSupported: true,
      inputAttachments: true,
    });
    let finishReading!: (value: ArrayBuffer) => void;
    const arrayBuffer = vi.fn(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          finishReading = resolve;
        }),
    );
    await render();
    expect(editorMocks.props?.attachmentsEnabled).toBe(true);
    expect(editorMocks.props?.visibleToolbarActions).toContain('plan');
    await act(async () => editorMocks.props!.onTogglePlan!());
    const commit = vi.fn();
    await act(async () => {
      editorMocks.props!.onSubmit(
        '',
        undefined,
        [
          {
            name: 'notes.md',
            media_type: 'text/markdown',
            data: { size: 12, arrayBuffer } as Blob,
          },
        ],
        commit,
      );
      editorMocks.props!.onSelectModel!('agent-b');
      editorMocks.props!.onSelectMode!('auto-edit');
      editorMocks.props!.onTogglePlan!();
      await flush();
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(editorMocks.props?.currentModel).toBe('agent-a');
    expect(editorMocks.props?.planMode).toBe(true);
    await act(async () => {
      finishReading(new TextEncoder().encode('你好\nnotes').buffer);
      await flush();
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-a',
        approvalMode: 'default',
        planMode: true,
        text: '',
        input: [
          {
            type: 'input_file',
            name: 'notes.md',
            mime_type: 'text/markdown',
            text: '你好\nnotes',
          },
        ],
      }),
      expect.any(Object),
    );
    expect(arrayBuffer).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });

  // 【補足】作成結果が不明のまま再マウントし、別のテキスト・添付で送り直しても、最初の要求（テキストと添付の中身）と
  // 冪等性キーがそのまま再送されることを検証。作成成功後に入力欄が 1 回だけクリアされる。
  it('reuses every attachment byte and the request key after an unknown creation and remount', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      inputAttachments: true,
    });
    createSession.mockRejectedValueOnce(new Error('Delivery unknown'));
    await render();
    await act(async () => {
      editorMocks.props!.onSubmit(
        'Review',
        undefined,
        [{ name: 'notes.txt', media_type: 'text/plain', text: '原始内容' }],
        vi.fn(),
      );
      await flush();
    });
    const [request, options] = createSession.mock.calls[0];
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    await act(async () => {
      editorMocks.props!.onSubmit(
        'Changed draft',
        undefined,
        [{ name: 'other.txt', media_type: 'text/plain', text: 'different' }],
        vi.fn(),
      );
      await flush();
    });
    expect(createSession).toHaveBeenLastCalledWith(
      request,
      expect.objectContaining({ idempotencyKey: options.idempotencyKey }),
    );
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(request.input).toEqual([
      { type: 'input_text', text: 'Review' },
      {
        type: 'input_file',
        name: 'notes.txt',
        mime_type: 'text/plain',
        text: '原始内容',
      },
    ]);
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
    expect(editorMocks.clear).toHaveBeenCalledOnce();
  });

  // 【補足】承認モード一覧の取得が完了するまで入力欄を無効化して作成をブロックすることと、
  // Agent を切り替えた後に届いた古い Agent（agent-a）の応答を無視することを検証（非同期応答の競合対策）。
  // 選択肢が 1 つだけ（auto-edit）ならモード切り替え UI は無効になる。
  it('blocks creation until supported policy options are loaded and ignores stale Agent replies', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    let resolveA!: (options: ManagedSessionOptions) => void;
    let resolveB!: (options: ManagedSessionOptions) => void;
    getSessionOptions.mockImplementation(
      (id) =>
        new Promise<ManagedSessionOptions>((resolve) => {
          if (id === 'agent-a') resolveA = resolve;
          else resolveB = resolve;
        }),
    );
    await render();
    expect(editorMocks.props?.disabled).toBe(true);
    await sendInitial('keep draft');
    expect(createSession).not.toHaveBeenCalled();
    await act(async () => editorMocks.props!.onSelectModel!('agent-b'));
    await act(async () => {
      resolveB({
        approvalMode: 'auto-edit',
        availableApprovalModes: ['auto-edit'],
      });
      await flush();
    });
    await act(async () => {
      resolveA({
        approvalMode: 'default',
        availableApprovalModes: ['default', 'auto-edit'],
      });
      await flush();
    });
    expect(editorMocks.props?.currentModel).toBe('agent-b');
    expect(editorMocks.props?.currentMode).toBe('auto-edit');
    expect(editorMocks.props?.availableModes).toEqual(['auto-edit']);
    expect(editorMocks.props?.modeControlsDisabled).toBe(true);
    expect(editorMocks.props?.disabled).toBe(false);
    expect(editorMocks.clear).not.toHaveBeenCalled();
  });

  it.each([
    { approvalMode: 'auto', availableApprovalModes: ['auto'] },
    { approvalMode: 'default', availableApprovalModes: ['default', 'plan'] },
    { approvalMode: 'auto-edit', availableApprovalModes: ['default'] },
    { approvalMode: 'default', availableApprovalModes: [] },
  ])('blocks invalid server policy options (%j)', async (options) => {
    // 【補足】サーバーが返す承認モード一覧が不正（未知のモード auto/plan、現在値が一覧に無い、空）なら、
    // モード選択 UI を出さず作成をブロックし、未対応モードのエラーを表示することを検証。
    const { createSession, getSessionOptions } = approvalSelection();
    getSessionOptions.mockResolvedValue(options);
    await render();
    expect(editorMocks.props?.disabled).toBe(true);
    expect(editorMocks.props?.visibleToolbarActions).not.toContain(
      'approvalMode',
    );
    await sendInitial('must not send');
    expect(createSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain('unsupported approval modes');
  });

  // 【補足】作成がサーバーに明確に拒否された（400 unsupported_approval_mode：方針が変わった）場合、
  // モード一覧を取り直して表示を更新し、プロンプトを自動再送しない（commit も呼ばず下書きを残す）ことを検証。
  // 明確な拒否なので回復記録（sessionStorage）は削除される。
  it('refreshes changed policy options after a definite rejection without resubmitting the prompt', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    createSession.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(
        400,
        'unsupported_approval_mode',
        'Policy changed',
      ),
    );
    await render();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'auto-edit',
      availableApprovalModes: ['auto-edit'],
    });
    const commit = await sendInitial('Keep this prompt');
    expect(createSession).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(getSessionOptions).toHaveBeenCalledTimes(2);
    expect(editorMocks.props?.currentMode).toBe('auto-edit');
    expect(editorMocks.props?.modeControlsDisabled).toBe(true);
    expect(editorMocks.props?.disabled).toBe(false);
    expect(
      sessionStorage.getItem(
        `qwen-managed-workspace-create:${provider.storageKey}`,
      ),
    ).toBeNull();
  });

  // 【補足】承認モード選択に未対応の旧サーバーでは、選択 UI を隠し、作成要求に approvalMode を含めないことを検証。
  it('hides the selector and omits explicit policy on older servers', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace],
      defaultWorkspace: workspace,
      supported: true,
    });
    await render();
    expect(getSessionOptions).not.toHaveBeenCalled();
    expect(editorMocks.props?.visibleToolbarActions).not.toContain(
      'approvalMode',
    );
    await sendInitial('Legacy request');
    expect(createSession.mock.calls[0][0]).not.toHaveProperty('approvalMode');
  });

  // 【補足】Skills（エージェントに渡す再利用可能な手順書）に対応したサーバーでは、他の追加メニュー機能が無くても
  // 作成前の入力欄に「追加メニュー（addMenu）」を出し、開いたときに初めて Skills 一覧を遅延取得する（lazy load）ことを検証。
  // Skill 名はスラッシュコマンド補完（/manual → /manual-review）に現れ、選んでも自動送信しない。
  // 非対応サーバーで再マウントすると追加メニューが消える。
  it('offers Skills before creating a Session when other add-menu capabilities are absent', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      skillsSupported: true,
    });
    const list = vi
      .fn()
      .mockResolvedValue([
        { name: 'manual-review', description: 'Enabled manual Skill.' },
      ]);
    const load = vi.fn();
    creationSkills = { workspaceCwd: '/explicit-source', list, load };
    await render();
    expect(editorMocks.props?.visibleToolbarActions).toContain('addMenu');
    expect(editorMocks.props?.onSkillsOpenChange).toBeTypeOf('function');
    expect(list).not.toHaveBeenCalled();
    await act(async () => editorMocks.props!.onSkillsOpenChange!(true));
    expect(editorMocks.props?.skills).toEqual([
      { name: 'manual-review', description: 'Enabled manual Skill.' },
    ]);
    expect(editorMocks.props?.skillsLoaded).toBe(true);
    expect(editorMocks.props?.skillsLoadError).toBe(false);
    const completion = getSlashCommandCompletionResult(
      '/manual',
      7,
      editorMocks.props?.commands ?? [],
    );
    expect(completion?.items).toMatchObject([
      { label: '/manual-review', apply: '/manual-review ' },
    ]);
    expect(completion?.items[0]?.autoSubmit).not.toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
    });
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(editorMocks.props?.onSkillsOpenChange).toBeUndefined();
    expect(editorMocks.props?.visibleToolbarActions).not.toContain('addMenu');
  });

  // 【補足】skillsSupported が未指定・false・true の 3 パターンで、対応時だけ作成要求に Skills の中身（load の結果）を
  // 取り込み、非対応時は load を呼ばず skills プロパティも送らないことを検証（旧サーバーとの互換性）。
  it.each([undefined, false, true])(
    'imports creation Skills only when supported (%s)',
    async (skillsSupported) => {
      const { createSession, getSessionOptions } = approvalSelection();
      getSessionOptions.mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        ...(skillsSupported === undefined ? {} : { skillsSupported }),
      });
      const catalog = [
        { name: 'review', description: 'Review', body: 'Review changes.' },
      ];
      const load = vi.fn().mockResolvedValue(catalog);
      creationSkills = {
        workspaceCwd: '/source',
        list: vi.fn().mockResolvedValue([]),
        load,
      };
      await render();
      expect(Boolean(editorMocks.props?.onSkillsOpenChange)).toBe(
        Boolean(skillsSupported),
      );
      await sendInitial('Compatible creation');
      expect(createSession).toHaveBeenCalledOnce();
      expect(load).toHaveBeenCalledTimes(skillsSupported ? 1 : 0);
      if (skillsSupported)
        expect(createSession.mock.calls[0]![0].skills).toEqual(catalog);
      else expect(createSession.mock.calls[0]![0]).not.toHaveProperty('skills');
    },
  );

  // 【補足】有効な Skill をすべて（42 個、model_invocable: false のものも含む）作成要求に取り込み、
  // 応答喪失後にリロードして再試行する際は、Skill を再読み込みせず最初のスナップショット（同じ中身・同じ冪等性キー）を
  // 再送することを検証。リロード後にサーバーが非対応になっていても凍結した内容を優先する。
  it('imports all enabled Skills and keeps the exact snapshot when retrying after reload', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      skillsSupported: true,
    });
    const skills = Array.from({ length: 42 }, (_, i) => ({
      name: `skill-${i}`,
      description: 'Enabled',
      body: 'FROZEN_SESSION_SKILL',
      ...(i === 1 ? { model_invocable: false } : {}),
    }));
    const load = vi.fn().mockResolvedValue(skills);
    creationSkills = {
      workspaceCwd: '/explicit-source',
      list: vi.fn().mockResolvedValue([]),
      load,
    };
    createSession.mockRejectedValue(new Error('lost response'));
    await render();
    expect(container.textContent).not.toContain('Add Skill');
    await act(async () => {
      await editorMocks.props!.onSubmit!('hello');
      await flush();
    });
    expect(createSession).toHaveBeenCalledOnce();
    const first = createSession.mock.calls[0]!;
    expect(first[0].skills).toEqual(skills);
    await act(async () => root.unmount());
    root = createRoot(container);
    load.mockResolvedValue([]);
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      skillsSupported: false,
    });
    await render();
    await click('Retry the same request');
    expect(load).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[1]![0].skills).toEqual(first[0].skills);
    expect(createSession.mock.calls[1]![1].idempotencyKey).toBe(
      first[1].idempotencyKey,
    );
  });

  // 【補足】Skills の読み込み中に Skills の取得元（workspaceCwd）が変わったら、古い取得元の結果では作成せず
  // 「取得元が変わった」と表示すること、新しい取得元が読み込みに失敗した場合もエラーを表示して作成しないことを検証。
  it('does not admit stale or unavailable Skill sources', async () => {
    const { createSession, getSessionOptions } = approvalSelection();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      skillsSupported: true,
    });
    let finish!: (skills: never[]) => void;
    creationSkills = {
      workspaceCwd: '/old-source',
      list: vi.fn().mockResolvedValue([]),
      load: vi.fn(
        () =>
          new Promise<never[]>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    await render();
    let submitted!: Promise<unknown>;
    await act(async () => {
      submitted = editorMocks.props!.onSubmit!('hello');
      await flush();
    });
    creationSkills = {
      workspaceCwd: '/new-source',
      list: vi.fn().mockResolvedValue([]),
      load: vi.fn().mockRejectedValue(new Error('source unavailable')),
    };
    await render();
    await act(async () => {
      finish([]);
      await submitted;
      await flush();
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Skills source changed');
    await act(async () => {
      await editorMocks.props!.onSubmit!('hello');
      await flush();
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain('source unavailable');
  });

  it('blocks the creation composer while the prepare phase is in flight', async () => {
    // R8-1: `createOrRead` early-returns while `busy`, so the editor must not
    // accept a prompt during the prepare window (here held at the skills
    // load). Otherwise the keystrokes are dropped silently and cleared once
    // the session is created.
    //
    // 日本語
    // R8-1（レビュー指摘番号）: `createOrRead` は `busy` の間は早期リターンするため、準備フェーズ
    // （ここでは Skills の読み込みで止めている）の間はエディタがプロンプトを受け付けてはならない。
    // さもないと、入力したキーが黙って捨てられ、セッション作成時にクリアされてしまう。
    const { createSession, getSessionOptions } = approvalSelection();
    getSessionOptions.mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      skillsSupported: true,
    });
    let finish!: (skills: never[]) => void;
    creationSkills = {
      workspaceCwd: '/hold',
      list: vi.fn().mockResolvedValue([]),
      load: vi.fn(
        () =>
          new Promise<never[]>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    await render();
    await act(async () => {
      editorMocks.props!.onSubmit!('hello');
      await flush();
    });
    expect(editorMocks.props!.disabled).toBe(true);
    await act(async () => {
      finish([]);
      await flush();
    });
    expect(createSession).toHaveBeenCalledOnce();
  });

  it('reports the creation request as processing and running', async () => {
    // R9-1: the processing signal is the creation request itself, not
    // `workspaceCreating` (which only the add-workspace flow sets).
    //
    // 日本語
    // R9-1: 「処理中」シグナルの根拠は作成要求そのものであり、`workspaceCreating`
    // （Workspace 追加フローだけが設定する）ではない。
    // 【補足】作成要求中は、ホストのカスタマイズで指定したプレースホルダーが processing 用になり、
    // ホストのフッター描画関数に isRunning=true が渡ることを確認する。
    const createSession = directCreation();
    let release!: (value: { sessionId: string }) => void;
    createSession.mockImplementation(
      () =>
        new Promise<{ sessionId: string }>((resolve) => {
          release = resolve;
        }),
    );
    await render(
      true,
      false,
      undefined,
      {
        alignManagedChatWithHost: true,
        renderComposerFooter: (props) => (
          <span data-testid="footer-running">{String(props.isRunning)}</span>
        ),
      },
      {
        composerPlaceholders: {
          idle: 'Idle hint',
          processing: 'Processing hint',
        },
      },
    );

    await act(async () => {
      editorMocks.props!.onSubmit!('hello');
      await flush();
    });
    expect(editorMocks.props!.placeholderText).toBe('Processing hint');
    expect(
      document.querySelector('[data-testid="footer-running"]')?.textContent,
    ).toBe('true');

    // The read-back after the create response is part of the same request:
    // the latch must stay set while getSession resolves.
    // 作成応答の後の読み戻しも同じ要求の一部である。getSession が解決するまでラッチ（処理中フラグ）を立てたままにする。
    let releaseRead!: (value: {
      sessionId: string;
      agentId: string;
      workspace: { workspaceId: string; cwdRelative: string };
    }) => void;
    getSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
    );
    await act(async () => {
      release({ sessionId: 'session-a' });
      await flush();
    });
    expect(editorMocks.props!.placeholderText).toBe('Processing hint');
    expect(
      document.querySelector('[data-testid="footer-running"]')?.textContent,
    ).toBe('true');

    await act(async () => {
      releaseRead({
        sessionId: 'session-a',
        agentId: 'agent-a',
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      });
      await flush();
    });
  });

  it('reports a read-back-only retry as processing and running', async () => {
    // R9-1: a persisted pending that already carries a session id resumes with
    // a read-back only, so the latch must cover that path too -- there is no
    // createSession call to attach it to.
    //
    // 日本語
    // R9-1: すでにセッション ID を持つ保存済みの保留要求は読み戻しだけで再開されるので、その経路でも
    // ラッチが効いていなければならない。ラッチを結び付けられる createSession 呼び出しが無いからである。
    const createSession = directCreation();
    sessionStorage.setItem(
      `qwen-managed-workspace-create:${provider.storageKey}`,
      JSON.stringify({
        agentId: 'agent-a',
        workspaceId: 'ws-a',
        cwdRelative: '.',
        input: [{ type: 'input_text', text: 'Frozen prompt' }],
        clientId: 'client-a',
        idempotencyKey: 'frozen-key',
        sessionId: 'session-a',
      }),
    );
    let releaseRead!: (value: {
      sessionId: string;
      agentId: string;
      workspace: { workspaceId: string; cwdRelative: string };
    }) => void;
    getSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
    );
    await render(
      true,
      false,
      undefined,
      {
        alignManagedChatWithHost: true,
        renderComposerFooter: (props) => (
          <span data-testid="footer-running">{String(props.isRunning)}</span>
        ),
      },
      {
        composerPlaceholders: {
          idle: 'Idle hint',
          processing: 'Processing hint',
        },
      },
    );

    await click('Retry reading session');
    expect(createSession).not.toHaveBeenCalled();
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(editorMocks.props!.placeholderText).toBe('Processing hint');
    expect(
      document.querySelector('[data-testid="footer-running"]')?.textContent,
    ).toBe('true');

    await act(async () => {
      releaseRead({
        sessionId: 'session-a',
        agentId: 'agent-a',
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      });
      await flush();
    });
    expect(editorMocks.props!.placeholderText).toBe('Idle hint');
    expect(
      document.querySelector('[data-testid="footer-running"]')?.textContent,
    ).toBe('false');
  });

  it('does not report workspace creation as a running prompt', async () => {
    // R9-1 the other direction: adding a workspace is not a creation request,
    // and this screen has no queue, so it must not draw the processing state.
    //
    // 日本語
    // R9-1 の逆方向: Workspace の追加は作成要求ではなく、この画面にはキューも無いので、処理中状態を描画してはならない。
    const createWorkspace = workspaceCreation();
    createWorkspace.mockImplementation(() => new Promise(() => {}));
    await render(
      true,
      false,
      undefined,
      {
        alignManagedChatWithHost: true,
        onOpenLocalWorkspace: vi.fn(),
        renderComposerFooter: (props) => (
          <span data-testid="footer-running">{String(props.isRunning)}</span>
        ),
      },
      {
        composerPlaceholders: {
          idle: 'Idle hint',
          processing: 'Processing hint',
        },
      },
    );

    await openWorkspaceCreation();
    await nameWorkspace('Created');
    await click('Create workspace');

    expect(editorMocks.props!.placeholderText).toBe('Idle hint');
    expect(
      document.querySelector('[data-testid="footer-running"]')?.textContent,
    ).toBe('false');
  });

  // 【補足】応答喪失時に選択中の承認モード（auto-edit）を回復記録に保存し、リフレッシュ後もそのモードで凍結表示
  // （選択肢はそれ 1 つ・変更不可）すること、再試行で同じ要求と冪等性キーが再送されることを検証。
  it('freezes selected policy on lost response and restores the exact mode after refresh', async () => {
    const { createSession } = approvalSelection();
    createSession.mockRejectedValueOnce(new Error('lost response'));
    await render();
    await act(async () => editorMocks.props!.onSelectMode!('auto-edit'));
    await sendInitial('Frozen prompt');
    const saved = JSON.parse(
      sessionStorage.getItem(
        `qwen-managed-workspace-create:${provider.storageKey}`,
      )!,
    );
    expect(saved.approvalMode).toBe('auto-edit');
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(editorMocks.props?.currentMode).toBe('auto-edit');
    expect(editorMocks.props?.availableModes).toEqual(['auto-edit']);
    expect(editorMocks.props?.modeControlsDisabled).toBe(true);
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      approvalMode: 'auto-edit',
      initialApprovalMode: 'auto-edit',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await click('Retry the same request');
    expect(createSession.mock.calls[1][0]).toEqual(
      createSession.mock.calls[0][0],
    );
    expect(createSession.mock.calls[1][1].idempotencyKey).toBe(
      saved.idempotencyKey,
    );
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】承認モードを持たない旧形式の保留要求は、現在のサーバーがモード選択に対応していても「不明」のまま扱い、
  // モード UI を出さず、再送時にも approvalMode を付け足さない（元の要求を変えない）ことを検証。
  it('keeps legacy pending policy unknown and omits it on retry even with the new capability', async () => {
    const { createSession } = approvalSelection();
    sessionStorage.setItem(
      `qwen-managed-workspace-create:${provider.storageKey}`,
      JSON.stringify({
        agentId: 'agent-a',
        workspaceId: 'ws-a',
        cwdRelative: '.',
        input: [{ type: 'input_text', text: 'Legacy prompt' }],
        clientId: 'client-a',
        idempotencyKey: 'legacy-key',
      }),
    );
    await render();
    expect(editorMocks.props?.visibleToolbarActions).not.toContain(
      'approvalMode',
    );
    expect(editorMocks.props?.currentMode).toBe('');
    await click('Retry the same request');
    expect(createSession.mock.calls[0][0]).not.toHaveProperty('approvalMode');
    expect(createSession.mock.calls[0][1].idempotencyKey).toBe('legacy-key');
  });

  // 【補足】承認モードを明示した保留要求があるのに、サーバーがモード選択に未対応になった場合の検証。
  // - セッション ID が未確定（undefined）: 再送するとモード指定が落ちてしまうため再試行ボタンを無効化し、新規作成もしない。
  // - セッション ID が既知（session-a）: 作成済みなので読み戻しだけ行い、作成完了にできる。
  it.each([undefined, 'session-a'])(
    'refuses explicit pending resubmission without capability but allows known Session read-back (%s)',
    async (sessionId) => {
      const { createSession } = approvalSelection();
      vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      });
      sessionStorage.setItem(
        `qwen-managed-workspace-create:${provider.storageKey}`,
        JSON.stringify({
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          cwdRelative: '.',
          input: [{ type: 'input_text', text: 'Frozen prompt' }],
          approvalMode: 'default',
          clientId: 'client-a',
          idempotencyKey: 'frozen-key',
          ...(sessionId ? { sessionId } : {}),
        }),
      );
      await render();
      if (sessionId) {
        await click('Retry reading session');
        expect(getSession).toHaveBeenCalledWith(sessionId, expect.any(Object));
        expect(onCreated).toHaveBeenCalledWith(sessionId, 'ws-a');
      } else {
        const retry = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === 'Retry the same request',
        )!;
        expect(retry.disabled).toBe(true);
        await sendInitial('must not create another Session');
        expect(onCreated).not.toHaveBeenCalled();
        expect(getSession).not.toHaveBeenCalled();
      }
      expect(createSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】Local モードへ切り替えて非表示（interactive=false）の間は Managed のツールバー操作を隠して入力を無効化し、
  // 戻ったときに選択していた承認モードが保持されていることを検証。
  it('hides Managed policy controls during a Local switch while preserving the selection', async () => {
    approvalSelection();
    await render();
    await act(async () => editorMocks.props!.onSelectMode!('auto-edit'));
    await render(false);
    expect(editorMocks.props?.visibleToolbarActions).toEqual([]);
    expect(editorMocks.props?.disabled).toBe(true);
    await render();
    expect(editorMocks.props?.currentMode).toBe('auto-edit');
    expect(editorMocks.props?.visibleToolbarActions).toContain('approvalMode');
  });

  // 【補足】作成後に承認モードが変更されていても（approvalMode: yolo、revision 2）、作成確認は不変の初期値
  // （initialApprovalMode: default）と比較して行うので成功扱いになることを検証。
  it('confirms creation against the immutable initial policy after a later switch', async () => {
    approvalSelection();
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      approvalMode: 'yolo',
      initialApprovalMode: 'default',
      approvalRevision: 2,
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    const commit = await sendInitial('Preserve the initial selection');
    expect(onCreated).toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  });

  // 【補足】読み戻したセッションに作成時の承認モード（initialApprovalMode）が無い場合、現在のモード（approvalMode）で
  // 代用して確認したことにはせず、「確認できなかった」と表示して作成完了にしないことを検証。
  it('does not substitute current policy when creation policy is absent', async () => {
    approvalSelection();
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      approvalMode: 'default',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    const commit = await sendInitial('Confirm the original creation policy');
    expect(onCreated).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('could not be confirmed');
  });

  // 【補足】読み戻したセッションの初期モードが要求（default）と異なる（auto-edit）場合、黙って受け入れず確認失敗とし、
  // 回復記録には要求した方針（default）と判明したセッション ID を保持したままにすることを検証。
  it('keeps explicit policy frozen when Session read-back reports another mode', async () => {
    const { createSession } = approvalSelection();
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      agentId: 'agent-a',
      approvalMode: 'auto-edit',
      initialApprovalMode: 'auto-edit',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    const commit = await sendInitial('Do not silently change policy');
    expect(onCreated).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('could not be confirmed');
    expect(createSession).toHaveBeenCalledOnce();
    const saved = JSON.parse(
      sessionStorage.getItem(
        `qwen-managed-workspace-create:${provider.storageKey}`,
      )!,
    );
    expect(saved.approvalMode).toBe('default');
    expect(saved.sessionId).toBe('session-a');
  });

  // 【補足】直接作成（createSession）が無く空セッション作成（createEmpty）だけのサーバーでも、選択した承認モードを
  // 送ることを検証。非表示（Local モード）中は承認モードのセレクトを描画しない。
  it('sends the selected policy for an empty creation and hides its controls in Local mode', async () => {
    approvalSelection();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      createSession: undefined,
    };
    createEmpty.mockResolvedValue({ sessionId: 'session-a' });
    await render(false);
    expect(container.querySelector('#managed-approval-select')).toBeNull();
    await render();
    expect(container.querySelector('#managed-approval-select')).not.toBeNull();
    await click('Create session');
    expect(createEmpty).toHaveBeenCalledWith(
      expect.objectContaining({ approvalMode: 'default' }),
      expect.any(Object),
    );
  });

  // 【補足】sessionStorage のキーは用途ごとに分かれている:
  // - qwen-managed-workspace-create:… セッション作成の保留要求
  // - qwen-managed-workspace-registration:… ローカル（サーバー上）の Workspace 作成・取り込みの保留要求
  // - qwen-managed-ssh-workspace-registration:… リモート（SSH）登録の保留要求
  // このテストは、SSH 登録の下書き（操作 ID の有無どちらでも）がローカル作成のダイアログに混入せず、
  // ローカル用キーにも書き込まれず、元の SSH 記録がそのまま残ることを検証する。
  it.each([undefined, 'registration-a'])(
    'keeps an SSH draft out of local creation when its operation is %s',
    async (operationId) => {
      const createWorkspace = workspaceCreation();
      const registration = enableRegistration();
      registration.query.mockImplementation(() => new Promise(() => {}));
      const key = `qwen-managed-ssh-workspace-registration:${provider.storageKey}`;
      const saved = JSON.stringify({
        nodeId: 'mac',
        path: '/projects/example',
        displayName: 'Remote project',
        idempotencyKey: 'remote-original',
        operationId,
      });
      sessionStorage.setItem(key, saved);
      await render();
      expect(document.getElementById('managed-new-workspace-name')).toBeNull();
      expect(createWorkspace).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(key)).toBe(saved);
      expect(
        sessionStorage.getItem(
          `qwen-managed-workspace-registration:${provider.storageKey}`,
        ),
      ).toBeNull();
    },
  );

  // 【補足】ローカル用キーにリモート登録形式（nodeId などを持つ）のデータがあっても、ローカル作成の下書きとして
  // 読み込まず（消費せず）、データもそのまま残すことを検証。
  it('does not consume a remote preview receipt from the local draft key', async () => {
    const createWorkspace = workspaceCreation();
    enableRegistration();
    const key = `qwen-managed-workspace-registration:${provider.storageKey}`;
    const saved = JSON.stringify({
      nodeId: 'mac',
      path: '/projects/example',
      displayName: 'Remote project',
      idempotencyKey: 'remote-original',
      operationId: 'registration-a',
    });
    sessionStorage.setItem(key, saved);
    await render();
    expect(document.getElementById('managed-new-workspace-name')).toBeNull();
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(key)).toBe(saved);
  });

  // 【補足】非表示（interactive=false）の間は SSH 登録の回復処理（query）を始めず、記録も保持する。
  // 操作可能になって初めて問い合わせを開始することを検証。
  it('retains a hidden SSH operation until Managed mode becomes interactive', async () => {
    workspaceCreation();
    const registration = enableRegistration();
    registration.query.mockImplementation(() => new Promise(() => {}));
    const key = `qwen-managed-ssh-workspace-registration:${provider.storageKey}`;
    const saved = JSON.stringify({
      nodeId: 'mac',
      path: '/projects/example',
      displayName: 'Remote project',
      idempotencyKey: 'remote-original',
      operationId: 'registration-a',
    });
    sessionStorage.setItem(key, saved);
    await render(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(registration.query).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(key)).toBe(saved);
    await render();
    expect(registration.query).toHaveBeenCalledWith(
      'registration-a',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(document.getElementById('managed-new-workspace-name')).toBeNull();
    expect(sessionStorage.getItem(key)).toBe(saved);
  });

  // 【補足】空 Workspace 作成は、サーバーの能力（canCreateWorkspace）と provider のメソッド（createWorkspace）の
  // 両方が揃ったときだけ提供することを検証（どちらか欠けると scratchWorkspaceSupported は false）。
  it('offers empty Workspace creation only with server capability and a provider method', async () => {
    workspaceCreation();
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace],
      supported: true,
    });
    await render();
    expect(editorMocks.props?.scratchWorkspaceSupported).toBe(false);
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      createWorkspace: undefined,
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        supported: true,
        canCreateWorkspace: true,
      }),
    };
    await render();
    expect(editorMocks.props?.scratchWorkspaceSupported).toBe(false);
  });

  // 【補足】Workspace 作成（名前は前後の空白を除去して送信）後、その Workspace を選択しつつ、入力欄の下書き・
  // 選択中のモデル・入力欄のスコープを維持する（クリアや上書きをしない）ことを検証。成功後は回復記録を削除する。
  it('selects the created Workspace while retaining the composer draft and model', async () => {
    const createWorkspace = workspaceCreation();
    await render();
    const composerScope = editorMocks.props?.composerScopeKey;
    await act(async () => editorMocks.props!.onSelectModel!('agent-b'));
    await openWorkspaceCreation();
    await nameWorkspace('  Created  ');
    await click('Create workspace');
    expect(createWorkspace).toHaveBeenCalledWith(
      { displayName: 'Created' },
      expect.objectContaining({
        clientId: 'client-a',
        idempotencyKey: expect.any(String),
      }),
    );
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-created');
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-created');
    expect(onWorkspaceCreated).toHaveBeenCalledOnce();
    expect(editorMocks.props?.currentModel).toBe('agent-b');
    expect(editorMocks.props?.composerScopeKey).toBe(composerScope);
    expect(editorMocks.clear).not.toHaveBeenCalled();
    expect(editorMocks.setText).not.toHaveBeenCalled();
    expect(provider.workspaceBinding?.createEmpty).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(
      sessionStorage.getItem(
        `qwen-managed-workspace-registration:${provider.storageKey}`,
      ),
    ).toBeNull();
  });

  // 【補足】既存ディレクトリ選択ダイアログのディレクトリ一覧が、親の再描画（バックグラウンドの再レンダー）で
  // 消えたり再取得されたりしないことを検証。入力パスを変えたときだけ（150ms のデバウンス後に）再取得し、
  // ローカル取り込みモードなら localPath、そうでなければ Workspace 相対パスで問い合わせる。
  it.each([true, false])(
    'keeps directory results visible across background renders (local import %s)',
    async (localImport) => {
      vi.useFakeTimers();
      workspaceCreation();
      const directories = vi.fn().mockResolvedValue({
        root: '/projects',
        cwdRelative: '.',
        directories: [{ name: 'project', cwdRelative: 'project' }],
        truncated: false,
      });
      provider.workspaceBinding = {
        ...provider.workspaceBinding!,
        directories,
        list: vi.fn().mockResolvedValue({
          data: [{ ...workspace, canSelectDirectory: true }],
          defaultWorkspace: { ...workspace, canSelectDirectory: true },
          supported: true,
          canCreateWorkspace: true,
          canSelectDirectory: true,
          canImportLocalDirectory: localImport,
        }),
      };
      await render();
      await openWorkspaceCreation();
      await click('Choose existing directory');
      await act(async () => vi.advanceTimersByTimeAsync(150));
      const list = document.querySelector('[role="listbox"]');
      expect(list?.textContent).toContain('project');
      const queries = directories.mock.calls.length;

      await render();
      expect(document.querySelector('[role="listbox"]')).toBe(list);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(directories).toHaveBeenCalledTimes(queries);

      await typeInput('add-workspace-path', '/projects/project/');
      await act(async () => vi.advanceTimersByTimeAsync(150));
      expect(directories).toHaveBeenLastCalledWith(
        localImport
          ? { localPath: '/projects/project' }
          : { workspaceId: 'ws-a', cwdRelative: 'project' },
        expect.objectContaining({ clientId: 'client-a' }),
      );
    },
  );

  // 【補足】親となる許可済み Workspace が 1 つも無くても、ローカルディレクトリの取り込み（canImportLocalDirectory）で
  // Workspace を作成・選択できることを検証。作成後の作業ディレクトリは Workspace の既定 cwd（project）になる。
  it('imports a local project without an authorized parent Workspace', async () => {
    const createWorkspace = workspaceCreation().mockResolvedValue({
      ...workspace,
      workspaceId: 'ws-imported',
      displayName: 'project',
      defaultCwdRelative: 'project',
    });
    const directories = vi.fn().mockResolvedValue({
      root: '/Users/local',
      cwdRelative: '.',
      directories: [{ name: 'project', cwdRelative: 'project' }],
      truncated: false,
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      directories,
      list: vi.fn().mockResolvedValue({
        data: [],
        supported: true,
        canImportLocalDirectory: true,
      }),
    };
    await render();
    await openWorkspaceCreation();
    expect(document.querySelector('#managed-directory-root-label')).toBeNull();
    await submitDirectory('/Users/local/project');
    expect(directories).toHaveBeenCalledWith(
      { localPath: '' },
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(createWorkspace).toHaveBeenCalledWith(
      { displayName: 'project', localPath: '/Users/local/project' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-imported');
    await expectWorkingDirectory('project');
    expect(editorMocks.clear).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】リロード後、保存済みのローカル取り込み要求を同じパス・同じ冪等性キーで再試行できることを検証。
  it('retries a frozen local import after reload with the same path and key', async () => {
    const createWorkspace = workspaceCreation();
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [],
      supported: true,
      canImportLocalDirectory: true,
    });
    sessionStorage.setItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
      JSON.stringify({
        displayName: 'Project',
        localPath: '/Users/local/project',
        idempotencyKey: 'frozen-local-import',
      }),
    );
    await render();
    expect(document.body.textContent).toContain('/Users/local/project');
    await click('Retry the same request');
    expect(createWorkspace).toHaveBeenCalledWith(
      { displayName: 'Project', localPath: '/Users/local/project' },
      expect.objectContaining({ idempotencyKey: 'frozen-local-import' }),
    );
  });

  // 【補足】サーバーがローカル取り込み機能を公開しなくなった場合は、保存済み要求があっても再試行しないことを検証。
  it('does not retry a local import when the host no longer advertises it', async () => {
    const createWorkspace = workspaceCreation();
    sessionStorage.setItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
      JSON.stringify({
        displayName: 'Project',
        localPath: '/Users/local/project',
        idempotencyKey: 'local-import-disabled',
      }),
    );
    await render();
    await click('Retry the same request');
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】Workspace メニューから既存ディレクトリ選択を開いたときに一覧取得が失敗したら、ダイアログ内にエラーを表示することを検証。
  it('shows a local browsing failure from the Workspace menu', async () => {
    workspaceCreation();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      directories: vi
        .fn()
        .mockRejectedValue(new Error('Local browsing unavailable')),
      list: vi.fn().mockResolvedValue({
        data: [],
        supported: true,
        canImportLocalDirectory: true,
      }),
    };
    await render();
    await workspaceAction('Choose existing directory');
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toBe('Local browsing unavailable');
  });

  // 【補足】結果不明のローカル取り込みがある間は、確認ダイアログを閉じても新しいディレクトリ選択を無効化し
  // （aria-disabled）、回復記録もそのまま保持することを検証。
  it('keeps an uncertain local import frozen when its confirmation dialog is closed', async () => {
    workspaceCreation();
    const directories = vi.fn();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      directories,
      list: vi.fn().mockResolvedValue({
        data: [],
        supported: true,
        canImportLocalDirectory: true,
      }),
    };
    sessionStorage.setItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
      JSON.stringify({
        displayName: 'Project',
        localPath: '/Users/local/project',
        idempotencyKey: 'local-import-pending',
      }),
    );
    await render();
    await click('Close');
    await workspaceAction('Choose existing directory');
    const entry = [...document.querySelectorAll('[role="menuitem"]')].find(
      (item) => item.textContent === 'Choose existing directory',
    );
    expect(entry?.getAttribute('aria-disabled')).toBe('true');
    expect(directories).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        sessionStorage.getItem(
          `qwen-managed-workspace-registration:${provider.storageKey}`,
        )!,
      ),
    ).toMatchObject({
      localPath: '/Users/local/project',
      idempotencyKey: 'local-import-pending',
    });
  });

  // 【補足】既存 Workspace（ws-a）配下のディレクトリを選んで新しい Workspace を作り（sourceWorkspaceId + cwdRelative）、
  // リロード（root.render(null) → 再描画）後も、その Workspace と作業ディレクトリ（project）が復元されることを検証。
  it('selects an existing Linux project and restores its directory after reload', async () => {
    const created = {
      ...workspace,
      workspaceId: 'ws-project',
      displayName: 'Project',
      defaultCwdRelative: 'project',
    };
    const createWorkspace = workspaceCreation().mockResolvedValue(created);
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      directories: vi.fn().mockResolvedValue({
        root: '/linux/projects',
        cwdRelative: '.',
        directories: [{ name: 'project', cwdRelative: 'project' }],
        truncated: false,
      }),
      list: vi.fn().mockResolvedValue({
        data: [{ ...workspace, canSelectDirectory: true }],
        defaultWorkspace: { ...workspace, canSelectDirectory: true },
        supported: true,
        canCreateWorkspace: true,
        canSelectDirectory: true,
      }),
      get: vi.fn().mockResolvedValue(created),
    };
    await render();
    await openWorkspaceCreation();
    await click('Choose existing directory');
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>(
        '#add-workspace-path',
      )!;
      expect(input).not.toBeNull();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '/linux/projects/project');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flush();
    });
    expect(createWorkspace).toHaveBeenCalledWith(
      {
        displayName: 'project',
        sourceWorkspaceId: 'ws-a',
        cwdRelative: 'project',
      },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    await expectWorkingDirectory('project');
    expect(editorMocks.clear).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await render();
    expect(provider.workspaceBinding.get).toHaveBeenCalledWith(
      'ws-project',
      expect.any(Object),
    );
    await expectWorkingDirectory('project');
  });

  // 【補足】保存済みの既存ディレクトリからの作成要求を、元 Workspace・パス・冪等性キーを変えずに再試行することを検証。
  it('retries a persisted existing-directory creation without changing source or path', async () => {
    const createWorkspace = workspaceCreation().mockResolvedValue({
      ...workspace,
      workspaceId: 'ws-project',
      defaultCwdRelative: 'old/project',
    });
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace],
      supported: true,
      canSelectDirectory: true,
    });
    sessionStorage.setItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
      JSON.stringify({
        displayName: 'Project',
        sourceWorkspaceId: 'ws-a',
        cwdRelative: 'old/project',
        idempotencyKey: 'frozen-directory-key',
      }),
    );
    await render();
    await click('Retry the same request');
    expect(createWorkspace).toHaveBeenCalledWith(
      {
        displayName: 'Project',
        sourceWorkspaceId: 'ws-a',
        cwdRelative: 'old/project',
      },
      expect.objectContaining({ idempotencyKey: 'frozen-directory-key' }),
    );
    await expectWorkingDirectory('old/project');
  });

  // 【補足】ディレクトリが存在しない（409 workspace_unavailable）で拒否された作成について、リフレッシュの有無にかかわらず
  // 「Abandon local confirmation」で記録を破棄すれば入力が再び編集可能になり、正しいパスで新しい冪等性キーを使って
  // 作り直せることを検証。入力欄の下書きは消さない。
  it.each([false, true])(
    'allows correcting a refused directory after abandoning local confirmation (refresh %s)',
    async (refresh) => {
      const createWorkspace = workspaceCreation()
        .mockRejectedValueOnce(
          new JavaManagedAgentHttpError(
            409,
            'workspace_unavailable',
            'Missing directory',
          ),
        )
        .mockResolvedValueOnce({
          ...workspace,
          workspaceId: 'ws-project',
          defaultCwdRelative: 'project',
        });
      provider.workspaceBinding = {
        ...provider.workspaceBinding!,
        directories: vi.fn().mockResolvedValue({
          root: '/linux/projects',
          cwdRelative: '.',
          directories: [{ name: 'project', cwdRelative: 'project' }],
          truncated: false,
        }),
        list: vi.fn().mockResolvedValue({
          data: [{ ...workspace, canSelectDirectory: true }],
          supported: true,
          canCreateWorkspace: true,
          canSelectDirectory: true,
        }),
      };
      await render();
      await openWorkspaceCreation();
      await submitDirectory('/linux/projects/missing');
      const key = `qwen-managed-workspace-registration:${provider.storageKey}`;
      const original = JSON.parse(sessionStorage.getItem(key)!);
      if (refresh) {
        await act(async () => root.render(null));
        await render();
      }
      expect(
        document.querySelector<HTMLInputElement>('#managed-new-workspace-name')
          ?.disabled,
      ).toBe(true);
      await click('Abandon local confirmation');
      expect(sessionStorage.getItem(key)).toBeNull();
      expect(
        document.querySelector<HTMLInputElement>('#managed-new-workspace-name')
          ?.disabled,
      ).toBe(false);
      await submitDirectory('/linux/projects/project');
      expect(createWorkspace).toHaveBeenCalledTimes(2);
      expect(createWorkspace.mock.calls[1][0]).toMatchObject({
        sourceWorkspaceId: 'ws-a',
        cwdRelative: 'project',
      });
      expect(createWorkspace.mock.calls[1][1].idempotencyKey).not.toBe(
        original.idempotencyKey,
      );
      expect(editorMocks.clear).not.toHaveBeenCalled();
    },
  );

  // 【補足】保存済みのディレクトリ選択を破棄した後は、空 Workspace の作成が新しい冪等性キーで行えることを検証。
  it('allows empty Workspace creation after abandoning a persisted directory selection', async () => {
    const createWorkspace = workspaceCreation();
    sessionStorage.setItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
      JSON.stringify({
        displayName: 'Missing',
        sourceWorkspaceId: 'ws-a',
        cwdRelative: 'missing',
        idempotencyKey: 'refused-directory',
      }),
    );
    await render();
    await click('Abandon local confirmation');
    expect(createWorkspace).not.toHaveBeenCalled();
    await nameWorkspace('New empty');
    await click('Create workspace');
    expect(createWorkspace).toHaveBeenCalledWith(
      { displayName: 'New empty' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(createWorkspace.mock.calls[0][1].idempotencyKey).not.toBe(
      'refused-directory',
    );
  });

  // 【補足】Workspace 作成の応答が失われたら、名前と冪等性キーを回復記録に保存して名前欄をロックする。
  // ダイアログを閉じても新しい操作は発行せず、「Resume workspace creation」→「Retry the same request」で
  // 同じ内容・同じキーで再送し、成功したらその Workspace を選択することを検証。
  it('freezes an uncertain creation across close and retry without issuing another operation', async () => {
    const createWorkspace = workspaceCreation()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ ...workspace, workspaceId: 'ws-created' });
    await render();
    await openWorkspaceCreation();
    await nameWorkspace('Created');
    await click('Create workspace');
    const saved = sessionStorage.getItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
    );
    expect(JSON.parse(saved!)).toEqual({
      displayName: 'Created',
      idempotencyKey: expect.any(String),
    });
    expect(
      document.querySelector<HTMLInputElement>('#managed-new-workspace-name')
        ?.disabled,
    ).toBe(true);
    await click('Close');
    expect(createWorkspace).toHaveBeenCalledOnce();
    await click('Resume workspace creation');
    await click('Retry the same request');
    expect(createWorkspace).toHaveBeenCalledTimes(2);
    expect(createWorkspace.mock.calls[1][0]).toEqual(
      createWorkspace.mock.calls[0][0],
    );
    expect(createWorkspace.mock.calls[1][1].idempotencyKey).toBe(
      createWorkspace.mock.calls[0][1].idempotencyKey,
    );
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-created');
  });

  // 【補足】保存済みの Workspace 作成要求は、非表示（Local モード）中はダイアログを出さず送信もしない。
  // 操作可能になるとダイアログを復元（名前 Saved）し、保存済みキーで再試行できることを検証。
  it('resumes a persisted creation after refresh and hides its portal in Local mode', async () => {
    const createWorkspace = workspaceCreation();
    sessionStorage.setItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
      JSON.stringify({ displayName: 'Saved', idempotencyKey: 'saved-key' }),
    );
    await render(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(createWorkspace).not.toHaveBeenCalled();
    await render();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector<HTMLInputElement>('#managed-new-workspace-name')
        ?.value,
    ).toBe('Saved');
    await click('Retry the same request');
    expect(createWorkspace).toHaveBeenCalledWith(
      { displayName: 'Saved' },
      expect.objectContaining({ idempotencyKey: 'saved-key' }),
    );
  });

  // 【補足】409（workspace_unavailable / idempotency_conflict）は「まだ確認できていない」状態として扱い、
  // 回復記録を残したまま、再試行で同じ冪等性キーを使い続けることを検証。
  it.each(['workspace_unavailable', 'idempotency_conflict'])(
    'retains the same pending operation after a %s conflict',
    async (code) => {
      const createWorkspace = workspaceCreation().mockRejectedValueOnce(
        new JavaManagedAgentHttpError(409, code, 'Not yet confirmed'),
      );
      await render();
      await openWorkspaceCreation();
      await nameWorkspace('Created');
      await click('Create workspace');
      const saved = sessionStorage.getItem(
        `qwen-managed-workspace-registration:${provider.storageKey}`,
      );
      expect(saved).not.toBeNull();
      await click('Retry the same request');
      expect(createWorkspace.mock.calls[1][1].idempotencyKey).toBe(
        JSON.parse(saved!).idempotencyKey,
      );
    },
  );

  // 【補足】作成ダイアログが WebShellPortalRootContext で指定されたポータルルート要素に描画される
  // （テーマやスコープ付き CSS が効くように。AGENTS.md の Web Shell UI 規約）ことを検証。
  it('uses the WebShell portal root for the creation dialog', async () => {
    workspaceCreation();
    const portal = document.createElement('div');
    document.body.appendChild(portal);
    try {
      await act(async () => {
        root.render(
          <WebShellPortalRootContext.Provider value={portal}>
            <I18nProvider language="en">
              <WorkspaceBindingCreator
                provider={provider}
                clientId="client-a"
                onCreated={onCreated}
              />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
        await flush();
      });
      await openWorkspaceCreation();
      expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
      expect(container.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await act(async () => root.render(null));
      portal.remove();
    }
  });

  // 【補足】空白のみ・制御文字を含む・129 文字以上の名前は、送信前にクライアント側で拒否し
  // 「1–128 文字」のエラーを表示することを検証。
  it.each(['   ', 'control\u0001name', 'a'.repeat(129)])(
    'rejects an invalid Workspace name before sending (%j)',
    async (name) => {
      const createWorkspace = workspaceCreation();
      await render();
      await openWorkspaceCreation();
      await nameWorkspace(name);
      const form = document.querySelector('[role="dialog"] form')!;
      await act(async () => {
        form.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
        await flush();
      });
      expect(createWorkspace).not.toHaveBeenCalled();
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        '1–128 characters',
      );
    },
  );

  // 【補足】Workspace 作成中（応答待ち）は入力欄を無効化し、ダイアログを閉じてもセッション作成を送れない（直列化）ことを検証。
  // 作成が完了すると入力欄が再び有効になる。
  it('serializes creation while keeping the composer blocked until read-back', async () => {
    let complete!: (value: typeof workspace) => void;
    const createWorkspace = workspaceCreation().mockReturnValue(
      new Promise<typeof workspace>((resolve) => {
        complete = resolve;
      }),
    );
    await render();
    await openWorkspaceCreation();
    await nameWorkspace('Created');
    await click('Create workspace');
    expect(editorMocks.props?.disabled).toBe(true);
    await click('Close');
    const sessionCommit = await sendInitial('keep my draft');
    expect(sessionCommit).not.toHaveBeenCalled();
    expect(provider.workspaceBinding?.createSession).not.toHaveBeenCalled();
    await act(async () => {
      complete({ ...workspace, workspaceId: 'ws-created' });
      await flush();
    });
    expect(createWorkspace).toHaveBeenCalledOnce();
    expect(editorMocks.props?.disabled).toBe(false);
  });

  // 【補足】名前が明確に拒否された（400 invalid_workspace_name）場合は名前欄を編集可能に戻し、修正した名前を
  // 新しい冪等性キーで送れることを検証（確定的な失敗なので古いキーを使い続ける必要が無い）。
  it('allows correcting a definite initial rejection with a fresh key', async () => {
    const createWorkspace = workspaceCreation().mockRejectedValueOnce(
      new JavaManagedAgentHttpError(
        400,
        'invalid_workspace_name',
        'Name refused',
      ),
    );
    await render();
    await openWorkspaceCreation();
    await nameWorkspace('Refused');
    await click('Create workspace');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Name refused',
    );
    expect(
      document.querySelector<HTMLInputElement>('#managed-new-workspace-name')
        ?.disabled,
    ).toBe(false);
    await nameWorkspace('Corrected');
    await click('Create workspace');
    expect(createWorkspace.mock.calls[1][0]).toEqual({
      displayName: 'Corrected',
    });
    expect(createWorkspace.mock.calls[1][1].idempotencyKey).not.toBe(
      createWorkspace.mock.calls[0][1].idempotencyKey,
    );
  });

  // 【補足】凍結した Workspace 作成要求を sessionStorage に保存できなければ、要求を送らずエラーを表示することを検証。
  it('does not send a creation unless the frozen request can be persisted', async () => {
    const createWorkspace = workspaceCreation();
    await render();
    await openWorkspaceCreation();
    await nameWorkspace('Created');
    const write = vi
      .spyOn(Object.getPrototypeOf(sessionStorage) as Storage, 'setItem')
      .mockImplementation(() => {
        throw new Error('unavailable');
      });
    try {
      await click('Create workspace');
      expect(createWorkspace).not.toHaveBeenCalled();
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'Browser session storage',
      );
    } finally {
      write.mockRestore();
    }
  });

  // 【補足】非表示（interactive=false）の間は入力欄を無効化し（dialogOpen 扱い、ツールバーも空）、DOM 要素は
  // 作り直さず保持する。再表示で選択中の Workspace が維持され、一覧の再取得も起きないことを検証。
  it('blocks a hidden composer while keeping its Workspace selection and owner', async () => {
    directCreation();
    await render();
    await act(async () => editorMocks.props!.onSelectWorkspace!('ws-a'));
    const editorNode = container.querySelector('[data-testid="shared-editor"]');
    await render(false);
    expect(editorMocks.props?.disabled).toBe(true);
    expect(editorMocks.props?.dialogOpen).toBe(true);
    expect(editorMocks.props?.visibleToolbarActions).toEqual([]);
    expect(container.querySelector('[data-testid="shared-editor"]')).toBe(
      editorNode,
    );
    await render();
    expect(editorMocks.props?.disabled).toBe(false);
    expect(editorMocks.props?.dialogOpen).toBe(false);
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-a');
    expect(provider.workspaceBinding?.list).toHaveBeenCalledOnce();
  });

  // 【補足】既定の Workspace が無く複数候補がある場合、最初の入力を送っても勝手に選ばず「Workspace を選んで」と表示することを検証。
  it('asks for a Workspace instead of sending a first input without one', async () => {
    const createSession = directCreation();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      list: vi.fn().mockResolvedValue({
        data: [
          workspace,
          { ...workspace, workspaceId: 'ws-b', displayName: 'B' },
        ],
        supported: true,
      }),
    };
    await render();
    const commit = await sendInitial('Read README');
    expect(createSession).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Choose a Workspace',
    );
  });

  // 【補足】作成画面が標準のウェルカム表示と共通エディタの部品（モデル・Workspace のツールバー等）を再利用していること、
  // 最初の入力が createSession の 1 回の要求として送られ（空作成や別途の submitPrompt は使わない）、
  // commit と作成完了通知がちょうど 1 回ずつ呼ばれることを検証。
  it('reuses the standard welcome and native editor controls for direct initial admission', async () => {
    const createSession = directCreation();
    await render();
    expect(container.textContent).toContain('Welcome to');
    expect(container.textContent).not.toContain('Create a Workspace session');
    expect(editorMocks.props).toEqual(
      expect.objectContaining({
        contextChipPlacement: 'below',
        visibleToolbarActions: ['model', 'workspace'],
        workspaceSelectorAlwaysVisible: true,
        shellModeEnabled: false,
        disableLegacyHistoryFallback: true,
        workspaceFeaturesEnabled: false,
      }),
    );
    const commit = await sendInitial('Read README');
    expect(createSession).toHaveBeenCalledExactlyOnceWith(
      {
        agentId: 'agent-a',
        workspaceId: 'ws-a',
        cwdRelative: '.',
        text: 'Read README',
      },
      expect.objectContaining({
        clientId: 'client-a',
        idempotencyKey: expect.any(String),
      }),
    );
    expect(createEmpty).not.toHaveBeenCalled();
    expect(provider.submitPrompt).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('session-a', 'ws-a');
  });

  // 【補足】ホスト提供のウェルカム描画関数（renderWelcomeHeader）に、解決済みのモデル ID が渡ることを検証。
  it('hands the resolved model id to host welcome renderers on the creation screen', async () => {
    directCreation();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      modelPresets: [{ agentId: 'agent-a', modelId: 'model-x', label: 'X' }],
    };
    const renderWelcomeHeader = vi.fn(() => null);
    await render(true, false, undefined, { renderWelcomeHeader });
    // The welcome renderer receives the same model id the composer footer
    // shows — not the agent id the preset also carries.
    // ウェルカム表示の描画関数には、入力欄フッターが表示するのと同じモデル ID が渡る。
    // プリセットが併せて持つ Agent ID ではない。
    expect(renderWelcomeHeader).toHaveBeenCalledWith(
      expect.objectContaining({ currentModel: 'model-x' }),
    );
  });

  // 【補足】ホスト提供の入力欄フッター（renderComposerFooter）が作成画面でも描画されることを検証。
  it('renders the host composer footer on the creation screen', async () => {
    directCreation();
    const CustomFooter = vi.fn(() => <div>HOST-CREATION-FOOTER</div>);
    await render(true, false, undefined, {
      renderComposerFooter: CustomFooter,
    });
    expect(CustomFooter).toHaveBeenCalled();
    expect(container.textContent).toContain('HOST-CREATION-FOOTER');
  });

  // 【補足】作業ディレクトリ用の独立した入力 UI を画面に出さず、Workspace の既定 cwd（qwen-code）をそのまま
  // 作成要求に使うことを検証。
  it('uses the Workspace default without showing separate directory controls', async () => {
    const createSession = directCreation();
    const project = { ...workspace, defaultCwdRelative: 'qwen-code' };
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [project],
      defaultWorkspace: project,
      supported: true,
    });
    await render();
    expect(container.querySelector('details')).toBeNull();
    expect(document.getElementById('managed-workspace-cwd')).toBeNull();
    expect(container.textContent).not.toContain('Relative directory');
    expect(container.textContent).not.toContain(
      'Sessions in the same Workspace',
    );
    expect(container.textContent).not.toContain('Refresh');
    await sendInitial('Read README');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-a',
        cwdRelative: 'qwen-code',
      }),
      expect.any(Object),
    );
  });

  // 【補足】Workspace メニューに並ぶ daemon（Local モード）の作業先のうち、信頼済み（trusted）のものだけが選択でき、
  // 元のホスト（hostOrigin）・cwd を保ったままコールバックに渡されることを検証。未信頼のものは選べない。
  // 選んでも Managed 側のセッションや Workspace は作られず、入力欄もクリアされない。
  it('selects trusted daemon targets with their original host and cwd without creating resources', async () => {
    const createSession = directCreation();
    const onSelectDaemonWorkspace = vi.fn();
    const daemonWorkspaces = [
      {
        id: 'primary',
        cwd: '/qwen-code',
        label: 'qwen-code · Local',
        primary: true,
        trusted: true,
      },
      {
        id: 'secondary',
        cwd: '/other',
        label: 'Other · Local',
        primary: false,
        trusted: true,
      },
      {
        id: 'remote',
        cwd: '/qwen-code',
        label: 'Remote · Local',
        primary: true,
        trusted: true,
        hostOrigin: 'https://remote.example',
      },
      {
        id: 'untrusted',
        cwd: '/untrusted',
        label: 'Untrusted · Local',
        primary: false,
        trusted: false,
      },
    ];
    await render(true, false, undefined, {
      daemonWorkspaces,
      onSelectDaemonWorkspace,
    });
    for (const target of daemonWorkspaces.slice(0, 2)) {
      await workspaceAction(target.label);
      expect(onSelectDaemonWorkspace).toHaveBeenLastCalledWith(target);
    }
    await workspaceAction('Remote · Localremote.example');
    expect(onSelectDaemonWorkspace).toHaveBeenLastCalledWith(
      daemonWorkspaces[2],
    );
    await workspaceAction('Untrusted · Local');
    expect(onSelectDaemonWorkspace).toHaveBeenCalledTimes(3);
    expect(createSession).not.toHaveBeenCalled();
    expect(createEmpty).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(editorMocks.clear).not.toHaveBeenCalled();
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-a');
  });

  // 【補足】daemon の選択肢を開いた状態で Managed のセッション作成が不確実（応答喪失）になったら、その選択肢を
  // クリックしても切り替えない（保留中の Managed 要求を見失わないため）ことを検証。
  it('blocks a daemon choice already open when Managed creation becomes uncertain', async () => {
    const createSession = directCreation();
    createSession.mockRejectedValue(new TypeError('Lost response'));
    const onSelectDaemonWorkspace = vi.fn();
    await render(true, false, undefined, {
      daemonWorkspaces: [
        {
          id: 'daemon',
          cwd: '/qwen-code',
          label: 'qwen-code · Local',
          primary: true,
          trusted: true,
        },
      ],
      onSelectDaemonWorkspace,
    });
    await act(async () => {
      container
        .querySelector<HTMLElement>('button[aria-label="Workspace"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
    const choice = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'qwen-code · Local')!;
    expect(choice).toBeDefined();
    await sendInitial('Keep this Managed request');
    await act(async () => choice.click());
    expect(onSelectDaemonWorkspace).not.toHaveBeenCalled();
    expect(editorMocks.props!.workspaceSelectionDisabled).toBe(true);
    expect(
      sessionStorage.getItem(
        `qwen-managed-workspace-create:${provider.storageKey}`,
      ),
    ).toContain('Keep this Managed request');
    expect(editorMocks.clear).not.toHaveBeenCalled();
  });

  // 【補足】Workspace 作成（ローカル取り込み）の結果が不確実な間は、daemon への切り替えを無効化し回復記録を保持することを検証。
  it('keeps daemon selection disabled while a workspace registration is uncertain', async () => {
    directCreation();
    const key = `qwen-managed-workspace-registration:${provider.storageKey}`;
    const receipt = JSON.stringify({
      displayName: 'Project',
      localPath: '/project',
      idempotencyKey: 'pending-registration',
    });
    sessionStorage.setItem(key, receipt);
    const onSelectDaemonWorkspace = vi.fn();
    await render(true, false, undefined, {
      daemonWorkspaces: [
        {
          id: 'daemon',
          cwd: '/qwen-code',
          label: 'qwen-code · Local',
          primary: true,
          trusted: true,
        },
      ],
      onSelectDaemonWorkspace,
    });
    await click('Close');
    await workspaceAction('qwen-code · Local');
    expect(onSelectDaemonWorkspace).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(key)).toBe(receipt);
  });

  // 【補足】作業ディレクトリ編集はキャンセルなら破棄、保存なら上書き値（services/api）として作成要求に使われること、
  // どちらでも入力欄のスコープや下書きをリセットしないことを検証。
  it('cancels directory edits and saves an override without resetting the composer', async () => {
    const createSession = directCreation();
    await render();
    const scope = editorMocks.props!.composerScopeKey;
    await workspaceAction('Working directory');
    expect(editorMocks.props!.dialogOpen).toBe(true);
    await typeInput('managed-workspace-cwd', 'discarded');
    await click('cancel');
    await workspaceAction('Working directory');
    expect(
      document.querySelector<HTMLInputElement>('#managed-workspace-cwd')!.value,
    ).toBe('.');
    await typeInput('managed-workspace-cwd', 'services/api');
    await click('save');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(editorMocks.props!.dialogOpen).toBe(false);
    expect(editorMocks.props!.composerScopeKey).toBe(scope);
    expect(editorMocks.clear).not.toHaveBeenCalled();
    expect(editorMocks.setText).not.toHaveBeenCalled();
    await sendInitial('Keep this draft');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwdRelative: 'services/api',
        text: 'Keep this draft',
      }),
      expect.any(Object),
    );
  });

  // 【補足】Workspace 一覧の取得に失敗してもメニューの「Refresh」は使え、再取得に成功すればエラーが消えて送信できることを検証。
  it('keeps Refresh in the Workspace menu after discovery fails', async () => {
    const createSession = directCreation();
    vi.mocked(provider.workspaceBinding!.list)
      .mockRejectedValueOnce(new Error('Discovery failed'))
      .mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      });
    await render();
    expect(container.textContent).toContain('Discovery failed');
    expect(editorMocks.props!.workspaceSelectionDisabled).toBe(false);
    await workspaceAction('Refresh');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await sendInitial('Read');
    expect(createSession).toHaveBeenCalledOnce();
  });

  // 【補足】ページング（nextCursor）で次ページの Workspace を読み込めることと、作業ディレクトリを上書き中に別 Workspace へ
  // 切り替えようとすると確認ダイアログが出ることを検証。「Keep selection」なら現状維持、「Switch」なら切り替えて
  // 新しい Workspace の既定 cwd になる。
  it('loads another Workspace page from the menu and confirms a directory override before switching', async () => {
    directCreation();
    const other = {
      ...workspace,
      workspaceId: 'ws-b',
      displayName: 'B',
      defaultCwdRelative: 'other-project',
    };
    vi.mocked(provider.workspaceBinding!.list)
      .mockResolvedValueOnce({
        data: [workspace],
        defaultWorkspace: workspace,
        nextCursor: 'next-page',
        supported: true,
      })
      .mockResolvedValueOnce({ data: [other], supported: true });
    await render();
    await workspaceAction('Load more');
    expect(provider.workspaceBinding!.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'next-page' }),
    );
    await workspaceAction('Working directory');
    await typeInput('managed-workspace-cwd', 'services/api');
    await click('save');
    await act(async () => editorMocks.props!.onSelectWorkspace!('ws-b'));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await click('Keep selection');
    await expectWorkingDirectory('services/api');
    await act(async () => editorMocks.props!.onSelectWorkspace!('ws-b'));
    await click('Switch');
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-b');
    await expectWorkingDirectory('other-project');
  });

  // 【補足】次ページ読み込み中も入力欄は編集可能・アイドル表示のまま（isPreparing で「準備中」だけを伝える）であることを検証。
  it('keeps the composer editable and idle while another Workspace page loads', async () => {
    directCreation();
    let loadPage!: (value: {
      data: (typeof workspace)[];
      supported: boolean;
    }) => void;
    vi.mocked(provider.workspaceBinding!.list)
      .mockReset()
      .mockResolvedValueOnce({
        data: [workspace],
        defaultWorkspace: workspace,
        nextCursor: 'next-page',
        supported: true,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            loadPage = resolve;
          }),
      );
    await render(true, false, undefined, {
      alignManagedChatWithHost: true,
    });
    // First paint after the initial list resolves: no turn, no queue, so the
    // aligned placeholder must be the idle copy, not "processing".
    // 初期一覧の解決後の最初の描画: ターンもキューも無いので、ホストに揃えたプレースホルダーは
    // 「処理中」ではなくアイドル用の文言でなければならない。
    expect(editorMocks.props?.placeholderText).toBe(
      'Type a message or @ file path',
    );
    await workspaceAction('Load more');
    // The background page fetch is soft preparation: hard-disabling the
    // editor here would drop keystrokes typed while the page is in flight.
    // バックグラウンドのページ取得は「ソフトな準備」である。ここでエディタを完全に無効化すると、
    // ページ取得中に打ったキー入力が失われてしまう。
    expect(editorMocks.props?.disabled).toBe(false);
    expect(editorMocks.props?.isPreparing).toBe(true);
    expect(editorMocks.props?.placeholderText).toBe(
      'Type a message or @ file path',
    );
    await act(async () => {
      loadPage({ data: [workspace], supported: true });
      await flush();
    });
    expect(editorMocks.props?.disabled).toBe(false);
    expect(editorMocks.props?.isPreparing).toBe(false);
  });

  // 【補足】作成応答が失われた後は、最初の入力・モデル・Workspace が凍結され変更できないことを検証。
  // 再試行で作成が受理された後に読み戻しが失敗した場合は、作成を再送せず「Retry reading session」で読み戻しだけを
  // 再試行する。成功時に commit と作成完了通知が 1 回ずつ呼ばれ、別途の submitPrompt は使われない。
  it('freezes the initial prompt and choices, then retries only read-back after creation', async () => {
    const createSession = directCreation();
    createSession.mockRejectedValueOnce(new TypeError('Lost response'));
    getSession.mockRejectedValueOnce(new TypeError('Read failed'));
    await render();
    const commit = await sendInitial('Frozen input');
    await act(async () => {
      editorMocks.props!.onSelectModel!('agent-b');
      editorMocks.props!.onSelectWorkspace!('ws-other');
    });
    expect(editorMocks.props!.currentModel).toBe('agent-a');
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-a');
    expect(commit).not.toHaveBeenCalled();
    await click('Retry the same request');
    expect(createSession.mock.calls[1]).toEqual(createSession.mock.calls[0]);
    expect(commit).not.toHaveBeenCalled();
    await click('Retry reading session');
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(provider.submitPrompt).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('session-a', 'ws-a');
  });

  // 【補足】サーバーが既定 Workspace を返さない場合、候補が 1 つしか無くても自動選択しない（明示的な選択を求める）ことを検証。
  it('does not silently pick a sole Workspace when the server has no default', async () => {
    const createSession = directCreation();
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace],
      supported: true,
    });
    await render();
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('');
    expect(editorMocks.props!.workspaceSelectorAlwaysVisible).toBe(true);
    const rejectedCommit = await sendInitial('Read');
    expect(createSession).not.toHaveBeenCalled();
    expect(rejectedCommit).not.toHaveBeenCalled();
    await act(async () => editorMocks.props!.onSelectWorkspace!('ws-a'));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await sendInitial('Read');
    expect(createSession).toHaveBeenCalledOnce();
  });

  // 【補足】作業ディレクトリが明確に拒否された（400 invalid_cwd）場合、エラーを表示し、入力を確定（commit）もクリアもしないことを検証。
  it('shows a rejected directory without committing the draft', async () => {
    const createSession = directCreation();
    createSession.mockRejectedValue(
      new JavaManagedAgentHttpError(400, 'invalid_cwd', 'Invalid directory'),
    );
    await render();
    const commit = await sendInitial('Keep this input');
    expect(container.querySelector('details')).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Invalid directory',
    );
    expect(commit).not.toHaveBeenCalled();
    expect(editorMocks.clear).not.toHaveBeenCalled();
  });

  // 【補足】結果不明の作成要求がある状態で再マウントすると、凍結した入力を表示し「既に実行中かもしれない」旨と
  // 再送の副作用の警告を出す。「Abandon local confirmation」で破棄すると onAbandoned が呼ばれ、
  // 下書きがエディタに戻される（setText）ことを検証。
  it('recovers frozen initial input and restores it after abandoning an uncertain request', async () => {
    const createSession = directCreation();
    createSession.mockRejectedValue(new TypeError('Lost response'));
    await render();
    await sendInitial('Keep my draft');
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(editorMocks.props!.composerInput).toEqual({ text: 'Keep my draft' });
    expect(container.textContent).toContain(
      'A session with this input may already exist or be running.',
    );
    expect(container.textContent).toContain('may repeat its effects');
    await click('Abandon local confirmation');
    expect(onAbandoned).toHaveBeenCalledOnce();
    expect(editorMocks.setText).toHaveBeenCalledExactlyOnceWith(
      'Keep my draft',
    );
    expect(editorMocks.clear).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledOnce();
  });

  // 【補足】入力が空の旧い保留要求は、現在のサーバーが直接入力付き作成に対応していても、空作成（createEmpty）として
  // 元の clientId・冪等性キーのまま再送することを検証（要求の種類を途中で変えない）。
  it('replays an older empty creation as empty even when direct input is supported', async () => {
    const createSession = directCreation();
    sessionStorage.setItem(
      `qwen-managed-workspace-create:${provider.storageKey}`,
      JSON.stringify({
        agentId: 'agent-a',
        workspaceId: 'ws-a',
        cwdRelative: '.',
        input: [],
        clientId: 'old-client',
        idempotencyKey: 'old-key',
      }),
    );
    createEmpty.mockResolvedValue({ sessionId: 'session-a' });
    await render();
    await click('Retry the same request');
    expect(createSession).not.toHaveBeenCalled();
    expect(createEmpty).toHaveBeenCalledWith(
      { agentId: 'agent-a', workspaceId: 'ws-a', cwdRelative: '.' },
      expect.objectContaining({
        clientId: 'old-client',
        idempotencyKey: 'old-key',
      }),
    );
    expect(editorMocks.clear).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('session-a', 'ws-a');
  });

  // 【補足】設定上の既定 Agent がプリセットにあればそれを、無ければ（server-default）プリセットの先頭（agent-b）を
  // 初期選択し、その名前付きモデルで作成することを検証。モデル一覧はプリセットの順序どおりに表示される。
  it.each([
    { configuredAgent: 'agent-a', selectedAgent: 'agent-a' },
    { configuredAgent: 'server-default', selectedAgent: 'agent-b' },
  ])(
    'creates with a named model when the configured default is $configuredAgent',
    async ({ configuredAgent, selectedAgent }) => {
      const createSession = directCreation();
      provider.workspaceBinding = {
        ...provider.workspaceBinding!,
        agentId: configuredAgent,
        modelPresets: [
          { agentId: 'agent-b', label: 'Model B' },
          { agentId: 'agent-a', label: 'Model A' },
        ],
      };
      getSession.mockResolvedValue({
        sessionId: 'session-a',
        agentId: selectedAgent,
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      });
      await render();
      expect(editorMocks.props!.availableModels).toEqual([
        { id: 'agent-b', label: 'Model B' },
        { id: 'agent-a', label: 'Model A' },
      ]);
      expect(editorMocks.props!.currentModel).toBe(selectedAgent);
      await sendInitial('Read README');
      expect(createSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          agentId: selectedAgent,
          text: 'Read README',
        }),
        expect.any(Object),
      );
      expect(onCreated).toHaveBeenCalledExactlyOnceWith('session-a', 'ws-a');
    },
  );

  // 【補足】空作成の応答が失われたら選んだモデル（agent-b）を凍結し、モデル一覧が変わっても同じ要求・キーで再送する。
  // 読み戻したセッションの Agent が異なる（wrong-agent）場合は作成完了にせず、正しい Agent が読み戻せたときに完了とすることを検証。
  it('freezes the selected model across an unconfirmed create and checks the returned Agent identity', async () => {
    provider = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: [
          { agentId: 'agent-a', label: 'Model A' },
          { agentId: 'agent-b', label: 'Model B' },
        ],
      },
    };
    createEmpty
      .mockRejectedValueOnce(new TypeError('Lost response'))
      .mockResolvedValue({ sessionId: 'session-b' });
    getSession.mockResolvedValue({
      sessionId: 'session-b',
      agentId: 'wrong-agent',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    await act(async () =>
      container.querySelector<HTMLElement>('#managed-model-select')!.click(),
    );
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((item) => item.textContent === 'Model B')!
        .click(),
    );
    await click('Create session');
    expect(container.querySelector('#managed-model-select')).toBeNull();
    provider = {
      ...provider,
      workspaceBinding: { ...provider.workspaceBinding!, modelPresets: [] },
    };
    await render();
    await click('Retry the same request');
    expect(createEmpty.mock.calls[0][0].agentId).toBe('agent-b');
    expect(createEmpty.mock.calls[1][0]).toEqual(createEmpty.mock.calls[0][0]);
    expect(createEmpty.mock.calls[1][1].idempotencyKey).toBe(
      createEmpty.mock.calls[0][1].idempotencyKey,
    );
    expect(onCreated).not.toHaveBeenCalled();
    getSession.mockResolvedValue({
      sessionId: 'session-b',
      agentId: 'agent-b',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await click('Retry reading session');
    expect(createEmpty).toHaveBeenCalledTimes(2);
    expect(onCreated).toHaveBeenCalledWith('session-b', 'ws-a');
  });

  // 【補足】作成または読み戻しの最中に、同一 identity（storageKey が同じ）の provider オブジェクトが作り直されても、
  // 実行中の要求を中断（AbortSignal の abort）せずに完了させることを検証。
  // 再試行や破棄の UI を出さず、要求は 1 回だけで、完了後に回復記録が削除される。
  it.each(['create', 'read'])(
    'finishes an in-flight %s after a same-identity provider refresh',
    async (stage) => {
      const session = {
        sessionId: 'session-a',
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      };
      let resolveCommand!: (value: typeof session) => void;
      createEmpty.mockResolvedValue({ sessionId: 'session-a' });
      getSession.mockResolvedValue(session);
      const command = stage === 'create' ? createEmpty : getSession;
      command.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCommand = resolve;
          }),
      );
      await render();
      await click('Create session');
      const signal = command.mock.calls[0][1].signal as AbortSignal;
      provider = {
        ...provider,
        workspaceBinding: { ...provider.workspaceBinding! },
      };
      await render();
      expect(signal.aborted).toBe(false);
      const buttons = [...container.querySelectorAll('button')];
      expect(
        buttons.some((item) => item.textContent?.startsWith('Retry')),
      ).toBe(false);
      expect(
        buttons.some(
          (item) => item.textContent === 'Abandon local confirmation',
        ),
      ).toBe(false);
      expect(container.textContent).not.toContain('Creation is unconfirmed');
      await act(async () => {
        resolveCommand(session);
        await flush();
      });
      expect(createEmpty).toHaveBeenCalledTimes(1);
      expect(getSession).toHaveBeenCalledTimes(1);
      expect(onCreated).toHaveBeenCalledExactlyOnceWith('session-a', 'ws-a');
      expect(
        sessionStorage.getItem(
          `qwen-managed-workspace-create:${provider.storageKey}`,
        ),
      ).toBeNull();
    },
  );

  // 【補足】拡張パッケージ（extensions）カタログを全件表示しつつ、セッションで選べるのは最大 32 個までであることを検証。
  // 上限に達すると残りのチェックボックスは無効化され、1 つ外せば再び選べるようになる。
  it.each([32, 33, 256])(
    'displays a valid %i-package catalog and caps the Session selection at 32',
    async (count) => {
      provider = {
        ...provider,
        extensions: {
          list: vi.fn().mockResolvedValue({
            supported: true,
            extensions: Array.from({ length: count }, (_, index) => ({
              pin: {
                extensionId: `ext_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
                packageRevision: 1,
                packageDigest: 'a'.repeat(64),
              },
              manifest: { name: `Review package ${index + 1}`, version: '1' },
            })),
          }),
        } as unknown as ManagedAgentProvider['extensions'],
      };
      await render();
      const choices = [
        ...container.querySelectorAll<HTMLInputElement>(
          'input[type="checkbox"]',
        ),
      ].filter((input) =>
        input.closest('label')?.textContent?.includes('Review package'),
      );
      expect(choices).toHaveLength(count);
      for (const choice of choices.slice(0, 32))
        await act(async () => choice.click());
      expect(choices.filter((choice) => choice.checked)).toHaveLength(32);
      if (count > 32) {
        expect(choices[32]!.disabled).toBe(true);
        await act(async () => choices[32]!.click());
        expect(choices[32]!.checked).toBe(false);
        await act(async () => choices[0]!.click());
        expect(choices[32]!.disabled).toBe(false);
        await act(async () => choices[32]!.click());
        expect(choices.filter((choice) => choice.checked)).toHaveLength(32);
      }
    },
  );

  // 【補足】選んだ拡張パッケージのピン（ID・リビジョン・ダイジェスト）と、任意入力の設定リビジョン（7）を作成要求に含め、
  // 再試行でも同じ内容・同じ冪等性キーで送ることを検証。
  it('freezes selected package and settings revisions across creation retries', async () => {
    const pin = {
      extensionId: 'ext_00000000-0000-4000-8000-000000000001',
      packageRevision: 2,
      packageDigest: 'a'.repeat(64),
    };
    provider = {
      ...provider,
      extensions: {
        list: vi.fn().mockResolvedValue({
          supported: true,
          extensions: [
            { pin, manifest: { name: 'Frozen package', version: '2' } },
          ],
        }),
      } as unknown as ManagedAgentProvider['extensions'],
    };
    createEmpty
      .mockRejectedValueOnce(new TypeError('response lost'))
      .mockResolvedValueOnce({ sessionId: 'session-a' });
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    const checkbox = [
      ...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ].find((input) =>
      input.closest('label')?.textContent?.includes('Frozen package'),
    )!;
    expect(checkbox).toBeDefined();
    await act(async () => checkbox.click());
    const revision = container.querySelector<HTMLInputElement>(
      '[aria-label="Settings revision (optional): Frozen package"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(revision, '7');
      revision.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Create session');
    expect(createEmpty.mock.calls[0]?.[0].extensionPins).toEqual([
      { ...pin, settingsRevision: 7 },
    ]);
    await click('Retry the same request');
    expect(createEmpty.mock.calls[1]?.[0]).toEqual(
      createEmpty.mock.calls[0]?.[0],
    );
    expect(createEmpty.mock.calls[1]?.[1].idempotencyKey).toEqual(
      createEmpty.mock.calls[0]?.[1].idempotencyKey,
    );
  });

  // 【補足】空作成の応答喪失時に、空入力と clientId を含む要求が sessionStorage に保存され「未確認」と表示される。
  // 再マウント後の再試行で同じ要求・キーが送られ、セッションと Workspace の紐付け（binding）を確認できたら
  // 作成完了となり回復記録が削除されることを検証。
  it('retries the frozen request after a lost response and confirms binding', async () => {
    createEmpty
      .mockRejectedValueOnce(new TypeError('connection lost'))
      .mockResolvedValueOnce({ sessionId: 'session-a' });
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    await click('Create session');
    const saved = sessionStorage.getItem(
      'qwen-managed-workspace-create:host:scope-a:agent-a:workspace-v1',
    );
    expect(saved).toContain('"input":[]');
    expect(saved).toContain('"clientId":"client-a"');
    expect(container.textContent).toContain('Creation is unconfirmed');

    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    await click('Retry the same request');
    expect(createEmpty).toHaveBeenCalledTimes(2);
    expect(createEmpty.mock.calls[1][0]).toEqual(createEmpty.mock.calls[0][0]);
    expect(createEmpty.mock.calls[1][1].idempotencyKey).toBe(
      createEmpty.mock.calls[0][1].idempotencyKey,
    );
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
    expect(
      sessionStorage.getItem(
        `qwen-managed-workspace-create:${provider.storageKey}`,
      ),
    ).toBeNull();
  });

  it.each([
    new TypeError('read failed'),
    new JavaManagedAgentHttpError(403, 'workspace_forbidden', 'denied'),
  ])('only retries reading after creation is accepted: %s', async (error) => {
    // 【補足】作成が受理された（セッション ID が返った）後の読み戻し失敗（通信エラー・403）では、作成を再送せず
    // 読み戻しだけを再試行することを検証。createEmpty は 1 回のまま、getSession が 2 回呼ばれる。
    createEmpty.mockResolvedValue({ sessionId: 'session-a' });
    getSession.mockRejectedValueOnce(error).mockResolvedValueOnce({
      sessionId: 'session-a',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    await click('Create session');
    expect(container.textContent).toContain('Retry reading session');
    await click('Retry reading session');
    expect(createEmpty).toHaveBeenCalledTimes(1);
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】アンマウントで中断（aborted）された作成要求がその後エラーで終わっても、回復記録を消さないことを検証。
  // 再マウント後の再試行が 403 で拒否されても、記録は元のまま残り「未確認」の表示が続く
  // （最初の要求が実際にはサーバーに届いている可能性があるため）。
  it('keeps the recovery record when an aborted create is later denied', async () => {
    let rejectFirst!: (error: Error) => void;
    createEmpty
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(403, 'workspace_forbidden', 'denied'),
      );
    await render();
    await click('Create session');
    const key =
      'qwen-managed-workspace-create:host:scope-a:agent-a:workspace-v1';
    const saved = sessionStorage.getItem(key);
    expect(createEmpty).toHaveBeenCalledTimes(1);
    expect(saved).not.toBeNull();

    await act(async () => root.unmount());
    await act(async () => {
      rejectFirst(new Error('aborted'));
      await flush();
    });
    root = createRoot(container);
    await render();
    await click('Retry the same request');
    expect(createEmpty).toHaveBeenCalledTimes(2);
    expect(createEmpty.mock.calls[1][0]).toEqual(createEmpty.mock.calls[0][0]);
    expect(createEmpty.mock.calls[1][1].idempotencyKey).toBe(
      createEmpty.mock.calls[0][1].idempotencyKey,
    );
    expect(sessionStorage.getItem(key)).toBe(saved);
    expect(container.textContent).toContain('Creation is unconfirmed');
  });

  // 【補足】408（タイムアウト）・429（レート制限）は一時的なエラーなので、凍結した要求を保持し、
  // 再試行で全く同じ引数（キーを含む）を送ることを検証。
  it.each([408, 429])(
    'retains the frozen create after HTTP %s',
    async (status) => {
      createEmpty
        .mockRejectedValueOnce(
          new JavaManagedAgentHttpError(status, 'retry', 'retry'),
        )
        .mockResolvedValueOnce({ sessionId: 'session-a' });
      getSession.mockResolvedValue({
        sessionId: 'session-a',
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      });
      await render();
      await click('Create session');
      expect(
        sessionStorage.getItem(
          `qwen-managed-workspace-create:${provider.storageKey}`,
        ),
      ).not.toBeNull();
      await click('Retry the same request');
      expect(createEmpty).toHaveBeenCalledTimes(2);
      expect(createEmpty.mock.calls[1]).toEqual(createEmpty.mock.calls[0]);
      expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
    },
  );

  // 【補足】既定 Workspace が無い場合、明示的に選ぶまで空作成も行わないことを検証。
  it('requires an explicit selection when no default is configured', async () => {
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace],
      supported: true,
    });
    await render();
    await click('Create session');
    expect(createEmpty).not.toHaveBeenCalled();
  });

  // 【補足】既定 Workspace が 1 ページ目の一覧に無くても選択状態にし、次ページに同じ Workspace が来ても
  // 選択肢に重複表示しない（重複排除）ことを検証。
  it('selects the explicit default outside the first page and deduplicates it', async () => {
    vi.mocked(provider.workspaceBinding!.list)
      .mockResolvedValueOnce({
        data: [{ ...workspace, workspaceId: 'ws-b', displayName: 'B' }],
        defaultWorkspace: workspace,
        nextCursor: 'page-2',
        supported: true,
      })
      .mockResolvedValueOnce({ data: [workspace], supported: true });
    createEmpty.mockResolvedValue({ sessionId: 'session-a' });
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe(
      'A (ws-a)',
    );
    await click('Load more');
    await act(async () => {
      container.querySelector<HTMLElement>('[role="combobox"]')!.click();
    });
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(
      options.filter((item) => item.textContent === 'A (ws-a)'),
    ).toHaveLength(1);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await click('Create session');
    expect(createEmpty.mock.calls[0][0].workspaceId).toBe('ws-a');
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】作業ディレクトリを編集した状態で別 Workspace を選ぶと確認ダイアログ（alertdialog）が出る。
  // 「Keep selection」なら選択と編集値を保持し、「Switch」なら切り替えて cwd を新しい既定値（.）に戻すことを検証。
  it('requires confirmation before switching an edited directory', async () => {
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [
        workspace,
        { ...workspace, workspaceId: 'ws-b', displayName: 'B' },
      ],
      defaultWorkspace: workspace,
      supported: true,
    });
    await render();
    const directory = container.querySelector<HTMLInputElement>(
      '#managed-workspace-cwd',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(directory, 'services/api');
      directory.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await chooseWorkspace('B (ws-b)');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(directory.value).toBe('services/api');
    await click('Keep selection');
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe(
      'A (ws-a)',
    );
    expect(directory.value).toBe('services/api');
    await chooseWorkspace('B (ws-b)');
    await click('Switch');
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe(
      'B (ws-b)',
    );
    expect(directory.value).toBe('.');
    expect(createEmpty).not.toHaveBeenCalled();
  });

  // 【補足】外部から指定された Workspace（ws-b）が一覧の 1 ページ目に無くても個別取得（get）で検証して選択し、
  // その Workspace と既定 cwd（docs）でのみ作成することを検証。
  it('validates an explicit workspace outside the first page and creates only in that workspace', async () => {
    const target = {
      ...workspace,
      workspaceId: 'ws-b',
      displayName: 'B',
      defaultCwdRelative: 'docs',
    };
    vi.mocked(provider.workspaceBinding!.get).mockResolvedValue(target);
    createEmpty.mockResolvedValue({ sessionId: 'session-b' });
    getSession.mockResolvedValue({
      sessionId: 'session-b',
      workspace: { workspaceId: 'ws-b', cwdRelative: 'docs' },
    });
    await render(true, false, 'ws-b');
    expect(provider.workspaceBinding!.get).toHaveBeenCalledWith(
      'ws-b',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe(
      'B (ws-b)',
    );
    await click('Create session');
    expect(createEmpty).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-b', cwdRelative: 'docs' }),
      expect.any(Object),
    );
    expect(onCreated).toHaveBeenCalledWith('session-b', 'ws-b');
  });

  // 【補足】外部から指定された Workspace の取得が 401/403/404 で失敗しても、既定 Workspace に勝手に置き換えず、
  // エラーを表示して作成をブロックすることを検証（ユーザーの意図と違う場所でセッションを作らない）。
  it.each([401, 403, 404])(
    'does not replace an explicit workspace with the default after HTTP %s',
    async (status) => {
      directCreation();
      vi.mocked(provider.workspaceBinding!.get).mockRejectedValue(
        new JavaManagedAgentHttpError(
          status,
          'unavailable',
          'Requested workspace unavailable',
        ),
      );
      await render(true, false, 'ws-missing');
      expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-missing');
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Requested workspace unavailable',
      );
      await act(async () =>
        editorMocks.props!.onSubmit(
          'Do not use default',
          undefined,
          undefined,
          vi.fn(),
        ),
      );
      expect(provider.workspaceBinding!.createSession).not.toHaveBeenCalled();
      expect(createEmpty).not.toHaveBeenCalled();
    },
  );

  // 【補足】外部から指定された Workspace がセッション作成不可（canCreateSession: false）なら、既定 Workspace が
  // 別にあってもそちらで作成せず、送信を拒否することを検証。
  it('refuses an explicit non-creatable workspace even when another workspace is the default', async () => {
    directCreation();
    vi.mocked(provider.workspaceBinding!.get).mockResolvedValue({
      ...workspace,
      workspaceId: 'ws-b',
      canCreateSession: false,
    });
    await render(true, false, 'ws-b');
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-b');
    await act(async () =>
      editorMocks.props!.onSubmit(
        'Do not use default',
        undefined,
        undefined,
        vi.fn(),
      ),
    );
    expect(provider.workspaceBinding!.createSession).not.toHaveBeenCalled();
    expect(createEmpty).not.toHaveBeenCalled();
  });

  // 【補足】外部から新しい Workspace が指定され検証中の間は、古い Workspace での送信をブロックすることを検証。
  // 検証完了後は新しい Workspace が選択され、入力欄のスコープ・下書きは維持される。
  it('blocks old-workspace submission while a new external target is being checked and preserves the draft', async () => {
    directCreation();
    await render();
    const submit = editorMocks.props!.onSubmit;
    const scope = editorMocks.props!.composerScopeKey;
    let resolveTarget!: (value: typeof workspace) => void;
    vi.mocked(provider.workspaceBinding!.get).mockReturnValue(
      new Promise((resolve) => {
        resolveTarget = resolve;
      }),
    );
    await render(true, false, 'ws-b');
    await act(async () =>
      submit('Keep old draft', undefined, undefined, vi.fn()),
    );
    expect(provider.workspaceBinding!.createSession).not.toHaveBeenCalled();
    await act(async () => {
      resolveTarget({ ...workspace, workspaceId: 'ws-b', displayName: 'B' });
      await flush();
    });
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-b');
    expect(editorMocks.props!.composerScopeKey).toBe(scope);
    expect(editorMocks.clear).not.toHaveBeenCalled();
    expect(editorMocks.setText).not.toHaveBeenCalled();
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-b');
  });

  // 【補足】作業ディレクトリを編集済みの状態で外部（ナビゲーション）から Workspace 変更が要求されたら確認ダイアログを出し、
  // 確認中は送信をブロックする。キャンセル（Keep selection）なら現在の選択を onSelectWorkspace で外部に通知して
  // 編集値を保持し、Switch なら切り替えて新しい既定 cwd（docs）にすることを検証。
  it('confirms externally requested workspace changes with edited cwd and reports the retained selection on cancel', async () => {
    directCreation();
    vi.mocked(provider.workspaceBinding!.get).mockImplementation(
      async (id) => ({
        ...workspace,
        workspaceId: id,
        displayName: id,
        defaultCwdRelative: id === 'ws-b' ? 'docs' : '.',
      }),
    );
    await render();
    await workspaceAction('Working directory');
    await typeInput('managed-workspace-cwd', 'services/api');
    await click('save');
    const scope = editorMocks.props!.composerScopeKey;
    await render(true, false, 'ws-b');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-a');
    await act(async () =>
      editorMocks.props!.onSubmit('Keep draft', undefined, undefined, vi.fn()),
    );
    expect(provider.workspaceBinding!.createSession).not.toHaveBeenCalled();
    await click('Keep selection');
    expect(onSelectWorkspace).toHaveBeenLastCalledWith('ws-a');
    await expectWorkingDirectory('services/api');
    await render(true, false, 'ws-a');
    await render(true, false, 'ws-b');
    await click('Switch');
    expect(onSelectWorkspace).toHaveBeenLastCalledWith('ws-b');
    expect(editorMocks.props!.selectedWorkspaceCwd).toBe('ws-b');
    await expectWorkingDirectory('docs');
    expect(editorMocks.props!.composerScopeKey).toBe(scope);
    expect(editorMocks.clear).not.toHaveBeenCalled();
  });

  // 【補足】結果不明の作成要求がある間にナビゲーションで別 Workspace が要求されても、その Workspace を取得せず、
  // 保留中の要求は元の Workspace（ws-a）に紐付いたまま同じ内容で再送されることを検証。
  it('keeps a pending request bound to its original workspace when navigation requests another one', async () => {
    const createSession = directCreation();
    createSession.mockRejectedValueOnce(new TypeError('Lost response'));
    await render();
    await act(async () =>
      editorMocks.props!.onSubmit(
        'Frozen input',
        undefined,
        undefined,
        vi.fn(),
      ),
    );
    const firstRequest = createSession.mock.calls[0];
    await render(true, false, 'ws-b');
    expect(provider.workspaceBinding!.get).not.toHaveBeenCalledWith(
      'ws-b',
      expect.anything(),
    );
    await click('Retry the same request');
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(createSession.mock.calls[1]).toEqual(firstRequest);
    expect(firstRequest[0].workspaceId).toBe('ws-a');
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】セッション作成不可の Workspace は選択肢として無効化（aria-disabled）され、選んでも選択が変わらないことを検証。
  it('does not allow a non-creatable workspace to be selected', async () => {
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [
        workspace,
        {
          ...workspace,
          workspaceId: 'ws-b',
          displayName: 'Restricted',
          canCreateSession: false,
        },
      ],
      defaultWorkspace: workspace,
      supported: true,
    });
    await render();
    await chooseWorkspace('Restricted (ws-b)');
    const option = document.querySelector(
      '[role="option"][aria-disabled="true"]',
    );
    expect(option?.textContent).toBe('Restricted (ws-b)');
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe(
      'A (ws-a)',
    );
    expect(createEmpty).not.toHaveBeenCalled();
  });

  // 【補足】最初の作成が明確に拒否された（400 invalid_cwd）場合、回復記録を保存したままにせず削除し、
  // 編集 UI を戻してエラーを表示することを検証。
  it('restores editing after the first create is definitively rejected', async () => {
    createEmpty.mockRejectedValue(
      new JavaManagedAgentHttpError(400, 'invalid_cwd', 'invalid directory'),
    );
    await render();
    await click('Create session');
    expect(
      sessionStorage.getItem(
        `qwen-managed-workspace-create:${provider.storageKey}`,
      ),
    ).toBeNull();
    expect(container.querySelector('#managed-workspace-cwd')).not.toBeNull();
    expect(container.textContent).toContain('invalid directory');
  });

  // 【補足】作成で返ったセッション ID を回復記録に保持し、読み戻し結果が不正（workspace 欠落・別セッション ID・
  // 別 Workspace）な間は作成完了にせず読み戻しの再試行を続け、正しい結果が得られたときだけ完了とすることを検証。
  // 作成要求自体は 1 回だけ。
  it('keeps the returned Session ID when binding read-back is invalid', async () => {
    createEmpty.mockResolvedValue({ sessionId: 'session-a' });
    getSession
      .mockResolvedValueOnce({ sessionId: 'session-a' })
      .mockResolvedValueOnce({
        sessionId: 'other-session',
        workspace: { workspaceId: 'ws-a', cwdRelative: 'docs' },
      })
      .mockResolvedValueOnce({
        sessionId: 'session-a',
        workspace: { workspaceId: 'wrong-workspace', cwdRelative: 'docs' },
      })
      .mockResolvedValueOnce({
        sessionId: 'session-a',
        workspace: { workspaceId: 'ws-a', cwdRelative: 'docs' },
      });
    await render();
    await click('Create session');
    expect(container.textContent).toContain('Session session-a was created');
    expect(
      sessionStorage.getItem(
        'qwen-managed-workspace-create:host:scope-a:agent-a:workspace-v1',
      ),
    ).toContain('"sessionId":"session-a"');
    await click('Retry reading session');
    expect(onCreated).not.toHaveBeenCalled();
    await click('Retry reading session');
    expect(onCreated).not.toHaveBeenCalled();
    await click('Retry reading session');
    expect(createEmpty).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith('session-a', 'ws-a');
  });

  // 【補足】作成中に identity スコープ（storageKey：ホスト・スコープ・Agent の組）が変わった後で古い作成応答が届いても、
  // 別ユーザー・別スコープのセッションとして扱わず無視することを検証（スコープ間の情報漏れ防止）。
  it('ignores an old create response after the identity scope changes', async () => {
    let resolveCreate!: (value: { sessionId: string }) => void;
    createEmpty.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    await render();
    await click('Create session');
    await act(async () => root.unmount());
    root = createRoot(container);
    provider = { ...provider, storageKey: 'host:scope-b:agent-b:workspace-v1' };
    await render();
    await act(async () => {
      resolveCreate({ sessionId: 'old-session' });
      await flush();
    });
    expect(onCreated).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('old-session');
    expect(createEmpty).toHaveBeenCalledTimes(1);
  });

  // 【補足】サーバーが Workspace 紐付け機能に未対応（supported: false）なら作成ボタンを無効にすることを検証。
  it('keeps creation disabled when the service omits binding capability', async () => {
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace],
      supported: false,
    });
    await render();
    const create = [...container.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('Create session'),
    );
    expect(create?.disabled).toBe(true);
    expect(createEmpty).not.toHaveBeenCalled();
  });

  // 【補足】紐付け機能が未対応の間は、保存済みの保留要求があっても再試行ボタンを無効にして再送しないことを検証。
  it('does not resend a pending create while binding capability is absent', async () => {
    sessionStorage.setItem(
      'qwen-managed-workspace-create:host:scope-a:agent-a:workspace-v1',
      JSON.stringify({
        agentId: 'agent-a',
        workspaceId: 'ws-a',
        cwdRelative: '.',
        input: [],
        clientId: 'client-a',
        idempotencyKey: 'key-a',
      }),
    );
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      data: [workspace],
      supported: false,
    });
    await render();
    const retry = [...container.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('Retry the same request'),
    );
    expect(retry?.disabled).toBe(true);
    expect(createEmpty).not.toHaveBeenCalled();
  });

  // 【補足】回復記録を sessionStorage に保存できなければ空作成要求も送らない（応答喪失時に回復できなくなるため）ことを検証。
  it('does not send a create request when its recovery record cannot be saved', async () => {
    const storage = vi
      .spyOn(Object.getPrototypeOf(sessionStorage) as Storage, 'setItem')
      .mockImplementation(() => {
        throw new Error('storage disabled');
      });
    try {
      await render();
      await click('Create session');
      expect(createEmpty).not.toHaveBeenCalled();
      expect(container.textContent).toContain('session storage is unavailable');
    } finally {
      storage.mockRestore();
    }
  });

  // 【補足】保持していた選択（以前の既定 ws-b）が、リフレッシュ後にセッション作成権限を失っていたら、
  // 新しい既定 Workspace（ws-a）へ切り替えて作成することを検証。
  it('falls back to the new explicit default when a retained choice loses create access', async () => {
    const previous = { ...workspace, workspaceId: 'ws-b' };
    vi.mocked(provider.workspaceBinding!.list)
      .mockResolvedValueOnce({
        data: [previous, workspace],
        defaultWorkspace: previous,
        supported: true,
      })
      .mockResolvedValueOnce({
        data: [previous, workspace],
        defaultWorkspace: workspace,
        supported: true,
      });
    vi.mocked(provider.workspaceBinding!.get).mockResolvedValue({
      ...previous,
      canCreateSession: false,
    });
    createEmpty.mockResolvedValue({ sessionId: 'session-a' });
    getSession.mockResolvedValue({
      sessionId: 'session-a',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    await render();
    await click('Refresh');
    await click('Create session');
    expect(createEmpty.mock.calls[0][0].workspaceId).toBe('ws-a');
  });

  // 【補足】保持していた選択の再確認（get）が一時的に失敗した場合は、推測で作成せずエラーを表示して作成ボタンを無効にすることを検証。
  it('disables creation when a retained choice cannot be rechecked', async () => {
    const previous = { ...workspace, workspaceId: 'ws-b' };
    vi.mocked(provider.workspaceBinding!.list)
      .mockResolvedValueOnce({
        data: [previous],
        defaultWorkspace: previous,
        supported: true,
      })
      .mockResolvedValueOnce({
        data: [workspace],
        supported: true,
      });
    vi.mocked(provider.workspaceBinding!.get).mockRejectedValue(
      new Error('temporary failure'),
    );
    await render();
    await click('Refresh');
    expect(container.textContent).toContain('temporary failure');
    const create = [...container.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('Create session'),
    );
    expect(create?.disabled).toBe(true);
    expect(createEmpty).not.toHaveBeenCalled();
  });
});
