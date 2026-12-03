// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { DaemonAvailability } from '../../daemon/availability.js';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';

// 【補足】このファイルの役割: ./WorkspaceHostProjects.tsx（WorkspaceHostHeading / OtherHostProjects）のテスト。
// サイドバーには「今フォーカスしている daemon（ホスト）」以外の daemon のプロジェクトもグループ表示される。
// 複数ホストへ同じ問い合わせを並行して送る（fan-out）ため、テストでは DaemonClient をモックに差し替え、
// オリジン（baseUrl）ごとに偽の応答（capabilities とセッション一覧）を registerHost() で登録する。
// 検証するのは主に次の点:
// 1. ホストが 1 つしか無いうちは従来の単純な一覧のまま（見出しもグループも出さない）。
// 2. オンラインのホストは daemon から取ったライブ一覧、オフライン／未認証のホストは保存済みスナップショットを表示。
// 3. セッション行のクリックでアプリ内オープン（onOpenHostSession）、未配線なら従来のページ遷移にフォールバック。
// 4. 同じホストを複数のコンポーネントが購読しても、ポーリングは 1 ホストにつき 1 回だけ。
// 末尾の describe は sidebar/WorkspaceSection の開閉状態の localStorage キーがホストごとに名前空間化されることを確認する。

// 【補足】vi.mock のファクトリ（ファイル先頭へ巻き上げられる）から参照する共有状態。vi.hoisted で先に作る。
// - baseUrl: useWorkspace() が返すフォーカス中 daemon の URL（'' はページ自身のオリジン）。
// - hosts: オリジン → 偽 daemon の応答関数。capabilitiesCalls はポーリング回数の計測用。
// - sessionPages: listWorkspaceSessionsPage の呼び出し記録（どのオプションで呼ばれたか検証する）。
// - clientConstructs: DaemonClient が何回・どの URL で生成されたかの記録。
// - openHostedWorkspace: 別ホストへのページ遷移関数のモック（実際に遷移させないため）。
const state = vi.hoisted(() => ({
  baseUrl: '',
  hosts: {} as Record<
    string,
    {
      capabilities: () => Promise<unknown>;
      capabilitiesCalls?: number;
      listWorkspaceSessionsPage?: (
        cwd: string,
        options?: Record<string, unknown>,
      ) => Promise<unknown>;
    }
  >,
  sessionPages: [] as Array<{
    origin: string;
    cwd: string;
    options: Record<string, unknown>;
  }>,
  clientConstructs: [] as Array<{ baseUrl: string; token?: string }>,
  openHostedWorkspace: vi.fn(),
}));

// 【補足】SDK の DaemonClient を偽クラスに置き換える。生成時に記録を残し、capabilities() と
// workspaceByCwd(cwd).listWorkspaceSessionsPage() は state.hosts[baseUrl] に登録された応答へ委譲する。
// 未登録のオリジンには reject を返す（＝そのホストに到達できない状態）。
vi.mock('@qwen-code/sdk/daemon', () => ({
  DaemonClient: class {
    baseUrl: string;

    constructor(opts: { baseUrl: string; token?: string }) {
      state.clientConstructs.push(opts);
      this.baseUrl = opts.baseUrl;
    }

    capabilities = () =>
      state.hosts[this.baseUrl]?.capabilities() ??
      Promise.reject(new Error(`no daemon for ${this.baseUrl}`));

    workspaceByCwd = (cwd: string) => ({
      listWorkspaceSessionsPage: (options?: Record<string, unknown>) =>
        state.hosts[this.baseUrl]?.listWorkspaceSessionsPage?.(cwd, options) ??
        Promise.reject(new Error(`no sessions for ${this.baseUrl}`)),
    });

    dispose = () => undefined;
  },
}));

// 【補足】フォーカス中 daemon の URL だけを返す最小限の useWorkspace。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ baseUrl: state.baseUrl }),
}));

// 【補足】workspace-hosts モジュールは本物を使い（vi.importActual）、openHostedWorkspace（別ホストのページへ
// window.location で遷移する関数）だけをモックに差し替える部分モック。jsdom で実際に遷移させないため。
vi.mock('../../config/workspace-hosts', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '../../config/workspace-hosts',
  );
  return { ...actual, openHostedWorkspace: state.openHostedWorkspace };
});

