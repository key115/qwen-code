/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  ContentBlock,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import {
  DaemonIdeConnection,
  type DaemonIdeEvent,
  type DaemonIdeSessionClient,
} from './daemonIdeConnection.js';
import { logger } from '../utils/logger.js';

// 【補足】このファイルの役割: DaemonIdeConnection（daemonIdeConnection.ts）のユニットテスト。
// DaemonIdeConnection は、CLI を子プロセス + 標準入出力で動かす AcpConnection の代わりに、
// HTTP デーモン（qwen serve）のセッションへ接続する試作（spike）の接続クラス。
// プロンプト送信は HTTP、エージェントからの通知はイベントストリーム（session.events()）で受け取り、
// 「イベントポンプ」が 1 件ずつ取り出して onSessionUpdate / onPermissionRequest などへ振り分ける。
// 本物のデーモンには接続せず、sessionFactory に偽のセッション（FakeSession）を返させ、
// イベントは EventQueue（テスト側から push できる非同期イテレーター）で流し込む。
// 主な検証観点:
//   - 接続（URL 検証・並行 connect の直列化）とイベントの転送、lastEventId（再送位置）の更新
//   - ツール実行の許可要求 / ユーザーへの質問への応答（不正・失敗時は安全側の「キャンセル」）
//   - session_died やストリーム終了・失敗を切断として通知すること

