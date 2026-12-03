/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  MessageType,
  StreamingState,
  type HistoryItem,
  type HistoryItemWithoutId,
} from '../types.js';
import type { TrackedToolCall } from './useReactToolScheduler.js';
import {
  deriveProgramStatus,
  useProgramStatus,
  useTurnOutcome,
  type ProgramStatusInputs,
} from './use-program-status.js';

// 【補足】このファイルの役割: use-program-status.ts の単体テスト。対象は 3 つ:
// - deriveProgramStatus: UI 状態から「プログラム状態」（idle / working / blocked / done / error）を決める純粋関数
// - useTurnOutcome: 直前のターン（ユーザー入力 → モデル応答の 1 往復）が成功か失敗かを追跡するフック
// - useProgramStatus: 上 2 つを組み合わせ、状態が変わったときだけ端末へ通知するフック
// 通知は OSC 7501 エスケープシーケンスで端末やエージェント受信箱に送られ、タブ表示などで
// 「作業中 / ユーザー待ち / 完了 / エラー」を示すのに使われる（呼び出し元: AppContainer.tsx）。

// 【補足】実際に端末へ書き込む program-status.ts の関数をモックし、呼び出し内容だけを検証する。
// トップレベル await で、モック後のモジュールからモック関数を取り出している（ESM ではモジュール直下で
// await が使える）。
vi.mock('../../utils/program-status.js', () => ({
  reportProgramStatus: vi.fn(),
  resendProgramStatus: vi.fn(),
  finalizeProgramStatus: vi.fn(),
}));

const { reportProgramStatus, resendProgramStatus, finalizeProgramStatus } =
  await import('../../utils/program-status.js');

// 【補足】「何も起きていない」状態の入力。各テストはスプレッド構文（`{ ...base, x: y }`）で
// 必要な項目だけ上書きして使う（Java でいえばビルダーで一部フィールドだけ変えるイメージ）。
const base: ProgramStatusInputs = {
  streamingState: StreamingState.Idle,
  pendingToolCalls: [],
  turnOutcome: 'idle',
  authPending: false,
  shellConfirmationPending: false,
  startupApprovalPending: false,
};

// 【補足】ユーザーの承認待ち（awaiting_approval）のツール呼び出しを作るヘルパー。
// 引数に危険そうなコマンド（rm -rf build）を入れておき、状態メッセージに引数が漏れないことの検証に使う。
// type は確認ダイアログの種類（exec / edit / ask_user_question など）。
function awaiting(type: string, name = 'run_shell_command'): TrackedToolCall {
  return {
    status: 'awaiting_approval',
    request: { callId: 'c1', name, args: { command: 'rm -rf build' } },
    tool: { displayName: 'Shell' },
    confirmationDetails: { type },
  } as unknown as TrackedToolCall;
}

// 【補足】サブエージェント（agent ツールで起動された子エージェント）が内部で承認待ちになっている状態を作る。
// 親のツール呼び出し自体は executing だが、liveOutput.pendingConfirmation に子側の確認待ちがある。
function subagentAwaiting(type: string): TrackedToolCall {
  return {
    status: 'executing',
    request: { callId: 'c2', name: 'agent', args: {} },
    liveOutput: {
      type: 'task_execution',
      subagentName: 'reviewer',
      status: 'running',
      pendingConfirmation: { type },
      toolCalls: [
        { callId: 'x', name: 'write_file', status: 'awaiting_approval' },
      ],
    },
  } as unknown as TrackedToolCall;
}

