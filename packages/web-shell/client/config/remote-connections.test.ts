// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  forgetRemoteConnection,
  formatOriginHost,
  isRemoteConnectionKnown,
  readRemoteConnections,
  rememberRemoteConnection,
} from './remote-connections';
import { readWorkspaceHosts, rememberWorkspaceHost } from './workspace-hosts';

// 【補足】このファイルの役割: ./remote-connections.ts のリモート接続一覧（他コンピューター上の
// daemon オリジンのリスト、localStorage キー 'qwen-remote-connections'）を検証する。
// 観点: 正規化と重複排除、自分自身（現在のオリジン）や不正値は登録しない、壊れた保存値の除外、
// 表示用ホスト名整形の頑健性、接続を忘れる（forget）ときの関連データ一括削除。
// 関連: ./workspace-hosts.ts（ワークスペースカタログ）、daemon トークンは sessionStorage の
// 'qwen-daemon-token:<origin>' に保存されている。

describe('remote connections', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('remembers normalized remote origins without duplicates', () => {
    rememberRemoteConnection('https://remote.example');
    rememberRemoteConnection('https://remote.example');

    expect(readRemoteConnections()).toEqual(['https://remote.example']);
    expect(isRemoteConnectionKnown('https://remote.example')).toBe(true);
  });

  it('does not catalog this computer or invalid addresses', () => {
    rememberRemoteConnection(window.location.origin);
    rememberRemoteConnection('not a daemon');

    expect(readRemoteConnections()).toEqual([]);
  });

  // 【補足】パス付き URL（オリジンではない）や数値などは読み込み時に除外される。
  it('filters malformed stored values', () => {
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify([
        'https://remote.example',
        'https://remote.example/path',
        42,
      ]),
    );

    expect(readRemoteConnections()).toEqual(['https://remote.example']);
  });

  // 【補足】URL として解釈できない値でも例外を投げず元の文字列を返す。描画中に例外が出ると
  // React コンポーネントツリー全体が壊れるため。
  it('keeps an invalid display origin from breaking render paths', () => {
    expect(formatOriginHost('//remote.example')).toBe('//remote.example');
  });

  it('forgets a connection', () => {
    rememberRemoteConnection('https://one.example');
    rememberRemoteConnection('https://two.example');

    expect(forgetRemoteConnection('https://one.example')).toEqual([
      'https://two.example',
    ]);
    expect(isRemoteConnectionKnown('https://one.example')).toBe(false);
  });

  it('forgetting a connection also clears its workspace catalog, token, and notifies listeners', () => {
    rememberRemoteConnection('https://one.example');
    rememberWorkspaceHost('https://one.example', [
      { id: 'ws-1', cwd: '/repo/one' },
    ]);
    rememberWorkspaceHost('https://two.example', [
      { id: 'ws-2', cwd: '/repo/two' },
    ]);
    window.sessionStorage.setItem(
      'qwen-daemon-token:https://one.example',
      'tok-one',
    );
    const events: string[] = [];
    window.addEventListener('qwen-remote-connections', () =>
      events.push('connections'),
    );
    window.addEventListener('qwen-workspace-hosts', () =>
      events.push('workspace-hosts'),
    );

    forgetRemoteConnection('https://one.example');

    // The fan-out group unions both catalogs, so a removal must clear both —
    // otherwise the host would stay listed in the same tab.
    // ファンアウト（fan-out）グループは両方のカタログの和集合を使うので、削除時は両方を
    // 消さなければならない — さもないと同じタブ内でそのホストが一覧に残り続けてしまう。
    // 【補足】加えて、そのホスト用トークンの削除、両方の変更イベントの通知、他ホスト（two.example）の
    // カタログが残っていることも確認している。
    expect(readRemoteConnections()).toEqual([]);
    expect(
      readWorkspaceHosts().find(
        (host) => host.origin === 'https://one.example',
      ),
    ).toBeUndefined();
    expect(
      readWorkspaceHosts().find((host) => host.origin === 'https://two.example')
        ?.workspaces[0]?.cwd,
    ).toBe('/repo/two');
    expect(
      window.sessionStorage.getItem('qwen-daemon-token:https://one.example'),
    ).toBeNull();
    expect(events).toContain('connections');
    expect(events).toContain('workspace-hosts');
  });
});
