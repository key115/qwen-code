// @vitest-environment jsdom

import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { act, Profiler, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { EnvironmentPanel } from './EnvironmentPanel';
import type { SourcesState } from './SourcesSection';
import type {
  SessionDurableScheduledTask,
  SessionScheduledTask,
} from '../../hooks/useSessionScheduledTasks';

// 【補足】このファイルの役割: EnvironmentPanel.tsx（セッション画面の「環境」パネル）の表示と操作を
// 検証する。パネルは App.tsx から描画される表示専用コンポーネントで、次のセクションを持つ:
// Environment（Git の変更状況・ワークスペース・ブランチ）/ Sources・Attachments（参照ソースと添付）/
// Subagents（サブエージェント）/ Background tasks（シェル・モニター等）/ Scheduled tasks（定期実行タスク）/
// Artifacts（成果物）。実処理（Git 操作・タスクを開く・削除など）はすべて props のコールバックなので、
// テストでは vi.fn() を渡し「正しい引数で呼ばれたか」「フォーカスやスクロールが正しいか」を検証する。

// 【補足】ブランチピッカー（BranchPickerPopover）を、受け取った props を data-* 属性として
// 書き出すだけの div に差し替える。本物はポップオーバー描画や Git 通信を伴うため、ここでは
// 「パネルがどんな props（開閉状態・表示側・Git 状態）を渡したか」だけを DOM から確認できるようにする。
// クリックで onOpenChange(true) を呼び、子要素（ブランチ名のボタン）をそのまま描画する。
vi.mock('../BranchPickerPopover', async () => {
  const { createElement } = await import('react');
  return {
    BranchPickerPopover: ({
      children,
      open,
      onOpenChange,
      side,
      status,
    }: {
      children: ReactNode;
      open: boolean;
      onOpenChange: (open: boolean) => void;
      side?: string;
      status?: { branch: string | null; operation?: string };
    }) =>
      createElement(
        'div',
        {
          'data-testid': 'branch-picker',
          'data-open': open,
          'data-side': side,
          'data-status-branch': status?.branch ?? undefined,
          'data-status-operation': status?.operation ?? undefined,
          onClick: () => onOpenChange(true),
        },
        children,
      ),
  };
});

// 【補足】React に「act() を使うテスト環境」であることを伝えるフラグ（未設定だと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  // The add-source button is hidden by default; enable it for these tests.
  // ソース追加ボタンは既定で非表示なので、このファイルのテストでは有効にする。
  // 【補足】SourcesSection.tsx の isAddSourceEnabled() が URL の ?addSource=1 を見て表示を決める。
  window.history.replaceState({}, '', '/?addSource=1');
});

// 【補足】各テスト後に描画を片付け、URL を '/' に戻す（次のテストに URL パラメータを残さない）。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  window.history.replaceState({}, '', '/');
});

// 【補足】英語 UI で EnvironmentPanel を描画するヘルパー。既定ではワークスペース /work/qwen-code、
// ブランチ feat/context-panels、Git 状態（ステージ済み 1・未ステージ 2・リモートより 1 コミット先行）、
// タスク 0 件を渡し、props で一部を上書きする。
// Parameters<typeof EnvironmentPanel>[0] は「EnvironmentPanel 関数の第 1 引数の型」＝ props の型を
// 取り出すユーティリティ型の書き方（props 型が export されていなくても参照できる）。
function mount(
  props: Partial<Parameters<typeof EnvironmentPanel>[0]> = {},
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <EnvironmentPanel
          workspaceCwd="/work/qwen-code"
          branch="feat/context-panels"
          gitStatus={{
            v: 2,
            workspaceCwd: '/work/qwen-code',
            branch: 'feat/context-panels',
            staged: 1,
            unstaged: 2,
            ahead: 1,
          }}
          tasks={[]}
          onOpenGitDiff={vi.fn()}
          onOpenAgent={vi.fn()}
          onOpenTask={vi.fn()}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return container;
}

// 【補足】見出しテキストに label を含むセクションの開閉ボタン（aria-expanded を持つ button）をクリックする。
function toggleSection(view: HTMLElement, label: string): void {
  const button = Array.from(
    view.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
  ).find((candidate) => candidate.textContent?.includes(label));
  act(() => button?.click());
}

// 【補足】アップロード済みファイル（添付）のテストデータ。`as const` で type を文字列リテラル型
// 'resource' に固定し、添付の型（type が 'image' | 'resource' のユニオン）に代入できるようにしている。
const uploadedFiles = [
  {
    type: 'resource' as const,
    attachmentId: 'notes.txt',
    mimeType: 'text/plain',
    size: 5,
  },
  {
    type: 'resource' as const,
    attachmentId: 'historical.html',
    mimeType: 'text/html',
    size: 12,
  },
];

// 【補足】ソース機能が使える状態（SourcesState）のスタブ。添付ファイル notes.txt を指す登録済み
// ソースと、URL のリンクソースの 2 件を持つ。操作関数は何もしない vi.fn()。
function sourceState(): SourcesState {
  return {
    supported: true,
    sources: [
      {
        id: 'registered',
        title: 'Reference notes',
        kind: 'file',
        locator: { type: 'attachment', attachmentId: 'notes.txt' },
        createdAt: '2026-09-07T00:00:00Z',
        updatedAt: '2026-09-07T00:00:00Z',
      },
      {
        id: 'link',
        title: 'Website',
        kind: 'link',
        locator: { type: 'url', url: 'https://example.com' },
        createdAt: '2026-09-07T00:00:00Z',
        updatedAt: '2026-09-07T00:00:00Z',
      },
    ],
    owner: { isCurrent: () => true },
    revision: 2,
    hydrated: true,
    loading: false,
    error: null,
    refresh: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
  };
}