// 【補足】以下の import は上の vi.mock より後に書かれているが、vi.mock は巻き上げられるので
// どの位置の import でもモック済みのモジュールが読み込まれる（位置は読みやすさのため）。
import { DaemonClient } from '@qwen-code/sdk/daemon';
import { DaemonTargetProvider } from '../../config/daemon-target';
import { rememberRemoteConnection } from '../../config/remote-connections';
import {
  readWorkspaceHosts,
  rememberWorkspaceHost,
  WorkspaceHostsEnabled,
} from '../../config/workspace-hosts';
import { useHostFanout } from '../../config/host-fanout';
import { WorkspaceSection } from '../sidebar/WorkspaceSection';
import {
  OtherHostProjects,
  WorkspaceHostHeading,
} from './WorkspaceHostProjects';

// 【補足】ページ自身のオリジン（jsdom の既定 URL のオリジン）。「ローカル」グループの daemon として扱われる。
const PAGE_ORIGIN = window.location.origin;

// 【補足】偽 daemon をオリジンに登録するヘルパー。
// - failWith: 指定すると capabilities() がそのエラーで reject（オフラインや 401 を再現）。
// - features / workspaces: capabilities() の応答内容。
// - sessions: cwd → セッション一覧。listWorkspaceSessionsPage の応答に使い、呼び出しは sessionPages に記録する。
// どちらの分岐でも capabilitiesCalls を数え、ポーリング回数を検証できるようにしている。
function registerHost(
  origin: string,
  options: {
    failWith?: Error;
    features?: string[];
    workspaces?: unknown[];
    sessions?: Record<string, unknown[]>;
  } = {},
): void {
  state.hosts[origin] = {
    capabilities: options.failWith
      ? () => {
          const host = state.hosts[origin]!;
          host.capabilitiesCalls = (host.capabilitiesCalls ?? 0) + 1;
          return Promise.reject(options.failWith);
        }
      : () => {
          const host = state.hosts[origin]!;
          host.capabilitiesCalls = (host.capabilitiesCalls ?? 0) + 1;
          return Promise.resolve({
            workspaces: options.workspaces ?? [],
            features: options.features ?? [],
          });
        },
    listWorkspaceSessionsPage: (cwd, pageOptions) => {
      state.sessionPages.push({
        origin,
        cwd,
        options: pageOptions ?? {},
      });
      return Promise.resolve({ sessions: options.sessions?.[cwd] ?? [] });
    },
  };
}

// 【補足】英語ロケール＋マルチホスト機能を有効（WorkspaceHostsEnabled=true）にして描画する。
// この Context が false だとコンポーネントは何も描画しない。
function renderWithHosts(node: ReactElement): HTMLElement {
  return mountReact(
    <I18nProvider language="en">
      <WorkspaceHostsEnabled.Provider value={true}>
        {node}
      </WorkspaceHostsEnabled.Provider>
    </I18nProvider>,
  );
}

// 【補足】capabilities 取得 → セッション一覧取得 → 状態反映、と非同期が多段に続くので flushReact を 3 回回して落ち着かせる。
async function settle(): Promise<void> {
  await flushReact();
  await flushReact();
  await flushReact();
}

function buttonWithText(container: HTMLElement, text: string) {
  return Array.from(container.querySelectorAll('button')).find((button) =>
    button.textContent?.includes(text),
  );
}

// 【補足】セッションのタイトル要素（data-web-shell-session-title）から、クリック可能な行（role="button"）を探す。
function sessionRow(container: HTMLElement, label: string): HTMLElement | null {
  const title = Array.from(
    container.querySelectorAll<HTMLElement>('[data-web-shell-session-title]'),
  ).find((element) => element.textContent === label);
  return title?.closest<HTMLElement>('[role="button"]') ?? null;
}

