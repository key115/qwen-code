// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedTurnCancelOperation,
} from './managed-agent-provider';
import {
  useManagedTurnCancel,
  type ManagedTurnCancelObserver,
} from './use-managed-turn-cancel';

// 【補足】このファイルの役割: ./use-managed-turn-cancel.ts の useManagedTurnCancel フック（実行中ターンの
// 停止要求）を jsdom 上で検証する。停止はサーバー側の非同期オペレーションなので、
// 1. 冪等キー付きの意図を sessionStorage に保存してから provider.cancel を送り operationId を得る。
// 2. provider.queryCancelOperation を 5 秒間隔で照会し、completed / failed / recovery_blocked まで見届ける。
// という流れの各分岐（リロード後の再開、応答喪失時の再送、後続ターンの出現、失敗後の再要求、
// オブザーバー通知の順序）をテストする。実際の呼び出し元は ManagedSessionsPage.tsx の停止ボタン。
describe('useManagedTurnCancel', () => {
  let root: Root;
  let provider: ManagedAgentProvider;
  let summary: ManagedAgentSessionSummary;
  let current: ReturnType<typeof useManagedTurnCancel>;
  let refresh: ReturnType<typeof vi.fn>;
  let interactive: boolean;
  let observer: ManagedTurnCancelObserver | undefined;
  // 【補足】フックが使う sessionStorage のキーと、サーバーが返す「実行中（running）」のキャンセル操作の雛形。
  const key = 'qwen-managed-turn-cancel:["tenant:actor","s1"]';
  const operation: ManagedTurnCancelOperation = {
    operationId: 'op1',
    sessionId: 's1',
    type: 'cancel',
    status: 'running',
    admissionStage: 'java_durable',
    deliveryState: 'leased',
    replayed: false,
  };
  // 【補足】フックの戻り値を current に退避する検証用コンポーネント。summary（セッション概要）、
  // interactive（操作可能か）、refresh（概要の再取得）、observer（進行通知）は変数経由で差し替える。
  function Probe() {
    current = useManagedTurnCancel(
      provider,
      'client',
      's1',
      summary,
      interactive,
      refresh,
      observer,
    );
    return null;
  }
  // 【補足】StrictMode で描画する。開発モードでは effect が「実行→クリーンアップ→再実行」と 2 回走るため、
  // 二重送信や照会ループの重複が起きないことも同時に確かめられる。tick はポーリング 1 周期（5 秒）を進める。
  const render = () =>
    act(async () => {
      root.render(
        <StrictMode>
          <Probe />
        </StrictMode>,
      );
    });
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
  // 【補足】既定ではターン t1 がキャンセル中（phase: 'cancelling'）で、cancel は op1 を受理、
  // queryCancelOperation は running を返す状態から始める。
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    observer = undefined;
    interactive = true;
    summary = {
      sessionId: 's1',
      title: '',
      activeTurnId: 't1',
      phase: 'cancelling',
      createdAt: 1,
      admittedAt: 1,
      updatedAt: 2,
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: {
        canSend: false,
        canCancel: true,
      },
    };
    refresh = vi.fn().mockImplementation(async () => summary);
    provider = {
      storageKey: 'tenant:actor',
      cancel: vi.fn().mockResolvedValue({
        sessionId: 's1',
        turnId: 't1',
        operationId: 'op1',
      }),
      queryCancelOperation: vi.fn().mockResolvedValue(operation),
    } as unknown as ManagedAgentProvider;
    root = createRoot(document.createElement('div'));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】送信時点で冪等キーが保存済みであること（保存→送信の順序）、送信オプションに admissionProfile を
  // 含めないことを確認する。受理（ACK）だけでは完了とみなさず、照会で completed になって初めて pending を解除し、
  // 保存データを消す。cancel は 1 回しか送らない。
  it('persists before submit and waits beyond ACK until the original durable cancellation completes', async () => {
    vi.mocked(provider.cancel).mockImplementation(
      async (_session, _turn, options) => {
        expect(sessionStorage.getItem(key)).toContain(options.idempotencyKey);
        expect(options).not.toHaveProperty('admissionProfile');
        return { sessionId: 's1', turnId: 't1', operationId: 'op1' };
      },
    );
    await render();
    await act(async () => {
      await current.request();
    });
    expect(current.pending).toBe(true);
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      status: 'completed',
    });
    await tick();
    expect(current.pending).toBe(false);
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(provider.cancel).toHaveBeenCalledTimes(1);
  });

  // 【補足】元の停止操作が完了した後に新しいターン t2 が始まった場合、元の意図は片付けられ、
  // t2 に対して新しい冪等キーで改めて停止要求を出せることを確認する。
  it('retires a completed original operation after a later Turn appears and can stop that later Turn', async () => {
    await render();
    await act(async () => {
      await current.request();
    });
    summary = { ...summary, activeTurnId: 't2', phase: 'agent_running' };
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      status: 'completed',
    });
    await render();
    await tick();
    expect(current.pending).toBe(false);
    vi.mocked(provider.cancel).mockResolvedValue({
      sessionId: 's1',
      turnId: 't2',
      operationId: 'op2',
    });
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      operationId: 'op2',
    });
    await act(async () => {
      await current.request();
    });
    expect(current.pending).toBe(true);
    expect(JSON.parse(sessionStorage.getItem(key)!).operationId).toBe('op2');
    expect(vi.mocked(provider.cancel).mock.calls[1][1]).toBe('t2');
    expect(vi.mocked(provider.cancel).mock.calls[1][2].idempotencyKey).not.toBe(
      vi.mocked(provider.cancel).mock.calls[0][2].idempotencyKey,
    );
  });

  // 【補足】リロード後、保存データに operationId があれば cancel を送り直さず、照会だけで追跡を再開する。
  it('resumes the original operation after refresh without posting another cancellation', async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        sessionId: 's1',
        turnId: 't1',
        idempotencyKey: 'original',
        operationId: 'op1',
      }),
    );
    await render();
    expect(provider.cancel).not.toHaveBeenCalled();
    expect(provider.queryCancelOperation).toHaveBeenCalledWith(
      's1',
      'op1',
      expect.anything(),
    );
    expect(current.pending).toBe(true);
  });

  // 【補足】cancel の応答が失われた（受理されたか不明）場合、次の周期で同じ冪等キー・元のターン t1 に対して再送する。
  // 途中で新しいターン t2 が見えても、対象を t2 にすり替えない（別ターンを誤って止めないため）。
  it('retries a lost reply with the same key and original Turn even after a newer Turn appears', async () => {
    vi.mocked(provider.cancel).mockRejectedValueOnce(
      new Error('connection lost'),
    );
    await render();
    await act(async () => {
      await current.request();
    });
    const original = vi.mocked(provider.cancel).mock.calls[0];
    summary = { ...summary, activeTurnId: 't2' };
    await render();
    await tick();
    const retried = vi.mocked(provider.cancel).mock.calls[1];
    expect(retried[1]).toBe('t1');
    expect(retried[2].idempotencyKey).toBe(original[2].idempotencyKey);
    expect(current.pending).toBe(true);
  });

  // 【補足】受理済みの操作（op1）がまだ running なら、後続ターンが見えても pending を維持し再送もしない。
  it('keeps the original durable operation pending when a later Turn is visible', async () => {
    await render();
    await act(async () => {
      await current.request();
    });
    summary = {
      ...summary,
      activeTurnId: 't2',
      phase: 'agent_running',
      updatedAt: 3,
    };
    await render();
    await tick();
    expect(current.pending).toBe(true);
    expect(provider.cancel).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(key)!).operationId).toBe('op1');
  });

  // 【補足】操作が recovery_blocked（復旧不能で結果未確定）の場合、セッション概要が cancelled や
  // recovery.ready に見えても「停止成功」とは扱わず、unconfirmed のまま保存データを残す。
  it('does not retire a blocked cancellation from a terminal summary or ready recovery', async () => {
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      status: 'recovery_blocked',
      failureCode: 'cancel_unconfirmed',
    });
    await render();
    await act(async () => {
      await current.request();
    });
    summary = {
      ...summary,
      phase: 'cancelled',
      recovery: {
        state: 'ready',
        reasonCode: 'ready',
        turnId: 't1',
        nextTurnAllowed: true,
        actions: { recheck: false, cancel: false, continueInNewSession: true },
      },
    };
    await render();
    await tick();
    expect(current.pending).toBe(true);
    expect(current.status).toBe('unconfirmed');
    expect(provider.cancel).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(key)!).operationId).toBe('op1');
  });

  // 【補足】操作が failed（turn_already_settled）なら pending を解除してエラーを表示し、保存データを消す。
  // その後ユーザーが再度停止を押せば、新しいターン t2 に対する要求として受け付ける（エラー表示も消える）。
  it('reports the original operation failure and permits a new explicit cancellation', async () => {
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      status: 'failed',
      failureCode: 'turn_already_settled',
    });
    await render();
    await act(async () => {
      await current.request();
    });
    expect(current.pending).toBe(false);
    expect(current.status).toBe('failed');
    expect(current.error).toBe('turn_already_settled');
    expect(sessionStorage.getItem(key)).toBeNull();
    summary = { ...summary, activeTurnId: 't2', phase: 'agent_running' };
    vi.mocked(provider.cancel).mockResolvedValue({
      sessionId: 's1',
      turnId: 't2',
      operationId: 'op2',
    });
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      operationId: 'op2',
    });
    await render();
    await act(async () => {
      await current.request();
    });
    expect(current.status).toBe('stopping');
    expect(current.error).toBeUndefined();
    expect(current.pending).toBe(true);
    expect(vi.mocked(provider.cancel).mock.calls[1][1]).toBe('t2');
  });

  // 【補足】照会結果の sessionId が別セッション（'other'）なら証拠として採用せず unconfirmed にする。
  // また interactive=false（操作不可）になったら照会ポーリングを止める。
  it('pauses polling when inactive and never treats foreign operation evidence as cancellation', async () => {
    await render();
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      sessionId: 'other',
    });
    await act(async () => {
      await current.request();
    });
    expect(current.status).toBe('unconfirmed');
    expect(current.pending).toBe(true);
    interactive = false;
    await render();
    const count = vi.mocked(provider.queryCancelOperation).mock.calls.length;
    await tick();
    expect(provider.queryCancelOperation).toHaveBeenCalledTimes(count);
  });

  // 【補足】オブザーバーには「受理」（onAccepted: operationId 取得時）と「決着」（onSettlement: completed 時）が
  // 別々に、この順序で通知されることを invocationCallOrder（呼び出し順の通し番号）で確認する。
  it('observes the accepted receipt and the terminal cancellation separately', async () => {
    const onAccepted = vi.fn();
    const onSettlement = vi.fn();
    const onError = vi.fn();
    observer = { onAccepted, onSettlement, onError };
    vi.mocked(provider.queryCancelOperation).mockResolvedValue(operation);
    await render();
    await act(async () => {
      await current.request();
    });
    expect(onAccepted).toHaveBeenCalledWith({
      sessionId: 's1',
      turnId: 't1',
      operationId: 'op1',
    });
    expect(onSettlement).not.toHaveBeenCalled();
    vi.mocked(provider.queryCancelOperation).mockResolvedValue({
      ...operation,
      status: 'completed',
    });
    await tick();
    expect(onSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        operationId: 'op1',
        status: 'completed',
        type: 'cancel',
      }),
    );
    expect(onAccepted.mock.invocationCallOrder[0]).toBeLessThan(
      onSettlement.mock.invocationCallOrder[0],
    );
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】照会が例外で失敗したら onError にその例外を渡すだけで、勝手に決着（onSettlement）を作らず unconfirmed にする。
  it('reports the original query error without inventing a terminal outcome', async () => {
    const onAccepted = vi.fn();
    const onSettlement = vi.fn();
    const onError = vi.fn();
    observer = { onAccepted, onSettlement, onError };
    const failure = new Error('operation query failed');
    vi.mocked(provider.queryCancelOperation).mockRejectedValue(failure);
    await render();
    await act(async () => {
      await current.request();
    });
    expect(onAccepted).toHaveBeenCalledWith({
      sessionId: 's1',
      turnId: 't1',
      operationId: 'op1',
    });
    expect(onSettlement).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(failure);
    expect(current.status).toBe('unconfirmed');
  });
});
