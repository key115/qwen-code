/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk';
import type { Config, SDKMessage } from '@qwen-code/core';
import {
  createAcpSessionHost,
  refreshAcpSessionState,
  toAcpRequestError,
} from './acpSessionHost.js';
import { createDefaultAcpModelAdapter } from './acpSupport.js';

// 【補足】このファイルの役割: acpSessionHost.ts（ACP セッション 1 つ分の状態とイベント→ACP 通知の変換）の
// ユニットテスト。主な検証対象:
//   1. refreshAcpSessionState(): モデル一覧・権限モード・設定項目（config options）を非同期に再計算して
//      セッション状態へ反映する処理の「全部まとめて反映」「古い結果の破棄」「失敗時は一切反映しない」性質。
//   2. prompt 応答に載せるトークン使用量（usage / _meta.quota）の変換。
//   3. 製品版ホストへの推論準備（prepareInference）の受け渡し、一回限りの権限選択肢、
//      バックグラウンドターンの出力投影、userMessageId のエコー、上流エラーの ACP エラーコード変換。
// 各テストは最小限のフェイク Config / ACP 接続で本物の createAcpSessionHost を動かし、
// host.events.emit() でエンジンからのイベントを流し込んで結果を観測する。

// 【補足】describe 名（中国語）の訳:「ACP の非同期モデル状態」。
// モデル一覧や推論強度（reasoning effort）の取得はネットワーク越しになり得る非同期処理なので、
// その間に状態が変わった場合でも、クライアントへ矛盾した状態を見せないことを確認する。
describe('ACP 异步模型状态', () => {
  // 【補足】Config の各値（モデル名・アカウント識別子・セッション ID・権限モード）を vi.fn で返すフェイクと、
  // モデル一覧・推論強度オプションを返すフェイクのモデルアダプターでセッションホストを作る。
  // テストごとに mockReturnValue / mockImplementationOnce で値や待ち時間を差し替える。
  function fixture() {
    const config = {
      getModel: vi.fn(() => 'model-1'),
      getModelRequestIdentity: vi.fn(() => 'account-1'),
      getSessionId: vi.fn(() => 'session-1'),
      getPermissionMode: vi.fn(() => 'default'),
    } as unknown as Config;
    const adapter = {
      buildAvailableModels: vi.fn(async () => ({
        availableModels: [{ modelId: 'model-1', name: 'Model 1' }],
        currentModelId: 'model-1',
      })),
      buildReasoningEffortOption: vi.fn(
        async (): Promise<acp.SessionConfigOption | null> => null,
      ),
    };
    const { state } = createAcpSessionHost({
      sessionId: 'session-1',
      cwd: '/workspace',
      clientCapabilities: undefined,
      mcpServers: [],
      additionalDirectories: [],
      modelAdapter: adapter,
      connection: {
        sessionUpdate: vi.fn(async () => ({})),
      } as unknown as acp.AgentSideConnection,
      ensureAuthReady: async () => {},
      resolveConfig: () => config,
      setModeForExitPlan: async () => {},
    });
    return { state, config, adapter };
  }

  // 【補足】テスト名（中国語）の訳:「機能の問い合わせが完了してから、モデル・モード・設定項目を一度にまとめて反映する」。
  // 推論強度オプションの取得を保留させている間は、モデル一覧も設定項目も空のまま（途中まで反映しない）。
  // 解決後に mode → model → reasoning_effort の順で設定項目がそろい、modelsChanged: true が返ること。
  it('能力查询完成后一次提交模型、模式和配置选项', async () => {
    const { state, config, adapter } = fixture();
    let resolve!: (value: acp.SessionConfigOption | null) => void;
    adapter.buildReasoningEffortOption.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = refreshAcpSessionState(state, config);
    await vi.waitFor(() =>
      expect(adapter.buildReasoningEffortOption).toHaveBeenCalledOnce(),
    );
    expect(state.models.availableModels).toEqual([]);
    expect(state.configOptions).toEqual([]);
    resolve({
      type: 'select',
      id: 'reasoning_effort',
      name: 'Effort',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }],
    });
    await expect(pending).resolves.toEqual({
      modeChanged: false,
      modelsChanged: true,
    });
    expect(state.models.currentModelId).toBe('model-1');
    expect(state.configOptions.map((option) => option.id)).toEqual([
      'mode',
      'model',
      'reasoning_effort',
    ]);
  });

  // 【補足】テスト名（中国語）の訳:「モデル一覧の問い合わせ中に %s が変わった場合、遅れて届いた結果を破棄する」。
  // 問い合わせ開始時と結果到着時で、モデル・アカウント・セッション・権限モードのいずれかが変わっていたり、
  // セッションが破棄・中断されていたりしたら、古い（stale）結果を反映せず「変化なし」を返すこと。
  // 古い結果を反映すると、別アカウントのモデル一覧が表示されるなどの不整合が起きるため。
  it.each([
    'model',
    'account',
    'session',
    'mode',
    'disposed',
    'aborted',
  ] as const)('丢弃目录查询期间 %s 变化后的迟到结果', async (changed) => {
    const { state, config, adapter } = fixture();
    let resolve!: (
      value: Awaited<ReturnType<typeof adapter.buildAvailableModels>>,
    ) => void;
    adapter.buildAvailableModels.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = refreshAcpSessionState(state, config);
    if (changed === 'model')
      vi.mocked(config.getModel).mockReturnValue('model-2');
    if (changed === 'account')
      vi.mocked(config.getModelRequestIdentity).mockReturnValue('account-2');
    if (changed === 'session')
      vi.mocked(config.getSessionId).mockReturnValue('session-2');
    if (changed === 'mode')
      vi.mocked(config.getPermissionMode).mockReturnValue('yolo');
    if (changed === 'disposed') state.disposed = true;
    if (changed === 'aborted') state.abortController.abort();
    resolve({
      availableModels: [{ modelId: 'stale', name: 'Stale' }],
      currentModelId: 'model-1',
    });
    await expect(pending).resolves.toEqual({
      modeChanged: false,
      modelsChanged: false,
    });
    expect(state.models.availableModels).toEqual([]);
    expect(state.configOptions).toEqual([]);
  });

  // 【補足】テスト名（中国語）の訳:「先に出した問い合わせが後から完了しても、より新しい一覧を上書きしてはならない」。
  // 1 回目の問い合わせを保留したまま 2 回目を完了させ、その後で 1 回目を解決しても、
  // state.models は 2 回目の結果オブジェクトのまま（toBe で同一性を確認）であること。
  it('先发查询后完成不能覆盖较新的目录', async () => {
    const { state, config, adapter } = fixture();
    let resolve!: (
      value: Awaited<ReturnType<typeof adapter.buildAvailableModels>>,
    ) => void;
    adapter.buildAvailableModels.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = refreshAcpSessionState(state, config);
    await refreshAcpSessionState(state, config);
    const latest = state.models;
    resolve({
      availableModels: [{ modelId: 'stale', name: 'Stale' }],
      currentModelId: 'model-1',
    });
    await pending;
    expect(state.models).toBe(latest);
  });

  // 【補足】テスト名（中国語）の訳:「問い合わせが失敗したら、プロトコル状態を部分的に更新しない」。
  // 推論強度の取得が失敗するとエラーで reject され、モデル一覧や設定項目は元のまま残ること。
  it('查询失败不部分更新协议状态', async () => {
    const { state, config, adapter } = fixture();
    const before = state.models;
    adapter.buildReasoningEffortOption.mockRejectedValueOnce(
      new Error('unavailable'),
    );
    await expect(refreshAcpSessionState(state, config)).rejects.toThrow(
      'unavailable',
    );
    expect(state.models).toBe(before);
    expect(state.configOptions).toEqual([]);
  });
});

