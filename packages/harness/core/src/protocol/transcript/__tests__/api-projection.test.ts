/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cloneUsage } from '../../provider/empty-usage.js';
import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { normalizeMessagesForAPI } from '../../provider/request-converter.js';
import type {
  ModelStreamToolResultContent,
  ModelStreamUserContent,
} from '../../../provider/modelStreamRequest.js';
import {
  createToolResultMessage,
  createUserMessage,
  modelInputToTranscriptBlock,
} from '../conversions.js';
import type {
  Message,
  UserMessage,
  AssistantMessage,
  SystemMessage,
  ProgressMessage,
  AttachmentMessage,
  ToolUseSummaryMessage,
  TombstoneMessage,
} from '../message.js';

// 【補足】このファイルの役割: ../../provider/request-converter.ts の normalizeMessagesForAPI() のテスト。
// この関数は、セッション内部で保持している会話履歴（トランスクリプトの Message[]。進捗・添付・システム通知
// など API に送らない種類も混在する）を、LLM API に送れる「標準メッセージ」（role: 'user' | 'assistant' | 'tool'）
// の配列へ射影（projection）する。本番では event-bus/llm/request-preparation-helpers.ts などが
// モデル呼び出しの直前に呼ぶ。ここが壊れるとモデルに不正な履歴が送られ、API エラーや文脈の欠落を招く。
// テストは関数内部の処理段階（Step 1〜5）ごとに describe を分けている:
//   Step 1: API に送らない種類の除外と、user/assistant の標準形への変換
//   Step 2: 連続する user メッセージの結合（tool 結果は user より前に並べる）
//   Step 3: thinking（モデルの思考過程）ブロックの整理
//   Step 4: 途中の assistant が空なら代替テキストを入れる
//   Step 5: エラーのツール結果から画像などテキスト以外を取り除く

// ---------------------------------------------------------------------------
// Helpers — construct Message objects for tests
// （ヘルパー：テスト用の Message オブジェクトを組み立てる）
// ---------------------------------------------------------------------------

// 【補足】以下の make* 関数は、各種類の Message を最小限のフィールドで作るテスト用ファクトリー。
// makeUser: 文字列ならそのまま、ブロック配列ならトランスクリプト用ブロックに変換して user メッセージを作る。
function makeUser(content: ModelStreamUserContent): UserMessage {
  return createUserMessage(
    typeof content === 'string'
      ? content
      : content.map(modelInputToTranscriptBlock),
  );
}

// 【補足】assistant メッセージを作る。overrides で message 内の任意フィールド（id, model, stop_reason 等）を上書きできる。
// AssistantMessage['message']['content'] は「型のプロパティの型」を取り出すインデックスアクセス型（TS 固有の構文）。
function makeAssistant(
  content: AssistantMessage['message']['content'],
  overrides?: Partial<AssistantMessage['message']>,
): AssistantMessage {
  return {
    type: 'assistant' as const,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      model: 'test-model',
      stop_reason: 'end_turn',

      usage: {
        ...cloneUsage(),
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      content,

      ...overrides,
    },
  };
}

function makeSystem(
  subtype: SystemMessage['subtype'],
  content = 'system content',
  level: SystemMessage['level'] = 'info',
): SystemMessage {
  return {
    type: 'system' as const,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    subtype,
    content,
    level,
  };
}

function makeProgress(): ProgressMessage {
  return {
    type: 'progress' as const,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    data: { percent: 50 },
  };
}

function makeAttachment(): AttachmentMessage {
  return {
    type: 'attachment' as const,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    attachment: { type: 'hook_success' as const },
  };
}

function makeToolUseSummary(): ToolUseSummaryMessage {
  return {
    type: 'tool_use_summary' as const,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    summary: { description: 'ran 3 tools' },
    precedingToolUseIds: ['tu_1', 'tu_2', 'tu_3'],
  };
}

function makeTombstone(): TombstoneMessage {
  return {
    type: 'tombstone' as const,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: { partial: true },
  };
}

