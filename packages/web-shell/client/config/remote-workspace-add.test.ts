// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ./remote-workspace-add.ts の「リモートの daemon にワークスペース
// （作業ディレクトリ）を追加する」フローを検証する。大きく 2 つの観点がある:
// 1. 画面遷移（describe 'remote workspace add navigation'）: 戻り先 URL を sessionStorage
//    'qwen-remote-workspace-return' に保存して対象 daemon へ移動し（?addRemoteWorkspace=browse）、
//    完了・キャンセル・放棄（リロードや戻るボタン）時に状態を正しく片付けること
// 2. プロキシ呼び出し（describe 'remote daemon proxy calls'）: ページを配信している daemon 経由で
//    リモート daemon へ中継するとき、2 種類のトークンを取り違えずに送ること
// ./daemon（トークン取得・画面移動）はモックし、window.location は偽オブジェクトに差し替える。

// 【補足】vi.hoisted() で作ったモックは、巻き上げられる vi.mock() ファクトリから参照できる。
const navigateToDaemon = vi.hoisted(() => vi.fn());
const confirmDaemonTarget = vi.hoisted(() => vi.fn());
const getDaemonToken = vi.hoisted(() => vi.fn());
const persistDaemonToken = vi.hoisted(() => vi.fn());
const getAllowedDaemonOrigin = vi.hoisted(() =>
  // 【補足】本物の getAllowedDaemonOrigin の簡易版: http/https の URL ならオリジンを返し、それ以外は ''。
  vi.fn((raw: string) => {
    try {
      const url = new URL(raw);
      return url.protocol === 'http:' || url.protocol === 'https:'
        ? url.origin
        : '';
    } catch {
      return '';
    }
  }),
);

import {
  DaemonAvailability,
  registerDaemonAvailability,
} from '../daemon/availability.js';

vi.mock('./daemon', () => ({
  confirmDaemonTarget,
  getAllowedDaemonOrigin,
  getDaemonToken,
  navigateToDaemon,
  persistDaemonToken,
}));

// 【補足】モック定義後に動的 import（トップレベル await）でテスト対象を読み込み、モック済みの
// ./daemon が確実に使われるようにする。
const {
  addWorkspaceToDaemon,
  clearRemoteWorkspaceAddStep,
  completeRemoteWorkspaceAdd,
  discardAbandonedRemoteWorkspaceAdd,
  fetchRemotePathSuggestions,
  isRemoteWorkspaceAddActive,
  leaveRemoteWorkspaceAdd,
  selectRemoteWorkspaceLocation,
  startRemoteWorkspaceAdd,
} = await import('./remote-workspace-add');

const originalLocation = window.location;
const testOrigin = originalLocation.origin;
const assign = vi.fn();

// 【補足】jsdom の window.location は直接書き換えられないため、必要なプロパティと assign モックを
// 持つ偽オブジェクトに差し替える（afterEach で元に戻す）。
function setLocation(href: string): void {
  const url = new URL(href);
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      href: url.href,
      origin: url.origin,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
      assign,
    },
  });
}

beforeEach(() => {
  setLocation(`${testOrigin}/session/original?workspace=local#token=x`);
  getDaemonToken.mockReset();
  navigateToDaemon.mockReturnValue(true);
});

afterEach(() => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: originalLocation,
  });
  window.history.replaceState(null, '', '/');
  window.sessionStorage.clear();
  vi.clearAllMocks();
});

