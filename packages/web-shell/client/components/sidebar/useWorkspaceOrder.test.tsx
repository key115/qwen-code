// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { flushReact } from '../../test/reactHarness';
import { useWorkspaceOrder } from './useWorkspaceOrder';
import { readWorkspaceOrder, writeWorkspaceOrder } from './workspaceOrder';

// 【補足】このファイルの役割: useWorkspaceOrder.ts（サイドバーのワークスペース表示順を読み込み・保存する
// React フック）のテスト。主な観点:
// 1. デーモンが順序保存に対応（serverEnabled=true）ならサーバーを正とし、localStorage には書かない
// 2. 保存は楽観的更新（optimistic update）で即反映し、失敗したら元の順序へ戻す。保存中の二重保存は防ぐ
// 3. 接続先デーモンやプライマリワークスペースが切り替わった後に遅れて届いた読み込み/保存結果は捨てる
// 4. 古いデーモン（serverEnabled=false）では従来どおり localStorage に保存する
// client（DaemonClient の getWorkspaceOrder / setWorkspaceOrder）は vi.fn() のモックで、
// 戻り値の Promise を deferred() で外から解決/失敗させてタイミングを制御している。
//
// 【補足】フックに渡すオプションの型と、テスト間で共有する可変状態。
// current には直近の描画でフックが返した値が入り、テストはそれを読んで検証する。
type Options = Parameters<typeof useWorkspaceOrder>[0];
let options: Options;
let current: ReturnType<typeof useWorkspaceOrder>;
let root: Root;
let container: HTMLDivElement;
// 【補足】フックを呼ぶだけで何も描画しない検査用コンポーネント。戻り値を外側の変数 current に書き出す。
function Harness() {
  current = useWorkspaceOrder(options);
  return null;
}
// 【補足】オプションを部分的に上書きして再描画する。接続先切り替えなどの「props 変化」を再現するのに使う。
function render(next: Partial<Options> = {}) {
  options = { ...options, ...next };
  act(() => root.render(<Harness />));
}
// 【補足】外部から resolve / reject できる Promise を作るヘルパー（「遅延オブジェクト」パターン）。
// 非同期処理を任意のタイミングで完了・失敗させ、競合状態（race condition）を再現するために使う。
// `let resolve!:` の `!` は「後で必ず代入される」ことをコンパイラに伝える明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// 【補足】各テストの初期状態: localStorage を空にし、サーバーは順序 ['/b', '/a'] を返すモック client、
// 接続先スコープ 'http://one'、プライマリワークスペース '/a'、サーバー保存有効。
beforeEach(() => {
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  options = {
    client: {
      getWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: ['/b', '/a'] }),
      setWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: [] }),
    },
    scope: 'http://one',
    primaryWorkspaceCwd: '/a',
    serverEnabled: true,
    onError: vi.fn(),
  };
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】localStorage に古い順序があっても、サーバー保存モードではサーバーの順序を採用する。
// 読み込み完了前は canReorder=false・順序は空、保存はサーバーにのみ送られ localStorage は変わらない。
// flushReact() は保留中の Promise と React の更新を流し切るテスト用ヘルパー。
it('loads server order over conflicting local preferences and saves only to the server', async () => {
  writeWorkspaceOrder(options.scope, ['/obsolete-local']);
  render();
  expect(current.canReorder).toBe(false);
  expect(current.order).toEqual([]);
  await flushReact();
  expect(current.order).toEqual(['/b', '/a']);
  await act(async () => current.saveOrder(['/a', '/b']));
  expect(options.client.setWorkspaceOrder).toHaveBeenCalledWith(['/a', '/b']);
  expect(readWorkspaceOrder(options.scope)).toEqual(['/obsolete-local']);
  expect(current.canReorder).toBe(true);
});

