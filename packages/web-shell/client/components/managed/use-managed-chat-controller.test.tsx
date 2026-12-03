// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { cleanupReact, flushReact } from '../../test/reactHarness';
import type { SessionChatController } from '../../chat-core/contract';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { javaSessionPayload } from './managed-agent-sse.test-fixtures';
import type {
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { pendingQuestion } from './managed-question.test-fixtures';
import {
  useManagedChatController,
  useManagedChatControllerFromState,
} from './use-managed-chat-controller';
import { useManagedSession } from './use-managed-session';
import { useManagedActions } from './use-managed-actions';
import {
  useManagedTurnCancel,
  type ManagedTurnCancelObserver,
} from './use-managed-turn-cancel';
import { useMemo, useRef } from 'react';

// 【補足】このファイルの役割: use-managed-chat-controller.ts のテスト。
// useManagedChatController / useManagedChatControllerFromState は、Managed セッション用の各フック
// （useManagedSession: イベント購読、useManagedActions: 承認・質問、useManagedTurnCancel: ターン取り消し）を、
// チャット画面共通のインターフェース SessionChatController（chat-core/contract.ts）に束ねる。
// 主な検証観点:
// - submit / cancel / respondApproval / respondQuestion の結果（admission: accepted / rejected / unknown、
//   outcome: established / unsettled など）の分類と、operations（操作の進行状況一覧）の状態遷移
// - 後から届く確定（settlement）イベントを正しい操作だけに結びつけ、古いターンや別 owner の結果で偽装しないこと
// - セッション・クライアント切り替え（owner の変更）時に古い非同期結果を破棄すること
// - トランスクリプトの初期読み込み・過去ページ読み込み（loadOlder）を新しいターンの確定と誤認しないこと
// StrictMode で描画しているため、エフェクトの二重実行（開発モードの挙動）にも耐えることを同時に確認している。

// 【補足】外部から resolve / reject できる Promise を作るヘルパー（非同期処理を任意の時点で完了させるため）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】ターン turn-1 を実行中（agent_running）で、送信・取り消し・承認がすべて可能なセッション概要を作る。
function summary(sessionId: string): ManagedAgentSessionSummary {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    activeTurnId: 'turn-1',
    phase: 'agent_running',
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      canSend: true,
      canCancel: true,
      actions: true,
    },
  };
}

// 【補足】テスト用イベントを作る。data にはテキストと承認 ID の両方を入れてあり、
// assistant_delta でも action_updated でも同じヘルパーで使えるようにしている。
function event(
  id: number,
  sessionId: string,
  type: ManagedAgentSessionEvent['type'] = 'assistant_delta',
): ManagedAgentSessionEvent {
  return {
    id,
    at: id,
    type,
    sessionId,
    turnId: 'turn-1',
    data: {
      text: `message-${id}`,
      actionId: 'tool_approval_question',
      state: 'requested',
    },
  };
}

// 【補足】サーバーのイベントストリーム（SSE）を模したテスト用フィード。
// subscribe は非同期ジェネレーター（async function*、Java の Iterator を非同期にしたようなもの）で、
// push() で 1 件ずつイベントを流し込むまで待機する。AbortSignal が中断されたら終了する。
// これにより「いつ、どのイベントが届くか」をテストから正確に制御できる。
function stream() {
  let id = 0;
  const next = new Map<number, (value: ManagedAgentSessionEvent) => void>();
  return {
    async *subscribe(
      signal: AbortSignal,
    ): AsyncGenerator<ManagedAgentSessionEvent> {
      for (;;) {
        if (signal.aborted) return;
        const release = deferred<ManagedAgentSessionEvent | undefined>();
        next.set(id, (value) => release.resolve(value));
        const stop = () => release.resolve(undefined);
        signal.addEventListener('abort', stop, { once: true });
        const received = await release.promise;
        signal.removeEventListener('abort', stop);
        if (received === undefined || signal.aborted) return;
        yield received;
        id++;
      }
    },
    push(value: ManagedAgentSessionEvent) {
      const slot = next.get(id);
      expect(slot).toBeDefined();
      slot!(value);
      next.delete(id);
    },
  };
}