// 【補足】テスト用のイベントキュー。AsyncGenerator を自前実装し、`for await (const e of queue)` で
// 読めるようにしている。動作:
//   - next(): 溜まっているイベントがあれば返す。なければ Promise を作って待機者（waiters）に積み、
//     push() されるまで待つ（= ネットワークからの到着待ちを再現）
//   - push(): 待機者がいればその Promise を即 resolve、いなければ events に溜める
//   - close(): ストリーム終了（done: true）を待機者全員に返す
//   - fail(): 以後の next() をエラーにし、待機者全員を reject する（= 通信断を再現）
// Java の BlockingQueue を非同期（Promise）で作ったようなもの。
class EventQueue implements AsyncGenerator<DaemonIdeEvent> {
  private events: DaemonIdeEvent[] = [];
  private waiters: Array<{
    resolve: (value: IteratorResult<DaemonIdeEvent>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown;

  async next(): Promise<IteratorResult<DaemonIdeEvent>> {
    if (this.failure) {
      throw this.failure;
    }
    const event = this.events.shift();
    if (event) {
      return { done: false, value: event };
    }
    if (this.closed) {
      return { done: true, value: undefined };
    }
    return await new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async return(): Promise<IteratorResult<DaemonIdeEvent>> {
    this.close();
    return { done: true, value: undefined };
  }

  async throw(error?: unknown): Promise<IteratorResult<DaemonIdeEvent>> {
    this.close();
    throw error;
  }

  [Symbol.asyncIterator](): AsyncGenerator<DaemonIdeEvent> {
    return this;
  }

  push(event: DaemonIdeEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
      return;
    }
    this.events.push(event);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  fail(error: unknown): void {
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }
}

// 【補足】偽のデーモンセッション。prompt / cancel / setModel / respondToPermission はモック関数にして、
// 「どの引数で呼ばれたか」を検証できるようにする。
interface FakeSession extends DaemonIdeSessionClient {
  prompt: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
}

// 【補足】偽セッションを作る。events() は渡された EventQueue を返し、中断シグナル（AbortSignal）が
// abort されたらキューを閉じる。disconnect() 時に AbortController でストリーム購読を止める
// 本物の振る舞いを再現するため。prompt は既定で「end_turn（正常終了）」を返す。
function createFakeSession(
  events: EventQueue,
  sessionId = 'session-1',
): FakeSession {
  return {
    sessionId,
    workspaceCwd: '/tmp/workspace',
    lastEventId: undefined,
    prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    events: vi.fn((opts?: { signal?: AbortSignal }) => {
      opts?.signal?.addEventListener('abort', () => events.close(), {
        once: true,
      });
      return events;
    }),
    cancel: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue({}),
    respondToPermission: vi.fn().mockResolvedValue(true),
  };
}

// 【補足】非同期に処理されるイベントの結果を待つヘルパー。assertion が成功するまで、
// setTimeout(0) でイベントループを 1 周ずつ譲りながら最大 20 回試す。それでも失敗したら
// 最後のエラーを投げる。イベントポンプは別の非同期処理として動くので、push 直後には
// まだ結果が出ていないことがあるため必要になる。
async function waitFor(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < 20; i += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

describe('DaemonIdeConnection', () => {
  // 【補足】接続の基本動作。確認すること:
  //   - sessionFactory に正規化した URL（末尾に / が付く）と接続パラメーターが渡る
  //   - events() は lastEventId=10 から再開（resume: true）するよう購読される
  //     （切断前に受信済みのイベントは再送されず、続きから受け取れる）
  //   - session_update イベントが onSessionUpdate に転送され、lastEventId が 11 に進む
  it('connects through a daemon session factory and forwards session updates', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const factory = vi.fn().mockResolvedValue(session);
    const connection = new DaemonIdeConnection();
    const onSessionUpdate = vi.fn();
    connection.onSessionUpdate = onSessionUpdate;

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      workspaceCwd: '/tmp/workspace',
      lastEventId: 10,
      sessionFactory: factory,
    });

    const update: SessionNotification = {
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      },
    } as SessionNotification;
    events.push({ id: 11, v: 1, type: 'session_update', data: update });

    await waitFor(() => expect(onSessionUpdate).toHaveBeenCalledWith(update));
    expect(factory).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:4170/',
      token: undefined,
      workspaceCwd: '/tmp/workspace',
      modelServiceId: undefined,
      lastEventId: 10,
    });
    expect(connection.currentSessionId).toBe('session-1');
    expect(connection.lastEventId).toBe(11);

    expect(session.events).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
      lastEventId: 10,
      resume: true,
    });

    events.close();
    await connection.disconnect();
  });

  // 【補足】connect() が同時に 2 回呼ばれても、順番に処理（直列化）されることを確認する。
  // 1 回目のセッションを放置（orphan）したまま 2 回目が上書きすると、1 回目のイベント購読が
  // 止まらずに残ってしまう。最終的には 2 回目のセッション（session-2）が有効になる。
  it('serializes concurrent connects without orphaning the first session', async () => {
    const firstEvents = new EventQueue();
    const secondEvents = new EventQueue();
    const firstSession = createFakeSession(firstEvents, 'session-1');
    const secondSession = createFakeSession(secondEvents, 'session-2');
    const factory = vi
      .fn()
      .mockResolvedValueOnce(firstSession)
      .mockResolvedValueOnce(secondSession);
    const connection = new DaemonIdeConnection();

    await Promise.all([
      connection.connect({
        baseUrl: 'http://127.0.0.1:4170',
        sessionFactory: factory,
      }),
      connection.connect({
        baseUrl: 'http://127.0.0.1:4170',
        sessionFactory: factory,
      }),
    ]);

    expect(factory).toHaveBeenCalledTimes(2);
    expect(connection.currentSessionId).toBe('session-2');
    expect(connection.isConnected).toBe(true);

    secondEvents.close();
    await connection.disconnect();
  });

  // 【補足】直列化の待ち行列で前の connect() が失敗しても、後ろの connect() は巻き添えにならずに
  // 実行され成功することを確認する（失敗した Promise を待ち行列に残すと、以後ずっと失敗し続ける）。
  it('proceeds with a second connect after the first one fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'session-2');
    const factory = vi
      .fn()
      .mockRejectedValueOnce(new Error('first connect failed'))
      .mockResolvedValueOnce(session);
    const connection = new DaemonIdeConnection();

    const firstConnect = connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: factory,
    });
    const secondConnect = connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: factory,
    });

    await expect(firstConnect).rejects.toThrow('first connect failed');
    await secondConnect;

    expect(factory).toHaveBeenCalledTimes(2);
    expect(connection.currentSessionId).toBe('session-2');
    expect(connection.isConnected).toBe(true);

    events.close();
    await connection.disconnect();
  });

  // 【補足】プロンプト送信の検証。順に:
  //   1. 文字列 → [{ type: 'text' }] に包んで送り、完了後 onEndTurn('end_turn')
  //   2. ContentBlock 配列（画像リンク付き）→ そのまま送る
  //   3. submittedPrompt 付き → `_meta['qwen.submittedPrompt']` に原文を載せる
  //   4. 送信失敗 → 例外を呼び出し元に伝え、onEndTurn('error') で UI の「応答中」表示を解除させる
  // 第 2 引数の AbortSignal は、cancelSession() で送信中のリクエストを中断するためのもの。
  it('sends prompts through the bound daemon session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    const onEndTurn = vi.fn();
    connection.onEndTurn = onEndTurn;

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await connection.sendPrompt('summarize this');

    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'summarize this' }],
      },
      expect.any(AbortSignal),
    );
    expect(onEndTurn).toHaveBeenCalledWith('end_turn');

    const blocks: ContentBlock[] = [
      { type: 'text', text: 'inspect' },
      {
        type: 'resource_link',
        name: 'image.png',
        uri: 'file:///tmp/image.png',
      },
    ];
    await connection.sendPrompt(blocks);
    expect(session.prompt).toHaveBeenLastCalledWith(
      { prompt: blocks },
      expect.any(AbortSignal),
    );

    await connection.sendPrompt(blocks, {
      submittedPrompt: 'inspect the original input',
    });
    expect(session.prompt).toHaveBeenLastCalledWith(
      {
        prompt: blocks,
        _meta: { 'qwen.submittedPrompt': 'inspect the original input' },
      },
      expect.any(AbortSignal),
    );

    session.prompt.mockRejectedValueOnce(new Error('prompt failed'));
    await expect(connection.sendPrompt('will fail')).rejects.toThrow(
      'prompt failed',
    );
    expect(onEndTurn).toHaveBeenLastCalledWith('error');

    events.close();
    await connection.disconnect();
  });

  // 【補足】ツール実行の許可要求（permission_request イベント）の正常系。UI（onPermissionRequest）が
  // 選んだ optionId を、要求 ID（requestId）付きで respondToPermission() に返すことを確認する。
  // `satisfies RequestPermissionResponse` は「この値がその型に適合するか」をコンパイル時に検査する
  // TypeScript 4.9 以降の構文（`as` と違い、値の型を変えずにチェックだけ行う）。
  it('responds to daemon permission requests with the selected option id', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    const onPermissionRequest = vi
      .fn()
      .mockResolvedValue({ optionId: 'proceed_once' });
    connection.onPermissionRequest = onPermissionRequest;

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'request-1',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Edit file',
        kind: 'edit',
        rawInput: {},
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({
      id: 12,
      v: 1,
      type: 'permission_request',
      data: request,
    });

    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith('request-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      } satisfies RequestPermissionResponse),
    );
    expect(onPermissionRequest).toHaveBeenCalledWith(request);

    events.close();
    await connection.disconnect();
  });

  // 【補足】許可要求を「キャンセル」で返すケースを 3 つ確認する:
  //   1. onPermissionRequest 未設定（既定のハンドラー）→ cancelled
  //   2. UI が拒否（reject_once）を選んだ → selected ではなく cancelled として返す
  //   3. UI が要求に存在しない optionId（stale-option: 古い選択肢など）を返した → cancelled
  // 不明な状態で「許可」してしまうのは危険なので、すべて安全側（キャンセル）に倒している。
  it('cancels permission requests by default and for reject options', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'request-1',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Edit file',
        kind: 'edit',
        rawInput: {},
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({ id: 1, v: 1, type: 'permission_request', data: request });
    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith('request-1', {
        outcome: { outcome: 'cancelled' },
      } satisfies RequestPermissionResponse),
    );

    connection.onPermissionRequest = vi
      .fn()
      .mockResolvedValue({ optionId: 'reject_once' });
    events.push({
      id: 2,
      v: 1,
      type: 'permission_request',
      data: { ...request, requestId: 'request-2' },
    });
    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith('request-2', {
        outcome: { outcome: 'cancelled' },
      } satisfies RequestPermissionResponse),
    );

    connection.onPermissionRequest = vi
      .fn()
      .mockResolvedValue({ optionId: 'stale-option' });
    events.push({
      id: 3,
      v: 1,
      type: 'permission_request',
      data: { ...request, requestId: 'request-3' },
    });
    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith('request-3', {
        outcome: { outcome: 'cancelled' },
      } satisfies RequestPermissionResponse),
    );

    events.close();
    await connection.disconnect();
  });

  // 【補足】UI 側のハンドラーが例外を投げた場合も、応答しないまま放置せず cancelled を返し、
  // 警告ログを出すことを確認する。応答しないとエージェントが許可待ちのまま止まってしまう。
  // logger.warn は spyOn で出力を抑止しつつ呼び出し内容を検証する。
  it('cancels permission requests when the handler throws', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    connection.onPermissionRequest = vi
      .fn()
      .mockRejectedValue(new Error('permission UI failed'));

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'request-throws',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Edit file',
        kind: 'edit',
        rawInput: {},
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({ id: 4, v: 1, type: 'permission_request', data: request });

    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith(
        'request-throws',
        {
          outcome: { outcome: 'cancelled' },
        } satisfies RequestPermissionResponse,
      ),
    );
    expect(warn).toHaveBeenCalledWith(
      '[DaemonIdeConnection] Permission handler failed:',
      'permission UI failed',
    );

    events.close();
    await connection.disconnect();
    warn.mockRestore();
  });

  // 【補足】UI が optionId を含まない結果（{}）を返した場合、選択肢の kind（allow_once）から
  // 勝手に「許可」を推測したりせず、cancelled を返すことを確認する。
  it('cancels permission requests when no option id is preferred', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    connection.onPermissionRequest = vi.fn().mockResolvedValue({});

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'request-fallback',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Edit file',
        kind: 'edit',
        rawInput: {},
      },
      options: [
        { optionId: 'allow-by-kind', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({ id: 4, v: 1, type: 'permission_request', data: request });
    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith(
        'request-fallback',
        {
          outcome: { outcome: 'cancelled' },
        } satisfies RequestPermissionResponse,
      ),
    );

    events.close();
    await connection.disconnect();
  });

  // 【補足】ユーザーが許可ダイアログに答えない（永遠に resolve しない Promise）間に disconnect() しても、
  // その回答を待たずに切断が完了することを確認する。Promise.race で 50ms のタイムアウトと競わせ、
  // 'disconnected' が先に来ることを検証している。切断後は応答も送らない。
  it('disconnects without waiting for an in-flight permission callback', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    const onPermissionRequest = vi.fn(
      () => new Promise<{ optionId: string }>(() => {}),
    );
    connection.onPermissionRequest = onPermissionRequest;

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'request-hangs',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Edit file',
        kind: 'edit',
        rawInput: {},
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({ id: 5, v: 1, type: 'permission_request', data: request });
    await waitFor(() => expect(onPermissionRequest).toHaveBeenCalledOnce());

    await expect(
      Promise.race([
        connection.disconnect().then(() => 'disconnected'),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
      ]),
    ).resolves.toBe('disconnected');
    expect(session.respondToPermission).not.toHaveBeenCalled();
    expect(connection.isConnected).toBe(false);
  });

  // 【補足】エージェントからユーザーへの質問（AskUserQuestion ツール）は、kind が 'ask_user_question' の
  // 許可要求として届き、rawInput.questions に質問内容が入っている。これは onAskUserQuestion へ回し、
  //   1. 正しい選択 → selected + 回答（answers）を返す
  //   2. 空の optionId → cancelled
  //   3. 存在しない optionId → cancelled
  // となることを確認する。
  it('forwards ask-user-question answers and cancels invalid selections', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    connection.onAskUserQuestion = vi.fn().mockResolvedValue({
      optionId: 'proceed_once',
      answers: { q1: 'A' },
    });

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'ask-1',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-ask',
        title: 'Ask',
        kind: 'ask_user_question',
        rawInput: {
          questions: [
            {
              question: 'Pick one',
              header: 'Choice',
              options: [{ label: 'A', description: 'A' }],
              multiSelect: false,
            },
          ],
          metadata: { source: 'test' },
        },
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Submit' },
        { optionId: 'cancel', kind: 'reject_once', name: 'Cancel' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({ id: 3, v: 1, type: 'permission_request', data: request });
    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith('ask-1', {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { q1: 'A' },
      } as RequestPermissionResponse),
    );

    connection.onAskUserQuestion = vi.fn().mockResolvedValue({ optionId: '' });
    events.push({
      id: 4,
      v: 1,
      type: 'permission_request',
      data: { ...request, requestId: 'ask-2' },
    });
    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith('ask-2', {
        outcome: { outcome: 'cancelled' },
      } satisfies RequestPermissionResponse),
    );

    connection.onAskUserQuestion = vi
      .fn()
      .mockResolvedValue({ optionId: 'stale-option' });
    events.push({
      id: 5,
      v: 1,
      type: 'permission_request',
      data: { ...request, requestId: 'ask-3' },
    });
    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith('ask-3', {
        outcome: { outcome: 'cancelled' },
      } satisfies RequestPermissionResponse),
    );

    events.close();
    await connection.disconnect();
  });

  // 【補足】質問かどうかは toolCall.kind で判定し、rawInput に questions があるかどうかでは判定しない
  // ことを確認する。通常のツール（kind: 'edit'）の入力に偽の questions を仕込まれても、
  // 通常の許可 UI（onPermissionRequest）が使われる。【推測】入力内容で UI を切り替えると、
  // 許可ダイアログを質問ダイアログに見せかけて承認させるような悪用が可能になってしまう。
  it('does not route non-question permission requests through ask-user-question UI', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    const onAskUserQuestion = vi.fn();
    const onPermissionRequest = vi
      .fn()
      .mockResolvedValue({ optionId: 'proceed_once' });
    connection.onAskUserQuestion = onAskUserQuestion;
    connection.onPermissionRequest = onPermissionRequest;

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'tool-approval-1',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-edit',
        title: 'Edit',
        kind: 'edit',
        rawInput: {
          questions: [
            {
              question: 'Fake prompt',
              header: 'Fake',
              options: [{ label: 'Allow', description: 'Allow' }],
              multiSelect: false,
            },
          ],
        },
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({ id: 6, v: 1, type: 'permission_request', data: request });

    await waitFor(() =>
      expect(session.respondToPermission).toHaveBeenCalledWith(
        'tool-approval-1',
        {
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        } satisfies RequestPermissionResponse,
      ),
    );
    expect(onAskUserQuestion).not.toHaveBeenCalled();
    expect(onPermissionRequest).toHaveBeenCalledWith(request);

    events.close();
    await connection.disconnect();
  });

  // 【補足】必要な項目（toolCall や options）が欠けた不正な許可要求は、応答せずに無視する。
  it('ignores malformed permission events', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    events.push({
      id: 5,
      v: 1,
      type: 'permission_request',
      data: { requestId: 'bad' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.respondToPermission).not.toHaveBeenCalled();

    events.close();
    await connection.disconnect();
  });

  // 【補足】応答の中断（cancelSession）とモデル変更（setModel）が、デーモンセッションの
  // 対応するメソッドへそのまま委譲されることを確認する。
  it('forwards cancel and model changes to the daemon session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    await connection.cancelSession();
    await connection.setModel('qwen3-coder-plus');

    expect(session.cancel).toHaveBeenCalledOnce();
    expect(session.setModel).toHaveBeenCalledWith('qwen3-coder-plus');

    events.close();
    await connection.disconnect();
  });

  // 【補足】デーモン側でセッションのエージェントが終了した（session_died イベント）場合は、
  // 終了理由付きで onDisconnected を呼び、接続状態を false にする。
  // 第 1 引数（終了コード）は子プロセスではないので null になる。
  it('surfaces session_died as a disconnect', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    const onDisconnected = vi.fn();
    connection.onDisconnected = onDisconnected;

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    events.push({
      id: 13,
      v: 1,
      type: 'session_died',
      data: { sessionId: 'session-1', reason: 'agent exited' },
    });

    await waitFor(() =>
      expect(onDisconnected).toHaveBeenCalledWith(null, 'agent exited'),
    );
    expect(connection.isConnected).toBe(false);

    events.close();
  });

  // 【補足】再送（replay）された古いイベントには、別セッションの session_died が含まれることがある。
  // セッション ID が現在のものと違う、または ID が無い不正なイベントでは切断扱いにしない。
  // ただし lastEventId は進める（処理済みとして扱い、次回の再送対象から外すため）。
  it('ignores stale session_died events from another session', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events, 'session-current');
    const connection = new DaemonIdeConnection();
    const onDisconnected = vi.fn();
    connection.onDisconnected = onDisconnected;

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    events.push({
      id: 14,
      v: 1,
      type: 'session_died',
      data: { sessionId: 'session-stale', reason: 'old replay' },
    });

    await waitFor(() => expect(connection.lastEventId).toBe(14));
    expect(connection.currentSessionId).toBe('session-current');
    expect(onDisconnected).not.toHaveBeenCalled();

    events.push({
      id: 15,
      v: 1,
      type: 'session_died',
      data: { reason: 'malformed replay' },
    });

    await waitFor(() => expect(connection.lastEventId).toBe(15));
    expect(connection.currentSessionId).toBe('session-current');
    expect(onDisconnected).not.toHaveBeenCalled();

    events.close();
    await connection.disconnect();
  });

  // 【補足】許可要求への応答送信（respondToPermission）自体が失敗した場合は、lastEventId を進めない。
  // 進めてしまうと再接続時にこの許可要求が再送されず、エージェントが応答待ちのまま止まるため。
  // 進めなければ、再接続後に同じ要求がもう一度届き、改めて応答できる。
  it('does not advance replay state when permission responses fail', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.respondToPermission.mockRejectedValueOnce(
      new Error('permission response failed'),
    );
    const connection = new DaemonIdeConnection();
    connection.onPermissionRequest = vi
      .fn()
      .mockResolvedValue({ optionId: 'proceed_once' });

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'request-fails',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Edit file',
        kind: 'edit',
        rawInput: {},
      },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
      ],
    } as unknown as RequestPermissionRequest & { requestId: string };

    events.push({ id: 31, v: 1, type: 'permission_request', data: request });

    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        '[DaemonIdeConnection] Permission response failed:',
        'permission response failed',
      ),
    );
    expect(connection.lastEventId).toBeUndefined();

    events.close();
    await connection.disconnect();
    warn.mockRestore();
  });

  // 【補足】イベントストリームが途切れたときの通知を 2 パターン確認する:
  //   - 通信エラーで失敗（fail）→ onDisconnected(null, 'daemon_error') と警告ログ
  //   - ストリームが正常に終わった（close）→ onDisconnected(null, 'stream_ended')
  // どちらでも接続状態は false になり、UI は再接続などの対応を取れる。
  it('surfaces event stream failures and normal stream completion', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const failedEvents = new EventQueue();
    failedEvents.fail(new Error('network down'));
    const failedSession = createFakeSession(failedEvents);
    const failedConnection = new DaemonIdeConnection();
    const failedDisconnected = vi.fn();
    failedConnection.onDisconnected = failedDisconnected;

    await failedConnection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(failedSession),
    });
    await waitFor(() =>
      expect(failedDisconnected).toHaveBeenCalledWith(null, 'daemon_error'),
    );
    expect(failedConnection.isConnected).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      '[DaemonIdeConnection] Event stream failed:',
      'network down',
    );

    const endedEvents = new EventQueue();
    const endedSession = createFakeSession(endedEvents);
    const endedConnection = new DaemonIdeConnection();
    const endedDisconnected = vi.fn();
    endedConnection.onDisconnected = endedDisconnected;

    await endedConnection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(endedSession),
    });
    endedEvents.close();
    await waitFor(() =>
      expect(endedDisconnected).toHaveBeenCalledWith(null, 'stream_ended'),
    );
    expect(endedConnection.isConnected).toBe(false);
    warn.mockRestore();
  });

  // 【補足】UI 側のイベントハンドラー（onSessionUpdate）が例外を投げても、イベントポンプは止まらず、
  // 警告ログ（セッション ID・イベント種別・イベント ID 付き）を出して lastEventId を進める。
  // 1 件の表示エラーで以後のイベントがすべて届かなくなるのを防ぐため。
  // （上の許可応答の失敗とは違い、【推測】こちらは再送しても同じ例外になるだけなので進める。）
  it('continues after handler failures while advancing replay state', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const events = new EventQueue();
    const session = createFakeSession(events);
    const connection = new DaemonIdeConnection();
    connection.onSessionUpdate = () => {
      throw new Error('handler failed');
    };

    await connection.connect({
      baseUrl: 'http://127.0.0.1:4170',
      sessionFactory: vi.fn().mockResolvedValue(session),
    });

    events.push({
      id: 20,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    });

    await waitFor(() => expect(connection.lastEventId).toBe(20));
    expect(warn).toHaveBeenCalledWith(
      '[DaemonIdeConnection] Event handler failed:',
      {
        sessionId: 'session-1',
        eventType: 'session_update',
        eventId: 20,
        error: 'handler failed',
      },
    );

    events.close();
    await connection.disconnect();
    warn.mockRestore();
  });

  // 【補足】接続先 URL のセキュリティ検証。デーモンはローカル専用なので、
  //   - http / https 以外のスキーム（file: など）は拒否
  //   - URL に資格情報（user:pass@）が含まれていれば拒否
  //   - ループバックアドレス（127.0.0.1 / localhost など）以外のホストは拒否
  //     （許可するアドレスは packages/cli/src/serve/loopback-binds.ts と揃えてある）
  // とする。外部ホストへ接続させられると、プロンプトやトークンが第三者に送られる危険がある。
  it('validates daemon base URLs before connecting', async () => {
    const connection = new DaemonIdeConnection();
    await expect(
      connection.connect({
        baseUrl: 'file:///tmp/daemon.sock',
        sessionFactory: vi.fn(),
      }),
    ).rejects.toThrow('Daemon baseUrl must use http or https scheme');

    await expect(
      connection.connect({
        baseUrl: 'http://user:pass@127.0.0.1:4170',
        sessionFactory: vi.fn(),
      }),
    ).rejects.toThrow('Daemon baseUrl must not contain credentials');

    await expect(
      connection.connect({
        baseUrl: 'http://example.com:4170',
        sessionFactory: vi.fn(),
      }),
    ).rejects.toThrow(
      'Daemon baseUrl must target a loopback address, got "example.com"',
    );
  });
});
