// @vitest-environment jsdom
import { act, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  useMessageNavigation,
  type WebShellMessageNavigationRequest,
} from './useMessageNavigation';
import type { MessageListHandle } from '../components/MessageList';

// 【補足】このファイルの役割: useMessageNavigation.ts（指定セッション・レコード ID のメッセージまで
// 一覧をスクロールさせる navigate 関数を返すフック）の単体テスト。
// navigate() の戻り値 status（located / not_ready / session_mismatch / unsupported / not_found /
// error / cancelled）が状況ごとに正しく返ることと、「古い要求が後から完了しても画面を動かさない」
// 取り消し（キャンセル）の仕組み（isCurrent コールバック）を重点的に検証する。
// 履歴ストア（resolveMessageRecord）とメッセージ一覧のスクロール（scrollToSearchHit）はモック。

// 【補足】vi.mock() より先に評価される必要があるため vi.hoisted() で共有状態を作る。
// state=セッション状態（mode: ready/loading/legacy）、viewport=接続状態と表示リビジョン、
// resolve=レコード ID から検索ヒット情報を引く関数のモック。
const mocks = vi.hoisted(() => ({
  state: { sessionId: 'session', mode: 'ready' },
  viewport: { revision: 0, connected: true },
  resolve: vi.fn(),
}));
// 【補足】フックが useDaemonHistoryNavigationStore() から受け取る履歴ナビゲーションストアの偽物。
// historyStore を差し替えると「Provider（ストアの所有者）が入れ替わった」状況を再現できる。
const store = {
  getSnapshot: () => mocks.state,
  getViewportSnapshot: () => mocks.viewport,
  resolveMessageRecord: mocks.resolve,
};
let historyStore = store;
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => historyStore,
}));
let root: Root | undefined;
let container: HTMLDivElement;
let navigate: ReturnType<typeof useMessageNavigation>;
let active = true;
// 【補足】MessageList の scrollToSearchHit(hit, isCurrent) のモック。第 2 引数 isCurrent は
// 「この要求がまだ有効か」を問い合わせるコールバックで、テストで取り出して false になるかを確認する。
const scroll = vi.fn();
let list: RefObject<MessageListHandle | null>;
// 【補足】resolveMessageRecord が返す検索ヒット（スクロール先の位置情報）のダミー。
const hit = {
  recordId: 'record',
  sessionId: 'session',
  snapshot: 's',
  revision: 0,
  turnId: 'turn',
  turnOrdinal: 0,
  role: 'user' as const,
  snippet: '',
  matchStart: 0,
  matchEnd: 0,
};
const request = { sessionId: 'session', recordId: 'record' };
// 【補足】外から resolve できる Promise を作るヘルパー。非同期処理を「途中で止めた」状態を作り、
// その間にセッション変更や中断を起こしてから完了させる、という順序制御に使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
// 【補足】フックを呼び、返された navigate 関数をモジュール変数に保存するテスト用コンポーネント。
// active=false はチャット画面が非表示の状態を表す。
function Probe() {
  navigate = useMessageNavigation(list, active);
  return null;
}
// 【補足】各テストの前に状態を「接続済み・準備完了・同一セッション」の正常状態に戻し、
// resolve はヒットを、scroll は成功（true）を返すようにしてから描画する。
beforeEach(async () => {
  active = true;
  historyStore = store;
  mocks.state = { sessionId: 'session', mode: 'ready' };
  mocks.viewport = { revision: 0, connected: true };
  mocks.resolve.mockReset().mockResolvedValue(hit);
  scroll.mockReset().mockResolvedValue(true);
  list = {
    current: { scrollToSearchHit: scroll } as unknown as MessageListHandle,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<Probe />));
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
});
// 【補足】正常系: レコード ID で履歴を解決し、一覧をスクロールして located を返すこと。
it('resolves persistent identity and reports successful viewport navigation', async () => {
  expect(await navigate(request)).toEqual({ status: 'located' });
  expect(mocks.resolve).toHaveBeenCalledWith('record', {
    isCurrent: expect.any(Function),
  });
  expect(scroll).toHaveBeenCalledWith(hit, expect.any(Function));
});
// 【補足】準備が整っていない 4 状況（切断中・読み込み中・セッション無し・一覧未マウント）では
// 履歴の問い合わせすらせず not_ready を返すことを確認。
it.each(['disconnected', 'loading', 'no session', 'no handle'])(
  'reports not_ready for %s',
  async (reason) => {
    if (reason === 'disconnected') mocks.viewport.connected = false;
    if (reason === 'loading') mocks.state.mode = 'loading';
    if (reason === 'no session') mocks.state.sessionId = '';
    if (reason === 'no handle') list.current = null;
    expect(await navigate(request)).toEqual({ status: 'not_ready' });
    expect(mocks.resolve).not.toHaveBeenCalled();
  },
);
// 【補足】表示中と別セッションのメッセージを要求された場合は session_mismatch を返す。
it('rejects a different session without fetching records', async () => {
  expect(await navigate({ ...request, sessionId: 'other' })).toEqual({
    status: 'session_mismatch',
  });
  expect(mocks.resolve).not.toHaveBeenCalled();
});
// 【補足】旧形式（legacy）の履歴モードではレコード ID による移動ができないため unsupported。
it('reports unsupported for legacy navigation', async () => {
  mocks.state.mode = 'legacy';
  mocks.viewport.connected = false;
  expect(await navigate(request)).toEqual({ status: 'unsupported' });
  expect(mocks.resolve).not.toHaveBeenCalled();
});
// 【補足】レコードが見つからない場合と、空白だけの ID の場合（問い合わせ自体を省略）に not_found。
it('reports missing records and empty IDs without navigating', async () => {
  mocks.resolve.mockResolvedValue(undefined);
  expect(await navigate(request)).toEqual({ status: 'not_found' });
  mocks.resolve.mockClear();
  expect(await navigate({ ...request, recordId: '  ' })).toEqual({
    status: 'not_found',
  });
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(scroll).not.toHaveBeenCalled();
});
// 【補足】履歴解決の失敗・スクロールの例外・スクロールが false を返す場合はいずれも error。
it.each(['resolve', 'scroll', 'false'])(
  'reports errors from %s',
  async (stage) => {
    if (stage === 'resolve')
      mocks.resolve.mockRejectedValue(new Error('offline'));
    if (stage === 'scroll') scroll.mockRejectedValue(new Error('unavailable'));
    if (stage === 'false') scroll.mockResolvedValue(false);
    expect(await navigate(request)).toEqual({ status: 'error' });
  },
);
// 【補足】呼び出し時点で中断済み（abort 済み）の AbortSignal なら、何もせず cancelled を返す。
it('rejects an already aborted signal without fetching', async () => {
  const controller = new AbortController();
  controller.abort();
  expect(await navigate({ ...request, signal: controller.signal })).toEqual({
    status: 'cancelled',
  });
  expect(mocks.resolve).not.toHaveBeenCalled();
});
// 【補足】履歴解決の待機中に「中断・セッション切替・表示リビジョン変更・アンマウント」が起きたら、
// isCurrent() が false になり、解決後もスクロールせず cancelled を返すことを確認。
// これが無いと、古い要求の結果で画面が予期せずスクロールしてしまう。
it.each(['abort', 'session', 'revision', 'unmount'])(
  'invalidates an in-flight lookup after %s',
  async (change) => {
    const pending = deferred<typeof hit>();
    mocks.resolve.mockReturnValue(pending.promise);
    const controller = new AbortController();
    const promise = navigate({ ...request, signal: controller.signal });
    const options = mocks.resolve.mock.calls[0][1];
    if (change === 'abort') controller.abort();
    if (change === 'session') mocks.state.sessionId = 'other';
    if (change === 'revision')
      mocks.viewport = { ...mocks.viewport, revision: 1 };
    if (change === 'unmount') {
      await act(async () => root!.unmount());
      root = undefined;
    }
    expect(options.isCurrent()).toBe(false);
    pending.resolve(hit);
    expect(await promise).toEqual({ status: 'cancelled' });
    expect(scroll).not.toHaveBeenCalled();
  },
);
// 【補足】新しい navigate が呼ばれたら、先行中の古い要求は取り消される（最後の要求が勝つ）。
it('a newer navigation cancels the earlier request', async () => {
  const pending = deferred<typeof hit>();
  mocks.resolve.mockReturnValueOnce(pending.promise);
  const first = navigate(request);
  const options = mocks.resolve.mock.calls[0][1];
  expect(await navigate({ ...request, recordId: 'newer' })).toEqual({
    status: 'located',
  });
  expect(options.isCurrent()).toBe(false);
  pending.resolve(hit);
  expect(await first).toEqual({ status: 'cancelled' });
  expect(scroll).toHaveBeenCalledTimes(1);
});
// 【補足】スクロール処理の待機中に中断した場合も、スクロール側へ渡した isCurrent が false になり
// cancelled で終わることを確認。`await Promise.resolve()` は resolve 完了→scroll 呼び出しまで
// マイクロタスクを 1 つ進めるため。`satisfies` は型が合うことだけ検査し、推論された型は変えない TS の構文。
it('propagates cancellation to an in-flight viewport request', async () => {
  const pending = deferred<boolean>();
  scroll.mockReturnValue(pending.promise);
  const controller = new AbortController();
  const promise = navigate({
    ...request,
    signal: controller.signal,
  } satisfies WebShellMessageNavigationRequest);
  await Promise.resolve();
  const isCurrent = scroll.mock.calls[0][1];
  controller.abort();
  expect(isCurrent()).toBe(false);
  pending.resolve(true);
  expect(await promise).toEqual({ status: 'cancelled' });
});

