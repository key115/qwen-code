/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: イベント詳細度モード（LiveReplayMode = 'full' | 'summary'）の検証。
// 'summary' モードでは、サブエージェント等の入れ子イベント（`_meta.parentToolCallId` を持つ子イベント）を
// クライアントへ流さず、要約（最終結果など）だけを残す。モードは次の 3 か所で指定される:
//   - loadSession() の compactedReplayMode / liveReplayMode（再生応答の投影方式）
//   - sendPrompt() の eventDetailMode（そのプロンプト実行中のライブイベントの投影方式）
//   - enqueueMidTurnMessage() の options.eventDetailMode（メッセージが新しいプロンプトに昇格した場合のみ適用）
// 実装は session-control-plane.ts と eventBus.ts（EventBus.setEventDetailMode / publish）。
// 「persistence acknowledgements（永続化の確認応答）無し」とは、ここではトランスクリプト保存の確認を
// 前提にしない構成で要約 API を検証するという意味【推測】。
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import type { BridgeEvent } from './eventBus.js';

describe('summary API without persistence acknowledgements', () => {
  // 【補足】コールド load（子プロセスの session/load 応答の loadReplay から復元）と、既にアタッチ済みの
  // セッションへの load（永続トランスクリプトのページ読み込み）の両方で、compactedReplayMode に応じて
  // 入れ子の 'nested detail' が含まれる/除かれることを確認する（summary → full → summary の順で切り替え）。
  // 'main prompt' と Agent ツールの最終結果 'final answer'・'tokenCount' は要約でも残る。
  // 最後に元の updates 配列が structuredClone（深いコピー）と等しいままか確認し、
  // 投影処理が入力オブジェクトを破壊的に書き換えていないこと（full の再読み込みで欠けないこと）を保証する。
  it('projects cold and attached load responses without modifying full history', async () => {
    const updates = [
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'main prompt' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'nested detail' },
        _meta: { parentToolCallId: 'agent-1' },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'agent-1',
        title: 'Agent',
        kind: 'other',
        status: 'completed',
        rawOutput: {
          type: 'task_execution',
          result: 'final answer',
          tokenCount: 123,
          toolCalls: ['nested-tool'],
        },
      },
    ];
    const original = structuredClone(updates);
    const handle = makeChannel({
      loadSessionImpl: () => ({
        _meta: { 'qwen.session.loadReplay': { v: 1, updates } },
      }),
      extMethodImpl: (_method, params) => ({
        v: 1,
        sessionId: params['sessionId'],
        events: updates.map((data) => ({ v: 1, type: 'session_update', data })),
        hasMore: false,
      }),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const request = {
        sessionId: 'summary-api',
        workspaceCwd: WS_A,
        historyReplay: 'response' as const,
        historyPageSize: 200,
      };
      for (const mode of ['summary', 'full', 'summary'] as const) {
        const loaded = await bridge.loadSession({
          ...request,
          compactedReplayMode: mode,
        });
        const replay = JSON.stringify(loaded.compactedReplay);
        expect(replay).toContain('main prompt');
        expect(replay).toContain('final answer');
        expect(replay.includes('nested detail')).toBe(mode === 'full');
        expect(replay).toContain('tokenCount');
      }
      expect(updates).toEqual(original);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】不正なモード値は、子プロセスのチャネル作成やプロンプト受け付けの前に弾かれることを確認する。
  // loadSession は JSON-RPC の Invalid params（-32602）で reject、sendPrompt は同期的に例外を投げ、
  // どちらの場合も channelFactory が一度も呼ばれない（無駄な子プロセス起動が無い）。
  // `'invalid' as never` は型チェックを通すためのキャスト（実行時に不正値を渡す検証のため）。
  it('rejects invalid modes before channel creation or prompt admission', async () => {
    const channelFactory = vi.fn(async () => makeChannel().channel);
    const bridge = makeBridge({ channelFactory });
    try {
      await expect(
        bridge.loadSession({
          sessionId: 'invalid',
          workspaceCwd: WS_A,
          compactedReplayMode: 'invalid' as never,
        }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(() =>
        bridge.sendPrompt('invalid', {
          sessionId: 'invalid',
          prompt: [{ type: 'text', text: 'hello' }],
          eventDetailMode: 'invalid' as never,
        }),
      ).toThrow('Invalid eventDetailMode');
      expect(channelFactory).not.toHaveBeenCalled();
    } finally {
      await bridge.shutdown();
    }
  });
});

// 【補足】外部から resolve できる Promise（ゲート）を作るヘルパー。偽エージェントの prompt 処理を
// テスト側が開けるまで止めておくのに使う。
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】キューに積まれた後続メッセージ／プロンプトのモードが保持され、実行中のプロンプトのモードは
// 変わらないことを検証する。最初のプロンプトは mode と逆のモードで実行し、その子イベント 'first-child' は
// 最初のモードで、後続（2 番目の prompt 呼び出し）の 'next-child' は mode で投影されるかを見る。
//   - midTurn=true: enqueueMidTurnMessage でターン途中メッセージを積む。同じモードなら受理、異なるモードは
//     拒否（accepted=false）。モード省略（undefined）は 'full' 扱いなので、mode==='full' のときだけ受理される。
//     【推測】キュー内のメッセージはまとめて 1 つのプロンプトに昇格するため、モードを混在させられない。
//   - midTurn=false: 通常の sendPrompt でキュー待ちにする（promptId 'mid'）。
// 最後に、eventDetailMode がブリッジ内部の設定であり、子プロセスへの prompt 要求には一切含まれないことも確認する。
it.each([
  ['full', true],
  ['summary', true],
  ['full', false],
  ['summary', false],
] as const)(
  'preserves %s queued mode without changing the running prompt (mid-turn=%s)',
  async (mode, midTurn) => {
    const held = gate();
    const promoted = gate();
    const events: BridgeEvent[] = [];
    const handle = makeChannel({
      promptImpl: async (p, agent) => {
        const first = agent.promptCalls.length === 1;
        await (first ? held.promise : promoted.promise);
        await handle.agentConnection.sessionUpdate({
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: first ? 'first-child' : 'next-child',
            },
            _meta: { parentToolCallId: 'agent' },
          },
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    let collect: Promise<void> | undefined;
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      collect = (async () => {
        for await (const event of bridge.subscribeEvents(sessionId))
          events.push(event);
      })();
      const first = bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'held' }],
        eventDetailMode: mode === 'summary' ? 'full' : 'summary',
      });
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      // 【補足】promptId（messageId）'mid' のターン途中メッセージを積むヘルパー。戻り値は { accepted, ... }。
      const enqueue = (eventDetailMode: 'full' | 'summary' | undefined) =>
        bridge.enqueueMidTurnMessage(sessionId, 'follow up', undefined, 'mid', {
          eventDetailMode,
        });
      const queued = midTurn
        ? undefined
        : bridge.sendPrompt(
            sessionId,
            {
              sessionId,
              prompt: [{ type: 'text', text: 'follow up' }],
              eventDetailMode: mode,
            },
            undefined,
            { promptId: 'mid' },
          );
      if (midTurn) {
        expect(enqueue(mode).accepted).toBe(true);
        expect(enqueue(mode).accepted).toBe(true);
        expect(enqueue(mode === 'summary' ? 'full' : 'summary').accepted).toBe(
          false,
        );
        expect(enqueue(undefined).accepted).toBe(mode === 'full');
      }
      // 【補足】最初のプロンプトを終わらせると、キューの内容が 2 番目の prompt 呼び出しに昇格する。
      // 昇格後（実行中）も、同じモードのメッセージは受理・逆のモードは拒否されることを確認する。
      held.resolve();
      await first;
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(2));
      if (midTurn) {
        expect(enqueue(mode).accepted).toBe(true);
        expect(enqueue(mode === 'summary' ? 'full' : 'summary').accepted).toBe(
          false,
        );
      }
      promoted.resolve();
      await queued;
      await vi.waitFor(() =>
        expect(
          events.some(
            (e) => e.type === 'turn_complete' && e.promptId === 'mid',
          ),
        ).toBe(true),
      );
      expect(JSON.stringify(events).includes('first-child')).toBe(
        mode === 'summary',
      );
      expect(JSON.stringify(events).includes('next-child')).toBe(
        mode === 'full',
      );
      expect(
        handle.agent.promptCalls.every((p) => !('eventDetailMode' in p)),
      ).toBe(true);
    } finally {
      held.resolve();
      promoted.resolve();
      await bridge.shutdown();
      await collect;
    }
  },
);

// 【補足】summary モードのターン途中メッセージの 2 つの経路を検証する。
//   - idle: セッションがアイドルなので、メッセージは新しいプロンプトに昇格し summary が適用される
//     → 子イベント 'child-probe' は流れない。
//   - drain: 実行中（既定 full）のターンに対し、子プロセスが拡張メソッド `craft/drainMidTurnQueue` で
//     キューを取り出してそのターン内で消化する → 新しいプロンプトは作られず、既存ターンのモード（full）は
//     変わらないので 'child-probe' は流れる。
// どちらの経路でも prompt 呼び出しは 1 回だけであることも確認する。
it.each(['idle', 'drain'] as const)(
  'handles summary mid-turn %s without changing an existing turn',
  async (path) => {
    const held = gate();
    const events: BridgeEvent[] = [];
    const handle = makeChannel({
      promptImpl: async (p) => {
        await held.promise;
        await handle.agentConnection.sessionUpdate({
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'child-probe' },
            _meta: { parentToolCallId: 'agent' },
          },
        });
        return { stopReason: 'end_turn' };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    let collect: Promise<void> | undefined;
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      collect = (async () => {
        for await (const e of bridge.subscribeEvents(sessionId)) events.push(e);
      })();
      const running =
        path === 'drain'
          ? bridge.sendPrompt(sessionId, {
              sessionId,
              prompt: [{ type: 'text', text: 'held' }],
            })
          : undefined;
      if (running)
        await vi.waitFor(() =>
          expect(handle.agent.promptCalls).toHaveLength(1),
        );
      expect(
        bridge.enqueueMidTurnMessage(sessionId, 'follow up', undefined, 'mid', {
          eventDetailMode: 'summary',
        }).accepted,
      ).toBe(true);
      if (running)
        await handle.agentConnection.extMethod('craft/drainMidTurnQueue', {
          sessionId,
        });
      held.resolve();
      await running;
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === 'turn_complete')).toBe(true),
      );
      expect(handle.agent.promptCalls).toHaveLength(1);
      expect(JSON.stringify(events).includes('child-probe')).toBe(
        path === 'drain',
      );
    } finally {
      held.resolve();
      await bridge.shutdown();
      await collect;
    }
  },
);