// 【補足】保存中に 2 回目の保存を呼んでもサーバーへは 1 回しか送らない（保存中は canReorder=false）。
// 楽観的更新で新順序 ['/a', '/b'] が即座に表示され、保存が失敗したら元の ['/b', '/a'] に戻り onError が呼ばれる。
it('prevents overlapping saves and restores the previous order on failure', async () => {
  const pending = deferred<{ cwds: string[] }>();
  vi.mocked(options.client.setWorkspaceOrder).mockReturnValue(pending.promise);
  render();
  await flushReact();
  const save = current.saveOrder;
  let first!: Promise<void>;
  act(() => {
    first = save(['/a', '/b']);
    void save(['/b', '/a']);
  });
  expect(options.client.setWorkspaceOrder).toHaveBeenCalledTimes(1);
  expect(current.order).toEqual(['/a', '/b']);
  expect(current.canReorder).toBe(false);
  await act(async () => {
    pending.reject(new Error('disk full'));
    await first;
  });
  expect(current.order).toEqual(['/b', '/a']);
  expect(options.onError).toHaveBeenCalledOnce();
  expect(current.canReorder).toBe(true);
});

// 【補足】保存失敗後に「保存中」フラグ（ラッチ）が解除され、次の保存がきちんと送られることを確認する。
// 解除されないと一度の失敗で以後並べ替えが一切できなくなる。
it('releases the pending-save latch after a rejected write', async () => {
  render();
  await flushReact();
  vi.mocked(options.client.setWorkspaceOrder).mockRejectedValueOnce(
    new Error('disk full'),
  );
  await act(async () => current.saveOrder(['/a', '/b']));
  expect(options.client.setWorkspaceOrder).toHaveBeenCalledTimes(1);
  vi.mocked(options.client.setWorkspaceOrder).mockResolvedValueOnce({
    cwds: ['/a', '/b'],
  });
  await act(async () => current.saveOrder(['/a', '/b']));
  expect(options.client.setWorkspaceOrder).toHaveBeenCalledTimes(2);
  expect(current.order).toEqual(['/a', '/b']);
});

// 【補足】初回のサーバー読み込みに失敗した場合は並べ替えを禁止する。localStorage の値を使って保存すると、
// サーバーにある正しい順序を知らないまま上書きしてしまうため。保存を試みると onError だけが呼ばれる。
it('blocks sorting after an initial read failure rather than overwriting the server', async () => {
  vi.mocked(options.client.getWorkspaceOrder).mockRejectedValue(
    new Error('offline'),
  );
  writeWorkspaceOrder(options.scope, ['/local']);
  render();
  await flushReact();
  expect(current.order).toEqual([]);
  expect(current.canReorder).toBe(false);
  await act(async () => current.saveOrder(['/local']));
  expect(options.client.setWorkspaceOrder).not.toHaveBeenCalled();
  expect(options.onError).toHaveBeenCalledOnce();
});

// 【補足】接続先デーモンを切り替えた後に、旧デーモンへの読み込み結果（'/old'）が遅れて届いても無視する。
// さらに新デーモンで保存中に旧デーモンへ戻し、その後に保存が失敗しても、
// 今の画面の順序を巻き戻したりエラー通知したりしない（別の接続先の出来事なので）。
it('discards late reads and failed saves after switching daemons', async () => {
  const oldRead = deferred<{ cwds: string[] }>();
  const oldClient = options.client;
  vi.mocked(oldClient.getWorkspaceOrder).mockReturnValueOnce(oldRead.promise);
  render();
  const newClient = {
    getWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: ['/new'] }),
    setWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: ['/new'] }),
  };
  render({ client: newClient, scope: 'http://two' });
  await flushReact();
  await act(async () => {
    oldRead.resolve({ cwds: ['/old'] });
    await oldRead.promise;
  });
  expect(current.order).toEqual(['/new']);
  const pending = deferred<{ cwds: string[] }>();
  newClient.setWorkspaceOrder.mockReturnValue(pending.promise);
  let saving!: Promise<void>;
  act(() => {
    saving = current.saveOrder(['/changed']);
  });
  render({ client: oldClient, scope: 'http://one' });
  await flushReact();
  await act(async () => {
    pending.reject(new Error('late failure'));
    await saving;
  });
  expect(current.order).toEqual(['/b', '/a']);
  expect(options.onError).not.toHaveBeenCalled();
});