// 【補足】EnvironmentPanel 全体のテスト群。
describe('EnvironmentPanel', () => {
  // 【補足】ワークスペース名・ブランチ名・Git の変更数（staged / modified / ahead）が表示され、
  // Environment セクションを閉じるとそれらが消えることを確認する。
  it('shows supported workspace and Git context', () => {
    const view = mount();

    expect(view.textContent).toContain('qwen-code');
    expect(view.textContent).toContain('feat/context-panels');
    expect(view.textContent).toContain('1 staged');
    expect(view.textContent).toContain('2 modified');
    expect(view.textContent).toContain('1 ahead');

    toggleSection(view, 'Environment');
    expect(view.textContent).not.toContain('qwen-code');
  });

  // 【補足】変更が 1 つも無い（クリーンな）作業ツリーでも Environment セクションは消さず、
  // 「Clean」とワークスペース・ブランチを表示する。
  it('keeps environment context visible when the working tree has no changes', () => {
    const view = mount({
      gitStatus: {
        v: 2,
        workspaceCwd: '/work/qwen-code',
        branch: 'feat/context-panels',
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      },
    });

    expect(view.textContent).toContain('Environment');
    expect(view.textContent).toContain('Clean');
    expect(view.textContent).toContain('qwen-code');
    expect(view.textContent).toContain('feat/context-panels');
  });

  // 【補足】Git 状態がまだ取得できていない（undefined）場合は「Clean」と誤表示せず「Unavailable」と出す。
  it('reports unavailable rather than clean when no Git snapshot exists', () => {
    const view = mount({ gitStatus: undefined });

    expect(view.textContent).toContain('Environment');
    expect(view.textContent).toContain('Unavailable');
    expect(view.textContent).not.toContain('Clean');
  });

  // 【補足】ブランチピッカーへ Git 状態（ブランチ名・進行中の操作 rebase など）を渡すことを、
  // モックが書き出した data-status-* 属性で確認する。ピッカーはこれを操作のヒント表示に使う。
  it('hands its git status to the branch picker for the action hints', () => {
    const view = mount({
      gitWorkspaceCwd: '/work/qwen-code',
      gitCwd: '/work/qwen-code',
      gitStatus: {
        v: 2,
        workspaceCwd: '/work/qwen-code',
        branch: 'feat/context-panels',
        operation: 'rebase',
        computedAt: 1,
      },
    });

    const picker = view.querySelector('[data-testid="branch-picker"]');
    expect(picker?.getAttribute('data-status-branch')).toBe(
      'feat/context-panels',
    );
    expect(picker?.getAttribute('data-status-operation')).toBe('rebase');
  });

  // 【補足】フローティング表示のパネルで:
  // 1. ブランチ名ボタンのクリックでピッカーが開く（表示側は左 data-side="left"）
  // 2. ピッカーが開いている間の外側クリック（pointerdown）ではパネルを閉じない（onDismiss を呼ばない）。
  //    ピッカーのポップオーバーはパネル外に描画されるため、その操作で閉じてしまわないようにする
  // 3. Environment セクションを閉じて開き直すと、ピッカーは閉じた状態に戻る
  it('opens the branch actions without dismissing a floating panel', () => {
    const onDismiss = vi.fn();
    const view = mount({
      floating: true,
      gitWorkspaceCwd: '/work/qwen-code',
      gitCwd: '/work/qwen-code',
      onOpenGitCommit: vi.fn(),
      onDismiss,
    });
    const picker = view.querySelector('[data-testid="branch-picker"]');
    const branchButton = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('feat/context-panels'),
    );

    expect(picker?.getAttribute('data-open')).toBe('false');
    expect(picker?.getAttribute('data-side')).toBe('left');
    act(() => branchButton?.click());
    expect(picker?.getAttribute('data-open')).toBe('true');

    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).not.toHaveBeenCalled();

    toggleSection(view, 'Environment');
    toggleSection(view, 'Environment');
    expect(
      view
        .querySelector('[data-testid="branch-picker"]')
        ?.getAttribute('data-open'),
    ).toBe('false');
  });

  // 【補足】items（ホスト側のカスタマイズで指定する表示セクションの一覧）に 'subagents' だけを
  // 指定すると、Subagents セクションだけが表示され、Environment と Background tasks は出ない。
  it('filters sections through environment-panel items', () => {
    const view = mount({
      items: ['subagents'],
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Explore code',
          description: 'Inspect the repository',
          status: 'running',
          startTime: 1,
          runtimeMs: 10,
          isBackgrounded: true,
        },
        {
          kind: 'shell',
          id: 'shell-1',
          label: 'Build',
          description: 'Run build',
          status: 'running',
          startTime: 1,
          runtimeMs: 10,
          command: 'npm run build',
          cwd: '/work/qwen-code',
        },
      ],
    });

    expect(view.textContent).toContain('Subagents');
    expect(view.textContent).not.toContain('Environment');
    expect(view.textContent).not.toContain('Background tasks');
  });

  // 【補足】フローティング表示では、パネル外の pointerdown で onDismiss を 1 回呼び、
  // パネル内（セクションの開閉ボタン）の pointerdown では呼ばない。
  it('dismisses a floating panel when clicking outside', () => {
    const onDismiss = vi.fn();
    const view = mount({ floating: true, onDismiss });

    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).toHaveBeenCalledOnce();

    act(() => {
      view
        .querySelector<HTMLButtonElement>('button[aria-expanded]')
        ?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  // 【補足】ヘッダーにある環境パネルの開閉ボタン（data-web-shell-environment-toggle 属性付き）の
  // pointerdown では onDismiss を呼ばない。呼んでしまうと「外側クリックで閉じる → 直後のクリックで
  // ボタンが再び開く」となり、ボタンでパネルを閉じられなくなるため。
  it('lets the header toggle close a floating panel without dismissing first', () => {
    const onDismiss = vi.fn();
    mount({ floating: true, onDismiss });
    const toggle = document.createElement('button');
    toggle.dataset.webShellEnvironmentToggle = '';
    document.body.appendChild(toggle);

    act(() => {
      toggle.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });

    expect(onDismiss).not.toHaveBeenCalled();
    toggle.remove();
  });

  // 【補足】エージェント・シェル・モニターの各タスクが一覧に表示され、それぞれ種類アイコン
  // （シェル: square-terminal、モニター: square-activity）と状態アイコン（完了: circle-check、
  // 失敗: circle-x、実行中: loader-circle、キャンセル: circle-stop）が data-status 付きで付くこと、
  // シェルはコマンドを title に持つこと、エージェント行の先頭には種類アイコンが無いことを確認する。
  it('shows agent, shell, and monitor task activity', () => {
    const tasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-1',
        label: 'Explore code',
        description: 'Inspect the repository',
        status: 'completed',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-1',
      },
      {
        kind: 'shell',
        id: 'shell-1',
        label: 'Build',
        description: 'Run build',
        status: 'failed',
        startTime: 1,
        runtimeMs: 10,
        command: 'npm run build',
        cwd: '/work/qwen-code',
      },
      {
        kind: 'monitor',
        id: 'monitor-1',
        label: 'Watch server',
        description: 'Development server',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        command: 'npm run dev',
        eventCount: 0,
        lastEventTime: 1,
        droppedLines: 0,
      },
      {
        kind: 'shell',
        id: 'shell-2',
        label: 'Sleep',
        description: 'Wait',
        status: 'cancelled',
        startTime: 1,
        runtimeMs: 10,
        command: 'sleep 300',
        cwd: '/work/qwen-code',
      },
    ];
    const view = mount({ tasks });

    expect(
      view.querySelectorAll('button[aria-expanded="true"] svg'),
    ).toHaveLength(0);
    expect(view.textContent).toContain('Explore code');
    expect(view.textContent).toContain('npm run build');
    expect(view.textContent).toContain('Development server');
    const agentItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('Explore code'),
    );
    expect(agentItem?.firstElementChild?.querySelector('svg')).toBeNull();
    expect(
      agentItem?.querySelector(
        '[data-status="completed"] svg.lucide-circle-check',
      ),
    ).not.toBeNull();
    const completedItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('npm run build'),
    );
    expect(
      completedItem?.querySelector('svg.lucide-square-terminal'),
    ).not.toBeNull();
    expect(
      completedItem?.querySelector('[title="npm run build"]'),
    ).not.toBeNull();
    expect(
      completedItem?.querySelector(
        '[data-status="failed"] svg.lucide-circle-x',
      ),
    ).not.toBeNull();
    const monitorItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('Development server'),
    );
    expect(
      monitorItem?.querySelector('svg.lucide-square-activity'),
    ).not.toBeNull();
    expect(
      monitorItem?.querySelector(
        '[data-status="running"] svg.lucide-loader-circle',
      ),
    ).not.toBeNull();
    const cancelledItem = Array.from(view.querySelectorAll('ul button')).find(
      (button) => button.textContent?.includes('sleep 300'),
    );
    expect(
      cancelledItem?.querySelector(
        '[data-status="cancelled"] svg.lucide-circle-stop',
      ),
    ).not.toBeNull();
  });

  // 【補足】ツール呼び出しを経ずに作られた fork エージェント（toolUseId なし）も、行が有効で
  // クリックで onOpenAgent にタスクを渡す。ラベルの "fork:" 接頭辞は本文から除き、代わりに
  // 「fork」タグ（span）で示す。fork には色ドット（data-agent-color）を付けない。
  it('opens an out-of-band fork without a tool call id', () => {
    const onOpenAgent = vi.fn();
    const task = {
      kind: 'agent' as const,
      id: 'fork-agent-1',
      label: 'fork: Review current changes',
      description: 'Review current changes',
      subagentType: 'fork',
      color: 'purple',
      status: 'running' as const,
      startTime: 1,
      runtimeMs: 10,
      isBackgrounded: true,
    };
    const view = mount({ tasks: [task], onOpenAgent });

    const item = Array.from(
      view.querySelectorAll<HTMLButtonElement>('ul button'),
    ).find((button) => button.textContent?.includes('Review current changes'));

    expect(item?.disabled).toBe(false);
    expect(item?.textContent).not.toContain('fork:');
    expect(item?.querySelector('span')?.textContent).toContain('fork');
    expect(item?.querySelector('[data-agent-color]')).toBeNull();
    act(() => item?.click());
    expect(onOpenAgent).toHaveBeenCalledWith(task);
  });

  // 【補足】Subagents セクションの「Open agent workflow」ボタンで onOpenAgentWorkflow が呼ばれる。
  it('opens the agent workflow from the subagent section', () => {
    const onOpenAgentWorkflow = vi.fn();
    const view = mount({
      tasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Reviewer',
          description: 'Review code',
          status: 'completed',
          startTime: 1,
          runtimeMs: 1,
          isBackgrounded: true,
        },
      ],
      onOpenAgentWorkflow,
    });

    const button = view.querySelector<HTMLButtonElement>(
      'button[aria-label="Open agent workflow"]',
    );
    act(() => button?.click());
    expect(onOpenAgentWorkflow).toHaveBeenCalledOnce();
  });

  // 【補足】サブエージェントに設定された色（purple）が、行頭の色ドットの背景色として付く。
  it('shows the configured subagent color as a leading dot', () => {
    const view = mount({
      agentTasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Review code',
          description: 'Review code',
          color: 'purple',
          status: 'completed',
          startTime: 1,
          runtimeMs: 10,
          isBackgrounded: false,
        },
      ],
    });

    const color = view.querySelector<HTMLElement>(
      '[data-agent-color="purple"]',
    );
    expect(color).not.toBeNull();
    expect(color?.style.backgroundColor).not.toBe('');
    expect(view.textContent).toContain('Review code');
  });

  // 【補足】色が未設定のサブエージェントは、灰色（テーマ変数 --muted-foreground）のドットを付ける。
  it('shows a gray dot when the subagent has no configured color', () => {
    const view = mount({
      agentTasks: [
        {
          kind: 'agent',
          id: 'agent-1',
          label: 'Review code',
          description: 'Review code',
          status: 'completed',
          startTime: 1,
          runtimeMs: 10,
          isBackgrounded: false,
        },
      ],
    });

    const color = view.querySelector<HTMLElement>(
      '[data-agent-color="default"]',
    );
    expect(color).not.toBeNull();
    expect(color?.style.backgroundColor).toBe('var(--muted-foreground)');
  });

  // 【補足】デーモンのライブのタスク一覧（tasks）が空でも、トランスクリプトから組み立てた
  // エージェント一覧（agentTasks）があればそれを表示する（例: 完了済みでライブ一覧から消えた場合）。
  it('shows transcript agents when the live tasks snapshot is empty', () => {
    const agentTasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'tool-agent-1',
        label: 'Explore code',
        description: 'Inspect the repository',
        status: 'completed',
        startTime: 1,
        endTime: 2,
        runtimeMs: 1,
        isBackgrounded: false,
        toolUseId: 'tool-agent-1',
      },
    ];
    const view = mount({
      tasks: [],
      agentTasks: agentTasks.filter((task) => task.kind === 'agent'),
    });

    expect(view.textContent).toContain('Explore code');
    expect(view.textContent).toContain('Completed');
  });

  // 【補足】ラベルが既定値の 'Agent' や空文字列で区別できないエージェントには、
  // 「Agent (1)」「Agent (2)」と連番を付けて表示する。
  it('numbers agents that have no usable name', () => {
    const agentTasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-1',
        label: 'Agent',
        description: '',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-1',
      },
      {
        kind: 'agent',
        id: 'agent-2',
        label: '',
        description: '',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-2',
      },
    ];
    const view = mount({
      tasks: [],
      agentTasks: agentTasks.filter((task) => task.kind === 'agent'),
    });

    expect(view.textContent).toContain('Agent (1)');
    expect(view.textContent).toContain('Agent (2)');
  });

  // 【補足】閉じているセクションをすべて開いてから一覧の全ボタンをクリックし、エージェント行は
  // onOpenAgent、シェルのタスク行は onOpenTask をそれぞれ 1 回だけ呼ぶ（振り分けが正しい）ことを確認する。
  it('opens the existing environment actions', () => {
    const onOpenGitDiff = vi.fn();
    const onOpenAgent = vi.fn();
    const onOpenTask = vi.fn();
    const tasks: DaemonSessionTaskStatus[] = [
      {
        kind: 'agent',
        id: 'agent-1',
        label: 'Explore code',
        description: 'Inspect the repository',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        isBackgrounded: true,
        toolUseId: 'tool-agent-1',
      },
      {
        kind: 'shell',
        id: 'shell-1',
        label: 'Build',
        description: 'Run build',
        status: 'running',
        startTime: 1,
        runtimeMs: 10,
        command: 'npm run build',
        cwd: '/work/qwen-code',
      },
    ];
    const view = mount({
      tasks,
      onOpenGitDiff,
      onOpenAgent,
      onOpenTask,
    });

    act(() => {
      for (const button of view.querySelectorAll<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      )) {
        button.click();
      }
    });
    act(() => {
      for (const button of view.querySelectorAll<HTMLButtonElement>(
        'ul button',
      )) {
        button.click();
      }
    });

    expect(onOpenAgent).toHaveBeenCalledOnce();
    expect(onOpenTask).toHaveBeenCalledOnce();
  });

  // 【補足】ソース機能が無い（sources を渡さない）場合でも、アップロード済みの画像・ファイルを
  // 「Sources」見出しの下に一覧表示する（ソース追加ボタンは出さない）。
  // - 画像は一覧表示の時点では読み込まない（img 要素なし・onReadImage 未呼び出し）
  // - 画像名をクリックすると onReadImage で data: URL を取得し、onImagePreview で画像タブに表示する
  // - ファイル名をクリックすると onAttachmentPreview に名前・MIME タイプ・ID を渡す
  it('lists uploaded images and files under Sources without source support', async () => {
    const onImagePreview = vi.fn();
    const onAttachmentPreview = vi.fn();
    const onReadImage = vi.fn(async () => 'data:image/png;base64,AQID');
    const view = mount({
      attachments: [
        {
          type: 'image',
          attachmentId: 'photo.png',
          mimeType: 'image/png',
          size: 3,
        },
        {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      ],
      onReadImage,
      onImagePreview,
      onAttachmentPreview,
    });

    const section = view.querySelector('[data-testid="sources-section"]');
    expect(section?.textContent).toContain('Sources');
    expect(section?.textContent).not.toContain('Attachments');
    expect(section?.querySelector('[aria-label="Add source"]')).toBeNull();
    expect(view.textContent).toContain('notes.txt');
    expect(view.querySelector('img')).toBeNull();
    expect(onReadImage).not.toHaveBeenCalled();

    const imageRow = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('photo.png'),
    );
    await act(async () => imageRow?.click());
    expect(onReadImage).toHaveBeenCalledWith('photo.png');
    expect(onImagePreview).toHaveBeenCalledWith(
      'data:image/png;base64,AQID',
      'photo.png',
      { kind: 'attachment', attachmentId: 'photo.png' },
    );

    const fileRow = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('notes.txt'),
    );
    act(() => fileRow?.click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      mimeType: 'text/plain',
      attachmentId: 'notes.txt',
    });
  });

  // 【補足】添付が 0 件なら Attachments セクションを出さない（Artifacts セクションは出す）。
  it('hides the attachments section when the session has none', () => {
    const view = mount();

    expect(view.textContent).not.toContain('Attachments');
    expect(view.textContent).toContain('Artifacts');
  });

  // 【補足】画像は名前をクリックするまで読み込まず、クリック時の読み込みが失敗したら
  // （添付が既に削除されている等）、その例外を onAttachmentPreviewError に渡して親にエラー表示を任せる。
  it('does not read an image until its name is clicked', async () => {
    const error = new Error('attachment gone');
    const onReadImage = vi.fn(async () => {
      throw error;
    });
    const onAttachmentPreviewError = vi.fn();
    const view = mount({
      attachments: [
        {
          type: 'image',
          attachmentId: 'photo.png',
          mimeType: 'image/png',
          size: 3,
        },
      ],
      onReadImage,
      onAttachmentPreviewError,
    });

    expect(onReadImage).not.toHaveBeenCalled();
    expect(view.querySelector('img')).toBeNull();

    const imageRow = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('photo.png'),
    );
    await act(async () => imageRow?.click());
    expect(onAttachmentPreviewError).toHaveBeenCalledWith(error);
  });

  // 【補足】登録済みソース（Reference notes → 添付 notes.txt を指す、Website）とアップロード済みの
  // 添付（notes.txt、historical.html）を 1 つの Sources セクションにまとめ、同じファイル（notes.txt）は
  // 1 回だけ表示する（計 3 件）。items に 'attachments' が加わってもセクションは 1 つのまま。
  // 登録済みソースのクリックでは onOpenSource を呼び、再登録（upsert）はしない。削除ボタンも出さない。
  it.each([
    { items: ['sources'] as const },
    { items: ['sources', 'attachments'] as const },
  ])('merges registered and historical files once with $items', ({ items }) => {
    const sources = sourceState();
    const onOpenSource = vi.fn();
    const view = mount({
      sources,
      items,
      attachments: uploadedFiles,
      onOpenSource,
    });
    const section = view.querySelector('[data-testid="sources-section"]');
    expect(
      view.querySelectorAll('[data-testid="sources-section"]'),
    ).toHaveLength(1);
    expect(section?.querySelector('h3')?.textContent).toBe('Sources 3');
    expect(section?.querySelectorAll('li')).toHaveLength(3);
    expect(section?.textContent).toContain('Reference notes');
    expect(section?.textContent).toContain('historical.html');
    const row = section?.querySelector<HTMLButtonElement>(
      '[aria-label="Open source Reference notes"]',
    );
    act(() => row?.click());
    expect(onOpenSource).toHaveBeenCalledWith(sources.sources[0]);
    expect(sources.upsert).not.toHaveBeenCalled();
    expect(section?.querySelector('[aria-label^="Remove"]')).toBeNull();
  });

  // 【補足】登録済みソースのタイトルが指し示すファイル名と同じ（notes.txt）なら、ファイル名を二重に表示しない。
  it('does not repeat the filename when the registered title matches its location', () => {
    const state = sourceState();
    const view = mount({
      sources: {
        ...state,
        sources: [{ ...state.sources[0]!, title: 'notes.txt' }],
      },
      attachments: uploadedFiles,
    });
    expect(
      view.querySelector('[aria-label="Open source notes.txt"]')?.textContent,
    ).toBe('notes.txt');
  });

  // 【補足】重複を除いたソースが 3 件以下なら全件を表示し、「View all」「Collapse」ボタンは出さない。
  // count=3 のケースでは、添付に historical.html を重複させても 3 件と数えられることも確認している。
  it.each([1, 2, 3])(
    'shows all %i unique sources without an expand or collapse button',
    (count) => {
      const state = sourceState();
      const view = mount({
        sources: { ...state, sources: state.sources.slice(0, count) },
        attachments: count === 3 ? [...uploadedFiles, uploadedFiles[1]!] : [],
      });
      const section = view.querySelector('[data-testid="sources-section"]');

      expect(section?.querySelector('h3')?.textContent).toBe(
        `Sources ${count}`,
      );
      expect(section?.querySelectorAll('li')).toHaveLength(count);
      expect(section?.textContent).not.toContain('View all');
      expect(section?.textContent).not.toContain('Collapse');
    },
  );

  // 【補足】重複を除いて 4 件以上あると、最初は先頭 3 件だけを表示し「View all」ボタンを出す。
  // クリックで全 4 件を表示してボタンは「Collapse」に変わり、もう一度クリックすると先頭 3 件に戻る。
  it('expands four unique sources and collapses them back to the first three', () => {
    const view = mount({
      sources: sourceState(),
      attachments: [
        ...uploadedFiles,
        uploadedFiles[1]!,
        {
          type: 'resource',
          attachmentId: 'fourth.txt',
          mimeType: 'text/plain',
          size: 4,
        },
      ],
    });
    const section = view.querySelector('[data-testid="sources-section"]')!;
    const rows = () =>
      Array.from(section.querySelectorAll('li'), (row) => row.textContent);
    const toggle = Array.from(section.querySelectorAll('button')).find(
      (button) => button.textContent === 'View all',
    )!;

    expect(section.querySelector('h3')?.textContent).toBe('Sources 4');
    expect(rows()).toEqual(['Reference notes', 'Website', 'historical.html']);
    expect(toggle).toBeDefined();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    act(() => toggle.click());

    expect(rows()).toEqual([
      'Reference notes',
      'Website',
      'historical.html',
      'fourth.txt',
    ]);
    expect(toggle.textContent).toBe('Collapse');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    act(() => toggle.click());

    expect(rows()).toEqual(['Reference notes', 'Website', 'historical.html']);
    expect(toggle.textContent).toBe('View all');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】ソース追加ダイアログでタイトルを入力せずに 250 文字のパスを登録すると、既定のタイトルは
  // 200 文字に切り詰めるが、場所（workspacePath）は切り詰めずにそのまま upsert に渡すことを確認する。
  it('bounds the default source title without shortening its location', async () => {
    const state = sourceState();
    const view = mount({ sources: state });
    await act(async () =>
      view
        .querySelector<HTMLButtonElement>('[aria-label="Add source"]')
        ?.click(),
    );
    const location = document.querySelector<HTMLInputElement>(
      'input[placeholder="docs/requirements.md"]',
    )!;
    const path = 'a'.repeat(250);
    act(() => {
      // 【補足】React は input の value を内部で追跡しているため、`location.value = path` と直接
      // 代入すると変更を検知しない。HTMLInputElement のプロトタイプにある本来の value セッターを
      // 呼んでから input イベントを発火させることで、ユーザーの入力と同じように onChange を起こしている。
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(location, path);
      location.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(state.upsert).toHaveBeenCalledWith({
      title: 'a'.repeat(200),
      locator: { type: 'workspace_file', workspacePath: path },
    });
  });

  // 【補足】ソース追加ダイアログを開いている最中にソース機能が使えなくなった（supported: false）場合、
  // ダイアログを閉じ、フローティングパネルが「ダイアログ表示中」のまま固まらず、外側クリックで
  // 通常どおり onDismiss が呼ばれることを確認する。ダイアログの種類選択肢は workspace_file と url。
  it('releases a floating panel after source capability disappears while adding', async () => {
    const state = sourceState();
    const onDismiss = vi.fn();
    const view = mount({ sources: state, floating: true, onDismiss });
    await act(async () =>
      view
        .querySelector<HTMLButtonElement>('[aria-label="Add source"]')
        ?.click(),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      Array.from(document.querySelectorAll('option')).map(
        (option) => option.value,
      ),
    ).toEqual(['workspace_file', 'url']);
    act(() =>
      root?.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            onOpenTask={vi.fn()}
            sources={{ ...state, supported: false }}
            attachments={uploadedFiles}
            floating
            onDismiss={onDismiss}
          />
        </I18nProvider>,
      ),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() =>
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  // 【補足】パネルが hidden になったらソース追加ダイアログを閉じ、モーダルが body に付ける
  // pointer-events: none も残さない。再表示してもダイアログは閉じたまま。フローティング時だけ、
  // その後の外側クリックで onDismiss が呼ばれる（固定表示のパネルは外側クリックで閉じない）。
  it.each([false, true])(
    'closes the source dialog when hidden (floating=%s)',
    async (floating) => {
      const state = sourceState();
      const onDismiss = vi.fn();
      const view = mount({ sources: state, floating, onDismiss });
      await act(async () =>
        view
          .querySelector<HTMLButtonElement>('[aria-label="Add source"]')!
          .click(),
      );
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      const renderHidden = (hidden: boolean) =>
        act(() =>
          root!.render(
            <I18nProvider language="en">
              <EnvironmentPanel
                tasks={[]}
                onOpenTask={vi.fn()}
                sources={state}
                floating={floating}
                hidden={hidden}
                onDismiss={onDismiss}
              />
            </I18nProvider>,
          ),
        );
      renderHidden(true);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.body.style.pointerEvents).not.toBe('none');
      renderHidden(false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      act(() =>
        document.body.dispatchEvent(
          new Event('pointerdown', { bubbles: true }),
        ),
      );
      expect(onDismiss).toHaveBeenCalledTimes(floating ? 1 : 0);
    },
  );

  // 【補足】items が旧来の 'attachments' だけの場合は、アップロード済みファイル（2 件）だけを表示し、
  // 登録済みソース（Reference notes / Website）とソース追加ボタンは出さない（従来の表示との互換）。
  it('keeps the legacy attachments option limited to uploaded files', () => {
    const view = mount({
      sources: sourceState(),
      items: ['attachments'],
      attachments: uploadedFiles,
    });
    const section = view.querySelector('[data-testid="sources-section"]');
    expect(section?.querySelector('h3')?.textContent).toBe('Sources 2');
    expect(section?.textContent).toContain('notes.txt');
    expect(section?.textContent).not.toContain('Reference notes');
    expect(section?.textContent).not.toContain('Website');
    expect(section?.querySelector('[aria-label="Add source"]')).toBeNull();
  });

  // 【補足】ソースとしての登録が削除されても、アップロード済みファイル notes.txt は添付として残り、
  // クリックすると添付プレビュー（onAttachmentPreview）を開く。その際に勝手に再登録（upsert）しない。
  it('retains uploaded files after registration is removed without registering them again', () => {
    const sources = sourceState();
    const onAttachmentPreview = vi.fn();
    const view = mount({ sources, attachments: uploadedFiles });
    act(() =>
      root?.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            onOpenTask={vi.fn()}
            sources={{ ...sources, sources: [] }}
            attachments={uploadedFiles}
            onAttachmentPreview={onAttachmentPreview}
          />
        </I18nProvider>,
      ),
    );
    expect(view.textContent).not.toContain('Reference notes');
    expect(view.textContent).toContain('notes.txt');
    const row = view.querySelector<HTMLButtonElement>('[title="notes.txt"]');
    act(() => row?.click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'notes.txt',
      mimeType: 'text/plain',
      attachmentId: 'notes.txt',
    });
    expect(sources.upsert).not.toHaveBeenCalled();
  });

  // 【補足】ソース一覧と添付一覧の一方（または両方）が読み込み中・エラーでも、取得済みの項目は
  // 表示し続け、エラー文をそれぞれ role="alert" で出す（読み込み中の status 表示で隠さない）。
  // 2 つ目のアラート（添付側）の再試行ボタンで onRetryAttachments を呼ぶ。
  it('keeps either material list visible during partial loading and errors', () => {
    const sources = sourceState();
    const onRetryAttachments = vi.fn();
    const view = mount({
      sources: {
        ...sources,
        loading: true,
        error: 'Source listing unavailable',
      },
      attachments: uploadedFiles,
      attachmentsLoading: true,
      attachmentsError: 'Upload listing unavailable',
      onRetryAttachments,
    });
    expect(view.textContent).toContain('Reference notes');
    expect(view.textContent).toContain('historical.html');
    expect(view.textContent).toContain('Source listing unavailable');
    expect(view.textContent).toContain('Upload listing unavailable');
    expect(view.querySelector('[role="status"]')).toBeNull();
    const alerts = view.querySelectorAll('[role="alert"]');
    act(() => alerts[1]?.querySelector<HTMLButtonElement>('button')?.click());
    expect(onRetryAttachments).toHaveBeenCalledOnce();
  });

  // 【補足】成果物（artifacts）は独立した Artifacts セクションに展開状態で表示する。
  // ワークスペースのファイル成果物はタイトルではなくファイル名（report.md）を表示・title に設定し、
  // 外部 URL のリンク成果物はタイトルを表示する。クリックで onOpenArtifact に成果物 ID を渡す。
  it('lists artifacts in a separate expanded section', () => {
    const onOpenArtifact = vi.fn();
    const view = mount({
      artifacts: [
        {
          id: 'artifact-1',
          kind: 'document',
          storage: 'workspace',
          source: 'tool',
          status: 'available',
          title: 'Quarterly report',
          workspacePath: 'reports/report.md',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-08-26T00:00:00.000Z',
          updatedAt: '2026-08-26T00:00:00.000Z',
        },
        {
          id: 'artifact-2',
          kind: 'link',
          storage: 'external_url',
          source: 'tool',
          status: 'available',
          title: 'Table details',
          url: 'https://example.com/orders',
          retention: 'restorable',
          clientRetained: false,
          createdAt: '2026-08-26T00:00:00.000Z',
          updatedAt: '2026-08-26T00:00:00.000Z',
        },
      ],
      onOpenArtifact,
    });

    expect(view.textContent).toContain('Artifacts');
    expect(view.textContent).toContain('report.md');
    expect(view.textContent).not.toContain('Quarterly report');
    expect(view.textContent).toContain('Table details');
    const row = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('report.md'),
    );
    expect(row?.getAttribute('title')).toBe('report.md');
    const linkRow = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Table details'),
    );
    expect(linkRow?.getAttribute('title')).toBe('Table details');
    act(() => row?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('artifact-1');
  });

  // 【補足】成果物が 0 件なら、「このセッションで生成された成果物がここに表示される」旨の説明を出す。
  it('describes the empty artifacts section', () => {
    const view = mount({ artifacts: [] });

    expect(view.textContent).toContain(
      'Artifacts generated in this session will appear here.',
    );
  });

  // 【補足】添付と成果物の読み込み中は、それぞれのセクションにスケルトン（読み込み中の仮表示）を出す。
  it('shows placeholders while attachments and artifacts load', () => {
    const view = mount({
      attachmentsLoading: true,
      artifactsLoading: true,
    });

    expect(view.textContent).toContain('Sources');
    expect(view.textContent).toContain('Artifacts');
    expect(
      view.querySelectorAll('[data-testid="environment-file-list-skeleton"]'),
    ).toHaveLength(2);
  });

  // 【補足】定期実行タスクの表示と行内操作の検証。2 種類のタスクを渡す:
  // - durable（永続）: デーモンに保存される cron タスク。「Persistent」バッジ、無効化・今すぐ実行・削除ボタン
  // - session（セッション限定）の wakeup: エージェントが「後でもう一度確認する」ために予約した一回きりの
  //   起床。「Loop」バッジと停止ボタン
  // 各ボタンをクリックし、対応するコールバックにタスクの項目が渡ること、削除は window.confirm の
  // 確認（vi.spyOn でモックし常に OK）を 1 回挟むこと、「Manage all」で管理画面を開くことを確認する。
  it('renders session scheduled tasks with scope badges and inline controls', () => {
    const onOpenScheduledTask = vi.fn();
    const onToggleScheduledTask = vi.fn();
    const onRunScheduledTask = vi.fn();
    const onDeleteScheduledTask = vi.fn();
    const onCancelSessionScheduledTask = vi.fn();
    const onManageAllScheduledTasks = vi.fn();

    const durableEntry = {
      scope: 'durable' as const,
      id: 'd-1',
      title: 'Nightly report',
      prompt: 'Generate nightly summary',
      cronExpr: '0 9 * * *',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: Date.now() + 10 * 60_000,
      gate: null,
      task: {
        id: 'd-1',
        name: 'Nightly report',
        cron: '0 9 * * *',
        prompt: 'Generate nightly summary',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: Date.now() + 10 * 60_000,
        sessionId: 'session-1',
        sessionMode: 'persistent',
      },
    };
    const sessionEntry = {
      scope: 'session' as const,
      source: 'wakeup' as const,
      id: 'wk-1',
      title: 'Re-check CI run',
      prompt: 'Re-check CI run',
      cronExpr: '@wakeup',
      recurring: false,
      enabled: true as const,
      createdAt: 2_000,
      lastFiredAt: null,
      nextRunAt: Date.now() + 3 * 60_000,
      expiresAt: null,
      task: {
        id: 'wk-1',
        source: 'wakeup' as const,
        cronExpr: '@wakeup',
        prompt: 'Re-check CI run',
        recurring: false,
        createdAt: 2_000,
        expiresAt: null,
        lastFiredAt: null,
        nextRunAt: Date.now() + 3 * 60_000,
      },
    };

    const view = mount({
      scheduledTasks: [durableEntry, sessionEntry],
      onOpenScheduledTask,
      onToggleScheduledTask,
      onRunScheduledTask,
      onDeleteScheduledTask,
      onCancelSessionScheduledTask,
      onManageAllScheduledTasks,
    });

    const section = view.querySelector(
      '[data-testid="environment-scheduled-tasks-section"]',
    );
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('Nightly report');
    expect(section?.textContent).toContain('Persistent');
    expect(section?.textContent).toContain('Re-check CI run');
    expect(section?.textContent).toContain('Loop');

    const disableBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Disable"]',
    );
    const runBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Run now"]',
    );
    const deleteBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete"]',
    );
    const stopBtn = section?.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop"]',
    );
    const manageAllBtn = Array.from(
      section?.querySelectorAll('button') ?? [],
    ).find((btn) => btn.textContent === 'Manage all');
    const confirmDelete = vi.spyOn(window, 'confirm').mockReturnValue(true);

    act(() => {
      disableBtn?.click();
      runBtn?.click();
      deleteBtn?.click();
      stopBtn?.click();
      manageAllBtn?.click();
    });

    expect(onToggleScheduledTask).toHaveBeenCalledWith(durableEntry);
    expect(onRunScheduledTask).toHaveBeenCalledWith(durableEntry);
    expect(confirmDelete).toHaveBeenCalledOnce();
    expect(onDeleteScheduledTask).toHaveBeenCalledWith(durableEntry);
    expect(onCancelSessionScheduledTask).toHaveBeenCalledWith(sessionEntry);
    expect(onManageAllScheduledTasks).toHaveBeenCalledOnce();
  });

  // 【補足】cron と wakeup は別の仕組みなので、同じ id（shared-environment-task）を持つことがある。
  // その場合も 2 行が別々に描画され、各行の停止ボタンがそれぞれ自分の項目（source 違い）を
  // onCancelSessionScheduledTask に渡すことを確認する（id だけで識別すると取り違える）。
  // entries.entries() は [インデックス, 要素] の組を順に返すイテレーター。
  it('routes same-id cron and wakeup Stop buttons to their own source', async () => {
    const makeEntry = (source: 'cron' | 'wakeup') => {
      const title = source === 'cron' ? 'Cron row' : 'Wakeup row';
      const cronExpr = source === 'cron' ? '0 9 * * *' : '@wakeup';
      const recurring = source === 'cron';
      return {
        scope: 'session' as const,
        source,
        id: 'shared-environment-task',
        title,
        prompt: title,
        cronExpr,
        recurring,
        enabled: true as const,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        expiresAt: null,
        task: {
          id: 'shared-environment-task',
          source,
          cronExpr,
          prompt: title,
          recurring,
          createdAt: 1_000,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: null,
        },
      };
    };
    const entries = [makeEntry('cron'), makeEntry('wakeup')];
    const onCancelSessionScheduledTask = vi.fn();
    const view = mount({
      scheduledTasks: entries,
      scheduledTasksOwnerSessionId: 'session-1',
      onCancelSessionScheduledTask,
    });
    const rows = Array.from(
      view.querySelectorAll<HTMLElement>(
        '[data-testid="environment-scheduled-task"]',
      ),
    );
    expect(rows).toHaveLength(2);

    for (const [index, entry] of entries.entries()) {
      const row = rows.find((candidate) =>
        candidate.textContent?.includes(entry.title),
      );
      const stop = row?.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop"]',
      );
      expect(row).toBeDefined();
      expect(stop).not.toBeNull();
      await act(async () => {
        stop?.click();
        await Promise.resolve();
      });
      expect(onCancelSessionScheduledTask).toHaveBeenNthCalledWith(
        index + 1,
        entry,
      );
    }
  });

  // 【補足】停止の処理中に別セッション（session-b）へ切り替わった場合、旧セッションで予約した
  // 「削除後のフォーカス復元」を新セッションのパネルに持ち込まない。コールバック内でフォーカスを
  // 別のボタン（receiver）へ移して再描画し、フォーカスが receiver のまま奪われないことを確認する。
  it('does not restore focus into a replacement session', () => {
    const entry = {
      scope: 'session' as const,
      source: 'wakeup' as const,
      id: 'wakeup-old-owner',
      title: 'Old session wakeup',
      prompt: 'Old session wakeup',
      cronExpr: '@wakeup',
      recurring: false,
      enabled: true as const,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: 60_000,
      expiresAt: null,
      task: {
        id: 'wakeup-old-owner',
        source: 'wakeup' as const,
        cronExpr: '@wakeup',
        prompt: 'Old session wakeup',
        recurring: false,
        createdAt: 1_000,
        expiresAt: null,
        lastFiredAt: null,
        nextRunAt: 60_000,
      },
    };
    const receiver = document.createElement('button');
    receiver.textContent = 'New session';
    document.body.appendChild(receiver);
    const onCancelSessionScheduledTask = vi.fn(() => {
      receiver.focus();
      root!.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            scheduledTasks={[]}
            scheduledTasksOwnerSessionId="session-b"
            onOpenTask={vi.fn()}
            onCancelSessionScheduledTask={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const view = mount({
      scheduledTasks: [entry],
      scheduledTasksOwnerSessionId: 'session-a',
      onCancelSessionScheduledTask,
    });
    const stop = view.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop"]',
    );
    expect(stop).not.toBeNull();
    act(() => {
      stop!.focus();
      stop!.click();
    });
    expect(document.activeElement).toBe(receiver);
    receiver.remove();
  });

  // 【補足】削除（durable: reject で失敗）・停止（session: false を返して失敗）が失敗した場合は、
  // フォーカス復元の予約を破棄する。その後に別の理由で一覧から行が消えても、ユーザーが移した
  // フォーカス（receiver）を後から奪わないことを確認する。
  // Promise.resolve() を 2 回 await しているのは、then の連鎖（マイクロタスク）を確実に進めるため。
  it.each(['durable', 'session'] as const)(
    'does not restore focus later after a failed %s removal',
    async (scope) => {
      const entry: SessionScheduledTask =
        scope === 'durable'
          ? {
              scope,
              id: 'durable-failed-removal',
              title: 'Failed durable removal',
              prompt: 'Do not steal focus',
              cronExpr: '0 9 * * *',
              recurring: true,
              enabled: true,
              createdAt: 1_000,
              lastFiredAt: null,
              nextRunAt: null,
              gate: null,
              workspaceId: 'ws-1',
              task: {
                id: 'durable-failed-removal',
                name: 'Failed durable removal',
                cron: '0 9 * * *',
                prompt: 'Do not steal focus',
                recurring: true,
                enabled: true,
                createdAt: 1_000,
                lastFiredAt: null,
                nextRunAt: null,
                sessionId: 'session-1',
                sessionMode: 'persistent',
              },
            }
          : {
              scope,
              source: 'cron',
              id: 'session-failed-removal',
              title: 'Failed session stop',
              prompt: 'Do not steal focus',
              cronExpr: '0 9 * * *',
              recurring: true,
              enabled: true,
              createdAt: 1_000,
              lastFiredAt: null,
              nextRunAt: null,
              expiresAt: null,
              task: {
                id: 'session-failed-removal',
                source: 'cron',
                cronExpr: '0 9 * * *',
                prompt: 'Do not steal focus',
                recurring: true,
                enabled: true,
                createdAt: 1_000,
                lastFiredAt: null,
                nextRunAt: null,
                expiresAt: null,
              },
            };
      const onDeleteScheduledTask = vi
        .fn()
        .mockRejectedValue(new Error('delete failed'));
      const onCancelSessionScheduledTask = vi.fn().mockResolvedValue(false);
      const view = mount({
        workspaceCwd: '/work/qwen-code',
        scheduledTasks: [entry],
        scheduledTasksOwnerSessionId: 'session-1',
        onDeleteScheduledTask,
        onCancelSessionScheduledTask,
      });
      const receiver = document.createElement('button');
      receiver.textContent = 'External receiver';
      document.body.appendChild(receiver);
      if (scope === 'durable') {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
      }
      const label = scope === 'durable' ? 'Delete' : 'Stop';
      const action = view.querySelector<HTMLButtonElement>(
        `[data-testid="environment-scheduled-task"] button[aria-label="${label}"]`,
      );
      expect(action).not.toBeNull();
      await act(async () => {
        action!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      receiver.focus();
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <EnvironmentPanel
              tasks={[]}
              workspaceCwd="/work/qwen-code"
              scheduledTasks={[]}
              scheduledTasksOwnerSessionId="session-1"
              onOpenTask={vi.fn()}
              onDeleteScheduledTask={onDeleteScheduledTask}
              onCancelSessionScheduledTask={onCancelSessionScheduledTask}
            />
          </I18nProvider>,
        );
      });
      expect(document.activeElement).toBe(receiver);
      receiver.remove();
    },
  );

  // 【補足】停止の結果がまだ確定していない（pending の Promise）間に、別の理由で行が一覧から消えても
  // フォーカスを動かさない。その後に停止が失敗（false）と確定しても、やはりフォーカスは動かさない。
  // Promise.withResolvers() は Promise と、その resolve / reject 関数の組をまとめて作る ES2024 の API。
  it('waits for cancellation confirmation before restoring focus on natural removal', async () => {
    const entry: SessionScheduledTask = {
      scope: 'session',
      source: 'cron',
      id: 'pending-session-removal',
      title: 'Pending cancellation',
      prompt: 'Wait for confirmation',
      cronExpr: '0 9 * * *',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: null,
      expiresAt: null,
      task: {
        id: 'pending-session-removal',
        source: 'cron',
        cronExpr: '0 9 * * *',
        prompt: 'Wait for confirmation',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        expiresAt: null,
      },
    };
    const pending = Promise.withResolvers<boolean>();
    const onCancelSessionScheduledTask = vi.fn(() => pending.promise);
    const view = mount({
      workspaceCwd: '/work/qwen-code',
      scheduledTasks: [entry],
      scheduledTasksOwnerSessionId: 'session-1',
      onCancelSessionScheduledTask,
    });
    const receiver = document.createElement('button');
    receiver.textContent = 'External receiver';
    document.body.appendChild(receiver);
    const stop = view.querySelector<HTMLButtonElement>(
      '[data-testid="environment-scheduled-task"] button[aria-label="Stop"]',
    );
    expect(stop).not.toBeNull();
    act(() => stop!.click());
    receiver.focus();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <EnvironmentPanel
            tasks={[]}
            workspaceCwd="/work/qwen-code"
            scheduledTasks={[]}
            scheduledTasksOwnerSessionId="session-1"
            onOpenTask={vi.fn()}
            onCancelSessionScheduledTask={onCancelSessionScheduledTask}
          />
        </I18nProvider>,
      );
    });
    expect(document.activeElement).toBe(receiver);
    await act(async () => {
      pending.resolve(false);
      await pending.promise;
    });
    expect(document.activeElement).toBe(receiver);
    receiver.remove();
  });

  // 【補足】削除が成功（true、または何も返さない undefined も成功扱い）した場合のフォーカス移動先:
  // 1. 2 件中 1 件目を削除 → 残った次の行（Second report）の先頭ボタンへフォーカス
  // 2. 最後の 1 件を削除 → 定期タスクが 0 件になるとセクション自体が描画されなくなるため、
  //    パネル本体（data-testid="environment-panel"）へフォーカス
  // フォーカスが body に落ちると、キーボードやスクリーンリーダーの利用者が操作位置を見失うため。
  // onDeleteScheduledTask の中で一覧を減らして再描画し、親が削除を反映する流れを再現している。
  it.each([true, undefined])(
    'keeps a predictable focus target after deletion resolves with %s',
    async (succeeded) => {
      const firstTask: SessionDurableScheduledTask = {
        scope: 'durable',
        id: 'd-1',
        title: 'First report',
        prompt: 'Generate the first report',
        cronExpr: '0 9 * * *',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        gate: null,
        workspaceId: 'ws-1',
        task: {
          id: 'd-1',
          name: 'First report',
          cron: '0 9 * * *',
          prompt: 'Generate the first report',
          recurring: true,
          enabled: true,
          createdAt: 1_000,
          lastFiredAt: null,
          nextRunAt: null,
          sessionId: 'session-1',
          sessionMode: 'persistent',
        },
      };
      let scheduledTasks: SessionScheduledTask[] = [
        firstTask,
        { ...firstTask, id: 'd-2', title: 'Second report' },
      ];
      const onDeleteScheduledTask = vi.fn(
        (entry: SessionDurableScheduledTask) => {
          scheduledTasks = scheduledTasks.filter(
            (task) => task.id !== entry.id,
          );
          root!.render(
            <I18nProvider language="en">
              <EnvironmentPanel
                tasks={[]}
                workspaceCwd="/work/qwen-code"
                scheduledTasks={scheduledTasks}
                scheduledTasksOwnerSessionId="session-1"
                onOpenTask={vi.fn()}
                onDeleteScheduledTask={onDeleteScheduledTask}
                onOpenScheduledTask={vi.fn()}
              />
            </I18nProvider>,
          );
          return succeeded;
        },
      );
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      const view = mount({
        workspaceCwd: '/work/qwen-code',
        scheduledTasks,
        scheduledTasksOwnerSessionId: 'session-1',
        onDeleteScheduledTask,
        onOpenScheduledTask: vi.fn(),
      });
      const firstDelete = view.querySelector<HTMLButtonElement>(
        '[data-testid="environment-scheduled-task"] button[aria-label="Delete"]',
      );
      expect(firstDelete).not.toBeNull();
      act(() => firstDelete!.focus());
      expect(document.activeElement).toBe(firstDelete);
      await act(async () => firstDelete!.click());

      const remainingTask = view.querySelector(
        '[data-testid="environment-scheduled-task"]',
      );
      expect(remainingTask?.textContent).toContain('Second report');
      expect(document.activeElement).toBe(
        remainingTask?.querySelector('button'),
      );

      const lastDelete = remainingTask?.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete"]',
      );
      expect(lastDelete).not.toBeNull();
      await act(async () => lastDelete!.click());
      expect(
        view.querySelectorAll('[data-testid="environment-scheduled-task"]'),
      ).toHaveLength(0);
      expect(document.activeElement).toBe(
        view.querySelector('[data-testid="environment-panel"]'),
      );
    },
  );

  // 【補足】2 つの検証をまとめたテスト:
  // 1. focusScheduledTasksNonce（親からの「定期タスクを見せて」という合図。値が変わるたびに 1 回）:
  //    初回描画の値（1）ではスクロールせず、値が 2 に変わったときだけ scrollIntoView を 1 回呼ぶ。
  //    同じ値（2）で再マウントしてもスクロールしない。
  // 2. wakeup の内部表現を見せない: 「Runs once」と表示し、cron 式の代わりの '@wakeup' を title 等に
  //    出さず、「Next in Due now」のような不自然な表示もしない。
  // jsdom には scrollIntoView が無いため、HTMLElement.prototype に一時的にモックを定義し、
  // finally で元のプロパティ定義に戻す（無かった場合は削除する）。
  it('scrolls on a new focus nonce only, and does not leak wakeup internals', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
    const scrollIntoView = vi.fn();
    const previousDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollIntoView',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const scheduledTasks = [
      {
        scope: 'session' as const,
        source: 'wakeup' as const,
        id: 'wakeup-1',
        title: 'Check deployment again',
        prompt: 'Check deployment again',
        cronExpr: '@wakeup',
        recurring: false,
        enabled: true as const,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: Date.now(),
        expiresAt: null,
        task: {
          id: 'wakeup-1',
          source: 'wakeup' as const,
          cronExpr: '@wakeup',
          prompt: 'Check deployment again',
          recurring: false,
          createdAt: 1_000,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: Date.now(),
          enabled: true,
        },
      },
    ];
    const view = (focusScheduledTasksNonce: number) => (
      <I18nProvider language="en">
        <EnvironmentPanel
          tasks={[]}
          scheduledTasks={scheduledTasks}
          focusScheduledTasksNonce={focusScheduledTasksNonce}
          onOpenTask={() => {}}
        />
      </I18nProvider>
    );
    try {
      act(() => {
        root.render(view(1));
      });
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Runs once');
      expect(container.textContent).not.toContain('Next in Due now');
      const entry = container.querySelector(
        '[data-testid="environment-scheduled-task"]',
      );
      const titles = Array.from(entry?.querySelectorAll('[title]') ?? []).map(
        (element) => element.getAttribute('title'),
      );
      expect(titles.every((title) => !title?.includes('@wakeup'))).toBe(true);

      act(() => {
        root.render(view(2));
      });
      expect(scrollIntoView).toHaveBeenCalledOnce();

      act(() => root.unmount());
      const remounted = createRoot(container);
      act(() => {
        remounted.render(view(2));
      });
      expect(scrollIntoView).toHaveBeenCalledOnce();
      act(() => remounted.unmount());
    } finally {
      act(() => {
        if (root) root.unmount();
      });
      if (previousDescriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          'scrollIntoView',
          previousDescriptor,
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
      vi.useRealTimers();
    }
  });

  // 【補足】定期タスクのカウントダウン用の毎秒タイマー（useSharedNow）は、定期タスクのセクションが
  // 表示対象（items に 'scheduledTasks'）のときだけ購読する。React の <Profiler> の onRender で再描画回数を
  // 数え、2.5 秒進めたときに再描画が増える／増えないことで確認する。非表示なのに毎秒再描画するのは無駄なため。
  it.each([
    { items: ['environment'] as const, expectTicks: false },
    { items: ['environment', 'scheduledTasks'] as const, expectTicks: true },
  ])(
    'only subscribes to the 1 Hz countdown clock when scheduledTasks is in items (expectTicks=$expectTicks)',
    ({ items, expectTicks }) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-27T00:00:00Z'));
      let renders = 0;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const futureEntry: SessionScheduledTask = {
        scope: 'session',
        id: 'hidden-countdown',
        source: 'cron',
        title: 'Hidden countdown',
        prompt: 'tick',
        cronExpr: '*/5 * * * *',
        recurring: true,
        enabled: true,
        createdAt: Date.now() - 10_000,
        expiresAt: null,
        lastFiredAt: null,
        nextRunAt: Date.now() + 60_000,
      };
      try {
        act(() => {
          root.render(
            <I18nProvider language="en">
              <Profiler
                id="env-countdown"
                onRender={() => {
                  renders += 1;
                }}
              >
                <EnvironmentPanel
                  tasks={[]}
                  items={[...items]}
                  workspaceCwd="/work/qwen-code"
                  scheduledTasks={[futureEntry]}
                  onOpenTask={() => {}}
                />
              </Profiler>
            </I18nProvider>,
          );
        });
        const initialRenders = renders;
        act(() => {
          vi.advanceTimersByTime(2_500);
        });
        if (expectTicks) {
          expect(renders).toBeGreaterThan(initialRenders);
        } else {
          expect(renders).toBe(initialRenders);
        }
      } finally {
        act(() => root.unmount());
        container.remove();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】削除の通信（デーモンとの往復）を待っている間に、ユーザーがパネル外の入力欄（textarea）へ
  // フォーカスを移した場合、削除が成功して行が消えても、フォーカスをパネルへ奪い返さない。
  it('does not yank focus back from an outside node focused while deletion awaits resolution', async () => {
    const firstTask: SessionDurableScheduledTask = {
      scope: 'durable',
      id: 'd-focus-outside',
      title: 'Slow delete task',
      prompt: 'Slow delete task',
      cronExpr: '0 9 * * *',
      recurring: true,
      enabled: true,
      createdAt: 1_000,
      lastFiredAt: null,
      nextRunAt: null,
      gate: null,
      workspaceId: 'ws-1',
      task: {
        id: 'd-focus-outside',
        name: 'Slow delete task',
        cron: '0 9 * * *',
        prompt: 'Slow delete task',
        recurring: true,
        enabled: true,
        createdAt: 1_000,
        lastFiredAt: null,
        nextRunAt: null,
        sessionId: 'session-1',
        sessionMode: 'persistent',
      },
    };
    let resolveDelete!: (value: boolean) => void;
    const pendingDelete = new Promise<boolean>((resolve) => {
      resolveDelete = resolve;
    });
    const onDeleteScheduledTask = vi.fn(() => pendingDelete);
    const outsideInput = document.createElement('textarea');
    document.body.appendChild(outsideInput);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderTasks = (tasks: SessionScheduledTask[]) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <EnvironmentPanel
              tasks={[]}
              workspaceCwd="/work/qwen-code"
              scheduledTasks={tasks}
              scheduledTasksOwnerSessionId="session-1"
              onOpenTask={() => {}}
              onDeleteScheduledTask={onDeleteScheduledTask}
            />
          </I18nProvider>,
        );
      });
    try {
      renderTasks([firstTask]);
      const deleteBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete"]',
      );
      expect(deleteBtn).not.toBeNull();
      act(() => {
        deleteBtn!.focus();
        deleteBtn!.click();
      });
      // User moves focus to the composer while the daemon round trip is in flight.
      // デーモンとの往復通信の途中で、ユーザーが入力欄（composer）へフォーカスを移す。
      outsideInput.focus();
      expect(document.activeElement).toBe(outsideInput);

      await act(async () => {
        resolveDelete(true);
        await pendingDelete;
      });
      renderTasks([]);
      expect(document.activeElement).toBe(outsideInput);
    } finally {
      act(() => root.unmount());
      container.remove();
      outsideInput.remove();
    }
  });
});
