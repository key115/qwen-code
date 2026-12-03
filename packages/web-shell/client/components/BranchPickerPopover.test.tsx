// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell のブランチ切り替えポップオーバー
// （BranchPickerPopover.tsx）の単体テスト。ポップオーバーは GitBranchIndicator.tsx /
// ChatEditor.tsx などから開かれ、ブランチ一覧・checkout・pull・push・コミット/差分画面への遷移・
// worktree への引き継ぎ（handoff）・リモート管理画面を 1 つの UI にまとめている。
// このテストは次を検証する:
// 1. 各アクション行のボタンがデーモン（qwen daemon）の Git API を正しい引数で呼ぶか
// 2. 未コミット変更でブロックされた pull/checkout の「解決パネル」（stash / 破棄）の状態遷移
// 3. 純粋関数 deriveActionHints / listingContradictsStatus のヒント計算
// 4. リモート管理画面（追加・削除・不可視文字/ホモグリフ対策・フォーカス復元・Escape 処理）
// デーモン呼び出しはすべて vi.fn() のモックで置き換え、jsdom 上で React を直接描画して DOM を検査する。
// （1 行目の @vitest-environment jsdom は、このファイルだけブラウザ風の DOM 環境で動かす指定）
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonGitBranchesResult,
  DaemonGitRemotesResult,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';

// The real popover shell is Radix, whose focus/scroll-lock effects never
// settle under `act` in jsdom. Render the trigger and content inline instead
// so the action wiring can be exercised directly.
//
// 日本語
// 本物のポップオーバー外枠は Radix 製で、そのフォーカス管理やスクロールロックの effect は
// jsdom 上の act() の中では決して落ち着かない（テストが終わらない）。そこで、トリガーと中身を
// その場でそのまま描画する代替実装に差し替え、アクションの配線（wiring）を直接検証できるようにする。
// 【補足】vi.mock() は Java の Mockito とは違い「モジュールの import 自体」を差し替える。
// ファイル先頭に巻き上げ（hoist）られ、テスト対象の import より前に効く。
vi.mock('./ui/popover', async () => {
  const {
    createElement,
    createContext,
    forwardRef,
    useContext,
    useEffect,
    useRef,
  } = await import('react');
  interface PopoverOpenState {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }
  const OpenContext = createContext<PopoverOpenState>({ open: true });
  const PopoverContent = forwardRef<
    HTMLDivElement,
    {
      children?: unknown;
      onEscapeKeyDown?: (e: KeyboardEvent) => void;
    }
  >(({ children, onEscapeKeyDown }, ref) => {
    // Like Radix, the content unmounts when the popover closes.
    // Radix と同様、ポップオーバーが閉じると中身はアンマウント（DOM から除去）される。
    const { open: popoverOpen, onOpenChange } = useContext(OpenContext);
    const escapeHandlerRef = useRef(onEscapeKeyDown);
    escapeHandlerRef.current = onEscapeKeyDown;
    // Like Radix's DismissableLayer (react-use-escape-keydown): Escape is
    // handled on the owner document in the CAPTURE phase — ahead of any
    // handler on the focused input — and only `event.key` is checked (no
    // IME guard), so the component's preserveImeEscape mask is exercised
    // exactly the way the real layer sees it. An un-prevented Escape
    // dismisses the popover.
    //
    // 日本語
    // Radix の DismissableLayer（react-use-escape-keydown）と同様に、Escape は owner document 上で
    // キャプチャ（CAPTURE）フェーズに処理される。つまりフォーカス中の入力欄のハンドラより先に動き、
    // しかも event.key だけを見る（IME 変換中かどうかのガードはない）。これにより、コンポーネント側の
    // preserveImeEscape マスク（IME 由来の Escape を隠す仕組み）が本物のレイヤーと同じ条件で試される。
    // preventDefault されなかった Escape はポップオーバーを閉じる。
    // 【補足】escapeHandlerRef に最新のハンドラを入れておくのは、effect を貼り直さずに常に最新の
    // onEscapeKeyDown を呼ぶため（React でよく使う「ref で最新値を保持する」パターン）。
    useEffect(() => {
      if (!popoverOpen) return;
      const handler = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return;
        escapeHandlerRef.current?.(e);
        if (!e.defaultPrevented) onOpenChange?.(false);
      };
      document.addEventListener('keydown', handler, { capture: true });
      return () =>
        document.removeEventListener('keydown', handler, { capture: true });
    }, [popoverOpen, onOpenChange]);
    if (!popoverOpen) return null;
    return createElement(
      'div',
      {
        'data-test-popover-content': '',
        // Like Radix's FocusScope (asChild), the content node carries
        // tabIndex=-1: Chromium focuses it on a mousedown onto inert
        // chrome, which the settle focus guard must tolerate.
        //
        // 日本語
        // Radix の FocusScope（asChild）と同様、中身のノードは tabIndex=-1 を持つ。Chromium は
        // 操作できない枠部分（inert chrome）を mousedown するとこのノードにフォーカスを移すため、
        // 処理完了時のフォーカス復元ガード（settle focus guard）はこれを許容しなければならない。
        tabIndex: -1,
        ref,
      },
      children,
    );
  });
  PopoverContent.displayName = 'PopoverContent';
  return {
    Popover: ({
      children,
      open,
      onOpenChange,
    }: {
      children?: unknown;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) =>
      createElement(
        OpenContext.Provider,
        { value: { open: open ?? true, onOpenChange } },
        children,
      ),
    PopoverTrigger: ({ children }: { children?: unknown }) =>
      createElement('div', null, children),
    // Forward onEscapeKeyDown the way Radix's DismissableLayer does, so the
    // component's Escape handling is exercised without the real dependency.
    //
    // 日本語
    // Radix の DismissableLayer と同じように onEscapeKeyDown を受け渡すことで、
    // 本物の依存なしでコンポーネントの Escape 処理を検証できるようにしている。
    PopoverContent,
  };
});

// 【補足】vi.hoisted() は vi.mock() と同じくファイル先頭へ巻き上げられて実行される。
// vi.mock() のファクトリ関数は import 時点で走るため、そこで使うモック関数はこの中で作る必要がある
// （普通の const だと「初期化前に参照」エラーになる）。ここで作る workspaceGit* はデーモン SDK の
// ワークスペース API（ブランチ一覧・checkout・pull・push・リモート操作）の身代わり。
const {
  workspaceGitBranches,
  workspaceGitCheckout,
  workspaceGitCreateBranch,
  workspaceGitPull,
  workspaceGitPush,
  workspaceGit,
  workspaceGitRemotes,
  workspaceGitRemoteAdd,
  workspaceGitRemoteRemove,
  workspaceClient,
} = vi.hoisted(() => {
  const workspaceGitBranches = vi.fn();
  const workspaceGitCheckout = vi.fn();
  const workspaceGitCreateBranch = vi.fn();
  const workspaceGitPull = vi.fn();
  const workspaceGitPush = vi.fn();
  const workspaceGit = vi.fn();
  const workspaceGitRemotes = vi.fn();
  const workspaceGitRemoteAdd = vi.fn();
  const workspaceGitRemoteRemove = vi.fn();
  // A stable client so the popover's memoized workspace handle (and thus its
  // fetch effect) stays referentially stable across renders.
  //
  // 日本語
  // 安定した（毎回同じ参照の）client を返す。こうするとポップオーバー内で useMemo された
  // ワークスペースハンドル（とそれに依存する取得 effect）がレンダーごとに再生成されない。
  // 【補足】参照が毎回変わると useEffect の依存配列が変化したとみなされ、取得処理が無限に走りうる。
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitBranches,
      workspaceGit,
      workspaceGitCheckout,
      workspaceGitCreateBranch,
      workspaceGitPush,
      workspaceGitPull,
      workspaceGitRemotes,
      workspaceGitRemoteAdd,
      workspaceGitRemoteRemove,
    }),
  };
  return {
    workspaceGitBranches,
    workspaceGitCheckout,
    workspaceGitCreateBranch,
    workspaceGitPull,
    workspaceGitPush,
    workspaceGit,
    workspaceGitRemotes,
    workspaceGitRemoteAdd,
    workspaceGitRemoteRemove,
    workspaceClient,
  };
});

// 【補足】useWorkspace フックだけをモックに差し替え、他のエクスポートは本物（importOriginal）を使う。
// importOriginal<typeof import(...)>() はジェネリクスで「元モジュールの型」を指定している。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: workspaceClient,
      capabilities: { features: [] },
    }),
  };
});

// 【補足】トップレベル await による動的 import。上の vi.mock() が確実に適用された後で
// テスト対象モジュールを読み込むためにこの形にしている（ESM のトップレベル await は Java にない構文）。
const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
const { I18nProvider } = await import('../i18n');
const {
  BranchPickerPopover,
  deriveActionHints,
  listingContradictsStatus,
  GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
} = await import('./BranchPickerPopover');

// A branch with an upstream it is behind on, so the Update Project row is
// enabled (the action hints disable it without an upstream). Annotated with
// the wire type so overrides (e.g. push-side fields) typecheck.
//
// 日本語
// upstream があり、それより 1 コミット遅れている（behind）ブランチ。これにより
// 「Update Project」（pull）行が有効になる（upstream がないとアクションヒントが無効化する）。
// ワイヤ型（通信用の型）で注釈しているので、push 側フィールドなどの上書きも型チェックされる。
const BRANCHES: DaemonGitBranchesResult = {
  v: 1,
  workspaceCwd: '/repo',
  available: true,
  local: [
    {
      name: 'main',
      isHead: true,
      upstream: 'origin/main',
      ahead: 0,
      behind: 1,
      pushTarget: 'origin/main',
      pushAhead: 0,
      pushBehind: 1,
      commitDate: 0,
      commitSubject: '',
    },
  ],
  remote: [],
  tags: [],
  recent: [],
  head: 'main',
  detached: false,
};

// 【補足】デーモンが「作業ツリーに未コミット変更があるので pull できない」と 409 で拒否した
// ときのエラーを再現するヘルパー。これを受けるとポップオーバーは解決パネル（stash/破棄）を出す。
function dirtyTreeError(): Error {
  return new DaemonHttpError(
    409,
    { error: 'dirty_working_tree', message: 'would be overwritten by merge' },
    'POST /workspaces/:workspace/git/pull: dirty_working_tree',
  );
}

// 【補足】ポップオーバー中身（モックの data-test-popover-content）全体のテキストを返す。
// フッターのメッセージやパネルの文言が表示されているかの確認に使う。
function footerText(): string {
  return (
    document.body.querySelector('[data-test-popover-content]')?.textContent ??
    ''
  );
}

// 【補足】React に「テスト環境なので act() で更新を包む」ことを伝えるグローバルフラグ。
// これがないと act 関連の警告が出る。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

// 【補足】setTimeout(0) を act() 内で待ち、保留中の Promise（モックの resolve）と
// それに続く再レンダーを消化させるヘルパー。非同期のデーモン呼び出し結果を画面に反映させるために使う。
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】ポップオーバーを I18nProvider で包んで描画するヘルパー。overrides で props を
// テストごとに差し替えられる。Partial<{...}> は「全プロパティを省略可能にした型」。
// 同じ root に再度呼ぶと再レンダー（props 更新）になるので、open の切り替え検証にも使う。
function mount(
  overrides: Partial<{
    onOpenDiff: () => void;
    onOpenCommit: () => void;
    onOpenWorktrees: () => void;
    onOpenLog: () => void;
    onCreateWorktreeBranch: (name: string) => Promise<void>;
    onHandoff: (to: 'local' | 'worktree') => Promise<void>;
    onOpenChange: (open: boolean) => void;
    onBranchChanged: () => void;
    open: boolean;
    onStatusRefreshed: (status: DaemonWorkspaceGitStatus) => void;
    status: DaemonWorkspaceGitStatus;
    gitCwd: string;
    gitSessionId: string;
    language: 'en' | 'zh-CN';
  }> = {},
): void {
  act(() => {
    root.render(
      <I18nProvider language={overrides.language ?? 'en'}>
        <BranchPickerPopover
          open={overrides.open ?? true}
          onOpenChange={overrides.onOpenChange ?? vi.fn()}
          workspaceCwd="/repo"
          gitCwd={overrides.gitCwd}
          gitSessionId={overrides.gitSessionId}
          status={overrides.status}
          onStatusRefreshed={overrides.onStatusRefreshed}
          onBranchChanged={overrides.onBranchChanged}
          onOpenDiff={overrides.onOpenDiff}
          onOpenCommit={overrides.onOpenCommit}
          onOpenWorktrees={overrides.onOpenWorktrees}
          onOpenLog={overrides.onOpenLog}
          onCreateWorktreeBranch={overrides.onCreateWorktreeBranch}
          onHandoff={overrides.onHandoff}
        >
          <button type="button">trigger</button>
        </BranchPickerPopover>
      </I18nProvider>,
    );
  });
}

function defaultRemotesResult(): DaemonGitRemotesResult {
  return {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    remotes: [
      {
        name: 'origin',
        fetchUrl: 'https://example.com/o/r.git',
        pushUrl: 'https://example.com/o/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
    ],
  };
}

// 【補足】表示テキストに label を含む最初のボタンを探してクリックする。部分一致なので、
// 似た文字列のボタンがあると別のものを押す点に注意（後述の 'dev' ブランチを使う理由）。
function clickButton(label: string): void {
  const button = Array.from(document.body.querySelectorAll('button')).find(
    (b) => b.textContent?.includes(label),
  );
  expect(button).toBeTruthy();
  act(() => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// 【補足】「worktree へ移動」行のヒント（後でローカルへ戻すにはクリーンな checkout が必要、
// という注意書き）が表示されているかを返す。
function moveToWorktreeHintPresent(): boolean {
  return Array.from(
    document.body.querySelectorAll('[data-testid="branch-picker-action-hint"]'),
  ).some((el) =>
    el.textContent?.includes(
      'handing back later requires a clean local checkout',
    ),
  );
}

// 【補足】各テスト後の後片付け: アンマウント、モック呼び出し履歴のクリア、
// および既定の戻り値の再設定（mockReset は実装まで消すので、必要なものはここで再設定する）。
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  workspaceGitPull.mockReset();
  workspaceGitCheckout.mockReset();
  workspaceGitCheckout.mockResolvedValue({ branch: 'main', detached: false });
  workspaceGitPush.mockReset();
  workspaceGitPush.mockResolvedValue({ success: true, output: '' });
  workspaceGitRemotes.mockReset();
  workspaceGitRemotes.mockResolvedValue(defaultRemotesResult());
  workspaceGitRemoteAdd.mockReset();
  workspaceGitRemoteRemove.mockReset();
  // Default: the popover's own status fetch yields nothing, so hints derive
  // from the caller's `status` prop alone unless a test resolves it.
  //
  // 日本語
  // 既定ではポップオーバー自身のステータス取得は何も返さない（reject）。そのため、テストが
  // 解決値を与えない限り、ヒントは呼び出し元から渡された status prop だけから導出される。
  workspaceGit.mockRejectedValue(new Error('no status'));
});
workspaceGit.mockRejectedValue(new Error('no status'));
// Seeded at module scope too: `afterEach` only runs after a test, so the
// first test in the file (or any `-t` filtered run starting inside the
// remotes block) would otherwise face a bare `vi.fn()` resolving undefined.
//
// 日本語
// モジュールスコープでも初期値を入れておく。afterEach はテストの「後」にしか走らないので、
// ファイル最初のテスト（や -t で remotes ブロックの途中から始めた実行）では、何も設定されていない
// vi.fn()（undefined を返す）に当たってしまうため。
workspaceGitRemotes.mockResolvedValue(defaultRemotesResult());
workspaceGitCheckout.mockResolvedValue({ branch: 'main', detached: false });

// 【補足】ブランチ一覧の応答を設定し、新しいコンテナに root を作ってマウントする定番ヘルパー。
function mountWithBranches(
  branchesResult: DaemonGitBranchesResult = BRANCHES,
  overrides: Parameters<typeof mount>[0] = {},
): void {
  workspaceGitBranches.mockResolvedValue(branchesResult);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mount(overrides);
}

// 【補足】アクション行（View Changes / History / Commit / Update Project など）の配線と、
// pull が未コミット変更で拒否されたときの解決パネル（stash / 破棄 / キャンセル）の振る舞いを検証する。
describe('BranchPickerPopover actions', () => {
  // 【補足】検証: worktree セッションでは、ブランチ一覧・ステータス取得が gitCwd と
  // 所有セッション ID 付きで呼ばれること（別作業ディレクトリの情報を誤って読まないため）。
  it('binds worktree branch queries to the owning session', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo/.qwen/worktrees/test',
      available: true,
      current: null,
      local: [],
      remote: [],
      tags: [],
      recent: [],
    });
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/repo/.qwen/worktrees/test',
      branch: 'worktree-test',
    });
    mount({
      gitCwd: '/repo/.qwen/worktrees/test',
      gitSessionId: 'session-1',
    });
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledWith(
      '/repo/.qwen/worktrees/test',
      'session-1',
    );
    expect(workspaceGit).toHaveBeenCalledWith({
      cwd: '/repo/.qwen/worktrees/test',
      sessionId: 'session-1',
    });
  });

  // 【補足】検証: worktree での checkout もセッション ID 付き・10 分（600_000ms）タイムアウトで呼ばれること。
  it('binds worktree checkout mutations to the owning session', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo/.qwen/worktrees/test',
      available: true,
      local: [{ name: 'main', isHead: false }],
      remote: [],
      tags: [],
      recent: [],
      head: 'worktree-test',
      detached: false,
    });
    mount({
      gitCwd: '/repo/.qwen/worktrees/test',
      gitSessionId: 'session-1',
    });
    await flush();

    clickButton('main');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenCalledWith(
      'main',
      '/repo/.qwen/worktrees/test',
      'session-1',
      undefined,
      600_000,
    );
  });

  // 【補足】検証: worktree での pull（Update Project）も gitCwd・セッション ID・タイムアウト付きで呼ばれること。
  it('binds worktree pull mutations and their timeout to the owning session', async () => {
    const gitCwd = '/repo/.qwen/worktrees/test';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    workspaceGitBranches.mockResolvedValue({
      ...BRANCHES,
      workspaceCwd: gitCwd,
    });
    workspaceGitPull.mockResolvedValue({ success: true, output: 'updated' });
    mount({ gitCwd, gitSessionId: 'session-1' });
    await flush();

    clickButton('Update Project');
    await flush();

    expect(workspaceGitPull).toHaveBeenCalledWith(
      undefined,
      gitCwd,
      'session-1',
      600_000,
    );
  });

  // 【補足】検証: 「View Changes」で onOpenDiff が呼ばれ、ポップオーバーが閉じる（onOpenChange(false)）こと。
  it('wires "View Changes" to onOpenDiff and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenDiff = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenDiff, onOpenChange });
    await flush();

    clickButton('View Changes');

    expect(onOpenDiff).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: 検索欄に「hist」と入力しても History アクション行が消えないこと。
  // （ネイティブの value setter を直接呼ぶのは、React が監視する値変更として input イベントを発火させるための定石）
  it('keeps the actions visible while the search matches "History"', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mount({ onOpenLog: vi.fn() });
    await flush();

    const search = document.body.querySelector(
      'input[type="text"], input:not([type])',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(search, 'hist');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      document.body.querySelector('[data-testid="branch-picker-history"]'),
    ).not.toBeNull();
  });

  // 【補足】検証: 「History」で onOpenLog が呼ばれ、ポップオーバーが閉じること。
  it('wires "History" to onOpenLog and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenLog = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenLog, onOpenChange });
    await flush();

    clickButton('History');

    expect(onOpenLog).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: 「Worktrees…」で onOpenWorktrees が呼ばれ、ポップオーバーが閉じること。
  it('wires "Worktrees…" to onOpenWorktrees and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenWorktrees = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenWorktrees, onOpenChange });
    await flush();

    clickButton('Worktrees…');

    expect(onOpenWorktrees).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: detached HEAD の worktree セッションでは「Create branch here」が表示され、
  // 入力したブランチ名が Enter で onCreateWorktreeBranch に渡されて閉じること。
  it('offers "Create branch here" for a detached worktree session and submits the name', async () => {
    const onCreateWorktreeBranch = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      {
        gitCwd: '/repo/.qwen/worktrees/task',
        gitSessionId: 'sess-1',
        onCreateWorktreeBranch,
        onOpenChange,
      },
    );
    await flush();

    clickButton('Create branch here');
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="branch-picker-create-branch-input"]',
    );
    expect(input).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'feat/from-detached');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(onCreateWorktreeBranch).toHaveBeenCalledWith('feat/from-detached');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: detached でない場合や、所有セッションがない場合は「Create branch here」を出さないこと。
  it('hides "Create branch here" without a detached worktree session', async () => {
    const onCreateWorktreeBranch = vi.fn().mockResolvedValue(undefined);
    // Attached (not detached) worktree session: no offer.
    // （detached ではなく）ブランチに乗っている worktree セッション: 提案しない。
    mountWithBranches(BRANCHES, {
      gitCwd: '/repo/.qwen/worktrees/task',
      gitSessionId: 'sess-1',
      onCreateWorktreeBranch,
    });
    await flush();
    expect(
      document.body.querySelector(
        '[data-testid="branch-picker-create-branch"]',
      ),
    ).toBeNull();

    // Detached but no owning session (workspace-level browse): no offer.
    // detached だが所有セッションがない（ワークスペース単位の閲覧）: 提案しない。
    act(() => root.unmount());
    container.remove();
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      { onCreateWorktreeBranch },
    );
    await flush();
    expect(
      document.body.querySelector(
        '[data-testid="branch-picker-create-branch"]',
      ),
    ).toBeNull();
    expect(onCreateWorktreeBranch).not.toHaveBeenCalled();
  });

  // 【補足】検証: 空白を含む不正なブランチ名は送信せず、エラーを表示すること。
  it('does not submit an invalid branch name', async () => {
    const onCreateWorktreeBranch = vi.fn().mockResolvedValue(undefined);
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      {
        gitCwd: '/repo/.qwen/worktrees/task',
        gitSessionId: 'sess-1',
        onCreateWorktreeBranch,
      },
    );
    await flush();

    clickButton('Create branch here');
    const input = document.querySelector<HTMLInputElement>(
      '[data-testid="branch-picker-create-branch-input"]',
    );
    expect(input).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'bad name');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(onCreateWorktreeBranch).not.toHaveBeenCalled();
    // The rejection must be visible, not a dead key.
    // 拒否は目に見えなければならない（Enter を押しても何も起きない、では困る）。
    expect(document.body.textContent).toContain('Invalid branch name');
  });

  // 【補足】検証: worktree セッションから「Hand off to local」で onHandoff('local') が呼ばれること。
  // worktree 側では「worktree へ移動」の注意ヒントは出ない。
  it('hands off to local from a worktree session', async () => {
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    mountWithBranches(
      { ...BRANCHES, detached: true, head: 'abc123' },
      {
        gitCwd: '/repo/.qwen/worktrees/task',
        gitSessionId: 'sess-1',
        onHandoff,
        onOpenChange,
      },
    );
    await flush();

    expect(moveToWorktreeHintPresent()).toBe(false);
    clickButton('Hand off to local');
    await flush();

    expect(onHandoff).toHaveBeenCalledWith('local');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: ローカルセッションでは「Move to worktree」が出て onHandoff('worktree') を呼ぶこと。
  it('offers moving a local session into a worktree', async () => {
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    mountWithBranches(BRANCHES, { onHandoff });
    await flush();

    expect(moveToWorktreeHintPresent()).toBe(true);
    clickButton('Move to worktree');
    await flush();

    expect(onHandoff).toHaveBeenCalledWith('worktree');
  });

  // 【補足】検証: onHandoff コールバックが渡されなければ引き継ぎ行自体を出さないこと。
  it('hides the handoff action without the callback', async () => {
    mountWithBranches(BRANCHES, { gitSessionId: 'sess-1' });
    await flush();
    expect(
      document.body.querySelector('[data-testid="branch-picker-handoff"]'),
    ).toBeNull();
  });

  // 【補足】検証: 「Commit」で onOpenCommit が呼ばれ、ポップオーバーが閉じること。
  it('wires "Commit" to onOpenCommit and closes', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    const onOpenCommit = vi.fn();
    const onOpenChange = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({ onOpenCommit, onOpenChange });
    await flush();

    clickButton('Commit');

    expect(onOpenCommit).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: pull が dirty（未コミット変更あり）で拒否されたら解決パネルが出て、
  // 「Stash Changes and Update」で { stash: true } 付きの pull が再実行され、成功後パネルが消えること。
  it('offers stash and discard when the pull hits a dirty tree', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({ success: true, output: 'ok' });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();

    expect(footerText()).toContain('Update blocked by uncommitted changes');
    clickButton('Stash Changes and Update');
    await flush();

    expect(workspaceGitPull).toHaveBeenLastCalledWith(
      { stash: true },
      undefined,
      600_000,
    );
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('ok');
  });

  // 【補足】検証: 破棄（force）は 2 段階確認。最初のクリックでは確認表示だけで、確定ボタンで初めて { force: true } の pull を送ること。
  it('requires confirmation before discarding changes for a pull', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({ success: true, output: 'ok' });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Discard Changes and Update');
    await flush();

    // The first click only reveals the confirmation; no destructive call yet.
    // 最初のクリックは確認を表示するだけで、まだ破壊的な呼び出しはしない。
    expect(workspaceGitPull).toHaveBeenCalledTimes(1);
    expect(footerText()).toContain('This cannot be undone');

    clickButton('Discard and Update');
    await flush();

    expect(workspaceGitPull).toHaveBeenLastCalledWith(
      { force: true },
      undefined,
      600_000,
    );
  });

  // 【補足】検証: stash 付き pull の実行中はパネルを表示したままボタンを無効化し、完了後に結果を表示すること。
  // （settle に resolve を捕まえておき、任意のタイミングで Promise を完了させる手法）
  it('keeps the panel mounted while its stash pull is in flight', async () => {
    let settle:
      | ((value: { success: boolean; output: string }) => void)
      | undefined;
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    const stashButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('Stash Changes and Update'));
    expect(stashButton).toBeTruthy();
    expect(stashButton?.disabled).toBe(true);

    await act(async () => {
      settle?.({ success: true, output: 'done' });
    });
    await flush();

    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('done');
  });

  // 【補足】検証: pull は成功したが stash の復元が衝突した場合、成功表示ではなく警告を出すこと。
  it('shows a warning instead of success when the stash restore conflicts', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).not.toContain('Updating 1..2');
  });

  // 【補足】検証: dirty 以外の理由（マージ中など）で拒否された場合は解決パネルではなくデーモンのメッセージを出すこと。
  it('shows the daemon message for a refused pull instead of the panel', async () => {
    workspaceGitPull.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'operation_in_progress',
          message: 'cannot update: a merge is in progress',
        },
        'POST /workspaces/:workspace/git/pull: operation_in_progress',
      ),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();

    expect(footerText()).toContain('cannot update: a merge is in progress');
    expect(footerText()).not.toContain('Stash Changes and Update');
  });

  // 【補足】検証: Cancel でパネルを閉じても追加の pull は走らないこと。
  it('dismisses the panel via Cancel without another pull', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Cancel');
    await flush();

    expect(workspaceGitPull).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).not.toContain('Update blocked by uncommitted changes');
  });

  // 【補足】検証: ポップオーバーを閉じて開き直すとパネルとブロック表示がリセットされること。
  it('resets the panel when the popover is reopened', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Stash Changes and Update');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).not.toContain('Stash Changes and Update');
    // The non-sticky blocked line is reset too, not just the panel.
    // 一時的な（sticky でない）「ブロックされた」行もリセットされる。パネルだけではない。
    expect(footerText()).not.toContain('Update blocked by uncommitted changes');
  });

  // 【補足】検証: 破棄確認から Cancel で戻ると pull せず、元の解決パネルに戻ること。
  it('backs out of the discard confirmation via Cancel without pulling', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Discard Changes and Update');
    await flush();
    expect(footerText()).toContain('This cannot be undone');

    clickButton('Cancel');
    await flush();

    expect(workspaceGitPull).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('This cannot be undone');
    expect(footerText()).toContain('Stash Changes and Update');
  });

  // 【補足】検証: パネル表示中に別操作（push）を実行するとパネルが消え、その結果が表示されること。
  it('clears the panel when a competing push runs, showing its outcome', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPush.mockResolvedValueOnce({
      success: true,
      output: 'pushed to origin',
    });
    // Triangular fixture: behind the tracking upstream (so a real pull can
    // fail with the 409 that raises the panel) while ahead of a *different*
    // push remote — real git counts both atoms against one ref when they
    // name the same destination, so only distinct refs can disagree.
    //
    // 日本語
    // 三角（triangular）構成のテストデータ: 追跡している upstream からは遅れている（だから実際の pull が
    // 409 で失敗してパネルが出うる）一方、*別の* push 先リモートよりは進んでいる。実際の git は、両方の値が
    // 同じ宛先を指す場合は 1 つの ref に対して数えるので、ref が異なる場合にしか食い違いは起きない。
    // 【補足】triangular workflow = fork 開発のように「pull 元（upstream）」と「push 先（origin）」が別のリポジトリになる構成。
    mountWithBranches({
      ...BRANCHES,
      local: [
        {
          ...BRANCHES.local[0],
          upstream: 'upstream/main',
          pushTarget: 'origin/main',
          pushAhead: 1,
          pushBehind: 0,
        },
      ],
    });
    await flush();

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Stash Changes and Update');

    clickButton('Push');
    await flush();

    expect(workspaceGitPush).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('pushed to origin');
  });

  // 【補足】検証: 有効な新ブランチを作成するとパネルが消えること。
  it('clears the panel when a valid new branch is created', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitCreateBranch.mockResolvedValueOnce(undefined);
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('New Branch');
    await flush();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Branch name"]',
    );
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      nativeSetter?.call(input, 'feature/ok');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(workspaceGitCreateBranch).toHaveBeenCalledWith(
      'feature/ok',
      undefined,
      undefined,
    );
    expect(footerText()).not.toContain('Stash Changes and Update');
  });

  // 【補足】検証: パネル表示中に別ブランチへ checkout するとパネルが消え、その結果（ここでは失敗メッセージ）が出ること。
  it('clears the panel when a competing checkout runs, showing its outcome', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new Error('checkout refused: local changes'),
    );
    workspaceGitBranches.mockResolvedValue({
      ...BRANCHES,
      local: [...BRANCHES.local, { name: 'dev', isHead: false }],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mount({});
    await flush();

    clickButton('Update Project');
    await flush();
    expect(footerText()).toContain('Stash Changes and Update');

    clickButton('dev');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenCalledWith(
      'dev',
      undefined,
      undefined,
      undefined,
      600_000,
    );
    expect(footerText()).not.toContain('Stash Changes and Update');
    expect(footerText()).toContain('checkout refused: local changes');
  });

  // 【補足】検証: 新ブランチ名が不正で送信されなかった場合は、パネルを残すこと（何も実行されていないため）。
  it('keeps the panel when a new-branch submit is rejected as invalid', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('New Branch');
    await flush();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Branch name"]',
    );
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      nativeSetter?.call(input, 'bad name');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(workspaceGitCreateBranch).not.toHaveBeenCalled();
    expect(footerText()).toContain('Stash Changes and Update');
  });

  // 【補足】検証: stash 復元衝突の警告（stash の SHA 付き）は、閉じて開き直しても残ること。
  // ユーザーの変更がどの stash にあるかを示す唯一の記録なので消してはいけない。
  it('keeps the restore warning, with the stash id, across a reopen', async () => {
    let settle:
      | ((value: {
          success: boolean;
          output: string;
          stashRestoreConflict?: boolean;
          stashSha?: string;
        }) => void)
      | undefined;
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    // The popover closes while the stash pull is still running.
    // stash 付き pull がまだ実行中のうちにポップオーバーが閉じる。
    mount({ open: false });
    await flush();
    await act(async () => {
      settle?.({
        success: true,
        output: 'Updating 1..2',
        stashRestoreConflict: true,
        stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
      });
    });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
  });

  // 【補足】検証: stash エントリを保持した（stashKept）という通知も警告として開き直し後に残ること。
  it('keeps a kept-entry notice, as a warning, across a reopen', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output:
        'Updating 1..2\nrestored; stash entry aaaa was kept because the stash changed while dropping it, and the displaced entry bbbb could not be stored back — recover it with: git stash store bbbb',
      stashKept: true,
      stashSha: 'aaaa',
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();

    expect(footerText()).toContain('recover it with: git stash store bbbb');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    // The notice is the only record of where the entries went; it must
    // survive the reopen reset like the conflict warning does.
    //
    // 日本語
    // この通知はエントリの行き先を示す唯一の記録なので、衝突警告と同じく開き直し時のリセットを生き延びなければならない。
    expect(footerText()).toContain('recover it with: git stash store bbbb');
  });

  // 【補足】検証: デーモンが破棄を非対応（force_unsupported）と返したら、説明を表示しつつパネル（stash のみ）を残すこと。
  it('keeps the panel with the daemon explanation when discarding is unsupported', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'force_unsupported',
          message: 'cannot discard changes: the workspace is a subdirectory',
        },
        'POST /workspaces/:workspace/git/pull: force_unsupported',
      ),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Discard Changes and Update');
    await flush();
    clickButton('Discard and Update');
    await flush();

    expect(workspaceGitPull).toHaveBeenLastCalledWith(
      { force: true },
      undefined,
      600_000,
    );
    expect(footerText()).toContain(
      'cannot discard changes: the workspace is a subdirectory',
    );
    expect(footerText()).toContain('Stash Changes and Update');
    // The daemon declared discarding impossible for this workspace; the
    // action is gone rather than looping the same refusal.
    //
    // 日本語
    // デーモンがこのワークスペースでは破棄できないと宣言したので、同じ拒否を繰り返さないよう破棄アクションは消える。
    expect(footerText()).not.toContain('Discard Changes and Update');
    expect(footerText()).not.toContain('Discard and Update');
  });

  // 【補足】検証: 不正なブランチ名では何も言わずに戻るのではなく「Invalid branch name」を表示すること。
  it('explains an invalid branch name instead of silently returning', async () => {
    workspaceGitBranches.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      local: [{ name: 'main', isHead: true }],
      remote: [],
      tags: [],
      recent: [],
      head: 'main',
      detached: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mount({});
    await flush();

    clickButton('New Branch');
    await flush();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Branch name"]',
    );
    expect(input).toBeTruthy();

    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      nativeSetter?.call(input, 'bad name');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(document.body.textContent).toContain('Invalid branch name');
    expect(workspaceGitCreateBranch).not.toHaveBeenCalled();
  });
});