describe('WorkspaceHostHeading / OtherHostProjects', () => {
  // 【補足】各テスト前に、保存済みホスト（localStorage）・URL のクエリ・偽 daemon 登録・記録をすべて初期化する。
  // console.warn は取得失敗時のログでテスト出力が汚れないよう黙らせる。
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
    state.baseUrl = '';
    for (const origin of Object.keys(state.hosts)) delete state.hosts[origin];
    state.sessionPages.length = 0;
    state.clientConstructs.length = 0;
    state.openHostedWorkspace.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanupReact();
    vi.restoreAllMocks();
  });

  // 【補足】既知のホストが 1 つ（ページ自身）だけなら、見出しも他ホストのグループも描画しない
  // （単一ホスト利用者の画面を変えないため）。
  it('keeps the plain list until a second host is known', () => {
    const heading = renderWithHosts(<WorkspaceHostHeading />);
    expect(heading.textContent).toBe('');
    const others = renderWithHosts(<OtherHostProjects />);
    expect(
      others.querySelector('[data-testid="other-host-projects"]'),
    ).toBeNull();
  });

  // 【補足】フォーカス中ホストの見出しのバッジが、DaemonAvailability（ヘルスチェック）の結果に追従することを確認する。
  // 偽 fetch の HTTP ステータスを 503 → 401 → 200 と変えて check(true)（強制チェック）し、
  // バッジが offline → unauthorized → connected と変わり、その間もホスト名表示は残ることを見る。
  it('updates the focused host badge after disconnect, rejected credentials, and recovery', async () => {
    state.baseUrl = 'http://remote.example:4173';
    let status = 200;
    const availability = new DaemonAvailability(
      state.baseUrl,
      undefined,
      async (url) =>
        Response.json(
          String(url).endsWith('/health') ? { status: 'ok' } : { features: [] },
          { status },
        ),
    );
    const heading = renderWithHosts(
      <DaemonAvailabilityContext.Provider value={availability}>
        <WorkspaceHostHeading />
      </DaemonAvailabilityContext.Provider>,
    );
    const badge = () =>
      heading.querySelector('[data-testid="host-focused-badge"]');
    try {
      expect(badge()?.textContent).toBe('connected');
      for (const [code, label] of [
        [503, 'offline'],
        [401, 'unauthorized'],
        [200, 'connected'],
      ] as const) {
        status = code;
        await act(async () => availability.check(true));
        expect(badge()?.textContent).toBe(label);
        expect(heading.textContent).toContain('remote.example:4173');
      }
    } finally {
      availability.dispose();
    }
  });

  // 【補足】オンラインの 2 ホスト（a, b）について、保存済みスナップショット（saved-a / saved-b）ではなく
  // daemon から取得したライブのワークスペース・セッションを表示し、状態ヒント（host-status）は出さないこと、
  // セッション行のクリックで onOpenHostSession(オリジン, セッション ID, cwd) が呼ばれることを確認する。
  it('renders live workspaces and sessions from every online host', async () => {
    const onOpenHostSession = vi.fn();
    rememberWorkspaceHost('https://host-a.example', [
      { id: 'a1', cwd: '/srv/saved-a' },
    ]);
    rememberWorkspaceHost('https://host-b.example', [
      { id: 'b1', cwd: '/srv/saved-b' },
    ]);
    registerHost('https://host-a.example', {
      workspaces: [
        { id: 'wa', cwd: '/srv/repo-a', primary: true, trusted: true },
      ],
      sessions: {
        '/srv/repo-a': [
          {
            sessionId: 's-a',
            workspaceCwd: '/srv/repo-a',
            displayName: 'Alpha fix',
          },
        ],
      },
    });
    registerHost('https://host-b.example', {
      workspaces: [
        { id: 'wb', cwd: '/opt/repo-b', primary: true, trusted: true },
      ],
      sessions: {
        '/opt/repo-b': [
          {
            sessionId: 's-b',
            workspaceCwd: '/opt/repo-b',
            displayName: 'Beta fix',
          },
        ],
      },
    });
    const container = renderWithHosts(
      <>
        <WorkspaceHostHeading />
        <OtherHostProjects onOpenHostSession={onOpenHostSession} />
      </>,
    );
    await settle();

    // Both hosts label a group, and the rows come from the daemons, not the
    // saved snapshots ('saved-a'/'saved-b' stay gone once live data lands).
    //
    // 日本語
    // 両ホストがそれぞれグループの見出しになり、行は保存済みスナップショットではなく daemon から来る
    // （ライブデータが届いたら 'saved-a' / 'saved-b' は表示されない）。
    const groups = container.querySelector(
      '[data-testid="other-host-projects"]',
    );
    expect(groups?.textContent).toContain('host-a.example');
    expect(groups?.textContent).toContain('host-b.example');
    expect(groups?.textContent).toContain('repo-a');
    expect(groups?.textContent).toContain('repo-b');
    expect(groups?.textContent).not.toContain('saved-a');
    expect(groups?.textContent).not.toContain('saved-b');
    expect(groups?.querySelector('[data-testid="host-status"]')).toBeNull();

    sessionRow(container, 'Alpha fix')?.click();
    expect(onOpenHostSession).toHaveBeenCalledWith(
      'https://host-a.example',
      's-a',
      '/srv/repo-a',
    );
    sessionRow(container, 'Beta fix')?.click();
    expect(onOpenHostSession).toHaveBeenCalledWith(
      'https://host-b.example',
      's-b',
      '/opt/repo-b',
    );
  });

  // 【補足】セッション一覧の並び順設定はホストごとに localStorage（web-shell:session-sort:<オリジン>）に保存される。
  // 「最後のユーザー質問の時刻順（lastUserPromptAt）」は、その並べ替えに対応した daemon
  // （features に session_last_user_prompt_sort を広告）にだけ送り、非対応の daemon には sortBy を付けない
  // （古い daemon が未知のパラメータで失敗しないように）。
  it("applies each host's own stored question sort only when that host advertises it", async () => {
    rememberWorkspaceHost('https://host-q.example', []);
    registerHost('https://host-q.example', {
      features: ['session_last_user_prompt_sort'],
      workspaces: [
        { id: 'wq', cwd: '/srv/repo-q', primary: true, trusted: true },
      ],
      sessions: {
        '/srv/repo-q': [
          {
            sessionId: 's-q',
            workspaceCwd: '/srv/repo-q',
            displayName: 'Question sort',
          },
        ],
      },
    });
    rememberWorkspaceHost('https://host-r.example', []);
    registerHost('https://host-r.example', {
      workspaces: [
        { id: 'wr', cwd: '/srv/repo-r', primary: true, trusted: true },
      ],
      sessions: {
        '/srv/repo-r': [
          {
            sessionId: 's-r',
            workspaceCwd: '/srv/repo-r',
            displayName: 'Activity sort',
          },
        ],
      },
    });
    localStorage.setItem(
      'web-shell:session-sort:https://host-q.example',
      'lastUserPromptAt',
    );
    localStorage.setItem(
      'web-shell:session-sort:https://host-r.example',
      'lastUserPromptAt',
    );
    renderWithHosts(<OtherHostProjects />);
    await settle();

    const queryFor = (cwd: string) =>
      state.sessionPages.filter((page) => page.cwd === cwd).at(-1);
    expect(queryFor('/srv/repo-q')?.options.sortBy).toBe('lastUserPromptAt');
    expect(queryFor('/srv/repo-r')?.options.sortBy).toBeUndefined();
  });

  // 【補足】表示名が空のセッションは、セッション ID ではなく「Untitled session」と表示する。
  it('renders the untitled label for a nameless fanout session', async () => {
    rememberWorkspaceHost('https://host-n.example', []);
    registerHost('https://host-n.example', {
      workspaces: [
        { id: 'wn', cwd: '/srv/repo-n', primary: true, trusted: true },
      ],
      sessions: {
        '/srv/repo-n': [
          {
            sessionId: 'nameless',
            workspaceCwd: '/srv/repo-n',
            displayName: '',
          },
        ],
      },
    });
    const container = renderWithHosts(
      <>
        <WorkspaceHostHeading />
        <OtherHostProjects onOpenHostSession={vi.fn()} />
      </>,
    );
    await settle();

    const row = sessionRow(container, 'Untitled session');
    expect(row).not.toBeNull();
    expect(sessionRow(container, 'nameless')).toBeNull();
    // The row has no visible id and no details tooltip; the title attribute
    // keeps the id so two nameless rows stay distinguishable.
    // 行には ID が見える形で出ず、詳細ツールチップも無い。title 属性に ID を残すことで、名前の無い行が 2 つあっても区別できる。
    expect(row!.getAttribute('title')).toContain('nameless');
  });

  // 【補足】onOpenHostSession が渡されていない（アプリ内で開く仕組みが未配線）場合は、従来どおり
  // openHostedWorkspace(オリジン, ワークスペース ID) でそのホストのページへ遷移する。
  it('falls back to the legacy navigation when no in-app opener is wired', async () => {
    rememberWorkspaceHost('https://host-c.example', []);
    registerHost('https://host-c.example', {
      workspaces: [
        { id: 'wc', cwd: '/srv/repo-c', primary: true, trusted: true },
      ],
      sessions: {
        '/srv/repo-c': [
          {
            sessionId: 's-c',
            workspaceCwd: '/srv/repo-c',
            displayName: 'Gamma fix',
          },
        ],
      },
    });
    const container = renderWithHosts(<OtherHostProjects />);
    await settle();

    sessionRow(container, 'Gamma fix')?.click();
    expect(state.openHostedWorkspace).toHaveBeenCalledWith(
      'https://host-c.example',
      'wc',
    );
  });

  // 【補足】到達できない（fetch failed）ホストは、保存済みスナップショットのプロジェクトを表示し続け、
  // 控えめな「offline」ヒント（title に「最後に分かっている情報」である旨）を付ける。行は押せて、そのホストへ遷移できる
  // （一時的な断ならページ遷移先で繋がる可能性があるため）。
  it('keeps an offline host usable through its saved group with a muted hint', async () => {
    rememberWorkspaceHost('https://host-d.example', [
      { id: 'd1', cwd: '/srv/old-d' },
    ]);
    registerHost('https://host-d.example', {
      failWith: new Error('fetch failed'),
    });
    const container = renderWithHosts(<OtherHostProjects />);
    await settle();

    const hint = container.querySelector('[data-testid="host-status"]');
    expect(hint?.textContent).toBe('offline');
    expect(hint?.getAttribute('title')).toContain('last known');
    const row = buttonWithText(container, 'old-d');
    expect(row).toBeDefined();
    expect(row?.disabled).toBe(false);
    row?.click();
    expect(state.openHostedWorkspace).toHaveBeenCalledWith(
      'https://host-d.example',
      'd1',
    );
  });

  // 【補足】401（認証切れ）のホストは「unauthorized」と表示し、保存済みプロジェクトの行は無効化（title に「サインイン」の案内）。
  // ただしホスト名の見出しは押せて、ワークスペース ID 無しでそのホストへ遷移する（再認証の入口になる）。
  it('marks an unauthorized host and disables its saved projects', async () => {
    rememberWorkspaceHost('https://host-e.example', [
      { id: 'e1', cwd: '/srv/gated-e' },
    ]);
    registerHost('https://host-e.example', {
      failWith: new Error('Request failed with status 401'),
    });
    const container = renderWithHosts(<OtherHostProjects />);
    await settle();

    const hint = container.querySelector('[data-testid="host-status"]');
    expect(hint?.textContent).toBe('unauthorized');
    const row = buttonWithText(container, 'gated-e');
    expect(row?.disabled).toBe(true);
    expect(row?.getAttribute('title')).toContain('sign in');
    // The host label itself stays a way over — re-authentication starts there.
    // ホスト名ラベル自体は向こうへ渡る道として残る — 再認証はそこから始まる。
    buttonWithText(container, 'host-e.example')?.click();
    expect(state.openHostedWorkspace).toHaveBeenCalledWith(
      'https://host-e.example',
      undefined,
    );
  });

  // 【補足】URL の ?daemon= でリモート daemon（remote.example）にフォーカスしている（クロスオリジン）場合:
  // 1. 見出しにリモートホスト名、グループに「Local」（ページ自身の daemon への戻り道）が、取得完了前から表示される。
  // 2. ページオリジン用の DaemonClient を作って一覧を取り直し、ワークスペース 'a' が表示される。
  // 3. kind:'live'（音声会話用の Live ランタイム）は保存済みカタログ（readWorkspaceHosts）に入れない。
  // 4. ページオリジンへの問い合わせが失敗しても、最後に保存したグループ（l1）は消さない。
  it('synthesizes the local group while cross-origin and refreshes it from the page daemon', async () => {
    state.baseUrl = 'https://remote.example';
    window.history.replaceState(
      {},
      '',
      '/?daemon=https%3A%2F%2Fremote.example',
    );
    rememberWorkspaceHost('https://remote.example', []);
    registerHost('https://remote.example', { workspaces: [] });
    registerHost(PAGE_ORIGIN, {
      workspaces: [
        { id: 'l1', cwd: '/home/me/a', primary: true, trusted: true },
        {
          id: 'l2',
          cwd: '/home/me/live',
          kind: 'live',
          primary: true,
          trusted: true,
        },
      ],
    });
    const container = renderWithHosts(
      <>
        <WorkspaceHostHeading />
        <OtherHostProjects />
      </>,
    );
    // Heading names the connected remote host; the local group exists as the
    // way back even before the refresh resolves.
    // 見出しは接続中のリモートホストを示し、ローカルのグループは更新が終わる前から「戻り道」として存在する。
    expect(container.textContent).toContain('remote.example');
    expect(container.textContent).toContain('Local');
    await settle();

    expect(buttonWithText(container, 'a')).toBeDefined();
    expect(state.clientConstructs.map((opts) => opts.baseUrl)).toContain(
      PAGE_ORIGIN,
    );
    // Live entries stay out of the saved catalog.
    // Live 項目は保存済みカタログに入れない。
    expect(
      readWorkspaceHosts()
        .find((host) => host.origin === PAGE_ORIGIN)
        ?.workspaces.map((ws) => ws.id),
    ).toEqual(['l1']);
    // A failed page-origin probe keeps the last saved group.
    // ページオリジンへの問い合わせが失敗しても、最後に保存したグループは保たれる。
    state.hosts[PAGE_ORIGIN] = {
      capabilities: () => Promise.reject(new Error('fetch failed')),
    };
    await settle();
    expect(
      readWorkspaceHosts()
        .find((host) => host.origin === PAGE_ORIGIN)
        ?.workspaces.map((ws) => ws.id),
    ).toEqual(['l1']);
  });

  // 【補足】保存済みホスト一覧に無くても、過去にリモート接続したことのある daemon（rememberRemoteConnection）も
  // 問い合わせ対象に含めてグループ表示する。
  it('fans out to known remote connections even without a saved host entry', async () => {
    rememberRemoteConnection('https://host-f.example');
    registerHost('https://host-f.example', {
      workspaces: [
        { id: 'wf', cwd: '/srv/repo-f', primary: true, trusted: true },
      ],
    });
    const container = renderWithHosts(<OtherHostProjects />);
    await settle();

    expect(container.textContent).toContain('host-f.example');
    expect(buttonWithText(container, 'repo-f')).toBeDefined();
  });

  it('polls each host once no matter how many consumers subscribe', async () => {
    rememberWorkspaceHost('https://host-i.example', []);
    registerHost('https://host-i.example', {
      workspaces: [
        { id: 'wi', cwd: '/srv/repo-i', primary: true, trusted: true },
      ],
    });
    // The sidebar group (useHostCapabilities) and the App-level fan-out
    // (useHostFanout) both subscribe; the shared store must issue exactly
    // one capabilities round per host (PR review: was 3 pollers per host).
    //
    // 日本語
    // サイドバーのグループ（useHostCapabilities）と App レベルのファンアウト（useHostFanout）の両方が購読する。
    // 共有ストアはホストごとにちょうど 1 回だけ capabilities を問い合わせなければならない
    // （PR レビュー指摘: 以前はホストごとに 3 つのポーラーが動いていた）。
    // 【補足】capabilitiesCalls と DaemonClient の生成回数がともに 1 であることで、重複ポーリングの回帰を検出する。
    function FanoutSubscriber() {
      useHostFanout(['https://host-i.example']);
      return null;
    }
    const container = renderWithHosts(
      <>
        <OtherHostProjects />
        <FanoutSubscriber />
      </>,
    );
    await settle();

    expect(container.textContent).toContain('repo-i');
    expect(state.hosts['https://host-i.example']?.capabilitiesCalls).toBe(1);
    expect(
      state.clientConstructs.filter(
        (opts) => opts.baseUrl === 'https://host-i.example',
      ).length,
    ).toBe(1);
  });

  // 【補足】URL の fanout= に載っている（＝ページの CSP（Content Security Policy）で接続が許可されている）ホストは、
  // 別ページへ遷移せず、アプリ内で daemon の切り替え（URL の ?daemon= を書き換え）で開く。
  // DaemonTargetProvider がその切り替えを担う。openHostedWorkspace（ページ遷移）が呼ばれないことを確認する。
  it('focuses a CSP-covered host in-app instead of navigating', async () => {
    state.baseUrl = 'https://host-g.example';
    window.history.replaceState(
      {},
      '',
      '/?daemon=https%3A%2F%2Fhost-g.example&fanout=https%3A%2F%2Fhost-h.example',
    );
    rememberWorkspaceHost('https://host-g.example', []);
    rememberWorkspaceHost('https://host-h.example', []);
    registerHost('https://host-h.example', { workspaces: [] });
    registerHost(PAGE_ORIGIN, { workspaces: [] });
    const container = renderWithHosts(
      <DaemonTargetProvider>
        <OtherHostProjects />
      </DaemonTargetProvider>,
    );
    await settle();

    expect(container.textContent).toContain('Local');
    buttonWithText(container, 'host-h.example')?.click();
    expect(state.openHostedWorkspace).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('daemon')).toBe(
      'https://host-h.example',
    );
  });
});