// 【補足】prompt 応答のトークン使用量の変換テスト。エンジンの SDK 形式（snake_case の input_tokens 等）から、
// ACP 標準の usage（inputTokens / outputTokens / totalTokens / cachedReadTokens / cachedWriteTokens）と、
// 独自拡張の _meta.quota（合計 token_count とモデル別 model_usage）の両方が作られることを確認する。
// IDE 側で使用量やクォータ（利用枠）を表示するための情報。
describe('ACP prompt usage', () => {
  it('maps token usage into usage and quota metadata', async () => {
    const connection = {
      sessionUpdate: vi.fn(async () => ({})),
    } as unknown as acp.AgentSideConnection;
    const config = {
      toolCallSnapshots: {
        subscribeToolCallSnapshots: vi.fn(() => () => {}),
      },
    } as unknown as Config;
    const { host } = createAcpSessionHost({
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

    // 【補足】1 ターン分のイベント列を流す: コマンド開始 → assistant メッセージ（使用量付き）→
    // result（ターン全体の使用量とモデル別使用量）→ コマンド完了。完了で handle.promise が解決する。
    const handle = host.beginPrompt('command-1', 'hello');
    host.events.emit({
      kind: 'commandLifecycle',
      commandUuid: 'command-1',
      state: 'started',
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        message: {
          content: [],
          model: 'test-model',
          usage: {
            input_tokens: 12,
            output_tokens: 3,
            cache_read_input_tokens: 4,
            cache_creation_input_tokens: 2,
          },
        },
      } as unknown as SDKMessage,
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'result',
        usage: {
          input_tokens: 12,
          output_tokens: 3,
          cache_read_input_tokens: 4,
          cache_creation_input_tokens: 2,
        },
        modelUsage: {
          'test-model': {
            inputTokens: 12,
            outputTokens: 3,
            cacheReadInputTokens: 4,
            cacheCreationInputTokens: 2,
          },
        },
      } as unknown as SDKMessage,
    });
    host.events.emit({
      kind: 'commandLifecycle',
      commandUuid: 'command-1',
      state: 'completed',
    });

    const response = await handle.promise;
    expect(response.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      cachedReadTokens: 4,
      cachedWriteTokens: 2,
    });
    expect(response._meta).toMatchObject({
      quota: {
        token_count: {
          input_tokens: 12,
          output_tokens: 3,
          cache_read_input_tokens: 4,
          cache_creation_input_tokens: 2,
        },
        model_usage: [
          {
            model: 'test-model',
            token_count: {
              input_tokens: 12,
              output_tokens: 3,
              cache_read_input_tokens: 4,
              cache_creation_input_tokens: 2,
            },
          },
        ],
      },
    });
  });
});


