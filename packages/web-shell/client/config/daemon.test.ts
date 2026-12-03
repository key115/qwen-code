// @vitest-environment jsdom

import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';

// 【補足】このファイルの役割: ./daemon.ts の「接続先 daemon の決定」と「認証トークンの扱い」を検証する。
// Web Shell はブラウザ上のクライアントで、URL の ?daemon=<オリジン> で接続先の daemon（qwen serve）
// を選び、#token=... / ?token=... や sessionStorage に保存した bearer トークンで認証する。
// 主な検証対象:
// - getDaemonBaseUrl / getAllowedDaemonOrigin: ?daemon= の値を安全なオリジンだけに制限する
// - isPageOriginDaemon / isLocalDaemon: 接続先がページ自身のオリジン（このコンピューター）か
// - buildDaemonConnectionUrl / navigateToDaemon: daemon 切り替え時の URL 書き換えと状態の片付け
// - getDaemonToken / persistDaemonToken / removeDaemonTokenFromUrl: トークンの取得・タブ単位の保存・URL からの除去
// - waitForDaemonTokenMessage: ブラウザ拡張（親フレーム）から postMessage で届くトークンの受理
// - getFanoutOrigins / syncFanoutParams: 複数 daemon 同時接続（fan-out）用の ?fanout= の解析と同期
// 【補足】daemon.ts はモジュール読み込み時の URL を基に状態をキャッシュするため、各テストは
// vi.resetModules() でモジュールを捨て、window.location を差し替えてから動的 import し直している。

describe('getAllowedDaemonOrigin (via getDaemonBaseUrl)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  // 【補足】jsdom の window.location を、指定 URL 相当の値を持つ単純なオブジェクトに置き換える。
  // 本物の location は書き換えるとページ遷移扱いになるため、defineProperty で差し替えている。
  function setup(pageUrl: string) {
    const url = new URL(pageUrl);
    Object.defineProperty(window, 'location', {
      value: {
        origin: url.origin,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        href: url.href,
        search: url.search,
      },
      writable: true,
      configurable: true,
    });
  }

  // 【補足】ページ URL と ?daemon= の値を設定したうえでモジュールを読み込み、getDaemonBaseUrl() の
  // 結果（受理されれば正規化されたオリジン、拒否なら ''）を返すヘルパー。
  async function getDaemonBaseUrlWith(pageUrl: string, daemonParam: string) {
    setup(pageUrl);
    Object.defineProperty(window, 'location', {
      value: {
        ...window.location,
        search: `?daemon=${encodeURIComponent(daemonParam)}`,
      },
      writable: true,
      configurable: true,
    });
    const mod = await import('./daemon');
    return mod.getDaemonBaseUrl();
  }

  it('accepts same-origin daemon URL', async () => {
    setup('http://localhost:5173');
    Object.defineProperty(window, 'location', {
      value: {
        ...window.location,
        search: '?daemon=http://localhost:5173',
      },
      writable: true,
      configurable: true,
    });
    const mod = await import('./daemon');
    expect(mod.getDaemonBaseUrl()).toBe('http://localhost:5173');
  });

  it('accepts an external HTTPS daemon', async () => {
    const result = await getDaemonBaseUrlWith(
      'http://localhost:5173',
      'https://daemon.example.com:4170',
    );
    expect(result).toBe('https://daemon.example.com:4170');
  });

  // 【補足】ftp: など http/https 以外のスキームは接続先として認めない。
  it('rejects non-HTTP scheme', async () => {
    const result = await getDaemonBaseUrlWith(
      'http://localhost:5173',
      'ftp://localhost:5173',
    );
    expect(result).toBe('');
  });

  it('accepts a loopback daemon on a different port', async () => {
    const result = await getDaemonBaseUrlWith(
      'http://localhost:5173',
      'http://localhost:4170',
    );
    expect(result).toBe('http://localhost:4170');
  });

  // A bracketed IPv6 literal is not a valid CSP host-source, so a remote
  // bracketed target would loop the gate on "unreachable"; only the page's
  // own origin is exempt, where 'self' already covers the connection.
  // 角括弧付きの IPv6 リテラル（例: [::1]）は CSP の host-source として有効ではないため、
  // 別オリジンの角括弧付きターゲットを許すと、ゲート画面が「到達不能」で堂々巡りになる。
  // 例外はページ自身のオリジンだけで、その場合は 'self' が接続をカバーしている。
  // 【補足】CSP（Content Security Policy）の connect-src に載せられない宛先は、ブラウザが通信を遮断する。
  it('rejects a bracketed IPv6 daemon on a different origin', async () => {
    const result = await getDaemonBaseUrlWith(
      'http://localhost:5173',
      'http://[::1]:4170',
    );
    expect(result).toBe('');
  });

  it('accepts a bracketed IPv6 daemon that is the page origin', async () => {
    const result = await getDaemonBaseUrlWith(
      'http://[::1]:4170',
      'http://[::1]:4170',
    );
    expect(result).toBe('http://[::1]:4170');
  });

  it('accepts an external HTTP daemon', async () => {
    const result = await getDaemonBaseUrlWith(
      'http://localhost:5173',
      'http://daemon.example.com:4170',
    );
    expect(result).toBe('http://daemon.example.com:4170');

    const sameOrigin = await getDaemonBaseUrlWith(
      'http://daemon.example.com:4170',
      'http://daemon.example.com:4170',
    );
    expect(sameOrigin).toBe('http://daemon.example.com:4170');
  });

  // 【補足】オリジン以外の要素を含む値はすべて拒否する。セミコロン（生 / %3B エンコード）は CSP ヘッダーに
  // 埋め込まれたとき `sandbox` などの別ディレクティブを注入される恐れがあるため【推測】。
  // user:pass@、パス、クエリ、フラグメントも、トークン漏えいや意図しない宛先を防ぐために拒否する。
  it('rejects credentials, paths, queries, and fragments', async () => {
    for (const raw of [
      'http://evil.example;sandbox',
      'http://evil.example%3Bsandbox',
    ]) {
      await expect(
        getDaemonBaseUrlWith('http://localhost:5173', raw),
      ).resolves.toBe('');
    }
    await expect(
      getDaemonBaseUrlWith(
        'http://localhost:5173',
        'https://user:pass@daemon.example.com',
      ),
    ).resolves.toBe('');
    await expect(
      getDaemonBaseUrlWith(
        'http://localhost:5173',
        'https://daemon.example.com/api',
      ),
    ).resolves.toBe('');
    await expect(
      getDaemonBaseUrlWith(
        'http://localhost:5173',
        'https://daemon.example.com?token=secret',
      ),
    ).resolves.toBe('');
    await expect(
      getDaemonBaseUrlWith(
        'http://localhost:5173',
        'https://daemon.example.com#token=secret',
      ),
    ).resolves.toBe('');
  });

  it('returns empty for non-parseable URL', async () => {
    const result = await getDaemonBaseUrlWith(
      'http://localhost:5173',
      'not-a-valid-url:///',
    );
    expect(result).toBe('');
  });

  it('returns empty when no daemon param', async () => {
    setup('http://localhost:5173');
    Object.defineProperty(window, 'location', {
      value: { ...window.location, search: '' },
      writable: true,
      configurable: true,
    });
    const mod = await import('./daemon');
    expect(mod.getDaemonBaseUrl()).toBe('');
  });

  // 【補足】ページも daemon も 127.0.0.1 でもポートが違えば別オリジン = リモート扱い（isLocalDaemon が false）。
  // ローカル専用機能（ローカルファイル連携等）を誤って有効にしないため。
  it('treats a different-origin loopback daemon as remote on a loopback page', async () => {
    setup('http://127.0.0.1:5173/?daemon=http://127.0.0.1:4170');
    const mod = await import('./daemon');
    expect(mod.isLocalDaemon()).toBe(false);
  });

  it('keeps a same-origin loopback daemon host-local', async () => {
    setup('http://127.0.0.1:5173');
    const mod = await import('./daemon');
    expect(mod.isLocalDaemon()).toBe(true);
  });
});

