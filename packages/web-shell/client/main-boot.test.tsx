// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スタンドアロン版 Web Shell のエントリーポイント main.tsx の起動処理（main()）のテスト。
// main() は import されると即座に実行され、次の順で起動する:
// 1. Managed アプリ（<meta name="qwen-managed-app">）なら URL の daemon / fanout 上書きクエリを削除
// 2. URL のトークン（認証用）をアドレスバーから除去（不正な daemon 指定時は fragment の token だけ残す）
// 3. 非対応ブラウザ属性があれば、ネイティブ HTML の更新メッセージを残して終了
// 4. ペアリングコード（#pairing=...、QR コード由来の一回限りの招待）を交換し、なければ保存済みトークン、
//    さらに無ければ postMessage でトークンが届くのを待つ
// 5. index.html の起動失敗パネル（data-boot-fallback）を消して #root に React を描画
// ここでは react-dom/client の default export（main.tsx が使う ReactDOM.createRoot）だけをモックし、
// 描画された要素（StrictMode > StandaloneAuth）を testState に記録して中身を検査する。
import type { ReactNode } from 'react';
import { act } from 'react';
// The module mock below overrides only the default export, so this named
// import is the real createRoot — used to mount the boot gate for real.
// 下のモジュールモックは default export だけを上書きするので、この名前付き import は本物の createRoot。
// 起動ゲート（StandaloneAuth）を実際にマウントするのに使う。
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';

// React に「act() を使うテスト環境」だと知らせ、act 関連の警告を抑える。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// モックとテスト本体で共有する状態。
// 【補足】vi.hoisted() は vi.mock() より先（ファイル先頭へ巻き上げ＝hoist）に評価されるため、
// モックのファクトリー内からも参照できる。通常の const だと vi.mock の実行時点ではまだ初期化されていない。
// - containers / rendered: createRoot に渡されたコンテナと、render された要素の記録
// - resolveToken: postMessage のトークン待ちを手動で解決する関数
// - removeToken: URL からトークンを除去する関数のモック
// - storedToken: 保存済みトークン（getDaemonToken の戻り値）
const testState = vi.hoisted(() => ({
  containers: [] as Array<Element | null>,
  rendered: [] as Array<ReactNode>,
  resolveToken: undefined as ((token: string) => void) | undefined,
  removeToken: vi.fn(),
  storedToken: null as string | null,
}));

// main.tsx は `import ReactDOM from 'react-dom/client'` の default を使うので、そこだけ記録用の偽物に差し替える。
vi.mock('react-dom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-dom/client')>()),
  default: {
    createRoot: (container: Element | null) => {
      testState.containers.push(container);
      return {
        render: vi.fn((element: ReactNode) => {
          testState.rendered.push(element);
        }),
      };
    },
  },
}));
// アプリ本体の重いコンポーネント群は何も描画しないモックにする（このテストは起動処理だけが対象）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonWorkspaceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./components/WorkspaceSessionProvider', () => ({
  WorkspaceSessionProvider: () => null,
}));
vi.mock('./ManagedAgentWebShell', () => ({
  ManagedAgentWebShell: () => null,
}));
// daemon 接続設定（config/daemon.ts）のモック。接続先は常に同一オリジン扱い。
vi.mock('./config/daemon', () => ({
  getDaemonBaseUrl: () => '',
  getAllowedDaemonOrigin: (value: string) => value,
  confirmDaemonTarget: vi.fn(),
  isKnownDaemonTarget: () => false,
  isDaemonMixedContent: () => false,
  // No token in the URL, so boot blocks on the postMessage handshake — the
  // window in which the watchdog's grace period can expire.
  // URL にトークンが無いので、起動は postMessage のハンドシェイク待ちでブロックする。
  // これは、ウォッチドッグ（起動監視）の猶予時間が切れうる時間帯を再現するため。
  getDaemonToken: () => testState.storedToken,
  navigateToDaemon: vi.fn(),
  persistDaemonToken: vi.fn(),
  removeDaemonTokenFromUrl: testState.removeToken,
  waitForDaemonTokenMessage: () =>
    new Promise<string>((resolve) => {
      testState.resolveToken = resolve;
    }),
}));