// 【補足】製品版ホストから渡された prepareInference（推論開始前の準備フック。例: 認証やモデル一覧の準備）が、
// セッションホストの requests.prepareInference として、入力（Config・中断シグナル等）を改変せずにそのまま
// 1 回だけ転送されることを確認する。`prepareInference!` の `!` は省略可能なメソッドを「定義済み」とみなす指定。
describe('ACP inference preparation forwarding', () => {
  it('forwards the session Config and cancellation signal to its product host', async () => {
    const prepareInference = vi.fn(async () => {});
    const { host } = createAcpSessionHost({
      sessionId: 'session-1', cwd: '/workspace', clientCapabilities: undefined,
      mcpServers: [], additionalDirectories: [],
      modelAdapter: createDefaultAcpModelAdapter(),
      connection: {} as acp.AgentSideConnection,
      ensureAuthReady: async () => {}, prepareInference,
      resolveConfig: () => ({} as Config), setModeForExitPlan: async () => {},
    });
    const input = { config: {} as Config, signal: new AbortController().signal,
      catalogReadyInitialize: false };
    await host.requests.prepareInference!(input);
    expect(prepareInference).toHaveBeenCalledExactlyOnceWith(input);
  });
});


// 【補足】ツール実行の権限確認（canUseTool）で、ホストが「今回だけ許可」と「拒否」の 2 択しか提示していない場合のテスト。
//   - IDE へ送る request_permission の選択肢も allow_once / reject_once の 2 つだけになる（ホストの選択肢を尊重）。
//   - クライアントが提示されていない「常に許可して保存（proceed_always_and_save）」を返してきたら、
//     許可せず deny にする（提示していない永続許可を勝手に付与しない、セキュリティ上の防御）。
describe('ACP one-shot permission options', () => {
  it.each(['proceed_once', 'proceed_always_and_save'] as const)('keeps host choices and rejects an unoffered persistent grant (%s)', async (selected) => {
    const requestPermission = vi.fn(async (_request: acp.RequestPermissionRequest) => ({ outcome: { outcome: 'selected', optionId: selected } }));
    const config = { getToolRegistry: () => ({ getTool: () => undefined }) } as unknown as Config;
    const { host } = createAcpSessionHost({ sessionId: 'policy-session', cwd: '/workspace', clientCapabilities: undefined, mcpServers: [], additionalDirectories: [], modelAdapter: createDefaultAcpModelAdapter(), connection: { sessionUpdate: vi.fn(async () => ({})), requestPermission } as unknown as acp.AgentSideConnection, ensureAuthReady: async () => {}, resolveConfig: () => config, setModeForExitPlan: async () => {} });
    const result = await host.requests.canUseTool!({ toolName: 'Read', input: { file_path: '/workspace/private.txt' }, suggestions: [], blockedPath: undefined, title: 'Read file', description: undefined, toolUseId: 'one-shot', displayName: 'Read', details: { type: 'file_read', title: 'Read file', filePath: '/workspace/private.txt' }, options: [{ outcome: 'proceed_once', name: 'Allow once', allowed: true }, { outcome: 'cancel', name: 'Reject', allowed: false }] });
    expect(requestPermission.mock.calls[0][0].options.map((o: acp.PermissionOption) => o.kind)).toEqual(['allow_once', 'reject_once']);
    expect(result.behavior).toBe(selected === 'proceed_once' ? 'allow' : 'deny');
  });
});

