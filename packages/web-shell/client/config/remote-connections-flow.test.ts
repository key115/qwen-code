// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ./remote-connections.ts の「リモート接続を追加する」画面遷移フローを
// 検証する。流れは次のとおり:
// 1. startRemoteConnectionAdd(): 戻り先 URL を sessionStorage（'qwen-remote-connection-return'）に
//    保存し、navigateToDaemon() で追加したい daemon へ移動して疎通確認させる
// 2. 移動先 URL に ?addRemoteConnection=verify が付き、確認が終わると completeRemoteConnectionAdd()
//    が接続一覧に登録して、元の画面へ ?settings=Connections 付きで戻る
// 3. キャンセル時は leaveRemoteConnectionAdd() で登録せずに戻る
// 実際の画面遷移はできないので、./daemon をモックし、window.location を差し替えて assign() の
// 呼び出し先 URL を検証する。

// 【補足】vi.hoisted() で作ったモック関数は、巻き上げられる vi.mock() のファクトリ内から参照できる。
// （通常の const だと vi.mock 実行時点ではまだ初期化されておらずエラーになる）
const navigateToDaemon = vi.hoisted(() => vi.fn());
const confirmDaemonTarget = vi.hoisted(() => vi.fn());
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

vi.mock('./daemon', () => ({
  confirmDaemonTarget,
  getAllowedDaemonOrigin,
  getDaemonBaseUrl: () => '',
  navigateToDaemon,
  persistDaemonToken,
}));

// 【補足】モック定義後に動的 import（トップレベル await）でテスト対象を読み込む。
// こうすることで、モック済みの ./daemon を確実に使った状態でモジュールが評価される。
const {
  clearInitialConnectionsSettingsCategory,
  completeRemoteConnectionAdd,
  forgetRemoteConnection,
  getInitialConnectionsSettingsCategory,
  isRemoteConnectionAddActive,
  leaveRemoteConnectionAdd,
  readRemoteConnections,
  rememberRemoteConnection,
  startRemoteConnectionAdd,
} = await import('./remote-connections');

const originalLocation = window.location;
const testOrigin = originalLocation.origin;
const assign = vi.fn();

// 【補足】jsdom の window.location は直接書き換えるとページ遷移扱いになり失敗するため、
// Object.defineProperty で必要なプロパティと assign モックを持つ偽オブジェクトに差し替える。
// afterEach で元の location に戻している。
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
  navigateToDaemon.mockReturnValue(true);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: originalLocation,
  });
  window.history.replaceState(null, '', '/');
  vi.clearAllMocks();
});

describe('remote connection add navigation', () => {
  // 【補足】開始時: 追加先 daemon へトークン付きで移動し（continueFlow: 'connection' で
  // 確認フローであることを伝える）、戻り先にはフラグメント（#token=x）を除いた URL を保存すること。
  // フラグメントを除くのはトークンを sessionStorage に残さないため【推測】。
  it('verifies a new connection through the selected daemon', () => {
    expect(startRemoteConnectionAdd('https://remote.example', 'secret')).toBe(
      true,
    );

    expect(navigateToDaemon).toHaveBeenCalledWith(
      'https://remote.example',
      'secret',
      { continueFlow: 'connection' },
    );
    expect(window.sessionStorage.getItem('qwen-remote-connection-return')).toBe(
      `${testOrigin}/session/original?workspace=local`,
    );
  });

  // 【補足】確認完了時: 接続一覧に登録し、保存してあった戻り先へ settings=Connections を付けて戻る。
  // さらに confirmDaemonTarget(testOrigin) で接続先を元の（このコンピューターの）daemon に戻す。
  it('remembers a verified connection and returns to Connections settings', () => {
    window.sessionStorage.setItem(
      'qwen-remote-connection-return',
      `${testOrigin}/session/original?workspace=local`,
    );
    setLocation(
      `${testOrigin}/?daemon=https%3A%2F%2Fremote.example&addRemoteConnection=verify`,
    );

    expect(isRemoteConnectionAddActive()).toBe(true);
    expect(completeRemoteConnectionAdd('https://remote.example')).toBe(true);
    expect(readRemoteConnections()).toEqual(['https://remote.example']);
    expect(assign).toHaveBeenCalledWith(
      `${testOrigin}/session/original?workspace=local&settings=Connections`,
    );
    expect(confirmDaemonTarget).toHaveBeenCalledWith(testOrigin);
  });

  // 【補足】キャンセル時: 接続は登録せず、設定画面の Connections タブに戻ることを確認。
  it('cancels back to Connections without remembering the target', () => {
    window.sessionStorage.setItem(
      'qwen-remote-connection-return',
      `${testOrigin}/session/original`,
    );
    setLocation(`${testOrigin}/?addRemoteConnection=verify`);

    expect(leaveRemoteConnectionAdd()).toBe(true);
    expect(readRemoteConnections()).toEqual([]);
    expect(assign).toHaveBeenCalledWith(
      `${testOrigin}/session/original?settings=Connections`,
    );
  });

  // 【補足】戻り先が保存されていない（孤立した）verify マーカーの場合: 接続は登録するが遷移はせず
  // false を返し、URL からマーカーだけを replaceState で取り除く（リロードで再実行されないように）。
  it('clears an orphaned verification marker and keeps the verified origin', () => {
    setLocation(`${testOrigin}/?addRemoteConnection=verify`);
    const replaceState = vi.spyOn(window.history, 'replaceState');

    expect(completeRemoteConnectionAdd('https://remote.example')).toBe(false);
    expect(readRemoteConnections()).toEqual(['https://remote.example']);
    expect(replaceState.mock.calls[0]?.[2]?.toString()).toBe(`${testOrigin}/`);
  });

  // 【補足】settings=Connections マーカーは初回表示で一度だけ使い、その後 URL から消す。
  // 残っているとリロードのたびに設定画面が開いてしまう。
  it('opens Connections once and removes its URL marker', () => {
    setLocation(`${testOrigin}/?workspace=local&settings=Connections`);

    expect(getInitialConnectionsSettingsCategory()).toBe('Connections');
    const replaceState = vi.spyOn(window.history, 'replaceState');
    clearInitialConnectionsSettingsCategory();

    expect(replaceState.mock.calls[0]?.[2]?.toString()).toBe(
      `${testOrigin}/?workspace=local`,
    );
  });

  // 【補足】接続を忘れるとき、そのオリジン用のタブ単位トークンも空文字で上書き（＝削除）すること。
  it('forgets the origin and its tab-scoped token together', () => {
    rememberRemoteConnection('https://remote.example');

    expect(forgetRemoteConnection('https://remote.example')).toEqual([]);
    expect(persistDaemonToken).toHaveBeenCalledWith(
      '',
      'https://remote.example',
    );
  });
});