// 【補足】状態判定ロジック（純粋関数）のテスト。React を使わず入力と出力だけを確認する。
describe('deriveProgramStatus', () => {
  it('reports idle before any turn', () => {
    expect(deriveProgramStatus(base)).toEqual({ state: 'idle' });
  });

  it('reports working while responding', () => {
    expect(
      deriveProgramStatus({
        ...base,
        streamingState: StreamingState.Responding,
      }),
    ).toEqual({ state: 'working' });
  });

  // 【補足】承認待ちのメッセージにはツールの表示名（Shell）だけを含め、引数（コマンド内容）は含めない。
  // 端末のタイトルや通知に機密情報が漏れるのを防ぐためのプライバシー上の要件。
  it('names only the tool for a permission prompt, never its arguments', () => {
    const status = deriveProgramStatus({
      ...base,
      streamingState: StreamingState.WaitingForConfirmation,
      pendingToolCalls: [awaiting('exec')],
    });
    expect(status).toEqual({
      state: 'blocked',
      kind: 'permission',
      msg: 'Permission needed: Shell',
    });
    expect(status.msg).not.toContain('rm -rf');
  });

  // 【補足】ユーザーへの質問ツールは「権限確認」ではなく「質問待ち」（kind=question）として区別する。
  it('maps ask_user_question to kind=question', () => {
    expect(
      deriveProgramStatus({
        ...base,
        streamingState: StreamingState.WaitingForConfirmation,
        pendingToolCalls: [awaiting('ask_user_question', 'ask_user_question')],
      }),
    ).toMatchObject({ state: 'blocked', kind: 'question' });
  });

  // 【補足】サブエージェント内部の承認待ちも blocked として検出し、メッセージには子側で承認待ちの
  // ツール名（write_file）を使う。2 つ目の検証は streamingState が Idle でも子の質問待ちを拾うことの確認。
  it('reports a subagent waiting for approval', () => {
    expect(
      deriveProgramStatus({
        ...base,
        streamingState: StreamingState.WaitingForConfirmation,
        pendingToolCalls: [subagentAwaiting('edit')],
      }),
    ).toEqual({
      state: 'blocked',
      kind: 'permission',
      msg: 'Permission needed: write_file',
    });
    expect(
      deriveProgramStatus({
        ...base,
        pendingToolCalls: [subagentAwaiting('ask_user_question')],
      }),
    ).toMatchObject({ state: 'blocked', kind: 'question' });
  });

  // 【補足】サブエージェントが単に実行中（確認待ちなし）なら working のまま。
  it('keeps a running subagent without a pending confirmation working', () => {
    const running = {
      status: 'executing',
      request: { callId: 'c3', name: 'agent', args: {} },
      liveOutput: {
        type: 'task_execution',
        subagentName: 'reviewer',
        status: 'running',
        toolCalls: [],
      },
    } as unknown as TrackedToolCall;
    expect(
      deriveProgramStatus({
        ...base,
        streamingState: StreamingState.Responding,
        pendingToolCalls: [running],
      }),
    ).toEqual({ state: 'working' });
  });

  // 【補足】確認待ち状態なのに対象のツール呼び出しが特定できない場合は、ツール名なしの汎用メッセージにする。
  it('falls back to a generic permission when waiting without details', () => {
    expect(
      deriveProgramStatus({
        ...base,
        streamingState: StreamingState.WaitingForConfirmation,
      }),
    ).toEqual({
      state: 'blocked',
      kind: 'permission',
      msg: 'Permission needed',
    });
  });

  // 【補足】認証待ち → kind=auth、スラッシュコマンドのシェル確認・起動時の承認（フォルダ信頼など）→
  // kind=permission になることを確認する。
  // 【注意: 実装との差異】テスト名に「loop detection」とあるが、ProgramStatusInputs にループ検出用の
  // 入力は無く、このテストでも検証していない（stop_hook_loop は useTurnOutcome 側でエラー扱いされる）。
  it('maps auth, shell confirmation, loop detection and startup approvals', () => {
    expect(deriveProgramStatus({ ...base, authPending: true })).toMatchObject({
      state: 'blocked',
      kind: 'auth',
    });
    expect(
      deriveProgramStatus({ ...base, shellConfirmationPending: true }),
    ).toMatchObject({ state: 'blocked', kind: 'permission' });
    expect(
      deriveProgramStatus({ ...base, startupApprovalPending: true }),
    ).toMatchObject({ state: 'blocked', kind: 'permission' });
  });

  // 【補足】認証待ちとツール承認待ちが同時にあるときは認証を優先して報告する（認証しないと先に進めないため）。
  it('puts auth ahead of a pending tool approval', () => {
    expect(
      deriveProgramStatus({
        ...base,
        authPending: true,
        streamingState: StreamingState.WaitingForConfirmation,
        pendingToolCalls: [awaiting('exec')],
      }),
    ).toMatchObject({ kind: 'auth' });
  });

  // 【補足】idle 状態では、直前ターンの結果（latched = 次に変わるまで保持された値）を done / error として報告する。
  it('reports the latched outcome when idle', () => {
    expect(deriveProgramStatus({ ...base, turnOutcome: 'done' })).toEqual({
      state: 'done',
    });
    expect(deriveProgramStatus({ ...base, turnOutcome: 'error' })).toEqual({
      state: 'error',
      msg: 'Request failed',
    });
  });
});

