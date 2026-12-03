// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonSessionArchiveState,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import { createSidebarMocks } from '../../test/sidebarHarness';

// 【補足】このファイルの役割: Web Shell サイドバーの「ワークスペースなし（No workspace）」
// セクションを描画する StandaloneRecents コンポーネント（./StandaloneRecents.tsx）の単体テスト。
// StandaloneRecents は WebShellSidebar.tsx から呼ばれ、特定ディレクトリ（workspace）に紐づかない
// 「スタンドアロン（standalone）セッション」の一覧を、デーモン（daemon）の API から
// ページ単位（pageSize=50）で取得して表示する。アクティブ（active）とアーカイブ済み（archived）の
// 2 グループがあり、それぞれ折りたたみ状態を localStorage に保存する。
// 主な検証観点:
//   1. 一覧取得・ページング（cursor）・先頭 5 件のプレビューと「さらに表示」（10 件ずつ）
//   2. 折りたたみ状態の永続化と検索中の挙動
//   3. アーカイブ/復元/削除/名前変更/エクスポートといった操作と、その失敗時の局所的なエラー表示
//   4. 「ライターフェンス（writer fence）」系エラー（別プロセスがセッションを書き込み中など）の扱い
// 【補足】@vitest-environment jsdom（1 行目）により、Node.js 上でブラウザ DOM を模擬して
// React コンポーネントを実際にレンダリングする。Java でいえば Selenium なしで DOM を検証するイメージ。

// 【補足】共通のサイドバー用モック（connection / workspace など）を生成する。
// workspaceCapabilities.features に STANDALONE_SESSIONS_CAPABILITY を入れることで、
// 「デーモンがスタンドアロンセッション機能に対応している」状態を再現する。
const mocks = createSidebarMocks({
  workspaceCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: [STANDALONE_SESSIONS_CAPABILITY],
  },
});
const { connection, workspace } = mocks;
const list = vi.fn();
const archive = vi.fn();
const unarchive = vi.fn();
const deleteSession = vi.fn();
const rename = vi.fn();
const exportSession = vi.fn();
// 【補足】i18n の翻訳関数 t のモック。キーをそのまま返すので、画面上の文字列は
// 'sidebar.archive' のような翻訳キーになり、テストではキーで要素を探せる。
const t = vi.fn((key: string) => key);
// 【補足】useStreamingState() が返す値。'responding'（応答中）→ 'idle'（待機）への遷移で
// 一覧の再読み込みが起きるかをテストで切り替えるため、let で可変にしている。
let streamingState = 'idle';

// Standalone client methods are suite-specific; they ride on the stable
// workspace client the harness creates (the component never re-fetches it).
//
// 日本語
// スタンドアロン用のクライアントメソッドはこのテストスイート固有のものなので、
// ハーネスが作る安定した（同一インスタンスの）workspace クライアントに後付けで載せる
// （コンポーネントはクライアントを取り直さないため、この後付けで十分）。
// 【補足】Object.assign は既存オブジェクトにプロパティを上書き追加する。Java でいえば
// モックオブジェクトに後からメソッド実装を差し込むようなもの。
Object.assign(workspace.client, {
  listStandaloneSessionsPage: list,
  archiveStandaloneSessions: archive,
  unarchiveStandaloneSessions: unarchive,
  deleteStandaloneSessions: deleteSession,
  renameStandaloneSession: rename,
  exportStandaloneSession: exportSession,
});

// 【補足】vi.mock はモジュール単位の差し替え（Java の Mockito とは異なり import 自体を置き換える）。
// vitest は vi.mock を巻き上げ（hoist）てファイル先頭で実行するため、下の
// `import { StandaloneRecents }` より前に差し替えが効く。
// - daemon-react-sdk: デーモン接続・ストリーミング状態・ワークスペースを上で用意したモックに固定
// - i18n: 翻訳関数 t をキーそのまま返すモックに固定
// - DialogShell: モーダルの外枠を子要素そのものに置き換え、ポータル等なしで中身を検証できるようにする
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connection,
  useStreamingState: () => streamingState,
  useWorkspace: () => workspace,
}));

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t }),
}));

vi.mock('../dialogs/DialogShell', () => ({
  DialogShell: ({ children }: { children: ReactNode }) => children,
}));

import { StandaloneRecents } from './StandaloneRecents';

// 【補足】一覧 API が返すセッション要約（DaemonStandaloneSessionSummary 相当）を作るテスト用ファクトリ。
// extra で isArchived や parentSessionId（子セッション）などを上書きできる。
// workspaceCwd はテストで「画面に内部パスが漏れないこと」を確認するためのダミー値。
const summary = (
  sessionId: string,
  displayName: string,
  extra: Record<string, unknown> = {},
) => ({
  sessionId,
  displayName,
  workspaceCwd: `/private/standalone/${sessionId}`,
  sourceType: 'standalone',
  context: { kind: 'standalone' },
  ...extra,
});