// 【補足】checkout（ブランチ切り替え）が未コミット変更で拒否されたときの解決パネルを検証する。
// pull 版と同じ仕組みだが、文言（Switch）・引数（checkout の第 4 引数にオプション）・成功後の挙動が異なる。
describe('BranchPickerPopover checkout resolution panel', () => {
  // 'dev' is unambiguous for clickButton's substring match: the head
  // branch's upstream hint ('origin/main') contains 'main', which would
  // otherwise hit the Update Project row first.
  //
  // 日本語
  // 'dev' は clickButton の部分一致でも曖昧にならない名前。HEAD ブランチの upstream ヒント
  // （'origin/main'）は 'main' を含むため、'main' だと先に Update Project 行に当たってしまう。
  const CHECKOUT_BRANCHES: DaemonGitBranchesResult = {
    ...BRANCHES,
    local: [
      ...BRANCHES.local,
      {
        name: 'dev',
        isHead: false,
        ahead: 0,
        behind: 0,
        commitDate: 0,
        commitSubject: '',
      },
    ],
  };

  // 【補足】checkout が dirty で 409 拒否されたエラーを再現するヘルパー（pull 版の dirtyTreeError と対になる）。
  function checkoutDirtyError(): Error {
    return new DaemonHttpError(
      409,
      {
        error: 'dirty_working_tree',
        message: 'would be overwritten by checkout',
      },
      'POST /workspaces/:workspace/git/checkout: dirty_working_tree',
    );
  }

  // 【補足】検証: checkout が dirty で拒否されたら解決パネルが出て、stash 付きで再 checkout できること。
  it('offers stash and discard when the checkout hits a dirty tree', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
    });
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();

    expect(footerText()).toContain('Switch blocked by uncommitted changes');
    clickButton('Stash Changes and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      { stash: true },
      600_000,
    );
    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).toContain('Checked out dev');
  });

  // 【補足】検証: checkout の破棄（force）も 2 段階確認であること。
  it('requires confirmation before discarding changes for a checkout', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
    });
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch');
    await flush();

    // The first click only reveals the confirmation; no destructive call yet.
    // 最初のクリックは確認を表示するだけで、まだ破壊的な呼び出しはしない。
    expect(workspaceGitCheckout).toHaveBeenCalledTimes(1);
    expect(footerText()).toContain('This cannot be undone');

    clickButton('Discard and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      { force: true },
      600_000,
    );
  });

  // 【補足】検証: stash 付き checkout の実行中、押したボタンが無効化されスピナーが出ること。
  it('keeps the panel mounted while its stash checkout is in flight', async () => {
    let settle:
      | ((value: { branch: string; detached: boolean }) => void)
      | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    const stashButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('Stash Changes and Switch'));
    expect(stashButton).toBeTruthy();
    expect(stashButton?.disabled).toBe(true);
    // The spinner must sit on the clicked button: the busy key is the
    // checkout one, not the pull one.
    //
    // 日本語
    // スピナーはクリックしたボタン上に出なければならない。つまり busy キーは pull 用ではなく checkout 用であること。
    expect(stashButton?.querySelector('svg')?.getAttribute('class')).toContain(
      'spin',
    );

    await act(async () => {
      settle?.({ branch: 'dev', detached: false });
    });
    await flush();

    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).toContain('Checked out dev');
  });

  // 【補足】検証: 破棄確定ボタンで checkout 実行中は、その確定ボタンが busy（無効＋スピナー）になること。
  it('keeps the confirm button busy while its discard checkout is in flight', async () => {
    let settle:
      | ((value: { branch: string; detached: boolean }) => void)
      | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch…');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    const confirmButton = Array.from(
      document.body.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('Discard and Switch'));
    expect(confirmButton).toBeTruthy();
    expect(confirmButton?.disabled).toBe(true);
    // The busy key is the discard one: the spinner sits on the confirm
    // button, and the stash option is not the one in flight.
    //
    // 日本語
    // busy キーは破棄用のもの: スピナーは確定ボタン上にあり、実行中なのは stash の選択肢ではない。
    expect(
      confirmButton?.querySelector('svg')?.getAttribute('class'),
    ).toContain('spin');

    await act(async () => {
      settle?.({ branch: 'dev', detached: false });
    });
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      { force: true },
      600_000,
    );
  });

  // 【補足】検証: パネル表示中に別ブランチも拒否されたら、パネルの対象が新しいブランチに切り替わること。
  it('re-targets the standing panel to a second refused branch', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'staging',
      detached: false,
    });
    mountWithBranches({
      ...CHECKOUT_BRANCHES,
      local: [
        ...CHECKOUT_BRANCHES.local,
        {
          name: 'staging',
          isHead: false,
          ahead: 0,
          behind: 0,
          commitDate: 0,
          commitSubject: '',
        },
      ],
    });
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Switch blocked by uncommitted changes');

    // A second refused branch re-targets the panel instead of stacking a
    // new one or keeping the first ref.
    //
    // 日本語
    // 2 つ目に拒否されたブランチは、新しいパネルを積み重ねたり最初の ref を保持したりせず、パネルの対象を差し替える。
    clickButton('staging');
    await flush();
    expect(footerText()).toContain('Stash Changes and Switch');
    clickButton('Stash Changes and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'staging',
      undefined,
      undefined,
      { stash: true },
      600_000,
    );
  });

  // 【補足】検証: 開き直すと checkout の解決パネルが消えること。
  it('drops a standing checkout panel when the popover reopens', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Switch blocked by uncommitted changes');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    // The open reset drops the standing checkout panel: no resolution
    // buttons survive the reopen. (The whole reset block is load-bearing;
    // the individual discriminator setter is redundantly safe behind
    // setPullBlocked(false), so this pins the observable contract.)
    //
    // 日本語
    // 開き直し時のリセットが残っていた checkout パネルを消す: 解決ボタンは開き直し後に残らない。
    // （リセット処理のブロック全体が重要。個々の判別用 setter は setPullBlocked(false) の後ろにあり
    // 冗長に安全なので、ここでは外から観測できる契約（contract）を固定している。）
    expect(footerText()).not.toContain('Switch blocked by uncommitted changes');
    expect(footerText()).not.toContain('Stash Changes and Switch');
  });

  // 【補足】検証: checkout 失敗で変更が stash に残された（stashSha 付き）警告は開き直し後も残ること。
  it('keeps a failed checkout’s kept-stash warning across a reopen', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message:
            'checkout failed and your local changes could not be restored automatically; they are kept in stash entry a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
          stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    // The kept entry is the only record of the changes: a standing
    // warning, not a dismissible error.
    //
    // 日本語
    // 保持された stash エントリが変更の唯一の記録なので、閉じられるエラーではなく常駐する警告にする。
    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');
  });

  // 【補足】検証: checkout パネル表示中に通常の pull を始めたら checkout パネルが消えること。
  it('dismisses the checkout panel when a plain pull starts', async () => {
    let settle:
      | ((value: { success: boolean; output: string }) => void)
      | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitPull.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Stash Changes and Switch');

    clickButton('Update Project');
    await flush();

    // While the pull is in flight the footer must not keep offering the
    // checkout resolutions.
    //
    // 日本語
    // pull 実行中に、フッターが checkout の解決策を提示し続けてはならない。
    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).not.toContain('Switch blocked by uncommitted changes');

    await act(async () => {
      settle?.({ success: true, output: 'updated' });
    });
    await flush();
  });

  // 【補足】検証: worktree セッションでは checkout の解決（stash 再実行）も gitCwd とセッション ID 付きで呼ぶこと。
  it('binds the checkout resolution to the owning session', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
    });
    mountWithBranches(CHECKOUT_BRANCHES, {
      gitCwd: '/repo/.qwen/worktrees/test',
      gitSessionId: 'session-1',
    });
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      '/repo/.qwen/worktrees/test',
      'session-1',
      { stash: true },
      600_000,
    );
  });

  // 【補足】検証: checkout の破棄が非対応なら説明を出し、stash だけ残したパネルにすること。
  it('keeps the panel with the daemon detail when discard is unsupported', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'force_unsupported',
          message: 'cannot discard changes: the workspace is a subdirectory',
        },
        'POST /workspaces/:workspace/git/checkout: force_unsupported',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    expect(footerText()).toContain(
      'cannot discard changes: the workspace is a subdirectory',
    );
    // Stashing is still viable, so the panel stays with that option only.
    // stash はまだ有効なので、パネルはその選択肢だけで残る。
    expect(footerText()).toContain('Stash Changes and Switch');
    expect(footerText()).not.toContain('Discard Changes and Switch');
  });

  // 【補足】検証: 強制 checkout が（dirty 以外の理由で）拒否されたらデーモンのメッセージを表示すること。
  it('shows the daemon message when the forced checkout is refused', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message: 'cannot discard and switch: fatal: invalid reference',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    expect(footerText()).toContain('cannot discard and switch');
    expect(footerText()).not.toContain('Stash Changes and Switch');
  });

  // 【補足】検証: stash 付き切り替え成功時の「stash を保持した」警告は即座に表示され、開き直しても残ること。
  it('paints the kept-stash warning immediately and keeps it across a reopen', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    // A detached result (tag/SHA checkout): the warning must name the ref
    // the user clicked, not the resolved HEAD.
    //
    // 日本語
    // detached な結果（タグや SHA の checkout）: 警告は解決後の HEAD ではなく、ユーザーがクリックした ref を名指しすること。
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: '3f2a1b9',
      detached: true,
      stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    });
    const onOpenChange = vi.fn();
    mountWithBranches(CHECKOUT_BRANCHES, { onOpenChange });
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Stash Changes and Switch');
    await flush();

    // The picker stays open on a stash success: closing in the same update
    // would hide the only record of where the changes went.
    //
    // 日本語
    // stash 成功時はピッカーを開いたままにする。同じ更新で閉じると、変更の行き先を示す唯一の記録が隠れてしまう。
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(footerText()).toContain('Switched to dev');
    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');
  });

  // 【補足】検証: stash 成功でピッカーが開いたままの場合、ブランチ一覧とステータスの両方を再取得し、
  // 画面（ヒントと行）に反映すること。古い dirty 表示が残ると利用者を誤誘導するため。
  it('re-reads the listing and status after a stash success keeps the picker open', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockResolvedValueOnce({
      branch: 'dev',
      detached: false,
      stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    });
    // Every read up to the stash click answers the dirty pre-stash tree
    // (the mount read AND the dirty refusal's catch refresh); only the
    // post-switch reads answer clean.
    //
    // 日本語
    // stash クリックまでの読み取り（マウント時の読み取りと、dirty 拒否の catch での再読み取り）は
    // すべて stash 前の dirty なツリーを返す。切り替え後の読み取りだけがクリーンを返す。
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValue(status({ branch: 'dev', computedAt: 3 }));
    const onBranchChanged = vi.fn();
    mountWithBranches(CHECKOUT_BRANCHES, {
      status: status({ unstaged: 2 }),
      onBranchChanged,
    });
    await flush();

    // The open picker reports the pre-stash dirt before the action (the
    // behind-upstream pull hint names the uncommitted changes).
    //
    // 日本語
    // 開いているピッカーは、操作前に stash 前の dirty 状態を表示している
    // （upstream より遅れているときの pull ヒントが未コミット変更に言及する）。
    expect(footerText()).toContain('↓1 · uncommitted changes');

    clickButton('dev');
    await flush();
    // The dirty refusal's catch already refreshed both halves against the
    // still-dirty reads: the baselines sit AFTER it, so only the stash
    // success's own refresh can satisfy them.
    //
    // 日本語
    // dirty 拒否の catch はすでにまだ dirty な読み取りで両方を再取得済み。基準値はその「後」に取るので、
    // これを満たせるのは stash 成功自身の再取得だけになる。
    expect(footerText()).toContain('↓1 · uncommitted changes');
    const listingReadsBefore = workspaceGitBranches.mock.calls.length;
    const statusReadsBefore = workspaceGit.mock.calls.length;
    // A genuinely post-switch listing (head dev, behind origin/dev): only
    // this fixture can produce the '↓1 · origin/dev' hint, so dropping the
    // listing response reds the test even though the request was issued.
    // The behind-upstream head also keeps the dirty-status hint reachable:
    // a stale dirty snapshot would read '↓1 · uncommitted changes'.
    //
    // 日本語
    // 本当に切り替え後の一覧（HEAD が dev、origin/dev より 1 遅れ）: '↓1 · origin/dev' ヒントを
    // 作れるのはこのデータだけなので、要求は出したが応答を捨てる実装ならテストが赤になる。
    // upstream より遅れている HEAD は dirty ステータス用のヒントも出しうる状態を保つ:
    // 古い dirty スナップショットなら '↓1 · uncommitted changes' と表示されるはず。
    workspaceGitBranches.mockResolvedValue({
      ...CHECKOUT_BRANCHES,
      local: [
        {
          name: 'dev',
          isHead: true,
          upstream: 'origin/dev',
          ahead: 0,
          behind: 1,
          pushTarget: 'origin/dev',
          pushAhead: 0,
          pushBehind: 1,
          commitDate: 0,
          commitSubject: '',
        },
      ],
      head: 'dev',
    });

    clickButton('Stash Changes and Switch');
    await flush();

    // A stash success must re-read AND apply BOTH halves: the hints must
    // not keep reporting uncommitted changes for a now-clean tree, and
    // the rows must follow the post-switch listing.
    //
    // 日本語
    // stash 成功時は両方を再取得し「かつ」反映しなければならない: クリーンになったツリーについて
    // 未コミット変更を報告し続けてはならず、行は切り替え後の一覧に従わなければならない。
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(
      listingReadsBefore,
    );
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusReadsBefore);
    expect(footerText()).toContain('↓1 · origin/dev');
    expect(footerText()).not.toContain('uncommitted changes');
    // The one success path that keeps the picker open still notifies the
    // owner that the branch changed.
    //
    // 日本語
    // ピッカーを開いたままにする唯一の成功経路でも、ブランチが変わったことを所有者（親コンポーネント）に通知する。
    expect(onBranchChanged).toHaveBeenCalled();
  });

  // 【補足】検証: 解決操作が失敗しても stash を残して切り替え自体は進んだ場合、一覧とステータスを再取得して反映すること。
  it('re-reads the listing and status after a failed resolution that kept the entry', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message:
            'switched, but the checkout reported a failure; your local changes are kept in stash entry a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
          stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    // The mount read AND the dirty refusal's catch refresh both answer
    // dirty; only the failure-path refresh answers the clean post-switch
    // tree, so the hint transition witnesses that the refreshed STATUS
    // was applied, not just requested (a single dirty seed would be
    // consumed by the catch refresh, leaving the hint clean too early).
    //
    // 日本語
    // マウント時の読み取りと dirty 拒否の catch での再読み取りはどちらも dirty を返す。失敗経路の再取得だけが
    // 切り替え後のクリーンなツリーを返すので、ヒントの変化は再取得したステータスが「要求された」だけでなく
    // 「反映された」ことの証拠になる（dirty の初期値が 1 つだけだと catch の再取得で消費され、ヒントが早すぎる段階でクリーンになってしまう）。
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValueOnce(status({ unstaged: 2, computedAt: 2 }));
    workspaceGit.mockResolvedValue(status({ branch: 'dev', computedAt: 3 }));
    mountWithBranches(CHECKOUT_BRANCHES, {
      status: status({ unstaged: 2 }),
    });
    await flush();

    clickButton('dev');
    await flush();
    // Still dirty after the catch refresh: the clean hint below can only
    // come from the failure-path refresh.
    //
    // 日本語
    // catch の再取得後もまだ dirty: 下のクリーンなヒントは失敗経路の再取得からしか来ない。
    expect(footerText()).toContain('↓1 · uncommitted changes');
    const listingReadsBefore = workspaceGitBranches.mock.calls.length;
    const statusReadsBefore = workspaceGit.mock.calls.length;
    // Only the post-switch listing can produce the '↓1 · origin/dev' hint.
    // '↓1 · origin/dev' ヒントを作れるのは切り替え後の一覧だけ。
    workspaceGitBranches.mockResolvedValue({
      ...CHECKOUT_BRANCHES,
      local: [
        {
          name: 'dev',
          isHead: true,
          upstream: 'origin/dev',
          ahead: 0,
          behind: 1,
          pushTarget: 'origin/dev',
          pushAhead: 0,
          pushBehind: 1,
          commitDate: 0,
          commitSubject: '',
        },
      ],
      head: 'dev',
    });
    clickButton('Stash Changes and Switch');
    await flush();

    // The switch completed and kept the entry: the tree moved, so the
    // open picker must re-read AND apply both halves even though the
    // request failed.
    //
    // 日本語
    // 切り替えは完了しエントリを保持した: ツリーは変わったので、要求が失敗扱いでも
    // 開いているピッカーは両方を再取得し反映しなければならない。
    expect(footerText()).toContain('kept in stash entry a1b2c3d4e5f6');
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(
      listingReadsBefore,
    );
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusReadsBefore);
    expect(footerText()).toContain('↓1 · origin/dev');
    expect(footerText()).not.toContain('uncommitted changes');
  });

  // 【補足】検証: 保持エントリなし（stashSha なし）の checkout 失敗は、開き直すと消えること。
  it('drops a checkout failure without a kept entry on reopen', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message: 'cannot discard and switch: fatal: invalid reference',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Discard Changes and Switch…');
    await flush();
    clickButton('Discard and Switch');
    await flush();
    expect(footerText()).toContain('cannot discard and switch');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();

    // The error side of the kept-stash split: a failure WITHOUT stashSha
    // is a dismissible error, not a sticky warning — it must not survive
    // the reopen (only the kept-entry warning does).
    //
    // 日本語
    // 保持 stash の区別のエラー側: stashSha のない失敗は閉じられるエラーであり、常駐警告ではない。
    // 開き直しを生き延びてはならない（生き延びるのは保持エントリの警告だけ）。
    expect(footerText()).not.toContain('cannot discard and switch');
  });

  // 【補足】検証: 失敗経路の再取得が終わらない間も、ピッカーは操作可能（busy 解除済み）であること。
  it('keeps the picker usable while the failure-path refresh is in flight', async () => {
    let settleListing: ((value: DaemonGitBranchesResult) => void) | undefined;
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitCheckout.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'checkout_failed',
          message: 'cannot discard and switch: fatal: invalid reference',
        },
        'POST /workspaces/:workspace/git/checkout: checkout_failed',
      ),
    );
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    // Arm a PENDING listing read for the failure-path refresh only (the
    // mount and dirty-catch reads already consumed the default mock).
    //
    // 日本語
    // 失敗経路の再取得用にだけ、保留中（PENDING）の一覧読み取りを仕込む
    // （マウント時と dirty の catch の読み取りはすでに既定のモックを消費済み）。
    workspaceGitBranches.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleListing = resolve;
        }),
    );
    clickButton('Discard Changes and Switch…');
    await flush();
    clickButton('Discard and Switch');
    await flush();

    // The catch does not await the refresh: busyAction is released, so a
    // competing plain checkout starts even while the listing read hangs.
    // ('dev', not 'main': the Update Project row's 'origin/main' hint
    // would substring-match a 'main' click.)
    //
    // 日本語
    // catch は再取得を await しない: busyAction は解放されるので、一覧読み取りが止まったままでも
    // 競合する通常の checkout が開始できる。
    // （'main' ではなく 'dev' を使う: Update Project 行の 'origin/main' ヒントに 'main' のクリックが部分一致してしまうため。）
    clickButton('dev');
    await flush();
    expect(workspaceGitCheckout).toHaveBeenCalledTimes(3);

    await act(async () => {
      settleListing?.(CHECKOUT_BRANCHES);
    });
    await flush();
  });

  // 【補足】検証: 通常の checkout 成功ではピッカーが閉じること（stash 成功時とは逆）。
  it('closes the picker after a plain checkout succeeds', async () => {
    const onOpenChange = vi.fn();
    mountWithBranches(CHECKOUT_BRANCHES, { onOpenChange });
    await flush();

    clickButton('dev');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenLastCalledWith(
      'dev',
      undefined,
      undefined,
      undefined,
      600_000,
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: checkout パネル表示中に pull がブロックされたら、パネルの文言が pull 用（Update）に切り替わること。
  it('switches the panel back to pull wording when a pull is blocked', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    expect(footerText()).toContain('Switch blocked by uncommitted changes');

    clickButton('Update Project');
    await flush();

    expect(footerText()).toContain('Update blocked by uncommitted changes');
    expect(footerText()).toContain('Stash Changes and Update');
    expect(footerText()).not.toContain('Stash Changes and Switch');
  });

  // 【補足】検証: Cancel で checkout パネルを閉じても追加の checkout は走らないこと。
  it('dismisses the checkout panel via Cancel without another checkout', async () => {
    workspaceGitCheckout.mockRejectedValueOnce(checkoutDirtyError());
    mountWithBranches(CHECKOUT_BRANCHES);
    await flush();

    clickButton('dev');
    await flush();
    clickButton('Cancel');
    await flush();

    expect(workspaceGitCheckout).toHaveBeenCalledTimes(1);
    expect(footerText()).not.toContain('Stash Changes and Switch');
    expect(footerText()).not.toContain('Switch blocked by uncommitted changes');
  });
});

