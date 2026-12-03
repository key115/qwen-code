// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedArchivedSessions } from './ManagedArchivedSessions';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

// 【補足】このファイルの役割: マネージド（managed）モード — Java 製 managed-agent-server
// （packages/managed-agent-server）がセッションを管理する構成 — の Web Shell で、アーカイブ済みセッションの
// 一覧を表示する ManagedArchivedSessions.tsx のコンポーネントテスト。次を検証する:
//   - ページング（cursor による「さらに読み込む」）と重複除去、選択時のコールバック
//   - 読み込み失敗時のエラー表示と再試行
//   - アンマウント時の AbortSignal による読み込み中断と遅延応答の無視
//   - 親（ホスト）に件数・状態を通知する onStatusChange が無限ループせず、後から渡されても届くこと
// 呼び出し元は sidebar/WebShellSidebar.tsx（サイドバーのアーカイブ一覧）。
// 【補足】React に act() 環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】アーカイブ済み（lifecycleStatus: 'archived'）セッションの要約データを作るテスト用ファクトリ。
function summary(id: string): ManagedAgentSessionSummary {
  return {
    sessionId: id,
    title: `Archive ${id}`,
    createdAt: 1,
    updatedAt: 2,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    lifecycleStatus: 'archived',
    workspace: { workspaceId: 'ws-archive', cwdRelative: '.' },
    capabilities: { canSend: false, canCancel: false, sessionUnarchive: true },
  };
}

let container: HTMLDivElement;
let root: Root;
// 【補足】vi.fn<T> にプロバイダーのメソッド型（インデックスアクセス型 `Provider['listSessions']`）を渡し、
// モックの引数・戻り値に型を付ける。
const listSessions = vi.fn<ManagedAgentProvider['listSessions']>();
const onSelectSession = vi.fn();
const onSessionsChange = vi.fn();
const onStatusChange = vi.fn();
let provider: ManagedAgentProvider;

beforeEach(() => {
  vi.resetAllMocks();
  // 【補足】listSessions だけを持つ最小のプロバイダーを `as unknown as` で型変換して渡す（テスト用の手抜き型付け）。
  provider = { listSessions } as unknown as ManagedAgentProvider;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

// 【補足】コンポーネントを既定のプロップで描画するヘルパー。active={false} は現在アクティブなセッションが無い状態。
async function render() {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedArchivedSessions
          provider={provider}
          clientId="client-archive"
          active={false}
          onSelectSession={onSelectSession}
          renderSessionActions={(session) => (
            <span>Actions {session.sessionId}</span>
          )}
          onSessionsChange={onSessionsChange}
          onStatusChange={onStatusChange}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】「さらに読み込む」で次ページ（cursor: 'page-2'）を要求し、重複した a を 1 件にまとめて追記すること、
// セッション選択時にワークスペース ID も一緒に渡すこと、件数（2）を通知することを検証。
it('appends archive pages without duplicates and preserves the selected workspace', async () => {
  listSessions
    .mockResolvedValueOnce({ sessions: [summary('a')], nextCursor: 'page-2' })
    .mockResolvedValueOnce({ sessions: [summary('a'), summary('b')] });
  await render();
  expect(container.textContent).toContain('Archive a');
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Load more Archived"]')!
      .click(),
  );
  expect(listSessions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      clientId: 'client-archive',
      archiveState: 'archived',
      cursor: 'page-2',
    }),
  );
  const buttons = [...container.querySelectorAll('button')];
  expect(
    buttons.filter((button) => button.textContent === 'Archive a'),
  ).toHaveLength(1);
  await act(async () =>
    buttons.find((button) => button.textContent === 'Archive b')!.click(),
  );
  expect(onSelectSession).toHaveBeenCalledWith('b', 'ws-archive');
  expect(onStatusChange).toHaveBeenLastCalledWith({
    count: 2,
    loading: false,
    error: false,
  });
});

// 【補足】一覧取得の失敗をアラートと onStatusChange（error: true）で通知し、ボタンで再試行できることを検証。
it('reports a failed archive query and retries it', async () => {
  listSessions
    .mockRejectedValueOnce(new Error('Archive unavailable'))
    .mockResolvedValueOnce({ sessions: [summary('a')] });
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'Archive unavailable',
  );
  expect(onStatusChange).toHaveBeenLastCalledWith({
    count: 0,
    loading: false,
    error: true,
  });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button')!.click(),
  );
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain('Archive a');
  expect(onStatusChange).toHaveBeenLastCalledWith({
    count: 1,
    loading: false,
    error: false,
  });
});