describe('isPageOriginDaemon', () => {
  function setupPage(pageUrl: string) {
    const url = new URL(pageUrl);
    Object.defineProperty(window, 'location', {
      value: {
        origin: url.origin,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        href: url.href,
        search: url.search,
      },
      writable: true,
      configurable: true,
    });
  }

  // 【補足】isPageOriginDaemon(baseUrl): 接続先がページ自身のオリジンかどうか。未指定（''/undefined）も
  // 「ページ自身の daemon」とみなす。
  it('is true for the page origin, and for an unset baseUrl', async () => {
    setupPage('http://127.0.0.1:4170');
    const mod = await import('./daemon');
    expect(mod.isPageOriginDaemon('http://127.0.0.1:4170')).toBe(true);
    // No daemon selected yet: the page origin is the daemon.
    // まだ daemon が選ばれていない: ページのオリジンが daemon である。
    expect(mod.isPageOriginDaemon('')).toBe(true);
    expect(mod.isPageOriginDaemon(undefined)).toBe(true);
  });

  // The local-files bridge gate: a cross-origin daemon target must not mount
  // the client-local bridge for any consumer, standalone or embedded.
  // ローカルファイルブリッジのゲート: 別オリジンの daemon が接続先の場合は、スタンドアロンでも
  // 埋め込みでも、どの利用側に対してもクライアントローカルのブリッジをマウントしてはならない。
  it('is false for a cross-origin daemon, even a loopback one', async () => {
    setupPage('http://127.0.0.1:4170');
    const mod = await import('./daemon');
    expect(mod.isPageOriginDaemon('http://dev-box:4170')).toBe(false);
    expect(mod.isPageOriginDaemon('http://localhost:4170')).toBe(false);
  });
});

describe('buildDaemonConnectionUrl', () => {
  // 【補足】buildDaemonConnectionUrl(target, currentHref): daemon 切り替え先の URL を組み立てる。
  // 旧 daemon に属する状態（/session/<id> パス、workspace、context、split、#token）は消し、
  // theme のような UI 設定だけを残すことを確認。末尾スラッシュ付き target も正規化される。
  it('switches daemon while clearing session-scoped state', async () => {
    const { buildDaemonConnectionUrl } = await import('./daemon');
    const result = buildDaemonConnectionUrl(
      'http://remote.example:4170/',
      'http://localhost:5173/app/session/old?workspace=one&context=live&theme=light&split=a,b#token=secret',
    );
    expect(result).toBe(
      'http://localhost:5173/app?theme=light&daemon=http%3A%2F%2Fremote.example%3A4170',
    );
  });

  // 【補足】ページ自身のオリジンへ戻るときは ?daemon= を付けない（既定の接続先に戻る）。
  it('removes the daemon override when switching back to page origin', async () => {
    const { buildDaemonConnectionUrl } = await import('./daemon');
    expect(
      buildDaemonConnectionUrl(
        'http://localhost:5173',
        'http://localhost:5173/?daemon=https%3A%2F%2Fremote.example',
      ),
    ).toBe('http://localhost:5173/');
  });

  it('rejects an invalid target', async () => {
    const { buildDaemonConnectionUrl } = await import('./daemon');
    expect(
      buildDaemonConnectionUrl('file:///tmp/daemon', 'http://localhost:5173/'),
    ).toBeUndefined();
  });
});

