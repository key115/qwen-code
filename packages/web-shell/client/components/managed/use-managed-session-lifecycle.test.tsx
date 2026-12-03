// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { waitFor } from '@testing-library/dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useManagedSessionLifecycle } from './use-managed-session-lifecycle';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedLifecycleOperation,
} from './managed-agent-provider';
// 【補足】このファイルの役割: use-managed-session-lifecycle.ts の useManagedSessionLifecycle フック
// （セッションの close / archive / delete / unarchive / close_archive を実行し、サーバー側の
// 非同期オペレーションを完了まで追跡する。ManagedSessionsPage.tsx から利用）を検証するテスト。
// 1 行目の `@vitest-environment jsdom` は DOM と sessionStorage を使える環境で実行させる指定。
// 主な検証観点:
// - 操作意図（intent）と冪等キー（idempotencyKey）を sessionStorage に保存し、リロード後も
//   同じキーで再送・追跡を再開できること（応答喪失時の二重実行防止）
// - 確定的な失敗とネットワーク断などの「結果不明（unconfirmed）」を区別すること
// - 失敗後の再試行は新しいキー、結果不明の再確認は同じキーを使うこと
// - 古いアイデンティティ（別ユーザー等）の完了通知を反映しないこと
// 【補足】roots は各テストで作った React ルートの集合。afterEach でまとめてアンマウントし、
// 次のテストへ描画やタイマーが漏れないようにする。
const roots = new Set<Root>();
// 【補足】@testing-library/react の renderHook に似た自前ヘルパー。StrictMode（開発時にエフェクトを
// 二重実行する）の下でフックを描画し、result.current で最新の戻り値を参照できるようにする。
// rerender(next) で props を差し替えて再描画、unmount() で破棄する。
// `<T, P>` はジェネリクス（戻り値型 T と props 型 P）で、Java の総称型メソッドと同じ考え方。
async function renderHook<T, P>(
  use: (props: P) => T,
  options?: { initialProps: P },
) {
  const result = { current: undefined as T };
  let props = options?.initialProps;
  function Hook() {
    result.current = use(props!);
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  const render = () =>
    act(async () => {
      root.render(
        <StrictMode>
          <Hook />
        </StrictMode>,
      );
    });
  await render();
  return {
    result,
    unmount: () => {
      act(() => root.unmount());
      roots.delete(root);
      host.remove();
    },
    rerender: (next: P) => {
      props = next;
      return render();
    },
  };
}
afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.clear();
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});
// 【補足】テスト対象のセッション概要（ワークスペース ws に属する、close 可能なアクティブなセッション）。
const summary = {
  sessionId: 's',
  title: 'Session',
  lifecycleStatus: 'active',
  capabilities: { sessionClose: true },
  workspace: { workspaceId: 'ws' },
} as ManagedAgentSessionSummary;
// 【補足】サーバーが返すライフサイクルオペレーションを作るヘルパー。status（pending / running /
// completed / failed / recovery_blocked）・type（close / archive / delete）・operationId を指定できる。
const operation = (
  status: string,
  type = 'close',
  id = 'op',
): ManagedLifecycleOperation => ({
  operationId: id,
  sessionId: 's',
  type,
  status,
  admissionStage: 'java_durable',
  deliveryState: 'pending',
  replayed: false,
});
// 【補足】provider.lifecycle API（submit = 操作の送信、query = 状態照会、unarchive = アーカイブ解除）の
// モックと、完了通知のコールバック changed を作る。submit の既定は即 completed を返す。
// `vi.fn<型>()` は関数の型を指定したモックで、mockResolvedValue などの型チェックが効く。
function fixture() {
  const api = {
    submit: vi
      .fn<NonNullable<ManagedAgentProvider['lifecycle']>['submit']>()
      .mockResolvedValue(operation('completed')),
    query: vi.fn<NonNullable<ManagedAgentProvider['lifecycle']>['query']>(),
    unarchive:
      vi.fn<NonNullable<ManagedAgentProvider['lifecycle']>['unarchive']>(),
  };
  const provider = {
    storageKey: 'actor-a',
    lifecycle: api,
  } as unknown as ManagedAgentProvider;
  const changed = vi.fn();
  return { api, provider, changed };
}
// 【補足】sessionStorage をテストごとに空にする（前のテストの intent が復元されないように）。
// IS_REACT_ACT_ENVIRONMENT は「act() を使うテスト環境だ」と React に伝え、警告を抑えるためのフラグ。
beforeEach(() => {
  sessionStorage.clear();
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
// 【補足】close_archive が close → archive の順で送信され、それぞれ別の冪等キーを使うこと、
// 両方が完了してから初めて changed（画面遷移などの完了通知）が呼ばれること、
// 完了後は sessionStorage から intent が消えることを確認する。
it('closes then archives with separate persisted keys and navigates only after completion', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockImplementation(async (kind: string) =>
    operation('completed', kind, kind),
  );
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'close_archive');
  });
  await waitFor(() =>
    expect(changed).toHaveBeenCalledWith('s', 'close_archive', 'ws'),
  );
  expect(api.submit.mock.calls.map((call) => call[0])).toEqual([
    'close',
    'archive',
  ]);
  const keys = api.submit.mock.calls.map((call) => call[2].idempotencyKey);
  expect(keys[0]).not.toBe(keys[1]);
  expect(sessionStorage.length).toBe(0);
});
// 【補足】delete の応答が失われた（結果不明 unconfirmed）後にフックをアンマウントして作り直す
// （ページのリロード相当）と、sessionStorage から intent が復元され、同じ冪等キーで自動的に
// 再送されて完了まで進むことを確認する。サーバー側で実は成功していても二重削除にならない。
it('replays an unknown response with the same key across refresh', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockRejectedValueOnce(new Error('response lost'));
  const first = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    first.result.current.start(summary, 'delete');
  });
  await waitFor(() =>
    expect(first.result.current.states.s?.status).toBe('unconfirmed'),
  );
  const key = api.submit.mock.calls[0]![2].idempotencyKey;
  first.unmount();
  api.submit.mockResolvedValue(operation('completed', 'delete'));
  const second = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await waitFor(() =>
    expect(changed).toHaveBeenCalledWith('s', 'delete', 'ws'),
  );
  expect(api.submit.mock.calls[1]![2].idempotencyKey).toBe(key);
  second.unmount();
});
// 【補足】unarchive の応答が失われた後、confirm() で同じキーにより再送した結果、
// 別ブラウザが再びアーカイブしていて lifecycleStatus が archived の応答が返ってきても、
// 冪等な再送の結果として受け入れて完了扱いにすること（ブロックを解除すること）を確認する。
it('accepts an unarchive replay after another browser archived the session again', async () => {
  const { api, provider, changed } = fixture();
  api.unarchive.mockRejectedValueOnce(new Error('response lost'));
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'unarchive');
  });
  await waitFor(() =>
    expect(hook.result.current.states.s?.status).toBe('unconfirmed'),
  );
  const key = api.unarchive.mock.calls[0]![1].idempotencyKey;
  api.unarchive.mockResolvedValue({ ...summary, lifecycleStatus: 'archived' });
  await act(async () => {
    hook.result.current.confirm('s');
  });
  expect(api.unarchive.mock.calls[1]![1].idempotencyKey).toBe(key);
  expect(changed).toHaveBeenCalledWith('s', 'unarchive', 'ws');
  expect(hook.result.current.blocked('s')).toBe(false);
});
// 【補足】サーバーが failed を返した操作は自動で再送しないこと、ユーザーが confirm() で
// 明示的に再試行したときだけ新しい冪等キーで送信し直すことを確認する
// （失敗済みのキーを再利用すると、サーバーが同じ失敗結果を返すだけになるため）。
it('requires an explicit new key after a failed operation', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockResolvedValueOnce(operation('failed'));
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'close');
  });
  await waitFor(() =>
    expect(hook.result.current.states.s?.status).toBe('failed'),
  );
  expect(api.submit).toHaveBeenCalledTimes(1);
  const key = api.submit.mock.calls[0]![2].idempotencyKey;
  await act(async () => {
    hook.result.current.confirm('s');
  });
  await waitFor(() => expect(changed).toHaveBeenCalledWith('s', 'close', 'ws'));
  expect(api.submit.mock.calls[1]![2].idempotencyKey).not.toBe(key);
});
// 【補足】Storage.prototype.setItem を例外にして sessionStorage への保存失敗（容量超過）を再現する。
// 保存できなかった新しいキーでは送信せず storage_unavailable を表示すること、保存できるように
// 戻れば再試行が送信されることを確認する。保存されていないキーで送ると、応答喪失時に
// 同じキーで再送できず二重実行の恐れがあるため。
it('never submits a retry key that could not be persisted', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockResolvedValueOnce(operation('failed'));
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'close');
  });
  await waitFor(() =>
    expect(hook.result.current.states.s?.status).toBe('failed'),
  );
  const storage = vi
    .spyOn(Storage.prototype, 'setItem')
    .mockImplementation(() => {
      throw new Error('quota exhausted');
    });
  await act(async () => hook.result.current.confirm('s'));
  await act(async () => hook.result.current.confirm('s'));
  expect(api.submit).toHaveBeenCalledTimes(1);
  expect(hook.result.current.states.s?.code).toBe('storage_unavailable');
  storage.mockRestore();
  await act(async () => hook.result.current.confirm('s'));
  expect(api.submit).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledWith('s', 'close', 'ws');
});
// 【補足】サーバーが recovery_blocked（復旧待ちで進めない）を返した操作は、再送（submit の再呼び出し）
// せず状態表示とブロックを維持することを確認する。
it('does not redeliver recovery-blocked operations', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockResolvedValue(operation('recovery_blocked'));
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'close');
  });
  await waitFor(() =>
    expect(hook.result.current.states.s?.status).toBe('recovery_blocked'),
  );
  expect(hook.result.current.blocked('s')).toBe(true);
  expect(api.submit).toHaveBeenCalledTimes(1);
  hook.unmount();
});
// 【補足】フックには 1 回の要求ごとに 30 秒のタイムアウトがあるが、running を返し続ける
// 健全な長時間オペレーションは、30 秒を超えても照会を続けて完了を見届けることを確認する。
// 偽タイマー（vi.useFakeTimers）で時間を進めている。
it('keeps observing a healthy operation that takes longer than 30 seconds', async () => {
  vi.useFakeTimers();
  const { api, provider, changed } = fixture();
  api.submit.mockResolvedValue(operation('pending'));
  api.query.mockResolvedValue(operation('running'));
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'close');
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31_000);
  });
  expect(hook.result.current.states.s?.status).toBe('running');
  expect(hook.result.current.states.s?.busy).toBe(true);
  expect(api.submit).toHaveBeenCalledTimes(1);
  api.query.mockResolvedValue(operation('completed'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(changed).toHaveBeenCalledWith('s', 'close', 'ws');
});
// 【補足】このタブで開始していない操作でも、セッション概要に進行中の lifecycleOperation が
// 載っていれば、その operationId を query で照会して完了を見届けることを確認する
// （元のタブが閉じられた場合の回復）。新たな submit は行わない。
it('recovers a server operation after the original browser is gone', async () => {
  const { api, provider, changed } = fixture();
  api.query.mockResolvedValue(operation('completed'));
  const observed = {
    ...summary,
    lifecycleStatus: 'closing',
    lifecycleOperation: {
      operationId: 'op',
      type: 'close' as const,
      status: 'running' as const,
    },
  };
  await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [observed], changed),
  );
  await waitFor(() => expect(changed).toHaveBeenCalledWith('s', 'close', 'ws'));
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.query).toHaveBeenCalledWith('s', 'op', expect.anything());
});
// 【補足】close_archive で close は成功し archive の応答だけ失われた場合、intent を残しておき、
// confirm() で archive の段階から同じキーで再送できることを確認する。
it('keeps an unfinished archive recoverable after close succeeds', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockImplementation(async (kind: string) => {
    if (kind === 'archive') throw new Error('response lost');
    return operation('completed');
  });
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'close_archive');
  });
  await waitFor(() =>
    expect(hook.result.current.states.s?.status).toBe('unconfirmed'),
  );
  const key = api.submit.mock.calls[1]![2].idempotencyKey;
  api.submit.mockResolvedValue(operation('completed', 'archive', 'archive'));
  await act(async () => {
    hook.result.current.confirm('s');
  });
  await waitFor(() =>
    expect(changed).toHaveBeenCalledWith('s', 'close_archive', 'ws'),
  );
  expect(api.submit.mock.calls[2]![0]).toBe('archive');
  expect(api.submit.mock.calls[2]![2].idempotencyKey).toBe(key);
});
// 【補足】close 後の archive が 409 workspace_lifecycle_refused で確定的に拒否された場合:
// 1. 失敗した intent（kind: archive）が sessionStorage に残り、リロード後も failed として復元される。
// 2. 復元時に自動で再送はせず（submit は 2 回のまま）、セッションはブロックされたまま。
// 3. ユーザーが confirm() で再試行したときだけ、新しいキーで archive を送信して完了する。
it('restores a refused archive without resubmitting until an explicit retry', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockImplementation(async (kind: string) => {
    if (kind === 'archive')
      throw new JavaManagedAgentHttpError(
        409,
        'workspace_lifecycle_refused',
        'refused',
      );
    return operation('completed');
  });
  const first = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => first.result.current.start(summary, 'close_archive'));
  await waitFor(() =>
    expect(first.result.current.states.s?.status).toBe('failed'),
  );
  const key = api.submit.mock.calls[1]![2].idempotencyKey;
  expect(api.submit).toHaveBeenCalledTimes(2);
  first.unmount();

  api.submit.mockResolvedValue(operation('completed', 'archive', 'archive'));
  const second = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  expect(api.submit).toHaveBeenCalledTimes(2);
  expect(second.result.current.states.s).toMatchObject({
    action: 'close_archive',
    status: 'failed',
    busy: false,
    canConfirm: true,
    kind: 'archive',
  });
  expect(second.result.current.blocked('s')).toBe(true);
  await act(async () => second.result.current.confirm('s'));
  await waitFor(() =>
    expect(changed).toHaveBeenCalledWith('s', 'close_archive', 'ws'),
  );
  expect(api.submit).toHaveBeenCalledTimes(3);
  expect(api.submit.mock.calls[2]![0]).toBe('archive');
  expect(api.submit.mock.calls[2]![2].idempotencyKey).not.toBe(key);
});
// 【補足】ターン実行中（409 turn_active）で受け付けを拒否された場合は確定的な失敗なので intent を破棄し、
// ブロックを解除すること、再試行ボタン（canConfirm）も出さないことを確認する。
// 実行中タスクのキャンセルはユーザーが別途明示的に行う設計。
it('releases definite turn_active admission refusals and leaves task cancellation explicit', async () => {
  const { api, provider, changed } = fixture();
  api.submit.mockRejectedValue(
    new JavaManagedAgentHttpError(409, 'turn_active', 'busy'),
  );
  const hook = await renderHook(() =>
    useManagedSessionLifecycle(provider, 'c', [], changed),
  );
  await act(async () => {
    hook.result.current.start(summary, 'close');
  });
  await waitFor(() =>
    expect(hook.result.current.states.s?.code).toBe('turn_active'),
  );
  expect(hook.result.current.blocked('s')).toBe(false);
  expect(hook.result.current.states.s?.canConfirm).toBe(false);
});
// 【補足】送信中にプロバイダーの storageKey（利用者のアイデンティティ）が actor-a から actor-b に
// 変わった場合、古いアイデンティティで開始した操作の完了通知を changed に反映しないことを確認する。
it('does not apply a completion from an old identity', async () => {
  const { api, provider, changed } = fixture();
  let finish!: (value: ManagedLifecycleOperation) => void;
  api.submit.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const hook = await renderHook(
    ({ p }) => useManagedSessionLifecycle(p, 'c', [], changed),
    { initialProps: { p: provider } },
  );
  await act(async () => {
    hook.result.current.start(summary, 'close');
  });
  await hook.rerender({ p: { ...provider, storageKey: 'actor-b' } });
  await act(async () => {
    finish(operation('completed'));
  });
  expect(changed).not.toHaveBeenCalled();
});
