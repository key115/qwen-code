// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AutofixPrWatchesDialog（/autofix-pr コマンドで作られた
// 「PR 自動修正の監視（watch）」の一覧ダイアログ）のテスト。
// watch は PR の CI やレビューを定期的に確認して自動修正するしくみで、実体は
// スケジュールタスク（cron）がセッションへ "/autofix-pr tick ..." を送ることで動く。
// このダイアログは daemon の listAutofixPrWatches（watch 一覧）と listScheduledTasks
// （どのセッションがその watch のタスクを持つか＝所有者）を突き合わせ、各カードに
// 状態表示と「Open session / Stop / Resume / Restart / Clean up」などの操作を出す。
// 複数ワークスペース、ロックされたワークスペース、同一 clone の重複、共有コンテキスト
// （AutofixPrContext）経由の利用、実行中の操作による全カード無効化などを検証する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// 【補足】React の act() 環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted でモック関数を先に用意し、下の vi.mock ファクトリから参照する。
// actions は useWorkspaceActions() の戻り値（daemon への操作群）、workspaceClient は
// useWorkspace().client の最小構造（StartAutofixPrDialog の PR 一覧取得で使われる【推測】）。
const { actions, workspaceClient } = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn().mockResolvedValue({
    v: 1,
    workspaceCwd: '/w/main',
    available: true,
    pullRequests: [],
  });
  return {
    actions: {
      listAutofixPrWatches: vi.fn(),
      listScheduledTasks: vi.fn(),
    },
    workspaceClient: {
      workspaceByCwd: () => ({ workspaceGitHubPullRequests }),
    },
  };
});

// 【補足】daemon-react-sdk をまるごとモックし、2 つのフックだけを提供する。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => actions,
  useWorkspace: () => ({ client: workspaceClient }),
}));

// 【補足】import type は型情報のみの import で、実行時には消える（vi.mock の順序に影響しない）。
import type { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';

// 【補足】モック適用後に読み込むため、トップレベル await の動的 import でまとめて取得する。
const { AutofixPrWatchesDialog } = await import('./AutofixPrWatchesDialog');
const { I18nProvider } = await import('../../i18n');
const { indexAutofixPrWatches } = await import('../../utils/autofixPrWatches');
const { AutofixPrContext } = await import('../autofixPr/AutofixPrContext');

// 【補足】watch を所有するセッションの ID（UUID 形式のダミー）。
const SESSION = '10000000-0000-4000-8000-000000000001';

// 【補足】watch(): daemon が返す watch 1 件分の既定値を作るファクトリ。over で一部だけ上書きする
// （スプレッド構文 ...over が後勝ちになる）。watch.task が下の task() の prompt 中の
// "--task feedc0ffee12" と一致することで、タスク→watch の所有関係が結びつく。
const watch = (over: Record<string, unknown> = {}) => ({
  pr: 12,
  repo: 'o/r',
  host: 'github.com',
  url: 'https://github.com/o/r/pull/12',
  headRefName: 'feat',
  headSha: 'a'.repeat(40),
  pushes: 1,
  maxPushes: 10,
  session: SESSION,
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...over,
});

// 【補足】task(): スケジュールタスク 1 件分の既定値。sessionId が watch の所有セッションになる。
const task = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  name: null,
  cron: '*/2 * * * *',
  prompt: 'Run /autofix-pr tick o/r#12 --task feedc0ffee12',
  recurring: true,
  enabled: true,
  createdAt: 1,
  lastFiredAt: null,
  nextRunAt: null,
  sessionId: SESSION,
  sessionMode: 'persistent',
  modelServiceId: null,
  groupId: null,
  runs: [],
  ...over,
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】flush: 非同期の取得結果（Promise）が React の state に反映されるまで、
// マイクロタスクを数回進める。
async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

// 【補足】mount: ダイアログを描画し、初回の非同期読み込みまで待つ。
// workspaces / lockedWorkspace はテストで使う最小のフィールドだけを持つため as never で型を合わせている。
async function mount(
  props: {
    onRunPrompt?: (prompt: string, sessionId: string) => Promise<void>;
    onOpenSession?: (sessionId: string) => void;
    onStartWatch?: (request: {
      prompt: string;
      workspaceCwd?: string;
      sessionTitle?: string;
    }) => Promise<void>;
    defaultWorkspaceCwd?: string;
    workspaces?: Array<{
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      kind: 'ordinary';
    }>;
    lockedWorkspace?: {
      id: string;
      cwd: string;
      primary: boolean;
      trusted: boolean;
      kind: 'ordinary';
    };
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <AutofixPrWatchesDialog
          onRunPrompt={props.onRunPrompt ?? vi.fn()}
          onOpenSession={props.onOpenSession ?? vi.fn()}
          onStartWatch={props.onStartWatch}
          defaultWorkspaceCwd={props.defaultWorkspaceCwd}
          workspaces={props.workspaces as never}
          lockedWorkspace={props.lockedWorkspace as never}
          onError={vi.fn()}
        />
      </I18nProvider>,
    );
  });
  await flush();
}