// 【補足】ターン結果の追跡フックのテスト。ターン開始（Responding になった時点）以降に追加された
// 履歴項目・保留中項目にエラーがあるかで done / error を決め、次のターンまで保持（latch）する。
describe('useTurnOutcome', () => {
  const user = { id: 1, type: MessageType.USER, text: 'hi' } as HistoryItem;
  const reply = { id: 2, type: 'gemini', text: 'hello' } as HistoryItem;
  const error = {
    id: 3,
    type: MessageType.ERROR,
    text: 'API error',
  } as HistoryItem;

  // 【補足】rerender で streamingState・history・pending を順に変えてターンの進行を再現するための準備。
  // cancelled はユーザーがターンを中断したかを表す ref（{ current: boolean }）。
  function setup() {
    const cancelled = { current: false };
    const hook = renderHook(
      ({ state, history, pending = [] }) =>
        useTurnOutcome(state, history, pending, cancelled),
      {
        initialProps: {
          state: StreamingState.Idle as StreamingState,
          history: [] as HistoryItem[],
        } as {
          state: StreamingState;
          history: HistoryItem[];
          pending?: HistoryItemWithoutId[];
        },
      },
    );
    return { ...hook, cancelled };
  }

  it('is idle before the first turn', () => {
    expect(setup().result.current).toBe('idle');
  });

  it('latches done after a turn completes', () => {
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    expect(result.current).toBe('idle');
    rerender({ state: StreamingState.Idle, history: [user, reply] });
    expect(result.current).toBe('done');
  });

  it('latches error when the turn added an error message', () => {
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    rerender({ state: StreamingState.Idle, history: [user, error] });
    expect(result.current).toBe('error');
  });

  // 【補足】API エラーが履歴に確定されず保留中項目（pending。再試行ヒント Ctrl+Y 付き）として
  // 残っている場合もエラーとして扱う。
  it('latches error for an API error left pending with a retry hint', () => {
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    rerender({
      state: StreamingState.Idle,
      history: [user],
      pending: [
        { type: MessageType.ERROR, text: '[API Error: 400]', hint: 'Ctrl+Y' },
      ] as HistoryItemWithoutId[],
    });
    expect(result.current).toBe('error');
  });

  // 【補足】前のターンのエラーが履歴に残っていても、今回のターンで追加された項目だけを見て判定する。
  it('ignores errors from earlier turns', () => {
    const user2 = { ...user, id: 4 } as HistoryItem;
    const reply2 = { ...reply, id: 5 } as HistoryItem;
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    rerender({ state: StreamingState.Idle, history: [user, error] });
    rerender({
      state: StreamingState.Responding,
      history: [user, error, user2],
    });
    rerender({
      state: StreamingState.Idle,
      history: [user, error, user2, reply2],
    });
    expect(result.current).toBe('done');
  });

  // 【補足】プロンプトがフックで拒否された場合や、Stop フックがループした場合もターン失敗とみなす。
  it('latches error for a blocked prompt or a stop hook loop', () => {
    for (const type of ['user_prompt_submit_blocked', 'stop_hook_loop']) {
      const { result, rerender } = setup();
      const failure = { id: 4, type } as HistoryItem;
      rerender({ state: StreamingState.Responding, history: [user] });
      rerender({ state: StreamingState.Idle, history: [user, failure] });
      expect(result.current).toBe('error');
    }
  });

  // 【補足】再試行のカウントダウンなど、エラー以外の保留中項目では error にしない。
  it('ignores pending items that are not errors', () => {
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    rerender({
      state: StreamingState.Idle,
      history: [user, reply],
      pending: [
        { type: 'retry_countdown', text: 'Retrying in 3s' },
      ] as HistoryItemWithoutId[],
    });
    expect(result.current).toBe('done');
  });

  it('keeps done when an error is added while idle', () => {
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    rerender({ state: StreamingState.Idle, history: [user, reply] });
    // e.g. a failed slash command after the turn ended
    // 例: ターン終了後に失敗したスラッシュコマンド（ターンの結果ではないので done のまま）
    rerender({ state: StreamingState.Idle, history: [user, reply, error] });
    expect(result.current).toBe('done');
  });

  // 【補足】圧縮（compaction。コンテキストウィンドウ節約のため古い履歴を削る処理）で履歴が短くなっても、
  // 結果をリセットしない。履歴の長さで「ターン開始位置」を覚えていると、短縮で位置がずれるため。
  it('keeps done when compaction shrinks history', () => {
    const old = (id: number) => ({ id, type: 'gemini_thought' }) as HistoryItem;
    const prompt = {
      id: 10,
      type: MessageType.USER,
      text: 'go',
    } as HistoryItem;
    const answer = { id: 11, type: 'gemini', text: 'ok' } as HistoryItem;
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Idle, history: [old(1), old(2), prompt] });
    rerender({
      state: StreamingState.Responding,
      history: [old(1), old(2), prompt],
    });
    rerender({
      state: StreamingState.Idle,
      history: [old(1), old(2), prompt, answer],
    });
    expect(result.current).toBe('done');
    // Compaction drops the old thoughts after the turn ended.
    // ターン終了後に、圧縮によって古い思考（thought）項目が削除される。
    rerender({ state: StreamingState.Idle, history: [prompt, answer] });
    expect(result.current).toBe('done');
  });

  // 【補足】ターンの途中で圧縮が起きて履歴が短くなっても、そのターンで発生したエラーを見失わない。
  it('keeps an error from a turn that compaction shrank mid-turn', () => {
    const old = (id: number) => ({ id, type: 'gemini_thought' }) as HistoryItem;
    const prompt = {
      id: 10,
      type: MessageType.USER,
      text: 'go',
    } as HistoryItem;
    const turnError = {
      id: 11,
      type: MessageType.ERROR,
      text: 'API error',
    } as HistoryItem;
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Idle, history: [old(1), old(2), prompt] });
    rerender({
      state: StreamingState.Responding,
      history: [old(1), old(2), prompt],
    });
    rerender({
      state: StreamingState.Responding,
      history: [old(1), old(2), prompt, turnError],
    });
    // Compaction drops the old thoughts before the turn ends.
    // ターン終了前に、圧縮によって古い思考項目が削除される。
    rerender({ state: StreamingState.Idle, history: [prompt, turnError] });
    expect(result.current).toBe('error');
  });

  // 【補足】ユーザーが Esc などでターンを中断した場合は、成功でも失敗でもなく idle に戻す。
  it('returns to idle when the user cancelled the turn', () => {
    const { result, rerender, cancelled } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    cancelled.current = true;
    rerender({ state: StreamingState.Idle, history: [user] });
    expect(result.current).toBe('idle');
  });

  // 【補足】前のターンから同じ保留中エラー（同一オブジェクト）が残り続けている場合、今回のターンの
  // エラーとは数えない。
  it('does not count an error left pending by an earlier turn', () => {
    const stale = {
      type: MessageType.ERROR,
      text: '[API Error: 400]',
    } as HistoryItemWithoutId;
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Idle, history: [user], pending: [stale] });
    rerender({
      state: StreamingState.Responding,
      history: [user],
      pending: [stale],
    });
    rerender({
      state: StreamingState.Idle,
      history: [user, reply],
      pending: [stale],
    });
    expect(result.current).toBe('done');
  });

  // 【補足】保留中エラーが新しいもの（別オブジェクト）に置き換わった場合は、今回のターンのエラーとして数える。
  it('counts a new pending error even when an earlier one is still pending', () => {
    const stale = {
      type: MessageType.ERROR,
      text: '[API Error: 400]',
    } as HistoryItemWithoutId;
    const fresh = {
      type: MessageType.ERROR,
      text: '[API Error: 500]',
    } as HistoryItemWithoutId;
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Idle, history: [user], pending: [stale] });
    rerender({
      state: StreamingState.Responding,
      history: [user],
      pending: [stale],
    });
    rerender({ state: StreamingState.Idle, history: [user], pending: [fresh] });
    expect(result.current).toBe('error');
  });

  // 【補足】/clear などで履歴が空になったら、前の結果を捨てて idle に戻す。
  it('returns to idle when history is cleared', () => {
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    rerender({ state: StreamingState.Idle, history: [user, reply] });
    rerender({ state: StreamingState.Idle, history: [] });
    expect(result.current).toBe('idle');
  });

  // 【補足】クリア後、ターンを経ずに項目が追加されても（ターンが無いので）idle のまま。
  it('stays idle when an item is added while idle after a clear', () => {
    const { result, rerender } = setup();
    rerender({ state: StreamingState.Responding, history: [user] });
    rerender({ state: StreamingState.Idle, history: [user, reply] });
    rerender({ state: StreamingState.Idle, history: [] });
    rerender({ state: StreamingState.Idle, history: [reply] });
    expect(result.current).toBe('idle');
  });
});

