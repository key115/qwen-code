/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk';
import type { Config, SDKMessage } from '@qwen-code/core';
import { createAcpSessionHost } from './acpSessionHost.js';
import { createDefaultAcpModelAdapter } from './acpSupport.js';

// 【補足】このファイルの役割: acpSessionHost.ts（ACP セッション 1 つ分のイベント処理）で、複数の prompt が
// 並行して存在するときのライフサイクル（いつ・どの結果で session/prompt の応答を返すか）を検証するテスト。
// 用語:
//   - main: 現在実行中のターンを起動した prompt。出力（agent_message_chunk 等）と使用量はこれに帰属する。
//   - injected（途中取り込み）: ターン実行中に利用者が送った追加 prompt（例: "stop"）のうち、エンジン（core）が
//     実行中のターンに取り込んだもの。そのターンの最終状態（stopReason やエラー）を共有するが、
//     出力を奪ったり使用量を二重計上したりしない（AcpPendingCommand.turnCommandUuid で main に紐付く）。
//   - queued: 取り込まれずに次のターンを待つ prompt。
//   - background: タスク通知などで内部的に始まるターン（応答を待つ session/prompt が無い）。
// テストは host.events.emit() でエンジンからのイベントを直接流し込み、各 prompt の Promise の解決内容を確認する。