// 【補足】表示テキストでボタンを探すヘルパー。
function button(label: string) {
  return Array.from(container!.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  );
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

describe('AutofixPrWatchesDialog', () => {
  // 【補足】watch のカードに PR 名、バックグラウンド修正中の経過時間、PR へのリンクが出て、
  // Open session / Stop watch がタスクの所有セッション（SESSION）に対して動くことを確認。
  it('lists the watches with their state, opening and stopping each in the session its task is bound to', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({
          fix: {
            attempt: '0123456789ab',
            startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
            fresh: true,
          },
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([task()]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    await mount({ onRunPrompt, onOpenSession });
    const text = container!.textContent ?? '';
    expect(text).toContain('o/r#12');
    expect(text).toContain('Fixing in the background (6 min)');
    expect(container!.querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/12',
    );
    act(() => button('Open session')!.click());
    expect(onOpenSession).toHaveBeenCalledWith(SESSION);
    await act(async () => button('Stop watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith('/autofix-pr stop 12', SESSION);
  });

  // 【補足】所有セッションがこの Web Shell 外の watch には Stop ボタンを出さず、終了方法を文章で案内することを確認。
  it('says where to stop a watch no session of this Web Shell runs', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch(),
        watch({
          pr: 13,
          url: 'https://github.com/o/r/pull/13',
          watch: null,
          ended: { at: '2026-10-26T10:00:00.000Z', reason: 'stopped' },
        }),
      ],
    });
    // The live watch's task is another session's: a take-over moved it.
    // 日本語
    // 稼働中の watch のタスクは別のセッションのもの: 引き継ぎ（take-over）によって移動した。
    actions.listScheduledTasks.mockResolvedValue([
      task({ sessionId: 'another' }),
    ]);
    await mount();
    expect(button('Stop watch')).toBeUndefined();
    const text = container!.textContent ?? '';
    expect(text).toContain('Owned by a session outside this Web Shell');
    expect(text).toContain('Stopped: stopped');
    expect(text).toContain('/autofix-pr stop 13 cleans it up');
  });

  // 【補足】ワークスペースごとに watch を一覧し、primary は ID なし（undefined）の自分専用ルートで、
  // それ以外は ID 指定で読むことを確認。信頼されていない（trusted: false）third は読まない。
  it("lists each workspace's watches under it, reading the primary by its own route", async () => {
    actions.listAutofixPrWatches.mockImplementation(async (id?: string) => ({
      available: true,
      watches: id === 'second' ? [watch({ pr: 40, url: 'u40' })] : [watch()],
    }));
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount({
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'second',
          cwd: '/w/second',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'third',
          cwd: '/w/third',
          primary: false,
          trusted: false,
          kind: 'ordinary',
        },
      ],
    });
    expect(actions.listAutofixPrWatches.mock.calls).toEqual([
      [undefined],
      ['second'],
    ]);
    const text = container!.textContent ?? '';
    expect(text).toContain('o/r#12');
    expect(text).toContain('o/r#40');
  });

  // 【補足】ワークスペースが 1 つだけの daemon でも、開く・止める操作でそのワークスペースの cwd を渡すことを確認。
  it('names the one workspace of a single-project daemon when it opens or stops a watch', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [watch()],
    });
    actions.listScheduledTasks.mockResolvedValue([task()]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    await mount({
      onRunPrompt,
      onOpenSession,
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
    // By the primary's own route.
    // 日本語
    // primary 自身のルートで読む。
    expect(actions.listAutofixPrWatches.mock.calls).toEqual([[undefined]]);
    act(() => button('Open session')!.click());
    expect(onOpenSession).toHaveBeenCalledWith(SESSION, '/w/main');
    await act(async () => button('Stop watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr stop 12',
      SESSION,
      '/w/main',
    );
  });

  // 【補足】ロックされたワークスペースは、そのワークスペースのルートだけで読むことを確認。
  it('reads a locked workspace by its own route only', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    const second = {
      id: 'second',
      cwd: '/w/second',
      primary: false,
      trusted: true,
      kind: 'ordinary' as const,
    };
    await mount({ workspaces: [second], lockedWorkspace: second });
    expect(actions.listAutofixPrWatches.mock.calls).toEqual([['second']]);
    // Read again with every reload of the watches: the same workspace.
    // 日本語
    // watch を再読み込みするたびに改めて読む: 同じワークスペースから。
    expect(
      new Set(actions.listScheduledTasks.mock.calls.map((call) => call[0])),
    ).toEqual(new Set(['second']));
  });

  // 【補足】同じ clone の 2 つのチェックアウト（worktree）で同じ watch が返っても 1 件だけ表示し、
  // 操作はタスクを持つワークスペース（linked）で行うことを確認。
  it("lists a clone's watch once, its owner found in whichever workspace holds its task", async () => {
    // Two checkouts of one clone, both registered: the same watches.
    // 日本語
    // 1 つの clone の 2 つのチェックアウトが両方とも登録されている: 同じ watch が返る。
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      root: '/w/main',
      watches: [watch()],
    });
    actions.listScheduledTasks.mockImplementation(async (id?: string) =>
      id === 'linked' ? [task()] : [],
    );
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();
    await mount({
      onRunPrompt,
      onOpenSession,
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
        {
          id: 'linked',
          cwd: '/w/linked',
          primary: false,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });
    expect(
      container!.querySelectorAll('[data-testid="autofix-pr-watch"]'),
    ).toHaveLength(1);
    // Restored in the workspace of its task, not the one it is listed under.
    // 日本語
    // 一覧上の所属ワークスペースではなく、タスクのあるワークスペースで復元する。
    act(() => button('Open session')!.click());
    expect(onOpenSession).toHaveBeenCalledWith(SESSION, '/w/linked');
    await act(async () => button('Stop watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr stop 12',
      SESSION,
      '/w/linked',
    );
  });

  // 【補足】最近チェックされていない（ゲートが確認していない）watch は、ターミナルではなく
  // この Web Shell のセッションでの再開を案内することを確認。
  it('sends a watch no gate checks to a session here, not to a terminal', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [watch({ checkedRecently: false })],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Not checked recently');
    expect(text).not.toContain('outside this Web Shell');
    expect(text).toContain('/autofix-pr resume 12 starts it again');
  });

  // 【補足】空のときは空表示、読めなかった watch（unreadable）があるときは空表示の代わりにエラーを表示することを確認。
  it('shows an empty list, and the watches it could not read', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount();
    expect(container!.textContent).toContain('No /autofix-pr watch yet');
    act(() => root?.unmount());
    container?.remove();
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
      unreadable: [{ pr: 9, error: 'state.json: bad' }],
    });
    await mount();
    const text = container!.textContent ?? '';
    expect(text).not.toContain('No /autofix-pr watch yet');
    expect(text).toContain(
      'Could not read the watch of PR #9: state.json: bad',
    );
  });

  // 【補足】onStartWatch がある場合、「Watch a PR」と、再開・再起動・後片付けの 1 クリック操作が出て、
  // それぞれ新しいセッションで適切な /autofix-pr プロンプトを送ることを確認。
  it('offers Watch a PR and one-click resume, restart, and cleanup actions when onStartWatch is wired', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({ pr: 12, checkedRecently: false }),
        watch({
          pr: 13,
          url: 'https://github.com/o/r/pull/13',
          watch: null,
          ended: { at: '2026-10-26T10:00:00.000Z', reason: 'stopped' },
        }),
        watch({
          pr: 14,
          url: 'https://github.com/o/r/pull/14',
          stopped: 'merged',
          checkedRecently: false,
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    const onStartWatch = vi.fn().mockResolvedValue(undefined);
    await mount({
      onStartWatch,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    await act(async () => button('Resume watch')!.click());
    expect(onStartWatch).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr resume 12',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #12',
    });

    await act(async () => button('Restart watch')!.click());
    expect(onStartWatch).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/13',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #13',
    });

    const cleanUpButtons = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((b) => b.textContent === 'Clean up');
    expect(cleanUpButtons).toHaveLength(2);
    await act(async () => cleanUpButtons[0]!.click());
    expect(onStartWatch).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr stop 13',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #13',
    });
    await act(async () => cleanUpButtons[1]!.click());
    expect(onStartWatch).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr stop 14',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #14',
    });

    // Clicking "Watch a PR" opens StartAutofixPrDialog.
    // 日本語
    // 「Watch a PR」をクリックすると StartAutofixPrDialog が開く。
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="autofix-pr-add-watch"]',
        )!
        .click();
    });
    await flush();
    expect(document.body.textContent).toContain('Watch a pull request');
  });

  // 【補足】所有セッションがある停止中（idle）の watch は、新規セッションではなくその所有セッションで再開することを確認。
  it('resumes an owned idle watch in its owning session', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [watch({ checkedRecently: false })],
    });
    actions.listScheduledTasks.mockResolvedValue([task()]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    await mount({
      onRunPrompt,
      onStartWatch: vi.fn().mockResolvedValue(undefined),
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    await act(async () => button('Resume watch')!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr resume 12',
      SESSION,
      '/w/main',
    );
  });

  // 【補足】in-place（worktree を使わずその場で作業する）watch の再起動では --in-place --watch を付け、
  // 1 つの操作が実行中の間は全カードのボタンが無効になる（二重実行防止）ことを確認。
  it('uses --in-place --watch when restarting an in-place watch and disables all cards while one action is in flight', async () => {
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({
          pr: 12,
          watch: null,
          inPlace: true,
          checkedRecently: false,
        }),
        watch({
          pr: 13,
          url: 'https://github.com/o/r/pull/13',
          checkedRecently: false,
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    let resolveStart!: () => void;
    const onStartWatch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );
    await mount({
      onStartWatch,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    const restartBtn = button('Restart watch')!;
    const resumeBtn = button('Resume watch')!;
    expect(restartBtn.disabled).toBe(false);
    expect(resumeBtn.disabled).toBe(false);

    act(() => restartBtn.click());
    expect(onStartWatch).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/12 --in-place --watch',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #12',
    });
    // Second card's buttons are also disabled while first card's action is in flight.
    // 日本語
    // 1 枚目のカードの操作が実行中の間は、2 枚目のカードのボタンも無効になる。
    expect(restartBtn.disabled).toBe(true);
    expect(resumeBtn.disabled).toBe(true);

    await act(async () => {
      resolveStart();
      await Promise.resolve();
    });
    expect(restartBtn.disabled).toBe(false);
    expect(resumeBtn.disabled).toBe(false);
  });

  // 【補足】AutofixPrContext（アプリ全体で共有される watch 一覧）が与えられた場合は、自前でポーリング
  // （listAutofixPrWatches 呼び出し）をせず共有データを使い、マウント時に reload を 1 回だけ呼ぶことを確認。
  it('consumes shared AutofixPrContext without duplicate polling and triggers reload once on mount', async () => {
    const sharedLists = new Map([
      ['', { available: true, watches: [watch({ checkedRecently: false })] }],
    ]);
    const reload = vi.fn().mockResolvedValue(undefined);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        sharedLists,
        new Map([['', '/w/main']]),
      ),
      lists: sharedLists,
      error: null,
      loaded: true,
      reload,
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    actions.listScheduledTasks.mockResolvedValue([]);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={vi.fn()}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/w/main"
              onError={vi.fn()}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();

    expect(reload).toHaveBeenCalledOnce();
    expect(actions.listAutofixPrWatches).not.toHaveBeenCalled();
    expect(container.textContent).toContain('o/r#12');
  });

  it('renders only one Watch a PR button in empty state and handles merged checkedRecently, owned phases, unowned cleanup, and new-session hints', async () => {
    // R2-10: empty state renders exactly one Watch a PR button.
    // 日本語
    // R2-10: 空の状態では「Watch a PR」ボタンをちょうど 1 つだけ描画する。
    // 【補足】R2-xx はレビュー指摘（2 回目のレビュー）の番号と思われる【推測】。
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    actions.listScheduledTasks.mockResolvedValue([]);
    await mount({
      onStartWatch: vi.fn().mockResolvedValue(undefined),
      defaultWorkspaceCwd: '/w/main',
    });
    expect(
      container!.querySelectorAll('[data-testid="autofix-pr-add-watch"]'),
    ).toHaveLength(1);
    act(() => root?.unmount());

    // R2-11, R2-12, R2-13, R2-14:
    // 日本語
    // R2-11, R2-12, R2-13, R2-14（以下で順に検証）:
    const ownedMergedTask = task({
      prompt: 'Run /autofix-pr tick o/r#22 --task feedc0ffee22',
      sessionId: 'sess-22',
    });
    const ownedAbandonedTask = task({
      prompt: 'Run /autofix-pr tick o/r#23 --task feedc0ffee23',
      sessionId: 'sess-23',
    });
    actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [
        watch({
          pr: 21,
          url: 'https://github.com/o/r/pull/21',
          stopped: 'merged',
          checkedRecently: true,
        }),
        watch({
          pr: 22,
          url: 'https://github.com/o/r/pull/22',
          session: 'sess-22',
          stopped: 'merged',
          checkedRecently: true,
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'feedc0ffee22',
          },
        }),
        watch({
          pr: 23,
          url: 'https://github.com/o/r/pull/23',
          session: 'sess-23',
          fix: { attempt: '0123456789ab', startedAt: null, fresh: false },
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'feedc0ffee23',
          },
        }),
        watch({
          pr: 24,
          url: 'https://github.com/o/r/pull/24',
          checkedRecently: false,
        }),
        watch({
          pr: 25,
          url: 'https://github.com/o/r/pull/25',
          watch: null,
          checkedRecently: false,
        }),
      ],
    });
    actions.listScheduledTasks.mockResolvedValue([
      ownedMergedTask,
      ownedAbandonedTask,
    ]);
    const onRunPrompt = vi.fn().mockResolvedValue(undefined);
    const onStartWatch = vi.fn().mockResolvedValue(undefined);
    await mount({
      onRunPrompt,
      onStartWatch,
      defaultWorkspaceCwd: '/w/main',
      workspaces: [
        {
          id: 'main',
          cwd: '/w/main',
          primary: true,
          trusted: true,
          kind: 'ordinary',
        },
      ],
    });

    const cards = Array.from(
      container!.querySelectorAll('[data-testid="autofix-pr-watch"]'),
    );
    expect(cards).toHaveLength(5);
    const cardButtons = (idx: number) =>
      Array.from(cards[idx]!.querySelectorAll<HTMLButtonElement>('button'));

    // R2-11: unowned merged + checkedRecently: true -> Clean up, not outsideDaemon
    // 日本語
    // R2-11: 所有者なし・merged・checkedRecently: true → outsideDaemon ではなく Clean up を出す。
    expect(cards[0]!.textContent).not.toContain('outside this Web Shell');
    expect(cardButtons(0).map((b) => b.textContent)).toEqual(['Clean up']);
    expect(cardButtons(0)[0]!.title).toContain('new session');

    // R2-12: owned merged -> Open session + Clean up (runs in owning session)
    // 日本語
    // R2-12: 所有者あり・merged → Open session + Clean up（所有セッションで実行）。
    expect(cardButtons(1).map((b) => b.textContent)).toEqual([
      'Open session',
      'Clean up',
    ]);
    await act(async () => cardButtons(1)[1]!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr stop 22',
      'sess-22',
      '/w/main',
    );

    // R2-12: owned abandonedFix -> Open session + Resume watch + Stop watch
    // 日本語
    // R2-12: 所有者あり・修正が放棄された（abandonedFix）→ Open session + Resume watch + Stop watch。
    expect(cardButtons(2).map((b) => b.textContent)).toEqual([
      'Open session',
      'Resume watch',
      'Stop watch',
    ]);
    await act(async () => cardButtons(2)[1]!.click());
    expect(onRunPrompt).toHaveBeenCalledWith(
      '/autofix-pr resume 23',
      'sess-23',
      '/w/main',
    );

    // R2-13: unowned idle -> Stop watch tooltip names "new session"
    // 日本語
    // R2-13: 所有者なし・idle → Stop watch のツールチップに "new session" と書かれる。
    const stop24 = cardButtons(3).find((b) => b.textContent === 'Stop watch')!;
    expect(stop24.title).toContain('new session');

    // R2-14: unowned unscheduled -> Restart watch + Clean up
    // 日本語
    // R2-14: 所有者なし・スケジュールなし → Restart watch + Clean up。
    expect(cardButtons(4).map((b) => b.textContent)).toEqual([
      'Restart watch',
      'Clean up',
    ]);
    await act(async () => cardButtons(4)[1]!.click());
    expect(onStartWatch).toHaveBeenCalledWith({
      prompt: '/autofix-pr stop 25',
      workspaceCwd: '/w/main',
      sessionTitle: 'Autofix PR #25',
    });
  });
});
