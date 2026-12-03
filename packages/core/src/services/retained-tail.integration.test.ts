/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { LlmChat } from '../core/llm-chat.js';
import { getStartupContextLength } from '../core/environmentContext.js';
import { buildApiHistoryFromConversation } from './session-api-history.js';
import {
  ChatRecordingService,
  type ChatCompressionRecordPayload,
  type ChatRecord,
} from './chatRecordingService.js';
import { deleteTranscriptMessageGroups } from '../utils/message-group-deletion.js';
import { CompressionStatus } from '../core/turn.js';
import { AuthType } from '../core/contentGenerator.js';
import { estimateContentTokens } from './tokenEstimation.js';
import { ChatCompressionService } from './chatCompressionService.js';
import type { CompressOptions } from './chatCompressionService.js';
import * as sideQuery from '../utils/sideQuery.js';
import * as attachments from './postCompactAttachments.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '../utils/api-history-metadata.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: 会話圧縮（compaction）で「最新の 1 操作（モデル応答 + そのツール結果）を
// 要約せず原文のまま末尾に残す」機能（retained tail）の結合テスト。
// ChatCompressionService.compress()（chatCompressionService.ts）を実際に動かし、要約を生成する
// サイドクエリ（sideQuery.runSideQuery）だけをモックして、次を検証する:
//   - 要約に渡すのは古い履歴だけで、残した末尾は要約に含めない（二重にならない）
//   - 圧縮チェックポイント（chat_compression レコード）を JSON で保存・復元しても末尾が保たれる
//     （buildApiHistoryFromConversation / session-api-history.ts）
//   - メッセージグループ削除（message-group-deletion.ts）で末尾の操作を消したときの整合性
//   - 所有者（プロンプト ID）が曖昧・末尾が大きすぎる・未完了などの場合は全体を要約する方式に戻る
//   - トークン数の計算（未計上の出力トークンの加算、膨張判定）が末尾を 1 回だけ数える
// テレメトリのロガーは vi.mock で自動モック化し、テスト中に外部送信しないようにしている。

vi.mock('../telemetry/loggers.js');

// 【補足】モックの要約モデルが返す要約テキスト。
const summary = '<state_snapshot>Earlier work is summarized.</state_snapshot>';
// 【補足】older(): 「要約されるべき古い履歴」を作る。プロンプト ID 付きの user 2 件と、
// トークン数を稼ぐための長い model 応答 1 件の計 3 エントリ。末尾（retained tail）はこの後ろ
// （インデックス 3 以降）に付けるので、成功時の summaryPrefixLength（要約部分の長さ）は 3 になる。
// 毎回新しいオブジェクトを返すのは、テスト間で履歴オブジェクトが共有・変更されないようにするため。
const older = () => {
  const first = userText('Inspect the project.');
  const latest = userText('Now fix the failing test.');
  markApiHistoryPrompt(first, 'first-prompt');
  markApiHistoryPrompt(latest, 'latest-prompt');
  return [
    first,
    modelText(
      'The project uses TypeScript. ' + 'Older task details. '.repeat(1000),
    ),
    latest,
  ];
};

// 【補足】setup(): 圧縮を実行するための最小限の偽環境を作る。
//   - summarize: runSideQuery（要約生成の LLM 呼び出し）のスパイ。要約テキストと使用トークン数を返す
//   - chat: 履歴を返すだけの偽 LlmChat
//   - config: 圧縮に必要な設定値だけを返す偽 Config（コンテキストウィンドウ 200k など）
//   - compress(): 強制圧縮（force: true）、元のトークン数 180k を既定値として compress() を呼ぶ関数
// planMode=true にするとプランモード扱いになる。
function setup(history: Content[], planMode = false) {
  const summarize = vi.spyOn(sideQuery, 'runSideQuery').mockResolvedValue({
    text: summary,
    usage: {
      promptTokenCount: 100_000,
      candidatesTokenCount: 100,
      totalTokenCount: 100_100,
    },
  });
  const chat = {
    getHistoryShallow: () => history,
  } as unknown as LlmChat;
  const config = {
    getChatCompression: () => undefined,
    getAutoCompactThreshold: () => undefined,
    getContentGeneratorConfig: () => ({ contextWindowSize: 200_000 }),
    getHookSystem: () => undefined,
    getBaseLlmClient: () => undefined,
    getModel: () => 'test-model',
    getAllConfiguredModels: () => [],
    getApprovalMode: () =>
      planMode ? ApprovalMode.PLAN : ApprovalMode.DEFAULT,
    getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
    getTargetDir: () => '/tmp/retained-tail-test-workspace',
    getProjectRoot: () => '/tmp/retained-tail-test-workspace',
    getClearContextOnIdle: () => ({ toolResultsNumToKeep: 1 }),
    getToolRegistry: () => undefined,
  } as unknown as Config;
  const compress = (options: Partial<CompressOptions> = {}) =>
    new ChatCompressionService().compress(chat, {
      promptId: 'retained-tail-test',
      force: true,
      config,
      consecutiveFailures: 0,
      originalTokenCount: 180_000,
      ...options,
    });
  return { summarize, compress, config, chat };
}

