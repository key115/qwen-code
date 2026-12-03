/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フォーク圧縮 runForkCompact() / runPartialForkCompact()
// （./fork-compact.ts）の単体テスト。フォーク圧縮とは、親の会話と同じシステムプロンプト・
// ツール定義を使った「1 ターン限り・ツール実行禁止」の子エージェント（runForkedAgent）に
// 会話を要約させ、[境界マーカー, 要約, 保持した末尾...] の新しい履歴を作る処理。
// 親と先頭を揃えることでプロンプトキャッシュ（prefix cache）を再利用できる。
// 主な検証観点:
//   1. 要約対象の分割: 最新のレスポンスグループ（ツール呼び出しとその結果）は要約せずそのまま残す
//   2. リクエスト内容: 選択された圧縮用モデル・親のリクエスト先頭部分・ツール禁止の指定
//   3. 失敗の分類: クォータ・認証・レート制限・サーバーエラー・ローカルエラー等を failureReason に
//      正しく振り分ける（./cleanup.ts のサーキットブレーカーが参照する）
//   4. 要約の解析: <analysis>/<summary> タグの有無や不完全な出力への寛容な対応
//   5. 復旧: プロンプト過大（PTL: prompt too long）・メディア過大時にインライン画像を外す、
//      古いメッセージを削るなどして再試行する
//   6. 中断（AbortSignal）の伝搬と、使用量（課金）の通知
// runForkedAgent は全テストでモックし、成功・失敗の応答を自由に差し替える。
import {
  testModelProviderManager,
  testProviderModelResolution,
  testCompressionConfig,
} from './provider-test-helpers.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompressionStatus } from '../core/turn-events.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { coreEvents } from '../utils/events.js';
import { recordCompletedRequest, clearSessionCredits } from '../services/session-state-usage.js';

import {
  classifyClientError,
  ModelInferenceError,
} from '../provider/modelInferenceError.js';
import { ClientError } from '../client/clientError.js';
import { EmptyAssistantCompletionError } from '../model-request/empty-assistant-completion.js';
import { CustomProviderAccessError } from '../config/custom-provider-access.js';
import { createEmptyCompressionPipelineState } from './state-store.js';
import { runForkCompact, runPartialForkCompact } from './fork-compact.js';
import { makeAssistant, makeUser } from './test-helpers.js';
import type { AssistantMessage, Message } from './message-types.js';
import type { CompressionStageContext } from './types.js';

// 【補足】要約用の子エージェント実行をモック化（実際の LLM は呼ばない）。
vi.mock('../core/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(),
}));

// 【補足】「プロンプトが長すぎる」（prompt_too_long）種別のモデル推論エラーを作るヘルパー。
// phase: 'before_output' は出力が始まる前に失敗したことを表す（再試行可能）。
function ptlError(message: string): ModelInferenceError {
  return new ModelInferenceError(message, {
    kind: 'prompt_too_long',
    phase: 'before_output',
  });
}

// 【補足】user → assistant → user の 3 メッセージを持つ、手動圧縮（force: true）用の
// 標準的なステージコンテキスト。
function createContext(): CompressionStageContext {
  const manager = testModelProviderManager();
  const history = [
    makeUser([{ type: 'text', text: 'Investigate compact failures.' }]),
    makeAssistant([
      {
        type: 'text',
        text: 'I will inspect the compact path.',
      },
    ]),
    makeUser([{ type: 'text', text: 'Continue.' }]),
  ];

  return {
    input: {
      modelResolution: testProviderModelResolution('test-model'),
      modelProviderManager: manager,
      history,
      requestPrefixMessages: [],
      promptTokenCount: 1000,
      systemPrompt: [{ type: 'text', text: 'system prompt' }],
      tools: [],
      promptId: 'prompt-1',
      force: true,
      trigger: 'manual',
      autoCompactTracking: { consecutiveFailures: 0 },
      config: {
        ...testCompressionConfig(manager),
        getApprovedPlanPath: () => undefined,
        getMemoryContextManager: () => undefined,
        getParentToolSchemas: () => [],
        getWorkspaceContext: () => ({ getDirectories: () => [] }),
      } as unknown as CompressionStageContext['input']['config'],
      target: 'main',
      rootSessionId: 'root-session-main',
      sessionScopeId: 'session-main',
    },
    state: createEmptyCompressionPipelineState(),
    boundary: {
      startIndex: 0,
      prefixContents: [],
      contents: history,
      source: 'initial_history',
    },
    fullHistory: history,
    workingHistory: history,
  };
}

// 【補足】HTTP 403 とプロバイダー独自のエラーコード（既定 '112'＝クォータ切れ）を持つ
// エラーを作る。Object.assign で Error オブジェクトに任意のプロパティを後付けしている。
function createQuotaError(code: string | number = '112') {
  return Object.assign(new Error('quota exhausted'), {
    code,
    httpStatus: 403,
    status: 403,
  });
}

// 【補足】M1〜M10 の 10 メッセージを持つコンテキストを作る。構成:
//   M1 ユーザー依頼 / M2-M3 Read 呼び出しと結果（response-1）/ M4-M5 Grep（response-2）/
//   M6-M7 Bash（response-3）/ M8 ユーザーの追加指示 / M9-M10 Read 呼び出しと結果（response-4）
// 同期圧縮では最新のレスポンスグループ（response-4 = M9/M10）を要約せず保持し、
// M1〜M8 だけを要約する、という分割の検証に使う。uuid も 'M1'〜'M10' に固定する。
function createTenMessageContext(): CompressionStageContext {
  const response = (
    marker: string,
    groupId: string,
    toolName: string,
    callId: string,
  ): AssistantMessage => ({
    ...makeAssistant([
      { type: 'tool_use', id: callId, name: toolName, input: { marker } },
    ]),
    responseGroupId: groupId,
  });
  const result = (marker: string, callId: string) =>
    makeUser([{ type: 'tool_result', tool_use_id: callId, content: marker }]);
  const history: Message[] = [
    makeUser('M1: inspect the calculator without editing it'),
    response('M2: read calculator', 'response-1', 'Read', 'read-1'),
    result('M3: calculator source', 'read-1'),
    response('M4: search tests', 'response-2', 'Grep', 'grep-1'),
    result('M5: matching calculator tests', 'grep-1'),
    response('M6: run tests', 'response-3', 'Bash', 'bash-1'),
    result('M7: twelve tests passed', 'bash-1'),
    makeUser('M8: continue checking negative numbers without editing'),
    response('M9: read negative-number source', 'response-4', 'Read', 'read-2'),
    result('M10: negative-number source', 'read-2'),
  ].map((message, index) => ({ ...message, uuid: `M${index + 1}` }));
  const context = createContext();
  context.input.history = history;
  context.boundary.contents = history;
  context.fullHistory = history;
  context.workingHistory = history;
  return context;
}

