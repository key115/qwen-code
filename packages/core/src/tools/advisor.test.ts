/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  runWithAgentChat,
  runWithAgentContext,
} from '../agents/runtime/agent-context.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { Content } from '@google/genai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import { AdvisorTool, ADVISOR_SYSTEM_INSTRUCTION } from './advisor.js';
import { ToolNames } from './tool-names.js';
import { Kind } from './tools.js';
import { content, fnCall, fnResponse } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: advisor ツール（./advisor.ts の AdvisorTool）の単体テスト。
// advisor は「作業中のメインモデル（executor）が、別の助言用モデル（advisor）に作業状況を
// 見せて意見をもらう」ためのツール。テストでは次の点を検証する:
// - advisor モデルへ渡す入力（executor のシステム指示・ツール宣言・会話記録）が正しく
//   切り出され、思考過程（thought）やバイナリ、advisor 呼び出し以降のパートが除去されること
// - モデル解決失敗・使用回数上限・プロバイダーエラー時に例外を投げず「助言なしで続行」の結果を返すこと
// - サブエージェント内ではそのエージェントの会話を使い、無ければ安全側（fail closed）で失敗すること
// - ユーザー中断（AbortSignal）だけは例外として伝播すること
// 実際の LLM 通信は runForkedAgent()（../agents/forkedAgent.ts）が行うため、これをモックして
// 呼び出し引数（モデル名・入力 JSON など）を検査する。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作るための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// 通常の const ではファクトリ内から参照できない。
const mockRunForkedAgent = vi.hoisted(() => vi.fn());

// 【補足】runForkedAgent を差し替え、実際のモデル問い合わせを発生させない。
vi.mock('../agents/forkedAgent.js', () => ({
  runForkedAgent: mockRunForkedAgent,
}));

// 【補足】advisor の返答例（構造化レビュー形式）。既定のモック戻り値として使う。
const review = {
  verdict: 'The approach is sound.',
  risks: 'Retries are not covered.',
  missingEvidence: 'No failing test output was shown.',
  recommendation: 'Add one focused regression test.',
};

// A runForkedAgent result from the advisor model.
// advisor モデルから返ってきた runForkedAgent の結果オブジェクトを作るヘルパー。
function forked(
  text: string,
  jsonResult: unknown,
  usage = { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0 },
) {
  return { text, jsonResult, usage, model: 'advisor-model' };
}

// 【補足】AdvisorTool が参照する Config のメソッドだけを持つ偽オブジェクトを作る。
// - history: executor の会話履歴。省略時は「ユーザー依頼 → read_file 呼び出し → 結果 →
//   モデル応答（テキスト・思考・画像・advisor 呼び出し・呼び出し後テキスト）」の既定履歴を使う。
//   既定履歴は sanitize の各ケース（思考除去・バイナリ省略・呼び出し後の切り捨て）を一度に確認できる形。
// - dispatchedInstruction: 指定すると getDispatchedGenerationConfig()（直近で実際に送った設定）を
//   生やす。スプレッド `...(cond && {...})` は条件が真のときだけプロパティを追加する TS/JS の定番表現。
// `as unknown as Config` は必要なメソッドだけの部分オブジェクトを Config 型として扱うためのキャスト
// （Java の強制キャストに近く、型チェックを意図的に回避している）。
function makeConfig(
  history?: Content[],
  dispatchedInstruction?: string,
): Config {
  return {
    getModel: () => 'executor-model',
    getAdvisorModel: () => 'advisor-model',
    tryConsumeAdvisorUse: () => true,
    getContentGeneratorConfig: () => undefined,
    getFastModel: () => undefined,
    getAllConfiguredModels: () => [],
    getGeminiClient: () => ({
      getChat: () => ({
        ...(dispatchedInstruction !== undefined && {
          getDispatchedGenerationConfig: () => ({
            systemInstruction: dispatchedInstruction,
          }),
        }),
        getGenerationConfig: () => ({
          systemInstruction: { parts: [{ text: 'executor system' }] },
          tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
        }),
        getHistory: () =>
          history ??
          ([
            { role: 'user', parts: [{ text: 'fix the bug' }] },
            content(
              'model',
              fnCall('read_file', { path: 'package.json' }, 'read-1'),
            ),
            content(
              'user',
              fnResponse(
                'read_file',
                { output: '{"name":"qwen-code"}' },
                'read-1',
              ),
            ),
            content(
              'model',
              { text: 'I inspected the package.' },
              { text: 'hidden reasoning', thought: true },
              {
                inlineData: { mimeType: 'image/png', data: 'raw-bytes' },
              },
              fnCall(ToolNames.ADVISOR, {}),
              { text: 'text after the call must not be forwarded' },
            ),
          ] as Content[]),
      }),
    }),
  } as unknown as Config;
}

