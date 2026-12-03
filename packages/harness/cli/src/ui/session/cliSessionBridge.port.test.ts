/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  SessionEvent,
  SessionMessageInput,
  SessionPort,
} from '../../session/sessionPort.js';
import { createSessionMessageChannel } from '../../session/sessionMessageChannel.js';
import { createCliSessionBridge } from './cliSessionBridge.js';
import type { HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: cliSessionBridge.ts（セッションの出来事を TUI の表示状態へ変換する橋渡し役）を、
// 本物の SessionPort の「契約（インターフェース上の約束）」どおりに振る舞う偽セッションにつないで検証する。
// cliSessionBridge.test.ts がブリッジの細かい表示ロジックを見るのに対し、こちらは
// 「SessionPort との配線（送信・中断・購読の順序やエラー伝搬）」に焦点を当てている。
//
// 用語:
// - SessionPort: UI からセッション（ローカル実行でもリモートでもよい）を操作するための抽象インターフェース
//   （session/sessionPort.ts）。observe（出来事の購読）/ submitMessage（送信）/ interrupt（中断）を持つ。
// - optimistic input（楽観的表示）: 送信の完了を待たずに、ユーザー入力を先に履歴へ表示すること。

/** Contract fake: no remote protocol, transport or capability handling. */
// 契約を検証するための代替実装。
// リモートのプロトコル、通信、機能の処理は行わない。
// 【補足】偽セッションの構成:
//   - channel: createSessionMessageChannel で作る本物のイベント配信路。applyEvent で出来事を流し込める。
//   - port.submitMessage: 本物と同じ順序で input_prepared → send_started → (send 実行) →
//     失敗時 send_failed → 必ず send_finished、の出来事を発行する。実際の送信は send スパイに委ねる。
//   - addHistoryItem: ブリッジが確定履歴を書き込む関数。history 配列に記録して検証に使う。
//   - formatRequestError: エラー文言を「リモート用」の文言に差し替えて、どの書式が使われたか見分けられるようにする。
// 戻り値の port は channel そのもの（テストから applyEvent / restore で出来事を直接注入するため）。
function createConnectedSession() {
  const inputs: SessionMessageInput[] = [];
  const history: HistoryItemWithoutId[] = [];
  const send = vi.fn<SessionPort['submitMessage']>(async () => {});
  const interrupt = vi.fn(async () => {});
  const channel = createSessionMessageChannel({
    pendingAssistantText: '',
    activityStatus: 'idle',
  });
  const port: SessionPort = {
    observe: channel.observe,
    interrupt,
    submitMessage: async (message, options) => {
      inputs.push(message);
      channel.applyEvent({ type: 'input_prepared', message });
      channel.applyEvent({ type: 'send_started', messageId: message.id });
      try {
        await send(message, options);
      } catch (error) {
        channel.applyEvent({
          type: 'send_failed',
          messageId: message.id,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        channel.applyEvent({ type: 'send_finished', messageId: message.id });
      }
    },
  };
  const addHistoryItem = vi.fn((item: HistoryItemWithoutId) => {
    history.push(item);
  });
  const bridge = createCliSessionBridge({
    initialState: {
      pendingAssistantText: '',
      workerStatus: 'idle',
      pendingApprovalTools: [],
      pendingDisplayHistory: null,
      historyAvailable: false,
    },
    addHistoryItem,
    port,
    formatRequestError: (operation, message) =>
      `Failed to ${operation === 'submit' ? 'send remote prompt' : 'interrupt remote session'}: ${message}`,
  });
  return {
    port: channel,
    bridge,
    inputs,
    history,
    send,
    interrupt,
    addHistoryItem,
  };
}

const input: SessionMessageInput = {
  id: 'input-1',
  text: 'hello',
  content: [{ type: 'text', text: 'hello' }],
};

describe('CLI bridge message SessionPort wiring', () => {
  // 【補足】ユーザー入力の表示（writer 呼び出し）が、実際の送信（send）より先に行われることを検証。
  // 送信に時間がかかっても入力がすぐ画面に出るようにするため。calls 配列で呼び出し順を記録している。
  it('writes optimistic input before the send operation', async () => {
    const { bridge, send, inputs } = createConnectedSession();
    const calls: string[] = [];
    const writer = vi.fn(() => {
      expect(inputs).toHaveLength(1);
      calls.push('display');
    });
    send.mockImplementationOnce(async () => {
      calls.push('post');
    });
    await bridge.submitMessage(input, undefined, writer);
    expect(calls).toEqual(['display', 'post']);
    expect(writer).toHaveBeenCalledWith({ type: 'user', text: 'hello' });
  });

  // 【補足】hideFromDisplay: true の入力（内部的に送るプロンプトなど）は履歴に表示せず、送信は 1 回だけ行う。
  it('keeps hidden input out of display while sending it once', async () => {
    const { bridge, inputs, history, send } = createConnectedSession();
    await bridge.submitMessage(input, { hideFromDisplay: true });
    expect(history).toEqual([]);
    expect(inputs).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  });

  // 【補足】再送（リトライ）時などに、元のメッセージオブジェクトとオプション（timestamp 等）を
  // コピーせず同一参照のまま（toBe で参照一致を確認）ポートへ渡すことを検証。画像付きの content も同じ参照。
  // 途中で作り直すと ID や添付データが失われる恐れがあるため。
  it('forwards the original message and retry metadata without displaying another input', async () => {
    const { bridge, send, history } = createConnectedSession();
    const message: SessionMessageInput = {
      id: 'existing-user-uuid',
      text: 'look',
      content: [
        { type: 'text', text: 'look' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
        },
      ],
    };
    const options = {
      timestamp: '2026-10-29T02:00:00.000Z',
      hideFromDisplay: true,
    };
    await bridge.submitMessage(message, options);
    expect(send).toHaveBeenCalledExactlyOnceWith(message, options);
    expect(send.mock.calls[0]![0]).toBe(message);
    expect(send.mock.calls[0]![0].content).toBe(message.content);
    expect(send.mock.calls[0]![1]).toBe(options);
    expect(history).toEqual([]);
  });

  // 【補足】送信失敗時: 先に表示した入力は消さずに残し、エラーを履歴に表示したうえで、
  // 同じエラーオブジェクトを呼び出し元へ再スロー（rejects.toBe で同一性を確認）する。
  it('keeps optimistic input on send failure, displays the original error and rethrows', async () => {
    const { bridge, history, send } = createConnectedSession();
    const failure = new Error('send failed');
    send.mockRejectedValueOnce(failure);
    await expect(bridge.submitMessage(input)).rejects.toBe(failure);
    expect(history).toEqual([
      { type: 'user', text: 'hello' },
      { type: 'error', text: 'Failed to send remote prompt: send failed' },
    ]);
  });

  // 【補足】呼び出し側が writer を渡した場合は、入力表示もエラー表示もその writer に書き、
  // 既定の addHistoryItem には書かない。表示先を呼び出し時点の履歴に固定するため。
  it('uses the caller history writer for both optimistic input and its failure', async () => {
    const { bridge, addHistoryItem, send } = createConnectedSession();
    send.mockRejectedValueOnce(new Error('failed'));
    const currentWriter = vi.fn();
    await expect(
      bridge.submitMessage(input, undefined, currentWriter),
    ).rejects.toThrow('failed');
    expect(currentWriter.mock.calls).toEqual([
      [{ type: 'user', text: 'hello' }],
      [{ type: 'error', text: 'Failed to send remote prompt: failed' }],
    ]);
    expect(addHistoryItem).not.toHaveBeenCalled();
  });

  // 【補足】observeSession() を 2 回呼んでも購読は 1 つだけ。dispose() は購読を外すだけで、
  // セッションを中断・送信しない。再び observe すると、購読していなかった間の差分（' two'）も
  // チャンネルの現在状態から取り込まれて 'one two' になることを検証。
  it('subscribes once and releases observation without interrupting the session', () => {
    const { bridge, port, interrupt, send } = createConnectedSession();
    bridge.observeSession();
    bridge.observeSession();
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'text_delta', text: 'one' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    expect(bridge.getSnapshot().pendingAssistantText).toBe('one');
    bridge.dispose();
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'text_delta', text: ' two' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    expect(bridge.getSnapshot().pendingAssistantText).toBe('one');
    bridge.observeSession();
    expect(bridge.getSnapshot().pendingAssistantText).toBe('one two');
    expect(interrupt).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  // 【補足】購読を外している間にメッセージが完了した場合、再購読時に古い「思考中」表示を消すことを検証。
  // thinking_delta の '**Checking**\nDetails' は「太字の 1 行目 = 件名、残り = 説明」として解析される。
  it('clears stale thinking when observation resumes after the message has completed', () => {
    const { bridge, port } = createConnectedSession();
    bridge.observeSession();
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'thinking_delta', text: '**Checking**\nDetails' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    expect(bridge.getSnapshot().thought).not.toBeNull();
    bridge.dispose();
    port.applyEvent({
      type: 'assistant_message',
      endsTurn: true,
      source: { delivery: 'live', hasDisplayHistory: false },
      content: { text: 'done', thinkingTexts: [] },
    });
    bridge.observeSession();
    expect(bridge.getSnapshot().thought).toBeNull();
    expect(bridge.getSnapshot().pendingHistoryItems).toEqual([]);
  });

  // 【補足】restore（セッションデータの復元・差し替え）で応答テキストは置き換わるが、現在の思考表示は維持される。
  it('preserves the existing current thought when replacing restored session data', () => {
    const { bridge, port } = createConnectedSession();
    bridge.observeSession();
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'thinking_delta', text: '**Checking**\nDetails' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    const previousThought = bridge.getSnapshot().thought;
    port.restore({ pendingAssistantText: 'restored', activityStatus: 'idle' });
    expect(bridge.getSnapshot().thought).toBe(previousThought);
    expect(bridge.getSnapshot().pendingAssistantText).toBe('restored');
  });

  // 【補足】購読開始前に溜まっていた進行中の本文・思考を、購読開始時にスナップショットへ取り込む。
  // まだ確定していないので正式な履歴（history）には書かない。進行中なので workerStatus は 'running'。
  it('initializes from current pending thinking and body without writing formal history', () => {
    const { bridge, port, history } = createConnectedSession();
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'text_delta', text: 'body' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'thinking_delta', text: '**Checking**\nDetails' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    bridge.observeSession();
    expect(bridge.getSnapshot()).toMatchObject({
      pendingAssistantText: 'body',
      thought: { subject: 'Checking', description: 'Details' },
      workerStatus: 'running',
    });
    expect(history).toEqual([]);
  });

  // 【補足】ストリーミングで届いた思考と、完了メッセージに含まれる同じ思考テキストを二重に記録しないことを検証。
  // 最終的な履歴は「思考 1 件 + 最終応答 'final'」になる（'gemini' は AI 応答を表す履歴種別の歴史的な名前）。
  it('projects streamed and complete assistant changes with shared thinking deduplication', () => {
    const { bridge, port, history } = createConnectedSession();
    bridge.observeSession();
    const thinking = '**Checking**\nDetails';
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'thinking_delta', text: thinking },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'text_delta', text: 'streamed' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    port.applyEvent({
      type: 'assistant_message',
      content: { text: 'final', thinkingTexts: [thinking] },
      endsTurn: true,
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    expect(history).toEqual([
      {
        type: 'thinking',
        thought: { subject: 'Checking', description: 'Details' },
      },
      { type: 'gemini', text: 'final' },
    ]);
    expect(bridge.getSnapshot().pendingHistoryItems).toEqual([]);
  });

  // 【補足】ツール結果を含む user_message の履歴方針（messageHistoryPolicy.ts）を検証する:
  //   1. live 配信・表示履歴なし → ツール結果をツールグループとして履歴に追加（synthetic なユーザー本文は表示しない）
  //   2. 表示用履歴（display_history）が別途ある live 配信（hasDisplayHistory: true）→ 重複を避けて追加しない
  //   3. recovery（復元）配信で表示履歴なし → 正式履歴から再生して追加し、保留中の表示も片付ける
  // Extract<Union, 条件> は共用体型から条件に合うメンバー（ここでは type が 'user_message' のもの）だけを取り出す型。
  it('keeps tool-result priority and canonical-history replay policy in the display bridge', () => {
    const { bridge, port, history } = createConnectedSession();
    bridge.observeSession();
    const change: Extract<SessionEvent, { type: 'user_message' }> = {
      type: 'user_message' as const,
      synthetic: true,
      content: { text: 'must not display', images: [] },
      toolResults: [
        {
          toolUse: { id: 'tool-1', name: 'mcp__demo__lookup', input: {} },
          toolResult: { content: 'ok', isError: false },
        },
      ],
      source: { delivery: 'live', hasDisplayHistory: false },
    };
    port.applyEvent(change);
    expect(history).toEqual([expect.objectContaining({ type: 'tool_group' })]);
    bridge.apply({
      type: 'display_history',
      change: { type: 'pending', items: [{ type: 'gemini', text: 'overlay' }] },
    });
    port.applyEvent({
      ...change,
      source: { delivery: 'live', hasDisplayHistory: true },
    });
    expect(history).toHaveLength(1);
    port.applyEvent({
      ...change,
      source: { delivery: 'recovery', hasDisplayHistory: false },
    });
    expect(history).toHaveLength(2);
    expect(bridge.getSnapshot().pendingHistoryItems).toEqual([]);
  });

  // 【補足】中断要求が失敗したらエラーを履歴に表示するが、進行中の応答テキストは消さない
  // （実際には止まっていないので表示を保つ）。interrupt は投げっぱなしなので vi.waitFor で結果を待つ。
  it('reports interrupt failure without clearing an active message', async () => {
    const { bridge, port, interrupt, history } = createConnectedSession();
    bridge.observeSession();
    port.applyEvent({
      type: 'assistant_stream',
      delta: { type: 'text_delta', text: 'pending' },
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    interrupt.mockRejectedValueOnce(new Error('failed'));
    bridge.interrupt();
    await vi.waitFor(() =>
      expect(history).toEqual([
        { type: 'error', text: 'Failed to interrupt remote session: failed' },
      ]),
    );
    expect(bridge.getSnapshot().pendingAssistantText).toBe('pending');
  });
});