describe('web shell boot', () => {
  // 各テストの前に記録をリセットし、vi.resetModules() で main.tsx を毎回新しく読み込めるようにする
  // （main() はモジュール読み込み時に 1 回だけ走るため）。
  beforeEach(() => {
    testState.containers = [];
    testState.rendered = [];
    testState.resolveToken = undefined;
    testState.removeToken.mockClear();
    testState.storedToken = null;
    vi.resetModules();
  });

  // 各テスト後に DOM・属性・meta・URL・グローバルのスタブを元に戻す。
  afterEach(() => {
    document.body.innerHTML = '';
    document.documentElement.removeAttribute(
      'data-web-shell-unsupported-browser',
    );
    document.querySelector('meta[name="qwen-managed-app"]')?.remove();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  // 非対応ブラウザでは React をマウントせず、トークン待ちもせず、ネイティブ HTML の更新案内を残すこと。
  // URL からのトークン除去だけは先に行う（removeToken が 1 回呼ばれる）。
  it('keeps the native HTML update message on unsupported browsers', async () => {
    document.documentElement.setAttribute(
      'data-web-shell-unsupported-browser',
      'Update required',
    );
    document.body.innerHTML =
      '<div id="root"><div data-boot-fallback>Update required</div></div>';
    await import('./main');
    expect(testState.containers).toHaveLength(0);
    expect(testState.resolveToken).toBeUndefined();
    expect(testState.removeToken).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-boot-fallback]')?.textContent).toBe(
      'Update required',
    );
  });

  // daemon 指定が不正な場合は、サーバーに送られるクエリの token は消し、fragment（# 以降。サーバーへ送られない）の
  // token だけを復旧用に残すこと。通常のトークン除去や postMessage 待ちは行わない。
  it('keeps only the fragment token when the daemon target is invalid', async () => {
    window.history.replaceState(
      null,
      '',
      '/?daemon=invalid&token=query-token#token=fragment-token',
    );
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));
    expect(new URL(window.location.href).searchParams.has('token')).toBe(false);
    expect(window.location.hash).toBe('#token=fragment-token');
    expect(testState.removeToken).not.toHaveBeenCalled();
    expect(testState.resolveToken).toBeUndefined();
  });

  // daemon 指定が不正なときは、ペアリングコードを交換（fetch）しないこと。
  it('never exchanges a pairing code for an invalid daemon target', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    window.history.replaceState(null, '', '/?daemon=invalid#pairing=one-time');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));
    // The single-use invitation is scrubbed locally but must not be POSTed to
    // the page's own origin: booting with an invalid ?daemon= burns nothing.
    // 一回限りの招待コードは手元で URL から消すが、ページ自身のオリジンへ POST してはならない:
    // 不正な ?daemon= で起動しても、何も消費しない。
    expect(window.location.hash).toBe('');
    expect(fetch).not.toHaveBeenCalled();
  });

  // Managed アプリでは、接続先をページのオリジンに固定し、daemon / fanout の上書きクエリを URL から削除すること
  // （攻撃者の指定した接続先へトークンを送らないため）。さらに描画ツリーが
  // StrictMode > StandaloneAuth（ゲート）> ManagedStandaloneApp > StandaloneApp と組み立てられ、
  // トークンと provider が正しく受け渡されることを、render props（children 関数）を手動で呼んで確認する。
  it('fixes Managed boot to the page origin and removes daemon and fanout overrides', async () => {
    const marker = document.createElement('meta');
    marker.name = 'qwen-managed-app';
    marker.content = 'true';
    document.head.appendChild(marker);
    window.history.replaceState(
      null,
      '',
      '/?daemon=https://attacker.example&fanout=https://other.example#token=browser-token',
    );
    testState.storedToken = 'browser-token';
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));
    const url = new URL(window.location.href);
    expect(url.searchParams.has('daemon')).toBe(false);
    expect(url.searchParams.has('fanout')).toBe(false);
    const strictMode = testState.rendered[0] as React.ReactElement<{
      children: React.ReactElement<{
        baseUrl: string;
        invalidTarget: boolean;
        children: (token: string) => React.ReactElement;
      }>;
    }>;
    const gate = strictMode.props.children;
    expect(gate.props.baseUrl).toBe(window.location.origin);
    expect(gate.props.invalidTarget).toBe(false);
    const managedBoot = gate.props.children(
      'browser-token',
    ) as React.ReactElement<{
      daemonToken: string;
      children: (provider: ManagedAgentProvider) => React.ReactElement<{
        daemonToken: string;
        managedAgentProvider: ManagedAgentProvider;
      }>;
    }>;
    expect(managedBoot.type).toBe(
      (await import('./ManagedStandaloneApp')).ManagedStandaloneApp,
    );
    expect(managedBoot.props.daemonToken).toBe('browser-token');
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local:installation-1',
    });
    const shell = managedBoot.props.children(provider);
    expect(shell.type).toBe((await import('./main')).StandaloneApp);
    expect(shell.props.daemonToken).toBe('browser-token');
    expect(shell.props.managedAgentProvider).toBe(provider);
  });

  // ペアリングコードの交換が失敗（401）しても、このタブが既に持つ保存済みトークンで接続を試みること。
  it('connects with the stored token when the pairing exchange fails', async () => {
    const fetch = vi.fn().mockResolvedValue({
      status: 401,
      ok: false,
      headers: new Headers(),
      json: async () => ({ error: 'expired' }),
    });
    vi.stubGlobal('fetch', fetch);
    testState.storedToken = 'still-valid-device-credential';
    window.history.replaceState(null, '', '/#pairing=expired-code');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));

    // Mount the gate main() produced and let its probe effect run: a failed
    // exchange must fall back to the credential this tab already holds.
    // main() が作ったゲートを実際にマウントし、その疎通確認（probe）の副作用を走らせる:
    // 交換が失敗したら、このタブが既に持つ認証情報にフォールバックしなければならない。
    const gate = document.createElement('div');
    document.body.appendChild(gate);
    await act(async () => {
      createRoot(gate).render(testState.rendered[0]);
    });

    const exchange = fetch.mock.calls.filter(([url]) =>
      String(url).endsWith('/web-shell/pairing/exchange'),
    );
    expect(exchange).toHaveLength(1);
    // StrictMode mounts the gate's effect twice; every probe must carry the
    // stored credential, and pre-fix there is no probe at all.
    // StrictMode はゲートの副作用を 2 回マウントする。すべての probe が保存済みの認証情報を持っていなければならない。
    // 修正前は probe 自体がまったく行われなかった。
    const probes = fetch.mock.calls.filter(([url]) =>
      String(url).endsWith('/capabilities'),
    );
    expect(probes.length).toBeGreaterThan(0);
    for (const [, init] of probes) {
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer still-valid-device-credential',
      );
    }
  });

  // 保存済みトークンも拒否された場合は、「再スキャン」（QR コードの読み直し）による復旧案内を表示すること。
  it('offers the rescan recovery when the stored credential is also rejected', async () => {
    const fetch = vi.fn().mockResolvedValue({
      status: 401,
      ok: false,
      headers: new Headers(),
      json: async () => ({ error: 'expired' }),
    });
    vi.stubGlobal('fetch', fetch);
    // Session storage outlives a daemon restart: this tab still holds a
    // device credential the (restarted) daemon no longer recognizes.
    // セッションストレージは daemon の再起動後も残る: このタブは、（再起動した）daemon がもう認識しない
    // デバイス認証情報を持ち続けている。
    testState.storedToken = 'stale-device-credential';
    window.history.replaceState(null, '', '/#pairing=expired-code');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));

    const gate = document.createElement('div');
    document.body.appendChild(gate);
    await act(async () => {
      createRoot(gate).render(testState.rendered[0]);
    });

    // The stored credential is still probed…
    // 保存済みの認証情報は引き続き probe される…
    const probes = fetch.mock.calls.filter(([url]) =>
      String(url).endsWith('/capabilities'),
    );
    expect(probes.length).toBeGreaterThan(0);
    for (const [, init] of probes) {
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer stale-device-credential',
      );
    }
    // …but its rejection must surface the rescan recovery, not the
    // terminal-token copy a phone user cannot act on.
    // …が、その拒否時には「再スキャン」による復旧を表示しなければならない。
    // スマートフォンのユーザーには対処できない、ターミナル向けトークンの文言を出してはならない。
    expect(gate.textContent).toContain('Pairing failed or the QR code expired');
    expect(gate.textContent).not.toContain('Invalid or expired token');
  });

  // 起動がウォッチドッグの猶予時間を過ぎてから完了した場合でも、表示済みの「読み込み失敗」パネルを消してから描画すること。
  // 【補足】it の第 3 引数 15_000 はこのテストのタイムアウト（ミリ秒）。数値の _ は桁区切り。
  it('clears the boot fallback when the app mounts after the grace period', async () => {
    document.body.innerHTML =
      '<div id="root"><div data-boot-fallback>failed to load</div></div>';
    const root = document.getElementById('root') as HTMLElement;

    await import('./main');
    // The watchdog gave up while the handshake was outstanding; the panel is
    // on screen when the token finally arrives.
    // ハンドシェイクが終わらないうちにウォッチドッグが諦めたので、トークンがようやく届いた時点で失敗パネルが画面にある。
    expect(root.querySelector('[data-boot-fallback]')).not.toBeNull();

    testState.resolveToken?.('token');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));

    // React appends, so a surviving panel would sit above the recovered app.
    // React はコンテナに追記するので、パネルが残っていると復旧したアプリの上に重なってしまう。
    expect(testState.containers[0]).toBe(root);
    expect(root.querySelector('[data-boot-fallback]')).toBeNull();
  }, 15_000);

  // 通常起動では、トークン到着後に #root へマウントすること。
  it('mounts into #root on a normal boot', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const root = document.getElementById('root') as HTMLElement;

    await import('./main');
    testState.resolveToken?.('token');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));

    expect(testState.containers[0]).toBe(root);
  });
});