// 【補足】履歴ストア（Provider）が差し替わった後に、古い navigate 関数を使い回しても動かない
// （cancelled）ことを確認。新しい navigate は正常に動く。
it('rejects a retained callback after the history provider is replaced', async () => {
  const oldNavigate = navigate;
  historyStore = { ...store };
  await act(async () => root!.render(<Probe />));
  expect(await oldNavigate(request)).toEqual({ status: 'cancelled' });
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(await navigate(request)).toEqual({ status: 'located' });
});

// 【補足】古い navigate が拒否されても、現在の所有者が進めている移動は巻き添えで取り消されないこと。
it('a rejected stale-owner callback does not cancel the current owner navigation', async () => {
  const oldNavigate = navigate;
  historyStore = { ...store };
  await act(async () => root!.render(<Probe />));
  const pending = deferred<typeof hit>();
  mocks.resolve.mockReturnValueOnce(pending.promise);
  const active = navigate(request);
  const options = mocks.resolve.mock.calls[0][1];
  expect(await oldNavigate(request)).toEqual({ status: 'cancelled' });
  expect(options.isCurrent()).toBe(true);
  pending.resolve(hit);
  expect(await active).toEqual({ status: 'located' });
  expect(scroll).toHaveBeenCalledTimes(1);
});

// 【補足】中断済みの要求が来ても、進行中の有効な移動は取り消されないこと
// （「新しい要求が古い要求を取り消す」のは、実際に処理を始める要求だけ）。
it('an already-aborted request does not cancel an active navigation', async () => {
  const pending = deferred<typeof hit>();
  mocks.resolve.mockReturnValueOnce(pending.promise);
  const active = navigate(request);
  const options = mocks.resolve.mock.calls[0][1];
  const controller = new AbortController();
  controller.abort();
  expect(await navigate({ ...request, signal: controller.signal })).toEqual({
    status: 'cancelled',
  });
  expect(options.isCurrent()).toBe(true);
  pending.resolve(hit);
  expect(await active).toEqual({ status: 'located' });
  expect(scroll).toHaveBeenCalledTimes(1);
});