// 【補足】toolGroup(): 末尾に残す「1 操作」の典型例。モデルが 2 つのツールを並列に呼び、
// 次の user エントリに 2 つの結果が返っている形。resultText で結果の大きさを変えられる。
function toolGroup(resultText = 'Test fails at assertion 42.'): Content[] {
  return [
    content(
      'model',
      { text: 'I will inspect both failures.', thoughtSignature: 'signature' },
      fnCall('run_shell_command', { command: 'npm test' }, 'test-call'),
      fnCall('read_file', { path: 'src/test.ts' }, 'read-call'),
    ),
    content(
      'user',
      fnResponse('run_shell_command', { output: resultText }, 'test-call'),
      fnResponse(
        'read_file',
        { output: 'expect(result).toBe(42)' },
        'read-call',
      ),
    ),
  ];
}

describe('retained latest operation through compression', () => {
  afterEach(() => vi.restoreAllMocks());

  // 【補足】基本ケース: 要約に渡す内容には古い履歴だけが含まれツール呼び出しは含まれない。
  // 末尾の 2 エントリは同一オブジェクトのまま残り（toBe で参照の一致を確認）、元の履歴配列は変更されない。
  // 圧縮後のロールは user(要約) → model(了解) → user(添付) → model(末尾の呼び出し) → user(結果)。
  it('summarizes only older history and retains the complete multi-tool group verbatim', async () => {
    const prefix = older();
    const tail = toolGroup();
    const original = [...prefix, ...tail];
    const before = JSON.stringify(original);
    const { summarize, compress } = setup(original);

    const result = await compress();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory?.slice(-2)).toEqual(tail);
    expect(result.info.summaryPrefixLength).toBe(3);
    expect(result.newHistory?.at(-2)).toBe(tail[0]);
    expect(result.newHistory?.at(-1)).toBe(tail[1]);
    const input = summarize.mock.calls[0][1].contents;
    expect(JSON.stringify(input)).toContain('The project uses TypeScript.');
    expect(JSON.stringify(input)).not.toContain('test-call');
    expect(JSON.stringify(input)).not.toContain('Test fails at assertion 42.');
    expect(JSON.stringify(original)).toBe(before);
    expect(result.newHistory?.map((entry) => entry.role)).toEqual([
      'user',
      'model',
      'user',
      'model',
      'user',
    ]);
  });

  // 【補足】圧縮結果をチェックポイントとして JSON に直列化 → 復元しても、
  // 起動時コンテキスト（要約〜添付）の長さが 3 のままで、末尾の操作がそれに含まれないことを確認。
  // セッション再開（resume）時に履歴が同じ形で復元されることの保証。
  it('keeps the real operation outside startup context after a JSON checkpoint roundtrip', async () => {
    const tail = toolGroup();
    const { compress } = setup([...older(), ...tail]);
    const result = await compress();
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(
      getStartupContextLength(result.newHistory!, { includeCompressed: true }),
    ).toBe(3);
    const checkpoint: ChatRecord = {
      uuid: 'retained-tail-checkpoint',
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-11-13T00:00:00Z',
      cwd: '/tmp',
      version: 'test',
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        compressedHistory: result.newHistory!,
        contextPrefixLength: getStartupContextLength(result.newHistory!, {
          includeCompressed: true,
        }),
        summaryPrefixLength: result.info.summaryPrefixLength,
        promptIds: result.newHistory!.map(
          (entry) => getApiHistoryPromptId(entry) ?? null,
        ),
        info: result.info,
      },
    };
    const restored = buildApiHistoryFromConversation({
      messages: [JSON.parse(JSON.stringify(checkpoint))],
    });
    expect(getStartupContextLength(restored, { includeCompressed: true })).toBe(
      3,
    );
    expect(restored.slice(3)).toEqual(tail);
    expect(restored).toEqual(result.newHistory);
  });

  // 【補足】圧縮後に、残した末尾の操作（テキスト応答 / ツール操作）をユーザーが削除するケース。
  // fast=true では画像を含めて compressFast()（LLM を使わない高速圧縮、画像の除去など）も通す。
  // 各ケースで次の未送信プロンプトの有無（hasPendingPrompt）も切り替える。手順:
  //   1. 履歴を ChatRecord（トランスクリプトの 1 行）に変換し、圧縮してチェックポイントを記録
  //   2. 古い方のグループ（uuid '0'）を削除しても、チェックポイントの内容と復元結果が変わらないことを確認
  //   3. 末尾の操作のグループ（uuid '2' から始まる）を削除すると、チェックポイントからも末尾が消え、
  //      要約部分（先頭 3 件）+ 保留プロンプトだけが残ることを確認
  it.each([
    { operation: 'text', fast: false },
    { operation: 'tool', fast: false },
    { operation: 'text', fast: true },
    { operation: 'tool', fast: true },
  ])(
    'deletes the retained $operation operation from a checkpoint (fast=$fast)',
    async ({ operation, fast }) => {
      for (const hasPendingPrompt of [false, true]) {
        const tail =
          operation === 'tool' ? toolGroup() : [modelText('Raw latest reply.')];
        if (tail[1]) markApiHistoryPrompt(tail[1], 'latest-prompt');
        const history = [...older(), ...tail];
        if (fast) {
          history[0].parts!.push(
            ...['one', 'two', 'three'].map((data) => ({
              inlineData: { mimeType: 'image/png', data },
            })),
          );
        }
        const envelope = {
          sessionId: 'retained-tail-session',
          timestamp: '2026-11-13T00:00:00Z',
          cwd: '/tmp',
          version: 'test',
        };
        const records: ChatRecord[] = history.map((message, index) => ({
          ...envelope,
          uuid: String(index),
          parentUuid: index ? String(index - 1) : null,
          type:
            message.role === 'model'
              ? 'assistant'
              : message.parts?.some((part) => part.functionResponse)
                ? 'tool_result'
                : 'user',
          message,
          promptId: getApiHistoryPromptId(message),
        }));
        const pending = userText('Next task.');
        markApiHistoryPrompt(pending, 'next-prompt');
        const { compress, config } = setup(history);
        const result = await compress({
          pendingUserMessage: hasPendingPrompt ? pending : undefined,
        });
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
        expect(result.newHistory?.slice(3)).toEqual(tail);
        expect(getApiHistoryPromptId(result.newHistory![3])).toBe(
          'latest-prompt',
        );
        let compressedHistory = [
          ...result.newHistory!,
          ...(hasPendingPrompt ? [pending] : []),
        ];
        if (hasPendingPrompt) {
          records.push({
            ...envelope,
            uuid: 'next-user',
            parentUuid: records.at(-1)!.uuid,
            type: 'user',
            message: pending,
            promptId: 'next-prompt',
          });
        }
        const recorder = {
          activeBranchRecords: records,
          createBaseRecord: () => ({
            ...envelope,
            uuid: `compressed-${records.length}`,
            parentUuid: records.at(-1)!.uuid,
            type: 'system',
          }),
          appendRecord: (record: ChatRecord) =>
            records.push(JSON.parse(JSON.stringify(record)) as ChatRecord),
          recordChatCompression:
            ChatRecordingService.prototype.recordChatCompression,
        } as unknown as ChatRecordingService;
        ChatRecordingService.prototype.recordChatCompression.call(recorder, {
          info: result.info,
          compressedHistory,
          summaryPrefixLength: result.info.summaryPrefixLength,
        });
        if (fast) {
          const chat = new LlmChat(
            config,
            {},
            buildApiHistoryFromConversation({ messages: records }),
            recorder,
          );
          const fastResult = chat.compressFast();
          expect(fastResult.info.compressionStatus).toBe(
            CompressionStatus.COMPRESSED,
          );
          expect(fastResult.microcompactMeta?.mediaCleared).toBe(2);
          compressedHistory = chat.getHistoryShallow();
          const checkpoint = records.at(-1)!
            .systemPayload as ChatCompressionRecordPayload;
          expect(checkpoint.summaryPrefixLength).toBe(3);
          expect(checkpoint.promptIds?.[3]).toBe('latest-prompt');
        }
        const { records: earlierDeleted } = deleteTranscriptMessageGroups(
          records,
          ['0'],
          {
            ...envelope,
            uuid: 'deleted-earlier',
            parentUuid: null,
            type: 'system',
          },
        );
        const earlierPayload = earlierDeleted.findLast(
          (record) => record.subtype === 'chat_compression',
        )!.systemPayload as ChatCompressionRecordPayload;
        expect(earlierPayload.compressedHistory).toEqual(
          JSON.parse(JSON.stringify(compressedHistory)),
        );
        expect(earlierPayload.promptIds?.[3]).toBe('latest-prompt');
        expect(
          buildApiHistoryFromConversation({ messages: earlierDeleted }),
        ).toEqual(buildApiHistoryFromConversation({ messages: records }));
        const { records: kept } = deleteTranscriptMessageGroups(
          records,
          ['2'],
          { ...envelope, uuid: 'deleted', parentUuid: null, type: 'system' },
        );
        const payload = kept.findLast(
          (record) => record.subtype === 'chat_compression',
        )!.systemPayload as ChatCompressionRecordPayload;
        expect(payload.compressedHistory).toEqual(
          JSON.parse(
            JSON.stringify([
              ...compressedHistory.slice(0, 3),
              ...(hasPendingPrompt ? [pending] : []),
            ]),
          ),
        );
        const restored = buildApiHistoryFromConversation({ messages: kept });
        expect(JSON.stringify(restored)).toBe(
          JSON.stringify(payload.compressedHistory),
        );
        expect(
          getStartupContextLength(restored, { includeCompressed: true }),
        ).toBe(3);
        expect(getApiHistoryPromptId(restored.at(-1)!)).toBe(
          hasPendingPrompt ? 'next-prompt' : undefined,
        );
        expect(kept.some((record) => record.uuid === '3')).toBe(false);
        expect(kept.some((record) => record.uuid === '2')).toBe(false);
        if (operation === 'tool') {
          expect(kept.some((record) => record.uuid === '4')).toBe(false);
        }
      }
    },
  );

  // 【補足】末尾の応答の後に所有者の無いリマインダー（system-reminder）が続く場合は末尾を残さず全体を要約する。
  // その状態で操作を削除しても、復元される履歴は要約を含み、削除した応答は含まないことを確認。
  it('deletes an operation followed by an unowned injected reminder after compression', async () => {
    const history = [
      ...older(),
      modelText('Raw latest reply.'),
      userText('<system-reminder>Instructions changed.</system-reminder>'),
    ];
    const envelope = {
      sessionId: 'retained-tail-session',
      timestamp: '2026-11-13T00:00:00Z',
      cwd: '/tmp',
      version: 'test',
    };
    const records: ChatRecord[] = history.map((message, index) => ({
      ...envelope,
      uuid: String(index),
      parentUuid: index ? String(index - 1) : null,
      type: message.role === 'model' ? 'assistant' : 'user',
      message,
      promptId: getApiHistoryPromptId(message),
    }));
    const { compress, summarize } = setup(history);
    const result = await compress();
    const recorder = {
      activeBranchRecords: records,
      createBaseRecord: () => ({
        ...envelope,
        uuid: 'compressed',
        parentUuid: records.at(-1)!.uuid,
        type: 'system',
      }),
      appendRecord: (record: ChatRecord) =>
        records.push(JSON.parse(JSON.stringify(record)) as ChatRecord),
    } as unknown as ChatRecordingService;
    ChatRecordingService.prototype.recordChatCompression.call(recorder, {
      info: result.info,
      compressedHistory: result.newHistory!,
      summaryPrefixLength: result.info.summaryPrefixLength,
    });
    const { records: kept } = deleteTranscriptMessageGroups(records, ['2'], {
      ...envelope,
      uuid: 'deleted',
      parentUuid: null,
      type: 'system',
    });
    const restored = buildApiHistoryFromConversation({ messages: kept });
    expect(JSON.stringify(restored)).toContain(summary);
    expect(JSON.stringify(restored)).not.toContain('Raw latest reply.');
    expect(result.info.summaryPrefixLength).toBe(result.newHistory!.length);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'Instructions changed.',
    );
  });

  // 【補足】履歴の整形（curation）で、ツール結果と別の所有者のプロンプト（続けて入力された別タスク）が
  // 1 つの user エントリにまとめられてしまう場合は、所有者が曖昧になるため末尾を残さず全体を要約する。
  // その後、後続プロンプトを削除しても、チェックポイントからそのテキストが消えることを確認。
  it.each([false, true])(
    'falls back when curation merges tool results with a separately owned prompt (owned model: %s)',
    async (ownedModel) => {
      const tail = toolGroup();
      if (ownedModel) markApiHistoryPrompt(tail[0], 'latest-prompt');
      markApiHistoryPrompt(tail[1], 'latest-prompt');
      const followup = userText('Unrelated follow-up task.');
      markApiHistoryPrompt(followup, 'followup-prompt');
      const history = [...older(), ...tail, followup];
      const { config, summarize } = setup(history);
      const result = await new ChatCompressionService().compress(
        new LlmChat(config, {}, history),
        {
          promptId: 'compress',
          force: true,
          config,
          consecutiveFailures: 0,
          originalTokenCount: 180_000,
        },
      );

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(result.info.summaryPrefixLength).toBe(result.newHistory!.length);
      expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
        'Unrelated follow-up task.',
      );
      const envelope = {
        sessionId: 'session',
        timestamp: '2026-11-13T00:00:00Z',
        cwd: '/tmp',
        version: 'test',
      };
      const records: ChatRecord[] = history.map((message, index) => ({
        ...envelope,
        uuid: String(index),
        parentUuid: index ? String(index - 1) : null,
        type: message.role === 'model' ? 'assistant' : 'user',
        message,
        promptId: getApiHistoryPromptId(message),
      }));
      records.push({
        ...envelope,
        uuid: 'checkpoint',
        parentUuid: records.at(-1)!.uuid,
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          compressedHistory: result.newHistory!,
          summaryPrefixLength: result.info.summaryPrefixLength,
          promptIds: result.newHistory!.map(
            (entry) => getApiHistoryPromptId(entry) ?? null,
          ),
          info: result.info,
        },
      });
      const { records: kept } = deleteTranscriptMessageGroups(
        records,
        [String(history.length - 1)],
        {
          ...envelope,
          uuid: 'deleted',
          parentUuid: null,
          type: 'system',
        },
      );
      expect(
        kept.some((record) => record.uuid === String(history.length - 1)),
      ).toBe(false);
      const payload = kept.findLast(
        (record) => record.subtype === 'chat_compression',
      )!.systemPayload as ChatCompressionRecordPayload;
      const restored = buildApiHistoryFromConversation({ messages: kept });
      expect(JSON.stringify(restored)).toBe(
        JSON.stringify(payload.compressedHistory),
      );
      expect(JSON.stringify(restored)).not.toContain(
        'Unrelated follow-up task.',
      );
      expect(JSON.stringify(restored)).toContain(summary);
    },
  );

  // 【補足】未回答のプロンプトの直後に新しいプロンプトが続き、整形で 2 つが結合される場合でも、
  // 末尾の所有者は新しい方（newer-prompt）として解決されることを確認。
  it('resolves the latest owner before curation coalesces adjacent prompts', async () => {
    const history = older();
    const latest = userText('Newer request after an unanswered prompt.');
    markApiHistoryPrompt(latest, 'newer-prompt');
    history.push(latest, modelText('Latest answer.'));
    const { config } = setup(history);
    const result = await new ChatCompressionService().compress(
      new LlmChat(config, {}, history),
      {
        promptId: 'compress',
        force: true,
        config,
        consecutiveFailures: 0,
        originalTokenCount: 180_000,
      },
    );
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(getApiHistoryPromptId(result.newHistory![3])).toBe('newer-prompt');
  });

  // 【補足】圧縮 → チェックポイント復元 → 応答追加 → 再圧縮 と 2 回圧縮しても、
  // 末尾の所有者（latest-prompt）が引き継がれることを確認。
  it('keeps ownership through another compaction within a restored tool turn', async () => {
    const { compress } = setup([...older(), ...toolGroup()]);
    const first = await compress();
    const checkpoint: ChatRecord = {
      uuid: 'compressed',
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-11-13T00:00:00Z',
      cwd: '/tmp',
      version: 'test',
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        info: first.info,
        compressedHistory: first.newHistory!,
        promptIds: first.newHistory!.map(
          (entry) => getApiHistoryPromptId(entry) ?? null,
        ),
        summaryPrefixLength: first.info.summaryPrefixLength,
      },
    };
    const restored = buildApiHistoryFromConversation({
      messages: [JSON.parse(JSON.stringify(checkpoint))],
    });
    restored.push(modelText('The latest tool round is complete.'));
    const second = await setup(restored).compress();
    expect(second.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(second.newHistory?.at(-1)?.parts?.[0]?.text).toBe(
      'The latest tool round is complete.',
    );
    expect(getApiHistoryPromptId(second.newHistory![3])).toBe('latest-prompt');
  });

  // 【補足】最後の model 応答が空（parts: []）で整形により捨てられる場合は、末尾を残さない
  // （圧縮後の履歴にプロンプト ID 付きのエントリが残らない）ことを確認。
  it('falls back when curation drops the last empty model response', async () => {
    const history = [...older(), modelText('Earlier answer.')];
    const unanswered = userText('Unanswered request.');
    markApiHistoryPrompt(unanswered, 'unanswered-prompt');
    history.push(unanswered, { role: 'model', parts: [] });
    const { config, summarize } = setup(history);
    const result = await new ChatCompressionService().compress(
      new LlmChat(config, {}, history),
      {
        promptId: 'compress',
        force: true,
        config,
        consecutiveFailures: 0,
        originalTokenCount: 180_000,
      },
    );
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'Earlier answer.',
    );
    expect(
      result.newHistory?.some((entry) => getApiHistoryPromptId(entry)),
    ).toBe(false);
  });

  // 【補足】末尾の応答の後に未回答のプロンプトがある場合、応答の所有者（latest-prompt）と
  // 未回答プロンプトの ID がそれぞれ保持されることを確認。
  it('keeps the earlier response owner when a later prompt is unanswered', async () => {
    const unanswered = userText('Unanswered request.');
    markApiHistoryPrompt(unanswered, 'unanswered-prompt');
    const history = [...older(), modelText('Earlier answer.'), unanswered];
    const { config } = setup(history);
    const result = await new ChatCompressionService().compress(
      new LlmChat(config, {}, history),
      {
        promptId: 'compress',
        force: true,
        config,
        consecutiveFailures: 0,
        originalTokenCount: 180_000,
      },
    );
    expect(result.info.summaryPrefixLength).toBe(3);
    expect(getApiHistoryPromptId(result.newHistory![3])).toBe('latest-prompt');
    expect(getApiHistoryPromptId(result.newHistory![4])).toBe(
      'unanswered-prompt',
    );
  });

  // 【補足】プロンプト ID が一切付いていない履歴では末尾の所有者が分からないので、全体を要約する
  // （summaryPrefixLength が圧縮後の履歴の長さと等しい ＝ 末尾を残していない）。
  it('falls back to full compression when the retained operation has no owner', async () => {
    const history = [
      userText('Earlier request.'),
      modelText('Earlier answer.'),
      userText('Latest request without an identity.'),
      modelText('Latest answer.'),
    ];
    const { compress, summarize } = setup(history);
    const result = await compress();
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'Latest answer.',
    );
    expect(result.info.summaryPrefixLength).toBe(result.newHistory!.length);
  });

  // 【補足】ツール結果がまだ履歴に入っておらず pendingUserMessage として渡される自動圧縮のケース。
  // 結果は末尾の検証には使うが、圧縮後の履歴には入れない（呼び出し側が後で送るので、入れると二重になる）。
  // 圧縮後の履歴 + 保留結果 でロールが交互になること、トークン数の計算式も確認している。
  it('uses pending tool results to validate the group without replaying them twice', async () => {
    const [calls, pending] = toolGroup();
    const { summarize, compress } = setup([...older(), calls]);

    const result = await compress({
      trigger: 'auto',
      pendingUserMessage: pending,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory?.at(-1)).toBe(calls);
    expect(result.info.summaryPrefixLength).toBe(3);
    expect(result.newHistory?.some((entry) => entry === pending)).toBe(false);
    expect(
      result.newHistory
        ?.flatMap((entry) => entry.parts ?? [])
        .some((part) => part.functionResponse),
    ).toBe(false);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).not.toContain(
      'test-call',
    );
    expect([...result.newHistory!, pending].map((entry) => entry.role)).toEqual(
      ['user', 'model', 'user', 'model', 'user'],
    );
    expect(result.info.newTokenCount).toBe(
      180_000 -
        99_000 +
        100 +
        estimateContentTokens(result.newHistory!.slice(2, 3)),
    );
  });

  // 【補足】末尾がテキスト応答 + 所有者付きの次の入力でも、両方をそのまま残し要約には含めない。
  it('retains a latest text response and following user input without summarizing either', async () => {
    const tail = [
      modelText('The fix is ready for review.'),
      userText('Also cover null.'),
    ];
    markApiHistoryPrompt(tail[1], 'followup-prompt');
    const { summarize, compress } = setup([...older(), ...tail]);

    const result = await compress();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory?.slice(-2)).toEqual(tail);
    expect(
      result.newHistory?.map((entry) => getApiHistoryPromptId(entry)),
    ).toEqual([
      undefined,
      undefined,
      undefined,
      'latest-prompt',
      'followup-prompt',
    ]);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).not.toContain(
      'Also cover null.',
    );
  });

  // 【補足】末尾より前に完了した応答が無い（最初の操作しかない）場合は、残す意味がないので全体を要約する。
  it('falls back to full compression when there is no older completed response', async () => {
    const tail = toolGroup();
    const { summarize, compress } = setup([userText('Fix the test.'), ...tail]);

    const result = await compress();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'test-call',
    );
    expect(result.newHistory?.includes(tail[0])).toBe(false);
  });

  // 【補足】手動圧縮（/compress など）で、結果が無い未完了のツール呼び出しは残さない。
  it('does not retain an incomplete manual tool operation', async () => {
    const [calls] = toolGroup();
    const { compress } = setup([...older(), calls]);

    const result = await compress({ trigger: 'manual' });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(
      result.newHistory
        ?.flatMap((entry) => entry.parts ?? [])
        .some((part) => part.functionCall),
    ).toBe(false);
  });

  // 【補足】末尾の操作が大きすぎる（巨大なツール結果）場合は、残すと圧縮の効果が無くなるので全体を要約する。
  it('falls back to full compression for an oversized latest operation', async () => {
    const tail = toolGroup('oversized result '.repeat(30_000));
    const { summarize, compress } = setup([...older(), ...tail]);

    const result = await compress();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'test-call',
    );
    expect(result.newHistory?.includes(tail[0])).toBe(false);
    expect(result.newHistory?.includes(tail[1])).toBe(false);
  });

  // 【補足】リクエストが大きすぎて API に拒否された（requestPayloadTooLarge）後の復旧用の圧縮では、
  // 拒否の原因かもしれない生の末尾を戻さない。
  it('does not restore a rejected raw tail during payload-overflow recovery', async () => {
    const tail = toolGroup();
    const { summarize, compress } = setup([...older(), ...tail]);

    const result = await compress({
      requestPayloadTooLarge: true,
      trigger: 'auto',
      unaccountedOutputTokens: 3000,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'test-call',
    );
    expect(result.newHistory?.includes(tail[0])).toBe(false);
    expect(result.info.originalTokenCount).toBe(180_000);
  });

  // 【補足】要約の生成に失敗する 3 パターン（出力上限到達 / 要約タグが閉じていない / API エラー）で、
  // 新しい履歴は作られず（null）、トークン数は「元のプロンプト 180k + 未計上の出力 3k = 183k」として
  // 報告されることを確認。失敗時にトークン数を過小評価すると、次の圧縮判定を誤るため。
  it.each(['output cap', 'unclosed snapshot', 'API error'])(
    'keeps prompt-plus-output accounting on a retained-tail failure: %s',
    async (failure) => {
      const { compress, summarize, config } = setup([
        ...older(),
        modelText('Latest answer.'),
      ]);
      if (failure === 'output cap') {
        summarize.mockResolvedValue({
          text: summary,
          usage: { promptTokenCount: 100_000, candidatesTokenCount: 20_000 },
        });
      } else if (failure === 'unclosed snapshot') {
        vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
          contextWindowSize: 16_000,
        } as ReturnType<Config['getContentGeneratorConfig']>);
        summarize.mockResolvedValue({ text: '<state_snapshot>truncated' });
      } else {
        summarize.mockRejectedValue(new Error('side query failed'));
      }
      const result = await compress({ unaccountedOutputTokens: 3000 });
      expect(result.newHistory).toBeNull();
      expect(result.info.compressionStatus).toBe(
        failure === 'API error'
          ? CompressionStatus.COMPRESSION_FAILED_API_ERROR
          : CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
      expect(result.info.originalTokenCount).toBe(183_000);
      expect(result.info.newTokenCount).toBe(183_000);
    },
  );

  // 【補足】コンテキストウィンドウが小さい（16k）モデルでは、末尾に使える予算も小さくなる
  // （固定の 20k 上限ではなくウィンドウに応じた予算）。約 18k 文字の結果は残さず要約に回る。
  it('uses the small-window tail budget rather than the fixed 20k ceiling', async () => {
    const tail = toolGroup('x'.repeat(18_000));
    const { summarize, compress, config } = setup([...older(), ...tail]);
    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      contextWindowSize: 16_000,
    } as ReturnType<Config['getContentGeneratorConfig']>);

    const result = await compress({ originalTokenCount: 14_000 });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'test-call',
    );
    expect(result.newHistory?.includes(tail[0])).toBe(false);
  });

  // 【補足】スクリーンショットが多すぎることで圧縮が発動した（image_overflow）場合、
  // 画像を含む末尾をそのまま残すと再び同じ条件になるので、残さずに要約する。
  it('does not retain raw screenshots when image overflow triggers compression', async () => {
    const tail = toolGroup();
    tail[1].parts![0].functionResponse!.parts = [
      { inlineData: { mimeType: 'image/png', data: 'c2NyZWVuc2hvdA==' } },
    ];
    const { summarize, compress, config } = setup([...older(), ...tail]);
    vi.spyOn(config, 'getChatCompression').mockReturnValue({
      enableScreenshotTrigger: true,
      screenshotTriggerThreshold: 1,
    } as ReturnType<Config['getChatCompression']>);

    const result = await compress({ force: false, originalTokenCount: 50_000 });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.triggerReason).toBe('image_overflow');
    expect(JSON.stringify(summarize.mock.calls[0][1].contents)).toContain(
      'test-call',
    );
    expect(result.newHistory?.includes(tail[0])).toBe(false);
  });

  // 【補足】要約 API がトークン使用量（usage）を返さない場合は推定値で計算する。
  // 新しいトークン数 = 元の数 - 元の履歴の推定値 + 圧縮後の履歴の推定値（末尾を 1 回だけ数える）。
  it('accounts for the retained tail once when usage is missing', async () => {
    const tail = toolGroup();
    const history = [...older(), ...tail];
    const { summarize, compress } = setup(history);
    summarize.mockResolvedValue({ text: summary });

    const result = await compress();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory?.slice(-2)).toEqual(tail);
    expect(result.info.newTokenCount).toBe(
      180_000 -
        estimateContentTokens(history) +
        estimateContentTokens(result.newHistory!),
    );
  });

  // 【補足】まだ計上されていない出力トークン（unaccountedOutputTokens）は、usage の有無に関わらず
  // ちょうど 1 回だけ加算されることを確認（基準の結果 + 3000）。
  it.each([true, false])(
    'adds previously unaccounted output once with provider usage: %s',
    async (hasUsage) => {
      const tail = [
        modelText('latest output '.repeat(1000)),
        userText('Continue.'),
      ];
      markApiHistoryPrompt(tail[1], 'followup-prompt');
      const { summarize, compress } = setup([...older(), ...tail]);
      if (!hasUsage) summarize.mockResolvedValue({ text: summary });
      const baseline = await compress();
      const result = await compress({ unaccountedOutputTokens: 3000 });
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(result.newHistory?.slice(-2)).toEqual(tail);
      expect(result.info.newTokenCount).toBe(
        baseline.info.newTokenCount + 3000,
      );
    },
  );

  // 【補足】圧縮で逆にトークン数が増えていないか（膨張 inflation）の判定は、
  // 「元のプロンプト + 未計上の出力」と比較する。前半は正常に縮むケース、後半は巨大な要約で
  // 膨張し COMPRESSION_FAILED_INFLATED_TOKEN_COUNT になるケース。
  // mockImplementation の第 2 引数 options から、要約に渡した内容のトークン数を計算している。
  it.each([true, false])(
    'compares inflation with prompt plus retained output, usage=%s',
    async (hasUsage) => {
      const prefix = older();
      const latest = modelText('Latest useful answer. '.repeat(1000));
      const originalTokenCount = estimateContentTokens(prefix) + 1000;
      const unaccountedOutputTokens = estimateContentTokens([latest]);
      const before = originalTokenCount + unaccountedOutputTokens;
      const { compress, summarize } = setup([...prefix, latest]);
      summarize.mockImplementation(async (_config, options) => ({
        text: summary,
        ...(hasUsage
          ? {
              usage: {
                promptTokenCount:
                  estimateContentTokens(options.contents as Content[]) + 1000,
                candidatesTokenCount: 100,
              },
            }
          : {}),
      }));
      const result = await compress({
        originalTokenCount,
        unaccountedOutputTokens,
      });
      expect(result.newHistory?.at(-1)).toBe(latest);
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(result.info.originalTokenCount).toBe(before);
      expect(result.info.newTokenCount).toBeGreaterThan(originalTokenCount);
      expect(result.info.newTokenCount).toBeLessThan(before);

      summarize.mockResolvedValue({
        text: `<state_snapshot>${'x'.repeat(40_000)}</state_snapshot>`,
        ...(hasUsage
          ? {
              usage: { promptTokenCount: 1000, candidatesTokenCount: 10_000 },
            }
          : {}),
      });
      const inflated = await compress({
        originalTokenCount,
        unaccountedOutputTokens,
      });
      expect(inflated.info.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
      );
      expect(inflated.info.newTokenCount).toBeGreaterThan(before);
    },
  );

  // 【補足】Gemini 認証など、プロンプトキャッシュの共有に対応するプロバイダーでは、サイドクエリではなく
  // メインのクライアントの generateText で要約する経路を通る。その経路でも要約に渡すのは古い履歴だけで、
  // 末尾は保持され、トークン数の計算も一致することを確認。
  it('uses the same earlier-only history on the cache-sharing path', async () => {
    const tail = toolGroup();
    const history = [...older(), ...tail];
    const { summarize, compress, config, chat } = setup(history);
    const generateText = vi.fn().mockResolvedValue({ text: summary });
    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      contextWindowSize: 200_000,
      authType: AuthType.USE_GEMINI,
    } as ReturnType<Config['getContentGeneratorConfig']>);
    vi.spyOn(config, 'getBaseLlmClient').mockReturnValue({
      generateText,
    } as never);
    Object.assign(chat, {
      getLastPromptTokenCount: () => 100_000,
      getLastOutputTokenCount: () => 100,
      getGenerationConfig: () => ({ systemInstruction: 'Main system' }),
    });

    const result = await compress({ originalTokenCount: 100_000 });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(summarize).not.toHaveBeenCalled();
    expect(generateText).toHaveBeenCalledOnce();
    expect(
      JSON.stringify(generateText.mock.calls[0][0].contents),
    ).not.toContain('test-call');
    expect(result.newHistory?.slice(-2)).toEqual(tail);
    expect(result.info.newTokenCount).toBe(
      100_000 -
        estimateContentTokens(history) +
        estimateContentTokens(result.newHistory!),
    );
  });

  // 【補足】添付の組み立て（composePostCompactHistory）が例外で失敗しても、圧縮自体は成功扱いとし、
  // 末尾とプランモードのリマインダーは保持される（最低限の形にフォールバックする）ことを確認。
  it('retains the tail and plan-mode reminder when restoration assembly fails', async () => {
    const tail = toolGroup();
    const { compress } = setup([...older(), ...tail], true);
    vi.spyOn(attachments, 'composePostCompactHistory').mockRejectedValue(
      new Error('simulated restoration failure'),
    );

    const result = await compress();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory?.slice(-2)).toEqual(tail);
    expect(JSON.stringify(result.newHistory?.slice(0, 3))).toContain(
      '<plan-mode-active>',
    );
    expect(result.newHistory?.map((entry) => entry.role)).toEqual([
      'user',
      'model',
      'user',
      'model',
      'user',
    ]);
  });
});