// 【補足】バックグラウンドの続行ターン（サブエージェント完了通知など、クライアントの prompt が無いのに内部で始まるターン）
// の出力を、ACP の session/update 通知としてクライアントへ投影（projection）できるかのテスト。
// messageReplay イベントの合成メッセージ（isSynthetic: true）がバックグラウンドターン開始の合図になる。
describe('ACP background continuation projection', () => {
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
    const { state, host } = createAcpSessionHost({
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
    return { state, host, connection };
  }

  // 【補足】テキストのストリーム差分が agent_message_chunk として送られ、result 後にはバックグラウンドの保留コマンドが
  // 片付けられて、アクティブなコマンドが無い状態に戻ること（次の prompt を妨げない）。
  // 通知は非同期チェーンで送られるので vi.waitFor で条件成立まで待つ。
  it('projects synthetic continuation frames without a client prompt', async () => {
    const { state, host, connection } = fixture();
    host.events.emit({
      kind: 'messageReplay',
      message: { type: 'user', isSynthetic: true },
      commandUuid: 'background-1',
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'task finished' },
        },
      } as unknown as SDKMessage,
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'result',
        subtype: 'success',
        num_turns: 1,
      } as unknown as SDKMessage,
    });

    await vi.waitFor(() =>
      expect(connection.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'task finished' },
        },
      }),
    );
    await vi.waitFor(() => expect(state.pendingCommands.size).toBe(0));
    expect(state.activeCommandUuid).toBeUndefined();
  });

  // 【補足】バックグラウンドターン内のツール呼び出し（assistant の tool_use）と結果（user の tool_result）も、
  // tool_call / tool_call_update 通知として IDE に表示されること。
  it('projects background tool calls', async () => {
    const { host, connection } = fixture();
    host.events.emit({
      kind: 'messageReplay',
      message: { type: 'user', isSynthetic: true },
      commandUuid: 'background-2',
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tool-1',
              name: 'Read',
              input: { file_path: '/workspace/a.ts' },
            },
          ],
        },
      } as unknown as SDKMessage,
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-1',
              content: 'ok',
            },
          ],
        },
      } as unknown as SDKMessage,
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'result',
        subtype: 'success',
        num_turns: 1,
      } as unknown as SDKMessage,
    });

    await vi.waitFor(() =>
      expect(connection.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'session-1',
          update: expect.objectContaining({
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
          }),
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(connection.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
          }),
        }),
      ),
    );
  });

  // 【補足】合成ではない（isSynthetic: false）再生メッセージは、対応する prompt が無ければバックグラウンドターンを
  // 始めない。重複した再生メッセージなどで、無関係な出力がクライアントへ漏れないことを確認する。
  // setTimeout 0 を 1 回待って、非同期の通知処理が走る機会を与えてから「呼ばれていない」ことを確認している。
  it('does not project a replayed user message without a pending prompt', async () => {    const { state, host, connection } = fixture();
    host.events.emit({
      kind: 'messageReplay',
      message: { type: 'user', isSynthetic: false },
      commandUuid: 'duplicate-1',
    });
    host.events.emit({
      kind: 'threadMessage',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'ignored' },
        },
      } as unknown as SDKMessage,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connection.sessionUpdate).not.toHaveBeenCalled();
    expect(state.pendingCommands.size).toBe(0);
  });
});