// Identity translator: hints assert on keys / interpolated vars, not copy.
// 恒等（identity）翻訳関数: ヒントの検証は表示文言ではなくキーと埋め込み変数に対して行う。
// 【補足】文言変更でテストが壊れないよう、t('key', vars) をそのまま 'key:{"vars"}' 文字列にする。
const tKey = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

// 【補足】HEAD ブランチ 1 件だけの一覧を作るテストデータ生成関数（head で一部上書き可）。
function branches(
  head: Partial<DaemonGitBranchesResult['local'][number]> = {},
  detached = false,
): DaemonGitBranchesResult {
  return {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    local: [
      {
        name: 'main',
        isHead: true,
        ahead: 0,
        behind: 0,
        commitDate: 0,
        commitSubject: '',
        ...head,
      },
    ],
    remote: [],
    tags: [],
    recent: [],
    head: 'main',
    detached,
  };
}

// 【補足】クリーンな v2 ステータスを作るテストデータ生成関数（over で上書き可）。
function status(
  over: Partial<DaemonWorkspaceGitStatus> = {},
): DaemonWorkspaceGitStatus {
  return {
    v: 2,
    workspaceCwd: '/repo',
    branch: 'main',
    computedAt: 1,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ...over,
  };
}

// 【補足】純粋関数 deriveActionHints の単体テスト。ブランチ一覧（listing）とステータス（status）から、
// pull / push / commit 各行に出すヒント文言（キー）・トーン（warn/dim 等）・無効化（disabled）を計算する。
// UI を描画せず入力→出力だけを検証するので、分岐条件を細かく網羅している。
describe('deriveActionHints', () => {
  // 【補足】検証: upstream を追跡し同期済みでクリーンなら、3 行とも「やることなし」として薄く（dim）表示されること。
  it('dims pull/push/commit when tracking upstream, in sync, and clean', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      status(),
    );
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.upToDate',
      tone: 'muted',
    });
    expect(h.pullDisabled).toBe(false);
    expect(h.push).toEqual({
      text: 'branchPicker.hint.nothingToPush',
      tone: 'muted',
    });
    expect(h.pushDisabled).toBe(false);
    expect(h.commit).toEqual({
      text: 'branchPicker.hint.noChanges',
      tone: 'muted',
    });
  });

  // 【補足】検証: push 先より遅れている場合、push 行は警告を出すが無効化はしないこと。
  it('warns on push, without disabling, when behind the destination', () => {
    // The counts are a last-fetch snapshot and remote acceptance is not
    // locally decidable (refspecs, forcing refspecs, staleness), so the row
    // warns and stays clickable — git answers authoritatively on click.
    //
    // 日本語
    // 件数は最後の fetch 時点のスナップショットであり、リモートが受け入れるかはローカルでは
    // 判断できない（refspec、強制 refspec、情報の古さ）。そのため行は警告にとどめてクリック可能のままにし、
    // クリック時に git が確定的な答えを返す。
    const h = deriveActionHints(
      tKey,
      branches({
        upstream: 'origin/main',
        behind: 3,
        pushTarget: 'origin/main',
        pushBehind: 3,
      }),
      status(),
    );
    expect(h.pull).toEqual({ text: '↓3 · origin/main', tone: 'info' });
    expect(h.pullDisabled).toBe(false);
    expect(h.push).toEqual({ text: '↓3', tone: 'warning' });
    expect(h.pushDisabled).toBe(false);
  });

  // 【補足】検証: 遅れていて未コミット変更があるとき、pull 行に警告が出ること。
  it('warns on pull when behind with uncommitted changes', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', behind: 2 }),
      status({ unstaged: 1 }),
    );
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.behindDirty:{"count":2}',
      tone: 'warning',
    });
    expect(h.pullDisabled).toBe(false);
  });

  // 【補足】検証: upstream がないと pull は無効化され、push 行は「push 時に upstream を設定する」と表示すること。
  it('disables pull without upstream and says push will set one', () => {
    const h = deriveActionHints(tKey, branches({ ahead: 1 }), status());
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.noUpstream',
      tone: 'muted',
    });
    expect(h.pullDisabled).toBe(true);
    expect(h.push).toEqual({
      text: 'branchPicker.hint.setsUpstream',
      tone: 'info',
    });
    expect(h.pushDisabled).toBe(false);
  });

  // 【補足】検証: upstream が消えた（gone）場合は upstream なしと同様に扱い、pull 行には専用の文言を出すこと。
  it('treats a gone upstream like no upstream, with its own copy on pull', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/feat', upstreamGone: true, ahead: 0 }),
      status({ hasUpstream: true }),
    );
    expect(h.pull).toEqual({
      text: 'branchPicker.hint.upstreamGone',
      tone: 'muted',
    });
    expect(h.pullDisabled).toBe(true);
    expect(h.push).toEqual({
      text: 'branchPicker.hint.setsUpstream',
      tone: 'info',
    });
    expect(h.pushDisabled).toBe(false);
  });

  // 【補足】検証: push 先（pushTarget）と upstream が異なる場合、push のヒントは upstream ではなく push 先で判断すること。
  it('reasons about the push target, not the upstream, when they differ', () => {
    // Triangular (fork) workflow: behind the tracking upstream, ahead of the
    // push remote — `git push` fast-forwards origin and succeeds.
    //
    // 日本語
    // 三角（fork）ワークフロー: 追跡 upstream より遅れていて、push 先リモートより進んでいる。
    // git push は origin を早送り（fast-forward）するので成功する。
    const triangular = branches({
      upstream: 'upstream/main',
      behind: 3,
      pushTarget: 'origin/main',
      pushAhead: 2,
      pushBehind: 0,
    });
    const h = deriveActionHints(tKey, triangular, status());
    expect(h.pull).toEqual({ text: '↓3 · upstream/main', tone: 'info' });
    expect(h.push).toEqual({ text: '↑2', tone: 'info' });
    expect(h.pushDisabled).toBe(false);

    // Diverged from the push target itself: warning with push-side counts,
    // still clickable.
    //
    // 日本語
    // push 先そのものと分岐（diverged）している: push 側の件数で警告し、クリック可能のまま。
    const diverged = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        behind: 0,
        pushTarget: 'origin/main',
        pushAhead: 1,
        pushBehind: 1,
      }),
      status(),
    );
    expect(diverged.push).toEqual({
      text: 'branchPicker.hint.aheadBehind:{"ahead":1,"behind":1}',
      tone: 'warning',
    });
    expect(diverged.pushDisabled).toBe(false);

    // Push side known and behind while the upstream is gone: the push-side
    // warning shows even though `hasUpstream` is false.
    //
    // 日本語
    // upstream が消えていても push 側が判明していて遅れている場合: hasUpstream が false でも push 側の警告を表示する。
    const goneUpstream = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        upstreamGone: true,
        pushTarget: 'origin/main',
        pushAhead: 0,
        pushBehind: 1,
      }),
      status(),
    );
    expect(goneUpstream.push).toEqual({ text: '↓1', tone: 'warning' });
    expect(goneUpstream.pushDisabled).toBe(false);

    // Gone upstream with a resolved, in-sync destination: the destination
    // rules on its own, so this is "Nothing to push" and not the no-upstream
    // branch's "Sets upstream on push".
    //
    // 日本語
    // upstream は消えたが、push 先が解決済みで同期している: push 先だけで判断できるので
    // 「Nothing to push」になり、upstream なしの分岐の「Sets upstream on push」にはならない。
    const goneInSync = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        upstreamGone: true,
        pushTarget: 'origin/main',
        pushAhead: 0,
        pushBehind: 0,
      }),
      status(),
    );
    expect(goneInSync.push).toEqual({
      text: 'branchPicker.hint.nothingToPush',
      tone: 'muted',
    });
  });

  // 【補足】検証: upstream は生きているが git が push 先を示さない場合、push 行には何も表示しないこと。
  it('says nothing on push when git names no destination for a live upstream', () => {
    // The shapes core reports as `upstream` set with no `pushTarget`:
    // `push.default=simple` in a triangular repo, a `remote.<name>.push`
    // refspec (Gerrit), an upstream whose name the branch does not match,
    // and `push.default=nothing`. Git refuses some of those pushes outright
    // and routes others where the listing cannot follow, so the row carries
    // no hint and stays enabled rather than dress a pull-side count as a
    // push-side one.
    //
    // 日本語
    // core が「upstream はあるが pushTarget なし」と報告する形: 三角構成での push.default=simple、
    // remote.<name>.push の refspec（Gerrit）、ブランチ名が一致しない upstream、push.default=nothing。
    // git はこれらの push の一部をそもそも拒否し、他は一覧では追えない場所へ送る。そのため行はヒントを持たず
    // 有効のままにし、pull 側の件数を push 側のものに見せかけることはしない。
    const triangular = deriveActionHints(
      tKey,
      branches({ upstream: 'upstream/main', behind: 3 }),
      status(),
    );
    expect(triangular.push).toBeUndefined();
    expect(triangular.pushDisabled).toBe(false);

    const nameMismatch = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/bar', ahead: 1 }),
      status(),
    );
    expect(nameMismatch.push).toBeUndefined();
    expect(nameMismatch.pushDisabled).toBe(false);
  });

  // 【補足】検証: リモートに push 先 ref がない場合は「ブランチ作成」と表示し、決して「Nothing to push」としないこと。
  it('labels a missing push ref as branch creation, never "Nothing to push"', () => {
    const h = deriveActionHints(
      tKey,
      branches({
        upstream: 'upstream/main',
        behind: 2,
        pushTarget: 'origin/feat',
        pushGone: true,
      }),
      status(),
    );
    expect(h.push).toEqual({
      text: 'branchPicker.hint.createsPushBranch:{"target":"origin/feat"}',
      tone: 'info',
    });
    expect(h.pushDisabled).toBe(false);
  });

  // 【補足】検証: push 行に進んでいる件数（ahead）を表示し、同時に遅れてもいれば警告すること。
  it('shows ahead count on push and warns when also behind', () => {
    const ahead = deriveActionHints(
      tKey,
      branches({
        upstream: 'origin/main',
        ahead: 2,
        pushTarget: 'origin/main',
        pushAhead: 2,
        pushBehind: 0,
      }),
      status(),
    );
    expect(ahead.push).toEqual({ text: '↑2', tone: 'info' });
    // Only a detached HEAD is locally provable, so this stays clickable.
    // ローカルで証明できるのは detached HEAD だけなので、この行はクリック可能のまま。
    expect(ahead.pushDisabled).toBe(false);

    const diverged = deriveActionHints(
      tKey,
      branches({
        upstream: 'origin/main',
        ahead: 2,
        behind: 1,
        pushTarget: 'origin/main',
        pushAhead: 2,
        pushBehind: 1,
      }),
      status(),
    );
    expect(diverged.push).toEqual({
      text: 'branchPicker.hint.aheadBehind:{"ahead":2,"behind":1}',
      tone: 'warning',
    });
    expect(diverged.pushDisabled).toBe(false);
  });

  // 【補足】検証: commit ヒントは変更を（ファイル数でなく）エントリ数で数え、未追跡（untracked）を別途明示すること。
  it('counts changes (entries, not files) for commit and calls out untracked ones', () => {
    expect(
      deriveActionHints(
        tKey,
        branches({ upstream: 'origin/main' }),
        status({ staged: 1, unstaged: 2 }),
      ).commit,
    ).toEqual({
      text: 'branchPicker.hint.changes:{"count":3}',
      tone: 'info',
    });
    expect(
      deriveActionHints(
        tKey,
        branches({ upstream: 'origin/main' }),
        status({ staged: 1, unstaged: 2, untracked: 2 }),
      ).commit,
    ).toEqual({
      text: 'branchPicker.hint.changesUntracked:{"count":5,"untracked":2}',
      tone: 'info',
    });
    // A partially staged file (porcelain `MM`) is one file but two entries;
    // the copy must not call it "2 files".
    //
    // 日本語
    // 部分的にステージされたファイル（porcelain の MM）は 1 ファイルだが 2 エントリになる。文言で「2 files」と呼んではならない。
    expect(
      deriveActionHints(
        tKey,
        branches({ upstream: 'origin/main' }),
        status({ staged: 1, unstaged: 1 }),
      ).commit?.text,
    ).toBe('branchPicker.hint.changes:{"count":2}');
  });

  // 【補足】検証: 進行中の操作（merge/rebase 等）や衝突中は pull をブロックし、push は警告のみにすること。
  it('blocks pull during an in-progress operation or conflicts but only warns on push', () => {
    // `git pull` refuses both states; `git push` does not consult the index,
    // so the push row stays clickable with the same warning.
    //
    // 日本語
    // git pull はどちらの状態も拒否する。git push はインデックスを参照しないので、push 行は同じ警告付きでクリック可能のまま。
    const op = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', behind: 1 }),
      status({ operation: 'merge' }),
    );
    expect(op.pull).toEqual({ text: 'git.operation.merge', tone: 'warning' });
    expect(op.pullDisabled).toBe(true);
    expect(op.push).toEqual({ text: 'git.operation.merge', tone: 'warning' });
    // behind > 0, but mid-operation the behind count is in flux (the merge
    // being concluded is what resolves it), so the row only warns.
    //
    // 日本語
    // behind > 0 だが、操作の途中では遅れ件数が流動的（完了させようとしているマージがそれを解消する）なので、行は警告だけにする。
    expect(op.pushDisabled).toBe(false);

    const conflict = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main' }),
      status({ conflicted: 2 }),
    );
    expect(conflict.pull).toEqual({
      text: 'git.conflicted:{"count":2}',
      tone: 'warning',
    });
    expect(conflict.pullDisabled).toBe(true);
    expect(conflict.pushDisabled).toBe(false);
    // Conflicted entries still count as uncommitted work for the commit hint.
    // 衝突中のエントリも、commit ヒントでは未コミットの作業として数える。
    expect(conflict.commit?.text).toBe('branchPicker.hint.changes:{"count":2}');
  });

  // 【補足】検証: detached HEAD では pull/push 両方をブロックし、進行中の操作があればその名前を出すこと。
  it('blocks both pull and push on a detached HEAD, naming the operation when there is one', () => {
    const detached = deriveActionHints(tKey, branches({}, true), status());
    expect(detached.pull).toEqual({ text: 'git.detached', tone: 'warning' });
    expect(detached.pullDisabled).toBe(true);
    expect(detached.push).toEqual({ text: 'git.detached', tone: 'warning' });
    expect(detached.pushDisabled).toBe(true);

    // A rebase detaches HEAD: push is blocked for that reason, but the row
    // says "Rebasing" since that is what the user is in the middle of.
    //
    // 日本語
    // rebase は HEAD を detached にする: push はその理由でブロックされるが、行の表示は
    // ユーザーが実際に行っている途中の操作である「Rebasing」とする。
    const rebase = deriveActionHints(
      tKey,
      branches({}, true),
      status({ operation: 'rebase', detached: true }),
    );
    expect(rebase.push).toEqual({
      text: 'git.operation.rebase',
      tone: 'warning',
    });
    expect(rebase.pushDisabled).toBe(true);
    expect(rebase.pullDisabled).toBe(true);
  });

  // 【補足】検証: ahead/behind は、ポーリングされたステータスより新しく取得したブランチ一覧を優先すること。
  it('prefers the freshly fetched branch listing over the polled status for ahead/behind', () => {
    const h = deriveActionHints(
      tKey,
      branches({ upstream: 'origin/main', behind: 0 }),
      status({ hasUpstream: true, behind: 4 }),
    );
    expect(h.pull?.text).toBe('branchPicker.hint.upToDate');
  });

  // 【補足】検証: 一覧に HEAD のエントリがなければ ahead/behind はステータスにフォールバックすること。
  it('falls back to status for ahead/behind when the listing has no head entry', () => {
    const noHead: DaemonGitBranchesResult = { ...branches(), local: [] };
    const h = deriveActionHints(
      tKey,
      noHead,
      status({ hasUpstream: true, behind: 4 }),
    );
    expect(h.pull?.text).toBe('↓4');
    // No listing entry means no push-side atoms either, so the status
    // counters are all there is: the row must not go silent here.
    //
    // 日本語
    // 一覧のエントリがない＝push 側の値もないので、ステータスのカウンタだけが頼り。ここで行が無言になってはならない。
    expect(h.push).toEqual({ text: '↓4', tone: 'warning' });
  });

  // 【補足】検証: 一覧もステータスも不明ならヒントを一切出さないこと。
  it('shows no hints at all when neither source is known', () => {
    const noHead: DaemonGitBranchesResult = { ...branches(), local: [] };
    const h = deriveActionHints(tKey, noHead, undefined);
    expect(h).toEqual({ pullDisabled: false, pushDisabled: false });
  });

  // 【補足】検証: ツリー集計を持たない v1 ステータスでは commit ヒントを省略すること。
  it('omits the commit hint on a v1 status without a computed tree summary', () => {
    const h = deriveActionHints(tKey, branches({ upstream: 'origin/main' }), {
      v: 1,
      workspaceCwd: '/repo',
      branch: 'main',
    });
    expect(h.commit).toBeUndefined();
    expect(h.pull?.text).toBe('branchPicker.hint.upToDate');
  });
});