// 【補足】summary モードのプロンプトが成功・エラー・キャンセルのいずれで終わっても、終了後はバスのモードが
// 既定の full に戻ることを検証する（戻し忘れると以降の全イベントが要約され続けてしまう）。
// 確認は 2 段階: 1) ターン外（アイドル時）に流した子イベント 'idle-full-child' が届く、
// 2) モード指定なしの次のプロンプト中の子イベント 'default-full-child' が届く。
// error では JSON-RPC の Internal error（-32603）、cancel では cancelSession() → 偽エージェントの
// cancelImpl がゲートを開け stopReason 'cancelled' になる。`.catch((e) => e)` でエラーも値として受け取っている。
it.each(['success', 'error', 'cancel'] as const)(
  'restores full after a summary prompt %s',
  async (outcome) => {
    const held = gate();
    const events: BridgeEvent[] = [];
    const handle = makeChannel({
      promptImpl: async (p, agent) => {
        if (agent.promptCalls.length === 1) {
          await held.promise;
          if (outcome === 'error') throw new Error('provider failed');
          return {
            stopReason: outcome === 'cancel' ? 'cancelled' : 'end_turn',
          };
        }
        await handle.agentConnection.sessionUpdate({
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'default-full-child' },
            _meta: { parentToolCallId: 'agent' },
          },
        });
        return { stopReason: 'end_turn' };
      },
      cancelImpl: () => held.resolve(),
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    let collect: Promise<void> | undefined;
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      collect = (async () => {
        for await (const e of bridge.subscribeEvents(sessionId)) events.push(e);
      })();
      const first = bridge
        .sendPrompt(sessionId, {
          sessionId,
          prompt: [{ type: 'text', text: 'first' }],
          eventDetailMode: 'summary',
        })
        .catch((e: unknown) => e);
      await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
      if (outcome === 'cancel') await bridge.cancelSession(sessionId);
      else held.resolve();
      const result = await first;
      if (outcome === 'error') expect(result).toMatchObject({ code: -32603 });
      else
        expect(result).toMatchObject({
          stopReason: outcome === 'cancel' ? 'cancelled' : 'end_turn',
        });
      await handle.agentConnection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'idle-full-child' },
          _meta: { parentToolCallId: 'agent' },
        },
      });
      await vi.waitFor(() =>
        expect(JSON.stringify(events)).toContain('idle-full-child'),
      );
      await bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'next' }],
      });
      await vi.waitFor(() =>
        expect(JSON.stringify(events)).toContain('default-full-child'),
      );
    } finally {
      held.resolve();
      await bridge.shutdown();
      await collect;
    }
  },
);