describe('StandaloneRecents', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テスト前の初期化:
  //   1. localStorage（折りたたみ状態の保存先）を空にする
  //   2. 全モックをリセットし、既定の戻り値を設定する
  //   3. jsdom に無い URL.createObjectURL / revokeObjectURL を差し込む（エクスポートのダウンロード用）
  //   4. <a>.click() を無効化し、実際のダウンロード遷移を起こさない
  //   5. list は archiveState に応じて active 用 2 件（うち 1 件は子セッション）/ archived 用 1 件を返す
  //   6. 描画先の div を body に追加し、React 18+ の createRoot でルートを作る
  beforeEach(() => {
    window.localStorage.clear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    t.mockImplementation((key: string) => key);
    list.mockReset();
    archive.mockReset();
    unarchive.mockReset();
    deleteSession.mockReset();
    rename.mockReset();
    exportSession.mockReset();
    streamingState = 'idle';
    connection.sessionContext = { kind: 'standalone' };
    rename.mockResolvedValue(undefined);
    exportSession.mockResolvedValue({
      content: '<p>chat</p>',
      filename: 'chat.html',
      mimeType: 'text/html',
    });
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:standalone-export'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    list.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === 'archived'
            ? [summary('archived', 'Archived chat', { isArchived: true })]
            : [
                summary('active', 'Active chat'),
                summary('child', 'Child chat', { parentSessionId: 'active' }),
              ],
      }),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  // 【補足】StandaloneRecents を指定 props で描画（または再描画）するヘルパー。
  // 同じ root に再度 render すると React は「props 更新」として扱うので、refreshKey や
  // sortBy を変えて呼ぶことで再取得・並び替えの挙動を検証できる。
  // renderSession は行の描画をコンポーネント外から差し込むレンダープロップ（render prop）で、
  // ここでは各操作（開く/名前変更/エクスポート/アーカイブ/復元/削除）をボタンとして並べ、
  // テストからテキストでクリックできるようにしている。
  // act() は React の state 更新・副作用を確定させてから検証するためのラッパー。
  async function render(
    options: {
      archiveState?: DaemonSessionArchiveState;
      currentSessionId?: string;
      currentSessionReady?: boolean;
      refreshKey?: number;
      searchQuery?: string;
      sortBy?: 'updatedAt' | 'lastUserPromptAt';
      onError?: (error: unknown, message: string) => void;
      onRenameSession?: (sessionId: string, displayName: string) => void;
      onLoadSession?: (sessionId: string) => Promise<void> | void;
      onNewSession?: () => void;
      onMutated?: () => void;
    } = {},
  ) {
    const onError = options.onError ?? vi.fn();
    const onRenameSession = options.onRenameSession ?? vi.fn();
    const onMutated = options.onMutated ?? vi.fn();
    const renderSession = vi.fn(
      (
        session: DaemonStandaloneSessionSummary,
        actions: {
          onOpen: () => void;
          onRename: () => void;
          onExport: () => void;
          onArchive?: () => void;
          onUnarchive?: () => void;
          onDelete: () => void;
        },
      ) => (
        <div key={session.sessionId}>
          <button onClick={actions.onOpen}>{session.displayName}</button>
          <button onClick={actions.onRename}>sidebar.rename</button>
          <button onClick={actions.onExport}>sidebar.export</button>
          {actions.onArchive && (
            <button onClick={actions.onArchive}>sidebar.archive</button>
          )}
          {actions.onUnarchive && (
            <button onClick={actions.onUnarchive}>sidebar.unarchive</button>
          )}
          <button onClick={actions.onDelete}>sidebar.delete</button>
        </div>
      ),
    );
    await act(async () => {
      root.render(
        <StandaloneRecents
          archiveState={options.archiveState ?? 'active'}
          currentSessionId={options.currentSessionId}
          currentSessionReady={options.currentSessionReady}
          refreshKey={options.refreshKey}
          searchQuery={options.searchQuery}
          sortBy={options.sortBy}
          onNewSession={options.onNewSession}
          renderSession={renderSession}
          onLoadSession={options.onLoadSession ?? vi.fn()}
          onError={onError}
          onRenameSession={onRenameSession}
          onMutated={onMutated}
          onNotice={vi.fn()}
        />,
      );
    });
    return { onError, onRenameSession, onMutated, renderSession };
  }

  // 【補足】アクティブグループの基本表示を検証する。
  // - 見出し（noWorkspaceSessions）とアイコン、新規タスクボタンがヘッダー右側に置かれること
  // - ヘッダーのクリックで折りたたみ/展開（シェブロンの向き）が切り替わり、マウスクリック後に
  //   フォーカスが残らないこと（detail: 1 はマウス由来のクリックを表す）
  // - 子セッション（parentSessionId を持つもの）は一覧に出さず、トップレベルだけ表示すること
  // - 内部パス（workspaceCwd）が画面に漏れないこと
  // - 初回取得が { archiveState: 'active', pageSize: 50 } で呼ばれること
  it('lists only top-level active chats under No workspace', async () => {
    const onNewSession = vi.fn();
    await render({ onNewSession });

    expect(container.textContent).toContain('sidebar.noWorkspaceSessions');
    expect(
      container
        .querySelector('[data-testid="standalone-active-group"] > div > button')
        ?.querySelectorAll('svg'),
    ).toHaveLength(1);
    const newSession = container.querySelector<HTMLButtonElement>(
      '[data-testid="standalone-active-group"] button[aria-label="sidebar.newTask"]',
    );
    expect(newSession?.parentElement?.className).toContain(
      'projectsHeaderActions',
    );
    const sessions = container.querySelector(
      '[data-testid="standalone-active-group"] > div:nth-child(2)',
    );
    expect(sessions?.className).not.toContain('pl-5');
    const header = container.querySelector<HTMLButtonElement>(
      '[data-testid="standalone-active-group"] > div > button',
    )!;
    expect(header.parentElement?.className).toContain('projectsHeader');
    expect(header.className).toContain('projectsHeaderToggle');
    expect(header.querySelector('span + svg')?.classList).toContain(
      'lucide-chevron-down',
    );
    header.focus();
    await act(async () =>
      header.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      ),
    );
    expect(document.activeElement).not.toBe(header);
    expect(header.querySelector('span + svg')?.classList).toContain(
      'lucide-chevron-right',
    );
    await act(async () =>
      header.dispatchEvent(
        new MouseEvent('click', { bubbles: true, detail: 1 }),
      ),
    );
    await act(async () => newSession?.click());
    expect(onNewSession).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Active chat');
    expect(container.textContent).not.toContain('Child chat');
    expect(container.textContent).not.toContain('/private/standalone');
    expect(list).toHaveBeenCalledWith({
      archiveState: 'active',
      pageSize: 50,
    });
  });

  // 【補足】並び順（sortBy）を変えたとき、前の並び順で発行されたページングカーソルを
  // 新しい並び順の次ページ取得に使わないことを検証する。カーソルはサーバー側の並び順に依存するため、
  // 混ぜると重複・欠落したページが返る。手順:
  //   1. updatedAt 順で取得 → 「すべて表示」ボタンが出る（nextCursor あり）
  //   2. lastUserPromptAt 順に切り替え（取得は release まで保留）→ 古いカーソルのボタンは消える
  //   3. refreshKey 付き再取得中は、取得中ガードでボタンが disabled になり追加呼び出しが起きない
  it('never pages with a cursor minted under the previous sort', async () => {
    let release: (() => void) | undefined;
    let cursor = 'cursor-from-updated-at';
    list.mockImplementation(
      async (options: { sortBy?: string; cursor?: string }) => {
        if (options.sortBy !== 'lastUserPromptAt')
          return {
            sessions: [summary('active', 'Active chat')],
            nextCursor: cursor,
          };
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          sessions: [summary('question', 'Question chat')],
          nextCursor: cursor,
        };
      },
    );
    const showMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'sidebar.showAllSessions',
      );
    const stalePageCalls = () =>
      list.mock.calls.filter(
        ([options]) =>
          options.cursor !== undefined && options.sortBy === 'lastUserPromptAt',
      );

    await render();
    expect(showMore()).toBeDefined();

    await render({ sortBy: 'lastUserPromptAt' });
    expect(showMore()).toBeUndefined();
    await act(async () => showMore()?.click());
    expect(stalePageCalls()).toHaveLength(0);
    await act(async () => release?.());

    // A refresh keeps the loaded pages, so the cursor survives the round trip
    // and only the in-flight guard can hold the button.
    //
    // 日本語
    // リフレッシュ（再取得）は読み込み済みページを保持するので、カーソルは往復しても残る。
    // そのためボタンを止められるのは「取得中（in-flight）ガード」だけ、という状況を作っている。
    cursor = 'cursor-from-last-user-prompt-at';
    await render({ sortBy: 'lastUserPromptAt', refreshKey: 1 });
    expect(showMore()?.disabled).toBe(true);
    const beforeClick = list.mock.calls.length;
    await act(async () => showMore()?.click());
    expect(list.mock.calls).toHaveLength(beforeClick);
    await act(async () => release?.());
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に値が入る。
  // 折りたたみ状態が localStorage
  // （キー: qwen.web-shell.sidebar.workspace-expanded:standalone:<active|archived>）に保存され、
  // アンマウント→再マウント後も復元されること、かつもう一方のグループには影響しないことを検証する。
  // 最後に再展開すると 'true' が保存され、次回マウントでも展開状態になることも確認する。
  it.each(['active', 'archived'] as const)(
    'persists %s collapse across remounts without collapsing the other group',
    async (archiveState) => {
      const collapsedTitle =
        archiveState === 'active' ? 'Active chat' : 'Archived chat';
      const otherState = archiveState === 'active' ? 'archived' : 'active';
      const otherTitle =
        archiveState === 'active' ? 'Archived chat' : 'Active chat';
      await render({ archiveState, currentSessionId: archiveState });
      const toggle = () =>
        container.querySelector<HTMLButtonElement>(
          `[data-testid="standalone-${archiveState}-group"] > div > button`,
        )!;
      await act(async () => toggle().click());
      expect(container.textContent).not.toContain(collapsedTitle);
      await act(async () => root.unmount());
      root = createRoot(container);
      await render({ archiveState, currentSessionId: archiveState });
      expect(toggle().getAttribute('aria-expanded')).toBe('false');
      expect(container.textContent).not.toContain(collapsedTitle);

      await act(async () => root.unmount());
      root = createRoot(container);
      await render({ archiveState: otherState });
      expect(container.textContent).toContain(otherTitle);
      expect(
        container
          .querySelector('[aria-expanded]')
          ?.getAttribute('aria-expanded'),
      ).toBe('true');

      await act(async () => root.unmount());
      root = createRoot(container);
      await render({ archiveState, currentSessionId: archiveState });
      await act(async () => toggle().click());
      expect(
        window.localStorage.getItem(
          `qwen.web-shell.sidebar.workspace-expanded:standalone:${archiveState}`,
        ),
      ).toBe('true');
      await act(async () => root.unmount());
      root = createRoot(container);
      await render({ archiveState, currentSessionId: archiveState });
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      expect(container.textContent).toContain(collapsedTitle);
    },
  );

  it.each([
    ['active', false],
    ['active', true],
    ['archived', false],
    ['archived', true],
  ] as const)(
    // 【補足】検索中は一致結果を見せるためグループが強制的に展開表示される。その間にヘッダーを
    // クリックしても、ユーザーが保存した展開/折りたたみの好み（localStorage）を書き換えないことを検証する。
    // 空白だけの検索語（'   '）は「検索なし」扱いに戻り、保存済みの好みが再び反映されることも確認する。
    'preserves the %s expanded preference %s when clicking its header during search',
    async (archiveState, expanded) => {
      const title = archiveState === 'active' ? 'Active chat' : 'Archived chat';
      const key = `qwen.web-shell.sidebar.workspace-expanded:standalone:${archiveState}`;
      const toggle = () =>
        container.querySelector<HTMLButtonElement>(
          `[data-testid="standalone-${archiveState}-group"] > div > button`,
        )!;
      await render({ archiveState });
      await act(async () => toggle().click());
      if (expanded) await act(async () => toggle().click());
      expect(window.localStorage.getItem(key)).toBe(String(expanded));

      await render({ archiveState, searchQuery: archiveState.toUpperCase() });
      expect(container.textContent).toContain(title);
      await act(async () => toggle().click());
      expect(window.localStorage.getItem(key)).toBe(String(expanded));
      expect(toggle().getAttribute('aria-expanded')).toBe(String(expanded));
      expect(container.textContent).toContain(title);

      await render({ archiveState, searchQuery: '   ' });
      expect(toggle().disabled).toBe(false);
      expect(container.textContent?.includes(title)).toBe(expanded);
      await act(async () => root.unmount());
      root = createRoot(container);
      await render({ archiveState });
      expect(toggle().getAttribute('aria-expanded')).toBe(String(expanded));
      expect(container.textContent?.includes(title)).toBe(expanded);
    },
  );

  // 【補足】archiveState='archived' のとき、アーカイブ済みだけを取得・表示することを検証する。
  // アーカイブグループはアクティブと見た目が異なり（点線円アイコン、シェブロンなし）、
  // renderSession には isArchived: true と復元用の onUnarchive が渡される。
  it('loads only the requested archived group', async () => {
    const { renderSession } = await render({ archiveState: 'archived' });

    const group = container.querySelector(
      '[data-testid="standalone-archived-group"]',
    )!;
    expect(group.classList).toContain('mb-3');
    const header = group.querySelector('button[aria-expanded]')!;
    expect(header.parentElement?.className).toContain('headerRow');
    expect(header.querySelector('svg')?.classList).toContain(
      'lucide-circle-dashed',
    );
    expect(header.querySelector('span + svg')).toBeNull();
    expect(container.textContent).toContain('Archived chat');
    expect(container.textContent).not.toContain('Active chat');
    expect(renderSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'archived' }),
      expect.objectContaining({
        active: false,
        busy: false,
        isArchived: true,
        onUnarchive: expect.any(Function),
      }),
    );
    expect(list).toHaveBeenCalledWith({
      archiveState: 'archived',
      pageSize: 50,
    });
  });

  // 【補足】1 ページ目が 0 件でも nextCursor があれば「すべて表示」ボタンを出し、
  // 次ページを取得できることを検証する（サーバー側フィルタで空ページが返り得るため。
  // 空だからといってグループごと隠すと続きのセッションに辿り着けなくなる）。
  it.each(['active', 'archived'] as const)(
    'keeps %s pagination reachable after an empty page',
    async (archiveState) => {
      list
        .mockResolvedValueOnce({ sessions: [], nextCursor: 'next' })
        .mockResolvedValueOnce({
          sessions: [
            summary('later', 'Later chat', {
              isArchived: archiveState === 'archived',
            }),
          ],
        });
      await render({ archiveState });

      const loadMore = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'sidebar.showAllSessions',
      );
      expect(loadMore).toBeDefined();
      await act(async () => loadMore!.click());

      expect(list).toHaveBeenLastCalledWith({
        archiveState,
        cursor: 'next',
        pageSize: 50,
      });
      expect(container.textContent).toContain('Later chat');
    },
  );

  // 【補足】一覧が空と確定したグループは、展開/折りたたみの保存状態にかかわらず
  // <section> ごと描画しないことを検証する（空の見出しだけ残るのを防ぐ）。
  it.each(['active', 'archived'] as const)(
    'hides the empty %s group regardless of its expanded preference',
    async (archiveState) => {
      list.mockResolvedValue({ sessions: [] });
      for (const expanded of [false, true]) {
        window.localStorage.setItem(
          `qwen.web-shell.sidebar.workspace-expanded:standalone:${archiveState}`,
          String(expanded),
        );
        await render({ archiveState });
        expect(container.querySelector('section')).toBeNull();
        await act(async () => root.unmount());
        root = createRoot(container);
      }
    },
  );

  // 【補足】サーバーサイドレンダリング（renderToString）では useEffect が走らず一覧取得も始まらない。
  // その「取得前」の初期状態でもグループ枠を出しておくことを検証する（空と確定するまで隠さない）。
  it('keeps the group visible before the initial list request starts', () => {
    const html = renderToString(
      <StandaloneRecents
        archiveState="active"
        renderSession={() => null}
        onLoadSession={vi.fn()}
        onError={vi.fn()}
        onNotice={vi.fn()}
      />,
    );
    expect(html).toContain('standalone-active-group');
    expect(list).not.toHaveBeenCalled();
  });

  // 【補足】一覧取得の Promise が未解決（読み込み中）の間はグループを表示し、
  // 空の結果で解決した時点で初めて隠すことを検証する（読み込み中のちらつき防止）。
  it('keeps a loading group visible until the list is confirmed empty', async () => {
    let resolveList!: (value: { sessions: never[] }) => void;
    list.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    await render();
    expect(container.querySelector('section')).not.toBeNull();
    await act(async () => resolveList({ sessions: [] }));
    expect(container.querySelector('section')).toBeNull();
  });

  // 【補足】refreshKey を変えるたびに再取得し、空 → 1 件 → 空 の変化に合わせて
  // グループの表示/非表示が追従することを検証する。
  it('shows the first session and hides the group after the last session leaves on refresh', async () => {
    list
      .mockResolvedValueOnce({ sessions: [] })
      .mockResolvedValueOnce({ sessions: [summary('first', 'First chat')] })
      .mockResolvedValueOnce({ sessions: [] });
    await render({ refreshKey: 0 });
    expect(container.querySelector('section')).toBeNull();

    await render({ refreshKey: 1 });
    expect(container.textContent).toContain('First chat');

    await render({ refreshKey: 2 });
    expect(container.querySelector('section')).toBeNull();
  });

  // 【補足】選択中セッション（currentSessionId）が変わっただけでは一覧 API を再呼び出ししない
  // ことを検証する（行のハイライトが変わるだけなので、無駄な通信を避ける）。
  it('does not reload when the selected session changes', async () => {
    const onError = vi.fn();
    await render({ onError });
    expect(list).toHaveBeenCalledTimes(1);

    await render({ currentSessionId: 'active', onError });

    expect(list).toHaveBeenCalledTimes(1);
  });

  // 【補足】AI の応答完了（streamingState が 'responding' → 'idle'）時の自動再取得条件を検証する。
  // 接続中セッションがスタンドアロン（sessionContext.kind === 'standalone'）なら一覧を再取得し
  // （更新日時やタイトルが変わり得るため）、ワークスペースのセッションなら再取得しない。
  it('refreshes on standalone completion but not workspace completion', async () => {
    streamingState = 'responding';
    connection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    await render();

    streamingState = 'idle';
    await render();
    expect(list).toHaveBeenCalledTimes(1);

    connection.sessionContext = { kind: 'standalone' };
    streamingState = 'responding';
    await render();
    streamingState = 'idle';
    await render();

    expect(list).toHaveBeenCalledTimes(2);
  });

  // 【補足】検索語での絞り込み（表示名または ID、大文字小文字を区別しない）と、
  // 一致なし時に noSessions を表示することを検証する。
  it('filters sessions by label or id', async () => {
    await render({ searchQuery: 'missing' });
    expect(container.textContent).not.toContain('Active chat');
    expect(container.textContent).toContain('sidebar.noSessions');

    await render({ searchQuery: 'ACTIVE' });
    expect(container.textContent).toContain('Active chat');
  });

  // 【補足】ローカルのプレビューは先頭 5 件まで。残り件数（ここでは 1）を
  // showMoreSessions の翻訳引数 count に渡し、押すと残りが表示されてボタンが消えることを検証する。
  it('shows five sessions until expanded', async () => {
    list.mockResolvedValue({
      sessions: Array.from({ length: 6 }, (_, index) =>
        summary(`session-${index + 1}`, `Chat ${index + 1}`),
      ),
    });
    await render();

    expect(container.textContent).toContain('Chat 5');
    expect(container.textContent).not.toContain('Chat 6');
    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'sidebar.showMoreSessions',
    );
    expect(t).toHaveBeenCalledWith('sidebar.showMoreSessions', { count: 1 });

    await act(async () => showMore?.click());

    expect(container.textContent).toContain('Chat 6');
    expect(showMore?.isConnected).toBe(false);
  });

  // 【補足】「さらに表示」は 10 件ずつ増える。16 件なら 5 → 15 → 16 と広がり、
  // ボタンの count も 10 → 1 と残り件数に合わせて変わることを検証する。
  it('expands the preview ten sessions at a time', async () => {
    list.mockResolvedValue({
      sessions: Array.from({ length: 16 }, (_, index) =>
        summary(`session-${index + 1}`, `Chat ${index + 1}`),
      ),
    });
    await render();
    const showMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );

    expect(container.textContent).toContain('Chat 5');
    expect(container.textContent).not.toContain('Chat 6');
    expect(t).toHaveBeenCalledWith('sidebar.showMoreSessions', { count: 10 });
    await act(async () => showMore()?.click());
    expect(container.textContent).toContain('Chat 15');
    expect(container.textContent).not.toContain('Chat 16');
    expect(t).toHaveBeenCalledWith('sidebar.showMoreSessions', { count: 1 });
    await act(async () => showMore()?.click());
    expect(container.textContent).toContain('Chat 16');
    expect(showMore()).toBeUndefined();
  });

  // 【補足】「ローカルのプレビュー（5 件 + 10 件ずつ）」と「サーバーの次ページ取得（showAllSessions）」は
  // 別の仕組み。プレビューを使い切る前に次ページを取得しても、取得したページは全件表示され、
  // プレビューの件数制限（ゲート）が再適用されないことを検証する。
  it('renders a fetched page without re-arming the preview gate', async () => {
    list
      .mockResolvedValueOnce({
        sessions: Array.from({ length: 50 }, (_, index) =>
          summary(`p1-${index}`, `Page1 chat ${index}`),
        ),
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        sessions: Array.from({ length: 50 }, (_, index) =>
          summary(`p2-${index}`, `Page2 chat ${index}`),
        ),
      });
    await render();
    // The local preview is still limited to five rows...
    // （訳: ローカルのプレビューはまだ 5 行に制限されている…）
    expect(container.textContent).toContain('Page1 chat 0');
    expect(container.textContent).not.toContain('Page1 chat 5');
    // ...but the server pagination control is available immediately.
    // （訳: …が、サーバーのページング操作はすぐに使える。）
    const loadMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'sidebar.showAllSessions',
    );
    expect(loadMore).toBeDefined();
    await act(async () => loadMore!.click());
    // The whole fetched page renders even though the preview was never
    // exhausted — not just its first rows inside a trailing count window.
    //
    // 日本語
    // プレビューを使い切っていなくても、取得したページは全体が描画される
    // （末尾の件数ウィンドウに収まる先頭数行だけ、にはならない）。
    expect(container.textContent).toContain('Page2 chat 0');
    expect(container.textContent).toContain('Page2 chat 49');
  });

  // 【補足】上のテストの逆パターン。先にプレビューを使い切り（5 + 10×4 + 5 = 50 件）、
  // その後に次ページを取得しても 2 ページ目の最後の行まで表示されることを検証する。
  it('keeps a fetched page fully visible once the preview is exhausted', async () => {
    list
      .mockResolvedValueOnce({
        sessions: Array.from({ length: 50 }, (_, index) =>
          summary(`p1-${index}`, `Page1 chat ${index}`),
        ),
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        sessions: Array.from({ length: 50 }, (_, index) =>
          summary(`p2-${index}`, `Page2 chat ${index}`),
        ),
      });
    await render();
    const showMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );
    for (let click = 0; click < 5; click++) {
      await act(async () => showMore()?.click());
    }
    expect(container.textContent).toContain('Page1 chat 49');
    expect(showMore()).toBeUndefined();
    const loadMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'sidebar.showAllSessions',
    );
    expect(loadMore).toBeDefined();
    await act(async () => loadMore!.click());
    expect(container.textContent).toContain('Page2 chat 49');
  });

  // 【補足】並び順を変えたら、プレビューの展開量（さらに表示で広げた件数）を初期の 5 件に戻すことを検証する。
  it('resets the expansion when the sort changes', async () => {
    list.mockResolvedValue({
      sessions: Array.from({ length: 16 }, (_, index) =>
        summary(`session-${index + 1}`, `Chat ${index + 1}`),
      ),
    });
    await render();
    const showMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );
    await act(async () => showMore()?.click());
    expect(container.textContent).toContain('Chat 15');
    expect(container.textContent).not.toContain('Chat 16');
    await render({ sortBy: 'lastUserPromptAt' });
    expect(container.textContent).toContain('Chat 5');
    expect(container.textContent).not.toContain('Chat 6');
    expect(showMore()).toBeDefined();
  });

  // 【補足】グループを折りたたんで再展開すると、プレビューの展開量が 5 件に戻ることを検証する。
  it('resets the expansion when the group collapses', async () => {
    list.mockResolvedValue({
      sessions: Array.from({ length: 16 }, (_, index) =>
        summary(`session-${index + 1}`, `Chat ${index + 1}`),
      ),
    });
    await render();
    const showMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );
    await act(async () => showMore()?.click());
    expect(container.textContent).toContain('Chat 15');
    const toggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="standalone-active-group"] > div > button',
      )!;
    await act(async () => toggle().click());
    expect(container.textContent).not.toContain('Chat 1');
    await act(async () => toggle().click());
    expect(container.textContent).toContain('Chat 5');
    expect(container.textContent).not.toContain('Chat 6');
    expect(showMore()).toBeDefined();
  });

  // 【補足】競合状態（race condition）のテスト。次ページ取得中に折りたたみ、その後でページが届いた場合、
  // 遅れて届いたページが「展開済み」扱いになってプレビュー制限を壊さないことを検証する。
  // resolvePage を外に取り出すことで、Promise の解決タイミングをテスト側で制御している。
  it('keeps the preview when a server page resolves after collapse', async () => {
    let resolvePage!: (value: {
      sessions: DaemonStandaloneSessionSummary[];
    }) => void;
    list
      .mockResolvedValueOnce({
        sessions: Array.from({ length: 50 }, (_, index) =>
          summary(`p1-${index}`, `Page1 chat ${index}`),
        ),
        nextCursor: 'next',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePage = resolve;
          }),
      );
    await render();
    const loadMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'sidebar.showAllSessions',
    );
    expect(loadMore).toBeDefined();
    // Start the page fetch, then collapse before it resolves.
    // （訳: ページ取得を開始し、解決する前に折りたたむ。）
    await act(async () => {
      loadMore!.click();
      await Promise.resolve();
    });
    const toggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="standalone-active-group"] > div > button',
      )!;
    await act(async () => toggle().click());
    await act(async () => {
      resolvePage({
        sessions: Array.from({ length: 50 }, (_, index) =>
          summary(`p2-${index}`, `Page2 chat ${index}`),
        ) as DaemonStandaloneSessionSummary[],
      });
      await Promise.resolve();
    });
    // Re-expand: the collapse reset must still hold five rows, not the whole
    // catalog the late page would have revealed.
    //
    // 日本語
    // 再展開する: 折りたたみによるリセットが効いたまま 5 行に留まるべきで、
    // 遅れて届いたページによって全件が表示されてはいけない。
    await act(async () => toggle().click());
    expect(container.textContent).toContain('Page1 chat 0');
    expect(container.textContent).not.toContain('Page1 chat 5');
    expect(container.textContent).not.toContain('Page2 chat 49');
    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'sidebar.showMoreSessions',
    );
    expect(showMore).toBeDefined();
  });

  // 【補足】次ページ取得中（ボタン disabled）にリフレッシュが走った場合の検証:
  //   1. リフレッシュで取得中フラグが解除され、ボタンが再び押せるようになる
  //   2. 古い取得が後から解決しても、その結果（Late page）は破棄され、ボタンもロックされない
  // これがないと、古いリクエストが永遠にボタンを塞いだり、古いデータが混入したりする。
  it('unlocks pagination when a refresh replaces an in-flight page', async () => {
    let resolveMore!: (value: {
      sessions: DaemonStandaloneSessionSummary[];
    }) => void;
    list
      .mockResolvedValueOnce({
        sessions: [summary('active', 'Active chat')],
        nextCursor: 'next',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveMore = resolve;
          }),
      )
      .mockResolvedValueOnce({
        sessions: [summary('active', 'Active chat')],
        nextCursor: 'next',
      });
    await render({ refreshKey: 0 });
    const showAll = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'sidebar.showAllSessions',
    )!;

    await act(async () => {
      showAll.click();
      await Promise.resolve();
    });
    expect(showAll.disabled).toBe(true);

    await render({ refreshKey: 1 });
    expect(showAll.disabled).toBe(false);

    await act(async () => {
      resolveMore({ sessions: [summary('late', 'Late page')] });
      await Promise.resolve();
    });
    expect(showAll.disabled).toBe(false);
    expect(container.textContent).not.toContain('Late page');
  });

  // 【補足】2 ページ目まで読み込んだ状態でリフレッシュすると、同じ深さ（2 ページ分）まで取り直し、
  // 他の画面・プロセスで削除されたセッション（Removed chat）が一覧から消えることを検証する。
  // mockResolvedValueOnce を 4 回積み、初回 2 ページ → 再取得 2 ページの順に応答させている。
  it('reloads the loaded depth and drops sessions removed elsewhere', async () => {
    list
      .mockResolvedValueOnce({
        sessions: [
          summary('kept', 'Kept chat'),
          summary('removed', 'Removed chat'),
        ],
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        sessions: [summary('later', 'Later chat')],
      })
      .mockResolvedValueOnce({
        sessions: [summary('kept', 'Kept chat')],
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        sessions: [summary('later', 'Later chat')],
      });
    await render({ refreshKey: 0 });
    const showAll = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'sidebar.showAllSessions',
    );
    await act(async () => showAll?.click());
    expect(container.textContent).toContain('Removed chat');
    expect(container.textContent).toContain('Later chat');

    await render({ refreshKey: 1 });

    expect(container.textContent).not.toContain('Removed chat');
    expect(container.textContent).toContain('Later chat');
    expect(list).toHaveBeenLastCalledWith({
      archiveState: 'active',
      cursor: 'next',
      pageSize: 50,
    });
  });

  // 【補足】アーカイブ API は一括操作で、成功（archived）・既に済み（alreadyArchived）・
  // 失敗（errors）を項目ごとに返す。項目エラー（例: busy=実行中）のときは行を残し、
  // onError に standaloneActionFailed として通知することを検証する。
  it('keeps a row visible when archive reports an item error', async () => {
    archive.mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      errors: [{ sessionId: 'active', code: 'busy', message: 'still running' }],
    });
    const { onError } = await render();
    const archiveButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('sidebar.archive'),
    );

    await act(async () => archiveButton?.click());

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'still running' }),
      'sidebar.standaloneActionFailed',
    );
    expect(container.textContent).toContain('Active chat');
  });

  // 【補足】アーカイブ成功時は行を即座に消し（最後の 1 件ならグループも消える）、
  // 親（WebShellSidebar）に onMutated で変更を通知して、アーカイブ側グループ等の再取得を促すことを検証する。
  it('removes a successfully archived row and notifies its parent', async () => {
    archive.mockResolvedValue({
      archived: ['active'],
      alreadyArchived: [],
      errors: [],
    });
    const { onMutated } = await render();
    const archiveButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('sidebar.archive'),
    );

    await act(async () => archiveButton?.click());

    expect(container.textContent).not.toContain('Active chat');
    expect(container.querySelector('section')).toBeNull();
    expect(onMutated).toHaveBeenCalledOnce();
  });

  // 【補足】別の画面で先にアーカイブ済みだった（alreadyArchived）場合も、エラーではなく成功扱いにする
  // ことを検証する（ユーザーの意図した最終状態には到達しているため）。
  it('treats an already archived row as a completed archive', async () => {
    archive.mockResolvedValue({
      archived: [],
      alreadyArchived: ['active'],
      errors: [],
    });
    const { onError, onMutated } = await render();
    const archiveButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('sidebar.archive'),
    );

    await act(async () => archiveButton?.click());

    expect(container.textContent).not.toContain('Active chat');
    expect(onMutated).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】上の復元（unarchive）版。既にアクティブ（alreadyActive）なら成功扱いにする。
  it('treats an already active row as a completed restore', async () => {
    unarchive.mockResolvedValue({
      unarchived: [],
      alreadyActive: ['archived'],
      errors: [],
    });
    const { onError, onMutated } = await render({ archiveState: 'archived' });
    const restoreButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('sidebar.unarchive'),
    );

    await act(async () => restoreButton?.click());

    expect(container.textContent).not.toContain('Archived chat');
    expect(onMutated).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】変更操作の二重実行防止を検証する。アーカイブ API が未解決の間に同じボタンを 2 回押しても
  // API は 1 回しか呼ばれない。最後に finishArchive で解決させ、未解決 Promise を残さないようにしている。
  it('ignores a second mutation while one is in flight', async () => {
    let finishArchive!: (value: {
      archived: string[];
      alreadyArchived: string[];
      errors: never[];
    }) => void;
    archive.mockReturnValue(
      new Promise((resolve) => {
        finishArchive = resolve;
      }),
    );
    await render();
    const archiveButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('sidebar.archive'),
    )!;

    await act(async () => {
      archiveButton.click();
      archiveButton.click();
      await Promise.resolve();
    });
    expect(archive).toHaveBeenCalledOnce();

    await act(async () => {
      finishArchive({
        archived: ['active'],
        alreadyArchived: [],
        errors: [],
      });
      await Promise.resolve();
    });
  });

  // 【補足】エクスポート: API で HTML 形式の会話を取得し、Blob URL（createObjectURL）を作って
  // <a> クリックでダウンロードさせ、最後に revokeObjectURL でメモリを解放することを検証する。
  it('downloads an exported standalone conversation', async () => {
    await render();
    const exportButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('sidebar.export'),
    );

    await act(async () => {
      exportButton?.click();
      await Promise.resolve();
    });

    expect(exportSession).toHaveBeenCalledWith('active', {
      format: 'html',
    });
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:standalone-export');
  });

  // 【補足】名前変更ダイアログで入力・送信すると、API（renameStandaloneSession）を呼び、
  // 成功後に親へ onRenameSession で新しい名前を通知することを検証する。
  // React の制御コンポーネント（controlled input）は value を直接代入しても onChange が発火しないため、
  // HTMLInputElement.prototype の value セッターを呼んでから input イベントを投げる定番の手法を使っている。
  it('reports a confirmed rename', async () => {
    const { onRenameSession } = await render();
    const renameButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('sidebar.rename'),
    );
    await act(async () => renameButton?.click());
    const input = container.querySelector('input');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'Renamed chat');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input
        ?.closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await Promise.resolve();
    });

    expect(rename).toHaveBeenCalledWith('active', 'Renamed chat');
    expect(onRenameSession).toHaveBeenCalledWith('active', 'Renamed chat');
  });
  // 【補足】セッションを開く（onLoadSession）際にライターフェンス系エラー
  // （書き込み権の競合・取得不能・喪失、トランスクリプトの外部変更）が起きた場合、
  // サイドバー側ではアラートも onError も出さないことを検証する。
  // これらのエラーは開こうとしている会話画面側でフィードバックするため、二重表示を避ける意図。
  it.each([
    'session_writer_conflict',
    'session_writer_unavailable',
    'session_writer_lost',
    'session_transcript_changed',
  ])('leaves %s open feedback to the active conversation', async (code) => {
    const onLoadSession = vi.fn().mockRejectedValue(
      Object.assign(new Error('writer'), {
        body: { code },
      }),
    );
    const { onError } = await render({
      onLoadSession,
      currentSessionId: 'active',
    });
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Active chat')
        ?.click(),
    );
    expect(onLoadSession).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】通常のエラーで開くのに失敗するとサイドバー内に loadFailed アラートを出すが、
  // その後に別経路（Recents 以外）で同じセッションが読み込み完了（currentSessionReady=true）したら
  // アラートを消すことを検証する。古いエラーが残り続けるのを防ぐ。
  it('clears an open error when the same session recovers outside Recents', async () => {
    const onLoadSession = vi
      .fn()
      .mockRejectedValue(new Error('network failed'));
    const { onError } = await render({
      onLoadSession,
      currentSessionId: 'active',
    });
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Active chat')
        ?.click(),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'session.loadFailed',
    );
    await render({
      onLoadSession,
      onError,
      currentSessionId: 'active',
      currentSessionReady: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(onLoadSession).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】開く失敗はホスト全体のトースト（onError）ではなく、グループ内のアラートと
  // 「再試行（common.retry）」ボタンで局所的に示し、再試行成功でアラートが消えることを検証する。
  it('shows a failed standalone open locally with an explicit retry', async () => {
    const error = new Error('load failed');
    const onLoadSession = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(undefined);
    const { onError } = await render({
      onLoadSession,
    });
    const sessionButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Active chat',
    );

    await act(async () => sessionButton?.click());

    expect(onError).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'session.loadFailed',
    );
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'common.retry')
        ?.click(),
    );
    expect(onLoadSession).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】一覧取得の失敗時に「セッションなし」と誤表示しない（空と失敗を区別する）こと、
  // console.warn に記録し onError（トースト）は出さないこと、再試行で一覧が復帰することを検証する。
  it('shows a list failure without a false empty state or host toast', async () => {
    const failure = new Error('legacy owner in use');
    list.mockRejectedValueOnce(failure);
    const { onError } = await render();
    expect(container.textContent).toContain('sidebar.standaloneLoadFailed');
    expect(container.textContent).not.toContain('sidebar.noSessions');
    expect(console.warn).toHaveBeenCalledWith(
      '[web-shell] standalone session list failed:',
      failure,
    );
    expect(onError).not.toHaveBeenCalled();
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'common.retry')
        ?.click(),
    );
    expect(container.textContent).toContain('Active chat');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】2 ページ目の取得に失敗した場合、再試行は失敗したページのカーソル（page-two）から
  // やり直し、既に読み込んだ 1 ページ目の行は捨てないことを検証する。
  it.each(['active', 'archived'] as const)(
    'retries the failed %s page without discarding already loaded rows',
    async (archiveState) => {
      list
        .mockResolvedValueOnce({
          sessions: [summary('first', 'First chat')],
          nextCursor: 'page-two',
        })
        .mockRejectedValueOnce(new Error('page failed'))
        .mockResolvedValueOnce({
          sessions: [summary('second', 'Second chat')],
        });
      const { onError } = await render({ archiveState });
      await act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'sidebar.showAllSessions')
          ?.click(),
      );
      expect(container.textContent).toContain('First chat');
      expect(container.textContent).toContain('sidebar.standaloneLoadFailed');
      await act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'common.retry')
          ?.click(),
      );
      expect(list).toHaveBeenLastCalledWith({
        archiveState,
        cursor: 'page-two',
        pageSize: 50,
      });
      expect(container.textContent).toContain('First chat');
      expect(container.textContent).toContain('Second chat');
      expect(onError).not.toHaveBeenCalled();
    },
  );

  // 【補足】古いリクエストの結果を無視する（stale response 対策）テスト。Old chat を開く処理が保留中に
  // New chat を開き、その後で古い方が失敗しても、エラー表示しないことを検証する。
  it('ignores an old open failure after a newer session was selected', async () => {
    let rejectOld!: (error: Error) => void;
    list.mockResolvedValue({
      sessions: [summary('old', 'Old chat'), summary('new', 'New chat')],
    });
    const onLoadSession = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectOld = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const { onError } = await render({ onLoadSession });
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Old chat')
        ?.click(),
    );
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'New chat')
        ?.click(),
    );
    await act(async () => rejectOld(new Error('old request failed')));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】名前変更がライターフェンス（session_writer_conflict）で阻まれたら、ダイアログを閉じて
  // グループ内に writerBlocked アラートと再試行ボタンを出すことを検証する。ダイアログが開いたままだと
  // 再試行ボタンに手が届かないため。再試行は同じ引数（ここでは元の名前 'Active chat'）で再実行される。
  it('closes a blocked rename dialog so its local retry is reachable', async () => {
    rename.mockRejectedValueOnce(
      Object.assign(new Error('writer conflict'), {
        body: { code: 'session_writer_conflict' },
      }),
    );
    const { onError } = await render();
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'sidebar.rename')
        ?.click(),
    );
    expect(container.querySelector('form')).not.toBeNull();
    await act(async () =>
      container
        .querySelector('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    expect(container.querySelector('form')).toBeNull();
    expect(container.textContent).toContain('session.writerBlocked');
    expect(onError).not.toHaveBeenCalled();
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'common.retry')
        ?.click(),
    );
    expect(rename).toHaveBeenCalledTimes(2);
    expect(rename).toHaveBeenLastCalledWith('active', 'Active chat');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each([
    'session_writer_conflict',
    'session_writer_unavailable',
    'session_writer_lost',
    'session_transcript_changed',
  ])(
    // 【補足】一括操作の項目エラーとしてライターフェンス系コードが返った場合:
    //   1. 行は残し、局所アラートに writerBlocked を表示（onError は呼ばない）
    //   2. console.warn にはエラーコードを含む詳細（body.code）を診断用に残す
    //   3. 言語が切り替わったら（t を 'ZH:' 付きに差し替えて再描画）アラート文言も再翻訳される
    //      ＝翻訳済み文字列ではなく翻訳キーを state に保持していることの確認
    'preserves %s in batch diagnostics and translated local feedback',
    async (code) => {
      archive.mockResolvedValue({
        archived: [],
        alreadyArchived: [],
        errors: [
          {
            sessionId: 'active',
            code,
            message: 'writer conflict',
          },
        ],
      });
      const { onError } = await render();
      await act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'sidebar.archive')
          ?.click(),
      );
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'session.writerBlocked',
      );
      expect(container.textContent).toContain('Active chat');
      expect(onError).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(
        '[web-shell] standalone session action blocked by writer fence:',
        expect.objectContaining({ body: expect.objectContaining({ code }) }),
      );
      t.mockImplementation((key: string) => `ZH:${key}`);
      await render({ onError });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'ZH:session.writerBlocked',
      );
    },
  );

  // 【補足】開く失敗（他セッションへ移ると消えてよい）と違い、変更操作の失敗は別セッションへ移動しても
  // 「active: session.writerBlocked」のように対象 ID 付きで表示し続けることを検証する。
  it('keeps a mutation failure visible after navigating to another session', async () => {
    let rejectArchive!: (error: Error) => void;
    archive.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectArchive = reject;
      }),
    );
    list.mockResolvedValue({
      sessions: [
        summary('active', 'Active chat'),
        summary('other', 'Other chat'),
      ],
    });
    const { onError } = await render();
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'sidebar.archive')
        ?.click(),
    );
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Other chat')
        ?.click(),
    );
    await act(async () =>
      rejectArchive(
        Object.assign(new Error('writer'), {
          body: { code: 'session_writer_conflict' },
        }),
      ),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'active: session.writerBlocked',
    );
    await render({
      onError,
      currentSessionId: 'other',
      currentSessionReady: true,
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'active: session.writerBlocked',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】アーカイブグループの初回取得が失敗しても、グループを隠さず（archivedEmpty とも表示せず）
  // 失敗アラートと再試行ボタンを出すことを検証する。
  it('keeps an initially failing archived group visible for retry', async () => {
    list.mockRejectedValueOnce(new Error('list failed'));
    const { onError } = await render({ archiveState: 'archived' });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'sidebar.standaloneLoadFailed',
    );
    expect(container.textContent).not.toContain('sidebar.archivedEmpty');
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'common.retry')
        ?.click(),
    );
    expect(container.textContent).toContain('Archived chat');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】アーカイブ/復元/削除がライターフェンスで拒否（Promise reject）された後、再試行で成功したとき:
  // 同じ ID 配列で API を再呼び出しし、行を消して onMutated を 1 回だけ呼ぶことを検証する。
  // 削除は確認ダイアログを挟むため、findLast で最後（ダイアログ内）の削除ボタンを押している。
  it.each(['archive', 'unarchive', 'delete'] as const)(
    'updates the group and parent after retrying a blocked %s',
    async (operation) => {
      const archiveState = operation === 'unarchive' ? 'archived' : 'active';
      const sessionId = archiveState;
      const action =
        operation === 'archive'
          ? archive
          : operation === 'unarchive'
            ? unarchive
            : deleteSession;
      const success =
        operation === 'archive'
          ? { archived: [sessionId], alreadyArchived: [], notFound: [] }
          : operation === 'unarchive'
            ? { unarchived: [sessionId], alreadyActive: [], notFound: [] }
            : { removed: [sessionId], notFound: [], fileCleanupPending: [] };
      action
        .mockRejectedValueOnce(
          Object.assign(new Error('writer blocked'), {
            body: { code: 'session_writer_conflict' },
          }),
        )
        .mockResolvedValueOnce({ ...success, errors: [] });
      const { onError, onMutated } = await render({ archiveState });
      await act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === `sidebar.${operation}`)
          ?.click(),
      );
      if (operation === 'delete') {
        await act(async () =>
          Array.from(container.querySelectorAll('button'))
            .findLast((button) => button.textContent === 'sidebar.delete')
            ?.click(),
        );
      }
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'session.writerBlocked',
      );
      expect(onMutated).not.toHaveBeenCalled();
      await act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'common.retry')
          ?.click(),
      );
      expect(action).toHaveBeenCalledTimes(2);
      expect(action).toHaveBeenLastCalledWith([sessionId]);
      expect(onMutated).toHaveBeenCalledOnce();
      expect(container.textContent).not.toContain(
        archiveState === 'active' ? 'Active chat' : 'Archived chat',
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  // 【補足】アーカイブ画面などで使うオプション props の組み合わせを検証する:
  // - アーカイブでは 5 件プレビュー制限がなく 7 件すべて表示（uncapped）
  // - groupCountLabel で「7+ items」のように、次ページあり（hasMore）を件数表示に反映
  // - onStatusChange で親に count（読込件数）/ matchedCount（検索一致数）/ hasMore を報告
  // - clientSort='alphabetical' でクライアント側の名前順ソート
  // - hideWhenSearchEmpty: 検索一致 0 件なら行を隠すが、未取得ページがあるので
  //   グループ枠と「すべて表示」は残し、archivedEmpty（空表示）は出さない
  it('supports hideWhenSearchEmpty, matchedCount/hasMore, clientSort, and uncapped archived cards', async () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      summary(
        `arch-${index + 1}`,
        index === 0
          ? 'Zeta task'
          : index === 1
            ? 'Alpha task'
            : `Task ${index + 1}`,
        {
          isArchived: true,
          createdAt:
            index === 1
              ? '2026-10-05T00:00:00Z'
              : `2026-10-01T0${index}:00:00Z`,
          updatedAt: `2026-10-10T0${index}:00:00Z`,
        },
      ),
    );
    list.mockResolvedValue({ sessions: many, nextCursor: 'more-cursor' });
    const statuses: Array<{
      count: number;
      matchedCount?: number;
      hasMore?: boolean;
    }> = [];

    const onLoadSession = vi.fn();
    const onMutated = vi.fn();
    const onError = vi.fn();
    const onNotice = vi.fn();
    const renderArchived = async (
      overrides: {
        searchQuery?: string;
        hideWhenSearchEmpty?: boolean;
        clientSort?: 'updatedAt' | 'createdAt' | 'alphabetical';
      } = {},
    ) => {
      await act(async () =>
        root.render(
          <StandaloneRecents
            archiveState="archived"
            searchQuery={overrides.searchQuery ?? ''}
            hideWhenSearchEmpty={overrides.hideWhenSearchEmpty ?? true}
            clientSort={overrides.clientSort ?? 'updatedAt'}
            groupCountLabel={(count, hasMore) =>
              hasMore ? `${count}+ items` : `${count} items`
            }
            renderSession={(item) => (
              <div key={item.sessionId} data-testid="standalone-row">
                {item.displayName}
              </div>
            )}
            onLoadSession={onLoadSession}
            onMutated={onMutated}
            onStatusChange={(status) => statuses.push(status)}
            onError={onError}
            onNotice={onNotice}
          />,
        ),
      );
    };

    await renderArchived();
    expect(
      container.querySelectorAll('[data-testid="standalone-row"]'),
    ).toHaveLength(7);
    expect(container.textContent).toContain('7+ items');
    expect(statuses.at(-1)).toMatchObject({
      count: 7,
      matchedCount: 7,
      hasMore: true,
    });

    await renderArchived({ clientSort: 'alphabetical' });
    const rowNames = Array.from(
      container.querySelectorAll('[data-testid="standalone-row"]'),
    ).map((el) => el.textContent);
    expect(rowNames[0]).toBe('Alpha task');
    expect(rowNames.at(-1)).toBe('Zeta task');

    await renderArchived({
      searchQuery: 'nonexistent',
      hideWhenSearchEmpty: true,
    });
    expect(
      container.querySelector('[data-testid="standalone-archived-group"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="standalone-row"]'),
    ).toBeNull();
    expect(container.textContent).toContain('sidebar.showAllSessions');
    expect(container.textContent).not.toContain('sidebar.archivedEmpty');
    expect(statuses.at(-1)).toMatchObject({
      count: 7,
      matchedCount: 0,
      hasMore: true,
    });
  });
});
