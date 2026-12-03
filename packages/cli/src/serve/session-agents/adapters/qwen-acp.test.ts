/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./qwen-acp.ts（プログラム 'qwen' 用アダプター。デーモン自身の ACP ブリッジ上の
// 「隠しセッション」でターンを実行する）の単体テスト。本物のブリッジや子プロセスは使わず、
// vi.fn() で作ったモックのブリッジ（QwenAcpAdapterBridge の必要部分だけ）を渡す。
// 主な検証対象: ツールのライフサイクル通知の扱い、停止（AbortSignal）時のキャンセルと権限リクエスト拒否、
// リスナーの後始末、ターン終端が来ないときの打ち切り、エラー詳細の取り出し、権限確認の直列化と選択肢の制限。

import { describe, expect, it, vi } from 'vitest';
import type {
  AgentAdapterEvent,
  SessionAgentPermissionPrompt,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { AGENT_SESSION_SOURCE_TYPE } from '../../../runtime/agent-session-source.js';
import { createQwenAcpAdapter, type QwenAcpAdapterBridge } from './qwen-acp.js';

const WS = '/ws';
const AGENT_ID = 'ag_alice';
const SESSION_ID = 'agent-session-1';

/** A session event stream the test feeds by hand. （テストが手動でイベントを流し込むセッションイベントストリーム） */
// 【補足】ブリッジの subscribeEvents を模擬する。push() でキューに積むと、待機中の非同期ジェネレーター
// （`async *`、for await で 1 件ずつ取り出せる関数）を wake で起こして yield する。
// signal が abort されたら待機を解いてループを抜け、ストリームを終了する。
function eventFeed() {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  return {
    push(event: unknown) {
      queue.push(event);
      wake?.();
    },
    async *subscribeEvents(_sessionId: string, opts: { signal: AbortSignal }) {
      while (!opts.signal.aborted) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        wake = undefined;
      }
    },
  };
}

/**
 * A bridge whose turn keeps "thinking": `sendPrompt` never settles on its
 * own (it settles only when the turn ends; set `promptSettles` for a turn
 * that ends) and the turn stays `running` until the test ends it.
 *
 * 日本語
 * ターンが「考え続ける」ブリッジ: `sendPrompt` は自分からは決着しない（ターンが終わったときにだけ決着する。
 * 終わるターンにしたいときは `promptSettles` を設定する）。ターンはテストが終わらせるまで `running` のまま。
 *
 * 【補足】モックの中身:
 * - listWorkspaceSessions: 既に隠しセッション（sourceType: agent, sourceId: ag_alice）が存在すると返す
 *   → アダプターは新規作成せずにそのセッションを使う。
 * - sendPrompt: 渡された promptId を turn に記録する（テストは turn.promptId が入るのを待って送信済みと判断する）。
 * - getSessionTurnStatus: turn.state を返す。テストが state を 'completed' / 'cancelled' にするとターン終端になる。
 * - getSessionStatsStatus: 常に失敗（トークン統計が取れなくてもターン結果に影響しないことの前提）。
 * - permissionEvent: 指定 ID の権限リクエストイベント（allow_once / reject_once の 2 択）を作る。
 */