// 【補足】順序保存に未対応の古いデーモン（serverEnabled=false）では localStorage から即座に読み込み、
// 保存も localStorage に行い、サーバー API は一切呼ばない。
it('keeps local persistence for an older daemon without the capability', async () => {
  writeWorkspaceOrder(options.scope, ['/a']);
  render({ serverEnabled: false });
  expect(current.order).toEqual(['/a']);
  await act(async () => current.saveOrder(['/b', '/a']));
  expect(readWorkspaceOrder(options.scope)).toEqual(['/b', '/a']);
  expect(options.client.getWorkspaceOrder).not.toHaveBeenCalled();
  expect(options.client.setWorkspaceOrder).not.toHaveBeenCalled();
});

// 【補足】同じデーモンでもプライマリワークスペースが変われば順序の保存先（サーバー側のスコープ）が変わるので、
// 順序を読み直す。読み直し完了までは順序を空にして保存も拒否し、完了後に新しい順序で並べ替え可能になる。
it('reloads order and blocks saves when the same daemon changes primary workspace', async () => {
  render();
  await flushReact();
  const nextRead = deferred<{ cwds: string[] }>();
  vi.mocked(options.client.getWorkspaceOrder).mockReturnValue(nextRead.promise);
  render({ primaryWorkspaceCwd: '/b' });
  expect(current.order).toEqual([]);
  expect(current.canReorder).toBe(false);
  await act(async () => current.saveOrder(['/a', '/b']));
  expect(options.client.setWorkspaceOrder).not.toHaveBeenCalled();
  await act(async () => nextRead.resolve({ cwds: ['/a', '/b'] }));
  expect(options.client.getWorkspaceOrder).toHaveBeenCalledTimes(2);
  expect(current.order).toEqual(['/a', '/b']);
  expect(current.canReorder).toBe(true);
});

// 【補足】プライマリワークスペース切り替え前に開始した読み込み・保存の結果が後から届いても、
// 現在のワークスペースの順序や canReorder、onError に影響しないことを確認する。
it('ignores pending reads and saves from the previous primary workspace', async () => {
  const oldRead = deferred<{ cwds: string[] }>();
  vi.mocked(options.client.getWorkspaceOrder).mockReturnValueOnce(
    oldRead.promise,
  );
  render();
  render({ primaryWorkspaceCwd: '/b' });
  await flushReact();
  await act(async () => oldRead.resolve({ cwds: ['/obsolete'] }));
  expect(current.order).toEqual(['/b', '/a']);

  const oldSave = deferred<{ cwds: string[] }>();
  vi.mocked(options.client.setWorkspaceOrder).mockReturnValueOnce(
    oldSave.promise,
  );
  let saving!: Promise<void>;
  act(() => {
    saving = current.saveOrder(['/a', '/b']);
  });
  vi.mocked(options.client.getWorkspaceOrder).mockResolvedValue({
    cwds: ['/c'],
  });
  render({ primaryWorkspaceCwd: '/c' });
  await flushReact();
  await act(async () => {
    oldSave.reject(new Error('late failure'));
    await saving;
  });
  expect(current.order).toEqual(['/c']);
  expect(current.canReorder).toBe(true);
  expect(options.onError).not.toHaveBeenCalled();
});

// 【補足】古いデーモン（localStorage 保存）では順序は接続先 origin 単位で保存されるため、
// プライマリワークスペースが変わっても同じ順序を使い続け、サーバー API も呼ばない。
it('keeps the origin-only local preference when an older daemon changes primary', async () => {
  writeWorkspaceOrder(options.scope, ['/a']);
  render({ serverEnabled: false });
  await act(async () => current.saveOrder(['/b', '/a']));
  render({ primaryWorkspaceCwd: '/b' });
  expect(current.order).toEqual(['/b', '/a']);
  expect(readWorkspaceOrder(options.scope)).toEqual(['/b', '/a']);
  expect(options.client.getWorkspaceOrder).not.toHaveBeenCalled();
});