describe('remote workspace add navigation', () => {
  // 【補足】開始時: 対象 daemon へ continueFlow: 'workspace' で移動し、戻り先（フラグメント除去済み）を
  // 保存すること。daemon を切り替えても「フォルダー選択を続ける」意図を一回限り引き継ぐ。
  it('carries a one-shot browse request across a daemon switch', () => {
    expect(startRemoteWorkspaceAdd('https://remote.example', 'secret')).toBe(
      true,
    );

    expect(navigateToDaemon).toHaveBeenCalledWith(
      'https://remote.example',
      'secret',
      {
        continueFlow: 'workspace',
      },
    );
    expect(window.sessionStorage.getItem('qwen-remote-workspace-return')).toBe(
      `${testOrigin}/session/original?workspace=local`,
    );
  });

  // 【補足】フロー中にフォルダーの参照元（どのコンピューターか）を切り替えても、戻り先は最初に
  // 保存したページのまま上書きされないことを確認。上書きされると途中の画面に戻ってしまう。
  it('switches folder sources without replacing the original return page', () => {
    expect(startRemoteWorkspaceAdd('https://remote.example')).toBe(true);
    setLocation(
      `${testOrigin}/?daemon=https%3A%2F%2Fremote.example&addRemoteWorkspace=browse`,
    );

    expect(selectRemoteWorkspaceLocation(testOrigin)).toBe(true);
    expect(navigateToDaemon).toHaveBeenLastCalledWith(testOrigin, undefined, {
      continueFlow: 'workspace',
    });
    expect(window.sessionStorage.getItem('qwen-remote-workspace-return')).toBe(
      `${testOrigin}/session/original?workspace=local`,
    );
  });

  // 【補足】元のページ自体がリモート daemon（origin.example）を見ていた場合、キャンセルで戻るときに
  // その daemon を confirmDaemonTarget で再確定してから戻ること。
  it('reconfirms a remote daemon saved in the source page', () => {
    setLocation(
      `${testOrigin}/?daemon=https%3A%2F%2Forigin.example&workspace=source`,
    );
    expect(startRemoteWorkspaceAdd('https://target.example')).toBe(true);
    setLocation(
      `${testOrigin}/?daemon=https%3A%2F%2Ftarget.example&addRemoteWorkspace=browse`,
    );

    expect(leaveRemoteWorkspaceAdd()).toBe(true);
    expect(confirmDaemonTarget).toHaveBeenCalledWith('https://origin.example');
    expect(assign).toHaveBeenCalledWith(
      `${testOrigin}/?daemon=https%3A%2F%2Forigin.example&workspace=source`,
    );
  });

  // 【補足】完了後はフローが非アクティブになり、戻り先キーも削除されること。
  it('removes flow state after a completed add', () => {
    window.history.replaceState(null, '', '/?addRemoteWorkspace=browse');
    window.sessionStorage.setItem(
      'qwen-remote-workspace-return',
      `${testOrigin}/session/original`,
    );

    completeRemoteWorkspaceAdd();

    expect(isRemoteWorkspaceAddActive()).toBe(false);
    expect(window.sessionStorage.getItem('qwen-remote-workspace-return')).toBe(
      null,
    );
  });

  it('drops a return location an abandoned hand-over left behind', () => {
    // A reload or the Back button abandons the flow: the marker is gone but the
    // key survives, and the next Cancel in any Add-workspace dialog — including
    // a purely local one — would consume that stale location.
    // リロードや戻るボタンでフローが放棄されると、URL のマーカーは消えるがキーは残る。そのため
    // 次にどこかの「ワークスペース追加」ダイアログで Cancel すると（純粋にローカルなものでも）、
    // その古い戻り先を消費してしまう。
    // 【補足】discardAbandonedRemoteWorkspaceAdd() がその残骸を消し、以後 leave しても遷移しないことを確認。
    window.sessionStorage.setItem(
      'qwen-remote-workspace-return',
      `${testOrigin}/session/original`,
    );
    expect(isRemoteWorkspaceAddActive()).toBe(false);

    discardAbandonedRemoteWorkspaceAdd();

    expect(window.sessionStorage.getItem('qwen-remote-workspace-return')).toBe(
      null,
    );
    expect(leaveRemoteWorkspaceAdd()).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });

  // 【補足】URL からは addRemoteWorkspace マーカーだけを消し、daemon パラメーターやパスは残すこと。
  it('removes only the flow marker from the live URL', () => {
    setLocation(
      `${testOrigin}/session/current?daemon=https%3A%2F%2Fremote.example&addRemoteWorkspace=browse`,
    );
    const replaceState = vi.spyOn(window.history, 'replaceState');

    clearRemoteWorkspaceAddStep();

    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState.mock.calls[0]?.[2]?.toString()).toBe(
      `${testOrigin}/session/current?daemon=https%3A%2F%2Fremote.example`,
    );
  });

  // 【補足】マーカー除去時（clear）と daemon への移動失敗時（failed-switch）のどちらでも、
  // history.state（ホストアプリが入れた host と Web Shell の戻り先情報）を壊さないことを確認する。
  // Web Shell は他アプリに埋め込まれうるので、ホスト側の履歴状態を消すと戻る操作などが壊れる。
  it.each(['clear', 'failed-switch'] as const)(
    'preserves host state and page return context during %s',
    (operation) => {
      const state = {
        host: 'kept',
        __qwenWebShellNavigation: {
          basePath: '',
          source: `${testOrigin}/session/original?workspace=local`,
        },
      };
      window.history.replaceState(
        state,
        '',
        '/plugins?addRemoteWorkspace=browse',
      );
      setLocation(`${testOrigin}/plugins?addRemoteWorkspace=browse`);
      if (operation === 'clear') clearRemoteWorkspaceAddStep();
      else {
        navigateToDaemon.mockReturnValue(false);
        expect(startRemoteWorkspaceAdd('https://remote.example')).toBe(false);
      }
      expect(window.history.state).toEqual(state);
      expect(originalLocation.pathname).toBe('/plugins');
      expect(originalLocation.search).toBe('');
    },
  );

  // 【補足】window が存在しない環境（SSR やワーカー等）でも例外にならず false を返すことを確認。
  it('reports the add flow inactive outside a document', () => {
    vi.stubGlobal('window', undefined);
    try {
      expect(isRemoteWorkspaceAddActive()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('remote daemon proxy calls', () => {
  // 【補足】ローカル daemon（ページの配信元）とは別のリモート daemon のアドレス。
  const REMOTE = 'http://127.0.0.1:5199';

  /**
   * The proxy routes are relative URLs, so they are answered by the daemon that
   * served the page — while `?daemon=` names the *target*. The two credentials
   * are different and must not be swapped: `getDaemonToken` returns a distinct
   * token per argument and nothing at all for the no-argument form, so a call
   * that reads the connected daemon's token instead of the page origin's
   * cannot authenticate here.
   *
   * 日本語
   * プロキシのルートは相対 URL なので、ページを配信した daemon が応答する。一方 `?daemon=` は
   * *転送先（target）* を指す。2 つの認証情報は別物であり、取り違えてはならない:
   * `getDaemonToken` は引数ごとに異なるトークンを返し、引数なしの形では何も返さないので、
   * ページのオリジンではなく接続先 daemon のトークンを読んでしまう呼び出しはここで認証できない。
   * 【補足】つまり Authorization には配信元のトークン（serving-secret）、X-Daemon-Token には
   * 転送先のトークン（target-secret）が入るのが正しい。
   */
  function stubTokens(): void {
    getDaemonToken.mockImplementation((baseUrl?: string) => {
      if (baseUrl === testOrigin) return 'serving-secret';
      if (baseUrl === REMOTE) return 'target-secret';
      return undefined;
    });
  }

  // 【補足】常に成功応答（ディレクトリ候補が空）を返す fetch に差し替え、呼び出し引数を検査できるようにする。
  function stubFetch(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ dir: '/srv', sep: '/', suggestions: [] }),
      text: async () => '',
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】ディレクトリ候補取得プロキシ: 相対 URL に daemon と prefix がエンコードされ、
  // 2 種類のトークンが正しいヘッダーに入ることを確認。
  it('authenticates the path-suggestion proxy to the daemon serving it', async () => {
    setLocation(`${testOrigin}/?daemon=${encodeURIComponent(REMOTE)}`);
    stubTokens();
    const fetchMock = stubFetch();

    await fetchRemotePathSuggestions(REMOTE, '/srv/');

    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe(
      `/remote-workspace-path-suggestions?daemon=${encodeURIComponent(REMOTE)}&prefix=%2Fsrv%2F`,
    );
    expect(new Headers(init.headers)).toEqual(
      new Headers({
        Authorization: 'Bearer serving-secret',
        'X-Daemon-Token': 'target-secret',
      }),
    );
  });

  // 【補足】プロキシ経由の呼び出しが 502 で失敗しても、それは転送先の問題であってローカル daemon の
  // 障害ではない。ローカルの DaemonAvailability（死活監視）を 'available' のままにし、追加の
  // ヘルスチェック fetch も発生させない（呼び出し 1 回だけ）ことを確認する。
  // `await Promise.resolve()` はマイクロタスクを 1 回進め、非同期の副作用が起きる機会を与えるため。
  it('attributes a failed remote proxy call to the target, not the local daemon', async () => {
    setLocation(`${testOrigin}/?daemon=${encodeURIComponent(REMOTE)}`);
    stubTokens();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/remote-workspace-path-suggestions')) {
        return {
          ok: false,
          status: 502,
          json: async () => ({}),
          text: async () => '',
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', features: [] }),
        text: async () => '',
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const availability = new DaemonAvailability(
      testOrigin,
      'serving-secret',
      fetchMock as typeof fetch,
    );
    const unregister = registerDaemonAvailability(
      testOrigin,
      'serving-secret',
      availability,
    );
    try {
      await expect(fetchRemotePathSuggestions(REMOTE, '/srv/')).rejects.toThrow(
        'Failed to fetch directory suggestions',
      );
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(availability.getSnapshot()).toBe('available');
    } finally {
      unregister();
      availability.dispose();
    }
  });

  // 【補足】ワークスペース登録プロキシ: POST /remote-workspaces の本文（daemon, cwd, persist,
  // displayName）とヘッダーを確認。
  it('authenticates the workspace-registration proxy to the daemon serving it', async () => {
    setLocation(`${testOrigin}/?daemon=${encodeURIComponent(REMOTE)}`);
    stubTokens();
    const fetchMock = stubFetch();

    await addWorkspaceToDaemon(REMOTE, '/srv/shared-checkout/', true, 'Shared');

    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      { method: string; headers: Record<string, string>; body: string },
    ];
    expect(url).toBe('/remote-workspaces');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers)).toEqual(
      new Headers({
        'Content-Type': 'application/json',
        Authorization: 'Bearer serving-secret',
        'X-Daemon-Token': 'target-secret',
      }),
    );
    expect(JSON.parse(init.body)).toEqual({
      daemon: REMOTE,
      cwd: '/srv/shared-checkout/',
      persist: true,
      displayName: 'Shared',
    });
  });

  // 【補足】どちらの daemon もトークン不要なら認証ヘッダーを一切付けず、再認証の画面移動もしない。
  it('sends no credential headers when neither daemon requires a token', async () => {
    setLocation(`${testOrigin}/?daemon=${encodeURIComponent(REMOTE)}`);
    getDaemonToken.mockReturnValue(undefined);
    const fetchMock = stubFetch();

    await fetchRemotePathSuggestions(REMOTE, '/srv/');

    const [, init] = fetchMock.mock.calls[0] as [
      string,
      { headers: Record<string, string> },
    ];
    expect(new Headers(init.headers)).toEqual(new Headers({}));
    expect(navigateToDaemon).not.toHaveBeenCalled();
  });

  // 【補足】転送先のトークンが古く 401 で拒否された場合: 例外を投げ、そのトークンを空文字で消し、
  // 転送先 daemon の認証画面へ移動して（continueFlow: 'workspace'）フローを再開できるようにする。
  // ディレクトリ参照とワークスペース登録の両方で同じ挙動になることを it.each で確認している。
  it.each([
    ['directory browse', () => fetchRemotePathSuggestions(REMOTE, '/srv/')],
    [
      'workspace registration',
      () => addWorkspaceToDaemon(REMOTE, '/srv/shared-checkout/', false),
    ],
  ])(
    'reopens target authentication after a rejected %s credential',
    async (_, request) => {
      getDaemonToken.mockImplementation((baseUrl?: string) =>
        baseUrl === REMOTE ? 'stale-target-secret' : undefined,
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: 401,
          text: async () => 'Unauthorized',
        })),
      );

      await expect(request()).rejects.toMatchObject({ status: 401 });
      expect(persistDaemonToken).toHaveBeenCalledWith('', REMOTE);
      expect(navigateToDaemon).toHaveBeenCalledWith(REMOTE, undefined, {
        continueFlow: 'workspace',
      });
    },
  );
});