// 【補足】ツール実行結果（tool_result）を 1 つ持つ user メッセージを作る。
// トランスクリプト上ではツール結果も user ロールのメッセージとして保存される（Anthropic 形式の慣習）が、
// normalizeMessagesForAPI() は role: 'tool' の標準メッセージに変換する。
function makeToolResultUser(
  toolUseId: string,
  content: ModelStreamToolResultContent,
  isError = false,
): UserMessage {
  return createToolResultMessage(
    [
      {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content,
        is_error: isError,
      },
    ],
    randomUUID(),
  );
}

// ---------------------------------------------------------------------------
// Tests
// （テスト本体）
// ---------------------------------------------------------------------------

describe('normalizeMessagesForAPI', () => {
  // =========================================================================
  // Step 1: Filter + Convert
  // （ステップ 1: 除外 + 変換）
  // =========================================================================
  describe('Step 1: filter + convert', () => {
    // 【補足】テスト名の訳:「ユーザーの文字列は標準のテキストブロックに変換される」。
    it('用户字符串转换为标准文本块', () => {
      const result = normalizeMessagesForAPI([makeUser('Hello')]);
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        role: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      });
    });

    // 【補足】テスト名の訳:「混在した履歴中のユーザーテキストとツール結果は、それぞれ別の標準メッセージになる」。
    // 1 つの user メッセージにテキストと tool_result が混在していても、tool メッセージと user メッセージに
    // 分割され、tool が先に並ぶ（API はツール呼び出しの直後にその結果を要求するため）。
    // throw の中国語は「ツール結果の factory は構造化された内容を返さなければならない」の意。
    it('混合历史中的用户文本和工具结果分别生成标准消息', () => {
      const message = makeToolResultUser('tu_1', 'result');
      if (typeof message.message.content === 'string') {
        throw new Error('工具结果 factory 必须返回结构化内容');
      }
      message.message.content = [
        { type: 'text', text: 'Hi' },
        ...message.message.content,
      ];
      expect(normalizeMessagesForAPI([message])).toEqual([
        {
          role: 'tool',
          toolCallId: 'tu_1',
          content: [{ type: 'text', text: 'result' }],
        },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      ]);
    });

    it('assistant messages pass through', () => {
      const result = normalizeMessagesForAPI([
        makeAssistant([{ type: 'text' as const, text: 'Reply' }]),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('assistant');
      expect(result[0].content).toEqual([{ type: 'text', text: 'Reply' }]);
    });

    // 【補足】API エラー時に CLI が表示用に合成した assistant メッセージ（model: '<synthetic>'、
    // コンテンツフィルター由来）は、モデル自身の発言ではないので API に送ってはならない。
    it('synthetic content-filter API errors never reach the model', () => {
      const syntheticError = makeAssistant(
        [{ type: 'text', text: 'Dynamic 406 message' }],
        {
          model: '<synthetic>',
          stop_reason: null,
        },
      );
      syntheticError.isApiErrorMessage = true;
      syntheticError.isContentFilteredMessage = true;

      expect(normalizeMessagesForAPI([syntheticError])).toEqual([]);
    });

    // 【補足】isVirtual のメッセージは画面表示用の仮想メッセージで、モデルには送らない。
    it('virtual user and assistant messages are filtered out', () => {
      const virtualUser = makeUser('hidden user');
      virtualUser.isVirtual = true;
      const virtualAssistant = makeAssistant([
        { type: 'text' as const, text: 'hidden assistant' },
      ]);
      virtualAssistant.isVirtual = true;

      const result = normalizeMessagesForAPI([virtualUser, virtualAssistant]);
      expect(result).toEqual([]);
    });

    it('system(local_command) no longer converted — now stored as user type', () => {
      // local_command messages are now created with type: "user" at the source
      // (via createUserMessage/createSyntheticUserCaveatMessage). Any remaining
      // system/local_command entries in old transcripts are simply dropped.
      //
      // 日本語
      // local_command（/vim などのローカルコマンド）のメッセージは、現在は生成元で type: "user" として作られる
      // （createUserMessage / createSyntheticUserCaveatMessage 経由）。古いトランスクリプトに残っている
      // system/local_command のエントリーは、単純に捨てられる。
      const result = normalizeMessagesForAPI([
        makeSystem('local_command', 'Command output here'),
      ]);
      expect(result).toHaveLength(0);
    });

    it('system(local_command_output) no longer converted — now stored as user type', () => {
      const result = normalizeMessagesForAPI([
        makeSystem('local_command_output', 'Entered Vim mode.'),
      ]);
      expect(result).toHaveLength(0);
    });

    it('local_command stored as user messages are passed through and merged', () => {
      const result = normalizeMessagesForAPI([
        makeUser('/vim'),
        makeUser('Entered Vim mode.'),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('user');
      const content = result[0].content;
      expect(content).toHaveLength(2);
      // NOTE: the merge pipeline appends \n to non-last text blocks — pre-existing behavior
      // 注意: 結合処理は最後以外のテキストブロック末尾に \n を付け足す（以前からの挙動）。
      expect(content[0]).toEqual({ type: 'text', text: '/vim\n' });
      expect(content[1]).toEqual({ type: 'text', text: 'Entered Vim mode.' });
    });

    it('system(informational) filtered out', () => {
      const result = normalizeMessagesForAPI([makeSystem('informational')]);
      expect(result).toHaveLength(0);
    });

    it('system(api_error) filtered out', () => {
      const result = normalizeMessagesForAPI([makeSystem('api_error')]);
      expect(result).toHaveLength(0);
    });

    it('progress messages filtered out', () => {
      const result = normalizeMessagesForAPI([makeProgress()]);
      expect(result).toHaveLength(0);
    });

    it('attachment messages filtered out', () => {
      const result = normalizeMessagesForAPI([makeAttachment()]);
      expect(result).toHaveLength(0);
    });

    // 【補足】ほとんどの添付（attachment）は API に送らないが、スキル一覧（skill_listing）のように
    // モデルに見せるべき添付はテキスト化され、ユーザーのプロンプトより前に置かれる。
    // ここでは履歴上は user の後ろにある添付が、結合後の user メッセージの先頭ブロックになることを確認する。
    it('moves provider-visible attachments before the current user prompt', () => {
      const attachment: AttachmentMessage = {
        type: 'attachment',
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        attachment: {
          type: 'skill_listing',
          content: '- inspect: Inspect a repository',
          names: ['inspect'],
          skillCount: 1,
          isInitial: true,
        },
      };

      const result = normalizeMessagesForAPI([
        makeUser('original request'),
        attachment,
        makeAssistant([{ type: 'text', text: 'done' }]),
      ]);

      expect(result[0]?.role).toBe('user');
      expect(result[0]?.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('inspect: Inspect a repository'),
      });
      expect(result[0]?.content[1]).toEqual({
        type: 'text',
        text: 'original request',
      });
    });

    it('tool_use_summary messages filtered out', () => {
      const result = normalizeMessagesForAPI([makeToolUseSummary()]);
      expect(result).toHaveLength(0);
    });

    it('tombstone messages filtered out', () => {
      const result = normalizeMessagesForAPI([makeTombstone()]);
      expect(result).toHaveLength(0);
    });
  });

  // =========================================================================
  // Step 2: Merge Adjacent Users
  // （ステップ 2: 隣接する user メッセージの結合）
  // =========================================================================
  describe('Step 2: merge adjacent users', () => {
    // 【補足】多くの LLM API は user / assistant が交互に並ぶことを要求するため、連続する user は 1 つにまとめる。
    it('consecutive user messages are merged', () => {
      const result = normalizeMessagesForAPI([
        makeUser('First'),
        makeUser('Second'),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('user');
      expect(result[0].content).toEqual([
        { type: 'text', text: 'First\n' },
        { type: 'text', text: 'Second' },
      ]);
    });

    // 【補足】テスト名の訳:「標準のツール結果は、結合後のユーザーメッセージより前に並べる」。
    // 履歴上はテキスト → ツール結果の順でも、出力は tool → user の順になる。
    it('标准工具结果排在合并后的用户消息之前', () => {
      const textUser = makeUser('Hello');
      const toolResultUser = makeToolResultUser('tu_123', 'result');
      expect(normalizeMessagesForAPI([textUser, toolResultUser])).toEqual([
        {
          role: 'tool',
          toolCallId: 'tu_123',
          content: [{ type: 'text', text: 'result' }],
        },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ]);
    });

    // 【補足】ストリーミング中に同じ API メッセージ（同じ id）が複数の断片として保存された場合、1 つの
    // assistant メッセージに結合する。
    it('adjacent assistant fragments are merged', () => {
      const sharedId = randomUUID();
      const first = makeAssistant([{ type: 'text' as const, text: 'Part 1' }], {
        id: sharedId,
      });
      const second = makeAssistant(
        [{ type: 'text' as const, text: 'Part 2' }],
        { id: sharedId },
      );

      const result = normalizeMessagesForAPI([first, second]);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        role: 'assistant',
        content: [
          { type: 'text', text: 'Part 1' },
          { type: 'text', text: 'Part 2' },
        ],
      });
    });

    it('non-consecutive users not merged', () => {
      const result = normalizeMessagesForAPI([
        makeUser('First'),
        makeAssistant([{ type: 'text' as const, text: 'Middle' }]),
        makeUser('Second'),
      ]);
      expect(result).toHaveLength(3);
      expect(result[0].role).toBe('user');
      expect(result[1].role).toBe('assistant');
      expect(result[2].role).toBe('user');
    });

    it('user + local_command user messages merged as adjacent users', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Before'),
        makeUser('ls output'),
      ]);
      expect(result).toHaveLength(1);
      // NOTE: the merge pipeline appends \n to non-last text blocks — pre-existing behavior
      // 注意: 結合処理は最後以外のテキストブロック末尾に \n を付け足す（以前からの挙動）。
      expect(result[0].content).toEqual([
        { type: 'text', text: 'Before\n' },
        { type: 'text', text: 'ls output' },
      ]);
    });
  });

  // =========================================================================
  // Step 3: Sanitize Thinking Blocks
  // （ステップ 3: thinking（思考）ブロックの健全化）
  // =========================================================================
  describe('Step 3: sanitize thinking blocks', () => {
    // 【補足】thinking / redacted_thinking（暗号化された思考）だけで本文が無い assistant は除去する。
    // 思考だけの応答を送ると API エラーの原因になるため【推測】。
    it('all-thinking assistant messages removed', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          {
            type: 'thinking' as const,
            thinking: 'some thought',
            signature: 'sig',
          },
          { type: 'redacted_thinking' as const, data: 'redacted' },
        ]),
        makeAssistant([{ type: 'text' as const, text: 'Visible' }]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[0].role).toBe('user');
      expect(result[1].role).toBe('assistant');
      expect(result[1].content).toEqual([{ type: 'text', text: 'Visible' }]);
    });

    it('mixed content assistants preserved', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          { type: 'thinking' as const, thinking: 'thought', signature: 'sig' },
          { type: 'text' as const, text: 'Answer' },
        ]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[1].content).toHaveLength(2);
      expect(result[1].content[0]).toMatchObject({ type: 'thinking' });
      expect(result[1].content[1]).toMatchObject({
        type: 'text',
        text: 'Answer',
      });
    });

    // 【補足】最後の assistant の末尾にある thinking は除去する（API は応答末尾が thinking で終わる履歴を嫌う【推測】）。
    // 途中の assistant の末尾 thinking は残す（後の 'non-last assistant ...' テストで確認）。
    it('trailing thinking stripped from last assistant', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          { type: 'text' as const, text: 'Answer' },
          {
            type: 'thinking' as const,
            thinking: 'trailing thought',
            signature: 'sig',
          },
        ]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[1].content).toEqual([{ type: 'text', text: 'Answer' }]);
    });

    it('trailing redacted_thinking stripped from last assistant', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          { type: 'text' as const, text: 'Answer' },
          { type: 'redacted_thinking' as const, data: 'redacted' },
        ]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[1].content).toEqual([{ type: 'text', text: 'Answer' }]);
    });

    it('all-thinking last assistant is removed', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          {
            type: 'thinking' as const,
            thinking: 'only thought',
            signature: 'sig',
          },
        ]),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('user');
    });

    it('multiple trailing thinking blocks stripped from last assistant', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          { type: 'text' as const, text: 'Answer' },
          {
            type: 'thinking' as const,
            thinking: 'thought 1',
            signature: 'sig1',
          },
          { type: 'redacted_thinking' as const, data: 'redacted' },
        ]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[1].content).toEqual([{ type: 'text', text: 'Answer' }]);
    });

    it('all-thinking assistant is removed before placeholder handling', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          { type: 'thinking' as const, thinking: 'thought', signature: 'sig' },
          { type: 'redacted_thinking' as const, data: 'redacted' },
        ]),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('user');
    });

    it('non-last assistant with trailing thinking is not stripped', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          { type: 'text' as const, text: 'First reply' },
          { type: 'thinking' as const, thinking: 'thought', signature: 'sig' },
        ]),
        makeUser('Follow up'),
        makeAssistant([{ type: 'text' as const, text: 'Second reply' }]),
      ]);
      expect(result).toHaveLength(4);
      expect(result[1].content).toHaveLength(2);
      expect(result[1].content[1]).toMatchObject({ type: 'thinking' });
    });

    // 【補足】最初から内容が空の assistant は「thinking だけ」ではないので除去されず残る（Step 4 で代替テキストが入る）。
    it('empty content assistant survives thinking sanitization', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([]),
        makeUser('Follow up'),
        makeAssistant([{ type: 'text' as const, text: 'Reply' }]),
      ]);
      expect(result).toHaveLength(4);
    });
  });

  // =========================================================================
  // Step 4: Ensure Non-Empty Assistant Content
  // （ステップ 4: assistant の内容が空にならないようにする）
  // =========================================================================
  describe('Step 4: ensure non-empty assistant content', () => {
    // 【補足】途中の空 assistant には '[No message content]' を入れる。空の content は API が拒否するため。
    it('empty assistant content gets placeholder', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([]),
        makeUser('Follow up'),
        makeAssistant([{ type: 'text' as const, text: 'Reply' }]),
      ]);
      expect(result).toHaveLength(4);
      expect(result[1].content).toEqual([
        { type: 'text', text: '[No message content]' },
      ]);
    });

    // 【補足】最後の assistant は「プレフィル（prefill：モデルの応答の書き出しを指定する用途）」の可能性が
    // あるため、空でもプレースホルダーを入れずにそのままにする。
    it('last assistant skipped (prefill)', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[1].content).toEqual([]);
    });

    it('non-empty assistant content unchanged', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([{ type: 'text' as const, text: 'Reply' }]),
        makeUser('Follow up'),
        makeAssistant([{ type: 'text' as const, text: 'Reply 2' }]),
      ]);
      expect(result[1].content).toEqual([{ type: 'text', text: 'Reply' }]);
    });
  });

  // =========================================================================
  // Step 5: Sanitize Error Tool Results
  // （ステップ 5: エラーになったツール結果の健全化）
  // =========================================================================
  describe('Step 5: sanitize error tool_results', () => {
    // 【補足】エラーのツール結果からは画像を取り除きテキストだけ残す（エラー時の画像は不要で、
    // 画像非対応モデルへの送信エラーも避けられる）。成功時の画像は次のテストのとおり残す。
    it('error tool_result with image content strips to text only', () => {
      const message = makeToolResultUser(
        'tu_err',
        [
          { type: 'text', text: 'Error occurred' },
          {
            type: 'image',
            source: { type: 'base64', mediaType: 'image/png', data: 'abc' },
          },
        ],
        true,
      );
      expect(normalizeMessagesForAPI([message])).toEqual([
        {
          role: 'tool',
          toolCallId: 'tu_err',
          isError: true,
          content: [{ type: 'text', text: 'Error occurred' }],
        },
      ]);
    });

    it('non-error tool_result with image content preserved', () => {
      const content: ModelStreamToolResultContent = [
        { type: 'text', text: 'Success' },
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'abc' },
        },
      ];
      expect(
        normalizeMessagesForAPI([makeToolResultUser('tu_ok', content)]),
      ).toEqual([{ role: 'tool', toolCallId: 'tu_ok', content }]);
    });

    it('error tool_result with text-only content preserved as-is', () => {
      const content: ModelStreamToolResultContent = [
        { type: 'text', text: 'Only text error' },
      ];
      expect(
        normalizeMessagesForAPI([makeToolResultUser('tu_err2', content, true)]),
      ).toEqual([
        { role: 'tool', toolCallId: 'tu_err2', isError: true, content },
      ]);
    });

    it('error tool_result with string content preserved as-is', () => {
      const result = normalizeMessagesForAPI([
        makeToolResultUser('tu_str', 'string error content', true),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        role: 'tool',
        toolCallId: 'tu_str',
        isError: true,
        content: [{ type: 'text', text: 'string error content' }],
      });
    });

    // 【補足】画像しか無いエラー結果は、除去の結果 content が空配列になる（代替テキストは入れない）。
    it('error tool_result with only image content results in empty text array', () => {
      const message = makeToolResultUser(
        'tu_img',
        [
          {
            type: 'image',
            source: { type: 'base64', mediaType: 'image/png', data: 'abc' },
          },
        ],
        true,
      );
      expect(normalizeMessagesForAPI([message])).toEqual([
        { role: 'tool', toolCallId: 'tu_img', isError: true, content: [] },
      ]);
    });

    it('non-tool_result user content blocks pass through unchanged', () => {
      const result = normalizeMessagesForAPI([makeUser('Plain text')]);
      expect(result).toHaveLength(1);
      expect(result[0].content).toEqual([{ type: 'text', text: 'Plain text' }]);
    });

    it('assistant messages skip error tool_result sanitization', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([
          {
            type: 'tool_use' as const,
            id: 'tu_123',
            name: 'bash',
            input: { command: 'ls' },
          },
        ]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[1].role).toBe('assistant');
    });
  });

  // =========================================================================
  // Edge Cases
  // （境界ケース）
  // =========================================================================
  describe('Edge cases', () => {
    it('empty array returns empty array', () => {
      const result = normalizeMessagesForAPI([]);
      expect(result).toEqual([]);
    });

    it('single user message', () => {
      const result = normalizeMessagesForAPI([makeUser('Solo')]);
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        role: 'user',
        content: [{ type: 'text', text: 'Solo' }],
      });
    });

    it('single assistant message', () => {
      const result = normalizeMessagesForAPI([
        makeAssistant([{ type: 'text' as const, text: 'Solo assistant' }]),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('assistant');
    });

    it('all messages filtered results in empty array', () => {
      const messages: Message[] = [
        makeProgress(),
        makeAttachment(),
        makeToolUseSummary(),
        makeTombstone(),
        makeSystem('informational'),
        makeSystem('api_error'),
      ];
      const result = normalizeMessagesForAPI(messages);
      expect(result).toEqual([]);
    });

    // 【補足】除外・結合・thinking 整理を一度に通す総合テスト。期待結果:
    //   1. Hello と ls output が結合された user
    //   2. thinking + Reply の assistant（最後ではないので thinking は残る）
    //   3. Follow up の user
    //   4. 末尾 thinking が除去された Final の assistant
    it('mixed message types with filtering, merging, and sanitization', () => {
      const messages: Message[] = [
        makeUser('Hello'),
        makeProgress(), // filtered （除外される）
        makeUser('ls output'), // local_command now stored as user type, merged with prev （local_command は現在 user 型で保存されるので、直前の user と結合される）
        makeAssistant([
          { type: 'thinking' as const, thinking: 'thought', signature: 'sig' },
          { type: 'text' as const, text: 'Reply' },
        ]),
        makeAttachment(), // filtered （除外される）
        makeUser('Follow up'),
        makeAssistant([
          { type: 'text' as const, text: 'Final' },
          {
            type: 'thinking' as const,
            thinking: 'trailing',
            signature: 'sig2',
          },
        ]),
      ];

      const result = normalizeMessagesForAPI(messages);

      expect(result).toHaveLength(4);
      expect(result[0].role).toBe('user');
      // NOTE: the merge pipeline appends \n to non-last text blocks — pre-existing behavior
      // 注意: 結合処理は最後以外のテキストブロック末尾に \n を付け足す（以前からの挙動）。
      expect(result[0].content).toEqual([
        { type: 'text', text: 'Hello\n' },
        { type: 'text', text: 'ls output' },
      ]);
      expect(result[1].role).toBe('assistant');
      expect(result[2].role).toBe('user');
      expect(result[3].role).toBe('assistant');
      expect(result[3].content).toEqual([{ type: 'text', text: 'Final' }]);
    });

    it('three consecutive user messages merged into one', () => {
      const result = normalizeMessagesForAPI([
        makeUser('One'),
        makeUser('Two'),
        makeUser('Three'),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0].content).toEqual([
        { type: 'text', text: 'One\n' },
        { type: 'text', text: 'Two\n' },
        { type: 'text', text: 'Three' },
      ]);
    });

    // 【補足】テキストとツール結果が交互に並ぶ連続 user でも、ツール結果はすべて前に「巻き上げ（hoist）」られ、
    // テキストは 1 つの user にまとめられる。
    it('tool_result hoisted in multi-user merge', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Text first'),
        makeToolResultUser('tu_1', 'result 1'),
        makeUser('Text second'),
        makeToolResultUser('tu_2', 'result 2'),
      ]);

      expect(result).toEqual([
        {
          role: 'tool',
          toolCallId: 'tu_1',
          content: [{ type: 'text', text: 'result 1' }],
        },
        {
          role: 'tool',
          toolCallId: 'tu_2',
          content: [{ type: 'text', text: 'result 2' }],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Text first\n' },
            { type: 'text', text: 'Text second' },
          ],
        },
      ]);
    });

    it('last user message does not trigger assistant sanitization', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Hello'),
        makeAssistant([{ type: 'text' as const, text: 'Reply' }]),
        makeUser('Last'),
      ]);
      expect(result).toHaveLength(3);
      expect(result[2].role).toBe('user');
    });

    // 【補足】assistant の tool_use ブロックは標準形の toolCalls に変換され、input は JSON 文字列の arguments になる
    // （OpenAI 互換 API の tool_calls 形式に近い形）。
    it('assistant with tool_use content passes through', () => {
      const result = normalizeMessagesForAPI([
        makeUser('Do something'),
        makeAssistant([
          {
            type: 'tool_use' as const,
            id: 'tu_123',
            name: 'bash',
            input: { command: 'ls' },
          },
        ]),
      ]);
      expect(result).toHaveLength(2);
      expect(result[1]).toEqual({
        role: 'assistant',
        content: [],
        toolCalls: [
          { id: 'tu_123', name: 'bash', arguments: '{"command":"ls"}' },
        ],
      });
    });

    // 【補足】system メッセージはどの subtype でも API には送らない（UI・ログ向けの情報のため）。
    it('all system message subtypes are filtered (local_command now stored as user type)', () => {
      const subtypes: Array<SystemMessage['subtype']> = [
        'api_error',
        'api_retry',
        'compact_boundary',
        'error',
        'error_during_execution',
        'error_max_turns',
        'hook_started',
        'hook_progress',
        'hook_response',
        'informational',
        'init',
        'interrupt',
        'local_command',
        'local_command_output',
        'memory_saved',
        'model_queue_status',
        'permission_denied',
        'permission_retry',
        'session_state_changed',
        'status',
        'success',
        'turn_duration',
      ];

      for (const subtype of subtypes) {
        const result = normalizeMessagesForAPI([makeSystem(subtype)]);
        expect(result).toHaveLength(0);
      }
    });
  });
});