// 【補足】不正な要求（別セッション・空 ID）で即座に拒否される場合も、進行中の移動を取り消さないこと。
it.each([
  [{ sessionId: 'other', recordId: 'record' }, 'session_mismatch'],
  [{ sessionId: 'session', recordId: '  ' }, 'not_found'],
] as const)(
  'a rejected request %j does not cancel an active navigation',
  async (invalid, status) => {
    const pending = deferred<typeof hit>();
    mocks.resolve.mockReturnValueOnce(pending.promise);
    const active = navigate(request);
    const options = mocks.resolve.mock.calls[0][1];
    expect(await navigate(invalid)).toEqual({ status });
    expect(options.isCurrent()).toBe(true);
    pending.resolve(hit);
    expect(await active).toEqual({ status: 'located' });
    expect(scroll).toHaveBeenCalledTimes(1);
  },
);

// 【補足】一覧側が 'cancelled' を返した（別のスクロールに上書きされた）場合は、成功でも失敗でもなく cancelled。
it('reports viewport-superseded navigation as cancelled rather than located or error', async () => {
  scroll.mockResolvedValue('cancelled');
  expect(await navigate(request)).toEqual({ status: 'cancelled' });
  expect(scroll.mock.calls[0][1]()).toBe(true);
});

// 【補足】処理の途中で接続が切れて失敗した場合は、error ではなく not_ready として報告すること
// （原因は内容の問題ではなく接続状態なので、再試行可能であることを呼び出し側に伝えるため）。
it.each(['resolve rejection', 'missing resolution', 'scroll failure'] as const)(
  'reports not_ready when disconnecting during %s',
  async (stage) => {
    if (stage === 'resolve rejection') {
      mocks.resolve.mockImplementation(async () => {
        mocks.viewport = { ...mocks.viewport, connected: false };
        throw new Error('connection closed');
      });
    } else if (stage === 'missing resolution') {
      mocks.resolve.mockImplementation(async () => {
        mocks.viewport = { ...mocks.viewport, connected: false };
        return undefined;
      });
    } else {
      scroll.mockImplementation(async () => {
        mocks.viewport = { ...mocks.viewport, connected: false };
        return false;
      });
    }
    expect(await navigate(request)).toEqual({ status: 'not_ready' });
  },
);