describe('navigateToDaemon', () => {
  beforeEach(() => {
    vi.resetModules();
    window.sessionStorage.clear();
  });

  // The split set is per-tab (sessionStorage) and the daemon switch navigates
  // in the same tab on the page origin, so storage — not the URL — is what
  // would carry the previous daemon's split into the new one.
  // 分割表示（split）のセッション集合はタブ単位（sessionStorage）で保持され、daemon の切り替えは
  // ページのオリジン上で同じタブ内の遷移になる。そのため前の daemon の split を新しい daemon へ
  // 持ち込んでしまうのは URL ではなくストレージの方である。
  // 【補足】setupPage は location を差し替え、assign（別 URL へ遷移）と reload（再読み込み）を
  // モックで観測できるようにする。navigateToDaemon がどちらを選ぶかが多くのテストの焦点。
  function setupPage(href: string) {
    const url = new URL(href);
    const assign = vi.fn();
    const reload = vi.fn();
    Object.defineProperty(window, 'location', {
      value: {
        origin: url.origin,
        hostname: url.hostname,
        href: url.href,
        search: url.search,
        hash: url.hash,
        assign,
        reload,
      },
      writable: true,
      configurable: true,
    });
    return { assign, reload };
  }

  // 【補足】別 daemon へ切り替えるときは assign で遷移し、split セッション一覧を削除する。
  it('forgets the split set when switching to another daemon', async () => {
    window.sessionStorage.setItem(
      'qwen-webshell-split-sessions',
      JSON.stringify(['old-daemon-session']),
    );
    const { assign, reload } = setupPage('http://localhost:5173/app');
    const mod = await import('./daemon');
    mod.navigateToDaemon('http://remote.example:4170');
    expect(assign).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(
      window.sessionStorage.getItem('qwen-webshell-split-sessions'),
    ).toBeNull();
  });

  it('forgets the split set when switching back to the page-origin daemon', async () => {
    window.sessionStorage.setItem(
      'qwen-webshell-split-sessions',
      JSON.stringify(['remote-session']),
    );
    const { assign } = setupPage(
      'http://localhost:5173/app?daemon=https%3A%2F%2Fremote.example',
    );
    const mod = await import('./daemon');
    mod.navigateToDaemon('http://localhost:5173');
    expect(assign).toHaveBeenCalledTimes(1);
    // A switch back leaves a daemon too: keeping the set would restore these
    // ids into the page-origin daemon, which 404s on them and then re-saves
    // the survivors, so the leak would outlive further refreshes.
    // 元に戻る切り替えも daemon を離れることに変わりはない: 集合を残すとそれらの id がページ
    // オリジンの daemon に復元され、そこでは 404 になり、生き残ったものが再保存されるので、
    // この漏れはその後のリロードを経ても残り続けてしまう。
    expect(
      window.sessionStorage.getItem('qwen-webshell-split-sessions'),
    ).toBeNull();
  });

  // 【補足】今使っている daemon への再接続なら reload（その場で再読み込み）し、split も保持する。
  it('keeps the split set when reconnecting to the daemon already in use', async () => {
    const saved = JSON.stringify(['remote-session']);
    window.sessionStorage.setItem('qwen-webshell-split-sessions', saved);
    const { assign, reload } = setupPage(
      'http://localhost:5173/app?daemon=https%3A%2F%2Fremote.example',
    );
    const mod = await import('./daemon');
    mod.navigateToDaemon('https://remote.example');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('qwen-webshell-split-sessions')).toBe(
      saved,
    );
  });

  // A changed target must keep the full scrub: `?split=`, `?workspace=` and the
  // `/session/<id>` pathname all name state of the daemon being left behind.
  // 接続先が変わる場合は完全な除去を続けなければならない: `?split=`、`?workspace=`、
  // `/session/<id>` のパスはどれも、離れる daemon の状態を指しているため。
  it('scrubs the deep link when the target actually changes', async () => {
    const { assign, reload } = setupPage(
      'http://localhost:5173/app/session/abc?workspace=%2Fproj%2Ffoo&context=live',
    );
    const mod = await import('./daemon');
    mod.navigateToDaemon('http://remote.example:4170');
    expect(reload).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledTimes(1);
    const assigned = new URL(assign.mock.calls[0]![0] as string);
    expect(assigned.pathname).not.toContain('/session/abc');
    expect(assigned.searchParams.get('workspace')).toBeNull();
    expect(assigned.searchParams.get('context')).toBeNull();
  });

  // 【補足】?addRemoteWorkspace=browse（ワークスペース追加フローの継続マーカー）は、
  // continueFlow: 'workspace' を指定したときだけ遷移先に引き継がれる。
  it('carries the remote workspace continuation only when requested', async () => {
    const { assign } = setupPage(
      'http://localhost:5173/app?addRemoteWorkspace=browse',
    );
    const mod = await import('./daemon');

    mod.navigateToDaemon('http://remote.example:4170');
    let assigned = new URL(assign.mock.calls[0]![0] as string);
    expect(assigned.searchParams.get('addRemoteWorkspace')).toBeNull();

    assign.mockClear();
    mod.navigateToDaemon('http://remote.example:4170', undefined, {
      continueFlow: 'workspace',
    });
    assigned = new URL(assign.mock.calls[0]![0] as string);
    expect(assigned.searchParams.get('addRemoteWorkspace')).toBe('browse');
  });

  // 【補足】continueFlow: 'connection' のときは ?addRemoteConnection=verify を付ける（接続確認フロー）。
  it('carries connection verification only when requested', async () => {
    const { assign } = setupPage('http://localhost:5173/app');
    const mod = await import('./daemon');

    mod.navigateToDaemon('http://remote.example:4170', undefined, {
      continueFlow: 'connection',
    });

    const assigned = new URL(assign.mock.calls[0]![0] as string);
    expect(assigned.searchParams.get('addRemoteConnection')).toBe('verify');
    expect(assigned.searchParams.get('addRemoteWorkspace')).toBeNull();
  });

  // The Daemon Status address field is pre-filled with the current target, so
  // this is the form's DEFAULT click — an operator rotating a bearer token must
  // not be rebooted out of the session a plain F5 would have kept.
  // Daemon Status のアドレス欄には現在の接続先が予め入っているので、これはフォームの既定の
  // クリック操作である — bearer トークンを差し替えた（rotate）だけの運用者が、普通の F5 なら
  // 保たれていたセッションから追い出されてはならない。
  it('reloads in place on a same-target reconnect instead of assigning a scrubbed URL', async () => {
    const { assign, reload } = setupPage(
      'http://localhost:5173/app/session/abc?workspace=%2Fproj%2Ffoo&context=live',
    );
    const mod = await import('./daemon');
    mod.navigateToDaemon('http://localhost:5173', 'rotated-token');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
    // The persist half still ran, or the reload would boot the old credential.
    // 保存（persist）処理は実行済みであること。そうでないと再読み込みで古い認証情報のまま起動してしまう。
    expect(mod.getDaemonToken('http://localhost:5173')).toBe('rotated-token');
  });

  // 【補足】同じ接続先で reload する場合でも、継続マーカーは replaceState で現在の URL に付け直してから
  // 再読み込みすることで引き継がれる。
  it('preserves continuation when reloading the current target', async () => {
    const { reload } = setupPage('http://localhost:5173/app');
    const replaceState = vi
      .spyOn(window.history, 'replaceState')
      .mockImplementation(() => undefined);
    const mod = await import('./daemon');

    mod.navigateToDaemon('http://localhost:5173', undefined, {
      continueFlow: 'workspace',
    });

    expect(reload).toHaveBeenCalledTimes(1);
    const replaced = new URL(replaceState.mock.calls[0]![2] as URL);
    expect(replaced.searchParams.get('addRemoteWorkspace')).toBe('browse');
  });

  // Boot scrubbed the fragment, so with storage disabled the in-memory cache
  // is the only copy: a reload would come back unauthenticated.
  // 起動時にフラグメントは除去済みなので、ストレージが無効だとメモリ上のキャッシュが唯一の
  // コピーになる: 再読み込みすると未認証の状態で戻ってきてしまう。
  // 【補足】そのため reload も assign もせずページに留まり、トークンはメモリ上で使い続ける。
  it('stays on the page when a same-target token cannot survive a reload', async () => {
    const { assign, reload } = setupPage(
      'http://localhost:5173/app/session/abc',
    );
    const original = window.sessionStorage;
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new Error('storage disabled');
      },
      configurable: true,
    });
    try {
      const mod = await import('./daemon');
      mod.navigateToDaemon('http://localhost:5173', 'rotated-token');
      expect(reload).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
      expect(mod.getDaemonToken('http://localhost:5173')).toBe('rotated-token');
    } finally {
      Object.defineProperty(window, 'sessionStorage', {
        value: original,
        writable: true,
        configurable: true,
      });
    }
  });

  // The gate also renders "Return to local workspaces" for an unresolvable
  // `?daemon=`, and it targets the page origin — which is exactly what
  // getDaemonBaseUrl() reports for an override it cannot resolve. Reloading
  // there would re-load the same invalid URL and the escape hatch would loop,
  // so this case must still be rewritten.
  // ゲート画面は解決できない `?daemon=` に対しても「ローカルのワークスペースに戻る」を表示し、
  // その遷移先はページのオリジンである — これは解決できない上書き指定に対して getDaemonBaseUrl()
  // が報告する値と全く同じ。そこで reload すると同じ不正な URL を読み込み直して脱出口が無限ループ
  // になるので、この場合も URL を書き換えなければならない。
  it('rewrites an unresolvable ?daemon= instead of reloading it', async () => {
    const { assign, reload } = setupPage(
      'http://localhost:5173/app?daemon=ftp%3A%2F%2Fdaemon.example',
    );
    const mod = await import('./daemon');
    mod.navigateToDaemon('http://localhost:5173');
    expect(reload).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledTimes(1);
    const assigned = new URL(assign.mock.calls[0]![0] as string);
    expect(assigned.searchParams.get('daemon')).toBeNull();
  });

  // Boot keeps a fragment token on the invalid-target path for recovery, but
  // returning to the page origin must not assign it to the page daemon.
  // 起動処理は、不正なターゲットの経路では復旧用にフラグメントのトークンを残すが、ページの
  // オリジンへ戻るときにそれをページの daemon のものとして割り当ててはならない。
  it('does not persist a URL credential from a rejected daemon override', async () => {
    const { assign } = setupPage(
      'http://localhost:5173/app?daemon=ftp%3A%2F%2Fdaemon.example#token=url-secret',
    );
    const mod = await import('./daemon');
    expect(mod.navigateToDaemon('http://localhost:5173')).toBe(true);
    expect(window.sessionStorage.getItem('qwen-daemon-token')).toBeNull();
    const assigned = new URL(assign.mock.calls[0]![0] as string);
    expect(assigned.searchParams.get('token')).toBeNull();
    expect(assigned.hash).toBe('');
  });

  // The salvage is for a URL credential that belongs to the page's own daemon.
  // While a valid `?daemon=` names someone else, the URL token is theirs, and
  // switching back must not file it under the page origin's key.
  // 救済（salvage）は、ページ自身の daemon に属する URL の認証情報のためのもの。有効な
  // `?daemon=` が別の相手を指している間は、URL のトークンはその相手のものであり、戻るときに
  // ページオリジンのキーで保存してはならない。
  it('does not salvage a URL token that belongs to another daemon', async () => {
    const { assign } = setupPage(
      'http://localhost:5173/app?daemon=https%3A%2F%2Fremote.example#token=remote-secret',
    );
    const mod = await import('./daemon');
    expect(mod.navigateToDaemon('http://localhost:5173')).toBe(true);
    expect(window.sessionStorage.getItem('qwen-daemon-token')).toBeNull();
    expect(assign).toHaveBeenCalledTimes(1);
  });

  // A target switch carries the credential in storage alone. With the write
  // refused the landed page would hold nothing for the new target while the
  // dialog read the switch as successful.
  // 接続先の切り替えでは、認証情報はストレージだけで運ばれる。書き込みが拒否されると、
  // 遷移先のページは新しい接続先のトークンを何も持たないのに、ダイアログは切り替え成功と
  // 解釈してしまう。
  // 【補足】そのため navigateToDaemon は false を返し、遷移もしない（呼び出し側がエラー表示できる）。
  it('reports a blocked switch when the new target keeps no credential', async () => {
    const { assign, reload } = setupPage('http://localhost:5173/app');
    const original = window.sessionStorage;
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new Error('storage disabled');
      },
      configurable: true,
    });
    try {
      const mod = await import('./daemon');
      expect(
        mod.navigateToDaemon('http://remote.example:4170', 'remote-token'),
      ).toBe(false);
      expect(assign).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'sessionStorage', {
        value: original,
        writable: true,
        configurable: true,
      });
    }
  });
});