// 【補足】ツールを生成 → build({})（パラメータ検証して呼び出しオブジェクトを作る）→ execute() まで
// 一気に行うショートカット。
const run = (config = makeConfig()) =>
  new AdvisorTool(config).build({}).execute(new AbortController().signal);

// The JSON user message of the first runForkedAgent call.
// 最初の runForkedAgent 呼び出しに渡されたユーザーメッセージ（JSON 文字列）をパースして返す。
const forkedInput = () =>
  JSON.parse(mockRunForkedAgent.mock.calls[0][0].userMessage) as Record<
    string,
    unknown
  >;

describe('AdvisorTool', () => {
  // 【補足】各テスト前にモックの呼び出し記録を消し、既定では「正常な助言が返る」状態にする。
  beforeEach(() => {
    vi.clearAllMocks();
    mockRunForkedAgent.mockResolvedValue(forked(review.recommendation, review));
  });

  // 【補足】advisor モデル設定は "セレクタ\0エンドポイント" 形式（NUL 文字区切り）でエンドポイントを
  // 持てる。モデル名の解決後もエンドポイント部（空文字含む）がそのまま runForkedAgent に渡ること、
  // UI 表示（getDescription）にはセレクタ部だけが出ることを確認する。
  // エンドポイントが落ちると、ユーザーが選んだ接続先ではなく別の接続先へ問い合わせてしまう。
  it.each(['https://advisor.example/v1', ''])(
    'forwards the selected registry endpoint %s',
    async (endpoint) => {
      const config = makeConfig();
      config.getAdvisorModel = () => `openai:advisor-model\0${endpoint}`;
      const tool = new AdvisorTool(config).build({});
      const result = await tool.execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(tool.getDescription()).toBe('openai:advisor-model');
      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          model: `openai:advisor-model\0${endpoint}`,
        }),
      );
    },
  );

  // 【補足】advisor は遅延ツール（shouldDefer）なので、モデルは `tool_call` ツール経由
  // （args.name = 'Advisor'）で呼ぶことがある。その形式でも呼び出し位置を見つけ、
  // それより前のパートだけを会話記録として渡す（大文字の 'Advisor' でも一致すること）ことを確認する。
  it('takes the transcript before a deferred Advisor invocation', async () => {
    const result = await run(
      makeConfig([
        { role: 'user', parts: [{ text: 'fix the bug' }] },
        content(
          'model',
          { text: 'I inspected the package.' },
          fnCall(ToolNames.TOOL_CALL, { name: 'Advisor', arguments: {} }),
          { text: 'after consultation' },
        ),
      ]),
    );
    expect(result.error).toBeUndefined();
    expect(forkedInput()['transcript']).toEqual([
      { role: 'user', parts: [{ text: 'fix the bug' }] },
      { role: 'model', parts: [{ text: 'I inspected the package.' }] },
    ]);
  });

  // 【補足】一時的に別モデル/別指示で送信した直後は、現在の設定ではなく「実際に送った設定」
  // （getDispatchedGenerationConfig）のシステム指示を advisor に見せることを確認する。
  it('reports the dispatched executor instruction after a temporary model request', async () => {
    await run(makeConfig(undefined, 'temporary model instruction'));
    expect(forkedInput()['executorSystemInstruction']).toBe(
      'temporary model instruction',
    );
  });

  // 【補足】ツールの「契約」を検証: 名前、種別 Kind.Think（ファイル変更などをしない思考補助系）、
  // パラメータなし（additionalProperties: false で余計な引数は検証エラー）、
  // 既定権限が 'allow'（ユーザー確認なしで実行可）であること。
  it('declares an empty, no-permission tool contract', async () => {
    const tool = new AdvisorTool(makeConfig());

    expect(tool.name).toBe(ToolNames.ADVISOR);
    expect(tool.kind).toBe(Kind.Think);
    expect(tool.schema.parametersJsonSchema).toMatchObject({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    await expect(tool.build({}).getDefaultPermission()).resolves.toBe('allow');
    expect(() => tool.build({ extra: true } as never)).toThrow();
  });

  // 【補足】正常系の中心となるテスト。次をまとめて確認する:
  // 1. 実行中の subagentNameContext が 'advisor'（ログ/テレメトリ上の呼び出し元名）になっている
  // 2. runForkedAgent に設定モデル・中断シグナル・フォールバック無効・advisor 専用システム指示・
  //    空履歴（親会話のキャッシュを共有しない）が渡る
  // 3. 入力 JSON に executor のシステム指示・ツール宣言・会話記録が入り、会話記録からは
  //    思考過程・advisor 呼び出し以降のテキスト・advisor 呼び出し自体が除かれ、画像は
  //    '<binary omitted>' に置換される
  // 4. 結果は UI 用の advisor_advice 表示を持ち、モデル向け本文に「助言は権限付与ではない」旨が付く
  // 5. 構造化出力（jsonSchema）は要求しない（自由形式の助言を受け取る）
  it('uses the configured model with full sanitized evidence and no tools', async () => {
    let source: string | undefined;
    mockRunForkedAgent.mockImplementationOnce(async () => {
      source = subagentNameContext.getStore();
      return forked(review.recommendation, review);
    });
    const signal = new AbortController().signal;
    const config = makeConfig();

    const result = await new AdvisorTool(config).build({}).execute(signal);

    expect(source).toBe('advisor');
    expect(mockRunForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        model: 'advisor-model',
        abortSignal: signal,
        disableModelFallbacks: true,
        cacheSafeParams: {
          generationConfig: {
            systemInstruction: ADVISOR_SYSTEM_INSTRUCTION,
          },
          history: [],
          model: 'executor-model',
          version: 0,
        },
      }),
    );
    const input = forkedInput();
    expect(input['executorSystemInstruction']).toEqual({
      parts: [{ text: 'executor system' }],
    });
    expect(JSON.stringify(input['executorToolDeclarations'])).toContain(
      'read_file',
    );
    const transcript = JSON.stringify(input['transcript']);
    expect(transcript).toContain('fix the bug');
    expect(transcript).toContain('functionCall');
    expect(transcript).toContain('functionResponse');
    expect(transcript).toContain('I inspected the package.');
    expect(transcript).toContain('<binary omitted>');
    expect(transcript).not.toContain('hidden reasoning');
    expect(transcript).not.toContain('text after the call');
    expect(transcript).not.toContain('"name":"advisor"');
    expect(result).toEqual({
      llmContent: expect.stringContaining(review.recommendation),
      returnDisplay: {
        type: 'advisor_advice',
        model: 'advisor-model',
        text: review.recommendation,
      },
    });
    expect(String(result.llmContent)).toContain('does not grant permission');
    expect(mockRunForkedAgent.mock.calls[0][0].jsonSchema).toBeUndefined();
  });

  // 【補足】advisor 側の失敗（プロバイダーエラー、空白だけの返答）でも例外を投げず、
  // error 付きの結果と「Continue the task（助言なしで続行せよ）」をモデルに返すことを確認する。
  // 例外にすると executor のターン全体が止まってしまうため。
  it('returns provider and empty-response failures to the executor without throwing', async () => {
    mockRunForkedAgent.mockRejectedValueOnce(new Error('provider unavailable'));
    const tool = new AdvisorTool(makeConfig());

    const providerFailure = await tool
      .build({})
      .execute(new AbortController().signal);
    expect(providerFailure.error?.message).toBe('provider unavailable');
    expect(providerFailure.llmContent).toContain('Continue the task');

    mockRunForkedAgent.mockResolvedValueOnce(
      forked('   ', {}, { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0 }),
    );
    const schemaFailure = await tool
      .build({})
      .execute(new AbortController().signal);
    expect(schemaFailure.error?.message).toContain('no readable guidance');
  });

  // 【補足】'fast' は「高速モデル」を指す別名だが、makeConfig の getFastModel() は undefined を返すため
  // 解決できない。その場合に executor のモデルへ黙って切り替えず（自分自身に助言を求める形になり無意味）、
  // 問い合わせ自体を行わずにエラー結果を返すことを確認する。
  it('does not fall back to the executor when the Advisor model no longer resolves', async () => {
    const config = {
      ...makeConfig(),
      getAdvisorModel: () => 'fast',
    } as Config;

    const result = await run(config);

    expect(mockRunForkedAgent).not.toHaveBeenCalled();
    expect(result.error?.message).toBe('Advisor model is no longer available.');
  });

  // 【補足】jsonResult（構造化レビュー）が無い Markdown の自由形式テキストでも、そのまま助言として扱うこと。
  it('keeps free-form advice without requiring review fields', async () => {
    const advice =
      '## Next step\nInspect the failing request, then revise the hypothesis.';
    mockRunForkedAgent.mockResolvedValueOnce({
      text: advice,
      model: 'advisor-model',
    });
    const result = await new AdvisorTool(makeConfig())
      .build({})
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toEqual({
      type: 'advisor_advice',
      model: 'advisor-model',
      text: advice,
    });
  });

  // 【補足】セッション内の使用回数上限（tryConsumeAdvisorUse() が false）に達したら、
  // モデルへ問い合わせずに上限到達のメッセージを返すこと（コスト暴走の防止）。
  it('returns the usage limit without issuing another request', async () => {
    const config = makeConfig();
    config.tryConsumeAdvisorUse = () => false;
    const result = await new AdvisorTool(config)
      .build({})
      .execute(new AbortController().signal);
    expect(result.llmContent).toContain('usage limit reached');
    expect(result.llmContent).toContain('Continue the task');
    expect(mockRunForkedAgent).not.toHaveBeenCalled();
  });

  // 【補足】サブエージェント内から呼ばれた場合の挙動。
  // runWithAgentContext / runWithAgentChat は AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ
  // Node.js の仕組み。Java の ThreadLocal に近い）に「現在のエージェント ID と会話」を設定する。
  // 前半: 子エージェントの会話（child-only evidence）が使われ、メイン会話（fix the bug）は送られないこと。
  // 後半: エージェント ID はあるのに会話が無い場合、メイン会話で代用せずエラーにすること
  //       （fail closed: 誤って別エージェントの会話を外部モデルへ送らないための安全側の設計）。
  it('uses the active subagent conversation and fails closed without it', async () => {
    const config = makeConfig();
    const child = makeConfig([
      { role: 'user', parts: [{ text: 'child-only evidence' }] },
      {
        role: 'model',
        parts: [{ functionCall: { name: 'advisor', args: {} } }],
      },
    ])
      .getGeminiClient()
      .getChat() as LlmChat;
    await runWithAgentContext('child', () =>
      runWithAgentChat(child, () =>
        new AdvisorTool(config).build({}).execute(new AbortController().signal),
      ),
    );
    const input = mockRunForkedAgent.mock.calls[0][0].userMessage;
    expect(input).toContain('child-only evidence');
    expect(input).not.toContain('fix the bug');
    mockRunForkedAgent.mockClear();
    const missing = await runWithAgentContext('child', () =>
      runWithAgentChat(undefined, () =>
        new AdvisorTool(config).build({}).execute(new AbortController().signal),
      ),
    );
    expect(missing.error?.message).toContain(
      'no conversation for the active agent',
    );
    expect(mockRunForkedAgent).not.toHaveBeenCalled();
  });

  // 【補足】問い合わせ中にユーザーが中断（AbortController.abort）した場合は、エラー結果に変換せず
  // 例外をそのまま再送出すること。これによりツール呼び出しが「失敗」ではなく「キャンセル」として扱われる。
  it('propagates cancellation', async () => {
    const controller = new AbortController();
    const abortError = new Error('cancelled');
    mockRunForkedAgent.mockImplementationOnce(() => {
      controller.abort(abortError);
      return Promise.reject(abortError);
    });

    await expect(
      new AdvisorTool(makeConfig()).build({}).execute(controller.signal),
    ).rejects.toBe(abortError);
  });
});
