/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  SDKUserMessageSchema,
  SDKUserMessageReplaySchema,
  SDKAssistantMessageSchema,
  SDKPartialAssistantMessageSchema,
  SDKResultSuccessSchema,
  SDKResultErrorSchema,
  SDKResultMessageSchema,
  SDKSystemMessageSchema,
  SDKStatusMessageSchema,
  SDKCompactBoundaryMessageSchema,
  SDKPermissionDeniedMessageSchema,
  SDKSessionStateChangedMessageSchema,
  SDKPlanModeSnapshotSchema,
  SDKPlanModeChangedMessageSchema,
  SDKSessionTitleChangedMessageSchema,
  SDKArtifactUpdateMessageSchema,
  SDKAvailableModelsUpdateMessageSchema,
  SDKCommandsChangedMessageSchema,
  SDKTaskUpdatedMessageSchema,
  SDKControlRequestProgressMessageSchema,
  SDKSkillEvolutionMessageSchema,
  SDKMessageSchema,
} from '../sdk-message.js';
import { ModelUsageSchema, SDKPermissionDenialSchema } from '../common.js';

// 【補足】このファイルの役割: ../sdk-message.ts（と ../common.ts）にある「SDK メッセージ」の zod スキーマの
// テスト。SDK メッセージとは、CLI がヘッドレス/SDK モードで標準出力に NDJSON（1 行 1 JSON）として
// 書き出す出力メッセージ（user / assistant / stream_event / result / system など）のこと。
// IDE 拡張や SDK 利用側はこれらのスキーマで受信データを検証するため、ここで「通信上の形（wire format）」
// を固定し、フィールドの追加・削除・型変更による互換性破壊を検出する。
// テストの典型パターン:
//   - 個別スキーマ（例: SDKUserMessageSchema）で parse して主要フィールドが残るか確認
//   - 最上位の共用体 SDKMessageSchema でも同じ値で parse できるか確認（共用体への登録漏れ検出）
//   - 必須フィールド欠落・不正値を toThrow / safeParse().success === false で拒否確認
// 各スキーマは lazySchema() で包まれた「スキーマを返す関数」なので、Schema() と呼んでから parse する。
// `as const` はリテラル型（'user' など）として推論させる TS の構文で、スキーマの z.literal と型を合わせるため。

// ---------------------------------------------------------------------------
// Helpers
// （ヘルパー）
// ---------------------------------------------------------------------------
// 【補足】毎回新しい UUID を生成する関数と、共通で使うセッション ID。
const uuid = () => randomUUID();
const sessionId = 'test-session-001';

// 【補足】describe 名の中国語「CodeMode 宿主消息协议」は「CodeMode のホストメッセージプロトコル」の意。
// CodeMode では、モデルが書いたコードの中から（ホスト側で）ツールが呼ばれる。その子ツール呼び出しと結果は
// system/host_tool_use・system/host_tool_result として出力され、どの CodeMode 実行に属するかを
// code_mode_tool_use_id で関連付ける。
describe('CodeMode 宿主消息协议', () => {
  const envelope = () => ({ code_mode_tool_use_id: 'exec', parent_tool_use_id: null, uuid: uuid(), session_id: sessionId });
  // 【補足】テスト名の訳:「ホスト由来であること・関連付け ID・元の結果をそのまま保持し、モデル側の属性を
  // でっち上げない」。host_tool_use / host_tool_result が共用体で値そのまま通ること、そして
  // 通常の user / assistant メッセージのスキーマでは通らない（モデルの発言と混同されない）ことを確認する。
  it('保留宿主来源、关联 ID 和原生结果，不补造模型属性', () => {
    const use = { ...envelope(), type: 'system', subtype: 'host_tool_use', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'child', name: 'Read', input: { file_path: '/tmp/a' } }] } };
    const result = { ...envelope(), type: 'system', subtype: 'host_tool_result', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }] }, tool_use_result: { value: 1 } };
    expect(SDKMessageSchema().parse(use)).toEqual(use);
    expect(SDKMessageSchema().parse(result)).toEqual(result);
    expect(SDKUserMessageSchema().safeParse(result).success).toBe(false);
    expect(SDKAssistantMessageSchema().safeParse(use).success).toBe(false);
  });
  // 【補足】テスト名の訳:「CodeMode との関連付けが欠けたホストメッセージは、モデルメッセージに格下げして
  // 受け入れてはならない」。code_mode_tool_use_id が無い host_tool_result は共用体全体で拒否される。
  it('缺失 CodeMode 关联的宿主消息不能降级成模型消息', () => {
    const invalid = { ...envelope(), code_mode_tool_use_id: undefined, type: 'system', subtype: 'host_tool_result', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child', content: 'done' }] } };
    expect(SDKMessageSchema().safeParse(invalid).success).toBe(false);
  });
});

// 【補足】モデル 1 つ分の使用量サンプル。result メッセージの modelUsage（モデル名 → 使用量）でも再利用する。
const sampleModelUsage = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadInputTokens: 10,
  cacheCreationInputTokens: 5,
  webSearchRequests: 0,
  costUSD: 0.001,
  contextWindow: 200000,
  maxOutputTokens: 8192,
};