describe('getDaemonToken', () => {
  beforeEach(() => {
    vi.resetModules();
    // The token now persists per-tab (#7301); isolate tests from each
    // other's persisted copies.
    // トークンはタブ単位で保存されるようになった（#7301）。テスト同士が互いの保存コピーに
    // 影響されないよう分離する。
    window.sessionStorage.clear();
  });

  // 【補足】URL のクエリ（search）とフラグメント（hash）だけを持つ location に差し替えるヘルパー。
  function setupToken(search: string, hash: string) {
    Object.defineProperty(window, 'location', {
      value: { search, hash, href: `http://localhost:4170/${search}${hash}` },
      writable: true,
      configurable: true,
    });
  }

  // The restore half has to re-define the property with value/writable/
  // configurable or window.sessionStorage stays a throwing getter for the
  // rest of the file — keep the dance in one place.
  // 復元側では value/writable/configurable を付けてプロパティを定義し直す必要がある。さもないと
  // window.sessionStorage はファイルの残り全体で例外を投げる getter のままになる — この手順は
  // 1 か所にまとめておく。
  // 【補足】プライベートブラウズ等で sessionStorage が使えない環境を再現するためのヘルパー。
  async function withSessionStorageThrowing<T>(
    run: () => Promise<T>,
  ): Promise<T> {
    const original = window.sessionStorage;
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new Error('storage disabled');
      },
      configurable: true,
    });
    try {
      return await run();
    } finally {
      Object.defineProperty(window, 'sessionStorage', {
        value: original,
        writable: true,
        configurable: true,
      });
    }
  }

  it('reads the token from the URL fragment', async () => {
    setupToken('', '#token=frag-secret');
    const mod = await import('./daemon');
    expect(mod.getDaemonToken()).toBe('frag-secret');
  });

  it('falls back to the query parameter', async () => {
    setupToken('?token=query-secret', '');
    const mod = await import('./daemon');
    expect(mod.getDaemonToken()).toBe('query-secret');
  });

  // 【補足】フラグメントはサーバーへ送られずアクセスログに残らないため、クエリより優先される【推測】。
  it('prefers the fragment over the query parameter', async () => {
    setupToken('?token=query-secret', '#token=frag-secret');
    const mod = await import('./daemon');
    expect(mod.getDaemonToken()).toBe('frag-secret');
  });

  it('returns undefined when neither is present', async () => {
    setupToken('', '');
    const mod = await import('./daemon');
    expect(mod.getDaemonToken()).toBeUndefined();
  });

  // Regression for #7301: removeDaemonTokenFromUrl() strips the fragment
  // for history hygiene, so a refreshed page has no token in the URL at
  // all. The first load must persist the token per-tab and later loads
  // must fall back to it.
  // #7301 の退行テスト: removeDaemonTokenFromUrl() は履歴をきれいに保つためにフラグメントを
  // 除去するので、リロードしたページの URL にはトークンが全く無い。初回読み込みでトークンを
  // タブ単位で保存し、以降の読み込みではそれにフォールバックしなければならない。
  it('survives a page refresh via the per-tab persisted copy', async () => {
    setupToken('', '#token=frag-secret');
    const first = await import('./daemon');
    expect(first.getDaemonToken()).toBe('frag-secret');

    // Simulate the refresh: fresh module state (in-memory cache gone),
    // URL already cleaned — sessionStorage is all that remains.
    // リロードを再現する: モジュール状態は新品（メモリ上のキャッシュは消える）、URL は既に
    // 掃除済み — 残っているのは sessionStorage だけ。
    vi.resetModules();
    setupToken('', '#/chat');
    const second = await import('./daemon');
    expect(second.getDaemonToken()).toBe('frag-secret');
    expect(second.getDaemonAuthHeaders()).toEqual({
      Authorization: 'Bearer frag-secret',
    });
  });

  it('prefers a fresh URL token over a stale persisted one', async () => {
    window.sessionStorage.setItem('qwen-daemon-token', 'stale-secret');
    setupToken('', '#token=new-secret');
    const mod = await import('./daemon');
    expect(mod.getDaemonToken()).toBe('new-secret');
    // The persisted copy is refreshed for the next reload.
    // 次回のリロードに備えて、保存コピーも更新される。
    expect(window.sessionStorage.getItem('qwen-daemon-token')).toBe(
      'new-secret',
    );
  });

  // 【補足】ページ用（キー 'qwen-daemon-token'）のトークンを、別のリモート daemon へ送ってはならない。
  // 送るとローカル daemon の認証情報が第三者に漏れる。
  it('does not reuse the same-origin token for a selected remote daemon', async () => {
    window.sessionStorage.setItem('qwen-daemon-token', 'local-secret');
    setupToken('?daemon=https%3A%2F%2Fdaemon.example.com', '');
    const mod = await import('./daemon');
    expect(mod.getDaemonToken()).toBeUndefined();
  });

  // 【補足】URL のトークンは ?daemon= で指定された接続先（または不正指定時は元のページ）のもの。
  // 別の接続先 b.example を問い合わせても返さず、保存もせず、URL のフラグメントも残すことを確認。
  it.each(['?daemon=10.0.0.9:4170', '?daemon=https://a.example'])(
    'does not attribute a URL token to a replacement target (%s)',
    async (search) => {
      setupToken(search, '#token=original-secret');
      const mod = await import('./daemon');
      expect(mod.getDaemonToken('https://b.example')).toBeUndefined();
      expect(
        window.sessionStorage.getItem('qwen-daemon-token:https://b.example'),
      ).toBeNull();
      expect(window.location.hash).toBe('#token=original-secret');
      expect(mod.getDaemonToken()).toBe('original-secret');
    },
  );

  // 【補足】リモート daemon のトークンは 'qwen-daemon-token:<origin>' という接続先ごとのキーで保存し、
  // ページ用のキーには書かない。リロード後も同じ接続先ならそこから読み戻せる。
  it('persists and reloads a token under the selected daemon origin', async () => {
    setupToken(
      '?daemon=https%3A%2F%2Fdaemon.example.com%3A4170',
      '#token=remote-secret',
    );
    const first = await import('./daemon');
    expect(first.getDaemonToken()).toBe('remote-secret');
    expect(
      window.sessionStorage.getItem(
        'qwen-daemon-token:https://daemon.example.com:4170',
      ),
    ).toBe('remote-secret');
    expect(window.sessionStorage.getItem('qwen-daemon-token')).toBeNull();

    vi.resetModules();
    setupToken('?daemon=https%3A%2F%2Fdaemon.example.com%3A4170', '');
    const second = await import('./daemon');
    expect(second.getDaemonToken()).toBe('remote-secret');
  });

  // 【補足】persistDaemonToken('') はトークン削除を意味する（daemon がトークン不要と分かったとき等）。
  it('clears a persisted token when the daemon accepts tokenless access', async () => {
    setupToken('?daemon=https%3A%2F%2Fdaemon.example.com', '');
    const mod = await import('./daemon');
    mod.persistDaemonToken('old-secret');
    mod.persistDaemonToken('');
    expect(mod.getDaemonToken()).toBeUndefined();
    expect(
      window.sessionStorage.getItem(
        'qwen-daemon-token:https://daemon.example.com',
      ),
    ).toBeNull();
  });

  it('degrades gracefully when sessionStorage throws', async () => {
    await withSessionStorageThrowing(async () => {
      setupToken('', '#token=frag-secret');
      const mod = await import('./daemon');
      // Same-load behavior is unaffected; only refresh persistence is lost.
      // 同じ読み込み内の動作は影響を受けない。失われるのはリロードをまたいだ保存だけ。
      expect(mod.getDaemonToken()).toBe('frag-secret');
    });
  });

  // An opaque-origin document (file://, srcdoc, about:blank) reports origin
  // 'null', which is not a usable URL base. The token flow runs before the boot
  // fallback panel is removed, so throwing here would leave the shell blank;
  // the pre-persistence behavior is to degrade to the single key.
  // 不透明オリジン（opaque origin）の文書（file://、srcdoc、about:blank）はオリジンとして
  // 'null' を報告し、これは URL の基点として使えない。トークン処理は起動時のフォールバック
  // パネルが取り除かれる前に動くので、ここで例外を投げるとシェルが真っ白なままになる。
  // 保存機能導入前の動作どおり、単一のキーへ縮退させる。
  it('does not throw for an opaque-origin document', async () => {
    Object.defineProperty(window, 'location', {
      value: { href: 'about:srcdoc', search: '', hash: '#token=opaque-secret' },
      writable: true,
      configurable: true,
    });
    const mod = await import('./daemon');
    expect(() => mod.getDaemonToken()).not.toThrow();
    expect(mod.getDaemonToken()).toBe('opaque-secret');
    expect(() => mod.persistDaemonToken('opaque-secret')).not.toThrow();
    expect(() => mod.hasReloadSurvivableDaemonToken()).not.toThrow();
    expect(window.sessionStorage.getItem('qwen-daemon-token')).toBe(
      'opaque-secret',
    );
  });

  // 【補足】hasReloadSurvivableDaemonToken(): 「再読み込みしてもトークンが残るか」を判定する。
  // URL かストレージにあれば true、メモリ上のキャッシュにしか無ければ false。navigateToDaemon が
  // reload してよいかの判断に使う（false なのに reload すると未認証に戻ってしまう）。
  describe('hasReloadSurvivableDaemonToken', () => {
    it('is true when the URL fragment carries a token', async () => {
      setupToken('', '#token=frag-secret');
      const mod = await import('./daemon');
      expect(mod.hasReloadSurvivableDaemonToken()).toBe(true);
    });

    it('is true when the query parameter carries a token', async () => {
      setupToken('?token=query-secret', '');
      const mod = await import('./daemon');
      expect(mod.hasReloadSurvivableDaemonToken()).toBe(true);
    });

    it('is true when a per-tab persisted token exists', async () => {
      window.sessionStorage.setItem('qwen-daemon-token', 'stored-secret');
      setupToken('', '#/chat');
      const mod = await import('./daemon');
      expect(mod.hasReloadSurvivableDaemonToken()).toBe(true);
    });

    it('is false when neither the URL nor storage has a token', async () => {
      setupToken('', '#/chat');
      const mod = await import('./daemon');
      expect(mod.hasReloadSurvivableDaemonToken()).toBe(false);
    });

    it('is false when storage is unavailable and the URL has no token', async () => {
      await withSessionStorageThrowing(async () => {
        setupToken('', '#/chat');
        const mod = await import('./daemon');
        expect(mod.hasReloadSurvivableDaemonToken()).toBe(false);
      });
    });

    it('is false when the in-memory cache holds a token a reload would lose', async () => {
      await withSessionStorageThrowing(async () => {
        setupToken('', '#token=boot-secret');
        const mod = await import('./daemon');
        // Warms the in-memory cache while the persist throws. The predicate
        // must NOT consult getDaemonToken(): after boot it always reports a
        // token, which would fail-open the reload.
        // 保存が例外を投げる状態で、メモリ上のキャッシュを温める。この判定関数は getDaemonToken()
        // を参照してはならない: 起動後は常にトークンありと報告するため、リロードを誤って許可して
        // しまう（fail-open）。
        expect(mod.getDaemonToken()).toBe('boot-secret');
        // Models removeDaemonTokenFromUrl(): the URL no longer carries it.
        // removeDaemonTokenFromUrl() の再現: URL にはもうトークンが無い。
        setupToken('', '#/chat');
        expect(mod.hasReloadSurvivableDaemonToken()).toBe(false);
      });
    });
  });
});