describe('fork compact requests', () => {
  // 【補足】全体圧縮・部分圧縮のどちらでも、選択された Qwen 系モデルに対しては
  // <summary> のみを求める指示になり、ツール使用禁止（toolChoice: 'none'）・
  // 最大 1 ターン（maxTurns: 1）でリクエストされること。
  it.each(['full', 'partial'] as const)(
    'requests only a summary from the selected Qwen model for %s compaction',
    async (mode) => {
      const context = createContext();
      context.input.resolveCompactSelection = async () => ({
        selection: testProviderModelResolution('qmodel_38max'),
        source: 'explicit',
      });
      vi.mocked(runForkedAgent).mockResolvedValueOnce({
        messages: [],
        totalUsage: cloneUsage(),
        textContent: '<summary>Continue the investigation.</summary>',
      } as Awaited<ReturnType<typeof runForkedAgent>>);

      if (mode === 'full') {
        await runForkCompact(context);
      } else {
        await runPartialForkCompact(context, {
          direction: 'up_to',
          pivotIndex: 1,
        });
      }

      const request = vi.mocked(runForkedAgent).mock.calls[0]![0];
      expect(request.model).toBe('qmodel_38max');
      expect(request.prompt).toContain('Output only the <summary> block.');
      expect(request.prompt).not.toContain('<analysis>');
      expect(request.toolChoice).toBe('none');
      expect(request.maxTurns).toBe(1);
    },
  );

  // 【補足】外側のライフサイクルエラー（code: 'http_error', status: 403）が、内側の原因
  // （プロバイダーの 503）を包んでいる場合、外側のコードでエラーコードを捏造せず、
  // プロバイダーのステータス 503 を providerStatus として報告すること。
  it('does not replace a missing Provider code with an outer lifecycle code', async () => {
    const failure = new ModelInferenceError('Provider failed', {
      kind: 'server',
      status: 503,
      phase: 'before_output',
    });
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Lifecycle failed', { cause: failure }), {
        code: 'http_error',
        status: 403,
      }),
    );
    const result = await runForkCompact(createContext());
    expect(result.info).not.toHaveProperty('errorCode');
    expect(result.info).not.toHaveProperty('displayErrorCode');
    expect(result.info.providerStatus).toBe(503);
  });

  // 【補足】各テスト前に runForkedAgent のモックの実装と呼び出し履歴をリセットし、
  // 各テスト後に環境変数のスタブを戻す。
  beforeEach(() => {
    vi.mocked(runForkedAgent).mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】分割の基本形: フォークに送る文脈には M1〜M8 だけが含まれ、保持する M9/M10
  // （と呼び出し ID read-2）は含まれない。新しい履歴は
  // [境界（要約数 8）, 要約, M9, M10] の 4 件で、M9/M10 は元のオブジェクトそのもの（toBe）であること。
  it('summarizes M1-M8 without sending the preserved M9/M10 tool pair to the fork', async () => {
    const context = createTenMessageContext();
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: cloneUsage(),
      textContent:
        '<analysis>ok</analysis><summary>calculator checked</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(context);

    expect(runForkedAgent).toHaveBeenCalledOnce();
    const forkContext =
      vi.mocked(runForkedAgent).mock.calls[0]![0].forkContextMessages;
    const serialized = JSON.stringify(forkContext);
    for (let index = 1; index <= 8; index++) {
      expect(serialized).toContain(`M${index}:`);
    }
    expect(serialized).not.toContain('M9:');
    expect(serialized).not.toContain('M10:');
    expect(serialized).not.toContain('read-2');
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).toHaveLength(4);
    expect(result.newHistory![0]).toMatchObject({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { messagesSummarized: 8 },
    });
    expect(result.newHistory![1]).toMatchObject({
      type: 'user',
      isCompactSummary: true,
    });
    expect(result.newHistory![2]).toBe(context.workingHistory[8]);
    expect(result.newHistory![3]).toBe(context.workingHistory[9]);
  });

  // 【補足】最新のレスポンスグループが複数の assistant メッセージ（説明テキスト・並列の
  // ツール呼び出し 2 つ）と 2 つのツール結果から成る場合でも、グループ全体を丸ごと保持し、
  // どの部分もフォークには送らないこと。グループを途中で切ると tool_use と tool_result の
  // 対応が崩れるため、responseGroupId 単位で扱う必要がある。
  it('preserves every assistant block and both tool results in the latest response group', async () => {
    const context = createTenMessageContext();
    const firstCall = context.workingHistory[8] as AssistantMessage;
    const secondCall: AssistantMessage = {
      ...makeAssistant([
        {
          type: 'tool_use',
          id: 'bash-2',
          name: 'Bash',
          input: { marker: 'latest second call' },
        },
      ]),
      responseGroupId: firstCall.responseGroupId,
      message: {
        ...firstCall.message,
        content: [
          {
            type: 'tool_use',
            id: 'bash-2',
            name: 'Bash',
            input: { marker: 'latest second call' },
          },
        ],
      },
    };
    const textBlock: AssistantMessage = {
      ...makeAssistant([{ type: 'text', text: 'latest response explanation' }]),
      responseGroupId: firstCall.responseGroupId,
      message: {
        ...firstCall.message,
        content: [{ type: 'text', text: 'latest response explanation' }],
      },
    };
    const secondResult = makeUser([
      {
        type: 'tool_result',
        tool_use_id: 'bash-2',
        content: 'latest second result',
      },
    ]);
    const preserved = [
      textBlock,
      firstCall,
      secondCall,
      context.workingHistory[9]!,
      secondResult,
    ];
    context.workingHistory = [
      ...context.workingHistory.slice(0, 8),
      ...preserved,
    ];
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: cloneUsage(),
      textContent:
        '<analysis>ok</analysis><summary>calculator checked</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(context);

    const serialized = JSON.stringify(
      vi.mocked(runForkedAgent).mock.calls[0]![0].forkContextMessages,
    );
    expect(serialized).toContain('M8:');
    expect(serialized).not.toContain('latest response explanation');
    expect(serialized).not.toContain('read-2');
    expect(serialized).not.toContain('bash-2');
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).toHaveLength(2 + preserved.length);
    preserved.forEach((message, index) => {
      expect(result.newHistory![index + 2]).toBe(message);
    });
    expect(result.newHistory![0]).toMatchObject({
      compactMetadata: { messagesSummarized: 8 },
    });
  });

  // 【補足】レスポンスグループが 1 つしか無い（それより古い応答が無い）場合は、保持すると
  // 要約対象が無くなるので、全体を要約する（full-summary）方式にフォールバックすること。
  it('keeps full-summary recovery available when the opening response is the only response group', async () => {
    const context = createTenMessageContext();
    context.workingHistory = context.workingHistory.slice(0, 3);
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: cloneUsage(),
      textContent:
        '<analysis>ok</analysis><summary>calculator source read</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(context);

    const serialized = JSON.stringify(
      vi.mocked(runForkedAgent).mock.calls[0]![0].forkContextMessages,
    );
    expect(serialized).toContain('M1:');
    expect(serialized).toContain('M2:');
    expect(serialized).toContain('M3:');
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).toHaveLength(2);
    expect(result.newHistory![0]).toMatchObject({
      compactMetadata: { messagesSummarized: 3 },
    });
  });

  // 【補足】旧来の環境変数 QODER_SEGMENTED_COMPACTION の値に関わらず、分割（最新グループの保持）が
  // 常に有効であること（AGENTS.md「No environment variable or feature gate is required」）。
  // 要約メッセージの末尾には「この後のメッセージは圧縮前の最新メッセージをそのまま残したもの」
  // という注意書きが付くことも確認する。
  // 【補足】全ケースで preserved: true なので、テスト本体の preserved が false 側の分岐は現状使われていない。
  it.each([
    { value: undefined, preserved: true },
    { value: 'false', preserved: true },
    { value: '0', preserved: true },
    { value: 'invalid', preserved: true },
    { value: 'true', preserved: true },
    { value: '1', preserved: true },
  ])(
    'segments by default regardless of the obsolete QODER_SEGMENTED_COMPACTION=$value',
    async ({ value, preserved }) => {
      vi.stubEnv('QODER_SEGMENTED_COMPACTION', value);
      const context = createTenMessageContext();
      vi.mocked(runForkedAgent).mockResolvedValueOnce({
        messages: [],
        totalUsage: cloneUsage(),
        textContent:
          '<analysis>ok</analysis><summary>calculator checked</summary>',
      } as Awaited<ReturnType<typeof runForkedAgent>>);

      const result = await runForkCompact(context);

      expect(runForkedAgent).toHaveBeenCalledOnce();
      const serialized = JSON.stringify(
        vi.mocked(runForkedAgent).mock.calls[0]![0].forkContextMessages,
      );
      const summarized = preserved ? 8 : 10;
      for (let index = 1; index <= 10; index++) {
        if (index <= summarized) {
          expect(serialized).toContain(`M${index}:`);
        } else {
          expect(serialized).not.toContain(`M${index}:`);
        }
      }
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(result.newHistory).toHaveLength(preserved ? 4 : 2);
      expect(result.newHistory![0]).toMatchObject({
        subtype: 'compact_boundary',
        compactMetadata: { messagesSummarized: summarized },
      });
      expect(result.newHistory![1]).toMatchObject({
        type: 'user',
        isCompactSummary: true,
        message: {
          content: preserved
            ? [
                expect.objectContaining({ type: 'text' }),
                {
                  type: 'text',
                  text: 'The messages after this summary are the most recent messages from before compaction, kept verbatim. The summary was written without seeing them, so something it says has not happened yet may already have happened in them.',
                },
              ]
            : [expect.objectContaining({ type: 'text' })],
        },
      });
      if (preserved) {
        expect(result.newHistory![2]).toBe(context.workingHistory[8]);
        expect(result.newHistory![3]).toBe(context.workingHistory[9]);
      }
    },
  );

  // 【補足】同じプロセス内で環境変数を false → true → false と切り替えても、毎回分割が
  // 有効なままであること（値をキャッシュして挙動が変わる、といった回帰の防止）。
  // `[...].entries()` は [インデックス, 値] の組を順に返す（Java の拡張 for にインデックスを付けた形）。
  it('keeps synchronous segmentation enabled when the obsolete environment variable changes', async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      messages: [],
      totalUsage: cloneUsage(),
      textContent:
        '<analysis>ok</analysis><summary>calculator checked</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    for (const [call, enabled] of [false, true, false].entries()) {
      vi.stubEnv('QODER_SEGMENTED_COMPACTION', String(enabled));
      const context = createTenMessageContext();

      const result = await runForkCompact(context);

      expect(runForkedAgent).toHaveBeenCalledTimes(call + 1);
      const serialized = JSON.stringify(
        vi.mocked(runForkedAgent).mock.calls[call]![0].forkContextMessages,
      );
      expect(serialized).toContain('M8:');
      for (const marker of ['M9:', 'M10:']) {
        expect(serialized).not.toContain(marker);
      }
      expect(result.newHistory).toHaveLength(4);
      expect(result.newHistory![2]).toBe(context.workingHistory[8]);
      expect(result.newHistory![3]).toBe(context.workingHistory[9]);
    }
  });

  // 【補足】フォークの文脈には、親リクエストで実際に送った先頭部分（requestPrefixMessages）を
  // そのまま使い、Config からメモリ（AGENTS.md 等）を読み直さないこと。読み直すと親と内容が
  // ずれてプロンプトキャッシュが効かなくなり、古い内容が混ざる恐れもある。
  // また圧縮指示が「内部指示であり、ユーザーメッセージ一覧に含めない」旨を伝えることも確認する。
  it('uses the exact parent request prefix instead of re-reading Config', async () => {
    const context = createContext();
    const getUserContext = vi.fn(() => ({
      autoMemory: 'stale native memory',
    }));
    const getMemoryContextManager = vi.fn(() => ({ getUserContext }));
    context.input.config = {
      ...context.input.config,
      getMemoryContextManager,
    } as unknown as CompressionStageContext['input']['config'];
    context.input.requestPrefixMessages = [
      makeUser([{ type: 'text', text: 'exact SDK-aware prefix' }]),
    ];
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: cloneUsage(),
      textContent: '<analysis>ok</analysis><summary>usable summary</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    await runForkCompact(context);

    const forkContext =
      vi.mocked(runForkedAgent).mock.calls[0]?.[0].forkContextMessages;
    expect(JSON.stringify(forkContext)).toContain('exact SDK-aware prefix');
    expect(JSON.stringify(forkContext)).not.toContain('stale native memory');
    expect(getMemoryContextManager).not.toHaveBeenCalled();
    expect(getUserContext).not.toHaveBeenCalled();
    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: context.input.systemPrompt,
        toolChoice: 'none',
      }),
    );
    const compactPrompt = vi.mocked(runForkedAgent).mock.calls[0]?.[0].prompt;
    expect(compactPrompt).toContain('internal compaction instruction');
    expect(compactPrompt).toContain(
      'Do NOT include this message in "All user messages"',
    );
  });

  // 【補足】先頭部分が空の場合（サブエージェント等）でも Config のメモリを読み直さず、
  // 作業履歴にあるサブエージェント自身の文脈だけを（重複なく 1 回）使うこと。
  // メインセッション専用のメモリがサブエージェントの要約に漏れるのを防ぐ。
  it('does not re-read Config memory when the parent request prefix is empty', async () => {
    const context = createContext();
    const getUserContext = vi.fn(() => ({
      agentsMd: 'main-session-only memory',
    }));
    const getMemoryContextManager = vi.fn(() => ({ getUserContext }));
    context.input.config = {
      ...context.input.config,
      getMemoryContextManager,
    } as unknown as CompressionStageContext['input']['config'];
    context.workingHistory = [
      makeUser([{ type: 'text', text: 'subagent-owned context' }]),
      ...context.workingHistory,
    ];
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: cloneUsage(),
      textContent: '<analysis>ok</analysis><summary>usable summary</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    await runForkCompact(context);

    const forkContext =
      vi.mocked(runForkedAgent).mock.calls[0]?.[0].forkContextMessages;
    const serializedForkContext = JSON.stringify(forkContext);
    expect(serializedForkContext).toContain('subagent-owned context');
    expect(serializedForkContext.split('subagent-owned context')).toHaveLength(
      2,
    );
    expect(serializedForkContext).not.toContain('main-session-only memory');
    expect(getMemoryContextManager).not.toHaveBeenCalled();
    expect(getUserContext).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し側が指定したカスタムコンテキスト（テナント情報など）がフォークにも渡ること。
  it('forwards custom context to the compact fork', async () => {
    const context = createContext();
    const customContext = { tenant: 'pds', request_scope: 'compact-test' };
    context.input.customContext = customContext;
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: cloneUsage(),
      textContent: '<analysis>ok</analysis><summary>usable summary</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    await runForkCompact(context);

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ customContext }),
    );
  });

  // 【補足】ここから失敗分類のテスト。リクエスト失敗は「空の要約」とは別のステータス
  // （COMPRESSION_FAILED_MODEL_REQUEST）になり、コード 112 / HTTP 403 はクォータ切れと判定される。
  it('classifies full fork request failures separately from empty summaries', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(createQuotaError());

    const result = await runForkCompact(createContext());

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.failureReason).toBe('quota_exhausted');
    expect(result.info.providerStatus).toBe(403);
    expect(result.info.errorCode).toBe('112');
  });

  // 【補足】エラーコードが数値 112 でも文字列 '112' と同様にクォータ切れと判定されること。
  it('classifies numeric quota provider codes', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(createQuotaError(112));

    const result = await runForkCompact(createContext());

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.failureReason).toBe('quota_exhausted');
    expect(result.info.errorCode).toBe('112');
  });

  // 【補足】サードパーティのプロバイダーが返した 403 + code 122 は、自社サービス固有の
  // クォータコードと解釈せず、一般的な認証エラー（auth_error）として扱うこと。
  // コード体系はプロバイダーごとに異なるため、出所（providerSource）で区別する。
  it('does not treat a third-party HTTP 403 with code 122 as Qoder quota', async () => {
    const context = createContext();
    const selection = context.input.modelResolution;
    context.input.modelResolution = {
      ...selection,
      model: { ...selection.model, source: 'third-party' },
    };
    const cause = new ClientError('HTTP 403', {
      statusCode: 403,
      responseBody: JSON.stringify({ error: { code: '122', message: 'Forbidden' } }),
    });
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      new ModelInferenceError(cause.message, {
        ...classifyClientError(cause),
        phase: 'before_output',
        cause,
      }),
    );

    const result = await runForkCompact(context);

    expect(result.info).toMatchObject({
      failureReason: 'auth_error',
      providerStatus: 403,
      providerSource: 'third-party',
      errorCode: '122',
    });
  });

  // 【補足】モデルが内容を理由に応答を拒否した場合（MODEL_REFUSAL）、表示用エラーコード 406 と
  // 元のメッセージを UI 向けに設定すること。
  it('maps a semantic model refusal to dynamic error code 406', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Content filtered'), {
        code: 'MODEL_REFUSAL',
        error_code: 'MODEL_REFUSAL',
      }),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.displayErrorCode).toBe(406);
    expect(result.info.errorFallbackMessage).toBe('Content filtered');
    expect(result.info.failureReason).toBe('provider_error');
    expect(result.info.errorCode).toBe('406');
  });

  // 【補足】プロバイダーのコードが無ければ、既知の HTTP ステータス（416）をエラーコードに使う。
  it('uses a recognized ResultCode when no raw provider code is available', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Request rejected'), { status: 416 }),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.failureReason).toBe('provider_error');
    expect(result.info.errorCode).toBe('416');
    expect(result.info.providerStatus).toBe(416);
  });

  // 【補足】それも無ければ通信層のコード（invalid_request）をエラーコードに使う。
  it('uses the transport code when provider and ResultCode are unavailable', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Transport failed'), { code: 'invalid_request' }),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.failureReason).toBe('provider_error');
    expect(result.info.errorCode).toBe('invalid_request');
  });

  // 【補足】無料トライアルのクォータ切れ（コード 114）もクォータ切れと判定されること。
  it('classifies free-trial quota exhaustion', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(createQuotaError('114'));

    const result = await runForkCompact(createContext());

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.failureReason).toBe('quota_exhausted');
    expect(result.info.errorCode).toBe('114');
  });

  // 【補足】部分圧縮（runPartialForkCompact）でも全体圧縮と同じように失敗を分類すること。
  it('classifies partial fork request failures the same way', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(createQuotaError());

    const result = await runPartialForkCompact(createContext(), {
      direction: 'up_to',
      pivotIndex: 1,
    });

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.failureReason).toBe('quota_exhausted');
    expect(result.info.providerStatus).toBe(403);
    expect(result.info.errorCode).toBe('112');
  });

  // 【補足】モデルが空文字を返した場合は「空の要約」（COMPRESSION_FAILED_EMPTY_SUMMARY）になること。
  it('keeps empty model output on the existing empty-summary status', async () => {
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: { input_tokens: 0, output_tokens: 0 },
      textContent: '',
    } as unknown as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(createContext());

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(result.info.failureReason).toBe('empty_summary');
  });

  // 【補足】モデルが推論（reasoning）ブロックだけを返し本文が空だった場合、そのまま投げられても
  // ModelInferenceError に包まれても（wrapped）、failureReason が 'reasoning_only' になること。
  it.each([false, true])(
    'preserves reasoning-only model completions in failure_reason (wrapped=%s)',
    async (wrapped) => {
      const error = new EmptyAssistantCompletionError({
        reason: 'reasoning_only',
        finishReason: 'end_turn',
        contentBlockCount: 1,
        reasoningBlockCount: 1,
        textCharacterCount: 0,
        model: 'test-model',
        transport: 'responses',
      });
      vi.mocked(runForkedAgent).mockRejectedValueOnce(
        wrapped
          ? new ModelInferenceError('empty completion', {
              kind: 'unknown',
              phase: 'after_output',
              code: error.code,
              cause: error,
            })
          : error,
      );

      const result = await runForkCompact(createContext());

      expect(result.newHistory).toBeNull();
      expect(result.info.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
      );
      expect(result.info.failureReason).toBe('reasoning_only');
    },
  );

  // 【補足】cause の奥にあるカスタムプロバイダーへのアクセス拒否も検出し、'provider_access'
  // （サーキットブレーカーで数えない失敗）として分類すること。
  it('preserves nested custom-provider access failures', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Model request failed'), {
        cause: new CustomProviderAccessError('denied'),
      }),
    );

    const result = await runForkCompact(createContext());

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.failureReason).toBe('provider_access');
  });

  // 【補足】要約テキストの整形（タグ解析）のテストを全体・部分圧縮の両方で行う。
  // compact() は指定した生出力を返すモックを仕込んで圧縮を 1 回実行するヘルパー。
  // summaryParseReason はどの形式として解析したかの記録（paired: タグが対になっている、
  // plain: タグなし、open_only/close_only: 開始/終了タグの片方だけ）。
  describe.each(['full', 'partial'] as const)('%s summary cleanup', (mode) => {
    async function compact(textContent: string) {
      vi.mocked(runForkedAgent).mockResolvedValueOnce({
        messages: [],
        totalUsage: { input_tokens: 0, output_tokens: 0 },
        textContent,
      } as unknown as Awaited<ReturnType<typeof runForkedAgent>>);

      const context = createContext();
      return mode === 'full'
        ? runForkCompact(context)
        : runPartialForkCompact(context, { direction: 'up_to', pivotIndex: 1 });
    }

    // 【補足】タグが揃っていない出力でも、中身が使えれば圧縮成功とすること。
    // 対になった <summary> は「Summary:」見出し付きに整形され、<analysis> ブロックは除去される。
    it.each([
      [
        '<summary>paired summary</summary>',
        'Summary:\npaired summary',
        'summary_parse_paired',
      ],
      ['plain summary', 'plain summary', 'summary_parse_plain'],
      [
        '<summary>unfinished summary',
        '<summary>unfinished summary',
        'summary_parse_open_only',
      ],
      [
        'summary without opening tag</summary>',
        'summary without opening tag</summary>',
        'summary_parse_close_only',
      ],
      [
        '<analysis>scratchpad</analysis>usable summary',
        'usable summary',
        'summary_parse_plain',
      ],
    ])(
      'accepts usable output without paired tags: %s',
      async (raw, expected, failureReason) => {
        const result = await compact(raw);

        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
        expect(result.summaryParseReason).toBe(failureReason);
        expect(result.newHistory).not.toBeNull();
        expect(result.compactSummary).toBe(expected);
        expect(JSON.stringify(result.newHistory)).toContain(
          expected.replaceAll('\n', '\\n'),
        );
      },
    );

    // 【補足】空白以外の生出力があれば寛容に受け入れること（例: 分析だけ、閉じていない分析、
    // 空の <summary>）。要約本文の中にタグ名が文字列として含まれていても壊さずに残すことも確認する。
    it.each([
      ['<analysis>draft</analysis>', '', 'summary_parse_plain'],
      [
        '<analysis>unfinished draft',
        '<analysis>unfinished draft',
        'summary_parse_plain',
      ],
      ['<summary> </summary>', 'Summary:', 'summary_parse_paired'],
      [
        '<analysis>draft</analysis><summary></summary>',
        'Summary:',
        'summary_parse_paired',
      ],
      [
        '<analysis>draft</analysis><summary>Keep `<analysis>` and `<summary>`. Pending: fix A</summary>',
        'Summary:\nKeep `<analysis>` and `<summary>`. Pending: fix A',
        'summary_parse_paired',
      ],
    ])(
      'accepts nonempty raw output with permissive formatting: %s',
      async (raw, expected, parseReason) => {
        const result = await compact(raw);
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
        expect(result.info.failureReason).toBeUndefined();
        expect(result.summaryParseReason).toBe(parseReason);
        expect(result.compactSummary).toBe(expected);
        expect(result.newHistory).not.toBeNull();
        expect(JSON.stringify(result.newHistory)).toContain(
          expected.replaceAll('\n', '\\n'),
        );
      },
    );

    // 【補足】空白・改行だけの出力は「空の要約」として失敗にすること。
    it('rejects whitespace-only raw output', async () => {
      const result = await compact(' \n ');
      expect(result.newHistory).toBeNull();
      expect(result.info.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
      );
      expect(result.info.failureReason).toBe('empty_summary');
    });
  });

  // 【補足】進捗イベント（summarizing / post_processing）に、起動理由（reactive）と
  // 所有者情報（セッションスコープ・対象）がそのまま載ること。UI が正しいセッションに表示するため。
  it('preserves reactive trigger and owner on progress events', async () => {
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: { input_tokens: 0, output_tokens: 0 },
      textContent:
        '<analysis>internal reasoning</analysis><summary>usable summary</summary>',
    } as unknown as Awaited<ReturnType<typeof runForkedAgent>>);
    const context = createContext();
    context.input.trigger = 'reactive';
    const progressSpy = vi.spyOn(coreEvents, 'emitCompressionProgress');

    try {
      await runForkCompact(context);

      expect(progressSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'summarizing',
          trigger: 'reactive',
          sessionScopeId: 'session-main',
          target: 'main',
        }),
      );
      expect(progressSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'post_processing',
          trigger: 'reactive',
          sessionScopeId: 'session-main',
          target: 'main',
        }),
      );
    } finally {
      progressSpy.mockRestore();
    }
  });

  // 【補足】1 回目は PTL で失敗、2 回目で成功するシナリオ。各フォークリクエストの完了時に
  // onCompleted 経由で通知される「リクエスト ID と使用量（クレジット）」が、失敗した分も含めて
  // onCompactUsage に順に報告され、圧縮結果自体には影響しないこと（課金の取りこぼし防止）。
  it('observes actual fork request ids and usage without changing the result', async () => {
    const usageEvents: unknown[] = [];
    const onUsage = (event: unknown) => usageEvents.push(event);
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      params.onCompleted?.({
        model: params.model ?? params.config.getModel(),
        requestId: 'compact-request-failed',
        modelRequestIds: ['compact-request-failed'],
        modelRequests: [],
        modelRequestResults: [],
        totalUsage: { ...cloneUsage(), credits: 0.25 },
        durationMs: 400,
        success: false,
      });
      throw ptlError(
        'Prompt is too long: 120000 tokens exceeds the limit 100000',
      );
    });
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      const totalUsage = {
        ...cloneUsage(),
        input_tokens: 120,
        output_tokens: 30,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 10,
        credits: 1.5,
        billable: true,
      };
      params.onCompleted?.({
        model: params.model ?? params.config.getModel(),
        requestId: 'compact-request-1',
        modelRequestIds: ['compact-request-1'],
        modelRequests: [
          {
            requestId: 'compact-request-1',
            model: params.model ?? params.config.getModel(),
            ttftMs: 200,
            durationMs: 500,
            usage: totalUsage,
            thinkingTokens: 12,
            finishReason: 'end_turn',
          },
        ],
        modelRequestResults: [],
        totalUsage,
        durationMs: 900,
        success: true,
      });
      return {
        messages: [],
        totalUsage,
        textContent:
          '<analysis>internal reasoning</analysis><summary>usable summary</summary>',
      };
    });

    const context = createContext();
    context.input.onCompactUsage = onUsage;
    const result = await runForkCompact(context);

    expect(usageEvents).toMatchObject([
      {
        sessionId: 'root-session-main',
        modelRequestIds: ['compact-request-failed'],
        usage: { credits: 0.25 },
      },
      {
        sessionId: 'root-session-main',
        modelRequestIds: ['compact-request-1'],
        usage: { credits: 1.5 },
      },
    ]);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  // 【補足】圧縮が失敗して境界が作られなかった場合でも、課金済みの使用量は報告されること。
  it('exposes billed usage when compression fails without a boundary', async () => {
    clearSessionCredits('root-session-main');
    const usageEvents: unknown[] = [];
    const onUsage = (event: unknown) => usageEvents.push(event);
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      recordCompletedRequest({
        sessionId: 'root-session-main',
        requestId: 'failed-request',
        model: params.model ?? params.config.getModel(),
        usage: { credits: 0.5, billable: true },
      });
      params.onCompleted?.({
        model: params.model ?? params.config.getModel(),
        modelRequestIds: ['failed-request'],
        modelRequests: [],
        modelRequestResults: [],
        totalUsage: cloneUsage(),
        durationMs: 10,
        success: false,
      });
      throw new Error('request failed');
    });
    try {
      const context = createContext();
      context.input.onCompactUsage = onUsage;
      const result = await runForkCompact(context);
      expect(result.newHistory).toBeNull();
      expect(usageEvents).toMatchObject([
        { modelRequestIds: ['failed-request'], usage: { credits: 0.5 } },
      ]);
    } finally {
      clearSessionCredits('root-session-main');
    }
  });

  // 【補足】ここからメディア／PTL 復旧のテスト。大きな画像（base64）を含む履歴で
  // 「プロンプトが長すぎる」エラーが出たら、2 回目は画像を '[image]' という文字列に置き換えて
  // 再試行し、成功すること。
  it('retries prompt-too-long compaction without inline media', async () => {
    const context = createContext();
    context.workingHistory = [
      {
        type: 'attachment',
        uuid: 'image-attachment',
        timestamp: '2026-08-31T00:00:00.000Z',
        attachment: {
          type: 'image_file',
          filename: '/tmp/screenshot.png',
          displayPath: 'screenshot.png',
          mediaType: 'image/png',
          originalSize: 20_000_000,
          base64: 'large-base64-payload',
        },
      },
      ...context.workingHistory,
    ];
    vi.mocked(runForkedAgent)
      .mockRejectedValueOnce(ptlError('Input is too long'))
      .mockResolvedValueOnce({
        messages: [],
        totalUsage: { input_tokens: 0, output_tokens: 0 },
        textContent: '<analysis>ok</analysis><summary>usable summary</summary>',
      } as unknown as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(runForkedAgent).toHaveBeenCalledTimes(2);

    const firstContext =
      vi.mocked(runForkedAgent).mock.calls[0]?.[0].forkContextMessages;
    const retryContext =
      vi.mocked(runForkedAgent).mock.calls[1]?.[0].forkContextMessages;
    expect(JSON.stringify(firstContext)).toContain('large-base64-payload');
    expect(JSON.stringify(retryContext)).toContain('[image]');
    expect(JSON.stringify(retryContext)).not.toContain('large-base64-payload');
  });

  // 【補足】「メディアが大きすぎる」（media_too_large）エラーでも同様に画像を外して再試行すること。
  it('retries media-too-large compaction without inline media', async () => {
    const context = createContext();
    context.workingHistory = [
      {
        type: 'attachment',
        uuid: 'image-attachment',
        timestamp: '2026-08-31T00:00:00.000Z',
        attachment: {
          type: 'image_file',
          filename: '/tmp/screenshot.png',
          displayPath: 'screenshot.png',
          mediaType: 'image/png',
          originalSize: 20_000_000,
          base64: 'large-base64-payload',
        },
      },
      ...context.workingHistory,
    ];
    const mediaError = Object.assign(new Error('Error in upstream response'), {
      details: JSON.stringify({
        code: 'media_too_large',
        message: 'Too much media in request',
      }),
    });
    vi.mocked(runForkedAgent)
      .mockRejectedValueOnce(mediaError)
      .mockResolvedValueOnce({
        messages: [],
        totalUsage: { input_tokens: 0, output_tokens: 0 },
        textContent: '<analysis>ok</analysis><summary>usable summary</summary>',
      } as unknown as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(runForkedAgent).toHaveBeenCalledTimes(2);
    const retryContext =
      vi.mocked(runForkedAgent).mock.calls[1]?.[0].forkContextMessages;
    expect(JSON.stringify(retryContext)).toContain('[image]');
    expect(JSON.stringify(retryContext)).not.toContain('large-base64-payload');
  });

  // 【補足】復旧手順が段階的に適用されることの確認:
  //   1 回目: 元の履歴（画像あり）→ media_too_large で失敗
  //   2 回目: 画像を外した履歴 → PTL で失敗
  //   3 回目: さらに古いメッセージ（最初のユーザー依頼）を削った履歴 → 成功
  // また、再試行用の加工はコピーに対して行い、元の workingHistory は変更しないこと。
  it('links media removal and PTL truncation to their actual summary forks', async () => {
    const context = createContext();
    context.workingHistory = [
      {
        type: 'attachment',
        uuid: 'image-trace',
        timestamp: '2026-08-31T00:00:00.000Z',
        attachment: {
          type: 'image_file',
          filename: '/tmp/image.png',
          displayPath: 'image.png',
          mediaType: 'image/png',
          originalSize: 100,
          base64: 'inline-image-payload',
        },
      },
      ...context.workingHistory,
    ];
    const original = [...context.workingHistory];
    vi.mocked(runForkedAgent)
      .mockRejectedValueOnce(
        Object.assign(new Error('Too much media in request'), {
          code: 'media_too_large',
          status: 413,
        }),
      )
      .mockRejectedValueOnce(ptlError('Prompt is too long'))
      .mockResolvedValueOnce({
        messages: [],
        totalUsage: cloneUsage(),
        textContent: '<summary>usable summary</summary>',
      });

    const result = await runForkCompact(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    const contexts = vi
      .mocked(runForkedAgent)
      .mock.calls.map(([params]) => JSON.stringify(params.forkContextMessages));
    expect(contexts[0]).toContain('inline-image-payload');
    expect(contexts[1]).not.toContain('inline-image-payload');
    expect(contexts[1]).toContain('Investigate compact failures.');
    expect(contexts[2]).not.toContain('Investigate compact failures.');
    expect(context.workingHistory).toEqual(original);
  });

  // 【補足】クォータ切れのように再試行しても直らないエラーでは、画像を外す再試行をせず 1 回で終えること。
  it('stops media recovery on a non-recoverable error', async () => {
    const context = createContext();
    context.workingHistory = [
      {
        type: 'attachment',
        uuid: 'image-stop',
        timestamp: '2026-08-31T00:00:00.000Z',
        attachment: {
          type: 'image_file',
          filename: '/tmp/image.png',
          displayPath: 'image.png',
          mediaType: 'image/png',
          originalSize: 100,
          base64: 'inline-image-payload',
        },
      },
      ...context.workingHistory,
    ];
    vi.mocked(runForkedAgent).mockRejectedValueOnce(createQuotaError());
    const result = await runForkCompact(context);
    expect(result.info.failureReason).toBe('quota_exhausted');
    expect(runForkedAgent).toHaveBeenCalledTimes(1);
  });

  // 【補足】request_too_large は既存の分類器で 'media_too_large' と判定され、画像が無い履歴では
  // 再試行せずに失敗を返すこと。
  it('returns media-too-large from the existing request classifier', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Error in upstream response'), {
        details: JSON.stringify({ code: 'request_too_large' }),
      }),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.failureReason).toBe('media_too_large');
    expect(runForkedAgent).toHaveBeenCalledTimes(1);
  });

  // 【補足】選択された圧縮用モデル（API キーを含む接続情報付き）と、マージ済みの完全な設定
  // （sampling/reasoning/context）を compactSelection としてそのまま渡すこと。
  // 旧方式の個別パラメータ（thinkingBudget、reasoningEffort など）を組み立て直したり、
  // 認証情報を再構築したりしない（AGENTS.md「ModelProvider selection」の方針）。
  // skipCacheWrite: true は、要約リクエストでプロンプトキャッシュへの書き込みを行わない指定。
  it('passes the selected direct model and complete configuration without rebuilding credentials', async () => {
    const context = createContext();
    const compactModel = {
      ...testProviderModelResolution('openai/compact-model').model,
      source: 'openai',
      connection: {
        model: 'compact-upstream',
        provider: 'openai',
        parameters: { api_key: 'sk-compact' },
      },
    };
    const selected = {
      model: compactModel,
      config: {
        sampling: { temperature: 0.7, topP: 0.9, topK: 20 },
        reasoning: {
          effort: 'high' as const,
          thinking: { type: 'enabled' as const, budgetTokens: 8192 },
          preserve: false,
        },
        context: { maxOutputTokens: 16_384, contextWindow: 128_000 },
      },
    };
    const policyLabels = { taskId: 'compact-task', subTask: 'compact-label' };
    context.input.policyLabels = policyLabels;
    vi.mocked(context.input.modelProviderManager.select).mockResolvedValue(
      selected,
    );
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      messages: [],
      totalUsage: cloneUsage(),
      textContent: '<summary>usable summary</summary>',
    } as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(context.input.modelProviderManager.select).toHaveBeenCalledTimes(1);
    const params = vi.mocked(runForkedAgent).mock.calls[0][0];
    expect(params.model).toBe(compactModel.key);
    expect(params.compactSelection).toBe(selected);
    expect(params.policyLabels).toBe(policyLabels);
    expect(params).toMatchObject({
      sessionId: 'root-session-main',
      sessionScopeId: 'session-main',
      toolChoice: 'none',
      skipCacheWrite: true,
    });
    for (const field of [
      'customModelOverride',
      'generation',
      'thinkingBudget',
      'reasoningEffort',
      'contextWindow',
    ]) {
      expect(params).not.toHaveProperty(field);
    }
  });

  // 【補足】親と同じモデルで圧縮する場合、thinking 設定が未指定・無効・有効のいずれでも、
  // 親の選択結果オブジェクトをそのまま compactSelection として渡し、設定を書き換えないこと。
  it.each([
    undefined,
    { type: 'disabled' },
    { type: 'enabled', budgetTokens: 8192 },
  ] as const)(
    'forwards the complete same-model snapshot with thinking %j',
    async (thinking) => {
      const context = createContext();
      const parent = testProviderModelResolution('test-model', {
        sampling: { temperature: 1, topP: 0.95, topK: 20 },
        reasoning: {
          effort: 'high',
          preserve: false,
          ...(thinking ? { thinking } : {}),
        },
        context: { maxOutputTokens: 16_384, contextWindow: 128_000 },
      });
      context.input.modelResolution = parent;
      vi.mocked(runForkedAgent).mockResolvedValueOnce({
        messages: [],
        totalUsage: cloneUsage(),
        textContent: '<summary>usable summary</summary>',
      } as Awaited<ReturnType<typeof runForkedAgent>>);

      expect((await runForkCompact(context)).info.compressionStatus).toBe(
        CompressionStatus.COMPRESSED,
      );
      const params = vi.mocked(runForkedAgent).mock.calls[0][0];
      expect(params.compactSelection).toBe(parent);
      expect(params.compactSelection?.config.reasoning?.thinking).toEqual(
        thinking,
      );
      expect(params).not.toHaveProperty('thinkingBudget');
      expect(params).not.toHaveProperty('generation');
    },
  );

  // 【補足】圧縮用モデルの選択（遅延解決）中にキャンセルされた場合は、そのエラーをそのまま
  // 再送出し、フォークを開始しないこと。
  it.each([
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    new Error('Operation cancelled by user'),
  ])(
    'rethrows lazy compact resolver cancellation without starting the fork',
    async (cancellationError) => {
      const context = createContext();
      vi.mocked(context.input.modelProviderManager.select).mockRejectedValue(
        cancellationError,
      );

      await expect(runForkCompact(context)).rejects.toBe(cancellationError);
      expect(runForkedAgent).not.toHaveBeenCalled();
    },
  );

  // 【補足】正常時、フォークに渡される中断シグナル（AbortSignal）は中断されていない状態であること
  // （タイムアウト等で途中打ち切りされず、要約が返るまで待つ）。
  it('keeps an in-flight fork running until it returns a usable summary', async () => {
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      expect(params.signal?.aborted).toBe(false);
      return {
        messages: [],
        totalUsage: cloneUsage(),
        textContent: '<summary>usable summary</summary>',
      } as Awaited<ReturnType<typeof runForkedAgent>>;
    });
    const result = await runForkCompact(createContext());

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).not.toBeNull();
  });

  // 【補足】ユーザーによるキャンセル（AbortError）はプロバイダー失敗として分類せず、例外として再送出すること。
  it('rethrows user cancellation instead of classifying it as a provider failure', async () => {
    const abortError = new Error('Operation cancelled by user');
    abortError.name = 'AbortError';
    vi.mocked(runForkedAgent).mockRejectedValueOnce(abortError);

    await expect(runForkCompact(createContext())).rejects.toBe(abortError);
  });

  // 【補足】親の AbortController を abort() すると、実行中のフォークに渡したシグナルも中断され、
  // 圧縮全体が AbortError で終わること。手順:
  //   1. フォークのモックは渡されたシグナルの 'abort' イベントで reject する Promise を返す
  //   2. vi.waitFor でフォークが開始されシグナルを受け取るまで待つ
  //   3. 親を abort し、子シグナルも aborted になったことを確認する
  it('propagates parent cancellation to an in-flight fork', async () => {
    const controller = new AbortController();
    const context = createContext();
    context.input.abortSignal = controller.signal;
    let childSignal: AbortSignal | undefined;
    vi.mocked(runForkedAgent).mockImplementationOnce(
      (params) =>
        new Promise((_resolve, reject) => {
          childSignal = params.signal;
          params.signal?.addEventListener(
            'abort',
            () => reject(params.signal?.reason),
            { once: true },
          );
        }),
    );

    const compact = runForkCompact(context);
    const rejection = compact.catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(childSignal).toBeDefined();
    });
    controller.abort();

    await expect(rejection).resolves.toMatchObject({
      name: 'AbortError',
    });
    expect(childSignal?.aborted).toBe(true);
  });

  // 【補足】TypeError などのローカルなプログラムエラーはプロバイダーの失敗とは区別し、'local_error' にすること。
  it('classifies local programming errors separately from provider failures', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      new TypeError('config.getWorkspaceContext is not a function'),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
    );
    expect(result.info.failureReason).toBe('local_error');
  });

  // 【補足】HTTP 429 は一時的な失敗 'rate_limited' に分類されること。
  it('classifies HTTP rate limits as transient request failures', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Too many requests'), { status: 429 }),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.failureReason).toBe('rate_limited');
  });

  // 【補足】HTTP 5xx は 'server_error' に分類されること。
  it('classifies HTTP 5xx failures as server errors', async () => {
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Internal server error'), {
        code: 'http_error',
        status: 503,
      }),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.failureReason).toBe('server_error');
  });

  // 【補足】PTL が続いて復旧の再試行（ここでは 1 回）を使い切った場合、全体で 1 回の
  // 'prompt_too_long' 失敗として扱うこと（フォーク呼び出しは計 2 回）。
  it('classifies exhausted prompt-too-long recovery as one request failure', async () => {
    vi.mocked(runForkedAgent).mockRejectedValue(
      ptlError('Prompt is too long: 120000 tokens exceeds the limit 100000'),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.failureReason).toBe('prompt_too_long');
    expect(runForkedAgent).toHaveBeenCalledTimes(2);
  });

  // 【補足】上流 API のエラー本文の奥（JSON の中の JSON）に埋まった
  // 「maximum context length」メッセージも PTL として認識し、再試行すること。
  it('classifies a nested maximum context length error as prompt-too-long', async () => {
    const body = JSON.stringify({
      code: 'provider_error',
      message: 'Error in upstream response',
      details: JSON.stringify({
        error: {
          code: 'invalid_request_error',
          message:
            "This model's maximum context length is 1048576 tokens. However, you requested 1052983 tokens (1004983 in the messages, 48000 in the completion).",
        },
      }),
    });
    vi.mocked(runForkedAgent).mockRejectedValue(
      Object.assign(ptlError(`Qoder API error: BAD_REQUEST - ${body}`), {
        code: 'http_error',
        status: 400,
      }),
    );

    const result = await runForkCompact(createContext());

    expect(result.info.failureReason).toBe('prompt_too_long');
    expect(runForkedAgent).toHaveBeenCalledTimes(2);
  });

  // 【補足】<analysis> と <summary> が揃った標準的な出力は 'summary_parse_paired' として成功すること。
  it('accepts a paired full-fork summary', async () => {
    vi.mocked(runForkedAgent).mockImplementationOnce(async () => ({
      messages: [],
      totalUsage: { input_tokens: 0, output_tokens: 0 },
      textContent: '<analysis>ok</analysis><summary>usable summary</summary>',
    }) as unknown as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(createContext());

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.summaryParseReason).toBe('summary_parse_paired');
    expect(result.info.failureReason).toBeUndefined();
    expect(result.newHistory).not.toBeNull();
  });

  // 【補足】mockImplementationOnce 経由で空文字が返った場合も「空の要約」になること。
  it('classifies empty fork output as an empty summary', async () => {
    vi.mocked(runForkedAgent).mockImplementationOnce(async () => ({
      messages: [],
      totalUsage: { input_tokens: 0, output_tokens: 0 },
      textContent: '',
    }) as unknown as Awaited<ReturnType<typeof runForkedAgent>>);

    const result = await runForkCompact(createContext());

    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(result.info.failureReason).toBe('empty_summary');
  });
});