// ---------------------------------------------------------------------------
// ModelUsageSchema
// （ModelUsageSchema（モデルごとのトークン使用量・コスト））
// ---------------------------------------------------------------------------
describe('ModelUsageSchema', () => {
  it('parses a valid model usage object', () => {
    const result = ModelUsageSchema().parse(sampleModelUsage);
    expect(result.inputTokens).toBe(100);
    expect(result.costUSD).toBe(0.001);
  });

  it('rejects missing fields', () => {
    expect(() => ModelUsageSchema().parse({ inputTokens: 100 })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// SDKUserMessageSchema
// （SDKUserMessageSchema（ユーザーメッセージ））
// ---------------------------------------------------------------------------
describe('SDKUserMessageSchema', () => {
  it('parses a valid user message', () => {
    const msg = {
      type: 'user' as const,
      message: { role: 'user', content: 'Hello world' },
      parent_tool_use_id: null,
    };
    const result = SDKUserMessageSchema().parse(msg);
    expect(result.type).toBe('user');
    expect(result.parent_tool_use_id).toBeNull();
  });

  it('parses with optional uuid and session_id', () => {
    const msg = {
      type: 'user' as const,
      message: { role: 'user', content: 'Hi' },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
      timestamp: new Date().toISOString(),
    };
    const result = SDKUserMessageSchema().parse(msg);
    expect(result.uuid).toBeDefined();
    expect(result.session_id).toBe(sessionId);
  });

  // 【補足】priority（'now' | 'next' | 'later'：割り込み度合い）と shouldQuery（モデルへ問い合わせるか）は
  // SDK からの入力で任意指定できるフィールド。
  it('parses with optional priority and shouldQuery', () => {
    const msg = {
      type: 'user' as const,
      message: { role: 'user', content: 'Urgent' },
      parent_tool_use_id: null,
      priority: 'now' as const,
      shouldQuery: false,
    };
    const result = SDKUserMessageSchema().parse(msg);
    expect(result.priority).toBe('now');
    expect(result.shouldQuery).toBe(false);
  });

  // 【補足】tool_result_meta は、CLI がツール結果に付ける補助情報（例: ユーザーが実行を拒否した
  // 'user-rejected' とその理由）。tool_use_id と同じ id で tool_result に対応付けられる。
  // これが parse 後も欠けずに残ることを確認する（SDK 側が「拒否されたのか失敗したのか」を区別できるように）。
  it('parses CLI-stamped tool result metadata', () => {
    const msg = {
      type: 'user' as const,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: 'User rejected',
            is_error: true,
          },
        ],
      },
      parent_tool_use_id: null,
      tool_result_meta: [
        {
          id: 'tool-1',
          non_execution_kind: 'user-rejected' as const,
          user_feedback: 'Use a different approach',
        },
      ],
    };

    expect(SDKUserMessageSchema().parse(msg).tool_result_meta).toEqual(
      msg.tool_result_meta,
    );
  });

  it('rejects invalid type', () => {
    const msg = {
      type: 'assistant',
      message: { role: 'user', content: 'Hello' },
      parent_tool_use_id: null,
    };
    expect(() => SDKUserMessageSchema().parse(msg)).toThrow();
  });
});

// 【補足】スキルの改善提案（skill evolution）結果を通知する system メッセージ。
// 使用量 usage の中に credits があり、result 直下には credits を持たないこと（置き場所の固定）を確認する。
describe('SDKSkillEvolutionMessageSchema', () => {
  it('parses a host-reviewable suggestion result', () => {
    const result = SDKSkillEvolutionMessageSchema().parse({
      type: 'system',
      subtype: 'skill_evolution',
      result: {
        status: 'suggested',
        attemptId: 'attempt-1',
        origin: 'turn_complete',
        suggestions: [{ skillName: 'review', action: 'update', summary: 'keep checks', confidence: 0.9 }],
        durationMs: 10,
        usage: {
          input_tokens: 12,
          output_tokens: 4,
          credits: 0.25,
        },
      },
      uuid: uuid(),
      session_id: sessionId,
    });
    expect(result.result.suggestions).toHaveLength(1);
    expect(result.result.usage).toMatchObject({ credits: 0.25 });
    expect(result.result).not.toHaveProperty('credits');
  });
});

// 【補足】利用可能なスラッシュコマンド一覧が変わったときの通知。部分更新ではなく「全量のスナップショット」
// （authoritative snapshot）なので commands 配列は必須。
describe('SDKCommandsChangedMessageSchema', () => {
  it('parses an authoritative command snapshot', () => {
    const message = {
      type: 'system' as const,
      subtype: 'commands_changed' as const,
      commands: [
        {
          name: 'review',
          description: 'Review code',
          argumentHint: '[path]',
        },
      ],
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKCommandsChangedMessageSchema().parse(message)).toEqual(message);
    expect(SDKMessageSchema().parse(message)).toEqual(message);
  });

  it('rejects a snapshot without commands', () => {
    expect(() =>
      SDKCommandsChangedMessageSchema().parse({
        type: 'system',
        subtype: 'commands_changed',
        uuid: uuid(),
        session_id: sessionId,
      }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// SDKUserMessageReplaySchema
// （SDKUserMessageReplaySchema（再生されたユーザーメッセージ））
// ---------------------------------------------------------------------------
describe('SDKUserMessageReplaySchema', () => {
  it('parses a valid replay message', () => {
    const msg = {
      type: 'user' as const,
      message: { role: 'user', content: 'Replayed' },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
      isReplay: true as const,
    };
    const result = SDKUserMessageReplaySchema().parse(msg);
    expect(result.isReplay).toBe(true);
  });

  // 【補足】再生（replay）されるメッセージが、人間ではなく CLI が合成したもの（isSynthetic）で、
  // バックグラウンドタスクの通知由来（origin.kind: 'task-notification'）であるという「出所情報」を
  // 失わないことの確認。SDK 側の表示で人間の入力と区別するのに使われる【推測】。
  it('preserves synthetic task-notification provenance on a replay', () => {
    const msg = {
      type: 'user' as const,
      message: { role: 'user', content: 'Monitor event' },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
      isReplay: true as const,
      isSynthetic: true,
      origin: { kind: 'task-notification' as const },
    };

    expect(SDKUserMessageReplaySchema().parse(msg)).toMatchObject({
      isReplay: true,
      isSynthetic: true,
      origin: { kind: 'task-notification' },
    });
  });

  // 【補足】isReplay は z.literal(true)。false を許すと通常メッセージと区別できなくなるので拒否する。
  it('rejects non-true isReplay', () => {
    const msg = {
      type: 'user' as const,
      message: { role: 'user', content: 'Replayed' },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
      isReplay: false,
    };
    expect(() => SDKUserMessageReplaySchema().parse(msg)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// SDKAssistantMessageSchema
// （SDKAssistantMessageSchema（アシスタント＝モデルの応答メッセージ））
// ---------------------------------------------------------------------------
describe('SDKAssistantMessageSchema', () => {
  // 【補足】isVisibleInTranscriptOnly は「会話圧縮（compaction）後に表示用として再送したが、モデルの
  // 文脈には含めない」ことを示す目印。付いていても無くても共用体で値そのまま通り、値は true のみ許可
  // （false は意味が曖昧になるので拒否）であることを確認する。
  it('preserves the optional compaction replay marker through the message union', () => {
    const message = {
      type: 'assistant' as const,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Kept' }] },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(SDKMessageSchema().parse(message)).toEqual(message);
    const replay = { ...message, isVisibleInTranscriptOnly: true };
    expect(SDKMessageSchema().parse(replay)).toEqual(replay);
    expect(
      SDKAssistantMessageSchema().safeParse({
        ...message,
        isVisibleInTranscriptOnly: false,
      }).success,
    ).toBe(false);
  });

  it('parses a valid assistant message', () => {
    const msg = {
      type: 'assistant' as const,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKAssistantMessageSchema().parse(msg);
    expect(result.type).toBe('assistant');
  });

  it('parses with optional error', () => {
    const msg = {
      type: 'assistant' as const,
      message: {},
      parent_tool_use_id: null,
      error: 'rate_limit' as const,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKAssistantMessageSchema().parse(msg);
    expect(result.error).toBe('rate_limit');
  });

  // 【補足】parent_tool_use_id はサブエージェントの発言を、それを起動した親のツール呼び出しに紐付ける ID。
  // メインエージェントでは null。
  it('parses with tool_use parent', () => {
    const toolUseId = 'toolu_abc123';
    const msg = {
      type: 'assistant' as const,
      message: {},
      parent_tool_use_id: toolUseId,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKAssistantMessageSchema().parse(msg);
    expect(result.parent_tool_use_id).toBe(toolUseId);
  });

  // 【補足】request_id はモデル API リクエストの識別子（障害調査で API 側のログと突き合わせる用途）。
  it('parses an optional assistant request id', () => {
    const msg = {
      type: 'assistant' as const,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
      parent_tool_use_id: null,
      request_id: 'model-request-123',
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKAssistantMessageSchema().parse(msg).request_id).toBe(
      'model-request-123',
    );
  });
});

// ---------------------------------------------------------------------------
// SDKPartialAssistantMessageSchema (stream_event)
// （SDKPartialAssistantMessageSchema（ストリーミング途中のイベント stream_event））
// ---------------------------------------------------------------------------
describe('SDKPartialAssistantMessageSchema', () => {
  it('parses a valid stream_event', () => {
    const msg = {
      type: 'stream_event' as const,
      event: { type: 'message_start', message: {} },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKPartialAssistantMessageSchema().parse(msg);
    expect(result.type).toBe('stream_event');
  });

  // 【補足】P0（初期段階）では stream_event の event 部分はプレースホルダーで、どんな形でも通す。
  // プロバイダー由来の生の SSE イベントをそのまま中継するため、細かく検証していない。
  it('accepts any event shape at P0 (placeholder)', () => {
    const msg = {
      type: 'stream_event' as const,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'chunk' },
      },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKPartialAssistantMessageSchema().parse(msg);
    expect(result.event).toBeDefined();
  });

  // 【補足】abandoned_blocks は「このメッセージの from_block_index 番目以降のブロックは破棄された」
  // （例: 再試行でストリームをやり直した）ことを SDK に伝える情報。parse 後も保持されることを確認する。
  it('preserves optional abandoned_blocks on stream_event wrapper', () => {
    const msg = {
      type: 'stream_event' as const,
      event: { type: 'message_stop' },
      parent_tool_use_id: null,
      abandoned_blocks: {
        api_message_id: 'msg_123',
        from_block_index: 2,
      },
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKPartialAssistantMessageSchema().parse(msg);
    expect(result.abandoned_blocks).toEqual({
      api_message_id: 'msg_123',
      from_block_index: 2,
    });
  });
});

// ---------------------------------------------------------------------------
// SDKResultSuccessSchema / SDKResultErrorSchema
// （SDKResultSuccessSchema / SDKResultErrorSchema（1 回の問い合わせの最終結果：成功 / エラー））
// ---------------------------------------------------------------------------
describe('SDKResultSuccessSchema', () => {
  // 【補足】result は 1 回の問い合わせ（複数ターンのエージェントループ）が終わったときに 1 回だけ出る
  // 最終メッセージ。所要時間・ターン数・コスト・クレジット・トークン使用量などを含む。
  it('parses a valid success result', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'success' as const,
      duration_ms: 5000,
      duration_api_ms: 4500,
      is_error: false,
      num_turns: 3,
      result: 'Task completed successfully.',
      stop_reason: 'end_turn',
      total_cost_usd: 0.05,
      total_credits: 1.25,
      usage: { input_tokens: 1000, output_tokens: 500 },
      modelUsage: { 'claude-sonnet-4-20250514': sampleModelUsage },
      permission_denials: [],
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKResultSuccessSchema().parse(msg);
    expect(result.subtype).toBe('success');
    expect(result.is_error).toBe(false);
    expect(result.num_turns).toBe(3);
    expect(result.total_credits).toBe(1.25);
  });

  it('parses with structured_output and fast_mode_state', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'success' as const,
      duration_ms: 1000,
      duration_api_ms: 800,
      is_error: false,
      num_turns: 1,
      result: 'Done',
      stop_reason: null,
      total_cost_usd: 0.01,
      total_credits: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      structured_output: { answer: 42 },
      fast_mode_state: 'on' as const,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKResultSuccessSchema().parse(msg);
    expect(result.structured_output).toEqual({ answer: 42 });
    expect(result.fast_mode_state).toBe('on');
  });

  // 【補足】subtype は 'success' だが is_error: true で error_code（業務上のエラーコード名）を持つケース。
  // 例: 外部トークンのレート制限。形式上は成功結果でも、エラーコードを SDK に伝えられることの確認。
  it('accepts a named business error code on a success-shaped result', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'success' as const,
      duration_ms: 1000,
      duration_api_ms: 800,
      is_error: true,
      num_turns: 1,
      result: '',
      stop_reason: null,
      total_cost_usd: 0,
      total_credits: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      error_code: 'EXTERNAL_TOKEN_RATE_LIMITED',
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKResultSuccessSchema().parse(msg).error_code).toBe(
      'EXTERNAL_TOKEN_RATE_LIMITED',
    );
  });

  // 【補足】origin は「この結果が何をきっかけに生まれたか」。ここではバックグラウンドタスクの通知が
  // きっかけのケース。次のテストは別エージェント（peer）からのメッセージがきっかけのケース。
  it('parses the task-notification origin', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'success' as const,
      duration_ms: 1000,
      duration_api_ms: 800,
      is_error: false,
      num_turns: 1,
      result: 'Done',
      stop_reason: null,
      total_cost_usd: 0,
      total_credits: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      origin: { kind: 'task-notification' as const },
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKResultSuccessSchema().parse(msg).origin).toEqual({
      kind: 'task-notification',
    });
  });

  it('parses the peer origin', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'success' as const,
      duration_ms: 1000,
      duration_api_ms: 800,
      is_error: false,
      num_turns: 1,
      result: 'Done',
      stop_reason: null,
      total_cost_usd: 0,
      total_credits: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      origin: {
        kind: 'peer' as const,
        from: 'architect',
        senderTaskId: 'agent-1',
        name: 'architect',
        body: 'Review complete.',
      },
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKResultSuccessSchema().parse(msg).origin).toEqual({
      kind: 'peer',
      from: 'architect',
      senderTaskId: 'agent-1',
      name: 'architect',
      body: 'Review complete.',
    });
  });
});

describe('SDKResultErrorSchema', () => {
  it('parses a valid error result', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'error_during_execution' as const,
      duration_ms: 2000,
      duration_api_ms: 1500,
      is_error: true,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0.02,
      total_credits: 0.5,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      error_message: 'Service business rejection',
      errors: ['Something went wrong'],
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKResultErrorSchema().parse(msg);
    expect(result.subtype).toBe('error_during_execution');
    expect(result.error_message).toBe('Service business rejection');
    expect(result.errors).toHaveLength(1);
  });

  // 【補足】エラー結果の種類: 実行中のエラー / 最大ターン数超過 / 予算（USD）超過 /
  // 構造化出力の再試行回数超過。すべて受け入れられることを確認する。
  it('accepts all error subtypes', () => {
    const subtypes = [
      'error_during_execution',
      'error_max_turns',
      'error_max_budget_usd',
      'error_max_structured_output_retries',
    ] as const;

    for (const subtype of subtypes) {
      const msg = {
        type: 'result' as const,
        subtype,
        duration_ms: 0,
        duration_api_ms: 0,
        is_error: true,
        num_turns: 0,
        stop_reason: null,
        total_cost_usd: 0,
        total_credits: 0,
        usage: {},
        modelUsage: {},
        permission_denials: [],
        errors: [],
        uuid: uuid(),
        session_id: sessionId,
      };
      expect(() => SDKResultErrorSchema().parse(msg)).not.toThrow();
    }
  });

  it('accepts a named business error code on an error result', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'error_during_execution' as const,
      duration_ms: 0,
      duration_api_ms: 0,
      is_error: true,
      num_turns: 0,
      stop_reason: null,
      total_cost_usd: 0,
      total_credits: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      errors: ['External model request failed'],
      error_code: 'EXTERNAL_MODEL_USER_NOT_AVAILABLE',
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKResultErrorSchema().parse(msg).error_code).toBe(
      'EXTERNAL_MODEL_USER_NOT_AVAILABLE',
    );
  });
});

// 【補足】成功・エラーを合わせた result 共用体で、どちらの形でも parse できることの確認。
describe('SDKResultMessageSchema (union)', () => {
  it('parses success through the union', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'success' as const,
      duration_ms: 100,
      duration_api_ms: 80,
      is_error: false,
      num_turns: 1,
      result: 'OK',
      stop_reason: 'end_turn',
      total_cost_usd: 0.001,
      total_credits: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(() => SDKResultMessageSchema().parse(msg)).not.toThrow();
  });

  it('parses error through the union', () => {
    const msg = {
      type: 'result' as const,
      subtype: 'error_max_turns' as const,
      duration_ms: 100,
      duration_api_ms: 80,
      is_error: true,
      num_turns: 10,
      stop_reason: null,
      total_cost_usd: 1.0,
      total_credits: 2,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      errors: ['Max turns exceeded'],
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(() => SDKResultMessageSchema().parse(msg)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// SDKSystemMessageSchema
// （SDKSystemMessageSchema（セッション開始時の init システムメッセージ））
// ---------------------------------------------------------------------------
describe('SDKSystemMessageSchema', () => {
  // 【補足】init はセッション開始時に 1 回出るメッセージで、作業ディレクトリ・使えるツール・MCP サーバー・
  // モデル・権限モード・スラッシュコマンド・スキル・プラグインなど実行環境の情報を SDK に伝える。
  it('parses a valid init system message', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'init' as const,
      apiKeySource: 'user' as const,
      cwd: '/home/user/project',
      tools: ['Read', 'Write', 'Bash'],
      mcp_servers: [{ name: 'browser', status: 'connected' }],
      model: 'claude-sonnet-4-20250514',
      permissionMode: 'default' as const,
      slash_commands: ['/help', '/clear'],
      output_style: 'stream',
      skills: ['pdf', 'pptx'],
      plugins: [{ name: 'my-plugin', path: '/path/to/plugin' }],
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKSystemMessageSchema().parse(msg);
    expect(result.subtype).toBe('init');
    expect(result.tools).toContain('Read');
    expect(result.mcp_servers).toHaveLength(1);
  });

  // skip: 现存失败
  // （スキップ：既存の失敗。現状このテストは失敗するため it.skip で無効化している）
  // 【補足】【推測】permissionMode 'yolo' や fast_mode_state などが現行スキーマと合わないため失敗すると思われる。
  it.skip('parses with optional fields', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'init' as const,
      agents: ['agent-1', 'agent-2'],
      apiKeySource: 'project' as const,
      betas: ['context-1m-2025-08-07'],
      cwd: '/workspace',
      tools: [],
      mcp_servers: [],
      model: 'claude-opus-4-20250514',
      permissionMode: 'yolo' as const,
      slash_commands: [],
      output_style: 'json',
      skills: [],
      plugins: [],
      fast_mode_state: 'cooldown' as const,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKSystemMessageSchema().parse(msg);
    expect(result.agents).toHaveLength(2);
    expect(result.betas).toHaveLength(1);
    expect(result.fast_mode_state).toBe('cooldown');
  });
});

// ---------------------------------------------------------------------------
// SDKStatusMessageSchema
// （SDKStatusMessageSchema（状態通知：圧縮中など））
// ---------------------------------------------------------------------------
describe('SDKStatusMessageSchema', () => {
  it('parses a compacting status', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'status' as const,
      status: 'compacting' as const,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKStatusMessageSchema().parse(msg);
    expect(result.status).toBe('compacting');
  });

  // 【補足】status: null は「特別な処理中ではない（アイドル）」を表す。同時に現在の権限モードも通知できる。
  it('parses a null status (idle)', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'status' as const,
      status: null,
      permissionMode: 'acceptEdits' as const,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKStatusMessageSchema().parse(msg);
    expect(result.status).toBeNull();
    expect(result.permissionMode).toBe('acceptEdits');
  });
});

// 【補足】制御リクエスト（例: 本筋とは別の「サイド質問」）の処理途中経過の通知。ここでは API が 429
// （レート制限）を返して再試行待ちになっている状態（何回目か・最大回数・待ち時間）を表している。
describe('SDKControlRequestProgressMessageSchema', () => {
  it('parses side-question retry progress through the message union', () => {
    const message = {
      type: 'system' as const,
      subtype: 'control_request_progress' as const,
      request_id: 'side-question-request',
      status: 'api_retry' as const,
      attempt: 1,
      max_retries: 5,
      retry_delay_ms: 750,
      error_status: 429,
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKControlRequestProgressMessageSchema().parse(message)).toEqual(
      message,
    );
    expect(SDKMessageSchema().parse(message)).toEqual(message);
  });
});

// ---------------------------------------------------------------------------
// SDKCompactBoundaryMessageSchema
// （SDKCompactBoundaryMessageSchema（会話圧縮の境界メッセージ））
// ---------------------------------------------------------------------------
describe('SDKCompactBoundaryMessageSchema', () => {
  // 【補足】会話圧縮（compaction：古い会話を要約してコンテキストウィンドウを空ける処理）の後に出す
  // 境界メッセージ。手動/自動のきっかけ・圧縮前後のトークン数・要約したメッセージ数・所要時間、
  // 要約されずに残した区間（preserved_segment の先頭/基準/末尾 uuid）を持つ。
  it('parses compact metadata emitted after compaction', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'compact_boundary' as const,
      compact_metadata: {
        trigger: 'manual' as const,
        pre_tokens: 12345,
        post_tokens: 2000,
        messages_summarized: 18,
        duration_ms: 987,
        preserved_segment: {
          head_uuid: uuid(),
          anchor_uuid: uuid(),
          tail_uuid: uuid(),
        },
      },
      uuid: uuid(),
      session_id: sessionId,
    };

    const result = SDKCompactBoundaryMessageSchema().parse(msg);

    expect(result.compact_metadata).toMatchObject({
      trigger: 'manual',
      pre_tokens: 12345,
      post_tokens: 2000,
      messages_summarized: 18,
      duration_ms: 987,
    });
  });
});

// ---------------------------------------------------------------------------
// SDKPermissionDeniedMessageSchema
// （SDKPermissionDeniedMessageSchema（ツール実行の権限拒否通知））
// ---------------------------------------------------------------------------
describe('SDKPermissionDeniedMessageSchema', () => {
  // 【補足】ツール実行が権限で拒否されたときの通知。decision_reason_type は拒否理由の種類
  // （ここでは権限モード 'mode'）、tool_denial_kind は拒否の分類（権限ルールによる拒否）。
  it('parses a permission denied system message', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'permission_denied' as const,
      tool_name: 'mcp__perm_rules__rule_probe',
      tool_use_id: 'toolu-denied',
      message: 'Permission denied: dontAsk',
      uuid: uuid(),
      session_id: sessionId,
      decision_reason_type: 'mode' as const,
      decision_reason: 'Permission mode: dontAsk',
      tool_denial_kind: 'permission-rule' as const,
    };
    const result = SDKPermissionDeniedMessageSchema().parse(msg);
    expect(result.tool_name).toBe('mcp__perm_rules__rule_probe');
    expect(result.tool_use_id).toBe('toolu-denied');
    expect(result.tool_denial_kind).toBe('permission-rule');
  });

  // 【補足】同じツール呼び出しを繰り返した（ループの疑い）ことによる拒否も、構造化された理由
  // 'repeatedToolCall' として表現できることの確認。
  it('parses repeated tool call as a structured denial reason', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'permission_denied' as const,
      tool_name: 'Read',
      tool_use_id: 'toolu-repeated',
      message: 'Repeated tool call was denied',
      uuid: uuid(),
      session_id: sessionId,
      decision_reason_type: 'repeatedToolCall' as const,
      decision_reason: 'Read was requested repeatedly',
    };
    const result = SDKPermissionDeniedMessageSchema().parse(msg);
    expect(result.decision_reason_type).toBe('repeatedToolCall');
  });
});

// ---------------------------------------------------------------------------
// SDKSessionStateChangedMessageSchema
// （SDKSessionStateChangedMessageSchema（セッション状態の変化））
// ---------------------------------------------------------------------------
describe('SDKSessionStateChangedMessageSchema', () => {
  // 【補足】セッション状態は idle（待機）/ running（実行中）/ requires_action（ユーザー操作待ち、例: 権限確認）の 3 つ。
  it('parses all valid states', () => {
    const states = ['idle', 'running', 'requires_action'] as const;

    for (const state of states) {
      const msg = {
        type: 'system' as const,
        subtype: 'session_state_changed' as const,
        state,
        uuid: uuid(),
        session_id: sessionId,
      };
      const result = SDKSessionStateChangedMessageSchema().parse(msg);
      expect(result.state).toBe(state);
    }
  });

  it('rejects invalid state', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'session_state_changed' as const,
      state: 'paused',
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(() => SDKSessionStateChangedMessageSchema().parse(msg)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// SDKPlanModeChangedMessageSchema
// （SDKPlanModeChangedMessageSchema（Plan Mode の切り替え））
// ---------------------------------------------------------------------------
describe('SDKPlanModeChangedMessageSchema', () => {
  // 【補足】Plan Mode（変更を加えず計画だけ立てるモード）の状態は差分ではなく完全なスナップショット
  // { active } で送る。スナップショット単体・メッセージ・共用体の 3 段階で同じ値が通ることを確認する。
  it('parses a full Plan Mode snapshot through the message union', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'plan_mode_changed' as const,
      plan_mode: { active: true },
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKPlanModeSnapshotSchema().parse(msg.plan_mode)).toEqual({
      active: true,
    });
    expect(SDKPlanModeChangedMessageSchema().parse(msg)).toEqual(msg);
    expect(SDKMessageSchema().parse(msg)).toEqual(msg);
  });

  it('rejects a non-boolean Plan Mode state', () => {
    expect(() =>
      SDKPlanModeSnapshotSchema().parse({ active: 'true' }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// SDKSessionTitleChangedMessageSchema
// （SDKSessionTitleChangedMessageSchema（セッションタイトルの変更））
// ---------------------------------------------------------------------------
describe('SDKSessionTitleChangedMessageSchema', () => {
  // 【補足】source はタイトルを誰が付けたか（'ai' は自動生成）、revision は更新の版数（古い更新で上書き
  // しないための順序番号【推測】）。
  it('parses session title updates', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'session_title_changed' as const,
      title: 'Fix auth flow',
      source: 'ai' as const,
      revision: 2,
      uuid: uuid(),
      session_id: sessionId,
    };
    const result = SDKSessionTitleChangedMessageSchema().parse(msg);
    expect(result.title).toBe('Fix auth flow');
    expect(result.source).toBe('ai');
  });
});

// ---------------------------------------------------------------------------
// SDKMessageSchema (top-level union)
// （SDKMessageSchema（全メッセージ型をまとめた最上位の共用体））
// ---------------------------------------------------------------------------
describe('SDKMessageSchema (P0 union)', () => {
  // 【補足】artifacts_update は、エージェントが作成・変更したファイル（成果物＝artifact）の一覧通知。
  // kind: 'changed' は変更されたファイル（追加/削除行数と新規かどうかが必須）、
  // kind: 'presented' はユーザーに提示するだけのファイル（共通フィールドのみ）。
  const artifactUpdate = {
    type: 'system' as const,
    subtype: 'artifacts_update' as const,
    artifacts: [
      {
        path: '/workspace/report.md',
        display_path: 'report.md',
        name: 'report.md',
        group: { key: 'outputs', name: 'Outputs' },
        relative_path: 'report.md',
        size: 128,
        mime: 'text/markdown',
        mtime: 1_787_000_000_000,
        kind: 'changed' as const,
        additions: 8,
        deletions: 2,
        is_new: false,
      },
      {
        path: '/workspace/chart.png',
        display_path: 'chart.png',
        name: 'chart.png',
        kind: 'presented' as const,
      },
    ],
    uuid: uuid(),
    session_id: sessionId,
  };

  it('parses artifacts_update through its schema and the SDKMessage union', () => {
    expect(SDKArtifactUpdateMessageSchema().parse(artifactUpdate)).toEqual(
      artifactUpdate,
    );
    expect(SDKMessageSchema().parse(artifactUpdate)).toEqual(artifactUpdate);
  });

  // 【補足】it.each は配列の各要素でテストを繰り返す vitest の機能（%s に要素が入る）。
  // メッセージの必須フィールドを 1 つずつ削除し、個別スキーマと共用体の両方で拒否されることを確認する。
  // Partial<T> は T の全プロパティを省略可能にした型で、delete できるようにするために使っている。
  it.each(['type', 'subtype', 'artifacts', 'uuid', 'session_id'] as const)(
    'rejects artifacts_update missing message field %s',
    (field) => {
      const invalid: Partial<typeof artifactUpdate> = { ...artifactUpdate };
      delete invalid[field];

      expect(() => SDKArtifactUpdateMessageSchema().parse(invalid)).toThrow();
      expect(() => SDKMessageSchema().parse(invalid)).toThrow();
    },
  );

  // 【補足】各 artifact の共通必須フィールドを 1 つずつ欠落させて拒否を確認する。
  // const [artifact] = ... は配列の分割代入で、先頭要素（kind: 'changed' のもの）を取り出している。
  it.each(['path', 'display_path', 'name', 'kind'] as const)(
    'rejects an Artifact missing common field %s',
    (field) => {
      const [artifact] = artifactUpdate.artifacts;
      const invalidArtifact: Partial<typeof artifact> = { ...artifact };
      delete invalidArtifact[field];
      const invalid = { ...artifactUpdate, artifacts: [invalidArtifact] };

      expect(() => SDKArtifactUpdateMessageSchema().parse(invalid)).toThrow();
      expect(() => SDKMessageSchema().parse(invalid)).toThrow();
    },
  );

  // 【補足】kind: 'changed' の artifact に固有の必須フィールドを欠落させて拒否を確認する
  // （kind によって必須フィールドが変わる判別共用体であることの検証）。
  it.each(['additions', 'deletions', 'is_new'] as const)(
    'rejects a changed Artifact missing field %s',
    (field) => {
      const [artifact] = artifactUpdate.artifacts;
      const invalidArtifact: Partial<typeof artifact> = { ...artifact };
      delete invalidArtifact[field];
      const invalid = { ...artifactUpdate, artifacts: [invalidArtifact] };

      expect(() => SDKArtifactUpdateMessageSchema().parse(invalid)).toThrow();
      expect(() => SDKMessageSchema().parse(invalid)).toThrow();
    },
  );

  // 【補足】available_models_update は選択可能なモデル一覧と現在のモデルの通知。
  // source はモデルの由来（システム既定 / ユーザー / 組織 / カスタム）。
  const availableModelsUpdate = {
    type: 'system' as const,
    subtype: 'available_models_update' as const,
    models: [
      {
        value: 'qwen-model-a',
        modelId: 'qwen-model-a',
        displayName: 'Qwen Model A',
        description: 'Reasoning',
        source: 'organization' as const,
      },
    ],
    currentModel: 'qwen-model-a',
    uuid: uuid(),
    session_id: sessionId,
  };

  it.each(['system', 'user', 'organization', 'custom'] as const)(
    'parses available_models_update with source=%s through both schemas',
    (source) => {
      const update = {
        ...availableModelsUpdate,
        models: [{ ...availableModelsUpdate.models[0], source }],
      };
      expect(SDKAvailableModelsUpdateMessageSchema().parse(update)).toEqual(
        update,
      );
      expect(SDKMessageSchema().parse(update)).toEqual(update);
    },
  );

  // 【補足】source は列挙値なので、定義外の値（'unknown'）は個別スキーマ・共用体ともに拒否される。
  it('still rejects unknown model sources in available_models_update', () => {
    const update = {
      ...availableModelsUpdate,
      models: [{ ...availableModelsUpdate.models[0], source: 'unknown' }],
    };
    expect(() =>
      SDKAvailableModelsUpdateMessageSchema().parse(update),
    ).toThrow();
    expect(() => SDKMessageSchema().parse(update)).toThrow();
  });

  it.each(['subtype', 'models', 'currentModel', 'uuid', 'session_id'] as const)(
    'rejects available_models_update missing field %s',
    (field) => {
      const invalid: Partial<typeof availableModelsUpdate> = {
        ...availableModelsUpdate,
      };
      delete invalid[field];
      expect(() =>
        SDKAvailableModelsUpdateMessageSchema().parse(invalid),
      ).toThrow();
      expect(() => SDKMessageSchema().parse(invalid)).toThrow();
    },
  );

  // 【補足】task_updated はバックグラウンドタスクの状態を差分（patch）で通知する。
  it('parses task_updated patches through the union', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'task_updated' as const,
      task_id: 'b12345678',
      patch: {
        status: 'running' as const,
        description: 'watch build',
        is_backgrounded: true,
      },
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKTaskUpdatedMessageSchema().parse(msg)).toEqual(msg);
    expect(() => SDKMessageSchema().parse(msg)).not.toThrow();
  });

  // 【補足】background_tasks_changed はバックグラウンドタスクの一覧（roster）全体の変化通知。
  it('parses background task roster changes through the union', () => {
    const message = {
      type: 'system' as const,
      subtype: 'background_tasks_changed' as const,
      tasks: [
        {
          task_id: 'a1234567890abcdef',
          task_type: 'in_process_teammate',
          description: 'Review the implementation',
        },
      ],
      uuid: uuid(),
      session_id: sessionId,
    };

    expect(SDKMessageSchema().parse(message)).toEqual(message);
  });

  it('parses a user message through the union', () => {
    const msg = {
      type: 'user' as const,
      message: {},
      parent_tool_use_id: null,
    };
    expect(() => SDKMessageSchema().parse(msg)).not.toThrow();
  });

  it('parses an assistant message through the union', () => {
    const msg = {
      type: 'assistant' as const,
      message: {},
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(() => SDKMessageSchema().parse(msg)).not.toThrow();
  });

  it('parses a stream_event through the union', () => {
    const msg = {
      type: 'stream_event' as const,
      event: { type: 'message_start', message: {} },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(() => SDKMessageSchema().parse(msg)).not.toThrow();
  });

  it('parses a system init through the union', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'init' as const,
      apiKeySource: 'user' as const,
      cwd: '/',
      tools: [],
      mcp_servers: [],
      model: 'claude-sonnet-4-20250514',
      permissionMode: 'default' as const,
      slash_commands: [],
      output_style: 'stream',
      skills: [],
      plugins: [],
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(() => SDKMessageSchema().parse(msg)).not.toThrow();
  });

  it('parses a session title update through the union', () => {
    const msg = {
      type: 'system' as const,
      subtype: 'session_title_changed' as const,
      title: 'Fix auth flow',
      source: 'custom' as const,
      revision: 3,
      uuid: uuid(),
      session_id: sessionId,
    };
    expect(() => SDKMessageSchema().parse(msg)).not.toThrow();
  });

  it('rejects an unknown type', () => {
    const msg = {
      type: 'unknown_type',
      data: {},
    };
    expect(() => SDKMessageSchema().parse(msg)).toThrow();
  });

  // 【補足】共用体は候補を順に試すため、通常の user スキーマが先にマッチすると isReplay が
  // 定義外キーとして削られてしまう恐れがある。replay 用スキーマが優先され isReplay が残ること
  // （＝共用体内の並び順が正しいこと）を確認する。
  it('preserves isReplay on user replay messages (union ordering)', () => {
    const msg = {
      type: 'user' as const,
      message: { role: 'user', content: 'Replayed prompt' },
      parent_tool_use_id: null,
      uuid: uuid(),
      session_id: sessionId,
      isReplay: true as const,
    };
    const result = SDKMessageSchema().parse(msg) as { isReplay?: boolean };
    expect(result.isReplay).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// SDKPermissionDenialSchema
// （SDKPermissionDenialSchema（結果メッセージに含める権限拒否 1 件分））
// ---------------------------------------------------------------------------
describe('SDKPermissionDenialSchema', () => {
  // 【補足】result メッセージの permission_denials 配列に入る 1 件分。拒否されたツールの入力（tool_input）も含む。
  it('parses a valid permission denial', () => {
    const denial = {
      tool_name: 'Bash',
      tool_use_id: 'toolu_123',
      tool_input: { command: 'rm -rf /' },
      message: 'Permission denied: blocked by rule',
      decision_reason_type: 'rule' as const,
      decision_reason: 'deny rule from session: Bash(rm -rf /)',
      tool_denial_kind: 'permission-rule' as const,
    };
    const result = SDKPermissionDenialSchema().parse(denial);
    expect(result.tool_name).toBe('Bash');
    expect(result.decision_reason_type).toBe('rule');
    expect(result.tool_denial_kind).toBe('permission-rule');
  });

  it('parses a repeated tool call permission denial', () => {
    const denial = {
      tool_name: 'Read',
      tool_use_id: 'toolu_repeated',
      tool_input: { file_path: '/same.txt' },
      message: 'Repeated tool call was denied',
      decision_reason_type: 'repeatedToolCall' as const,
      decision_reason: 'Read was requested repeatedly',
    };
    const result = SDKPermissionDenialSchema().parse(denial);
    expect(result.decision_reason_type).toBe('repeatedToolCall');
  });
});

// 【補足】tool_progress は実行中ツールの経過通知（例: シェルコマンドの経過時間と出力プレビュー）。
// preview は出力プレビュー付きの完全な例。プレビューは差分ではなく「置き換え」で、毎回最新の内容全体を送る。
describe('tool_progress preview contract', () => {
  const preview = { type: 'tool_progress', parent_tool_use_id: null, elapsed_time_seconds: 2, uuid: 'p', session_id: 's', tool_use_id: 't', tool_name: 'Bash', execution_id: 'e', progress_sequence: 1, phase: 'running', started_at_ms: 10, elapsed_ms: 2000, output: '中' };
  // 【補足】経過時間だけのハートビート通知も有効で、parse 時に output などを勝手に補わない（値がそのまま）こと。
  it('accepts elapsed-only progress without inventing output', () => {
    const heartbeat = { type: 'tool_progress', uuid: 'h', session_id: 's', tool_use_id: 't', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 2 };
    expect(SDKMessageSchema().parse(heartbeat)).toEqual(heartbeat);
  });
  // 【補足】プレビュー付き通知で total_bytes 等が無くても、勝手に補完せずそのまま通ること。
  it('accepts replacement previews without inventing missing totals', () => {
    expect(SDKMessageSchema().parse(preview)).toEqual(preview);
  });
  // 【補足】不正値の拒否: 連番は 1 以上、経過ミリ秒は有限値、output は UTF-8 で 4096 バイト以下
  // （'中' は 3 バイトなので 2000 個 = 6000 バイトで超過）、tool_use_id は空文字不可、total_bytes は 0 以上。
  // %j はテスト名に値を JSON 形式で埋め込む指定。
  it.each([{ progress_sequence: 0 }, { elapsed_ms: Infinity }, { output: '中'.repeat(2000) }, { tool_use_id: '' }, { total_bytes: -1 }])('rejects malformed progress %j', invalid => {
    expect(SDKMessageSchema().safeParse({ ...preview, ...invalid }).success).toBe(false);
  });
});

// 【補足】フック（Hook）設定の静的診断結果（設定ファイルの読み込み失敗など）を SDK に伝える system メッセージ。
// read_status: 'partial' は一部の設定しか読めなかったことを表す。共用体で値そのまま通ることを確認する。
describe('Hook static diagnostics', () => {
  it('accepts a diagnostics snapshot as an SDK message', () => {
    const message = {
      type: 'system',
      subtype: 'hook_diagnostics',
      uuid: '00000000-0000-4000-8000-000000000001',
      session_id: 'session-a',
      checked_at: '2026-10-23T10:00:00.000Z',
      read_status: 'partial',
      diagnostics: [
        {
          code: 'settings_load_error',
          message: 'Could not read Hook settings.',
        },
      ],
    };
    expect(SDKMessageSchema().parse(message)).toEqual(message);
  });
});