// 【補足】waitForDaemonTokenMessage(timeoutMs): Web Shell がブラウザ拡張の iframe 内で動くとき、
// 親フレーム（拡張）から postMessage で { type: 'qwen-daemon-auth', token } が届くのを待つ。
// 送信元オリジンが chrome-extension:// のときだけ受理し、タイムアウトで undefined を返す。
describe('waitForDaemonTokenMessage', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  // 【補足】window.parent を別オブジェクトにして「iframe の中にいる」状態を作る。
  function mockFramedWindow() {
    Object.defineProperty(window, 'parent', {
      value: {},
      writable: true,
      configurable: true,
    });
  }

  it('accepts a bearer token posted from a browser extension parent', async () => {
    mockFramedWindow();
    const mod = await import('./daemon');
    const token = mod.waitForDaemonTokenMessage(1000);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'qwen-daemon-auth', token: 'posted-secret' },
        origin: 'chrome-extension://abcdefghijklmnop',
        source: window.parent,
      }),
    );
    await expect(token).resolves.toBe('posted-secret');
  });

  // 【補足】一般の Web サイトから送られたトークンを受け取ると、攻撃者の daemon に接続させられる恐れがある。
  it('ignores bearer token messages from non-extension origins', async () => {
    mockFramedWindow();
    const mod = await import('./daemon');
    const token = mod.waitForDaemonTokenMessage(1);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'qwen-daemon-auth', token: 'evil-secret' },
        origin: 'https://evil.example.com',
        source: window.parent,
      }),
    );
    await expect(token).resolves.toBeUndefined();
  });

  // 【補足】拡張が渡すトークンはページ自身の daemon 用なので、リモート daemon 選択中は待たずに undefined。
  it('does not reuse an extension token message for a remote daemon', async () => {
    mockFramedWindow();
    Object.defineProperty(window, 'location', {
      value: {
        href: 'http://localhost:4170/?daemon=https%3A%2F%2Fdaemon.example.com',
        origin: 'http://localhost:4170',
        hostname: 'localhost',
        search: '?daemon=https%3A%2F%2Fdaemon.example.com',
        hash: '',
      },
      writable: true,
      configurable: true,
    });
    const mod = await import('./daemon');
    await expect(mod.waitForDaemonTokenMessage(1000)).resolves.toBeUndefined();
  });
});