describe('useManagedChatController', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    cleanupReact();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  // 【補足】必要な API だけを持つモック provider を作り、useManagedChatController を StrictMode +
  // I18nProvider 内でマウントするヘルパー。戻り値の controller は最新のコントローラーを返すゲッター、
  // emit はストリームへのイベント投入、setPending は listPending が返す保留アクションの差し替え。
  // respond モックは既定で onAccepted（受理）→ onSettlement（完了）を即座に通知する。
  function mount(
    initial: {
      clientId?: string;
      sessionId?: string;
      pending?: readonly ManagedAgentPendingAction[];
    } = {},
  ) {
    const feed = stream();
    let pending = initial.pending ?? [];
    const getSession = vi.fn(async (id: string) => summary(id));
    const submitPrompt = vi.fn<ManagedAgentProvider['submitPrompt']>(
      async (sessionId) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      }),
    );
    const respond = vi.fn<
      NonNullable<ManagedAgentProvider['actions']>['respond']
    >(async (action, _response, options) => {
      options.onAccepted?.({
        operationId: 'answer-1',
        sessionId: action.sessionId,
      });
      options.onSettlement?.({
        operationId: 'answer-1',
        sessionId: action.sessionId,
        status: 'completed',
      });
    });
    const provider = {
      storageKey: 'fixture:client',
      getSession,
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          feed.subscribe(options.signal),
      ),
      submitPrompt,
      cancel: vi.fn(async (sessionId: string, turnId: string) => ({
        sessionId,
        turnId,
        operationId: 'cancel-1',
      })),
      queryCancelOperation: vi.fn(async (sessionId: string) => ({
        sessionId,
        operationId: 'cancel-1',
        type: 'cancel',
        status: 'completed',
        admissionStage: 'java_durable',
        deliveryState: 'confirmed',
        replayed: false,
      })),
      actions: {
        listPending: vi.fn(async (sessionId: string) =>
          pending.filter((action) => action.sessionId === sessionId),
        ),
        get respond() {
          return respond;
        },
      },
    } as unknown as ManagedAgentProvider;
    let controller: SessionChatController | undefined;
    let props = {
      provider,
      clientId: initial.clientId ?? 'client-1',
      sessionId: initial.sessionId ?? 'session-1',
    };
    function Probe(current: typeof props) {
      controller = useManagedChatController(current);
      return null;
    }
    root = createRoot(document.createElement('div'));
    const render = (next: Partial<typeof props> = {}) => {
      props = { ...props, ...next };
      return act(async () => {
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <Probe {...props} />
            </I18nProvider>
          </StrictMode>,
        );
        await Promise.resolve();
      });
    };
    return {
      provider,
      submitPrompt,
      get controller() {
        return controller;
      },
      render,
      emit: feed.push,
      get pending() {
        return pending;
      },
      setPending(next: readonly ManagedAgentPendingAction[]) {
        pending = next;
      },
    };
  }

  // 【補足】通常の更新（イベント受信）ではコントローラーオブジェクトが作り直されないこと、
  // 保留中の質問が有効期限だけ変わった場合は request オブジェクトの同一性（参照）が保たれることを検証する。
  // 参照が変わると UI 側で質問フォームが再生成され、入力中の内容が失われるため。
  it('keeps one controller across ordinary updates and preserves question identity for expiry-only changes', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    const controller = h.controller!;
    expect(h.controller!.pendingQuestions).toHaveLength(1);
    const rawInput = h.controller!.pendingQuestions[0]!.request.rawInput;
    const request = h.controller!.pendingQuestions[0]!.request;

    h.setPending([{ ...action, expiresAt: action.expiresAt + 60_000 }]);
    await act(async () => h.emit(event(2, action.sessionId, 'action_updated')));
    await flushReact();
    expect(h.controller).toBe(controller);
    expect(h.controller!.pendingQuestions[0]!.request.rawInput).toBe(rawInput);
    expect(h.controller!.pendingQuestions[0]!.request).toBe(request);
  });

  // 【補足】送信時にテキスト・添付ファイル・画像が Managed API の入力形式（input_text / input_file /
  // input_image）に変換され、冪等キーが `managed_` で始まることを検証する。
  // また受理応答の前に届いた completed イベントでは操作を確定させず（pending のまま）、
  // 受理後に accepted / established となり、概要が再取得されることを確認する。
  it('binds a pre-admission turn result to the matching pending submission and encodes attachments', async () => {
    const h = mount();
    await h.render();
    const controller = h.controller!;
    await flushReact();
    const submission = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.submitPrompt).mockReturnValue(submission.promise);
    const png = btoa('\x89PNG\r\n\x1a\n');
    const promise = controller.submit({
      text: 'Review',
      images: [{ data: png, media_type: 'image/png' }],
      files: [
        {
          name: 'notes.md',
          media_type: 'text/markdown',
          data: Object.assign(new Blob(['notes'], { type: 'text/markdown' }), {
            arrayBuffer: async () => new TextEncoder().encode('notes').buffer,
          }),
        },
      ],
    });
    await flushReact();
    expect(h.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.submitPrompt.mock.calls[0]?.[1]).toEqual({
      text: 'Review',
      input: [
        { type: 'input_text', text: 'Review' },
        {
          type: 'input_file',
          name: 'notes.md',
          mime_type: 'text/markdown',
          text: 'notes',
        },
        { type: 'input_image', mime_type: 'image/png', data: png },
      ],
    });
    expect(h.submitPrompt.mock.calls[0]?.[2].idempotencyKey).toMatch(
      /^managed_/,
    );

    await act(async () => h.emit(event(2, 'session-1', 'completed')));
    await flushReact();
    expect(controller.operations[0]?.state).toBe('pending');
    submission.resolve({
      sessionId: 'session-1',
      turnId: 'turn-1',
      operationId: 'prompt-1',
    });
    const result = await promise;
    expect(result).toEqual({
      admission: 'accepted',
      outcome: 'established',
      target: { sessionId: 'session-1' },
    });
    expect(
      vi.mocked(h.provider.getSession).mock.calls.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it.each([409, 503])(
    // 【補足】送信失敗の分類: 409（競合）はサーバーが明確に拒否したので rejected、
    // 503（一時的に利用不可）は受理されたか不明なので unknown になることを検証する。
    'classifies submit transport failures as unaccepted or unknown (%s)',
    async (status) => {
      const h = mount();
      await h.render();
      await flushReact();
      vi.mocked(h.provider.submitPrompt).mockRejectedValue(
        Object.assign(new Error(`status ${status}`), { status }),
      );
      const result = await h.controller!.submit({ text: 'uncertain' });
      expect(result.admission).toBe(status === 409 ? 'rejected' : 'unknown');
      expect(h.controller!.operations).toEqual([]);
    },
  );

  // 【補足】受理後の概要再取得が失敗しても送信結果は accepted のままで、操作は running になり、
  // 未処理の Promise 拒否（unhandledRejection）が発生しないことを検証する。
  it('keeps admission accepted and leaks no unhandled rejection when the post-admission summary refresh fails', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const reads = vi.mocked(h.provider.getSession).mock.calls.length;
    vi.mocked(h.provider.getSession).mockRejectedValueOnce(
      Object.assign(new Error('refresh blip'), { status: 503 }),
    );
    // web-shell ignores unhandled errors off Linux, so pin the absence here.
    // web-shell は Linux 以外では未処理エラーを無視するので、ここで「発生しないこと」を明示的に固定する。
    const unhandled: unknown[] = [];
    const capture = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', capture);
    try {
      const result = await h.controller!.submit({ text: 'refresh blip' });
      await flushReact();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result.admission).toBe('accepted');
      expect(h.controller!.operations[0]?.state).toBe('running');
      expect(
        vi.mocked(h.provider.getSession).mock.calls.length,
      ).toBeGreaterThan(reads);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', capture);
    }
  });

  // 【補足】受理後の概要再取得の途中でセッションを切り替えても、送信結果は accepted で、
  // 未処理の Promise 拒否が漏れないことを検証する。
  it('swallows the post-admission refresh rejection when the owner switches mid-refresh', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const refresh = deferred<ManagedAgentSessionSummary>();
    vi.mocked(h.provider.getSession).mockReturnValueOnce(refresh.promise);
    const unhandled: unknown[] = [];
    const capture = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', capture);
    try {
      const submission = h.controller!.submit({ text: 'switch mid-refresh' });
      await flushReact();
      await h.render({ sessionId: 'other' });
      refresh.resolve(summary('session-1'));
      const result = await submission;
      await flushReact();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result.admission).toBe('accepted');
      expect(h.controller!.sessionId).toBe('other');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', capture);
    }
  });

  // 【補足】質問への回答で、選択肢 ID と自由記述テキストが構造を保ったまま送られること（空の value は送らない）、
  // 冪等キーが `question:` で始まること、受理直後は unsettled で、後から failed の確定が届いたら
  // 操作が failed になる（provider の Promise が成功で終わっても成功扱いにしない）ことを検証する。
  it('preserves structured question fields and keeps late operation failure distinct from fulfilment', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    const finish = deferred<void>();
    let options:
      | Parameters<NonNullable<ManagedAgentProvider['actions']>['respond']>[2]
      | undefined;
    vi.mocked(h.provider.actions!.respond).mockImplementation(
      async (_action, _answers, command) => {
        options = command;
        command.onAccepted?.({
          operationId: 'answer-1',
          sessionId: action.sessionId,
        });
        await finish.promise;
      },
    );
    const promise = h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o2'] },
      {
        questionId: 'q2',
        value: '',
        optionIds: ['q2o1'],
        text: 'Separate text, kept',
      },
    ]);
    await flushReact();
    const accepted = await promise;
    expect(accepted.outcome).toBe('unsettled');
    expect(h.provider.actions!.respond).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: action.actionId }),
      {
        kind: 'question',
        answers: [
          { questionId: 'q1', optionIds: ['q1o2'] },
          {
            questionId: 'q2',
            optionIds: ['q2o1'],
            text: 'Separate text, kept',
          },
        ],
      },
      expect.objectContaining({
        clientId: 'client-1',
      }),
    );
    expect(options!.idempotencyKey).toMatch(/^question:/);
    await act(async () => {
      options!.onSettlement?.({
        operationId: 'answer-1',
        sessionId: action.sessionId,
        status: 'failed',
      });
      finish.resolve();
    });
    expect(h.controller!.operations[0]?.state).toBe('failed');
  });

  // 【補足】provider の respond が onAccepted を通知せずに正常終了しただけでは、受理を観測できていないので
  // accepted ではなく unknown と分類することを検証する。
  it('does not regard a fulfilled provider without observation as accepted', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    vi.mocked(h.provider.actions!.respond).mockResolvedValue(undefined);
    const result = await h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o2'] },
      { questionId: 'q2', value: '', optionIds: ['q2o1'] },
    ]);
    expect(result.admission).toBe('unknown');
  });

  // 【補足】取り消しは現在のターン（turn-1）を対象に送られ、受理後の照会（queryCancelOperation）で
  // completed なら操作が established になることを検証する。
  it('captures cancellation for the original turn and preserves native terminal outcomes', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const result = await act(async () => h.controller!.cancel());
    await flushReact();
    expect(result.admission).toBe('accepted');
    expect(result.outcome).toBe('unsettled');
    expect(h.controller!.operations.at(-1)?.state).toBe('established');
    expect(h.provider.cancel).toHaveBeenCalledWith(
      'session-1',
      'turn-1',
      expect.objectContaining({ clientId: 'client-1' }),
    );
  });

  // 【補足】取り消し操作の状態が recovery_blocked（回復待ち）なら、完了（established）ではなく
  // 未決着（unsettled）として表すことを検証する。
  it('maps cancel recovery_blocked to unsettled rather than established', async () => {
    const h = mount();
    vi.mocked(h.provider.cancel).mockResolvedValue({
      sessionId: 'session-1',
      turnId: 'turn-1',
      operationId: 'cancel-blocked',
    });
    vi.mocked(h.provider.queryCancelOperation).mockResolvedValue({
      sessionId: 'session-1',
      operationId: 'cancel-blocked',
      type: 'cancel',
      status: 'recovery_blocked',
      admissionStage: 'java_durable',
      deliveryState: 'confirmed',
      replayed: false,
    });
    await h.render();
    await flushReact();
    const blocked = await act(async () => h.controller!.cancel());
    await flushReact();
    expect(blocked.admission).toBe('accepted');
    expect(h.controller!.operations).toEqual([
      expect.objectContaining({
        kind: 'cancel',
        state: 'unsettled',
      }),
    ]);
  });

  // 【補足】セッションやクライアントが変わるとコントローラーが作り直されること、
  // 切り替え前の回答の確定通知が遅れて届いても新しいコントローラーの operations に混入しないことを検証する。
  it('separates owners and discards late responses after an owner switch', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    const original = h.controller!;
    const settle = deferred<void>();
    let lateObserver:
      | ((value: {
          operationId: string;
          sessionId: string;
          status: 'completed';
        }) => void)
      | undefined;
    vi.mocked(h.provider.actions!.respond).mockImplementation(
      async (_action, _answers, command) => {
        lateObserver = command.onSettlement;
        command.onAccepted?.({
          operationId: 'answer-1',
          sessionId: action.sessionId,
        });
        await settle.promise;
      },
    );
    await h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o2'] },
      { questionId: 'q2', value: '', optionIds: ['q2o1'] },
    ]);
    await h.render({ sessionId: 'other' });
    await flushReact();
    expect(h.controller).not.toBe(original);
    expect(h.controller!.sessionId).toBe('other');
    lateObserver?.({
      operationId: 'answer-1',
      sessionId: 'session-1',
      status: 'completed',
    });
    settle.resolve();
    expect(h.controller!.operations).toEqual([]);

    const second = h.controller;
    await h.render({ clientId: 'client-other' });
    expect(h.controller).not.toBe(second);
  });

  // 【補足】概要の capabilities で送信・取り消しが禁止されていれば、API を呼ばずに rejected を返すことを検証する。
  it('enforces canSend and canCancel without dispatching disabled commands', async () => {
    const h = mount();
    vi.mocked(h.provider.getSession).mockResolvedValue({
      ...summary('session-1'),
      capabilities: { canSend: false, canCancel: false, actions: true },
    });
    await h.render();
    await flushReact();
    const submitResult = await h.controller!.submit({ text: 'denied' });
    expect(submitResult.admission).toBe('rejected');
    expect(h.submitPrompt).not.toHaveBeenCalled();

    const cancelResult = await h.controller!.cancel();
    expect(cancelResult.admission).toBe('rejected');
    expect(h.provider.cancel).not.toHaveBeenCalled();
  });

  // 【補足】PNG と宣言しているのに中身が PNG でない画像など、ローカルで不正と判定できる入力は送信前に拒否すること。
  it('rejects locally invalid input before dispatching submitPrompt', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const result = await h.controller!.submit({
      text: 'bad image',
      images: [{ data: btoa('not-a-png'), media_type: 'image/png' }],
    });
    expect(result.admission).toBe('rejected');
    expect(h.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】承認への回答が対象アクションの版（inputRevision / policyRevision）付きで、
  // 冪等キー「アクション ID:選択肢」（perm-1:deny）で送られること、受理直後は unsettled、
  // 確定通知で established になり保留アクション一覧が再読み込みされることを検証する。
  it('responds to pending approvals with the existing idempotency key and refreshes pending actions on completion', async () => {
    const approval: ManagedAgentPendingAction = {
      actionId: 'perm-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-1',
      toolName: 'write_file',
      inputRevision: 2,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: Date.now() + 600_000,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    const h = mount({ pending: [approval] });
    await h.render();
    await flushReact();
    const initialReads = vi.mocked(h.provider.actions!.listPending).mock.calls
      .length;
    const finish = deferred<void>();
    let observedCommand:
      | Parameters<NonNullable<ManagedAgentProvider['actions']>['respond']>[2]
      | undefined;
    vi.mocked(h.provider.actions!.respond).mockImplementation(
      async (_action, _response, command) => {
        observedCommand = command;
        command.onAccepted?.({
          operationId: 'op-approval-1',
          sessionId: approval.sessionId,
        });
        await finish.promise;
      },
    );
    const admitted = await h.controller!.respondApproval('perm-1', 'deny');
    expect(admitted).toEqual({
      admission: 'accepted',
      outcome: 'unsettled',
      target: { sessionId: 'session-1', requestId: 'perm-1' },
    });
    expect(h.provider.actions!.respond).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: 'perm-1',
        inputRevision: 2,
        policyRevision: 'hosted-tool-approval/1',
      }),
      'deny',
      expect.objectContaining({
        clientId: 'client-1',
        idempotencyKey: 'perm-1:deny',
      }),
    );
    h.setPending([]);
    await act(async () => {
      observedCommand!.onSettlement?.({
        operationId: 'op-approval-1',
        sessionId: approval.sessionId,
        status: 'completed',
      });
      finish.resolve();
    });
    await flushReact();
    expect(h.controller!.operations[0]?.state).toBe('established');
    expect(
      vi.mocked(h.provider.actions!.listPending).mock.calls.length,
    ).toBeGreaterThan(initialReads);
  });

  // 【補足】turn-1 の取り消しが照会中（running）のままターンが turn-2 に進んだ後、再度取り消しを押すと
  // turn-1 の取り消しの完了がポーリングで確認されるが、それを turn-2 の取り消しの受理と偽らない
  // （unknown を返し、新たな cancel API も呼ばない）ことを検証する。
  it('does not forge accepted admission for a new turn cancel from a prior turn cancel poll settlement', async () => {
    const h = mount();
    vi.mocked(h.provider.cancel).mockResolvedValueOnce({
      sessionId: 'session-1',
      turnId: 'turn-1',
      operationId: 'cancel-turn-1',
    });
    vi.mocked(h.provider.queryCancelOperation)
      .mockResolvedValueOnce({
        sessionId: 'session-1',
        operationId: 'cancel-turn-1',
        type: 'cancel',
        status: 'running',
        admissionStage: 'java_durable',
        deliveryState: 'leased',
        replayed: false,
      })
      .mockResolvedValueOnce({
        sessionId: 'session-1',
        operationId: 'cancel-turn-1',
        type: 'cancel',
        status: 'completed',
        admissionStage: 'java_durable',
        deliveryState: 'confirmed',
        replayed: false,
      });
    await h.render();
    await flushReact();

    const first = await act(async () => h.controller!.cancel());
    expect(first.admission).toBe('accepted');
    expect(h.controller!.operations[0]?.state).toBe('pending');

    // Summary moves to turn-2 while turn-1's cancel intent is still stored in
    // useManagedTurnCancel. Clicking cancel now polls cancel-turn-1 (which has
    // no turnId) and completes it — this must settle turn-1's operation only,
    // never forge accepted admission for turn-2.
    // turn-1 の取り消し意図が useManagedTurnCancel にまだ保存されている間に、概要が turn-2 へ進む。
    // ここで取り消しをクリックすると cancel-turn-1（turnId を持たない）を照会して完了させる。
    // これは turn-1 の操作だけを確定させるべきで、turn-2 の受理を偽造してはならない。
    vi.mocked(h.provider.getSession).mockResolvedValue({
      ...summary('session-1'),
      activeTurnId: 'turn-2',
    });
    await act(async () => h.emit(event(2, 'session-1', 'context_changed')));
    await flushReact();

    const second = await act(async () => h.controller!.cancel());
    await flushReact();
    expect(second.admission).toBe('unknown');
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);
    expect(h.controller!.operations[0]?.state).toBe('established');
  });

  // 【補足】初期トランスクリプトや過去ページ（loadOlder）に含まれる completed イベントを、
  // 送信中の新しいターンの確定と誤認しないこと、読み込み状態（transcriptState・hasOlderHistory）が
  // 正しく報告されることを検証する。
  it('ignores initial transcript history and loadOlder pages as fresh turn settlements and reports loading state accurately', async () => {
    const initialTranscript = deferred<{
      events: ManagedAgentSessionEvent[];
      lastEventId: number;
      olderCursor?: string;
    }>();
    const h = mount();
    vi.mocked(h.provider.getTranscript).mockImplementation(
      async (_sessionId, options) => {
        if (options.before === 'cursor-older') {
          return {
            events: [
              {
                ...event(1, 'session-1', 'completed'),
                turnId: 'turn-historical',
              },
            ],
            lastEventId: 10,
          };
        }
        return initialTranscript.promise;
      },
    );
    await h.render();
    await flushReact();
    // Initial bootstrap settles session and transcript together, so the
    // controller stays undefined until both arrive.
    // 初期化時はセッションとトランスクリプトがそろって確定するので、両方が届くまでコントローラーは undefined のまま。
    expect(h.controller).toBeUndefined();

    await act(async () => {
      initialTranscript.resolve({
        events: [
          {
            ...event(10, 'session-1', 'completed'),
            turnId: 'turn-initial',
          },
        ],
        lastEventId: 10,
        olderCursor: 'cursor-older',
      });
      await Promise.resolve();
    });
    await flushReact();
    expect(h.controller!.transcriptState).toBe('ready');
    expect(h.controller!.hasOlderHistory).toBe(true);

    // Start a deferred submit whose turnId happens to match an older history
    // turn id, then loadOlder() before admission resolves. The historical page
    // (id 1 <= highWaterId 10) must not settle the live submission.
    // ターン ID がたまたま過去履歴のターン ID と一致する送信を保留状態で開始し、受理が返る前に loadOlder() する。
    // 過去ページ（id 1 <= 既読の最大 id 10）が、進行中の送信を確定させてはならない。
    const inflight = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.submitPrompt).mockReturnValueOnce(inflight.promise);
    const submitPromise = h.controller!.submit({ text: 'new turn' });
    await act(async () => {
      await h.controller!.loadOlder!();
    });
    await flushReact();
    inflight.resolve({
      sessionId: 'session-1',
      turnId: 'turn-historical',
      operationId: 'op-live',
    });
    const res = await submitPromise;
    expect(res).toEqual({
      admission: 'accepted',
      outcome: 'unsettled',
      target: { sessionId: 'session-1' },
    });
    expect(h.controller!.operations[0]?.state).toBe('running');
  });

  // 【補足】取り消しを 2 回続けて押しても cancel API は 1 回だけ呼ばれ、2 回目は進行中の受理に
  // 合流（join）して両方とも accepted になり、最初の受領証が失われないことを検証する。
  it('joins a concurrent second cancel intent onto the live admission instead of dropping the first receipt', async () => {
    const h = mount();
    const cancelReceipt = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.cancel).mockReturnValueOnce(cancelReceipt.promise);
    vi.mocked(h.provider.queryCancelOperation).mockResolvedValue({
      sessionId: 'session-1',
      operationId: 'cancel-concurrent',
      type: 'cancel',
      status: 'completed',
      admissionStage: 'java_durable',
      deliveryState: 'confirmed',
      replayed: false,
    });
    await h.render();
    await flushReact();

    const first = h.controller!.cancel();
    const second = h.controller!.cancel();
    await flushReact();
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      cancelReceipt.resolve({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'cancel-concurrent',
      });
      await Promise.resolve();
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    await flushReact();
    expect(firstResult.admission).toBe('accepted');
    expect(secondResult.admission).toBe('accepted');
    expect(
      h.controller!.operations.some(
        (op) => op.kind === 'cancel' && op.state === 'established',
      ),
    ).toBe(true);
  });

  // 【補足】turn-1 の取り消しの受理待ち中にターンが turn-2 に進んで再度取り消しを押した場合、
  // 2 回目は待たされずに即座に unknown（対象 turn-2）で返り、cancel API は呼ばれないこと、
  // 1 回目は turn-1 の取り消しとして accepted になることを検証する。
  it('refuses a different-turn cancel while the first admission is still in flight', async () => {
    const h = mount();
    const cancelReceipt = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.cancel).mockReturnValueOnce(cancelReceipt.promise);
    vi.mocked(h.provider.queryCancelOperation).mockResolvedValue({
      sessionId: 'session-1',
      operationId: 'cancel-live-turn-1',
      type: 'cancel',
      status: 'completed',
      admissionStage: 'java_durable',
      deliveryState: 'confirmed',
      replayed: false,
    });
    await h.render();
    await flushReact();

    const first = h.controller!.cancel();
    await flushReact();
    // Branch precondition: the live slot exists with exactly one dispatch
    // and its receipt still pending.
    // 分岐の前提条件: 進行中の枠（live slot）が存在し、送信がちょうど 1 回行われ、受領証はまだ保留中であること。
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);

    vi.mocked(h.provider.getSession).mockResolvedValue({
      ...summary('session-1'),
      activeTurnId: 'turn-2',
    });
    await act(async () => h.emit(event(2, 'session-1', 'context_changed')));
    await flushReact();

    const second = h.controller!.cancel();
    await flushReact();
    const secondSettled = await Promise.race([
      second.then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 0)),
    ]);
    expect(secondSettled).toBe('settled');
    const secondResult = await second;
    expect(secondResult.admission).toBe('unknown');
    expect(secondResult.target.turnId).toBe('turn-2');
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      cancelReceipt.resolve({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'cancel-live-turn-1',
      });
      await Promise.resolve();
    });
    const firstResult = await first;
    await flushReact();
    expect(firstResult.admission).toBe('accepted');
    expect(firstResult.target.turnId).toBe('turn-1');
  });

  // 【補足】サーバー応答の取り違えを防ぐ防御的検証を 3 つまとめて確認する（コメント 1〜3 を参照）。
  it('rejects foreign session summaries, mismatched cancel turn receipts, and foreign action admissions', async () => {
    // 1. Summary sessionId mismatch -> no controller bound
    // 1. 概要の sessionId が一致しない → コントローラーを結びつけない
    const mismatched = mount({ sessionId: 'session-expected' });
    vi.mocked(mismatched.provider.getSession).mockResolvedValue(
      summary('session-foreign'),
    );
    await mismatched.render();
    await flushReact();
    expect(mismatched.controller).toBeUndefined();
    act(() => root?.unmount());
    root = undefined;

    // 2. Cancel receipt with mismatched turnId -> unknown admission
    // 2. 取り消しの受領証の turnId が一致しない → 受理状態は unknown
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    vi.mocked(h.provider.cancel).mockResolvedValueOnce({
      sessionId: 'session-1',
      turnId: 'turn-other',
      operationId: 'op-wrong-turn',
    });
    await h.render();
    await flushReact();
    const cancelResult = await act(async () => h.controller!.cancel());
    expect(cancelResult.admission).toBe('unknown');

    // 3. Action onAccepted with foreign sessionId -> unknown admission
    // 3. アクションの onAccepted が別セッションの sessionId を報告 → 受理状態は unknown
    vi.mocked(h.provider.actions!.respond).mockImplementationOnce(
      async (_action, _response, command) => {
        command.onAccepted?.({
          sessionId: 'session-foreign',
          operationId: 'op-foreign',
        });
      },
    );
    const actionResult = await h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o1'] },
      { questionId: 'q2', value: '', optionIds: ['q2o1'] },
    ]);
    expect(actionResult.admission).toBe('unknown');
  });

  // 【補足】sessionId が無い場合はコントローラーを返さない（undefined）こと。
  it('returns undefined when no sessionId or matching summary is available', async () => {
    const h = mount({ sessionId: undefined });
    await h.render({ sessionId: undefined });
    await flushReact();
    expect(h.controller).toBeUndefined();
  });

  // 【補足】モックの provider ではなく本物の createJavaManagedAgentProvider（java-managed-agent-provider.ts）を
  // fetch モック上で動かす結合寄りのテスト。HTTP のパス（/sessions/get, /actions/respond, /operations/query 等）
  // ごとに応答を返し、質問への回答が正しい JSON 本文（版・冪等キー・回答内容）で送られ、
  // 受理直後は pending、1 秒後の操作照会ポーリングで completed になると established へ進むことを検証する。
  it('wires a real createJavaManagedAgentProvider over mocked HTTP for structured question admission and settlement', async () => {
    vi.useFakeTimers();
    try {
      const question = pendingQuestion();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const sessionBody = {
        ...JSON.parse(javaSessionPayload(0)),
        capabilities: { actions: true, tasks: true, artifacts: false },
      };
      const recordedBodies: Array<{ path: string; body: unknown }> = [];
      let operationPoll = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const path = url.replace(
          'https://product.example/api/agent/web-shell/v1',
          '',
        );
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        recordedBodies.push({ path, body });
        if (path === '/sessions/get') {
          return json(sessionBody);
        }
        if (
          path === '/transcript/query' ||
          path === '/transcript/items/query'
        ) {
          return json({
            sessionId: question.sessionId,
            events: [],
            items: [],
            coveredSequence: 0,
            hasMore: false,
            lastSequence: 0,
          });
        }
        if (path === '/events/stream') {
          return new Response(
            new ReadableStream({
              start(controller) {
                init?.signal?.addEventListener('abort', () => {
                  try {
                    controller.close();
                  } catch {
                    // already closed （既に閉じられている）
                  }
                });
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        }
        if (path === '/actions/query') {
          return json({
            data: [
              {
                ...question,
                source: { kind: 'tool_call', id: question.functionCallId },
                state: 'requested',
                createdAt: 1,
              },
            ],
            hasMore: false,
          });
        }
        if (path === '/actions/respond') {
          return json({
            operationId: 'op-real-q-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: 'pending',
            admissionStage: 'java_durable',
            deliveryState: 'leased',
            replayed: false,
          });
        }
        if (path === '/operations/query') {
          operationPoll += 1;
          return json({
            operationId: 'op-real-q-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: operationPoll === 1 ? 'running' : 'completed',
            admissionStage: 'java_durable',
            deliveryState: operationPoll === 1 ? 'leased' : 'confirmed',
            replayed: false,
          });
        }
        throw new Error(`Unexpected mocked HTTP route: ${path}`);
      });

      const realProvider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });

      let controller: SessionChatController | undefined;
      function RealProbe() {
        controller = useManagedChatController({
          provider: realProvider,
          clientId: 'client-real',
          sessionId: question.sessionId,
        });
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <RealProbe />
            </I18nProvider>
          </StrictMode>,
        );
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      expect(controller).toBeDefined();
      expect(controller!.pendingQuestions).toHaveLength(1);
      expect(controller!.capabilities.tasks).toBe(true);
      expect(controller!.capabilities.artifacts).toBe(false);

      const responsePromise = controller!.respondQuestion(question.actionId, [
        { questionId: 'q1', value: '', optionIds: ['q1o2'] },
        {
          questionId: 'q2',
          value: '',
          optionIds: ['q2o1'],
          text: 'Wire verified text',
        },
      ]);
      await act(async () => {
        await Promise.resolve();
      });
      const admitted = await responsePromise;
      expect(admitted).toEqual({
        admission: 'accepted',
        outcome: 'unsettled',
        target: { sessionId: 'session-1', requestId: question.actionId },
      });
      expect(controller!.operations[0]?.state).toBe('pending');

      const respondCall = recordedBodies.find(
        (entry) => entry.path === '/actions/respond',
      );
      expect(respondCall?.body).toEqual({
        requestId: expect.any(String),
        idempotencyKey: expect.stringMatching(/^question:/),
        sessionId: question.sessionId,
        actionId: question.actionId,
        response: {
          kind: 'question',
          inputRevision: question.inputRevision,
          policyRevision: question.policyRevision,
          answers: [
            { questionId: 'q1', optionIds: ['q1o2'] },
            {
              questionId: 'q2',
              optionIds: ['q2o1'],
              text: 'Wire verified text',
            },
          ],
        },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(operationPoll).toBeGreaterThanOrEqual(2);
      expect(controller!.operations[0]?.state).toBe('established');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】本物の provider で、操作照会がいつまでも running のまま 60 秒経過しても、
  // 失敗や拒否を捏造せず pending（未決着）のまま残すことを検証する（結果が分からないものは分からないと表す）。
  it('keeps an accepted real provider action unsettled when polling times out without inventing failure or rejection', async () => {
    vi.useFakeTimers();
    try {
      const question = pendingQuestion();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const sessionBody = {
        ...JSON.parse(javaSessionPayload(0)),
        capabilities: { actions: true },
      };
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const path = String(input).replace(
          'https://product.example/api/agent/web-shell/v1',
          '',
        );
        if (path === '/sessions/get') return json(sessionBody);
        if (path === '/transcript/query' || path === '/transcript/items/query')
          return json({
            sessionId: question.sessionId,
            events: [],
            items: [],
            coveredSequence: 0,
            hasMore: false,
            lastSequence: 0,
          });
        if (path === '/events/stream') {
          return new Response(
            new ReadableStream({
              start(streamController) {
                init?.signal?.addEventListener('abort', () => {
                  try {
                    streamController.close();
                  } catch {
                    // already closed （既に閉じられている）
                  }
                });
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (path === '/actions/query') {
          return json({
            data: [
              {
                ...question,
                source: { kind: 'tool_call', id: question.functionCallId },
                state: 'requested',
                createdAt: 1,
              },
            ],
            hasMore: false,
          });
        }
        if (path === '/actions/respond') {
          return json({
            operationId: 'op-timeout-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: 'pending',
            admissionStage: 'java_durable',
            deliveryState: 'leased',
            replayed: false,
          });
        }
        if (path === '/operations/query') {
          return json({
            operationId: 'op-timeout-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: 'running',
            admissionStage: 'java_durable',
            deliveryState: 'leased',
            replayed: false,
          });
        }
        throw new Error(`Unexpected mocked HTTP route: ${path}`);
      });
      const realProvider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });
      let controller: SessionChatController | undefined;
      function RealProbe() {
        controller = useManagedChatController({
          provider: realProvider,
          clientId: 'client-timeout',
          sessionId: question.sessionId,
        });
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <RealProbe />
            </I18nProvider>
          </StrictMode>,
        );
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      const admitted = await controller!.respondQuestion(question.actionId, [
        { questionId: 'q1', value: '', optionIds: ['q1o1'] },
        { questionId: 'q2', value: '', optionIds: ['q2o2'] },
      ]);
      expect(admitted.admission).toBe('accepted');
      expect(admitted.outcome).toBe('unsettled');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(controller!.operations).toEqual([
        expect.objectContaining({
          kind: 'question',
          state: 'pending',
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】ManagedSessionsPage.tsx と同じように、呼び出し側が各フックを自分でマウントし、
// その状態を useManagedChatControllerFromState に渡す構成のテスト群。
describe('useManagedChatControllerFromState', () => {
  // 【補足】次の点を検証する:
  // 1) 呼び出し側のフックを共有するので、イベントストリームと保留アクションのポーリングがそれぞれ 1 本だけであること
  //    （AbortSignal の集合 activeEventSignals / activeActionSignals の大きさで確認）
  // 2) canRespondAction が false なら回答を送らず rejected、true なら子セッションの質問も pending.respond 経由で送信されること
  // 3) canCancel の false / true に従って取り消しの拒否・実行が切り替わること
  // Host コンポーネントは ManagedSessionsPage.tsx の構成を最小限に再現したもの。
  // cancelObserverRef はコントローラーが後から観測者を差し込むための ref（受理・確定・エラーの通知を中継する）。
  it('shares caller-owned hooks without duplicate subscriptions, routes child-session actions through pending.respond, and honors canRespondAction/canCancel gates', async () => {
    const childQuestion: ManagedAgentPendingAction = {
      ...pendingQuestion(),
      sessionId: 'child-a',
      actionId: 'child-q-1',
    };
    const feed = stream();
    let blocked = false;
    let canCancel = true;
    const activeEventSignals = new Set<AbortSignal>();
    const activeActionSignals = new Set<AbortSignal>();
    const provider = {
      storageKey: 'fixture:shared',
      getSession: vi.fn(async (id: string) => summary(id)),
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) => {
          activeEventSignals.add(options.signal);
          options.signal.addEventListener(
            'abort',
            () => activeEventSignals.delete(options.signal),
            { once: true },
          );
          return feed.subscribe(options.signal);
        },
      ),
      submitPrompt: vi.fn(async (sessionId: string) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      })),
      cancel: vi.fn(async () => ({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'op-cancel-shared',
      })),
      queryCancelOperation: vi.fn(async () => ({
        sessionId: 'session-1',
        operationId: 'op-cancel-shared',
        type: 'cancel' as const,
        status: 'completed' as const,
        admissionStage: 'java_durable' as const,
        deliveryState: 'confirmed' as const,
        replayed: false,
      })),
      actions: {
        listPending: vi.fn(
          async (_sessionId: string, options?: { signal?: AbortSignal }) => {
            if (options?.signal) {
              activeActionSignals.add(options.signal);
              options.signal.addEventListener(
                'abort',
                () => activeActionSignals.delete(options.signal!),
                { once: true },
              );
            }
            return [childQuestion];
          },
        ),
        respond: vi.fn(async (action, _response, options) => {
          options?.onAccepted?.({
            sessionId: action.sessionId,
            operationId: 'op-child-q-1',
          });
          options?.onSettlement?.({
            sessionId: action.sessionId,
            operationId: 'op-child-q-1',
            status: 'completed',
          });
        }),
      },
    } as unknown as ManagedAgentProvider;

    let controller: SessionChatController | undefined;
    const pendingRespondCalls: Array<
      Parameters<ReturnType<typeof useManagedActions>['respond']>
    > = [];
    function Host() {
      const detail = useManagedSession(provider, 'client-1', 'session-1');
      const approvals = useManagedActions(
        provider,
        'session-1',
        'client-1',
        detail.summary?.capabilities.actions,
        detail.events,
        true,
      );
      const pending = useMemo(
        () => ({
          ...approvals,
          respond: (
            ...args: Parameters<ReturnType<typeof useManagedActions>['respond']>
          ) => {
            pendingRespondCalls.push(args);
            return approvals.respond(...args);
          },
        }),
        [approvals],
      );
      const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
        undefined,
      );
      const observer = useMemo<ManagedTurnCancelObserver>(
        () => ({
          onAccepted: (a) => cancelObserverRef.current?.onAccepted?.(a),
          onSettlement: (s) => cancelObserverRef.current?.onSettlement?.(s),
          onError: (e) => cancelObserverRef.current?.onError?.(e),
        }),
        [],
      );
      const turnCancel = useManagedTurnCancel(
        provider,
        'client-1',
        'session-1',
        detail.summary,
        true,
        detail.refreshSummary,
        observer,
      );
      controller = useManagedChatControllerFromState({
        provider,
        clientId: 'client-1',
        sessionId: 'session-1',
        detail,
        pending,
        turnCancel,
        cancelObserverRef,
        messages: [],
        selectedAction: approvals.action,
        retainExpiredActions: true,
        canRespondAction: () => !blocked,
        canCancel,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();

      expect(controller).toBeDefined();
      // Shared hooks keep exactly 1 live event stream and 1 pending-action
      // polling scope active (no second hook stack).
      // 共有フックにより、ライブイベントストリームと保留アクションのポーリング範囲がちょうど 1 つずつ有効になる
      // （2 組目のフックが作られていない）。
      expect(activeEventSignals.size).toBe(1);
      expect(activeActionSignals.size).toBe(1);
      expect(controller!.pendingQuestions.map((q) => q.id)).toEqual([
        'child-q-1',
      ]);

      // canRespondAction=false blocks submission without dispatching.
      // canRespondAction=false なら送信せずに拒否する。
      blocked = true;
      const refused = await controller!.respondQuestion('child-q-1', [
        { questionId: 'q1', value: '', optionIds: ['q1o1'] },
        { questionId: 'q2', value: '', optionIds: ['q2o1'] },
      ]);
      expect(refused.admission).toBe('rejected');
      expect(provider.actions!.respond).not.toHaveBeenCalled();

      // Unblocked child-session question dispatches through pending.respond and establishes.
      // ブロック解除後、子セッションの質問は pending.respond 経由で送信され、確定（established）する。
      blocked = false;
      const accepted = await controller!.respondQuestion('child-q-1', [
        { questionId: 'q1', value: '', optionIds: ['q1o1'] },
        { questionId: 'q2', value: '', optionIds: ['q2o1'] },
      ]);
      await flushReact();
      expect(accepted.admission).toBe('accepted');
      expect(pendingRespondCalls).toHaveLength(1);
      expect(provider.actions!.respond).toHaveBeenCalledTimes(1);
      expect(controller!.pendingQuestions).toEqual([]);
      expect(
        controller!.operations.find((op) => op.kind === 'question')?.state,
      ).toBe('established');

      // canCancel=false refuses cancel without calling provider.cancel.
      // canCancel=false なら provider.cancel を呼ばずに取り消しを拒否する。
      canCancel = false;
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      const refusedCancel = await controller!.cancel();
      expect(refusedCancel.admission).toBe('rejected');
      expect(provider.cancel).not.toHaveBeenCalled();

      // Re-enabling canCancel dispatches through shared turnCancel and establishes.
      // canCancel を再び有効にすると、共有の turnCancel 経由で送信され確定する。
      canCancel = true;
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      const acceptedCancel = await controller!.cancel();
      await flushReact();
      expect(acceptedCancel.admission).toBe('accepted');
      expect(provider.cancel).toHaveBeenCalledTimes(1);
      expect(
        controller!.operations.find((op) => op.kind === 'cancel')?.state,
      ).toBe('established');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  // 【補足】3 つの境界ケースを検証する（本文の番号付きコメントを参照）:
  // 1) 期限切れ（action_expired）の承認は rejected で決着し、pending の操作が残らない
  // 2) 取り消し送信中（turnCancel.busy）に重ねて押された取り消しも 1 回の送信に合流する
  // 3) 承認回答の送信に AbortSignal が渡され、セッション切り替えで中断されて unknown で決着する
  it('rejects ended actions without stranding a pending op, coalesces concurrent cancels while turnCancel.busy is true, and forwards abort signals to actions.respond', async () => {
    const approvalAction: ManagedAgentPendingAction = {
      actionId: 'a-ended',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-ended',
      toolName: 'write_file',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: Date.now() + 600_000,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    const feed = stream();
    let respondAttempt = 0;
    let capturedAbortSignal: AbortSignal | undefined;
    let resolveCancel!: (value: {
      sessionId: string;
      turnId: string;
      operationId: string;
    }) => void;
    const provider = {
      storageKey: 'fixture:shared-edge',
      getSession: vi.fn(async (id: string) => summary(id)),
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          feed.subscribe(options.signal),
      ),
      submitPrompt: vi.fn(async (sessionId: string) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      })),
      cancel: vi.fn(
        () =>
          new Promise<{
            sessionId: string;
            turnId: string;
            operationId: string;
          }>((resolve) => {
            resolveCancel = resolve;
          }),
      ),
      queryCancelOperation: vi.fn(async () => ({
        sessionId: 'session-1',
        operationId: 'op-cancel-coalesce',
        type: 'cancel' as const,
        status: 'completed' as const,
        admissionStage: 'java_durable' as const,
        deliveryState: 'confirmed' as const,
        replayed: false,
      })),
      actions: {
        listPending: vi.fn(async () => [approvalAction]),
        respond: vi.fn(async (_action, _response, options) => {
          respondAttempt += 1;
          if (respondAttempt === 1) {
            throw Object.assign(new Error('Already expired'), {
              code: 'action_expired',
            });
          }
          capturedAbortSignal = options?.signal;
          return new Promise<void>(() => {});
        }),
      },
    } as unknown as ManagedAgentProvider;

    let controller: SessionChatController | undefined;
    function Host({ sessionId }: { sessionId: string }) {
      const detail = useManagedSession(provider, 'client-1', sessionId);
      const approvals = useManagedActions(
        provider,
        sessionId,
        'client-1',
        detail.summary?.capabilities.actions,
        detail.events,
        true,
      );
      const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
        undefined,
      );
      const observer = useMemo<ManagedTurnCancelObserver>(
        () => ({
          onAccepted: (a) => cancelObserverRef.current?.onAccepted?.(a),
          onSettlement: (s) => cancelObserverRef.current?.onSettlement?.(s),
          onError: (e) => cancelObserverRef.current?.onError?.(e),
        }),
        [],
      );
      const turnCancel = useManagedTurnCancel(
        provider,
        'client-1',
        sessionId,
        detail.summary,
        true,
        detail.refreshSummary,
        observer,
      );
      controller = useManagedChatControllerFromState({
        provider,
        clientId: 'client-1',
        sessionId,
        detail,
        pending: approvals,
        turnCancel,
        cancelObserverRef,
        messages: [],
        selectedAction: approvals.action,
        retainExpiredActions: true,
        canCancel: true,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host sessionId="session-1" />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();

      // 1) Ended action (action_expired) settles as rejected with zero stuck
      // pending op, so when the re-read still returns the action (replica miss)
      // a subsequent retry is not permanently locked out.
      // 1) 終了済みのアクション（action_expired）は rejected として決着し、保留のまま残る操作は 0 件になる。
      // そのため再読み込みがまだそのアクションを返しても（レプリカの反映漏れ）、後続のリトライが永久に締め出されない。
      const endedResult = await controller!.respondApproval('a-ended', 'allow');
      await flushReact();
      expect(endedResult.admission).toBe('rejected');
      expect(controller!.operations.some((op) => op.state === 'pending')).toBe(
        false,
      );
      expect(controller!.pendingApprovals.map((a) => a.id)).toEqual([
        'a-ended',
      ]);

      // 2) Concurrent cancel calls coalesce onto live.waiters even after
      // turnCancel.busy flips true during the in-flight request.
      // 2) 送信中に turnCancel.busy が true に変わった後でも、同時の取り消し呼び出しは live.waiters に合流する。
      const firstCancel = controller!.cancel();
      await flushReact();
      const secondCancel = controller!.cancel();
      expect(provider.cancel).toHaveBeenCalledTimes(1);
      resolveCancel({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'op-cancel-coalesce',
      });
      const [firstOutcome, secondOutcome] = await Promise.all([
        firstCancel,
        secondCancel,
      ]);
      await flushReact();
      expect(firstOutcome.admission).toBe('accepted');
      expect(secondOutcome.admission).toBe('accepted');

      // 3) Retry dispatches with an AbortSignal that aborts when switching
      // sessions, settling the in-flight promise as unknown.
      // 3) リトライは AbortSignal 付きで送信され、セッション切り替え時にそれが中断されて、
      // 進行中の Promise は unknown で決着する。
      const inFlightApproval = controller!.respondApproval('a-ended', 'allow');
      await flushReact();
      expect(provider.actions!.respond).toHaveBeenCalledTimes(2);
      expect(capturedAbortSignal).toBeDefined();
      expect(capturedAbortSignal!.aborted).toBe(false);

      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host sessionId="session-2" />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();
      expect(capturedAbortSignal!.aborted).toBe(true);
      expect((await inFlightApproval).admission).toBe('unknown');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  // 【補足】provider が onAccepted を呼ばずに終わった回答は unknown で決着して pending の操作を残さず、
  // 2 回目の回答を妨げないこと、および送信中の再読み込みでアクションが一覧から消えた場合も
  // rejected ではなく unknown として扱うことを検証する。
  it('settles respond without onAccepted as unknown with no stuck pending op, and reports responded when a mid-send re-list drops the action', async () => {
    const actionV1: ManagedAgentPendingAction = {
      actionId: 'a-no-ack',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-no-ack',
      toolName: 'write_file',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: Date.now() + 600_000,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    const actionV2: ManagedAgentPendingAction = {
      ...actionV1,
      inputRevision: 2,
    };
    const feed = stream();
    let listStage = 0;
    const midSendDeferred = deferred<void>();
    let respondCalls = 0;
    const provider = {
      storageKey: 'fixture:shared-no-ack',
      getSession: vi.fn(async (id: string) => summary(id)),
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          feed.subscribe(options.signal),
      ),
      submitPrompt: vi.fn(async (sessionId: string) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      })),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      actions: {
        listPending: vi.fn(async () => {
          if (listStage === 0) return [actionV1];
          if (listStage === 1) return [actionV2];
          return [];
        }),
        respond: vi.fn(async () => {
          respondCalls += 1;
          if (respondCalls === 1) {
            // Resolves without invoking onAccepted; next re-list returns v2.
            // onAccepted を呼ばずに完了する。次の再読み込みでは v2（改訂版）を返す。
            listStage = 1;
            return;
          }
          // Second call stays in flight while a mid-send re-list drops it.
          // 2 回目の呼び出しは送信中のまま保留し、その間に再読み込みで一覧から消える。
          await midSendDeferred.promise;
        }),
      },
    } as unknown as ManagedAgentProvider;

    let controller: SessionChatController | undefined;
    function Host() {
      const detail = useManagedSession(provider, 'client-1', 'session-1');
      const approvals = useManagedActions(
        provider,
        'session-1',
        'client-1',
        detail.summary?.capabilities.actions,
        detail.events,
        true,
      );
      const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
        undefined,
      );
      const observer = useMemo<ManagedTurnCancelObserver>(
        () => ({
          onAccepted: (a) => cancelObserverRef.current?.onAccepted?.(a),
          onSettlement: (s) => cancelObserverRef.current?.onSettlement?.(s),
          onError: (e) => cancelObserverRef.current?.onError?.(e),
        }),
        [],
      );
      const turnCancel = useManagedTurnCancel(
        provider,
        'client-1',
        'session-1',
        detail.summary,
        true,
        detail.refreshSummary,
        observer,
      );
      controller = useManagedChatControllerFromState({
        provider,
        clientId: 'client-1',
        sessionId: 'session-1',
        detail,
        pending: approvals,
        turnCancel,
        cancelObserverRef,
        messages: [],
        selectedAction: approvals.action,
        retainExpiredActions: true,
        canCancel: true,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();

      // 1) Provider resolves without calling onAccepted -> settles 'unknown',
      // leaves zero 'pending' operations, and does NOT block a second attempt.
      // 1) provider が onAccepted を呼ばずに完了 → 'unknown' で決着し、'pending' の操作は 0 件で、2 回目の試行を妨げない。
      const first = await controller!.respondApproval('a-no-ack', 'allow');
      await flushReact();
      expect(first.admission).toBe('unknown');
      expect(controller!.operations.some((op) => op.state === 'pending')).toBe(
        false,
      );
      expect(controller!.pendingApprovals.map((a) => a.id)).toEqual([
        'a-no-ack',
      ]);

      // 2) Second attempt reaches the provider; while it is in flight, an
      // action_updated event triggers a re-list that drops the action. Once
      // the send resolves, outcome is 'responded' -> 'unknown', NOT 'rejected'.
      // 2) 2 回目の試行は provider に届く。送信中に action_updated イベントが再読み込みを引き起こし、
      // アクションが一覧から消える。送信完了後の結果は 'responded' → 'unknown' であり、'rejected' ではない。
      const secondPromise = controller!.respondApproval('a-no-ack', 'allow');
      await flushReact();
      expect(provider.actions!.respond).toHaveBeenCalledTimes(2);
      listStage = 2;
      await act(async () => {
        feed.push(event(1, 'session-1', 'action_updated'));
      });
      await flushReact();
      midSendDeferred.resolve(undefined);
      const second = await secondPromise;
      await flushReact();
      expect(second.admission).toBe('unknown');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