// 【補足】チャット画面が非表示（active=false）の間は not_ready を返し、履歴解決もスクロールもしない。
it('rejects navigation while the chat is hidden without resolving history', async () => {
  active = false;
  await act(async () => root!.render(<Probe />));
  expect(await navigate(request)).toEqual({ status: 'not_ready' });
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(scroll).not.toHaveBeenCalled();
});

// 【補足】処理中にチャットが一度非表示になったら、完了前に再表示されても取り消しは維持される
// （isCurrent は false のまま）ことを確認。非表示→再表示で古い要求が復活しないようにするため。
it.each(['resolve', 'scroll'] as const)(
  'cancels an in-flight %s when the chat hides, even if it becomes visible before completion',
  async (stage) => {
    const pending = deferred<typeof hit>();
    const pendingScroll = deferred<boolean>();
    if (stage === 'resolve') mocks.resolve.mockReturnValue(pending.promise);
    else scroll.mockReturnValue(pendingScroll.promise);
    const promise = navigate(request);
    await Promise.resolve();
    const isCurrent =
      stage === 'resolve'
        ? mocks.resolve.mock.calls[0][1].isCurrent
        : scroll.mock.calls[0][1];
    active = false;
    await act(async () => root!.render(<Probe />));
    expect(isCurrent()).toBe(false);
    active = true;
    await act(async () => root!.render(<Probe />));
    expect(isCurrent()).toBe(false);
    if (stage === 'resolve') pending.resolve(hit);
    else pendingScroll.resolve(true);
    expect(await promise).toEqual({ status: 'cancelled' });
    if (stage === 'resolve') expect(scroll).not.toHaveBeenCalled();
  },
);