// 【補足】removeDaemonTokenFromUrl(): 起動後に URL からトークンを取り除き（history.replaceState）、
// ブラウザ履歴・ブックマーク・画面共有などからの漏えいを防ぐ。
describe('removeDaemonTokenFromUrl', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function setupHref(href: string) {
    const replaceState = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { href },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, 'history', {
      value: { replaceState },
      writable: true,
      configurable: true,
    });
    return replaceState;
  }

  it('strips the token from the fragment', async () => {
    const replaceState = setupHref('http://localhost:4170/#token=secret');
    const mod = await import('./daemon');
    mod.removeDaemonTokenFromUrl();
    expect(replaceState).toHaveBeenCalledTimes(1);
    const next = new URL(String(replaceState.mock.calls[0][2]));
    expect(next.hash).toBe('');
    expect(next.href).not.toContain('token=secret');
  });

  it('strips the token from the query', async () => {
    const replaceState = setupHref('http://localhost:4170/?token=secret');
    const mod = await import('./daemon');
    mod.removeDaemonTokenFromUrl();
    const next = new URL(String(replaceState.mock.calls[0][2]));
    expect(next.searchParams.has('token')).toBe(false);
  });

  it('preserves non-token fragment params', async () => {
    const replaceState = setupHref(
      'http://localhost:4170/#token=secret&session=abc',
    );
    const mod = await import('./daemon');
    mod.removeDaemonTokenFromUrl();
    const next = new URL(String(replaceState.mock.calls[0][2]));
    expect(next.hash).toBe('#session=abc');
    expect(next.hash).not.toContain('token');
  });

  it('is a no-op when no token is present', async () => {
    const replaceState = setupHref('http://localhost:4170/#session=abc');
    const mod = await import('./daemon');
    mod.removeDaemonTokenFromUrl();
    expect(replaceState).not.toHaveBeenCalled();
  });

  // 【補足】開発ビルド（import.meta.env.DEV）でも除去を省略しないことを確認。vi.stubEnv で環境変数を差し替える。
  it('still scrubs the token in a dev build', async () => {
    vi.stubEnv('DEV', true);
    const replaceState = setupHref('http://localhost:4170/?token=secret');
    const mod = await import('./daemon');
    mod.removeDaemonTokenFromUrl();
    const next = new URL(String(replaceState.mock.calls[0][2]));
    expect(next.searchParams.has('token')).toBe(false);
  });
});