// 【補足】アンマウント時に listSessions に渡した AbortSignal が中断状態になり、
// その後に届いた応答では onSessionsChange を呼ばない（アンマウント後の state 更新をしない）ことを検証。
it('cancels archive reads on unmount and ignores a late response', async () => {
  let finish!: (value: { sessions: ManagedAgentSessionSummary[] }) => void;
  listSessions.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render();
  const signal = listSessions.mock.calls[0][0].signal;
  const updates = onSessionsChange.mock.calls.length;
  await act(async () => root.render(null));
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ sessions: [summary('late')] }));
  expect(onSessionsChange).toHaveBeenCalledTimes(updates);
  expect(container.textContent).toBe('');
});

// 【補足】ホストが毎回新しいインラインのコールバック関数を渡しても、コールバックの同一性（参照）の変化だけで
// 状態を再通知して無限ループにならないことを検証する回帰テスト。
it('settles when the host re-renders with a fresh inline status callback', async () => {
  listSessions.mockResolvedValue({ sessions: [summary('a')] });
  const seen: Array<{ count: number; loading: boolean; error: boolean }> = [];
  function Host() {
    const [status, setStatus] = useState<{
      count: number;
      loading: boolean;
      error: boolean;
    }>({ count: -1, loading: true, error: false });
    return (
      <I18nProvider language="en">
        <span data-managed-archived-count>{status.count}</span>
        <ManagedArchivedSessions
          provider={provider}
          clientId="client-archive"
          active={false}
          onSelectSession={onSelectSession}
          renderSessionActions={(session) => <span>{session.sessionId}</span>}
          onSessionsChange={onSessionsChange}
          onStatusChange={(next) => {
            seen.push(next);
            // A host keeps the whole status object, so every emit is a fresh
            // state value and therefore a re-render with a new callback. Cap
            // the state writes so a regression fails on the count instead of
            // looping until the test times out.
            // ホストは状態オブジェクト全体を保持するので、通知のたびに新しい state 値となり、
            // 新しいコールバックを伴う再レンダリングが起きる。state の書き込み回数に上限を設けて、
            // 回帰したときにテストがタイムアウトまでループするのではなく、回数の検証で失敗するようにする。
            if (seen.length <= 6) setStatus({ ...next });
          }}
        />
      </I18nProvider>
    );
  }

  await act(async () => {
    root.render(<Host />);
  });

  // Re-emitting on callback identity alone would loop without bound: the host
  // stores the status in state and therefore re-renders with a new closure.
  // コールバックの同一性だけを理由に再通知すると際限なくループする: ホストは状態を
  // state に保存するので、新しいクロージャを伴って再レンダリングされるからだ。
  expect(seen.length).toBeLessThan(5);
  expect(
    container.querySelector('[data-managed-archived-count]')?.textContent,
  ).toBe('1');
  expect(seen.at(-1)).toEqual({ count: 1, loading: false, error: false });
});

// 【補足】一覧の読み込みが完了した後で onStatusChange が初めて渡された場合でも、確定済みの状態を 1 回届けることを検証。
it('delivers the settled status to a callback supplied after the list settled', async () => {
  listSessions.mockResolvedValue({ sessions: [summary('a')] });
  const late = vi.fn();
  const tree = (
    onStatusChange?: (status: {
      count: number;
      loading: boolean;
      error: boolean;
    }) => void,
  ) => (
    <I18nProvider language="en">
      <ManagedArchivedSessions
        provider={provider}
        clientId="client-archive"
        active={false}
        onSelectSession={onSelectSession}
        renderSessionActions={(session) => <span>{session.sessionId}</span>}
        onSessionsChange={onSessionsChange}
        onStatusChange={onStatusChange}
      />
    </I18nProvider>
  );

  await act(async () => root.render(tree(undefined)));
  expect(container.textContent).toContain('Archive a');
  expect(late).not.toHaveBeenCalled();

  // A host that only learns the count after mounting supplies the callback
  // later; the settled list will not change again, so this transition is the
  // only chance to deliver it.
  // マウント後に件数を知りたくなったホストは、コールバックを後から渡す。確定した一覧は
  // もう変化しないので、この切り替わりのタイミングが通知を届ける唯一の機会になる。
  await act(async () => root.render(tree(late)));
  expect(late).toHaveBeenCalledTimes(1);
  expect(late).toHaveBeenCalledWith({ count: 1, loading: false, error: false });
});