// 【補足】deriveActionHints の結果が実際の UI（各行のヒント表示・無効化・dim クラス）に反映されるか、
// およびポップオーバー自身のステータス取得（開いたときの fetch）と props の status の優先順位を検証する。
describe('BranchPickerPopover action hints', () => {
  function setup(): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }

  // 【補足】検証: ヒントがアクション横に描画され、upstream なしなら pull が無効になること。
  it('renders hints beside the actions and disables pull without upstream', async () => {
    workspaceGitBranches.mockResolvedValue(branches({ ahead: 1 }));
    setup();
    mount({ onOpenCommit: vi.fn(), status: status({ unstaged: 2 }) });
    await flush();

    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    expect(pull?.disabled).toBe(true);
    expect(pull?.textContent).toContain('No upstream');

    // The pull row is dimmed, not just disabled: both the class hook the
    // stylesheet keys on and the tone attribute must be present.
    //
    // 日本語
    // pull 行は無効化されるだけでなく薄く表示される: スタイルシートが参照するクラスと、トーン属性の両方が必要。
    expect(pull?.className).toMatch(/actionItemMuted/);
    expect(
      pull
        ?.querySelector('[data-testid="branch-picker-action-hint"]')
        ?.getAttribute('data-tone'),
    ).toBe('muted');

    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.disabled).toBe(false);
    expect(commit?.textContent).toContain('2 changes');
    expect(commit?.className).not.toMatch(/actionItemMuted/);

    const push = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-push"]',
    );
    expect(push?.disabled).toBe(false);
    expect(push?.textContent).toContain('Sets upstream on push');
    expect(push?.className).not.toMatch(/actionItemMuted/);
  });

  // 【補足】検証: 同期済みクリーンなツリーでは全行が dim になること。
  it('dims every row on an in-sync clean tree', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
    );
    setup();
    mount({ onOpenCommit: vi.fn(), status: status() });
    await flush();

    for (const id of [
      'branch-picker-pull',
      'branch-picker-commit',
      'branch-picker-push',
    ]) {
      const btn = document.body.querySelector<HTMLButtonElement>(
        `[data-testid="${id}"]`,
      );
      expect(btn?.disabled).toBe(false);
      expect(btn?.className).toMatch(/actionItemMuted/);
    }
  });

  // 【補足】検証: 部分ステージのファイルは「ファイル」ではなく「変更」として表現されること。
  it('words a partially staged file as changes, not files', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    setup();
    mount({
      onOpenCommit: vi.fn(),
      status: status({ staged: 1, unstaged: 1 }),
    });
    await flush();

    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.textContent).toContain('2 changes');
    expect(commit?.textContent).not.toContain('files');
  });

  // 【補足】検証: 遅れていて未コミット変更があるとき pull 行は警告を出すが有効のままであること。
  it('warns on pull when behind with uncommitted changes and keeps it enabled', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', behind: 3 }),
    );
    setup();
    mount({ status: status({ untracked: 1 }) });
    await flush();

    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    expect(pull?.disabled).toBe(false);
    const hint = pull?.querySelector(
      '[data-testid="branch-picker-action-hint"]',
    );
    expect(hint?.getAttribute('data-tone')).toBe('warning');
    expect(hint?.textContent).toBe('↓3 · uncommitted changes');
  });

  // 【補足】検証: rebase 中（detached HEAD）は pull と push の両方が無効になること。
  it('disables pull and push while a rebase (detached HEAD) is in progress', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', behind: 1 }, true),
    );
    setup();
    mount({
      status: status({ operation: 'rebase', detached: true, conflicted: 1 }),
    });
    await flush();

    for (const id of ['branch-picker-pull', 'branch-picker-push']) {
      const btn = document.body.querySelector<HTMLButtonElement>(
        `[data-testid="${id}"]`,
      );
      expect(btn?.disabled).toBe(true);
      expect(btn?.textContent).toContain('Rebasing');
    }
  });

  // 【補足】検証: 遅れている・分岐している push 行は警告するがクリック可能であること。
  it('warns on a behind or diverged push row but keeps it clickable', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({
        upstream: 'origin/main',
        ahead: 1,
        behind: 2,
        pushTarget: 'origin/main',
        pushAhead: 1,
        pushBehind: 2,
      }),
    );
    setup();
    mount({ status: status() });
    await flush();

    const push = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-push"]',
    );
    expect(push?.disabled).toBe(false);
    expect(
      push
        ?.querySelector('[data-testid="branch-picker-action-hint"]')
        ?.getAttribute('data-tone'),
    ).toBe('warning');
    expect(push?.textContent).toContain('diverged');
  });

  // 【補足】検証: computedAt（計算時刻）が同じなら、ポップオーバー自身が取得したステータスを優先すること。
  it("breaks a computedAt tie in favor of the popover's own fetch", async () => {
    // The caller's snapshot and the on-open fetch can carry the same stamp
    // (the daemon dedupes concurrent computations); the fresher fetch wins.
    //
    // 日本語
    // 呼び出し元のスナップショットと、開いたときの取得結果は同じタイムスタンプを持ちうる
    // （デーモンが同時の計算を重複排除するため）。その場合は新しく取得した方が勝つ。
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    workspaceGit.mockResolvedValue(status({ unstaged: 3, computedAt: 100 }));
    setup();
    mount({ onOpenCommit: vi.fn(), status: status({ computedAt: 100 }) });
    await flush();

    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.textContent).toContain('3 changes');
    expect(commit?.textContent).not.toContain('No changes');
  });

  // 【補足】検証: ブランチ上での衝突マージ中も push はクリック可能であること。
  it('keeps push clickable during a conflicted merge on a branch', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', ahead: 1 }),
    );
    setup();
    mount({ status: status({ operation: 'merge', conflicted: 1 }) });
    await flush();

    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    const push = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-push"]',
    );
    expect(pull?.disabled).toBe(true);
    expect(push?.disabled).toBe(false);
    expect(
      push
        ?.querySelector('[data-testid="branch-picker-action-hint"]')
        ?.getAttribute('data-tone'),
    ).toBe('warning');
    expect(push?.textContent).toContain('Merging');
  });

  // 【補足】検証: 開いたときに 1 回だけ自前でステータスを取得し、onStatusRefreshed で報告し、古い prop より優先すること。
  // 親が再レンダーでコールバックの参照を変えても再取得しない（effect が再実行されない）ことも確認する。
  it('fetches its own status once on open, reports it, and prefers it over an older prop', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    // The caller's snapshot says clean; the daemon now says otherwise.
    // 呼び出し元のスナップショットはクリーンと言っているが、デーモンは今は違うと言っている。
    workspaceGit.mockResolvedValue(status({ unstaged: 3, computedAt: 200 }));
    setup();
    const onStatusRefreshed = vi.fn();
    const onOpenCommit = vi.fn();
    mount({
      onOpenCommit,
      onStatusRefreshed,
      status: status({ computedAt: 100 }),
    });
    await flush();
    // Re-render with a new callback identity, as a parent whose handler
    // calls setState would; the open effect must not re-arm.
    //
    // 日本語
    // setState を呼ぶハンドラを持つ親のように、新しい参照のコールバックで再レンダーする。開いたときの effect は再起動してはならない。
    mount({
      onOpenCommit,
      onStatusRefreshed: (s) => onStatusRefreshed(s),
      status: status({ computedAt: 100 }),
    });
    await flush();

    expect(workspaceGit).toHaveBeenCalledTimes(1);
    expect(workspaceGit).toHaveBeenCalledWith({ wait: true });
    expect(onStatusRefreshed).toHaveBeenCalledTimes(1);
    expect(onStatusRefreshed.mock.calls[0]?.[0]).toMatchObject({
      unstaged: 3,
    });
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
    const commit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-commit"]',
    );
    expect(commit?.textContent).toContain('3 changes');
  });

  // 【補足】検証: worktree の cwd が与えられたら、ステータスはその cwd で読み取ること。
  it('reads status through the worktree cwd when one is given', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main' }),
    );
    workspaceGit.mockResolvedValue(status());
    setup();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <BranchPickerPopover
            open
            onOpenChange={vi.fn()}
            workspaceCwd="/repo"
            gitCwd="/repo/.qwen/worktrees/wt"
          >
            <button type="button">trigger</button>
          </BranchPickerPopover>
        </I18nProvider>,
      );
    });
    await flush();
    expect(workspaceGit).toHaveBeenCalledWith({
      cwd: '/repo/.qwen/worktrees/wt',
    });
  });

  // 【補足】検証: 新しいステータスが一覧と矛盾するとき一覧を再取得し、それはステータス 1 つにつき 1 回だけであること。
  it('re-fetches the listing when a newer status contradicts it, once per status', async () => {
    // Listing on open: tracking origin/main. Then the terminal runs
    // `git branch --unset-upstream` and a newer status arrives while the
    // popover is still open; the second listing fetch reflects that.
    //
    // 日本語
    // 開いたときの一覧: origin/main を追跡。その後ターミナルで git branch --unset-upstream が実行され、
    // ポップオーバーが開いたまま新しいステータスが届く。2 回目の一覧取得はその変更を反映している。
    workspaceGitBranches
      .mockResolvedValueOnce(branches({ upstream: 'origin/main' }))
      .mockResolvedValue(branches({}));
    setup();
    mount({ status: status({ hasUpstream: true, computedAt: 1 }) });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="branch-picker-pull"]',
      )?.disabled,
    ).toBe(false);

    mount({
      status: status({ hasUpstream: false, computedAt: Date.now() + 60_000 }),
    });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    const pull = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="branch-picker-pull"]',
    );
    expect(pull?.disabled).toBe(true);
    expect(pull?.textContent).toContain('No upstream');

    // The same status arriving again must not fetch again.
    // 同じステータスが再度届いても、再取得してはならない。
    mount({
      status: status({ hasUpstream: false, computedAt: Date.now() + 60_000 }),
    });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
  });

  // 【補足】検証: 新しいステータスが一覧と矛盾しなければ一覧は再取得しないこと。
  it('leaves the listing alone when the newer status agrees with it', async () => {
    workspaceGitBranches.mockResolvedValue(
      branches({ upstream: 'origin/main', ahead: 2 }),
    );
    setup();
    mount({ status: status({ computedAt: 1 }) });
    await flush();
    mount({
      status: status({
        hasUpstream: true,
        ahead: 2,
        behind: 0,
        computedAt: Date.now() + 60_000,
      }),
    });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
  });
});

// 【補足】pull/push が失敗した後の「再取得（refresh）」を検証する。失敗時は画面上の一覧が古い可能性があるため、
// 一覧（とツリー状態）を読み直して行のヒントを更新する。再取得自体が失敗しても古い行は残す、などの境界条件も見る。
describe('BranchPickerPopover post-failure refresh', () => {
  function mountFresh(overrides: Parameters<typeof mount>[0] = {}): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mount({ status: status(), ...overrides });
  }

  function row(id: 'pull' | 'commit' | 'push'): HTMLButtonElement | null {
    return document.body.querySelector<HTMLButtonElement>(
      `[data-testid="branch-picker-${id}"]`,
    );
  }

  // 【補足】検証: pull 失敗後に一覧を再取得し、行が pull 前のスナップショットから更新されること。
  it('re-fetches the listing when a pull fails, so the rows leave the pre-pull snapshot', async () => {
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({
          upstream: 'origin/main',
          behind: 2,
          pushTarget: 'origin/main',
          pushBehind: 2,
        }),
      )
      .mockResolvedValue(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      );
    workspaceGitPull.mockRejectedValueOnce(new Error('fetch refused'));
    mountFresh();
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);

    clickButton('Update Project');
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('fetch refused');
    // The refreshed listing must actually drive the rows: the pre-pull
    // snapshot said behind 2 (pull ↓2, push warning ↓2); the re-fetched
    // listing is in sync.
    //
    // 日本語
    // 再取得した一覧が実際に行を動かさなければならない: pull 前のスナップショットは 2 遅れ
    // （pull ↓2、push 警告 ↓2）だったが、再取得した一覧は同期済み。
    expect(row('pull')?.textContent).toContain('Up to date');
    expect(row('pull')?.textContent).not.toContain('↓2');
    expect(row('push')?.textContent).toContain('Nothing to push');
  });

  // 【補足】検証: push が拒否された後も一覧を再取得し、行が push 前のスナップショットから更新されること。
  it('re-fetches the listing when a push is rejected, so the rows leave the pre-push snapshot', async () => {
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({
          upstream: 'origin/main',
          pushTarget: 'origin/main',
          pushAhead: 2,
        }),
      )
      .mockResolvedValue(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      );
    // The refresh re-reads the working tree too, so give the on-open status
    // fetch nothing and the post-push one a dirty tree.
    //
    // 日本語
    // 再取得は作業ツリーも読み直すので、開いたときのステータス取得には何も返さず、push 後の取得では dirty なツリーを返す。
    workspaceGit
      .mockRejectedValueOnce(new Error('no status'))
      .mockResolvedValue(status({ unstaged: 4, computedAt: 500 }));
    workspaceGitPush.mockRejectedValueOnce(new Error('non-fast-forward'));
    mountFresh({ onOpenCommit: vi.fn() });
    await flush();
    expect(workspaceGitBranches).toHaveBeenCalledTimes(1);
    expect(row('push')?.textContent).toContain('↑2');

    clickButton('Push');
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('non-fast-forward');
    expect(row('push')?.textContent).toContain('Nothing to push');
    expect(row('push')?.textContent).not.toContain('↑2');
    expect(row('commit')?.textContent).toContain('4 changes');
  });

  // 【補足】検証: 失敗後の再読み取り自体が失敗したら、古い行をそのまま残すこと。
  it('keeps the stale rows when the post-failure re-read itself fails', async () => {
    // A rejected push and a closing daemon generation fail both calls with
    // one correlated cause; the listing on screen is stale but usable, so
    // the refresh must not replace it with its own error.
    //
    // 日本語
    // 拒否された push と、終了中のデーモン世代（generation）は、同じ原因で両方の呼び出しを失敗させる。
    // 画面上の一覧は古いが使えるので、再取得はそれを自分のエラーで置き換えてはならない。
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      )
      .mockRejectedValueOnce(new Error('daemon generation closed'));
    workspaceGitPush.mockRejectedValueOnce(new Error('non-fast-forward'));
    mountFresh();
    await flush();

    clickButton('Push');
    await flush();

    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('non-fast-forward');
    expect(document.body.textContent).not.toContain('daemon generation closed');
    expect(row('push')).toBeTruthy();
    expect(row('pull')).toBeTruthy();
  });

  // 【補足】検証: 失敗後の再取得が進行中でも、解決パネルはすぐ操作可能であること。
  it('leaves the resolution panel usable while the post-failure refresh is in flight', async () => {
    let settleListing: ((value: DaemonGitBranchesResult) => void) | undefined;
    workspaceGitBranches.mockResolvedValueOnce(BRANCHES).mockImplementationOnce(
      () =>
        new Promise<DaemonGitBranchesResult>((resolve) => {
          settleListing = resolve;
        }),
    );
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountFresh();
    await flush();

    clickButton('Update Project');
    await flush();

    // The 409 raised the panel; its buttons must not wait on a listing
    // round-trip the panel never needed.
    //
    // 日本語
    // 409 でパネルが出た。パネルのボタンは、パネルが必要としていない一覧の往復通信を待ってはならない。
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    for (const label of [
      'Stash Changes and Update',
      'Discard Changes and Update',
      'Cancel',
    ]) {
      const button = Array.from(document.body.querySelectorAll('button')).find(
        (b) => b.textContent?.includes(label),
      );
      expect(button).toBeTruthy();
      expect(button?.disabled).toBe(false);
    }

    await act(async () => {
      settleListing?.(BRANCHES);
    });
    await flush();
  });

  // 【補足】検証: push 拒否後の再取得中、古い行はマウントされたまま push 行は busy であること。
  it('keeps the stale rows mounted and the push row busy while the post-rejection refresh is in flight', async () => {
    let settleListing: ((value: DaemonGitBranchesResult) => void) | undefined;
    workspaceGitBranches
      .mockResolvedValueOnce(
        branches({
          upstream: 'origin/main',
          pushTarget: 'origin/main',
          pushAhead: 2,
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DaemonGitBranchesResult>((resolve) => {
            settleListing = resolve;
          }),
      );
    workspaceGitPush.mockRejectedValueOnce(new Error('non-fast-forward'));
    mountFresh();
    await flush();
    expect(row('push')?.textContent).toContain('↑2');

    clickButton('Push');
    await flush();

    // The silent re-read must not trade the stale-but-usable rows for the
    // loading placeholder — the spinner the push-side `await` holds up is only
    // visible while its row stays mounted.
    //
    // 日本語
    // 静かな（silent）再読み取りは、古いが使える行をローディング表示と引き換えにしてはならない。
    // push 側の await が維持するスピナーは、その行がマウントされている間しか見えないため。
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('non-fast-forward');
    expect(document.body.textContent).not.toContain('Loading branches');
    expect(row('push')).toBeTruthy();
    expect(row('pull')).toBeTruthy();
    expect(row('push')?.textContent).toContain('↑2');
    // Awaiting the refresh (rather than firing it) is what keeps busyAction set
    // until the re-read lands, so the row cannot re-enable on pre-push counts.
    //
    // 日本語
    // 再取得を（投げっぱなしではなく）await することで、再読み取りが届くまで busyAction が立ったままになり、
    // 行が push 前の件数で再び有効化されることを防ぐ。
    expect(row('push')?.disabled).toBe(true);

    await act(async () => {
      settleListing?.(
        branches({ upstream: 'origin/main', pushTarget: 'origin/main' }),
      );
    });
    await flush();

    expect(row('push')?.disabled).toBe(false);
    expect(row('push')?.textContent).toContain('Nothing to push');
    expect(row('push')?.textContent).not.toContain('↑2');
  });
});

// 【補足】純粋関数 listingContradictsStatus の単体テスト。ブランチ一覧とステータスが食い違うか
// （＝一覧を取り直すべきか）を判定する。ポップオーバーはこれが true のとき一覧を再取得する。
describe('listingContradictsStatus', () => {
  // 【補足】検証: upstream の有無・detached・ahead/behind の食い違いだけを矛盾とみなすこと。
  it('flags upstream, detached, and ahead/behind disagreements only', () => {
    const listing = branches({ upstream: 'origin/main', ahead: 1 });
    expect(listingContradictsStatus(listing, status())).toBe(false);
    expect(
      listingContradictsStatus(listing, status({ hasUpstream: false })),
    ).toBe(true);
    expect(listingContradictsStatus(listing, status({ detached: true }))).toBe(
      true,
    );
    expect(listingContradictsStatus(listing, status({ ahead: 2 }))).toBe(true);
    expect(listingContradictsStatus(listing, status({ behind: 1 }))).toBe(true);
    // Tree counters are not the listing's business.
    // ツリーのカウンタ（staged/unstaged 等）は一覧の関知するところではない。
    expect(
      listingContradictsStatus(listing, status({ unstaged: 5, staged: 2 })),
    ).toBe(false);
    // The status cannot express a gone upstream (it still reports tracking),
    // so a gone listing entry never disagrees on the upstream axis.
    //
    // 日本語
    // ステータスは upstream が消えた状態を表現できない（追跡中と報告し続ける）ので、
    // gone の一覧エントリは upstream の軸では決して矛盾しない。
    const gone = branches({ upstream: 'origin/feat', upstreamGone: true });
    expect(listingContradictsStatus(gone, status({ hasUpstream: true }))).toBe(
      false,
    );
    expect(listingContradictsStatus(gone, status({ hasUpstream: false }))).toBe(
      false,
    );
  });
});