// 【補足】ストレージの全操作が例外を投げても、メモリ上には保持して同じページ内では使えることを確認。
describe('persistDaemonToken', () => {
  it('keeps the token in memory when session storage throws', async () => {
    vi.resetModules();
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('storage blocked');
      },
      setItem: () => {
        throw new Error('storage blocked');
      },
      removeItem: () => {
        throw new Error('storage blocked');
      },
    });
    const mod = await import('./daemon');
    mod.persistDaemonToken('mem-only');
    expect(mod.getDaemonToken()).toBe('mem-only');
  });
});

// 【補足】fan-out: 1 ページから複数 daemon に同時接続するため、URL に ?fanout=<オリジン> を
// 繰り返し付ける。CSP の接続許可先もこの一覧から作られる【推測】ため、検証済みオリジンだけを残す。
describe('fanout origins (#13727)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function importAt(pageUrl: string) {
    const url = new URL(pageUrl);
    Object.defineProperty(window, 'location', {
      value: {
        origin: url.origin,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        href: url.href,
        search: url.search,
      },
      writable: true,
      configurable: true,
    });
    return import('./daemon');
  }

  // 【補足】重複を除き、ページ自身のオリジンと file: など不正なものを捨てることを確認。
  it('parses repeated validated origins, dedupes, and drops the page origin', async () => {
    const mod = await importAt(
      'http://localhost:5173/?fanout=https%3A%2F%2Fa.example' +
        '&fanout=http%3A%2F%2F10.0.0.2%3A4170' +
        '&fanout=https%3A%2F%2Fa.example' +
        '&fanout=http%3A%2F%2Flocalhost%3A5173' +
        '&fanout=file%3A%2F%2F%2Ftmp',
    );
    expect(mod.getFanoutOrigins()).toEqual([
      'https://a.example',
      'http://10.0.0.2:4170',
    ]);
  });

  it('returns empty when no fanout params are present', async () => {
    const mod = await importAt('http://localhost:5173/');
    expect(mod.getFanoutOrigins()).toEqual([]);
  });

  // 【補足】fanout パラメーターだけを書き換え、daemon/workspace/token など他のパラメーターは残す。
  // ページ遷移を伴わない replaceState で行う。
  it('syncFanoutParams rewrites only the fanout set via replaceState', async () => {
    const mod = await importAt(
      'http://localhost:5173/?daemon=https%3A%2F%2Ffocus.example' +
        '&workspace=ws-1&fanout=https%3A%2F%2Fstale.example&token=sekret',
    );
    const spy = vi
      .spyOn(window.history, 'replaceState')
      .mockImplementation(() => {});
    mod.syncFanoutParams([
      'https://a.example',
      'http://10.0.0.2:4170',
      // The page origin never needs a param — CSP 'self' covers it.
      // ページのオリジンにパラメーターは不要 — CSP の 'self' がカバーしている。
      'http://localhost:5173',
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
    const next = new URL(spy.mock.calls[0][2] as string);
    expect(next.searchParams.get('daemon')).toBe('https://focus.example');
    expect(next.searchParams.get('workspace')).toBe('ws-1');
    expect(next.searchParams.get('token')).toBe('sekret');
    expect(next.searchParams.getAll('fanout')).toEqual([
      'https://a.example',
      'http://10.0.0.2:4170',
    ]);
    spy.mockRestore();
  });

  // 【補足】既に一致していれば replaceState を呼ばない（無駄な履歴操作や再描画を避ける）。
  it('syncFanoutParams no-ops when the set is already in sync', async () => {
    const mod = await importAt(
      'http://localhost:5173/?fanout=https%3A%2F%2Fa.example',
    );
    const spy = vi
      .spyOn(window.history, 'replaceState')
      .mockImplementation(() => {});
    mod.syncFanoutParams(['https://a.example', 'http://localhost:5173']);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