describe('ACP concurrent prompt lifecycle', () => {
  // 【補足】最小限のフェイク Config と ACP 接続で本物の createAcpSessionHost を作る共通フィクスチャ。
  // state.active = true にして、セッションが利用中（イベントを処理する）状態にする。
  // 返すヘルパー:
  //   lifecycle(uuid, 状態, engine): コマンドの開始・完了・取消イベントを流す。engine=true なら
  //     エンジン由来の SDK メッセージ（command_lifecycle、途中取り込みコマンドで使う）、
  //     false なら ThreadManager 由来の commandLifecycle イベント（通常のターン起動コマンド）として送る。
  //   result(value): ターンの最終結果（SDK の result メッセージ）を流す。
  function fixture() {
    const connection = {
      sessionUpdate: vi.fn(async () => ({})),
    } as unknown as acp.AgentSideConnection;
    const config = {
      toolCallSnapshots: {
        subscribeToolCallSnapshots: vi.fn(() => () => {}),
      },
      getToolRegistry: () => ({ getTool: () => undefined }),
    } as unknown as Config;
    const { host, state } = createAcpSessionHost({
      sessionId: 'session-1',
      cwd: '/workspace',
      clientCapabilities: undefined,
      mcpServers: [],
      additionalDirectories: [],
      modelAdapter: createDefaultAcpModelAdapter(),
      connection,
      ensureAuthReady: async () => {},
      resolveConfig: () => config,
      setModeForExitPlan: async () => {},
    });
    state.active = true;
    function lifecycle(
      commandUuid: string,
      commandState: 'started' | 'completed' | 'cancelled',
      engine = false,
    ) {
      if (engine) {
        host.events.emit({
          kind: 'threadMessage',
          message: {
            type: 'command_lifecycle',
            command_uuid: commandUuid,
            state: commandState,
            uuid: 'lifecycle-frame',
            session_id: 'session-1',
          },
        });
      } else {
        host.events.emit({
          kind: 'commandLifecycle',
          commandUuid,
          state: commandState,
        });
      }
    }
    function result(value: Record<string, unknown>) {
      host.events.emit({
        kind: 'threadMessage',
        message: { type: 'result', ...value } as unknown as SDKMessage,
      });
    }
    return { host, state, connection, lifecycle, result };
  }

  // 【補足】中心となるシナリオ。手順:
  //   1. main を開始（ツール公開担当 toolPublisher が作られる）。
  //   2. injected-1/2 を送り、エンジンが user メッセージとして再生（isReplay）し、取り込み開始を通知する。
  //      さらに queued を送る（まだ開始されない）。
  //   3. この時点でもアクティブなコマンドは main のままで、toolPublisher も差し替わらない（出力を奪わない）。
  //   4. injected の completed が result より先に来ても、まだ確定しない（finalized=false。ターンの結果待ち）。
  //   5. result と main の completed で、main は合計トークン 15 で解決し、injected は end_turn・使用量 0 で解決する
  //      （使用量を二重計上しない）。ストリーム出力は agent_message_chunk としてクライアントへ送られている。
  //   6. 残るのは queued だけで、次のターンとして処理され、自分の使用量（5）で解決する。
  //   7. 遅れて届いた古い lifecycle イベント（injected-1 の completed 再送）は無視され、保留は 0 件になる。
  it('settles consumed prompts with the turn without stealing output or duplicating usage', async () => {
    const { host, state, connection, lifecycle, result } = fixture();
    const main = host.beginPrompt('main', 'hello');
    lifecycle('main', 'started');
    // 【補足】イベントは state.eventChain（Promise チェーン）で直列に処理されるため、これを await すると
    // それまでに流したイベントの処理完了を待てる。
    await state.eventChain;
    const publisher = state.toolPublisher;
    const injected = ['injected-1', 'injected-2'].map((uuid) => {
      const handle = host.beginPrompt(uuid, 'stop');
      host.events.emit({
        kind: 'threadMessage',
        message: {
          type: 'user',
          uuid,
          isReplay: true,
          session_id: 'session-1',
          parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'text', text: 'stop' }] },
        },
      });
      lifecycle(uuid, 'started', true);
      return handle;
    });
    const queued = host.beginPrompt('queued', 'next turn');
    await state.eventChain;
    expect(state.activeCommandUuid).toBe('main');
    expect(state.toolPublisher).toBe(publisher);
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'INJECTED-OK' },
        },
      } as unknown as SDKMessage,
    });
    // Core emits these before the runner creates the result frame.
    // 実行側が結果フレームを作る前に、Core がこれらを発行する。
    lifecycle('injected-1', 'completed', true);
    lifecycle('injected-2', 'completed', true);
    await state.eventChain;
    expect(state.pendingCommands.get('injected-1')?.finalized).toBe(false);
    expect(state.toolPublisher).toBe(publisher);
    result({
      subtype: 'success',
      num_turns: 2,
      usage: { input_tokens: 12, output_tokens: 3 },
      modelUsage: { 'test-model': { inputTokens: 12, outputTokens: 3 } },
    });
    lifecycle('main', 'completed');
    await expect(main.promise).resolves.toMatchObject({
      usage: { totalTokens: 15 },
    });
    const responses = await Promise.all(
      injected.map((handle) => handle.promise),
    );
    expect(responses.map((response) => response.userMessageId)).toEqual([
      'injected-1',
      'injected-2',
    ]);
    for (const response of responses) {
      expect(response).toMatchObject({
        stopReason: 'end_turn',
        usage: { totalTokens: 0 },
        _meta: { quota: { model_usage: [] } },
      });
    }
    expect(connection.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
        }),
      }),
    );
    expect([...state.pendingCommands.keys()]).toEqual(['queued']);
    lifecycle('queued', 'started');
    result({
      subtype: 'success',
      num_turns: 1,
      usage: { input_tokens: 4, output_tokens: 1 },
    });
    lifecycle('queued', 'completed');
    await expect(queued.promise).resolves.toMatchObject({
      usage: { totalTokens: 5 },
    });
    lifecycle('injected-1', 'completed', true);
    await state.eventChain;
    expect(state.pendingCommands.size).toBe(0);
  });

  // 【補足】injected の completed が先に届いていても、すぐに end_turn で返してしまわず、ターンの最終結果を待って
  // 同じ stopReason（モデルの応答拒否 refusal / 最大ターン数到達 max_turn_requests）を main と injected の両方に返すこと。
  it.each([
    ['refusal', { subtype: 'success', stop_reason: 'refusal' }],
    ['max_turn_requests', { subtype: 'error_max_turns' }],
  ])(
    'propagates %s instead of prematurely returning end_turn',
    async (reason, outcome) => {
      const { host, state, lifecycle, result } = fixture();
      const main = host.beginPrompt('main', 'hello');
      const injected = host.beginPrompt('injected', 'stop');
      lifecycle('main', 'started');
      lifecycle('injected', 'started', true);
      lifecycle('injected', 'completed', true);
      await state.eventChain;
      expect(state.pendingCommands.has('injected')).toBe(true);
      result(outcome);
      lifecycle('main', 'completed');
      await expect(main.promise).resolves.toMatchObject({ stopReason: reason });
      await expect(injected.promise).resolves.toMatchObject({
        stopReason: reason,
      });
    },
  );

  // 【補足】ターンが失敗したとき、main と取り込み済みの injected の両方が、同じ原因に対応するエラーコードで
  // reject されること（保留コマンドも残らない）:
  //   - result error（実行中エラー error_during_execution）→ 500
  //   - budget（費用上限 error_max_budget_usd）→ 429
  //   - turnFailed（上流 API の失敗。エラーの status 502 を引き継ぐ）→ 502
  // Promise.allSettled は全 Promise の成否を待って { status, value/reason } の配列で返す（1 つが失敗しても中断しない）。
  it.each([
    ['result error', 500],
    ['budget', 429],
    ['turnFailed', 502],
  ])(
    'returns a correlated error for all consumed prompts on %s',
    async (source, code) => {
      const { host, state, lifecycle, result } = fixture();
      const main = host.beginPrompt('main', 'hello');
      const injected = host.beginPrompt('injected', 'stop');
      const settled = Promise.allSettled([main.promise, injected.promise]);
      lifecycle('main', 'started');
      lifecycle('injected', 'started', true);
      lifecycle('injected', 'cancelled', true);
      if (source === 'turnFailed') {
        host.events.emit({
          kind: 'turnFailed',
          error: Object.assign(new Error('upstream failed'), { status: 502 }),
        });
      } else {
        result(
          source === 'budget'
            ? { subtype: 'error_max_budget_usd' }
            : {
                subtype: 'error_during_execution',
                errors: ['upstream failed'],
              },
        );
        lifecycle('main', source === 'budget' ? 'completed' : 'cancelled');
      }
      await state.eventChain;
      for (const value of await settled) {
        expect(value.status).toBe('rejected');
        if (value.status === 'rejected') expect(value.reason.code).toBe(code);
      }
      expect(state.pendingCommands.size).toBe(0);
    },
  );

  // 【補足】取り込まれる前に取り消された prompt（dropped）は cancelled で返すが、実行中の main の
  // toolPublisher やアクティブ状態は壊さないこと。未知の uuid の lifecycle イベントは無視されること。
  // その後 main が取り消されると、取り込み済みの injected も cancelled で返る。
  it('cancels an unconsumed command without destroying the active tool publisher', async () => {
    const { host, state, lifecycle } = fixture();
    const main = host.beginPrompt('main', 'hello');
    lifecycle('main', 'started');
    await state.eventChain;
    const publisher = state.toolPublisher;
    const dropped = host.beginPrompt('dropped', 'not consumed');
    lifecycle('dropped', 'cancelled', true);
    lifecycle('unknown', 'completed', true);
    await expect(dropped.promise).resolves.toMatchObject({
      stopReason: 'cancelled',
    });
    expect(state.toolPublisher).toBe(publisher);
    expect(state.activeCommandUuid).toBe('main');
    const injected = host.beginPrompt('injected', 'stop');
    lifecycle('injected', 'started', true);
    lifecycle('injected', 'cancelled', true);
    lifecycle('main', 'cancelled');
    await expect(main.promise).resolves.toMatchObject({
      stopReason: 'cancelled',
    });
    await expect(injected.promise).resolves.toMatchObject({
      stopReason: 'cancelled',
    });
  });

  // 【補足】messageReplay（合成 user メッセージ isSynthetic）で内部のバックグラウンドターンが始まり、
  // その途中で本物の prompt が取り込まれた場合。バックグラウンドターン自体には応答先が無いが、
  // 取り込まれた prompt にはそのターンの結果（ここでは refusal）を返す必要がある。
  it('settles a real prompt consumed during an internal background turn', async () => {
    const { host, state, lifecycle, result } = fixture();
    host.events.emit({
      kind: 'messageReplay',
      commandUuid: 'background',
      message: { type: 'user', isSynthetic: true },
    });
    await state.eventChain;
    const injected = host.beginPrompt('injected', 'stop');
    lifecycle('injected', 'started', true);
    lifecycle('injected', 'completed', true);
    result({ subtype: 'success', stop_reason: 'refusal' });
    await expect(injected.promise).resolves.toMatchObject({
      stopReason: 'refusal',
    });
    expect(state.pendingCommands.size).toBe(0);
  });

  // 【補足】同じくバックグラウンドターンが失敗した場合（失敗 result / turnFailed イベント）、
  // 取り込まれた prompt は 500 エラーで reject されること。
  it.each(['result', 'turnFailed'])('rejects a prompt consumed by a failed background turn (%s)', async (source) => {
    const { host, state, lifecycle, result } = fixture();
    host.events.emit({ kind: 'messageReplay', commandUuid: 'background', message: { type: 'user', isSynthetic: true } });
    await state.eventChain;
    const injected = host.beginPrompt('injected', 'stop');
    const settled = Promise.allSettled([injected.promise]);
    lifecycle('injected', 'started', true);
    if (source === 'result') result({ subtype: 'error_during_execution', errors: ['upstream failed'] });
    else host.events.emit({ kind: 'turnFailed', error: new Error('upstream failed') });
    await state.eventChain;
    expect((await settled)[0]).toMatchObject({ status: 'rejected', reason: { code: 500 } });
    expect(state.pendingCommands.size).toBe(0);
  });

  // 【補足】cancelPendingPrompts()（利用者の取消）でも dispose()（セッション破棄）でも、main / injected / queued の
  // すべての保留 prompt が cancelled で解決され、保留が残らないこと（クライアントの応答待ちが永遠に終わらない事態の防止）。
  it.each(['cancel', 'dispose'])(
    'cleans up all pending prompts on %s',
    async (action) => {
      const { host, state, lifecycle } = fixture();
      const handles = ['main', 'injected', 'queued'].map((uuid) =>
        host.beginPrompt(uuid, 'hello'),
      );
      lifecycle('main', 'started');
      lifecycle('injected', 'started', true);
      await state.eventChain;
      if (action === 'cancel') await host.cancelPendingPrompts();
      else await host.dispose();
      for (const handle of handles)
        await expect(handle.promise).resolves.toMatchObject({
          stopReason: 'cancelled',
        });
      expect(state.pendingCommands.size).toBe(0);
    },
  );
});