// 【補足】enqueueMidTurnMessage に不正なモードを渡すと 'Invalid eventDetailMode' を含む例外になり、
// プロンプトは一切発行されないことを確認する。
it('reports invalid mid-turn mode in the diagnostic message', async () => {
  const handle = makeChannel();
  const bridge = makeBridge({ channelFactory: async () => handle.channel });
  try {
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(() =>
      bridge.enqueueMidTurnMessage(sessionId, 'hello', undefined, undefined, {
        eventDetailMode: 'invalid' as never,
      }),
    ).toThrow('Invalid eventDetailMode');
    expect(handle.agent.promptCalls).toHaveLength(0);
  } finally {
    await bridge.shutdown();
  }
});

// 【補足】子イベントの投影は「そのイベントを発行（publish）した時点のモード」で決まり、
// 子イベントを生んだ元のプロンプトのモードでは決まらないことを検証する。
// summary → full → summary の 3 プロンプトを順に実行し、各プロンプト実行中に古い親（'agent-from-first-prompt'）の
// 遅れて届いた子イベントを流すと、そのプロンプトが full のときだけ届く。プロンプト終了後（アイドル＝full）に
// 流した子イベントは常に届く。
// publishLate は子イベントの直後に親なしの 'checkpoint-…' イベントを流し、それが届くまで待つことで、
// 「子イベントが捨てられた」ことを（タイミングに依存せず）確定させてから判定している。
it('projects late child events using the mode at publication, not the originating prompt', async () => {
  let held = gate();
  const events: BridgeEvent[] = [];
  const handle = makeChannel({
    promptImpl: async () => {
      await held.promise;
      return { stopReason: 'end_turn' };
    },
  });
  const bridge = makeBridge({ channelFactory: async () => handle.channel });
  let collect: Promise<void> | undefined;
  try {
    const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    collect = (async () => {
      for await (const event of bridge.subscribeEvents(sessionId))
        events.push(event);
    })();
    const publishLate = async (label: string) => {
      await handle.agentConnection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: label },
          _meta: { parentToolCallId: 'agent-from-first-prompt' },
        },
      });
      await handle.agentConnection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `checkpoint-${label}` },
        },
      });
      await vi.waitFor(() =>
        expect(JSON.stringify(events)).toContain(`checkpoint-${label}`),
      );
      return events.some((event) => {
        const data = event.data as { update?: { content?: { text?: string } } };
        return data?.update?.content?.text === label;
      });
    };
    for (const [index, mode] of (
      ['summary', 'full', 'summary'] as const
    ).entries()) {
      held = gate();
      const prompt = bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: `prompt-${index}` }],
        eventDetailMode: mode,
      });
      await vi.waitFor(() =>
        expect(handle.agent.promptCalls).toHaveLength(index + 1),
      );
      expect(await publishLate(`late-${index}`)).toBe(mode === 'full');
      held.resolve();
      await prompt;
      expect(await publishLate(`idle-${index}`)).toBe(true);
    }
  } finally {
    held.resolve();
    await bridge.shutdown();
    await collect;
  }
});