function thinkingBridge() {
  const feed = eventFeed();
  const turn: {
    promptId?: string;
    state: 'running' | 'completed' | 'cancelled';
    promptSettles?: boolean;
  } = {
    state: 'running',
  };
  const bridge = {
    listWorkspaceSessions: vi.fn(() => [
      {
        sessionId: SESSION_ID,
        sourceType: AGENT_SESSION_SOURCE_TYPE,
        sourceId: AGENT_ID,
        hasActivePrompt: true,
      },
    ]),
    spawnOrAttach: vi.fn(),
    resumeSession: vi.fn(),
    closeSession: vi.fn(async () => {}),
    subscribeEvents: vi.fn(feed.subscribeEvents),
    sendPrompt: vi.fn(
      (
        _sessionId: string,
        _req: unknown,
        _signal: AbortSignal | undefined,
        context: { promptId?: string } | undefined,
      ) => {
        turn.promptId = context?.promptId;
        return turn.promptSettles
          ? Promise.resolve()
          : new Promise<void>(() => {});
      },
    ),
    cancelSession: vi.fn(async () => {}),
    getSessionTurnStatus: vi.fn(async () =>
      turn.promptId
        ? { sessionId: SESSION_ID, promptId: turn.promptId, state: turn.state }
        : undefined,
    ),
    respondToSessionPermission: vi.fn(() => true),
    getSessionStatsStatus: vi.fn(async () => {
      throw new Error('no stats');
    }),
  };
  const permissionEvent = (requestId: string) => ({
    type: 'permission_request',
    promptId: turn.promptId,
    data: {
      requestId,
      toolCall: { title: 'Run marker', kind: 'execute' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  return { bridge, feed, turn, permissionEvent };
}

describe('createQwenAcpAdapter', () => {
  // 【補足】ツールのライフサイクル通知（_meta.toolLifecycle のみで status も content も持たない tool_call_update）の扱い。
  // 既知のツール呼び出し 'known' に対しても、開始通知の無い 'orphan' に対しても、step イベントを新たに作ったり
  // 重複して出したりしないことを確認する。結果として step は最初の tool_call 由来の 1 件だけになる。
  // 最後に state を cancelled にして abort し、ターンを終わらせる。
  it('ignores orphan and known tool lifecycle frames without creating or repeating steps', async () => {
    const { bridge, feed, turn } = thinkingBridge();
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      sessionExists: async () => true,
    });
    const events: AgentAdapterEvent[] = [];
    const controller = new AbortController();
    const result = adapter.runTurn({
      prompt: 'run',
      nativeSessionId: SESSION_ID,
      cwd: WS,
      signal: controller.signal,
      onEvent: (event) => events.push(event),
      awaitPermission: async () => 'yes',
    });
    await vi.waitFor(() => expect(turn.promptId).toBeDefined());
    const push = (update: unknown) =>
      feed.push({
        type: 'session_update',
        promptId: turn.promptId,
        data: { update },
      });
    push({
      sessionUpdate: 'tool_call',
      toolCallId: 'known',
      title: 'Shell',
      status: 'in_progress',
    });
    for (const toolCallId of ['known', 'orphan'])
      push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        _meta: { toolLifecycle: { v: 1, phase: 'ended' } },
      });
    push({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'done' },
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === 'text_delta')).toBe(true),
    );
    expect(events.filter((event) => event.type === 'step')).toEqual([
      {
        type: 'step',
        step: { id: 'known', title: 'Shell', status: 'running' },
      },
    ]);
    turn.state = 'cancelled';
    controller.abort();
    await expect(result).resolves.toMatchObject({ status: 'cancelled' });
  });

  // 【補足】停止時の振る舞いの検証。手順:
  // 1. ラン停止のシグナルがそのまま sendPrompt の第 3 引数として渡されている（ブリッジ経由で子へキャンセルが届く）。
  // 2. 権限リクエスト p1 がユーザーに出された状態で abort → bridge.cancelSession が呼ばれ、
  //    未回答の p1 には 'cancelled' で応答する（応答しないとネイティブのターンが終息できない）。
  // 3. 終息中に届いた p2 はユーザーに見せずに即 'cancelled' で拒否する（asked / permission_request は p1 のみ）。
  // 4. sendPrompt は決着しないままでも、ターン状態が cancelled になれば結果を返し、cancelSession は 1 回だけ。
  it('cancels the native turn when the run is stopped, and refuses its permission requests', async () => {
    const { bridge, feed, turn, permissionEvent } = thinkingBridge();
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      sessionExists: async () => true,
    });
    const controller = new AbortController();
    const events: AgentAdapterEvent[] = [];
    const asked: string[] = [];
    // Like the orchestrator: an open question is rejected when the run stops.
    // オーケストレーターと同様に: ランが止まると未回答の問い合わせは reject される。
    const awaitPermission = (prompt: SessionAgentPermissionPrompt) =>
      new Promise<string>((_resolve, reject) => {
        asked.push(prompt.requestId);
        controller.signal.addEventListener(
          'abort',
          () => reject(new Error('cancelled')),
          { once: true },
        );
      });
    const result = adapter.runTurn({
      prompt: 'think hard',
      nativeSessionId: SESSION_ID,
      cwd: WS,
      signal: controller.signal,
      onEvent: (event) => events.push(event),
      awaitPermission,
    });

    await vi.waitFor(() => expect(turn.promptId).toBeDefined());
    // The stop signal reaches the bridge with the prompt.
    // 停止シグナルはプロンプトと一緒にブリッジへ届く。
    expect(bridge.sendPrompt.mock.calls[0]![2]).toBe(controller.signal);
    feed.push(permissionEvent('p1'));
    await vi.waitFor(() => expect(asked).toEqual(['p1']));

    controller.abort();
    await vi.waitFor(() =>
      expect(bridge.cancelSession).toHaveBeenCalledWith(SESSION_ID),
    );
    // The open question is answered `cancelled`, so the turn can wind down.
    // 未回答の問い合わせには `cancelled` で答えるので、ターンは終息できる。
    await vi.waitFor(() =>
      expect(bridge.respondToSessionPermission).toHaveBeenCalledWith(
        SESSION_ID,
        'p1',
        { outcome: { outcome: 'cancelled' } },
        undefined,
      ),
    );

    // Winding down, the turn asks again: refused, never shown.
    // 終息中にターンが再び尋ねてくる: 拒否し、決して（人に）表示しない。
    feed.push(permissionEvent('p2'));
    await vi.waitFor(() =>
      expect(bridge.respondToSessionPermission).toHaveBeenCalledWith(
        SESSION_ID,
        'p2',
        { outcome: { outcome: 'cancelled' } },
        undefined,
      ),
    );
    expect(asked).toEqual(['p1']);
    expect(
      events.flatMap((event) =>
        event.type === 'permission_request' ? [event.prompt.requestId] : [],
      ),
    ).toEqual(['p1']);

    turn.state = 'cancelled';
    await expect(result).resolves.toMatchObject({
      status: 'cancelled',
      nativeSessionId: SESSION_ID,
    });
    // The pending `sendPrompt` never settled: the adapter stopped waiting.
    // 保留中の `sendPrompt` は決着しなかった: アダプターは待つのをやめた。
    expect(bridge.cancelSession).toHaveBeenCalledTimes(1);
  });

  // 【補足】リスナーの後始末の検証。ターンが正常完了したら、ランのシグナルに登録した 'abort' リスナーを
  // removeEventListener で外す。シグナルが再利用された場合に、終わったターンへ cancelSession が飛ぶ
  // （＝無関係な次のターンを止めてしまう）のを防ぎ、リスナーの蓄積（メモリリーク）も防ぐため。
  // vi.spyOn で addEventListener / removeEventListener の呼び出しを記録し、同じリスナー関数が外されたかを比べる。
  it('drops its stop listener from the run signal when the turn completes', async () => {
    const { bridge, turn } = thinkingBridge();
    turn.state = 'completed';
    turn.promptSettles = true;
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      sessionExists: async () => true,
    });
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(
      adapter.runTurn({
        prompt: 'quick one',
        nativeSessionId: SESSION_ID,
        cwd: WS,
        signal: controller.signal,
        onEvent: () => {},
        awaitPermission: () => new Promise<string>(() => {}),
      }),
    ).resolves.toMatchObject({ status: 'completed' });
    const listeners = added.mock.calls
      .filter(([type]) => type === 'abort')
      .map(([, listener]) => listener);
    expect(listeners).toHaveLength(1);
    expect(removed).toHaveBeenCalledWith('abort', listeners[0]);
    // Stopping the (reused) signal later reaches no ended turn.
    // 後で（再利用された）シグナルを止めても、終了済みのターンには届かない。
    controller.abort();
    expect(bridge.cancelSession).not.toHaveBeenCalled();
  });

  // 【補足】停止後にターンがいつまでも終端（cancelled / completed）に達しない場合でも、cancelSettleMs（300ms）で
  // 見切りをつけて cancelled を返すことを確認する。ブリッジ側が応答しなくてもランが永久に終わらない事態を防ぐ。
  it('reports cancelled when the turn does not settle in time after a stop', async () => {
    const { bridge, turn } = thinkingBridge();
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      cancelSettleMs: 300,
      sessionExists: async () => true,
    });
    const controller = new AbortController();
    const result = adapter.runTurn({
      prompt: 'think hard',
      nativeSessionId: SESSION_ID,
      cwd: WS,
      signal: controller.signal,
      onEvent: () => {},
      awaitPermission: () => new Promise<string>(() => {}),
    });
    await vi.waitFor(() => expect(turn.promptId).toBeDefined());
    controller.abort();
    // The turn never reaches its terminal; the run still ends.
    // ターンは終端に達しないが、それでもランは終わる。
    await expect(result).resolves.toMatchObject({ status: 'cancelled' });
    expect(bridge.cancelSession).toHaveBeenCalledWith(SESSION_ID);
  });

  // 【補足】sendPrompt が JSON-RPC の汎用エラー（-32603 Internal error）で失敗したとき、
  // 中身の分からない 'Internal error' ではなく data.details の具体的な原因（プロバイダーの 400 等）を
  // ターンのエラーとして報告することを確認する。`Object.assign(new Error(...), {...})` でエラーに追加プロパティを付けている。
  it('reports the JSON-RPC error detail when the prompt fails', async () => {
    const { bridge } = thinkingBridge();
    // A provider 400 reaches the bridge as a generic internal error whose
    // detail is in `data.details`.
    // プロバイダーの 400 エラーは、詳細を `data.details` に持つ汎用の内部エラーとしてブリッジに届く。
    bridge.sendPrompt.mockImplementation(async () => {
      throw Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { details: '400 Bad Request: model qwen-x not found' },
      });
    });
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      sessionExists: async () => true,
    });
    const result = await adapter.runTurn({
      prompt: 'go',
      nativeSessionId: SESSION_ID,
      cwd: WS,
      signal: new AbortController().signal,
      onEvent: () => {},
      awaitPermission: () => new Promise<string>(() => {}),
    });
    expect(result).toMatchObject({ status: 'failed' });
    expect(result.error).toBe('400 Bad Request: model qwen-x not found');
  });

  // 【補足】権限リクエストの直列化の検証。p1 と p2 を続けて流しても、ユーザーへは p1 だけを出し（answers は 1 件）、
  // p1 に 'yes' と答えてから p2 を出す。p1 への応答はブリッジへ selected / optionId: 'yes' として返される。
  it('puts overlapping permission requests to the person one at a time, without "always"', async () => {
    const { bridge, feed, turn, permissionEvent } = thinkingBridge();
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      cancelSettleMs: 50,
      sessionExists: async () => true,
    });
    const controller = new AbortController();
    const shown: string[] = [];
    const answers = new Map<string, (optionId: string) => void>();
    const result = adapter.runTurn({
      prompt: 'go',
      nativeSessionId: SESSION_ID,
      cwd: WS,
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === 'permission_request') {
          shown.push(event.prompt.requestId);
        }
      },
      awaitPermission: (prompt) =>
        new Promise<string>((resolve) =>
          answers.set(prompt.requestId, resolve),
        ),
    });
    await vi.waitFor(() => expect(turn.promptId).toBeDefined());
    const first = permissionEvent('p1');
    // The hidden session is pinned to the default approval mode, so an
    // "always" grant cannot take effect there: it is not offered.
    // 隠しセッションは既定の承認モードに固定されているので、「常に許可」はそこでは効果を持たない: だから提示しない。
    first.data.options.unshift({
      optionId: 'always',
      name: 'Allow All Edits',
      kind: 'allow_always',
    });
    feed.push(first);
    feed.push(permissionEvent('p2'));
    await vi.waitFor(() => expect(shown).toEqual(['p1']));
    expect(answers.size).toBe(1);
    answers.get('p1')!('yes');
    await vi.waitFor(() => expect(shown).toEqual(['p1', 'p2']));
    expect(bridge.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'p1',
      { outcome: { outcome: 'selected', optionId: 'yes' } },
      undefined,
    );
    controller.abort();
    await expect(result).resolves.toMatchObject({ status: 'cancelled' });
  });

  // 【補足】選択肢のフィルタリングの検証。ブリッジ側が allow_always を含む 3 択を出しても、
  // ユーザーに提示されるのは allow_once / reject_once だけであることを確認する（効かない選択肢を見せない）。
  it('offers no allow_always option', async () => {
    const { bridge, feed, turn, permissionEvent } = thinkingBridge();
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      cancelSettleMs: 50,
      sessionExists: async () => true,
    });
    const controller = new AbortController();
    const prompts: SessionAgentPermissionPrompt[] = [];
    const result = adapter.runTurn({
      prompt: 'go',
      nativeSessionId: SESSION_ID,
      cwd: WS,
      signal: controller.signal,
      onEvent: () => {},
      awaitPermission: (prompt) => {
        prompts.push(prompt);
        return new Promise<string>(() => {});
      },
    });
    await vi.waitFor(() => expect(turn.promptId).toBeDefined());
    const event = permissionEvent('p1');
    event.data.options.unshift({
      optionId: 'always',
      name: 'Allow All Edits',
      kind: 'allow_always',
    });
    feed.push(event);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]!.options.map((option) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
    ]);
    controller.abort();
    await expect(result).resolves.toMatchObject({ status: 'cancelled' });
  });

  // 【補足】権限プロンプトのタイトルを 200 文字に切り詰めることの検証（claude / codex アダプターと揃えた上限）。
  // 巨大なコマンド文字列などで UI やフレームが肥大化するのを防ぐ。
  it('clips a permission prompt title like the other adapters', async () => {
    const { bridge, feed, turn, permissionEvent } = thinkingBridge();
    const adapter = createQwenAcpAdapter({
      bridge: bridge as unknown as QwenAcpAdapterBridge,
      workspaceCwd: WS,
      agentId: AGENT_ID,
      idleCloseMs: 60_000,
      cancelSettleMs: 50,
      sessionExists: async () => true,
    });
    const controller = new AbortController();
    const prompts: SessionAgentPermissionPrompt[] = [];
    const result = adapter.runTurn({
      prompt: 'go',
      nativeSessionId: SESSION_ID,
      cwd: WS,
      signal: controller.signal,
      onEvent: () => {},
      awaitPermission: (prompt) => {
        prompts.push(prompt);
        return new Promise<string>(() => {});
      },
    });
    await vi.waitFor(() => expect(turn.promptId).toBeDefined());
    const event = permissionEvent('p1');
    event.data.toolCall.title = 'r'.repeat(5_000);
    feed.push(event);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]!.title).toBe('r'.repeat(200));
    controller.abort();
    await expect(result).resolves.toMatchObject({ status: 'cancelled' });
  });
});