// 【補足】prompt 応答の userMessageId のテスト。モデルとの会話ターンでは、履歴に記録されたユーザーメッセージの ID
// （ここではコマンド uuid と同じ）を応答で返し、クライアントが後で巻き戻し（rewind）などに使えるようにする。
// 一方、ローカルコマンド（num_turns: 0 の結果。例: 巻き戻しコマンド自体）は履歴にユーザーメッセージを残さないので返さない。
describe('ACP prompt userMessageId', () => {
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
    const { host } = createAcpSessionHost({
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
    return { host };
  }

  // 【補足】1 回の prompt 処理に相当するイベント列（開始 → ユーザーメッセージ再生 → result → 完了）を流すヘルパー。
  // `ReturnType<typeof createAcpSessionHost>['host']` は「createAcpSessionHost の戻り値の host プロパティの型」。
  function emitPrompt(
    host: ReturnType<typeof createAcpSessionHost>['host'],
    commandUuid: string,
    result: Record<string, unknown>,
  ): void {
    host.events.emit({
      kind: 'commandLifecycle',
      commandUuid,
      state: 'started',
    });
    host.events.emit({
      kind: 'messageReplay',
      message: { type: 'user', isSynthetic: false },
      commandUuid,
    });
    host.events.emit({
      kind: 'threadMessage',
      message: { type: 'result', ...result } as unknown as SDKMessage,
    });
    host.events.emit({
      kind: 'commandLifecycle',
      commandUuid,
      state: 'completed',
    });
  }

  it('echoes the recorded user message id for model turns', async () => {
    const { host } = fixture();
    const handle = host.beginPrompt('command-1', 'hello');
    emitPrompt(host, 'command-1', {
      subtype: 'success',
      num_turns: 1,
    });
    await expect(handle.promise).resolves.toMatchObject({
      userMessageId: 'command-1',
    });
  });

  it('omits the user message id for local command results', async () => {
    const { host } = fixture();
    const handle = host.beginPrompt('command-2', undefined);
    emitPrompt(host, 'command-2', {
      subtype: 'success',
      num_turns: 0,
      result: 'Rewound to before message previous-user.',
    });
    const response = await handle.promise;
    expect(response).not.toHaveProperty('userMessageId');
  });
});

// 【補足】toAcpRequestError() のテスト。上流（LLM API）エラーの HTTP ステータスを ACP の JSON-RPC エラーコードとして
// そのまま引き継ぐこと。429（レート制限）は利用者向けの定型文「Rate limit exceeded. Try again later.」に置き換え、
// それ以外（502 など）は元のメッセージを保つ。IDE がコードで再試行可否などを判断できるようにするため。
describe('ACP request error mapping', () => {
  it('keeps the upstream rate-limit status', () => {
    const error = Object.assign(new Error('too many requests'), {
      status: 429,
    });
    const mapped = toAcpRequestError(error);
    expect(mapped.code).toBe(429);
    expect(mapped.message).toBe('Rate limit exceeded. Try again later.');
  });

  it('keeps other upstream HTTP statuses', () => {
    const error = Object.assign(new Error('upstream failed'), { status: 502 });
    const mapped = toAcpRequestError(error);
    expect(mapped.code).toBe(502);
    expect(mapped.message).toBe('upstream failed');
  });
});