// 【補足】sidebar/WorkspaceSection の開閉状態（展開/折りたたみ）を localStorage に保存するキーのテスト。
// 複数ホストに同じ ID のワークスペースがありうるので、storageKey（'<オリジン>\0<ID>'）で名前空間を分ける。
describe('WorkspaceSection storageKey', () => {
  beforeEach(() => {
    localStorage.clear();
    registerHost(PAGE_ORIGIN, { workspaces: [] });
  });

  afterEach(() => {
    cleanupReact();
  });

  // 【補足】storageKey 付きのセクションと無しのセクション（単一ホスト時の従来キー）を並べ、前者だけを折りたたむ。
  // 保存されるのはホスト名前空間付きのキー 1 件だけで値は 'false'、もう一方は展開（aria-expanded=true）のまま。
  // 従来キーを書き換えないことで、既存ユーザーの開閉設定を壊さない。
  it('namespaces expansion preferences without touching single-host keys', () => {
    const workspace = {
      id: 'ws1',
      cwd: '/srv/shared',
      primary: true,
      trusted: true,
    };
    const sectionProps = {
      workspace,
      client: new DaemonClient({ baseUrl: PAGE_ORIGIN }),
      reloadToken: 0,
      untrustedLabel: 'Untrusted',
      readOnlyLabel: 'Read-only',
      trustToOpenLabel: 'Trust to open',
      noSessionsLabel: 'No sessions',
      loadErrorLabel: 'Load failed',
      organizationEnabled: false,
      channelGroupingEnabled: false,
      ungroupedLabel: 'Ungrouped',
      renderSession: () => null,
    };
    const container = mountReact(
      <I18nProvider language="en">
        <WorkspaceSection
          {...sectionProps}
          storageKey={'https://h.example\0ws1'}
        />
        <WorkspaceSection {...sectionProps} />
      </I18nProvider>,
    );
    const toggles = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-expanded]',
    );
    expect(toggles).toHaveLength(2);
    // Collapse only the host-namespaced section.
    // ホスト名前空間付きのセクションだけを折りたたむ。
    toggles[0]?.click();
    const stored = Object.keys(localStorage).filter((key) =>
      key.startsWith('qwen.web-shell.sidebar.workspace-expanded:'),
    );
    expect(stored).toEqual([
      'qwen.web-shell.sidebar.workspace-expanded:https://h.example\0ws1',
    ]);
    expect(localStorage.getItem(stored[0] ?? '')).toBe('false');
    expect(toggles[1]?.getAttribute('aria-expanded')).toBe('true');
  });
});
