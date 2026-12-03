// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DaemonHttpError, type DaemonClient } from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from '../daemon/session/types';
import { useCapacityRecovery } from './useCapacityRecovery';
// 【補足】このファイルの役割: hooks/useCapacityRecovery.ts（daemon の ACP 子プロセス数が上限に達したとき、
// 他ワークスペースのランタイムを止めて元の操作を再開する「容量回復ダイアログ」の intent を管理するフック）
// の単体テスト。jsdom 上で小さな Harness コンポーネントにフックを載せ、戻り値 current を直接観察する。
// 検証の焦点は「古い daemon クライアント由来の intent を無効化すること」「機能フラグが後から届いた場合の再提案」
// 「別 intent が開いている間に拒否された回復を再表示しないこと」の 3 点。
// IS_REACT_ACT_ENVIRONMENT を true にすると、React が act() 外の更新を警告する「テスト環境モード」になる。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLElement;
// 【補足】各テスト後にアンマウントと DOM 片付けを行い、テスト間で React ルートが残らないようにする。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});
// 【補足】接続先 daemon（client）が A→B→A と切り替わるケース。
// 1. client A の render で取得した offer（offerFromA）で容量エラーを提案 → intent が開く（client は A）。
// 2. intent が開いている間の 2 件目の offer は false（同時に開く intent は 1 つだけ）で、既存 intent は変わらない。
// 3. client B に切り替わると、A 世代で作った intent の isCurrent() は false になる。
// 4. 古い offerFromA を呼んでも false（render 時の所有者トークンが古い）。dismiss で閉じる。
// 5. 再び client A に戻しても、owner は新しいオブジェクトに差し替わっているため古い offerFromA は false のまま。
// 遅れて届いた古い daemon のエラーで、現在の daemon に対し誤った停止/再開操作を行わないことを保証する。
it('rejects a late capacity error from a previous daemon and invalidates its existing choice', () => {
  const clientA = {} as DaemonClient;
  const clientB = {} as DaemonClient;
  const connection: DaemonConnectionState = { status: 'error' };
  const actions = { loadSession: vi.fn(), resumeSession: vi.fn() };
  let current!: ReturnType<typeof useCapacityRecovery>;
  function Harness({ client }: { client: DaemonClient }) {
    current = useCapacityRecovery(
      client,
      ['workspace_runtime_stop'],
      connection,
      actions,
    );
    return null;
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Harness client={clientA} />));
  const offerFromA = current.offer;
  const error = new DaemonHttpError(
    503,
    { code: 'acp_child_capacity_exhausted' },
    'full',
  );
  const intent = { isCurrent: () => true, resume: vi.fn() };
  act(() => {
    expect(offerFromA(error, intent)).toBe(true);
  });
  expect(current.intent?.client).toBe(clientA);
  // 【補足】intent が開いている状態での 2 件目（別 cwd からの要求）は拒否される。
  act(() => {
    expect(
      current.offer(error, {
        isCurrent: () => true,
        resume: vi.fn(),
        requesterCwd: '/other',
      }),
    ).toBe(false);
  });
  expect(current.intent?.resume).toBe(intent.resume);
  // 【補足】client を B に切り替える → A 世代の intent は無効になる。
  act(() => root.render(<Harness client={clientB} />));
  expect(current.intent?.isCurrent()).toBe(false);
  act(() => {
    expect(offerFromA(error, intent)).toBe(false);
    current.dismiss();
  });
  // 【補足】同じ client A に戻っても、最初の世代の offerFromA は復活しない（オブジェクト参照で世代を区別しているため）。
  act(() => root.render(<Harness client={clientA} />));
  act(() => {
    expect(offerFromA(error, intent)).toBe(false);
  });
  expect(current.intent).toBeUndefined();
  expect(intent.resume).not.toHaveBeenCalled();
});

// 【補足】接続状態に容量エラー（capacityRecovery）が既に載っているが、daemon の機能一覧（features）が
// まだ届いていないケース。最初は workspace_runtime_stop 非対応なので intent は開かず、
// その拒否は「処理済み」として記録されない（再試行可能）。features が届いた次の render で自動的に提案される。
// また提案時点では loadSession を勝手に呼ばない（ユーザーがダイアログで選ぶまで再開しない）ことも確認する。
it('offers a pending restore when stop capabilities arrive after the capacity error', () => {
  const client = {} as DaemonClient;
  const connection: DaemonConnectionState = {
    status: 'error',
    capacityRecovery: {
      error: new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'full',
      ),
      sessionId: 'saved',
      mode: 'load',
    },
  };
  const actions = { loadSession: vi.fn(), resumeSession: vi.fn() };
  let current!: ReturnType<typeof useCapacityRecovery>;
  function Harness({ features }: { features?: string[] }) {
    current = useCapacityRecovery(client, features, connection, actions);
    return null;
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<Harness />));
  expect(current.intent).toBeUndefined();
  act(() => root.render(<Harness features={['workspace_runtime_stop']} />));
  expect(current.intent?.client).toBe(client);
  expect(current.intent?.isCurrent()).toBe(true);
  expect(actions.loadSession).not.toHaveBeenCalled();
});

// 【補足】回復 A のダイアログが開いている間に回復 B が届くケース。B は拒否され、かつ「処理済み」として記録される。
// その後 A を resume → dismiss しても、B のためにダイアログが再び開かないこと（Cancel で無限に開き直すバグの回帰防止）を検証する。
it('does not re-open the chooser for a recovery rejected while another intent was open', () => {
  const client = {} as DaemonClient;
  const recoveryFor = (sessionId: string) => ({
    error: new DaemonHttpError(
      503,
      { code: 'acp_child_capacity_exhausted' },
      'full',
    ),
    sessionId,
    mode: 'load' as const,
  });
  const recoveryA = recoveryFor('session-a');
  const recoveryB = recoveryFor('session-b');
  const actions = { loadSession: vi.fn(), resumeSession: vi.fn() };
  let current!: ReturnType<typeof useCapacityRecovery>;
  function Harness({ connection }: { connection: DaemonConnectionState }) {
    current = useCapacityRecovery(
      client,
      ['workspace_runtime_stop'],
      connection,
      actions,
    );
    return null;
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <Harness connection={{ status: 'error', capacityRecovery: recoveryA }} />,
    ),
  );
  expect(current.intent).toBeDefined();
  // A second capacity error arrives while A's chooser is open: its offer is
  // rejected, and per the design it is reported as a normal error rather
  // than queued behind the existing chooser.
  // 2 件目の容量エラーが A の選択ダイアログ表示中に届く。その提案は拒否され、
  // 設計上、既存ダイアログの後ろに順番待ちさせるのではなく通常のエラーとして扱われる。
  act(() =>
    root.render(
      <Harness connection={{ status: 'error', capacityRecovery: recoveryB }} />,
    ),
  );
  void current.intent?.resume();
  expect(actions.loadSession).toHaveBeenCalledWith(
    'session-a',
    expect.anything(),
  );
  // Dismissing A must not immediately re-open the chooser for the same
  // pending capacity condition.
  // A を閉じた直後に、同じ保留中の容量エラー状態のためにダイアログが再び開いてはならない。
  act(() => current.dismiss());
  expect(current.intent).toBeUndefined();
  expect(actions.loadSession).toHaveBeenCalledTimes(1);
});