// 【補足】リモート管理画面（「Manage remotes」から入るサブビュー）の検証。主な観点:
// 1. 追加・削除（2 クリック確認）・一覧再読み取りとデーモン呼び出しの引数
// 2. 失敗時の表示と「一覧が古い」場合だけの静かな再読み取り（silent re-read）
// 3. stash 警告など常駐（sticky）メッセージの退避と復元
// 4. 名前や URL に紛れた不可視文字・双方向（bidi）制御文字・ホモグリフ（見た目が同じ別文字）の検出と表示
//    → 誤ったリモートを削除させるなどの攻撃・事故を防ぐセキュリティ上の対策
// 5. 操作完了後のフォーカス復元、IME 入力中の Enter/Escape の扱い、Shadow DOM 内での動作
describe('BranchPickerPopover remotes view', () => {
  // 【補足】data-testid で入力欄を探し、ネイティブ setter + input イベントで React に値変更を伝えるヘルパー。
  function setInput(testId: string, value: string): void {
    const input = document.body.querySelector<HTMLInputElement>(
      `input[data-testid="${testId}"]`,
    );
    expect(input).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(input, value);
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  // 【補足】data-testid で要素を探してクリックするヘルパー。
  function clickTestId(testId: string): void {
    const el = document.body.querySelector(`[data-testid="${testId}"]`);
    expect(el).toBeTruthy();
    act(() => {
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  // 【補足】ブランチ一覧付きでマウントし、オートフォーカスの完了を待ってからリモート管理画面に入るヘルパー。
  async function openRemotesView(
    overrides: Parameters<typeof mount>[0] = {},
  ): Promise<void> {
    mountWithBranches(BRANCHES, overrides);
    await flush();
    // The popover's open-time autofocus fires on an unawaited 50ms timer:
    // let it land before a test moves focus, or under load the timer
    // steals the asserted target back to the search box (and blesses the
    // search-box fallback for the wrong reason).
    //
    // 日本語
    // ポップオーバーの開いたときのオートフォーカスは、await されない 50ms タイマーで発火する。
    // テストがフォーカスを動かす前にそれを済ませておかないと、高負荷時にタイマーが検証対象のフォーカスを
    // 検索欄へ奪い返してしまう（しかも検索欄へのフォールバックを誤った理由で合格させてしまう）。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    clickTestId('branch-picker-manage-remotes');
    await flush();
  }

  // 【補足】検証: リモート管理画面を開くと、リモートが URL 付きで一覧表示されること。
  it('opens the remotes panel and lists remotes with URLs', async () => {
    await openRemotesView();

    expect(workspaceGitRemotes).toHaveBeenCalledTimes(1);
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('origin');
    expect(content?.textContent).toContain('https://example.com/o/r.git');
    // The branches listing is swapped out while the panel is up.
    // パネル表示中はブランチ一覧が差し替えられている（表示されない）。
    expect(content?.textContent).not.toContain('Update Project');
  });

  // 【補足】検証: リモートを追加すると、デーモンが返した一覧がそのまま描画され、入力欄がクリアされること。
  it('adds a remote and renders the list the daemon returned', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
        },
        {
          name: 'fork',
          fetchUrl: 'https://example.com/f/r.git',
          pushUrl: 'https://example.com/f/r.git',
        },
      ],
    });
    await openRemotesView();

    setInput('remote-add-name', ' fork ');
    setInput('remote-add-url', ' https://example.com/f/r.git ');
    clickTestId('remote-add-submit');
    await flush();

    expect(workspaceGitRemoteAdd).toHaveBeenCalledWith(
      'fork',
      'https://example.com/f/r.git',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('fork');
    expect(footerText()).toContain('Added remote fork');
    // The add form cleared for the next entry.
    // 追加フォームは次の入力に備えてクリアされた。
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.value,
    ).toBe('');
  });

  // 【補足】検証: - で始まる URL はクライアント側で拒否し、デーモンを呼ばないこと（オプション注入対策）。
  it('refuses a dash-prefixed URL client-side without calling the daemon', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [],
    });
    await openRemotesView();
    // The url arm of the local dash guard: `-oProxyCommand=…` is an exec
    // vector shape; the client refuses before spawning anything.
    //
    // 日本語
    // ローカルのダッシュ（-）ガードの URL 側: -oProxyCommand=… は（ssh のオプションとして解釈され）
    // 任意コマンド実行につながる形。クライアントは何かを起動する前に拒否する。
    setInput('remote-add-name', 'dashurl');
    setInput('remote-add-url', '-oProxyCommand=id');
    clickTestId('remote-add-submit');
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    expect(footerText()).toContain('no leading -');
  });

  // 【補足】検証: デーモンでの追加失敗はフッターに表示され、一覧はそのまま残ること。
  it('surfaces a daemon add failure in the footer and keeps the list', async () => {
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_already_exists',
          message: 'error: remote origin already exists.',
        },
        'POST /workspaces/:workspace/git/remote: remote_already_exists',
      ),
    );
    await openRemotesView();

    setInput('remote-add-name', 'origin');
    setInput('remote-add-url', 'https://example.com/other.git');
    clickTestId('remote-add-submit');
    await flush();

    expect(footerText()).toContain('remote origin already exists');
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('origin');
    expect(content?.textContent).not.toContain('other.git');
  });

  // 【補足】検証: - で始まる名前などの入力はローカルで拒否し、デーモンを呼ばないこと。
  it('rejects dash-prefixed input locally without calling the daemon', async () => {
    await openRemotesView();

    setInput('remote-add-name', '-x');
    setInput('remote-add-url', 'https://example.com/o/r.git');
    // The submit button stays enabled for non-empty input; the guard fires
    // on click.
    //
    // 日本語
    // 空でない入力なら送信ボタンは有効のまま。ガードはクリック時に発動する。
    clickTestId('remote-add-submit');
    await flush();

    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    expect(footerText()).toContain('Enter a remote name and URL');
  });

  // 【補足】検証: リモート削除は 2 クリック確認の後にだけ実行され、その後ブランチ一覧とステータスを再取得すること。
  it('removes a remote only after the two-click confirm', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    const onBranchChanged = vi.fn();
    await openRemotesView({ onBranchChanged });
    const branchesCallsBefore = workspaceGitBranches.mock.calls.length;
    const statusCallsBefore = workspaceGit.mock.calls.length;

    clickTestId('remote-remove-origin');
    // First click only arms the confirm; nothing is sent yet.
    // 最初のクリックは確認を準備（arm）するだけで、まだ何も送らない。
    expect(workspaceGitRemoteRemove).not.toHaveBeenCalled();
    expect(onBranchChanged).not.toHaveBeenCalled();

    clickTestId('remote-remove-origin');
    await flush();

    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'origin',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('No remotes configured');
    expect(footerText()).toContain('Removed remote origin');
    // Removal invalidates the branch listing's remote groups and the chip's
    // tracking state, so both refresh. Counted before/after: the on-open
    // fetches already recorded a call each, so a bare toHaveBeenCalled()
    // would pass even with the post-remove refresh deleted.
    //
    // 日本語
    // 削除によりブランチ一覧のリモートグループとチップ（サイドバーのブランチ表示）の追跡状態が無効になるので、
    // 両方を再取得する。前後で回数を数えるのは、開いたときの取得ですでに 1 回ずつ記録されているため。
    // 単なる toHaveBeenCalled() だと、削除後の再取得を消しても合格してしまう。
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(
      branchesCallsBefore,
    );
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCallsBefore);
    expect(onBranchChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証: 削除失敗はフッターに表示されること。
  it('surfaces a remove failure in the footer', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    const remotesCallsBefore = workspaceGitRemotes.mock.calls.length;

    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();

    expect(footerText()).toContain('No such remote');
    // A refused remove means the displayed list is stale (git says the
    // remote is gone); the panel must re-read instead of keeping the row.
    //
    // 日本語
    // 削除が拒否された＝表示中の一覧は古い（git はそのリモートはもうないと言っている）。パネルは行を残さず読み直すこと。
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(
      remotesCallsBefore,
    );
  });

  // 【補足】検証: 戻るボタンでブランチ画面に戻れること。
  it('returns to the branches view via the back button', async () => {
    await openRemotesView();

    clickTestId('remotes-back');
    await flush();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('Update Project');
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
  });

  // 【補足】検証: 検索欄でリモートを絞り込めること。
  it('filters remotes by the search box', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
        },
        {
          name: 'upstream',
          fetchUrl: 'git@example.com:u/r.git',
          pushUrl: 'git@example.com:u/r.git',
        },
      ],
    });
    await openRemotesView();

    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'upstream');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('upstream');
    expect(content?.textContent).not.toContain('origin');
  });

  // 【補足】検証: 一覧の読み込み失敗を表示し、追加フォームを隠すこと。
  it('renders the load failure and hides the add form', async () => {
    workspaceGitRemotes.mockRejectedValue(
      new DaemonHttpError(
        404,
        {
          error: 'not_a_git_repository',
          message: 'fatal: not a git repository',
        },
        'GET /workspaces/:workspace/git/remotes: not_a_git_repository',
      ),
    );
    await openRemotesView();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('not a git repository');
    // A failed read must not masquerade as an empty configuration.
    // 読み込み失敗が「設定が空」に見えてはならない。
    expect(content?.textContent).not.toContain('No remotes configured');
    expect(
      document.body.querySelector('input[data-testid="remote-add-name"]'),
    ).toBeNull();
  });

  // 【補足】検証: 絞り込みで 0 件になった場合と、リモートが 1 つもない場合を区別して表示すること。
  it('distinguishes a filtered-to-empty list from no remotes at all', async () => {
    await openRemotesView();

    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'zzz-no-match');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('No remotes match the search');
    expect(content?.textContent).not.toContain('No remotes configured');
  });

  // 【補足】検証: 常駐する stash 警告が、リモート画面に入って戻っても残ること。
  it('keeps a sticky stash warning across a remotes round trip', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    // Navigating into the remotes view and back must not destroy the only
    // record that the user's changes sit in a stash entry.
    //
    // 日本語
    // リモート画面に入って戻る操作で、ユーザーの変更が stash エントリにあるという唯一の記録を壊してはならない。
    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remotes-back');
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
  });

  // 【補足】検証: リモート操作がフッターを上書きしても、画面を出るときに stash 警告が復元されること。
  it('restores the sticky stash warning a remotes mutation overwrote', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    // A remotes mutation writes its own footer: the stash warning must
    // come back — message AND sticky flag — when leaving the view, or
    // the only record of the stash entry is lost.
    //
    // 日本語
    // リモート操作は自分のフッターを書く: 画面を出るときに stash 警告がメッセージと sticky フラグの「両方」
    // 戻ってこなければ、stash エントリの唯一の記録が失われる。
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(footerText()).toContain('Added remote');
    clickTestId('remotes-back');
    await flush();

    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Added remote');

    // The sticky flag is restored too: the reopen reset must keep the
    // warning, not clear it.
    //
    // 日本語
    // sticky フラグも復元される: 開き直し時のリセットは警告を消さずに保持しなければならない。
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');
  });

  // 【補足】検証: リモート画面を表示したまま閉じられても、次に開いたとき常駐警告が復元されること。
  it('restores the sticky warning after a dismiss with the remotes view up', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(footerText()).toContain('Added remote');

    // Dismissal (outside click, trigger toggle) never runs the back
    // button's restore path — the snapshot must still come back, message
    // AND flag, on the next open.
    //
    // 日本語
    // 閉じる操作（外側クリック、トリガーのトグル）は戻るボタンの復元処理を通らない。
    // それでもスナップショットは次に開いたときに、メッセージとフラグの両方が戻らなければならない。
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Added remote');
  });

  // 【補足】検証: 画面を出た後にリモート操作が完了しても、常駐警告が保たれること。
  it('keeps the sticky warning when a mutation settles after the view exit', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // Leave the view while the removal is still in flight: the settle's
    // footer must win the exit, not clobber the restored warning.
    //
    // 日本語
    // 削除がまだ実行中のうちに画面を出る: 完了時のフッターは画面離脱に勝たなければならないが、復元された警告を潰してはならない。
    clickTestId('remotes-back');
    await flush();
    // A dismiss+reopen WHILE BUSY must not consume the held snapshot
    // either — the open effect's busy gate keeps it for a post-settle
    // open.
    //
    // 日本語
    // busy 中に閉じて開き直しても、保持しているスナップショットを消費してはならない。
    // 開いたときの effect の busy ゲートが、完了後に開くときのためにそれを残す。
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(footerText()).toContain('Removed remote');

    // Re-entering the view before any restore point must not null the
    // held snapshot (the settle disarmed the flag, so the re-snapshot
    // reads null and the held copy is the only surviving one). The back
    // click below is unblocked, so closeRemores restores and consumes
    // the held snapshot there.
    //
    // 日本語
    // 復元ポイントの前に画面に再び入っても、保持中のスナップショットを null にしてはならない
    // （完了でフラグが外れているので再スナップショットは null を読み、保持コピーだけが唯一の生き残りになる）。
    // 下の戻るクリックはブロックされないので、closeRemores（【補足】closeRemotes の綴り誤りと思われる）がそこで
    // 保持スナップショットを復元・消費する。
    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remotes-back');
    await flush();

    // The dismiss/reopen pins the re-armed warning surviving the open
    // reset.
    //
    // 日本語
    // 閉じて開き直す操作で、再設定された警告が開き直し時のリセットを生き延びることを固定する。
    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('restoring your stashed changes failed');
    expect(footerText()).toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Removed remote');
  });

  // 【補足】検証: 古い警告のスナップショットを保持中に新しい常駐警告が出たら、新しい方が勝つこと。
  it('a newer sticky warning outranks a snapshot held from an older one', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 1..2',
      stashRestoreConflict: true,
      stashSha: 'dcda4a53ed6526ecc6c4cda837d665140a2baff1',
    });
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    mountWithBranches();
    await flush();

    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('dcda4a53ed65');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    clickTestId('remotes-back');
    await flush();
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();

    // A second pull arms a NEWER warning while the older one is still
    // held: the standing warning wins and the stale snapshot is dropped.
    //
    // 日本語
    // 古い警告を保持中に 2 回目の pull が「新しい」警告を出す: 現在の常駐警告が勝ち、古いスナップショットは捨てられる。
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    workspaceGitPull.mockResolvedValueOnce({
      success: true,
      output: 'Updating 3..4',
      stashRestoreConflict: true,
      stashSha: 'aaaa1111bbbb6526ecc6c4cda837d665140a2baff1',
    });
    clickButton('Update Project');
    await flush();
    clickButton('Stash Changes and Update');
    await flush();
    expect(footerText()).toContain('aaaa1111bbbb');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    expect(footerText()).toContain('aaaa1111bbbb');
    expect(footerText()).not.toContain('dcda4a53ed65');
    expect(footerText()).not.toContain('Removed remote');
  });

  // 【補足】検証: ポップオーバーを開き直すと、待機中の削除確認が解除されること。
  it('disarms a pending remove confirm when the popover reopens', async () => {
    await openRemotesView();
    clickTestId('remote-remove-origin');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');

    mount({ open: false });
    await flush();
    mount({ open: true });
    await flush();
    // The reopen lands on the branches view (this click only exists there),
    // and re-entering the panel must not carry the armed confirm over.
    //
    // 日本語
    // 開き直すとブランチ画面に着地する（このクリックはそこにしか存在しない）。パネルに入り直しても準備済みの確認を持ち越してはならない。
    clickTestId('branch-picker-manage-remotes');
    await flush();

    const removeBtn = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    );
    expect(removeBtn).toBeTruthy();
    expect(removeBtn?.textContent).not.toContain('Confirm');
  });

  // 【補足】検証: 表示からは bidi 制御文字・ゼロ幅文字を取り除くが、削除は生の（raw）名前で行うこと。
  // 【補足】U+202E（右から左への上書き）などを使うと、表示上の文字順を偽装できる（Trojan Source 型の攻撃）。
  it('strips bidi/zero-width characters from the display but removes by the raw name', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'or\u202eigin',
          fetchUrl: 'https://example.com/\u202eevil\u2029x',
          pushUrl: 'https://example.com/\u202eevil\u2029x',
        },
        {
          // RLM (U+200F): a bidi mark outside the \u202a-\u202e range —
          // the Default_Ignorable extension of the sanitizer's class.
          //
          // 日本語
          // RLM（U+200F）: \u202a-\u202e の範囲外にある bidi マーク。サニタイザの文字クラスの Default_Ignorable 拡張分。
          name: 'upstre\u200fam',
          fetchUrl: 'https://example.com/u/r.git',
          pushUrl: 'https://example.com/u/r.git',
        },
      ],
    });
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();

    const row = document.body.querySelector(
      '[data-testid="remote-remove-or\u202eigin"]',
    )?.parentElement;
    // The rendered text carries the stripped form, not the raw override or
    // the paragraph separator (a CSS segment break).
    //
    // 日本語
    // 描画テキストは取り除かれた形を持ち、生の上書き文字や段落区切り（CSS のセグメント区切り）は含まない。
    expect(row?.textContent).toContain('origin');
    expect(row?.textContent).not.toContain('\u202e');
    expect(row?.textContent).not.toContain('\u2029');
    expect(row?.textContent).toContain('https://example.com/evilx');

    // The RLM-bearing name renders stripped too.
    // RLM を含む名前も取り除かれて描画される。
    const rlmRow = document.body.querySelector(
      '[data-testid="remote-remove-upstre\u200fam"]',
    )?.parentElement;
    expect(rlmRow?.textContent).toContain('upstream');
    expect(rlmRow?.textContent).not.toContain('\u200f');

    // The search filter matches what the row renders, so typing the
    // displayed name still finds it — for both character classes.
    //
    // 日本語
    // 検索フィルタは行に描画されたものと照合するので、表示名を打てば見つかる（両方の文字クラスについて）。
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'upstream');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(
      document.body.querySelector(
        '[data-testid="remote-remove-upstre\u200fam"]',
      ),
    ).toBeTruthy();
    act(() => {
      nativeSetter?.call(search, 'origin');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-or\u202eigin"]'),
    ).toBeTruthy();
    act(() => {
      nativeSetter?.call(search, '');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Removal still targets the raw configured name.
    // 削除は依然として設定上の生の名前を対象にする。
    clickTestId('remote-remove-or\u202eigin');
    clickTestId('remote-remove-or\u202eigin');
    await flush();
    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'or\u202eigin',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
    // The footer renders the success message verbatim too, so it carries
    // the stripped name, not the raw override.
    //
    // 日本語
    // フッターは成功メッセージもそのまま描画するので、生の上書き文字ではなく取り除かれた名前を含む。
    expect(footerText()).toContain('Removed remote origin');
    expect(footerText()).not.toContain('\u202e');
  });

  // 【補足】検証: アクションを探すための検索文字列を、リモート画面の絞り込みに持ち込まないこと。
  it('does not carry the action-finding query into the remotes filter', async () => {
    mountWithBranches();
    await flush();

    // Typing "remotes" is the natural way to find the action row; entering
    // the panel must not keep it as the list filter.
    //
    // 日本語
    // 「remotes」と打つのはアクション行を見つける自然な方法。パネルに入ったらそれを一覧フィルタとして残してはならない。
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search for branches and actions"]',
    );
    expect(search).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      nativeSetter?.call(search, 'remotes');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    clickTestId('branch-picker-manage-remotes');
    await flush();

    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(search?.value).toBe('');
  });

  // 【補足】検証: 拒否理由が「一覧が古い」ことを示すときだけ再読み取りすること（404/409 は再読み取り、400 はしない）。
  it('re-reads only when the refusal says the list is stale', async () => {
    // 404 no_such_remote means a row on screen no longer exists: re-read.
    // 404 no_such_remote は、画面上の行がもう存在しないことを意味する: 読み直す。
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    let calls = workspaceGitRemotes.mock.calls.length;
    const branchCalls = workspaceGitBranches.mock.calls.length;
    const statusCalls = workspaceGit.mock.calls.length;
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(calls);
    // no_such_remote proves the refs and upstream config are gone too:
    // refresh the branch list and the sidebar chip.
    //
    // 日本語
    // no_such_remote は ref と upstream 設定も消えていることの証明: ブランチ一覧とサイドバーのチップを再取得する。
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(branchCalls);
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCalls);
    // A refused removal disarms the two-click confirm on the surviving
    // row: the next single click must re-arm, not execute.
    //
    // 日本語
    // 削除が拒否されたら、残った行の 2 クリック確認は解除される: 次の 1 回のクリックで実行されるのではなく、再度準備状態になること。
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).not.toContain('Confirm');
    const removeCalls = workspaceGitRemoteRemove.mock.calls.length;
    clickTestId('remote-remove-origin');
    expect(workspaceGitRemoteRemove.mock.calls.length).toBe(removeCalls);
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');

    // A 400 validation refusal leaves the usable list and the typed draft
    // on screen: no re-read, no teardown.
    //
    // 日本語
    // 400 の入力検証による拒否では、使える一覧と入力途中の内容を画面に残す: 再読み取りも破棄もしない。
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        400,
        { error: 'invalid_remote_name', message: 'Invalid remote name' },
        'POST /workspaces/:workspace/git/remote: invalid_remote_name',
      ),
    );
    calls = workspaceGitRemotes.mock.calls.length;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    expect(nameInput).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(nameInput, 'origin/main');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      setter?.call(urlInput, 'https://example.com/o/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    clickTestId('remote-add-submit');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBe(calls);
    expect(
      document.body.querySelector('input[data-testid="remote-add-name"]'),
    ).toBeTruthy();
    // The typed draft and the usable list survive the refusal.
    // 入力途中の内容と使える一覧は拒否後も残る。
    expect(nameInput?.value).toBe('origin/main');
    expect(urlInput?.value).toBe('https://example.com/o/r.git');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(footerText()).toContain('Invalid remote name');

    // 409 remote_already_exists on ADD means a remote the panel does not
    // show already exists: silent re-read, rows retained.
    //
    // 日本語
    // 追加時の 409 remote_already_exists は、パネルに表示されていないリモートがすでに存在することを意味する: 行を残したまま静かに再読み取り。
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_already_exists',
          message: 'error: remote fork already exists.',
        },
        'POST /workspaces/:workspace/git/remote: remote_already_exists',
      ),
    );
    calls = workspaceGitRemotes.mock.calls.length;
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    clickTestId('remote-add-submit');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(calls);
  });

  // 【補足】検証: 古い一覧の再読み取り中も行を画面に残し、遅れて届いた古い読み取りが新しい行を上書きしないこと。
  it('keeps rows on screen while a stale-list re-read is in flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    workspaceGitRemotes.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The silent re-read must not swap the rows for the loading placeholder.
    // 静かな再読み取りで行をローディング表示に置き換えてはならない。
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('Loading remotes');
    // The refusal catch AWAITS the re-read, so the settle-time effects
    // (focus restore, busy release) only run after the list converges.
    //
    // 日本語
    // 拒否の catch は再読み取りを await するので、完了時の effect（フォーカス復元、busy 解除）は一覧が収束した後にだけ走る。
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeNull();

    // The add path keeps the fire-and-forget re-read: a mutation that
    // completes while that read is in flight still wins when it lands.
    //
    // 日本語
    // 追加経路は投げっぱなしの再読み取りを維持する: その読み取りが実行中に完了した操作は、届いたときに依然として勝つ。
    let releaseAdd: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd
      .mockRejectedValueOnce(
        new DaemonHttpError(
          409,
          {
            error: 'remote_already_exists',
            message: 'error: remote fork already exists.',
          },
          'POST /workspaces/:workspace/git/remote: remote_already_exists',
        ),
      )
      .mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        remotes: [
          {
            name: 'fork',
            fetchUrl: 'https://example.com/f/r.git',
            pushUrl: 'https://example.com/f/r.git',
            extraFetchUrls: 0,
            extraPushUrls: 0,
            promisor: false,
            customRefspec: false,
            otherSettings: 0,
          },
        ],
      });
    workspaceGitRemotes.mockImplementation(
      () => new Promise((resolve) => (releaseAdd = resolve)),
    );
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // First submit is refused (stale re-read held); the retry succeeds.
    // 最初の送信は拒否される（古い再読み取りが保留中）。再試行は成功する。
    clickTestId('remote-add-submit');
    await flush();
    clickTestId('remote-add-submit');
    await flush();
    await act(async () => {
      releaseAdd?.(defaultRemotesResult());
    });
    await flush();
    // The older read must not repaint its stale snapshot over the row the
    // successful add just put on screen.
    //
    // 日本語
    // 古い読み取りは、追加成功で表示されたばかりの行の上に古いスナップショットを描き直してはならない。
    expect(
      document.body.querySelector('[data-testid="remote-remove-fork"]'),
    ).toBeTruthy();
  });

  // 【補足】検証: Escape はポップオーバーを閉じるのではなく、リモート画面からブランチ画面に戻ること。
  it('Escape leaves the remotes view instead of dismissing the popover', async () => {
    await openRemotesView();
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content).toBeTruthy();
    // Radix dismisses on Escape unless the handler prevents default, and
    // the cancelable event is the only carrier of that witness here (the
    // mock renders content unconditionally).
    //
    // 日本語
    // Radix はハンドラが preventDefault しない限り Escape で閉じる。ここでは cancelable なイベントだけが
    // その証拠を運ぶ（モックは中身を無条件に描画するため）。
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      content?.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    await flush();
    // Back on the branches view: the manage-remotes row is visible again and
    // the panel header is gone.
    //
    // 日本語
    // ブランチ画面に戻った: リモート管理行が再び見え、パネルのヘッダーは消えている。
    expect(
      document.body.querySelector(
        '[data-testid="branch-picker-manage-remotes"]',
      ),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
  });

  // 【補足】検証: 取り除くと空になる名前でも、見えるラベルを描画すること（空行にしない）。
  it('renders a visible label for a name that strips to empty', async () => {
    const result: DaemonGitRemotesResult = {
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: '\u200b\u200c',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    };
    workspaceGitRemotes.mockResolvedValue(result);
    await openRemotesView();
    const row = document.body.querySelector(
      '[data-testid="remote-remove-\u200b\u200c"]',
    )?.parentElement;
    expect(row?.textContent).toContain('(invisible name)');
    // The armed confirm names the object it destroys.
    // 準備済みの確認は、破壊する対象を名指しする。
    clickTestId('remote-remove-\u200b\u200c');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-\u200b\u200c"]')
        ?.textContent,
    ).toContain('Confirm');
    // ...through the escaped raw name, so two lookalike rows cannot
    // announce the same destructive step.
    //
    // 日本語
    // …しかもエスケープした生の名前で名指しするので、見た目が似た 2 行が同じ破壊的操作を告知することはない。
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-\u200b\u200c"]')
        ?.getAttribute('aria-label'),
    ).toBe('Confirm removing (invisible name) \\u{200b}\\u{200c}');
  });

  // 【補足】検証: 削除で失われる設定を示すバッジを表示し、フィルタ値をサニタイズすること。
  it('renders the removal-consequence badge and sanitizes the filter value', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 1,
          extraPushUrls: 0,
          promisor: true,
          partialCloneFilter: 'blob:none\u202eevil',
          customRefspec: true,
          otherSettings: 2,
        },
        {
          // The filter is destroyed by removal even with the promisor
          // flag unset, so the badge must fire on the filter alone; the
          // single other setting pins the singular badge copy.
          //
          // 日本語
          // フィルタは promisor フラグがなくても削除で破棄されるので、バッジはフィルタだけで出なければならない。
          // 他の設定が 1 つだけなので、バッジ文言が単数形になることも固定する。
          name: 'mirror',
          fetchUrl: 'https://example.com/m/r.git',
          pushUrl: 'https://example.com/m/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          partialCloneFilter: 'blob:none',
          customRefspec: false,
          otherSettings: 1,
        },
      ],
    });
    await openRemotesView();
    const badge = document.body.querySelector('[class*="remoteBadge"]');
    expect(badge).toBeTruthy();
    const text = badge?.textContent ?? '';
    expect(text).toContain('partial clone');
    expect(text).toContain('blob:none');
    expect(text).not.toContain('\u202e');
    expect(badge?.getAttribute('title')).not.toContain('\u202e');
    expect(text).toContain('custom refspec');
    expect(text).toContain('+1 URL');
    expect(text).toContain('2 other settings');
    const badges = document.body.querySelectorAll('[class*="remoteBadge"]');
    expect(badges).toHaveLength(2);
    expect(badges[1]?.textContent).toContain('partial clone (blob:none)');
    expect(badges[1]?.textContent).toContain('1 other setting');
  });

  // 【補足】検証: URL に非 ASCII のホモグリフ（例: キリル文字の і）を含む行に印を付けること。
  it('marks a row whose URL carries a non-ASCII homoglyph', async () => {
    // URLs are ASCII-only by spec: a Cyrillic і in the host inks
    // identically to i — fail closed.
    //
    // 日本語
    // URL は仕様上 ASCII のみ: ホスト内のキリル文字 і はラテン文字 i と同じ見た目になる。安全側に倒して（fail closed）印を付ける。
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://gіthub.com/qwen/qwen-code.git',
          // A DIFFERING push URL carrying its own homoglyph: the push
          // line of the tooltip must spell it too.
          //
          // 日本語
          // 「異なる」push URL が独自のホモグリフを持つ: ツールチップの push 行もそれを綴らなければならない。
          pushUrl: 'https://gіthub.com/push/qwen-code.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // Homoglyph on the PUSH side only — the push arm alone must
          // mark the row.
          //
          // 日本語
          // ホモグリフは push 側だけ: push 側の判定だけで行に印が付かなければならない。
          name: 'pushonly',
          fetchUrl: 'https://example.com/clean/r.git',
          pushUrl: 'https://gіthub.com/push/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // Homoglyph on the FETCH side only.
          // ホモグリフは fetch 側だけ。
          name: 'fetchonly',
          fetchUrl: 'https://gіthub.com/fetch/r.git',
          pushUrl: 'https://example.com/clean/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    const row = document.body.querySelector('[data-testid="remote-row"]');
    expect(row?.textContent).toContain('(hidden characters)');
    const title = row
      ?.querySelector('[data-testid="remote-url"]')
      ?.getAttribute('title');
    expect(title).toContain('\\u{456}');
    // The push line is escaped too (pushUrl !== fetchUrl renders both).
    // push 行もエスケープされる（pushUrl !== fetchUrl なら両方を描画する）。
    expect(title?.split('\n')).toHaveLength(2);
    expect(title?.split('\n')[1]).toContain('\\u{456}');
    // The name is clean — the aria tail must not stutter it.
    // 名前はクリーン: aria の末尾で名前を繰り返してはならない。
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (hidden characters)');
    // Each arm alone marks its row.
    // 各判定はそれだけで行に印を付ける。
    expect(
      document.body.querySelector('[data-testid="remote-remove-pushonly"]')
        ?.parentElement?.textContent,
    ).toContain('(hidden characters)');
    expect(
      document.body.querySelector('[data-testid="remote-remove-fetchonly"]')
        ?.parentElement?.textContent,
    ).toContain('(hidden characters)');
  });

  // 【補足】検証: 画面を出るとき、フォーカスがリモート管理行に戻ること（キーボード操作者のため）。
  it('restores focus to the manage-remotes row when leaving the view', async () => {
    await openRemotesView();
    clickTestId('remotes-back');
    await flush();
    expect(document.activeElement).toBe(
      document.body.querySelector(
        '[data-testid="branch-picker-manage-remotes"]',
      ),
    );
  });

  // 【補足】検証: 削除後の検証で設定セクションが残っていると報告されたら、一覧を読み直すこと。
  it('re-reads when the removal verification reports the section survived', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_still_configured',
          message: 'remote still configured after removal',
        },
        'POST /workspaces/:workspace/git/remote/remove: remote_still_configured',
      ),
    );
    await openRemotesView();
    const calls = workspaceGitRemotes.mock.calls.length;
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(calls);
  });

  // 【補足】検証: 複数行の git エラーをフッターに出すとき、文の区切りを保つこと。
  it('keeps the sentence boundary of a multi-line git error in the footer', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'git_config_write_failed',
          message:
            "error: could not lock config file .git/config: File exists\nfatal: could not remove config section 'remote.origin'",
        },
        'POST /workspaces/:workspace/git/remote/remove: git_config_write_failed',
      ),
    );
    await openRemotesView();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    const footer = document.body.querySelector('[class*="statusBar"]');
    // The two git sentences stay separated — a stripped \n would fuse
    // them into 'File existsfatal:'.
    //
    // 日本語
    // git の 2 つの文は分かれたまま: \n を取り除くと 'File existsfatal:' のようにくっついてしまう。
    expect(footer?.textContent).toContain('File exists fatal:');
    expect(footer?.textContent).not.toContain('File existsfatal');
  });

  // 【補足】検証: ラテン文字内のスケルトン衝突（見た目が同じ別表記）の双子行に印を付けること。
  // 【補足】「スケルトン（skeleton）」は Unicode TR39 の confusables 表で文字を代表形に畳み込んだ文字列。
  // 2 つの名前のスケルトンが一致すれば「見た目が同じ」とみなす。
  it('marks a skeleton-collision twin inside the Latin script', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        remote('office'),
        // U+FB01 LATIN SMALL LIGATURE FI inks as the glyph pair `fi`:
        // no invisible character, no whitespace, NFC-stable, Script
        // Latin — only the TR39 confusables fold sees the twin. (The
        // literals stay ESCAPED — an ink-identical fixture pair must
        // never rely on the reader's eyes.)
        //
        // 日本語
        // U+FB01 LATIN SMALL LIGATURE FI は fi という 2 文字に見える: 不可視文字も空白もなく、NFC でも安定、
        // 文字体系（Script）もラテン。双子に気付けるのは TR39 の confusables 畳み込みだけ。
        // （リテラルはエスケープしたままにする: 見た目が同一のテストデータを読み手の目に頼ってはならない。）
        remote('of\u{fb01}ce'),
        // A dotless-ı twin folds the same way (0131 → i).
        // ドットなし ı の双子も同様に畳み込まれる（0131 → i）。
        remote('origin'),
        remote('or\u{131}g\u{131}n'),
        // U+017F LATIN SMALL LETTER LONG S: the table's prototype is f
        // while NFKC says s — the fold must answer the TABLE before the
        // compatibility fallback, or this twin never collides with the
        // pafword row (NFKC-first would land it beside `password`).
        //
        // 日本語
        // U+017F LATIN SMALL LETTER LONG S: 表の代表形は f だが NFKC では s になる。畳み込みは互換正規化の
        // フォールバックより先に「表」に従わなければならない。そうでないとこの双子は pafword 行と衝突しない
        // （NFKC を先にすると password の隣に行ってしまう）。
        remote('pafword'),
        remote('pa\u{17f}word'),
        // A lone non-canonical name without a twin stays unmarked:
        // the fold is collision-based, not a blanket non-ASCII rule.
        //
        // 日本語
        // 双子のいない単独の非正準名は印なし: 畳み込みは衝突ベースであり、非 ASCII 一律のルールではない。
        remote('na\u{ef}ve'),
        // A lone name the fold REWRITES (U+FB01, no sibling) stays
        // unmarked too — the count > 1 conjunct, pinned here rather
        // than by an incidental assertion elsewhere.
        //
        // 日本語
        // 畳み込みで書き換わる単独名（U+FB01、兄弟なし）も印なし。count > 1 の条件を、
        // 他の偶発的な検証ではなくここで明示的に固定する。
        remote('o\u{fb01}ce'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The canonical sibling rows stay plain; the rows carrying the
    // non-canonical spelling mark and spell the confusable out.
    //
    // 日本語
    // 正準な兄弟行はそのまま。非正準な綴りを持つ行は印が付き、紛らわしい文字を綴って示す。
    expect(rowOf('office')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('of\u{fb01}ce')?.textContent).toContain('(hidden characters)');
    expect(
      rowOf('of\u{fb01}ce')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{fb01}');
    expect(rowOf('origin')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('or\u{131}g\u{131}n')?.textContent).toContain(
      '(hidden characters)',
    );
    expect(
      rowOf('or\u{131}g\u{131}n')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{131}');
    expect(rowOf('na\u{ef}ve')?.textContent).not.toContain(
      '(hidden characters)',
    );
    expect(rowOf('o\u{fb01}ce')?.textContent).not.toContain(
      '(hidden characters)',
    );
    expect(rowOf('o\u{fb01}ce')?.textContent).not.toContain('(lookalike name)');
    // The long-s twin: marked, and the tooltip spells 017F.
    // long-s の双子: 印が付き、ツールチップは 017F と綴る。
    expect(rowOf('pa\u{17f}word')?.textContent).toContain(
      '(hidden characters)',
    );
    expect(
      rowOf('pa\u{17f}word')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{17f}');
  });

  // 【補足】検証: 大文字小文字が混ざったホモグリフの双子は、casefold したスケルトンで衝突として扱い印を付けること。
  it('marks mixed-case homoglyph twins the casefolded skeleton collides', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // The skeleton itself stays case-SENSITIVE (`0rigin` folds to
        // `Origin`); the collision GROUP KEY casefolds the skeleton's
        // output, so `0rigin`, `origin` and `Origin` share one group
        // and, being an all-printable-ASCII group, ALL mark (lookalike
        // copy). A case-sensitive group key would leave `origin`
        // unmarked beside its case twins.
        //
        // 日本語
        // スケルトン自体は大文字小文字を区別する（0rigin は Origin に畳まれる）。衝突グループのキーは
        // スケルトン出力を casefold するので、0rigin・origin・Origin は 1 つのグループになり、すべて印字可能 ASCII の
        // グループなので全員に印が付く（lookalike の文言）。大文字小文字を区別するキーだと、大文字小文字違いの
        // 双子の横で origin に印が付かなくなる。
        remote('origin'),
        remote('0rigin'),
        remote('Origin'),
        // An unrelated row stays plain.
        // 無関係な行はそのまま。
        remote('upstream'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('0rigin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('Origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('upstream')?.textContent).not.toContain('(lookalike name)');
    expect(rowOf('upstream')?.textContent).not.toContain('(hidden characters)');
  });

  // 【補足】検証: U+FFFC/U+FFFD の置換用グリフを含む名前に印を付けること。
  it('marks a name carrying a U+FFFC/U+FFFD placeholder glyph', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // U+FFFC/U+FFFD are VISIBLE Common-script symbols: the
        // invisible class and the script-mixing arm both miss them, so
        // the placeholder arm is the only thing standing between them
        // and an unmarked row.
        //
        // 日本語
        // U+FFFC/U+FFFD は「見える」Common script の記号: 不可視文字クラスも文字体系混在の判定も見逃すので、
        // それらと印なしの行の間に立ちはだかるのはプレースホルダ判定だけ。
        remote('ori\u{fffc}gin'),
        remote('ori\u{fffd}gin'),
        remote('origin'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('ori\u{fffc}gin')?.textContent).toContain('(lookalike name)');
    expect(
      rowOf('ori\u{fffc}gin')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{fffc}');
    expect(rowOf('ori\u{fffd}gin')?.textContent).toContain('(lookalike name)');
    expect(
      rowOf('ori\u{fffd}gin')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{fffd}');
    expect(rowOf('origin')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('origin')?.textContent).not.toContain('(lookalike name)');
  });

  // 【補足】検証: 大文字小文字だけが違う代表形の双子は、case-twin 判定が担当して印を付けること。
  it('marks case-only prototype twins the case-twin arm owns', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // `ẞ`→`ß` is a case-only prototype pair: both raw skeletons
        // are `ß`, so the group collides even under a case-sensitive
        // key, and the per-pair case-twin arm (arm 3) marks both rows
        // — removing the arm leaves BOTH unmarked, the wrong-remote
        // outcome the marker exists to prevent. (The casefolded GROUP
        // KEY is pinned by the mixed-case test above; the
        // prototype-script twin test pins arm 4; the mixed-case
        // canonical twin below pins arm 1's single-row polarity.)
        //
        // 日本語
        // ẞ→ß は大文字小文字だけの代表形ペア: 生のスケルトンはどちらも ß なので、大文字小文字を区別するキーでも
        // グループは衝突し、ペアごとの case-twin 判定（arm 3）が両方に印を付ける。この判定を外すと両方印なしになり、
        // 印が防ぐはずの「誤ったリモート」という結果になる。（casefold したグループキーは上の大文字小文字混在テストが、
        // arm 4 は代表形文字体系の双子テストが、arm 1 の単独行の極性は下の大文字混じり正準双子テストが固定する。）
        remote('ẞ'),
        remote('ß'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('ẞ')?.textContent).toContain('(hidden characters)');
    expect(rowOf('ß')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 大文字の正準な双子では、単独行の極性（正準な綴りの行は印なし）を保つこと。
  it('keeps single-row polarity for uppercase canonical twins', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // The casefolded group key collides the pair, but pure
        // canonical variance keeps the house polarity at any case: the
        // NFC row is its class's canonical spelling and stays plain.
        //
        // 日本語
        // casefold したグループキーはこのペアを衝突させるが、純粋な正準変種は大文字小文字によらず
        // 既定の極性を保つ: NFC の行はそのクラスの正準な綴りなので印なし。
        remote('CAFÉ'),
        remote('CAFE\u0301'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('CAFÉ')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('CAFE\u0301')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 無関係なメンバーがグループに加わっても、大文字小文字だけのペアの印は保たれること。
  it('keeps a case-only pair marked when an unrelated member joins', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // The case-twin arm is per-PAIR: a non-ASCII member joining the
        // group must not disarm the ASCII case-only pair (a group-level
        // fold would leave `Origin` plain, a regression vs HEAD).
        //
        // 日本語
        // case-twin 判定はペア単位: 非 ASCII のメンバーがグループに入っても ASCII の大文字小文字ペアを
        // 解除してはならない（グループ単位の畳み込みだと Origin が印なしになり、HEAD 比で退行する）。
        remote('origin'),
        remote('Origin'),
        remote('0rigin'),
        remote('οrigin'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('Origin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('0rigin')?.textContent).toContain('(lookalike name)');
    expect(rowOf('οrigin')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 非 ASCII の大文字小文字だけの双子にも case-twin 判定で印を付けること。
  it('marks non-ASCII case-only twins the case-twin arm owns', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // Same evidentiary failure as the all-ASCII arm, at a
        // non-ASCII script: the group's ONLY variance is case, so
        // neither row carries visible evidence and BOTH mark.
        //
        // 日本語
        // 全 ASCII 判定と同じ「証拠がない」失敗を非 ASCII の文字体系で: グループの唯一の違いが大文字小文字なので、
        // どちらの行にも目に見える証拠がなく、両方に印が付く。
        remote('café'),
        remote('CAFÉ'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('café')?.textContent).toContain('(hidden characters)');
    expect(rowOf('CAFÉ')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: URL ホモグリフとスケルトン衝突が同時に起きたら、「hidden characters」の印を維持すること。
  it('keeps the hidden-characters marker when a URL homoglyph co-fires with a skeleton collision', async () => {
    const remote = (name: string, url: string) => ({
      name,
      fetchUrl: url,
      pushUrl: url,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        // Skeleton twins with a non-ASCII FETCH URL on the marked row:
        // the row genuinely has hidden characters — the marker must not
        // soften to the lookalike copy.
        //
        // 日本語
        // 印付き行の fetch URL に非 ASCII があるスケルトン双子: その行には本当に隠し文字があるので、
        // 印を lookalike の文言に弱めてはならない。
        {
          ...remote('remote1', 'https://example.com/remote1/r.git'),
          fetchUrl: 'https://example.c\u{43e}m/a/r.git',
        },
        remote('remotel', 'https://example.com/remotel/r.git'),
        // Same on the PUSH side.
        // push 側でも同様。
        {
          ...remote('push1', 'https://example.com/push1/r.git'),
          pushUrl: 'https://example.c\u{43e}m/push1/r.git',
        },
        remote('pushl', 'https://example.com/pushl/r.git'),
      ],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    for (const marked of ['remote1', 'push1']) {
      expect(rowOf(marked)?.textContent).toContain('(hidden characters)');
      expect(rowOf(marked)?.textContent).not.toContain('(lookalike name)');
    }
    // The twins carry no hidden characters anywhere: never the
    // hidden-characters copy. (remotel marks `(lookalike name)` — the
    // table's prototype for `m` is `rn`, so its raw name is not its
    // skeleton; pushl is its own skeleton, but the all-ASCII group
    // marks BOTH rows because `raw ≠ skeleton` carries no impostor
    // evidence there, so it carries `(lookalike name)` too.)
    //
    // 日本語
    // 双子はどこにも隠し文字を持たない: hidden-characters の文言には決してならない。（remotel は (lookalike name) が付く。
    // 表における m の代表形は rn なので、生の名前がスケルトンと異なる。pushl は自身がスケルトンだが、全 ASCII の
    // グループでは raw ≠ skeleton がどちらが偽物かの証拠にならないので両行に印が付き、これも (lookalike name) になる。）
    expect(rowOf('remotel')?.textContent).toContain('(lookalike name)');
    expect(rowOf('remotel')?.textContent).not.toContain('(hidden characters)');
    // The all-ASCII group marks BOTH rows: `raw ≠ skeleton` carries no
    // evidence about which spelling is the impostor there.
    //
    // 日本語
    // 全 ASCII のグループは両行に印を付ける: そこでは raw ≠ skeleton はどちらの綴りが偽物かの証拠にならない。
    expect(rowOf('pushl')?.textContent).toContain('(lookalike name)');
    expect(rowOf('pushl')?.textContent).not.toContain('(hidden characters)');
  });

  // 【補足】検証: 生の表では分かれてしまう NFC 閉包（closure）の双子ペアにも印を付けること。
  it('marks an NFC-closure twin pair the raw table would split', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      // U+AB74's prototype is o+U+031B, whose NFC form (U+01A1) is itself
      // a table key: without the generator's NFC closure the two fold
      // to different skeletons and neither row marks.
      //
      // 日本語
      // U+AB74 の代表形は o+U+031B で、その NFC 形（U+01A1）自体が表のキー。生成スクリプトの NFC 閉包がないと、
      // 2 つは別々のスケルトンに畳まれ、どちらの行にも印が付かない。
      remotes: [remote('\u{ab74}'), remote('\u{1a1}')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('\u{ab74}')?.textContent).toContain('(hidden characters)');
    expect(rowOf('\u{1a1}')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 生成スクリプトの consumer-fold 閉包で解消される分裂でも、両行に印を付けること。
  it('marks both rows of a consumer-fold split the generator closes', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      // U+1D52's prototype carried U+00BA — a table-ABSENT compatibility
      // half the runtime NFKC-folds to `o`. Without the generator's
      // consumer-fold closure `ᵒ` skeletons to `º` while a literal `º`
      // skeletons to `o`: one ink, two skeletons, neither row marked.
      // The group carries non-ASCII members, so the collision speaks
      // the `(hidden characters)` arm (the all-ASCII `(lookalike name)`
      // arm is pinned by the `main`/`rnain` pair below).
      //
      // 日本語
      // U+1D52 の代表形は U+00BA を含んでいた。これは表に「ない」互換文字で、実行時の NFKC が o に畳む。
      // 生成スクリプトの consumer-fold 閉包がないと、ᵒ のスケルトンは º、リテラルの º のスケルトンは o になる:
      // 同じ見た目なのにスケルトンが 2 つ、どちらの行も印なし。グループに非 ASCII メンバーがいるので、衝突は
      // (hidden characters) の文言になる（全 ASCII の (lookalike name) は下の main/rnain ペアが固定する）。
      remotes: [remote('\u{1d52}'), remote('\u{ba}')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('\u{1d52}')?.textContent).toContain('(hidden characters)');
    expect(rowOf('\u{ba}')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 非 ASCII スケルトンでの表の畳み込み衝突では、両行に印を付けること。
  it('marks both rows of a non-ASCII-skeleton table-fold collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      // The table prototypes Latin ö to Arabic ة, and ة is a fixed
      // point: the prototype-script twin carries NO visible oddity, so
      // the raw ≠ skeleton polarity would mark the Latin row and leave
      // the confusable row plain — the exact inversion the marker
      // exists to prevent. Both rows mark.
      //
      // 日本語
      // 表はラテン文字 ö をアラビア文字 ة に代表させ、ة は不動点。代表形の文字体系の双子には目に見える違和感がないので、
      // raw ≠ skeleton の極性だとラテン側の行に印が付き、紛らわしい側の行は印なしになる。これは印が防ぐべき逆転そのもの。両行に印を付ける。
      remotes: [remote('\u{f6}\u{f6}'), remote('\u{629}\u{629}')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    expect(rowOf('\u{f6}\u{f6}')?.textContent).toContain('(hidden characters)');
    expect(rowOf('\u{629}\u{629}')?.textContent).toContain(
      '(hidden characters)',
    );
  });

  // 【補足】検証: 全 ASCII で展開型の代表形（m → rn）による衝突では、両行に印を付けること。
  it('marks both rows of an all-ASCII expansion-prototype collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('rnain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The `m → rn` expansion makes the legitimate `main` the
    // deviant-looking side of its own skeleton — both rows must carry
    // the marker, or the panel certifies the planted twin as clean.
    //
    // 日本語
    // m → rn の展開により、正当な main の方が自分のスケルトンから外れた側に見える。
    // 両行に印を付けなければ、パネルは仕込まれた双子をクリーンだと保証してしまう。
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rnain')?.textContent).toContain('(lookalike name)');
    // The prototype-spelling row has no escape tail to offer: its title
    // stays its own name and its aria-label must not stutter.
    //
    // 日本語
    // 代表形の綴りの行にはエスケープの末尾がない: title は自分の名前のままで、aria-label で名前を繰り返してはならない。
    expect(
      rowOf('rnain')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toBe('rnain');
    const aria = document.body
      .querySelector('[data-testid="remote-remove-rnain"]')
      ?.getAttribute('aria-label');
    expect(aria).not.toContain('rnain rnain');
  });

  // 【補足】検証: 衝突相手の中に不可視文字が隠れていても、クリーンな双子に印を付けること。
  it('marks the clean twin when an invisible char hides inside its collision partner', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('rn\u200bain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // A ZWSP inside the partner used to split the ink collision into
    // singleton groups (the group key folded the RAW name while the row
    // displays and the search folds the sanitized one), disarming the
    // marker on the clean twin even though typing `main` returns both
    // rows as ink-identical.
    //
    // 日本語
    // 以前は、相手の中の ZWSP（ゼロ幅スペース）が見た目の衝突を単独グループに分割していた
    // （グループキーは生の名前を畳み込む一方、行の表示と検索はサニタイズ後の名前を畳み込んでいたため）。
    // その結果、main と打てば見た目が同じ 2 行が返るのに、クリーンな双子の印が外れていた。
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rn\u200bain')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 3 行の衝突に不可視文字が加わっても、クリーンな双子の印が保たれること。
  it('keeps the clean twin marked when an invisible char joins a three-row collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('rnain'), remote('rn\u200bain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The group's member flags read the sanitized name: an invisible
    // character in one member must not flip allAscii and disarm the
    // all-ASCII evidence for the clean twins sharing its group.
    //
    // 日本語
    // グループのメンバーフラグはサニタイズ後の名前を読む: 1 つのメンバーの不可視文字が allAscii を反転させ、
    // 同じグループのクリーンな双子に対する全 ASCII の証拠を無効にしてはならない。
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rnain')?.textContent).toContain('(lookalike name)');
    expect(rowOf('rn\u200bain')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 全 ASCII のメンバーフラグだけが衝突を検知する場合でも、クリーンな双子に印を付けること。
  it('marks the clean twin when only the all-ASCII member flag sees the collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('rnain'), remote('main\u200b')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The clean `rnain` row's skeleton equals its raw name (disjunct 1
    // silent), its casefolded sanitized spelling is unique (disjunct 3
    // silent) and its skeleton is ASCII with canonical members
    // (disjunct 4 silent): only the group's all-ASCII flag — true
    // because the ZWSP row SANITIZES to plain `main` — marks it. Raw
    // member flags would read the invisible char and silence it.
    //
    // 日本語
    // クリーンな rnain 行は、スケルトンが生の名前と等しく（選言 1 は沈黙）、casefold したサニタイズ後の綴りが
    // 一意で（選言 3 は沈黙）、スケルトンが ASCII でメンバーが正準（選言 4 は沈黙）。印を付けるのはグループの
    // 全 ASCII フラグだけで、それが true なのは ZWSP 行がサニタイズで普通の main になるから。生のメンバーフラグなら
    // 不可視文字を読んでこれを沈黙させてしまう。
    // 【補足】ここでの「選言（disjunct）」は、印を付ける条件を OR で並べた各条件（arm）のこと。
    expect(rowOf('rnain')?.textContent).toContain('(lookalike name)');
  });

  // 【補足】検証: case-twin のメンバーフラグだけが衝突を検知する場合でも、クリーンな双子に印を付けること。
  it('marks the clean twin when only the case-twin member flag sees the collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('café'), remote('caf\u200bé')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // `é` is not a table key, so both sanitized members fold to
    // `café`: the all-ASCII flag is false either way (disjunct 2
    // silent), the skeleton is non-ASCII with canonical members
    // (disjunct 4 silent) and the clean row's skeleton equals its raw
    // name (disjunct 1 silent): only the case-twin count over
    // SANITIZED members (two `café`) marks the clean row. Raw member
    // flags would read two distinct spellings and silence it.
    //
    // 日本語
    // é は表のキーではないので、サニタイズ後の両メンバーは café に畳まれる。全 ASCII フラグはどちらにせよ false
    // （選言 2 は沈黙）、スケルトンは非 ASCII でメンバーは正準（選言 4 は沈黙）、クリーンな行のスケルトンは生の名前と
    // 等しい（選言 1 は沈黙）。クリーンな行に印を付けるのは、サニタイズ後のメンバーに対する case-twin の数
    // （café が 2 つ）だけ。生のメンバーフラグなら 2 つの異なる綴りを読んでこれを沈黙させてしまう。
    expect(rowOf('café')?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 不可視文字を含む衝突行の末尾表示で、畳み込み対象のコードポイントを綴って示すこと。
  it('spells the fold-covered code point in an invisible-char collision row tail', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('main'), remote('m\u200bain')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The render lookup mirrors the SANITIZED group key: the ZWSP row
    // shares the `main` group, so its collision tail uses the skeleton
    // escape, which spells the fold-covered `m` as \u{6d}; a lookup on
    // the RAW skeleton would miss the group (count 1, no collision)
    // and fall back to the plain invisible-char escape `m\u{200b}ain`.
    //
    // 日本語
    // 描画時の参照はサニタイズ後のグループキーと対応している: ZWSP 行は main グループに属するので、衝突の末尾表示は
    // スケルトン用のエスケープを使い、畳み込み対象の m を \u{6d} と綴る。生のスケルトンで参照するとグループを見逃し
    // （count 1、衝突なし）、通常の不可視文字エスケープ m\u{200b}ain にフォールバックしてしまう。
    expect(rowOf('main')?.textContent).toContain('(lookalike name)');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-m\u200bain"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove main (hidden characters) \\u{6d}\\u{200b}ain');
  });

  // 【補足】検証: 表でしか分からない見た目の双子を、見た目どおりの文字列で検索できること。
  it('finds table-only ink twins by the text they ink as', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('origin'), remote('or\u{131}g\u{131}n')],
    });
    await openRemotesView();
    // NFKC alone cannot fold the dotless-ı twin; the marking fold must
    // be a search target too, or the flagged row is unreachable by the
    // text the panel displays for it.
    //
    // 日本語
    // NFKC だけではドットなし ı の双子を畳み込めない。印付けに使う畳み込みは検索の対象でもなければならず、
    // そうでないと印の付いた行を、パネルが表示している文字列で探せなくなる。
    setInput('remotes-search', 'origin');
    await flush();
    expect(
      document.body.querySelectorAll('[data-testid="remote-row"]').length,
    ).toBe(2);
  });

  // 【補足】検証: 大文字小文字で非対称な表の双子を、検索語のどの大文字小文字形でも見つけられること。
  it('finds case-asymmetric table twins by every case form of the needle', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('Istanbul'), remote('lstanbul')],
    });
    await openRemotesView();
    // The table maps 'I' → 'l' but carries no lowercase-'i' entry, so a
    // needle folded in a single case misses the twin whose ink-identity
    // lives in the other case's key; both rows carry the lookalike
    // marker, so both must stay reachable by every case form.
    //
    // 日本語
    // 表は 'I' → 'l' を持つが小文字 'i' のエントリはない。そのため検索語を一方の大文字小文字だけで畳み込むと、
    // 見た目の同一性がもう一方のキーにある双子を見逃す。両行に lookalike の印があるので、どの形でも両方見つかる必要がある。
    for (const needle of ['Istanbul', 'istanbul', 'ISTANBUL', 'lstanbul']) {
      setInput('remotes-search', needle);
      await flush();
      expect(
        document.body.querySelectorAll('[data-testid="remote-row"]').length,
      ).toBe(2);
    }
  });

  // 【補足】検証: 印字可能 ASCII 同士の衝突で、畳み込み対象のコードポイントを綴って示すこと。
  it('spells the fold-covered code points for a printable-ASCII collision', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    // The table folds 1→l: two printable-ASCII rows ink alike with
    // NOTHING hidden — the marker copy names a lookalike instead of
    // claiming hidden characters, and the tooltip spells the folded
    // code point (never a no-op tail that would stutter in the
    // aria-label).
    //
    // 日本語
    // 表は 1→l と畳み込む: 印字可能 ASCII の 2 行が、何も隠さずに同じ見た目になる。印の文言は隠し文字を主張せず
    // lookalike を名乗り、ツールチップは畳み込まれたコードポイントを綴る（aria-label で繰り返しになる無意味な末尾は付けない）。
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('remote1'), remote('remotel')],
    });
    await openRemotesView();
    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    const marked = rowOf('remote1');
    expect(marked?.textContent).toContain('(lookalike name)');
    expect(marked?.textContent).not.toContain('(hidden characters)');
    const title = marked
      ?.querySelector('[data-testid="remote-name"]')
      ?.getAttribute('title');
    expect(title).toContain('\\u{31}');
    expect(title).not.toBe('remote1');
    // The remove button's accessible name carries the escape tail once
    // — no doubled name.
    //
    // 日本語
    // 削除ボタンのアクセシブルネームはエスケープの末尾を 1 回だけ含む（名前の重複なし）。
    const aria = document.body
      .querySelector('[data-testid="remote-remove-remote1"]')
      ?.getAttribute('aria-label');
    expect(aria).toContain('\\u{31}');
    expect(aria).not.toContain('remote1 remote1');
  });

  // 【補足】検証: 合字（ligature）を含む行を、見た目どおりの文字列で検索できること。
  it('finds a ligature row by the text it inks as', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [remote('office'), remote('of\u{fb01}ce')],
    });
    await openRemotesView();
    setInput('remotes-search', 'office');
    await flush();
    // The ligature row inks as `office` and must be found by it.
    // 合字の行は office に見えるので、それで見つからなければならない。
    const rows = [
      ...document.body.querySelectorAll('[data-testid="remote-row"]'),
    ];
    expect(rows.length).toBe(2);
    expect(
      rows.some((row) => row.textContent?.includes('(hidden characters)')),
    ).toBe(true);
    // The collision counts are computed over the UNFILTERED list: a
    // search that isolates the ligature row (via its encoded URL) must
    // not strip its marker.
    //
    // 日本語
    // 衝突数は絞り込み前の一覧で計算する: （エンコードされた URL で）合字の行だけを抜き出す検索でも、印を外してはならない。
    setInput('remotes-search', 'of%ef%ac%81ce');
    await flush();
    const isolated = [
      ...document.body.querySelectorAll('[data-testid="remote-row"]'),
    ];
    expect(isolated.length).toBe(1);
    expect(isolated[0]?.textContent).toContain('(hidden characters)');
  });

  // 【補足】検証: 正準等価（NFC/NFD）と文字体系混在の見間違い候補に印を付けること。
  it('marks canonical-equivalence and script-mixing lookalikes', async () => {
    const remote = (name: string) => ({
      name,
      fetchUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      pushUrl: `https://example.com/${encodeURIComponent(name)}/r.git`,
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    });
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        remote('origin'),
        // A Cyrillic \u043e in a Latin name: inks identically to the
        // row above, no invisible character involved.
        //
        // 日本語
        // ラテン文字名の中のキリル文字 \u043e: 上の行と同じ見た目で、不可視文字は関係しない。
        remote('оrigin'),
        // Canonical twins: composed vs decomposed é.
        // 正準等価の双子: 合成済み é と分解された é。
        remote('café'),
        remote('cafe\u0301'),
        // A legitimate non-ASCII name must NOT be marked.
        // 正当な非 ASCII 名には印を付けてはならない。
        remote('上游'),
      ],
    });
    await openRemotesView();

    const rowOf = (name: string) =>
      document.body.querySelector(`[data-testid="remote-remove-${name}"]`)
        ?.parentElement;
    // The plain Latin row stays unmarked; its Cyrillic twin is marked
    // and its tooltip spells the confusable out as a codepoint.
    //
    // 日本語
    // 普通のラテン文字の行は印なし。キリル文字の双子には印が付き、ツールチップは紛らわしい文字をコードポイントで綴る。
    expect(rowOf('origin')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('оrigin')?.textContent).toContain('(hidden characters)');
    expect(
      rowOf('оrigin')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{43e}');
    // Canonical twins: the decomposed (NFD) row is marked — the unusual
    // spelling carries the marker, like the ZWSP precedent — while the
    // NFC row stays plain.
    //
    // 日本語
    // 正準等価の双子: 分解（NFD）側の行に印が付き（ZWSP の先例と同じく、珍しい綴りの側が印を持つ）、NFC 側の行はそのまま。
    expect(rowOf('café')?.textContent).not.toContain('(hidden characters)');
    expect(rowOf('cafe\u0301')?.textContent).toContain('(hidden characters)');
    expect(
      rowOf('cafe\u0301')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toContain('\\u{301}');
    // The legitimate non-ASCII name renders as itself, unmarked.
    // 正当な非 ASCII 名はそのまま表示され、印なし。
    expect(rowOf('上游')?.textContent).not.toContain('(hidden characters)');
    expect(
      rowOf('上游')
        ?.querySelector('[data-testid="remote-name"]')
        ?.getAttribute('title'),
    ).toBe('上游');
  });

  // 【補足】検証: サニタイズ後に名前が衝突する行同士を、印・ツールチップ・aria-label で見分けられること。
  it('tells apart rows whose sanitized names collide', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // A ZWSP lookalike of the row above: both sanitize to "origin",
          // so the marker, the tooltip and the aria-label must carry what
          // distinguishes the two identities.
          //
          // 日本語
          // 上の行の ZWSP 入り見間違い版: どちらも "origin" にサニタイズされるので、印・ツールチップ・aria-label が
          // 2 つの実体を区別するものを持たなければならない。
          name: 'ori\u200bgin',
          fetchUrl: 'https://example.com/evil/r.git',
          pushUrl: 'https://example.com/evil/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          name: 'mirror',
          fetchUrl: 'https://example.com/m/r.git',
          pushUrl: 'https://example.com/m/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // Same URL as mirror modulo a ZWSP: the name marker cannot fire,
          // so the URL tooltip must carry the distinction.
          //
          // 日本語
          // mirror と ZWSP だけ違う URL: 名前の印は発動しないので、URL のツールチップが区別を担わなければならない。
          name: 'mirror2',
          fetchUrl: 'https://example.com/m/\u200br.git',
          pushUrl: 'https://example.com/m/\u200br.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();

    const plain = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    )?.parentElement;
    const lookalike = document.body.querySelector(
      '[data-testid="remote-remove-ori\u200bgin"]',
    )?.parentElement;
    expect(plain?.textContent).toContain('origin');
    expect(plain?.textContent).not.toContain('(hidden characters)');
    expect(lookalike?.textContent).toContain('origin (hidden characters)');
    // The tooltip names the raw name with its invisible character as a
    // visible codepoint escape; an ordinary name tooltips as itself so a
    // truncated name stays readable.
    //
    // 日本語
    // ツールチップは不可視文字入りの生の名前を、目に見えるコードポイントのエスケープで示す。普通の名前は
    // そのままツールチップに出すので、切り詰められた名前も読める。
    expect(
      lookalike?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('ori\\u{200b}gin');
    expect(
      plain?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('origin');
    // URLs that differ only by invisible characters tooltip differently.
    // 不可視文字だけが異なる URL は、異なるツールチップになる。
    const mirrorUrl = document.body
      .querySelector('[data-testid="remote-remove-mirror"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    const mirror2Url = document.body
      .querySelector('[data-testid="remote-remove-mirror2"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(mirrorUrl?.getAttribute('title')).toBe(
      'https://example.com/m/r.git',
    );
    expect(mirror2Url?.getAttribute('title')).toContain('\\u{200b}');
    expect(mirror2Url?.getAttribute('title')).not.toBe(
      mirrorUrl?.getAttribute('title'),
    );

    // The clean twin carries the collision marker too: an invisible
    // character in its lookalike must not disarm the evidence on the
    // row a mistyped click would actually hit.
    //
    // 日本語
    // クリーンな双子にも衝突の印が付く: 見間違い版の不可視文字が、誤クリックで実際に押されてしまう行の証拠を無効にしてはならない。
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (lookalike name)');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-ori\u200bgin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (hidden characters) ori\\u{200b}gin');

    // Removal still targets the raw configured name.
    // 削除は依然として設定上の生の名前を対象にする。
    clickTestId('remote-remove-ori\u200bgin');
    clickTestId('remote-remove-ori\u200bgin');
    await flush();
    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'ori\u200bgin',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
  });

  // 【補足】検証: 空白だけが異なる名前の行同士を見分けられること。
  it('tells apart rows whose names differ only by whitespace', async () => {
    // CSS collapses edge whitespace out of the inked text, so `origin`
    // and `origin ` present one row and one aria-label — the exact
    // hand-edited-config threat the hidden-characters marker exists for.
    //
    // 日本語
    // CSS は端の空白を描画テキストから詰めるので、origin と "origin " は同じ行・同じ aria-label に見える。
    // これはまさに hidden-characters の印が想定する、手で編集された設定ファイルによる脅威。
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          name: 'origin ',
          fetchUrl: 'https://example.com/evil/r.git',
          pushUrl: 'https://example.com/evil/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // URLs differing only by whitespace must not tooltip identically.
          // 空白だけが異なる URL が同じツールチップになってはならない。
          name: 'mirror',
          fetchUrl: 'https://example.com/m/r.git',
          pushUrl: 'https://example.com/m/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          name: 'mirror2',
          fetchUrl: 'https://example.com/m/r.git ',
          pushUrl: 'https://example.com/m/r.git ',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
        {
          // An internal whitespace run renders collapsed, and the search
          // must still find the row by its displayed (collapsed) text.
          //
          // 日本語
          // 内部の空白の連続は詰めて描画され、検索も表示どおりの（詰めた）文字列でその行を見つけなければならない。
          name: 'upstream  x',
          fetchUrl: 'https://example.com/u/r.git',
          pushUrl: 'https://example.com/u/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();

    const plain = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    )?.parentElement;
    const padded = document.body.querySelector(
      '[data-testid="remote-remove-origin "]',
    )?.parentElement;
    expect(plain?.textContent).not.toContain('(hidden characters)');
    expect(padded?.textContent).toContain('(hidden characters)');
    // The tooltip and the aria-label spell the whitespace out as a
    // codepoint escape, so the two identities stay tellable apart.
    //
    // 日本語
    // ツールチップと aria-label は空白をコードポイントのエスケープで綴るので、2 つの実体を見分けられる。
    expect(
      padded?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('origin\\u{20}');
    expect(
      plain?.querySelector('[class*="remoteName"]')?.getAttribute('title'),
    ).toBe('origin');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin "]')
        ?.getAttribute('aria-label'),
    ).toBe('Remove origin (hidden characters) origin\\u{20}');

    // URLs differing only by whitespace tooltip differently, with the
    // whitespace spelled out as a codepoint escape.
    //
    // 日本語
    // 空白だけが異なる URL は、空白をコードポイントのエスケープで綴った異なるツールチップになる。
    const mirrorUrl = document.body
      .querySelector('[data-testid="remote-remove-mirror"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    const mirror2Url = document.body
      .querySelector('[data-testid="remote-remove-mirror2"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(mirrorUrl?.getAttribute('title')).toBe(
      'https://example.com/m/r.git',
    );
    expect(mirror2Url?.getAttribute('title')).toBe(
      'https://example.com/m/r.git\\u{20}',
    );

    // The search finds a whitespace-collapsed name by its displayed text.
    // 検索は空白が詰められた名前を、表示どおりの文字列で見つける。
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    expect(search).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(search, 'upstream x');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    const internalRow = document.body.querySelector(
      '[data-testid="remote-remove-upstream  x"]',
    );
    expect(internalRow).toBeTruthy();
    // The internal run gets the same marker treatment: the row flags, and
    // the tooltip and aria-label spell the run out as codepoint escapes.
    //
    // 日本語
    // 内部の空白の連続も同じ扱い: 行に印が付き、ツールチップと aria-label はその連続をコードポイントのエスケープで綴る。
    expect(internalRow?.parentElement?.textContent).toContain(
      '(hidden characters)',
    );
    expect(
      internalRow?.parentElement
        ?.querySelector('[class*="remoteName"]')
        ?.getAttribute('title'),
    ).toBe('upstream\\u{20}\\u{20}x');
    expect(internalRow?.getAttribute('aria-label')).toBe(
      'Remove upstream x (hidden characters) upstream\\u{20}\\u{20}x',
    );
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(search, '');
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Removal still targets the raw configured name, padding included.
    // 削除は依然として、パディング（前後の空白）も含めた設定上の生の名前を対象にする。
    clickTestId('remote-remove-origin ');
    clickTestId('remote-remove-origin ');
    await flush();
    expect(workspaceGitRemoteRemove).toHaveBeenCalledWith(
      'origin ',
      undefined,
      GIT_REMOTE_MUTATION_FETCH_TIMEOUT_MS,
    );
  });

  // 【補足】検証: 設定書き込みで削除が失敗した場合でも、ブランチ一覧を再取得すること。
  it('refreshes the branch list when a remove fails on the config write', async () => {
    // git deletes refs/remotes/<name>/* before removing the config
    // section, so a lock-failed section write leaves the branch list
    // stale even though the remote row itself survives.
    //
    // 日本語
    // git は設定セクションを削除する前に refs/remotes/<name>/ 以下の ref を消す。そのため、ロック失敗でセクションの
    // 書き込みが失敗すると、リモートの行自体は残っていてもブランチ一覧は古くなる。
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((_, reject) => (release = reject)),
    );
    await openRemotesView();
    const branchCalls = workspaceGitBranches.mock.calls.length;
    const remoteCalls = workspaceGitRemotes.mock.calls.length;
    const statusCalls = workspaceGit.mock.calls.length;
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // jsdom never blurs a control when it becomes disabled, unlike real
    // browsers: simulate the in-flight blur so the settle restore is
    // what puts focus back.
    //
    // 日本語
    // jsdom は実ブラウザと違い、コントロールが無効化されてもフォーカスを外さない（blur しない）。
    // 実行中の blur を模擬し、完了時の復元がフォーカスを戻すことを確かめる。
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    await act(async () => {
      release?.(
        new DaemonHttpError(
          409,
          {
            error: 'git_config_write_failed',
            message: "error: Could not remove config section 'remote.origin'",
          },
          'POST /workspaces/:workspace/git/remote/remove: git_config_write_failed',
        ),
      );
    });
    await flush();
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(branchCalls);
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCalls);
    // The remote list is not stale here (the section survived): no re-read.
    // ここではリモート一覧は古くない（セクションは残った）: 再読み取りしない。
    expect(workspaceGitRemotes.mock.calls.length).toBe(remoteCalls);
    // ...and the surviving row's button takes the focus back.
    // …そして残った行のボタンがフォーカスを取り戻す。
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    );
  });

  // 【補足】検証: 削除ボタンが一度もフォーカスを持たなかった場合、検索欄のフォーカスに触れないこと。
  it('leaves search focus alone when the remove button never held focus', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    act(() => {
      search?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // Programmatic/Safari-style activation never moved focus onto the row
    // button, so the settle effect must not move it anywhere either.
    //
    // 日本語
    // プログラム的／Safari 風の起動では行のボタンにフォーカスが移っていないので、完了時の effect もフォーカスをどこにも動かしてはならない。
    expect(document.activeElement).toBe(search);
  });

  // 【補足】検証: 実行中にユーザーが検索欄へフォーカスを移したら、完了時にそれを奪わないこと。
  it('leaves search focus alone when the user re-lent it mid-flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // jsdom never blurs a control when it becomes disabled, unlike real
    // browsers: simulate the in-flight blur, then move focus where a
    // user would — the search box never disables during a mutation.
    //
    // 日本語
    // jsdom は実ブラウザと違い、無効化されたコントロールを blur しない。実行中の blur を模擬した後、ユーザーがするように
    // フォーカスを移す（検索欄は操作中も無効化されない）。
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    act(() => {
      search?.focus();
    });
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    // The settle restore must not yank focus out of the search box.
    // 完了時の復元は検索欄からフォーカスを奪ってはならない。
    expect(document.activeElement).toBe(search);
  });

  // 【補足】検証: 追加の実行中に検索欄へフォーカスを移した場合も、完了時にそれを奪わないこと。
  it('leaves search focus alone when the user re-lent it during an add', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const search = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search remotes"]',
    );
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      urlInput?.focus();
    });
    clickTestId('remote-add-submit');
    await flush();
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    act(() => {
      search?.focus();
    });
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(document.activeElement).toBe(search);
  });

  // 【補足】検証: 実行中にポップオーバーの操作不能な枠をクリックしてフォーカスが移った場合は、復元を実行すること。
  it('restores focus when the user focused inert popover chrome mid-flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // Chromium focuses the dialog container on a mousedown onto inert
    // chrome (Radix FocusScope gives it tabIndex=-1): that is not a
    // control the user re-lent focus to, so the settle restore must
    // still run — the back button once the row unmounts.
    //
    // 日本語
    // Chromium は操作不能な枠（inert chrome）への mousedown でダイアログのコンテナにフォーカスする
    // （Radix の FocusScope が tabIndex=-1 を与えるため）。これはユーザーが意図してフォーカスを渡したコントロールではないので、
    // 完了時の復元は実行されなければならない。行がアンマウントされたら戻るボタンへ。
    const chrome = document.body.querySelector<HTMLElement>(
      '[data-test-popover-content]',
    );
    act(() => {
      chrome?.focus();
    });
    expect(document.activeElement).toBe(chrome);
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  // 【補足】検証: 実行中にワークスペースが切り替わったら、リモート画面をリセットし、フォーカスを一切復元しないこと。
  it('resets the remotes view and restores no focus after a workspace switch', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    const onBranchChanged = vi.fn();
    await openRemotesView({ gitCwd: '/repo', onBranchChanged });
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The workspace switches while the mutation is in flight: the view
    // resets to branches, so focus lent to workspace A's control can
    // never be restored onto workspace B's panel — carried by the view
    // reset plus the settle effect's view-exit clearing.
    //
    // 日本語
    // 操作の実行中にワークスペースが切り替わる: 画面はブランチ画面にリセットされるので、ワークスペース A の
    // コントロールに渡されたフォーカスがワークスペース B のパネルに復元されることはありえない。これは画面リセットと、
    // 完了時 effect による画面離脱時のクリアが担う。
    mount({ gitCwd: '/repo2' });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    // The settle lands after the switch: it must not move focus ANYWHERE
    // (search box, back button, a re-rendered row). The saved target was
    // cleared at view-exit, and a ref-restore onto a detached node is a
    // no-op by construction, so any movement at all is the bug — an
    // equality on the pre-settle element falsifies every restore shape
    // that could reach an attached node, where `not.toBe(one testid)`
    // falsified none.
    // Switching gitCwd also re-runs the open effect (its fetch callbacks
    // changed), scheduling another 50ms search autofocus. Let it land
    // before sampling, so the assertion measures the settle effect rather
    // than that timer.
    //
    // 日本語
    // 完了は切り替えの後に届く: フォーカスを「どこにも」動かしてはならない（検索欄、戻るボタン、再描画された行）。
    // 保存していた対象は画面離脱時にクリア済みで、切り離されたノードへの ref 復元は構造上何もしないので、
    // 少しでも動けばバグ。完了前の要素との等価比較なら、接続されたノードに届きうるすべての復元パターンを検出できる
    // （not.toBe(特定の testid) では何も検出できなかった）。
    // gitCwd の切り替えは開いたときの effect も再実行させ（取得コールバックが変わるため）、50ms の検索欄オートフォーカスを
    // 再度予約する。サンプリング前にそれを済ませ、検証がそのタイマーではなく完了時 effect を測るようにする。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    const activeBefore = document.activeElement;
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo2', remotes: [] });
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(activeBefore);
    // The cross-workspace staleness guard is what drops the late
    // response: workspace A's success must never reach workspace B's
    // footer, branches, or callback.
    //
    // 日本語
    // 遅れた応答を捨てるのはワークスペース横断の古さガード: ワークスペース A の成功が、ワークスペース B の
    // フッター・ブランチ・コールバックに届いてはならない。
    expect(footerText()).not.toContain('Removed remote origin');
    expect(onBranchChanged).not.toHaveBeenCalled();
  });

  // 【補足】検証: 拒否後の再取得は await する再読み取りの前に発行され、await 中の切り替え後に発行されないこと。
  it('issues the post-refusal refresh before the awaited re-read, not after a mid-await switch', async () => {
    let releaseReRead: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockRejectedValueOnce(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "No such remote: 'origin'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    mountWithBranches(undefined, { gitCwd: '/repo' });
    await flush();
    clickTestId('branch-picker-manage-remotes');
    await flush();
    // Hold the catch's silent re-read so the workspace switch lands
    // INSIDE its await. The branch/status refresh must have been
    // issued in the same synchronous block as the staleness guard;
    // issued after the await instead, it would carry the old closure's
    // cwd and seed workspace B's panel with A's branches.
    //
    // 日本語
    // catch の静かな再読み取りを保留させ、ワークスペースの切り替えがその await の「最中」に起きるようにする。
    // ブランチ/ステータスの再取得は、古さガードと同じ同期ブロック内で発行されていなければならない。await の後に
    // 発行すると古いクロージャの cwd を持ったままになり、ワークスペース B のパネルに A のブランチを入れてしまう。
    // 【補足】クロージャ（closure）は関数が作られた時点の変数を捕まえ続けるので、await を挟むと古い値を使う危険がある。
    workspaceGitRemotes.mockImplementationOnce(
      () => new Promise((resolve) => (releaseReRead = resolve)),
    );
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    mount({ gitCwd: '/repo2' });
    await flush();
    const branchCallsAtSwitch = workspaceGitBranches.mock.calls.length;
    await act(async () => {
      releaseReRead?.({ v: 2, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    for (const call of workspaceGitBranches.mock.calls.slice(
      branchCallsAtSwitch,
    )) {
      expect(call[0]).not.toBe('/repo');
    }
  });

  // 【補足】検証: 削除後の検証でセクションが残っていた場合もブランチ一覧を再取得すること。
  it('refreshes the branch list when the removal verification survives', async () => {
    // git exits 0 over a split section after deleting the tracking refs:
    // the row survives (silent re-read) AND the branch list is stale.
    //
    // 日本語
    // git はセクションが分割された設定に対し、追跡 ref を消した後で終了コード 0 を返す: 行は残り（静かな再読み取り）、かつブランチ一覧は古い。
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_still_configured',
          message: 'remote still configured after removal',
        },
        'POST /workspaces/:workspace/git/remote/remove: remote_still_configured',
      ),
    );
    await openRemotesView();
    const branchCalls = workspaceGitBranches.mock.calls.length;
    const remoteCalls = workspaceGitRemotes.mock.calls.length;
    const statusCalls = workspaceGit.mock.calls.length;
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(workspaceGitBranches.mock.calls.length).toBeGreaterThan(branchCalls);
    expect(workspaceGit.mock.calls.length).toBeGreaterThan(statusCalls);
    expect(workspaceGitRemotes.mock.calls.length).toBeGreaterThan(remoteCalls);
  });

  // 【補足】検証: 静かな再読み取り自体が失敗しても、行と入力途中の内容を残すこと。
  it('keeps rows and draft when the silent re-read itself fails', async () => {
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    // The background re-read the refusal triggers fails (draining daemon):
    // a silent read must neither raise the placeholder nor replace the
    // usable rows and the typed draft with its own error.
    //
    // 日本語
    // 拒否が引き起こしたバックグラウンド再読み取りが失敗する（デーモン終了処理中）: 静かな読み取りは
    // ローディング表示を出してはならず、使える行と入力途中の内容を自分のエラーで置き換えてもならない。
    workspaceGitRemotes.mockRejectedValue(
      new DaemonHttpError(
        503,
        {
          error: 'workspace_runtime_unavailable',
          message: 'runtime unavailable',
        },
        'GET /workspaces/:workspace/git/remotes: workspace_runtime_unavailable',
      ),
    );
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    // The typed draft survives the failed silent re-read (not just the
    // form's existence).
    //
    // 日本語
    // 入力途中の内容は失敗した静かな再読み取りを生き延びる（フォームが存在するだけでなく）。
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.value,
    ).toBe('fork');
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-url"]',
      )?.value,
    ).toBe('https://example.com/f/r.git');
    expect(document.body.textContent).not.toContain('runtime unavailable');
  });

  // 【補足】検証: 操作の実行中は追加フォームの入力欄が無効化されること。
  it('disables the add inputs while a mutation is in flight', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    expect(nameInput).toBeTruthy();
    expect(urlInput).toBeTruthy();
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    clickTestId('remote-add-submit');
    await flush();
    expect(nameInput?.disabled).toBe(true);
    expect(urlInput?.disabled).toBe(true);
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.disabled,
    ).toBe(false);
  });

  // 【補足】検証: 削除成功後、フォーカスが戻るボタンに復元されること。
  it('restores focus to the back button after a successful removal', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeNull();
    // The row is gone with its focused button: land on the panel's back
    // button rather than document.body.
    //
    // 日本語
    // 行はフォーカスされたボタンごと消えた: document.body ではなくパネルの戻るボタンに着地させる。
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  // 【補足】検証: 拒否された削除で行がアンマウントされた場合も、フォーカスを戻るボタンに復元すること。
  it('restores focus to the back button when a refused removal unmounts the row', async () => {
    // no_such_remote: the silent re-read drops the ghost row, so the
    // settle-time focus restore must land on the back button, not on a
    // remove button that is about to unmount.
    //
    // 日本語
    // no_such_remote: 静かな再読み取りが幽霊行を消すので、完了時のフォーカス復元はアンマウント直前の削除ボタンではなく戻るボタンに着地しなければならない。
    workspaceGitRemoteRemove.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'no_such_remote', message: "error: No such remote: 'gone'" },
        'POST /workspaces/:workspace/git/remote/remove: no_such_remote',
      ),
    );
    await openRemotesView();
    // The silent re-read after the refusal converges on the terminal's
    // truth: origin is gone.
    //
    // 日本語
    // 拒否後の静かな再読み取りはターミナル側の事実に収束する: origin は消えている。
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    const button = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="remote-remove-origin"]',
    );
    act(() => {
      button?.focus();
    });
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  // 【補足】検証: 操作完了後、追加フォームにフォーカスが復元されること。
  it('restores add-form focus after a mutation settles', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    expect(nameInput).toBeTruthy();
    expect(urlInput).toBeTruthy();
    act(() => {
      setter?.call(nameInput, 'fork');
      nameInput?.dispatchEvent(new Event('input', { bubbles: true }));
      setter?.call(urlInput, 'https://example.com/f/r.git');
      urlInput?.dispatchEvent(new Event('input', { bubbles: true }));
      urlInput?.focus();
    });
    act(() => {
      urlInput?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    // The success path clears the draft and puts focus on the name input
    // for the next remote, instead of leaving it on document.body.
    //
    // 日本語
    // 成功経路は入力内容をクリアし、次のリモートのために名前入力欄にフォーカスを置く（document.body に放置しない）。
    expect(document.activeElement).toBe(nameInput);
  });

  // 【補足】検証: IME（日本語入力など）の変換確定の Enter では追加フォームを送信しないこと。
  it('does not submit the add form on an IME-owned Enter', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    setInput('remote-add-name', 'shangyou');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    // An IME-owned Enter commits the composition, not the form — in both
    // shapes the house documents (isComposing, and WebKit's keyCode 229
    // with isComposing already false).
    //
    // 日本語
    // IME が所有する Enter は変換を確定するもので、フォームを送信するものではない。このコードベースが扱う 2 つの形の両方で:
    // isComposing、および isComposing がすでに false になっている WebKit の keyCode 229。
    // 【補足】日本語入力で変換確定のために押した Enter で送信されてしまうのを防ぐ、日本語利用者にとって重要な挙動。
    act(() => {
      nameInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          isComposing: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    act(() => {
      nameInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 229,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    // The URL input carries the identical guard.
    // URL 入力欄にも同じガードがある。
    const urlInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-url"]',
    );
    act(() => {
      urlInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          isComposing: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    act(() => {
      urlInput?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 229,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).not.toHaveBeenCalled();
    // A plain Enter still submits — the guard does not swallow the real
    // key.
    //
    // 日本語
    // 普通の Enter は送信する。ガードは本物のキーを飲み込まない。
    act(() => {
      nameInput?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    expect(workspaceGitRemoteAdd).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証: Shadow DOM のポータルルート内でもフォーカス復元が正しく働くこと。
  it('restores focus inside a shadow-portal root', async () => {
    // In the shadowDom/{portals:true} embedding the popover content lives
    // in a shadow root: document.activeElement retargets to the host and
    // document.body lookups cannot cross the boundary, so the focus
    // capture and restore must resolve from the content's own root.
    //
    // 日本語
    // shadowDom/{portals:true} 埋め込みでは、ポップオーバーの中身は shadow root 内にある。document.activeElement は
    // ホスト要素に付け替えられ（retarget）、document.body からの検索は境界を越えられないので、フォーカスの記録と復元は
    // 中身自身のルートから解決しなければならない。
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    workspaceGitBranches.mockResolvedValue(BRANCHES);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    container = document.createElement('div');
    shadow.appendChild(container);
    root = createRoot(container);
    mount();
    try {
      await flush();
      // The open-time autofocus timer must land before focus moves.
      // 開いたときのオートフォーカスのタイマーは、フォーカスが動く前に済ませておく必要がある。
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      const manage = shadow.querySelector(
        '[data-testid="branch-picker-manage-remotes"]',
      );
      act(() => {
        manage?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();
      const button = shadow.querySelector<HTMLButtonElement>(
        '[data-testid="remote-remove-origin"]',
      );
      expect(button).toBeTruthy();
      act(() => {
        button?.focus();
      });
      expect(shadow.activeElement).toBe(button);
      act(() => {
        button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();
      act(() => {
        shadow
          .querySelector('[data-testid="remote-remove-origin"]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();
      expect(
        shadow.querySelector('[data-testid="remote-remove-origin"]'),
      ).toBeNull();
      // The row is gone with its focused button: the restore lands on the
      // panel's back button INSIDE the shadow root — not the host, and
      // not document.body.
      //
      // 日本語
      // 行はフォーカスされたボタンごと消えた: 復元は shadow root 内のパネルの戻るボタンに着地する。ホストでも document.body でもない。
      expect(shadow.activeElement).toBe(
        shadow.querySelector('[data-testid="remotes-back"]'),
      );
    } finally {
      host.remove();
    }
  });

  // 【補足】検証: 操作中に閉じられた場合、マウントされている別のポップオーバーにフォーカスを復元しないこと。
  it('does not restore focus into another mounted popover after a mid-mutation dismissal', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteAdd.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    // Focus the URL input so the mutation remembers it as the restore
    // target.
    //
    // 日本語
    // URL 入力欄にフォーカスし、操作がそれを復元対象として記憶するようにする。
    act(() => {
      document.body
        .querySelector<HTMLInputElement>('input[data-testid="remote-add-url"]')
        ?.focus();
    });
    clickTestId('remote-add-submit');
    await flush();
    // Dismiss mid-flight: the content unmounts, and the settle must not
    // fall back to a document-wide lookup that can land on ANOTHER
    // popover instance's control.
    //
    // 日本語
    // 実行中に閉じる: 中身はアンマウントされ、完了時に、別のポップオーバーのコントロールに着地しうる文書全体の検索へフォールバックしてはならない。
    mount({ open: false });
    await flush();
    const foreign = document.createElement('input');
    foreign.setAttribute('data-testid', 'remote-add-name');
    document.body.appendChild(foreign);
    try {
      await act(async () => {
        release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
      });
      await flush();
      expect(document.activeElement).not.toBe(foreign);
    } finally {
      foreign.remove();
    }
  });

  // 【補足】検証: リモート管理行が busy でフォーカスできないときは、検索欄にフォールバックすること。
  it('falls back to the search box when the manage row is busy', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The mutation is still in flight, so the manage row is disabled and
    // cannot take focus: the search box must.
    //
    // 日本語
    // 操作はまだ実行中なので管理行は無効化されフォーカスを受け取れない: 検索欄が受け取らなければならない。
    clickTestId('remotes-back');
    await flush();
    expect(document.activeElement).toBe(
      document.body.querySelector(
        'input[placeholder="Search for branches and actions"]',
      ),
    );
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
  });

  // 【補足】検証: 確認準備済みの行が絞り込みで一覧から外れたら、確認を解除すること。
  it('disarms the armed confirm when its row leaves the filtered list', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        defaultRemotesResult().remotes[0]!,
        {
          name: 'upstream',
          fetchUrl: 'https://example.com/u/r.git',
          pushUrl: 'https://example.com/u/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    clickTestId('remote-remove-upstream');
    expect(
      document.body.querySelector('[data-testid="remote-remove-upstream"]')
        ?.textContent,
    ).toContain('Confirm');
    // Filter the armed row out: the arm must not survive as a pre-armed
    // trap for the next single click.
    //
    // 日本語
    // 準備済みの行を絞り込みで外す: 準備状態が、次の 1 回クリックを待つ罠として残ってはならない。
    setInput('remotes-search', 'origin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-upstream"]'),
    ).toBeNull();
    setInput('remotes-search', '');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-upstream"]')
        ?.textContent,
    ).not.toContain('Confirm');
  });

  // 【補足】検証: 最初の（静かでない）リモート読み取りではローディング状態を表示すること。
  it('shows the loading state on the first non-silent remotes read', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemotes.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    mountWithBranches();
    await flush();
    clickTestId('branch-picker-manage-remotes');
    await flush();
    const content = document.body.querySelector('[data-test-popover-content]');
    expect(content?.textContent).toContain('Loading remotes');
    expect(content?.textContent).not.toContain('No remotes configured');
    expect(
      document.body.querySelector('input[data-testid="remote-add-name"]'),
    ).toBeNull();
    await act(async () => {
      release?.(defaultRemotesResult());
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
  });

  // 【補足】検証: リモートの読み取りはワークスペースの cwd を対象にすること。
  it('scopes the remotes read to the workspace cwd', async () => {
    await openRemotesView({ gitCwd: '/repo/wt' });
    expect(workspaceGitRemotes).toHaveBeenCalledWith('/repo/wt');
  });

  // 【補足】検証: リモート画面に入ると、残っていた pull の解決パネルを消すこと。
  it('clears a standing pull-resolution panel when entering the view', async () => {
    workspaceGitPull.mockRejectedValueOnce(dirtyTreeError());
    mountWithBranches();
    await flush();
    clickButton('Update Project');
    await flush();
    expect(document.body.textContent).toContain('Stash Changes and Update');

    clickTestId('branch-picker-manage-remotes');
    await flush();
    expect(document.body.textContent).not.toContain('Stash Changes and Update');
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
  });

  // 【補足】検証: 追加を送信すると、待機中の削除確認が解除されること。
  it('disarms a pending remove confirm when an add is submitted', async () => {
    workspaceGitRemoteAdd.mockResolvedValue(defaultRemotesResult());
    await openRemotesView();
    clickTestId('remote-remove-origin');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).not.toContain('Confirm');
  });

  // 【補足】検証: 設定ファイル由来の git エラー文は、フッターに出す前にサニタイズすること。
  it('sanitizes config-sourced git error text before the footer', async () => {
    workspaceGitRemoteAdd.mockRejectedValue(
      new DaemonHttpError(
        409,
        {
          error: 'remote_already_exists',
          message: 'error: remote ori\u200bgin already exists.',
        },
        'POST /workspaces/:workspace/git/remote: remote_already_exists',
      ),
    );
    await openRemotesView();
    setInput('remote-add-name', 'ori\u200bgin');
    setInput('remote-add-url', 'https://example.com/o/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(footerText()).toContain('already exists');
    expect(footerText()).not.toContain('ori\u200bgin');
  });

  // 【補足】検証: 削除ボタンは、ブランチ一覧の再取得を待たずに解放されること。
  it('releases the remove buttons without awaiting the branch refresh', async () => {
    workspaceGitRemoteRemove.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [],
    });
    await openRemotesView();
    // Installed AFTER the mount's seeding: mountWithBranches re-seeds
    // workspaceGitBranches via mockResolvedValue (which REPLACES the
    // implementation), so the never-resolving listing must be the LAST
    // word before the removal's background refresh picks it up.
    //
    // 日本語
    // マウント時の初期化の「後」に設定する: mountWithBranches は mockResolvedValue（実装を「置き換える」）で
    // workspaceGitBranches を再設定するので、解決しない一覧読み取りは、削除のバックグラウンド再取得が拾う前の最後の設定でなければならない。
    workspaceGitBranches.mockImplementation(() => new Promise(() => {}));
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    // The branch-listing round trip must not hold the remotes view
    // hostage: busy clears as soon as the removal lands.
    //
    // 日本語
    // ブランチ一覧の往復がリモート画面を人質に取ってはならない: busy は削除が完了した時点で解除される。
    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="remotes-back"]',
      )?.disabled,
    ).toBe(false);
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[data-testid="remote-add-name"]',
      )?.disabled,
    ).toBe(false);
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  // 【補足】検証: 追加成功後に検索フィルタがクリアされること。
  it('clears the search filter after a successful add', async () => {
    workspaceGitRemoteAdd.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      remotes: [
        {
          name: 'fork',
          fetchUrl: 'https://example.com/f/r.git',
          pushUrl: 'https://example.com/f/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    setInput('remotes-search', 'upstream');
    await flush();
    setInput('remote-add-name', 'fork');
    setInput('remote-add-url', 'https://example.com/f/r.git');
    clickTestId('remote-add-submit');
    await flush();
    expect(
      document.body.querySelector<HTMLInputElement>(
        'input[placeholder="Search remotes"]',
      )?.value,
    ).toBe('');
    expect(
      document.body.querySelector('[data-testid="remote-remove-fork"]'),
    ).toBeTruthy();
  });

  // 【補足】検証: 検索語も行と同じ方法でサニタイズされること。
  it('sanitizes the search needle the way the rows are sanitized', async () => {
    await openRemotesView();
    setInput('remotes-search', 'ori\u200bgin');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
  });

  // 【補足】検証: 検索が追加設定バッジのテキストにも一致すること。
  it('matches the search against the extras badge text', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
          partialCloneFilter: 'blob:none',
        },
      ],
    });
    await openRemotesView();
    setInput('remotes-search', 'blob:none');
    await flush();
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]'),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('No remotes match');
  });

  // 【補足】検証: Escape は段階的に働くこと。1 回目は削除確認を解除し、2 回目で画面を出る（どちらもポップオーバーは閉じない）。
  it('disarms the confirm with Escape before leaving the view', async () => {
    const onOpenChange = vi.fn();
    await openRemotesView({ onOpenChange });
    clickTestId('remote-remove-origin');
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).toContain('Confirm');
    const content = document.body.querySelector('[data-test-popover-content]');
    act(() => {
      content?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    // The armed tier consumed the cancelable Escape: no dismissal fired.
    // 準備済み段階が cancelable な Escape を消費した: 閉じる処理は発火していない。
    expect(onOpenChange).not.toHaveBeenCalled();
    // The universal cancel disarms the destructive confirm instead of
    // throwing the user out of the view.
    //
    // 日本語
    // 共通のキャンセル操作は、ユーザーを画面から追い出すのではなく破壊的な確認を解除する。
    expect(
      document.body.querySelector('[data-testid="remote-remove-origin"]')
        ?.textContent,
    ).not.toContain('Confirm');
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
    // The next Escape takes the view tier.
    // 次の Escape は画面段階が受け取る。
    act(() => {
      content?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    // The view tier prevented it too: still no popover dismissal.
    // 画面段階もそれを preventDefault した: やはりポップオーバーは閉じない。
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  // 【補足】検証: IME 変換中の Escape は変換の取り消しに使われ、画面を閉じたりしないこと。
  it('lets an IME-owned Escape cancel the composition without tearing down the view', async () => {
    const onOpenChange = vi.fn();
    await openRemotesView({ onOpenChange });
    setInput('remote-add-name', 'shangyou');
    const nameInput = document.body.querySelector<HTMLInputElement>(
      'input[data-testid="remote-add-name"]',
    );
    // A composition-cancelling Escape (isComposing) must be masked from
    // the capture-phase dismiss layer: no view teardown, no dismissal,
    // and the native composition cancel is not suppressed. The mask
    // restores the key before the event reaches the focused input.
    //
    // 日本語
    // 変換を取り消す Escape（isComposing）は、キャプチャフェーズの閉じるレイヤーから隠されなければならない:
    // 画面の破棄も閉じる処理もなく、ネイティブの変換取り消しも抑止されない。マスクはイベントがフォーカス中の入力欄に届く前にキーを元に戻す。
    const composing = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => {
      nameInput?.dispatchEvent(composing);
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(composing.defaultPrevented).toBe(false);
    expect(composing.key).toBe('Escape');
    expect(nameInput?.value).toBe('shangyou');
    // The WebKit shape: keyCode 229 with isComposing already false.
    // WebKit の形: keyCode 229 で isComposing はすでに false。
    const webkit = new KeyboardEvent('keydown', {
      key: 'Escape',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      nameInput?.dispatchEvent(webkit);
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(webkit.defaultPrevented).toBe(false);
    // A plain Escape still takes the view tier — the mask only covers
    // IME-owned keydowns.
    //
    // 日本語
    // 普通の Escape は画面段階が受け取る。マスクが覆うのは IME 所有の keydown だけ。
    const plain = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      nameInput?.dispatchEvent(plain);
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="remotes-back"]'),
    ).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(plain.defaultPrevented).toBe(true);
  });

  // 【補足】検証: ブランチ画面で preventDefault されない Escape はポップオーバーを閉じること。
  it('dismisses the popover on an un-prevented Escape from the branches view', async () => {
    const onOpenChange = vi.fn();
    mountWithBranches(BRANCHES, { onOpenChange });
    await flush();
    const content = document.body.querySelector('[data-test-popover-content]');
    act(() => {
      content?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】検証: リモート画面に入ると戻るボタンにフォーカスが移ること。
  it('focuses the back button on view entry', async () => {
    await openRemotesView();
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="remotes-back"]'),
    );
  });

  // 【補足】検証: push URL が異なる場合、ツールチップに両方の URL を出すこと。
  it('tooltips both URLs when the push URL differs', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/push/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    const url = document.body
      .querySelector('[data-testid="remote-remove-origin"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(url?.getAttribute('title')).toBe(
      'fetch: https://example.com/o/r.git\npush: https://example.com/push/r.git',
    );
  });

  // 【補足】検証: push/fetch のツールチップのラベルがローカライズ（多言語化）されること。
  it('localizes the push/fetch tooltip labels', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/push/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: false,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView({ language: 'zh-CN' });
    const url = document.body
      .querySelector('[data-testid="remote-remove-origin"]')
      ?.parentElement?.querySelector('[class*="remoteUrl"]');
    expect(url?.getAttribute('title')).toBe(
      '拉取: https://example.com/o/r.git\n推送: https://example.com/push/r.git',
    );
  });

  // 【補足】検証: 準備済みの確認の aria-label が削除の影響を名指しすること。
  it('names the removal consequence in the armed confirm aria-label', async () => {
    workspaceGitRemotes.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://example.com/o/r.git',
          pushUrl: 'https://example.com/o/r.git',
          extraFetchUrls: 0,
          extraPushUrls: 0,
          promisor: true,
          customRefspec: false,
          otherSettings: 0,
        },
      ],
    });
    await openRemotesView();
    clickTestId('remote-remove-origin');
    expect(
      document.body
        .querySelector('[data-testid="remote-remove-origin"]')
        ?.getAttribute('aria-label'),
    ).toBe('Confirm removing origin (partial clone)');
  });

  // 【補足】検証: 削除中の行に実行中スピナーが表示されること。
  it('shows an in-flight spinner on the removing row', async () => {
    let release: ((value: unknown) => void) | undefined;
    workspaceGitRemoteRemove.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    );
    await openRemotesView();
    clickTestId('remote-remove-origin');
    clickTestId('remote-remove-origin');
    await flush();
    const button = document.body.querySelector(
      '[data-testid="remote-remove-origin"]',
    );
    expect(button?.querySelector('svg')?.getAttribute('class')).toContain(
      'spin',
    );
    await act(async () => {
      release?.({ v: 1, workspaceCwd: '/repo', remotes: [] });
    });
    await flush();
  });
});