// 【補足】通知を行うフック本体のテスト。reportProgramStatus の呼び出し回数と引数で、
// 「状態が変わったときだけ通知する」「プロセスの再開・終了時の処理」を確認する。
describe('useProgramStatus', () => {
  beforeEach(() => {
    vi.mocked(reportProgramStatus).mockClear();
    vi.mocked(resendProgramStatus).mockClear();
    vi.mocked(finalizeProgramStatus).mockClear();
  });

  const props = {
    ...base,
    history: [] as HistoryItem[],
    pendingHistoryItems: [] as HistoryItemWithoutId[],
    turnCancelledRef: { current: false },
  };

  // 【補足】同じ内容で再レンダーしても通知しない（端末への無駄な書き込みを避ける）。状態が変わったら通知する。
  it('reports only when the record changes', () => {
    const { rerender } = renderHook((p) => useProgramStatus(p), {
      initialProps: props,
    });
    rerender({ ...props });
    rerender({ ...props, streamingState: StreamingState.Responding });
    expect(vi.mocked(reportProgramStatus).mock.calls.map((c) => c[0])).toEqual([
      { state: 'idle', kind: undefined, msg: undefined },
      { state: 'working', kind: undefined, msg: undefined },
    ]);
  });

  const reports = () =>
    vi.mocked(reportProgramStatus).mock.calls.map((c) => c[0]);

  // 【補足】state と kind が同じ blocked/permission でも、msg（承認待ちのツール名）が変われば通知し直す。
  it('reports again when only the message changes', () => {
    const { rerender } = renderHook((p) => useProgramStatus(p), {
      initialProps: {
        ...props,
        streamingState: StreamingState.WaitingForConfirmation,
        pendingToolCalls: [awaiting('exec')],
      },
    });
    rerender({
      ...props,
      streamingState: StreamingState.WaitingForConfirmation,
      pendingToolCalls: [subagentAwaiting('edit')],
    });
    expect(reports().map((r) => r.msg)).toEqual([
      'Permission needed: Shell',
      'Permission needed: write_file',
    ]);
  });

  describe('turn outcome', () => {
    const user = { id: 1, type: MessageType.USER, text: 'hi' } as HistoryItem;
    const reply = { id: 2, type: 'gemini', text: 'hello' } as HistoryItem;

    // 【補足】idle → working（Responding）→ 指定の終了状態、と 1 ターンを進めて、通知の履歴を返すヘルパー。
    function runTurn(end: Partial<typeof props> & { history: HistoryItem[] }) {
      const turnCancelledRef = { current: false };
      const { rerender } = renderHook((p) => useProgramStatus(p), {
        initialProps: { ...props, turnCancelledRef },
      });
      rerender({
        ...props,
        turnCancelledRef,
        streamingState: StreamingState.Responding,
        history: [user],
      });
      rerender({
        ...props,
        turnCancelledRef,
        streamingState: StreamingState.Idle,
        ...end,
      });
      return reports();
    }

    it('reports done straight after working', () => {
      expect(runTurn({ history: [user, reply] }).map((r) => r.state)).toEqual([
        'idle',
        'working',
        'done',
      ]);
    });

    it('reports error for an API error left pending', () => {
      expect(
        runTurn({
          history: [user],
          pendingHistoryItems: [
            { type: MessageType.ERROR, text: '[API Error: 400]' },
          ] as HistoryItemWithoutId[],
        }).at(-1),
      ).toEqual({ state: 'error', kind: undefined, msg: 'Request failed' });
    });

    it('reports idle for a cancelled turn', () => {
      const cancelled = { current: false };
      const { rerender } = renderHook((p) => useProgramStatus(p), {
        initialProps: { ...props, turnCancelledRef: cancelled },
      });
      rerender({
        ...props,
        turnCancelledRef: cancelled,
        streamingState: StreamingState.Responding,
        history: [user],
      });
      cancelled.current = true;
      rerender({
        ...props,
        turnCancelledRef: cancelled,
        streamingState: StreamingState.Idle,
        history: [user, reply],
      });
      expect(reports().at(-1)?.state).toBe('idle');
    });
  });

  // 【補足】プロセス再開（SIGCONT。`fg` でジョブ復帰）時は端末が状態を失っている可能性があるので再送する。
  // プロセス終了（exit イベント）とアンマウント時は最終化（finalize。状態表示の後始末）を行う。
  // アンマウント後は SIGCONT のリスナーが解除され、再送されないことも確認する。
  it('resends on SIGCONT and finalizes on exit and unmount', () => {
    const { unmount } = renderHook(() => useProgramStatus(props));
    process.emit('SIGCONT');
    expect(resendProgramStatus).toHaveBeenCalledTimes(1);
    process.emit('exit', 0);
    expect(finalizeProgramStatus).toHaveBeenCalledTimes(1);
    unmount();
    expect(finalizeProgramStatus).toHaveBeenCalledTimes(2);
    process.emit('SIGCONT');
    expect(resendProgramStatus).toHaveBeenCalledTimes(1);
  });
});
