/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { GoalTurnPermit } from '../goals/goal-protocol.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ErroredToolCall } from './coreToolScheduler.js';
import { CoreToolScheduler } from './coreToolScheduler.js';
import { LlmChat, StreamEventType } from './llm-chat.js';
import { LlmEventType, Turn } from './turn.js';

// 【補足】このファイルの役割: Goal（長期目標）機能のターン許可証（GoalTurnPermit）が、
// Turn → LlmChat → ツール呼び出し要求 → チャット記録（ChatRecordingService）まで正しく受け渡されるかを
// 横断的に検証する結合テスト。対象は turn.ts の Turn、llm-chat.ts の processStreamResponse、
// coreToolScheduler.ts の recordToolResults。permit はどの Goal のどのリビジョン・どのターンで
// 生じた証跡（evidence）かを記録に残すための識別子で、goals/goal-protocol.ts で定義される。

// 【補足】テスト全体で使う基準の許可証。goalId / revision（楽観ロック用の版数）/ turnId を持つ。

const permit: GoalTurnPermit = {
  goalId: 'goal-1',
  revision: 1,
  turnId: 'turn-1',
};

describe('Goal turn evidence propagation', () => {
  // 【補足】Turn が受け取った permit を「防御的コピー」して保持し、LLM 呼び出し（sendMessageStream）と
  // ツール呼び出し要求イベント（ToolCallRequest）に添付することを検証する。
  // 生成後に入力側オブジェクト（inputPermit.revision = 99）を書き換えても影響しないことで、
  // コピーされていることを確認している（Java の防御的コピー（defensive copy）と同じ考え方）。
  it('forwards a defensive permit through Turn and attaches it to tool requests', async () => {
    const inputPermit: GoalTurnPermit = { ...permit };
    // 【補足】`async function*` は非同期ジェネレーター。LLM のストリーミング応答を模して、
    // ツール呼び出し（functionCalls）を 1 つ含むチャンクを 1 回だけ yield する。
    // `as unknown as X` は型を強制変換するテスト用のキャスト（必要なフィールドだけ持つ偽オブジェクトを渡す）。
    const sendMessageStream = vi.fn().mockResolvedValue(
      (async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: {
            functionCalls: [
              { id: 'goal-tool-call', name: 'read_file', args: {} },
            ],
          } as unknown as GenerateContentResponse,
        };
      })(),
    );
    const turn = new Turn(
      { sendMessageStream } as unknown as LlmChat,
      'goal-prompt',
      inputPermit,
    );
    inputPermit.revision = 99;

    const events = [];
    for await (const event of turn.run(
      'test-model',
      [{ text: 'continue' }],
      new AbortController().signal,
    )) {
      events.push(event);
    }

    expect(sendMessageStream).toHaveBeenCalledWith(
      'test-model',
      expect.any(Object),
      'goal-prompt',
      permit,
      // A Turn built without isSessionTurn (as turnModelRound does for
      // background rounds) must not claim ledger membership.
      // isSessionTurn を指定せずに作られた Turn（turnModelRound がバックグラウンドのラウンドで作るもの）は、
      // 台帳（ledger）への所属を主張してはならない。
      {},
    );
    const toolRequest = events.find(
      (event) => event.type === LlmEventType.ToolCallRequest,
    );
    expect(toolRequest?.value).toMatchObject({
      callId: 'goal-tool-call',
      goalContext: permit,
    });
    expect(toolRequest?.value.goalContext).not.toBe(inputPermit);
  });

  // 【補足】LlmChat の private メソッド processStreamResponse を直接駆動し、
  // (1) 正常終了したアシスタント応答の記録（recordAssistantTurn）と、
  // (2) ストリーム途中で失敗したときに保留される部分応答の記録（pendingPartialAssistantRecord）
  // の両方に permit が付くことを確認する。private メンバーには `as unknown as {...}` で型を付け替えてアクセスしている。
  it('attaches the permit to normal and deferred assistant attempts', async () => {
    const recordAssistantTurn = vi.fn();
    const chat = new LlmChat(
      {
        getContentGeneratorConfig: () => ({ contextWindowSize: 4096 }),
      } as unknown as Config,
      {},
      [],
      { recordAssistantTurn } as unknown as ChatRecordingService,
    );
    const internal = chat as unknown as {
      processStreamResponse: (
        model: string,
        stream: AsyncGenerator<GenerateContentResponse>,
        routeKey: string,
        fixedInputVersion: number,
        goalContext?: GoalTurnPermit,
      ) => AsyncGenerator<GenerateContentResponse>;
      pendingPartialAssistantRecord:
        | Parameters<ChatRecordingService['recordAssistantTurn']>[0]
        | null;
    };
    const normalStream = (async function* () {
      yield {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'normal result' }] },
            finishReason: 'STOP',
          },
        ],
      } as GenerateContentResponse;
    })();

    for await (const _ of internal.processStreamResponse(
      'test-model',
      normalStream,
      'test-route',
      0,
      permit,
    )) {
      // Consume the persisted normal assistant attempt.
      // 永続化される通常のアシスタント応答を最後まで消費する。
    }
    expect(recordAssistantTurn).toHaveBeenCalledWith(
      expect.objectContaining({ goalContext: permit }),
    );

    const partialStream = (async function* () {
      yield {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'partial-goal-call',
                    name: 'read_file',
                    args: {},
                  },
                },
              ],
            },
          },
        ],
      } as GenerateContentResponse;
      // 【補足】ツール呼び出しを 1 チャンク返した直後に例外を投げ、ストリームの途中失敗を再現する。
      throw new Error('partial stream failed');
    })();
    await expect(
      (async () => {
        for await (const _ of internal.processStreamResponse(
          'test-model',
          partialStream,
          'test-route',
          0,
          permit,
        )) {
          // Consume until the deferred partial attempt is staged.
          // 遅延記録される部分的な応答が保留状態になるまで消費する。
        }
      })(),
    ).rejects.toThrow('partial stream failed');
    expect(internal.pendingPartialAssistantRecord).toMatchObject({
      goalContext: permit,
      message: [
        expect.objectContaining({
          functionCall: expect.objectContaining({ id: 'partial-goal-call' }),
        }),
      ],
    });
  });

  // 【補足】ツール結果の記録で、通常ツールには goalContext のみ、Goal 制御ツール（ToolNames.GET_GOAL）には
  // さらに provenance: 'goal_runtime'（Goal ランタイム由来の証跡）が付くことを確認する。
  // Object.create(CoreToolScheduler.prototype) でコンストラクタを通さずにインスタンスを作り、
  // 必要なフィールド（chatRecordingService）だけ差し込んでメソッド単体を試験している。
  it('records Goal worker results as runtime evidence and other tools normally', () => {
    const recordToolResult = vi.fn();
    const scheduler = Object.create(CoreToolScheduler.prototype) as {
      chatRecordingService: { recordToolResult: typeof recordToolResult };
      recordToolResults(calls: ErroredToolCall[]): void;
    };
    scheduler.chatRecordingService = { recordToolResult };
    const completedCall = (name: string, callId: string): ErroredToolCall => ({
      status: 'error',
      request: {
        callId,
        name,
        args: {},
        isClientInitiated: false,
        prompt_id: 'recording-prompt',
        goalContext: { ...permit },
      },
      response: {
        callId,
        responseParts: [
          {
            functionResponse: {
              id: callId,
              name,
              response: { output: 'result' },
            },
          },
        ],
        resultDisplay: undefined,
        error: new Error('test'),
        errorType: undefined,
      },
    });

    scheduler.recordToolResults([
      completedCall('external_fact_tool', 'ordinary-call'),
    ]);
    scheduler.recordToolResults([
      completedCall(ToolNames.GET_GOAL, 'goal-control-call'),
    ]);

    // 【補足】mock.calls[n][2] は n 回目の呼び出しの第 3 引数（記録オプション）。
    expect(recordToolResult.mock.calls[0]?.[2]).toEqual({
      goalContext: permit,
    });
    expect(recordToolResult.mock.calls[1]?.[2]).toEqual({
      goalContext: permit,
      provenance: 'goal_runtime',
    });
  });
});
