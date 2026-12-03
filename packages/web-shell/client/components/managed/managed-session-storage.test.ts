// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  getManagedClientId,
  hasManagedLocalTarget,
  managedSelectionFromRoute,
  managedSelectionFromUrl,
  saveManagedSelection,
} from './managed-session-storage';

// 【補足】このファイルの役割: managed-session-storage.ts の単体テスト。
// - getManagedClientId: daemon（接続先 baseUrl）ごとのクライアント ID が localStorage に永続化されること
// - managedSelectionFromUrl / saveManagedSelection: URL クエリ（`managed`, `managedSession`）への
//   読み書きが Managed 関連のパラメーターだけを変更し、他のクエリ・パス・history.state を壊さないこと
// - managedSelectionFromRoute / hasManagedLocalTarget: App.tsx・WorkspaceSessionProvider.tsx が使う
//   「Managed ビューとデーモン（ローカル）ビューのどちらを表示するか」の判定ルール
// 先頭の `@vitest-environment jsdom` 指定により、window・localStorage・history が使える
// ブラウザ風の環境（jsdom）で実行される。

describe('Managed session browser identity', () => {
  // 【補足】同じ daemon なら末尾スラッシュの有無に関係なく同じ ID、別の daemon なら別の ID になり、
  // `qwen-managed-client:<baseUrl>` キーで localStorage に保存されることを検証する。
  // これが崩れるとリロードのたびにサーバー側でブラウザの関連付け（correlation）が切れてしまう。
  it('persists stable correlation per daemon and normalizes trailing slashes', () => {
    const id = getManagedClientId('http://one');
    expect(getManagedClientId('http://one/')).toBe(id);
    expect(getManagedClientId('http://two')).not.toBe(id);
    expect(localStorage.getItem('qwen-managed-client:http://one')).toBe(id);
  });

  // 【補足】saveManagedSelection が URL の `managed`/`managedSession` だけを書き換え、
  // パス・無関係なクエリ（host, workspace）・history.state（ホストアプリが持つ状態）を保持することを検証する。
  // Web Shell は他のアプリに埋め込まれるため、ホスト側の URL 情報を壊さないことが重要。
  it('restores only the Managed selection and preserves unrelated URL fields', () => {
    window.history.replaceState(
      { host: true },
      '',
      '/session/runtime?workspace=w&host=x',
    );
    saveManagedSelection(true, 'gateway-id');
    expect(managedSelectionFromUrl()).toEqual({
      open: true,
      sessionId: 'gateway-id',
    });
    expect(window.location.pathname).toBe('/session/runtime');
    expect(new URLSearchParams(window.location.search).get('host')).toBe('x');
    expect(window.history.state).toEqual({ host: true });
    saveManagedSelection(false);
    expect(managedSelectionFromUrl()).toEqual({
      open: false,
      sessionId: undefined,
    });
    expect(new URLSearchParams(window.location.search).get('workspace')).toBe(
      'w',
    );
  });

  // 【補足】defaultOpen=true（Managed ホームが既定のページ）でも、`managed=0` が明示されていれば
  // ローカル表示を尊重し、かつ managedSession（履歴の対象セッション）は保持されることを検証する。
  it('defaults a configured home to Managed but preserves an explicit Local selection and its history target', () => {
    window.history.replaceState(null, '', '/?managedProvider=java&tenant=a');
    expect(managedSelectionFromUrl(true).open).toBe(true);
    expect(managedSelectionFromUrl().open).toBe(false);
    saveManagedSelection(false, 'managed-history');
    expect(managedSelectionFromUrl(true)).toEqual({
      open: false,
      sessionId: 'managed-history',
    });
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '0',
    );
    expect(new URLSearchParams(window.location.search).get('tenant')).toBe('a');
    saveManagedSelection(true, 'managed-history');
    expect(managedSelectionFromUrl()).toEqual({
      open: true,
      sessionId: 'managed-history',
    });
  });
});

// 【補足】ルート情報（page と sessionId）から Managed ビューを既定で開くかどうかを決めるロジックのテスト。
describe('managedSelectionFromRoute', () => {
  // 【補足】セッション指定の無いチャットページや設定ページでは Managed ビューが既定で開くこと。
  it('opens the managed view for a chat route without a session target', () => {
    window.history.replaceState(null, '', '/');
    expect(managedSelectionFromRoute({ page: 'chat' })).toEqual({
      open: true,
      sessionId: undefined,
    });
    expect(managedSelectionFromRoute({ page: 'settings' })).toEqual({
      open: true,
      sessionId: undefined,
    });
  });

  // 【補足】セッション ID が明示されたチャットルートではデーモン（ローカル）ビューのままになること。
  it('keeps the daemon view for a chat route with an explicit session', () => {
    window.history.replaceState(null, '', '/session/s1');
    expect(
      managedSelectionFromRoute({ page: 'chat', sessionId: 's1' }),
    ).toEqual({ open: false, sessionId: undefined });
  });

  // 【補足】ルートを持たないホスト（urlNavigation 省略）では、第 2 引数 hasLocalTarget で判定が決まること。
  it('classifies a route-less host by its own local target', () => {
    window.history.replaceState(null, '', '/');
    // No route and no local target: the host defaults to the managed home.
    // ルートもローカル対象も無い: ホストは既定で Managed ホームを表示する。
    expect(managedSelectionFromRoute(undefined, false)).toEqual({
      open: true,
      sessionId: undefined,
    });
    // An explicit local target keeps the daemon view even without a route.
    // ルートが無くても、ローカル対象が明示されていればデーモンビューのままにする。
    expect(managedSelectionFromRoute(undefined, true)).toEqual({
      open: false,
      sessionId: undefined,
    });
  });
});

describe('hasManagedLocalTarget', () => {
  // 【補足】sessionId / workspaceId / workspaceCwd / sessionContext のどれか 1 つでもあれば
  // 「ローカル対象あり」と判定され、何も無い場合だけ false になることを検証する。
  it('treats any explicit session, workspace, or context as a local target', () => {
    expect(hasManagedLocalTarget({})).toBe(false);
    expect(hasManagedLocalTarget({ sessionId: 's1' })).toBe(true);
    expect(hasManagedLocalTarget({ workspaceId: 'ws-a' })).toBe(true);
    expect(hasManagedLocalTarget({ workspaceCwd: '/work/a' })).toBe(true);
    expect(
      hasManagedLocalTarget({ sessionContext: { kind: 'standalone' } }),
    ).toBe(true);
  });
});
