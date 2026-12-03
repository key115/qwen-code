/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Content } from '@google/genai';
import {
  ChatRecordingService,
  type ChatCompressionRecordPayload,
  type ChatRecord,
} from './chatRecordingService.js';
import type { Config } from '../config/config.js';
import { LlmChat } from '../core/llm-chat.js';
import { CompressionStatus } from '../core/turn.js';
import { detectTurnInterruption } from '../core/turn-interruption.js';
import { buildSessionRecoveryPlanFromApiHistory } from '../core/session-recovery.js';
import {
  buildApiHistoryFromConversation,
  buildSessionHistoryFromConversation,
  findApiHistoryPromptIndex,
  getApiHistoryPromptId,
  getLastApiHistoryPromptId,
  getLastApiPromptCancellation,
  markApiHistoryPrompt,
  cloneApiHistory,
} from './session-api-history.js';
import { composePostCompactHistory } from './postCompactAttachments.js';
import { microcompactHistory } from './microcompaction/microcompact.js';
import {
  InMemoryImagePayloadStore,
  replaceImagePayloadsInPlace,
} from './image-payload-references.js';
import {
  getStartupContextLength,
  RETAINED_COMPACTION_TAIL_REMINDER,
} from '../core/environmentContext.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../memory/request-context.js';
import {
  countApiUserPrompts,
  findApiRewindCutPoint,
} from './api-user-prompt.js';
import { selectForkHistory } from '../tools/agent/fork-subagent.js';

// 【補足】このファイルの役割: session-api-history.ts の単体テスト。保存済みのセッション記録
// （ChatRecord の列 ＝ JSONL トランスクリプト）から、LLM API に送る会話履歴（Content[]）を再構築する
// 処理（buildApiHistoryFromConversation / buildSessionHistoryFromConversation）と、プロンプト ID・
// キャンセル情報の照会関数を検証する。セッション再開（resume）・巻き戻し（rewind）・中断ターンの検出
// （detectTurnInterruption）・フォーク（selectForkHistory）など、復元した履歴を使う下流処理が
// 正しく動くかもあわせて確認している。
// 主な観点:
//   - 圧縮チェックポイント（chat_compression レコード）からの復元で、要約部分と以降の入力の境界が保たれる
//   - ローカルで完結したスラッシュコマンド（/docs 等）はモデル向け履歴から除外される
//   - ゴールのターン終了・ツールループ終了などのメタ情報（completedToolCallIds）の復元条件
//   - システム通知（task-notification）の末尾件数（trailingSystemNotifications）の数え方
//   - キャンセルされたプロンプトの識別と、旧形式（legacy）記録の扱い

// 【補足】圧縮チェックポイントからの復元で、起動時コンテキスト（要約・添付）と、その後のユーザー入力の
// 境界が正しく判定されるかを検証するグループ。checkpoint() は圧縮後履歴を持つ chat_compression レコード、
// pending() は単純な user テキストのエントリを作るヘルパー。
describe('compressed recovery boundaries', () => {
  const checkpoint = (history: Content[]): ChatRecord => ({
    uuid: 'compression',
    parentUuid: null,
    sessionId: 'session',
    timestamp: '2026-10-15T00:00:00Z',
    cwd: '/tmp',
    version: 'test',
    type: 'system',
    subtype: 'chat_compression',
    systemPayload: {
      compressedHistory: JSON.parse(JSON.stringify(history)),
      info: {
        originalTokenCount: 100,
        newTokenCount: 20,
        compressionStatus: CompressionStatus.COMPRESSED,
      },
    },
  });
  const pending = (text: string): Content => ({
    role: 'user',
    parts: [{ text }],
  });

  // 【補足】実際の ChatRecordingService で一時ディレクトリにチェックポイントファイルを書き出す結合的なテスト。
  // 手順:
  //   1. 圧縮後履歴（startup=true なら先頭に起動時リマインダーも付ける）+ ファイル内容を含む入力 + 思考付きの応答
  //      から履歴を復元する（入力はプロンプト ID の無い「匿名」ターン）
  //   2. compressFast()（LLM を使わない高速圧縮。思考などを除去）を実行し、レコードをファイルに flush
  //   3. ファイルを読み直して復元した履歴が、メモリ上の履歴と JSON 上一致することを確認
  //   4. 初期・圧縮後・復元後のいずれの履歴でも、起動時コンテキスト長・ユーザープロンプト数・巻き戻し位置・
  //      フォーク・中断判定が同じ結果になることを確認
  // 入力テキストが添付と同じ見た目（"Recently accessed file..."）でも、起動時コンテキストと誤認しないことが要点。
  it.each([false, true])(
    'preserves anonymous turns through an actual fast checkpoint file (startup: %s)',
    async (startup) => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-fast-checkpoint-'));
      const config = {
        getResumedSessionData: () => undefined,
        getSessionId: () => 'session',
        getProjectRoot: () => dir,
        getCliVersion: () => 'test',
        storage: { getProjectDir: () => dir },
        getClearContextOnIdle: () => ({ toolResultsNumToKeep: 1 }),
        getToolRegistry: () => undefined,
        getUsageStatisticsEnabled: () => false,
      } as unknown as Config;
      const recorder = new ChatRecordingService(config, undefined, false);
      try {
        const compacted = await composePostCompactHistory([], 'Summary.');
        if (startup)
          compacted.unshift(
            pending('<system-reminder>\nStartup\n</system-reminder>'),
          );
        const input = pending(
          'Recently accessed file (full current content embedded):\n\n## /tmp/a.ts\n\n```\nconst a = 1;\n```',
        );
        const records: ChatRecord[] = [
          checkpoint(compacted),
          ...[
            input,
            {
              role: 'model',
              parts: [
                { text: 'reasoning '.repeat(100), thought: true },
                { text: 'Done.' },
              ],
            },
          ].map(
            (message, index): ChatRecord => ({
              ...checkpoint([]),
              uuid: `turn-${index}`,
              parentUuid: index ? 'turn-0' : 'compression',
              type: index ? 'assistant' : 'user',
              subtype: undefined,
              systemPayload: undefined,
              message,
            }),
          ),
        ];
        const initial = buildApiHistoryFromConversation({ messages: records });
        expect(countApiUserPrompts(initial)).toBe(1);
        const chat = new LlmChat(config, {}, initial, recorder);
        expect(chat.compressFast().info.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
        await recorder.flush();
        const saved: ChatRecord[] = readFileSync(
          join(dir, 'chats', 'session.jsonl'),
          'utf8',
        )
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(saved).toHaveLength(1);
        expect(saved[0].systemPayload).toMatchObject({
          contextPrefixLength: compacted.length,
        });
        const restored = buildApiHistoryFromConversation({ messages: saved });
        expect(JSON.stringify(restored)).toBe(
          JSON.stringify(chat.getHistory()),
        );
        expect(JSON.parse(JSON.stringify(restored))).toEqual([
          ...compacted,
          input,
          { role: 'model', parts: [{ text: 'Done.' }] },
        ]);
        for (const history of [initial, chat.getHistory(), restored]) {
          expect(
            getStartupContextLength(history, { includeCompressed: true }),
          ).toBe(compacted.length);
          expect(countApiUserPrompts(history)).toBe(1);
          expect(findApiRewindCutPoint(history, 0)).toBe(compacted.length);
          expect(selectForkHistory(history, 1)).toHaveLength(2);
          expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
        }
      } finally {
        await recorder.flush();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】画像を含む圧縮後履歴を、画像の状態ごとに復元して検証する:
  //   inline = 画像をそのまま / partial・all = microcompact（古いメディアを置き換える軽量圧縮）後 /
  //   references = 画像データを参照（外部ストア）に置き換えた後
  // いずれでも復元結果が JSON として完全一致し、起動時コンテキストが 3 エントリ、ユーザープロンプト 0 件と
  // 判定されること、そこへ実際の入力を足すと「中断されたプロンプト」と判定されることを確認。
  it.each(['inline', 'partial', 'all', 'references'] as const)(
    'keeps %s image context and the original snapshot layout',
    async (mode) => {
      const image = { inlineData: { mimeType: 'image/png', data: 'AA==' } };
      let history = await composePostCompactHistory(
        [{ role: 'user', parts: [image, image, image] }],
        'Summary.',
        { maxFiles: 0, planModeActive: true },
      );
      if (mode === 'references') {
        replaceImagePayloadsInPlace(history, new InMemoryImagePayloadStore());
      } else if (mode !== 'inline') {
        if (mode === 'all')
          history.push(pending('Next image.'), {
            role: 'user',
            parts: [image],
          });
        history = microcompactHistory(
          history,
          null,
          { toolResultsNumToKeep: 1 },
          { force: true },
        ).history.slice(0, 3);
      }
      const wire = JSON.stringify(history);
      const restored = buildApiHistoryFromConversation({
        messages: [checkpoint(history)],
      });
      expect(JSON.stringify(restored)).toBe(wire);
      expect(detectTurnInterruption(restored)).toEqual({ kind: 'none' });
      expect(
        getStartupContextLength(restored, { includeCompressed: true }),
      ).toBe(3);
      expect(countApiUserPrompts(restored)).toBe(0);
      expect(findApiRewindCutPoint(restored, 0)).toBe(3);
      expect(selectForkHistory(restored, 1)).toEqual([]);
      const request = pending('Real failed request.');
      expect(detectTurnInterruption([...restored, request])).toEqual({
        kind: 'interrupted_prompt',
        parts: request.parts,
      });
    },
  );

  // 【補足】ユーザーが「システム生成のように見える」テキスト（<background-tasks>、添付の見出し、
  // メディア置き換え表記など）をそのまま入力した場合でも、本物のユーザー入力として扱われることを確認。
  // 復元結果・複製（cloneApiHistory）・フォーク・リカバリ計画のすべてで、起動時コンテキストに吸収されず
  // ユーザープロンプト 1 件・中断されたプロンプトとして判定されなければならない。
  it.each([false, true])(
    'keeps genuine generated-looking input after an empty checkpoint (startup: %s)',
    async (startup) => {
      const compacted = await composePostCompactHistory([], 'Summary.');
      if (startup)
        compacted.unshift(
          pending('<system-reminder>\nStartup\n</system-reminder>'),
        );
      const texts = [
        '<background-tasks>\nExplain this tag.',
        'Recently accessed file (full current content embedded):',
        'Recently accessed file (full current content embedded):\n\n## /tmp/a.ts\n\n```\nconst a = 1;\n```',
        '[Old inline media cleared: image/png]',
        '[Image #0123456789ab: image/png, 3 bytes]',
      ];
      for (const text of texts) {
        for (const promptId of [undefined, 'real-input']) {
          const request = pending(text);
          const record: ChatRecord = {
            ...checkpoint([]),
            uuid: 'input',
            type: 'user',
            subtype: undefined,
            systemPayload: undefined,
            message: request,
            promptId,
          };
          const restored = buildApiHistoryFromConversation({
            messages: [checkpoint(compacted), record],
          });
          for (const copy of [
            restored,
            cloneApiHistory(restored),
            selectForkHistory(restored, 'all'),
            buildSessionRecoveryPlanFromApiHistory({
              sessionId: 'session',
              apiHistory: restored,
            }).apiHistory,
          ]) {
            expect(JSON.stringify(copy)).toBe(
              JSON.stringify([...compacted, request]),
            );
            expect(
              getStartupContextLength(copy, { includeCompressed: true }),
            ).toBe(compacted.length);
            expect(countApiUserPrompts(copy)).toBe(1);
            expect(JSON.stringify(selectForkHistory(copy, 1))).toBe(
              JSON.stringify([request]),
            );
            expect(getLastApiHistoryPromptId(copy)).toBe(promptId);
            expect(detectTurnInterruption(copy)).toEqual({
              kind: 'interrupted_prompt',
              parts: request.parts,
            });
          }
        }
      }
    },
  );
});

// 【補足】ゴール（/goal 機能）の文脈情報。ゴールのターン終了レコードの照合に使う。
const permit = { goalId: 'goal', revision: 1, turnId: 'turn' };

// 【補足】プロンプト ID を持たない旧形式（legacy）のレコードに対し、レコードの uuid から
// 'legacy-record:<uuid>' という巻き戻し用のキーを合成する仕組みの検証。
describe('legacy source-record rewind identity', () => {
  function userRecord(): ChatRecord {
    return {
      uuid: 'legacy-user',
      parentUuid: null,
      type: 'user',
      sessionId: 'session',
      timestamp: '2026-10-09T00:00:00.000Z',
      cwd: '/workspace',
      version: 'test',
      message: {
        role: 'user',
        parts: [{ text: '[Old inline media cleared: image/png]' }],
      },
    };
  }

  // 【補足】合成キーは履歴エントリのメタ情報として付くだけで、トランスクリプトのレコードや
  // API に送る JSON は変えない。本物の promptId があればそちらが優先される。
  // structuredClone はディープコピーを作る標準関数（元のレコードが変更されていないかの比較用）。
  it('recovers a record key without changing the transcript or provider JSON', () => {
    const record = userRecord();
    const original = structuredClone(record);
    const history = buildApiHistoryFromConversation({ messages: [record] });

    expect(getApiHistoryPromptId(history[0]!)).toBe(
      'legacy-record:legacy-user',
    );
    expect(JSON.stringify(history)).toBe(JSON.stringify([record.message]));
    expect(record).toEqual(original);
    record.promptId = 'session########12';
    expect(
      getApiHistoryPromptId(
        buildApiHistoryFromConversation({ messages: [record] })[0]!,
      ),
    ).toBe('session########12');
  });

  // 【補足】圧縮レコードに保存された promptIds（サイドカー情報）から合成キーを復元できる。
  // 一方 promptIds を持たない古い圧縮スナップショットでは、キーを推測で作らない（-1 = 見つからない）。
  it('restores a recovered key from a compression sidecar, but never guesses a missing one', () => {
    const record = userRecord();
    const compressedHistory = [record.message!];
    const compression: ChatRecord = {
      ...record,
      uuid: 'compression',
      type: 'system',
      subtype: 'chat_compression',
      message: undefined,
      systemPayload: {
        info: {
          originalTokenCount: 100,
          newTokenCount: 50,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory,
        promptIds: ['legacy-record:legacy-user'],
      },
    };
    const restored = buildApiHistoryFromConversation({
      messages: [record, compression],
    });
    expect(
      findApiHistoryPromptIndex(restored, 'legacy-record:legacy-user'),
    ).toBe(0);
    compression.systemPayload = {
      ...(compression.systemPayload as ChatCompressionRecordPayload),
      promptIds: undefined,
    };
    const oldSnapshot = buildApiHistoryFromConversation({
      messages: [record, compression],
    });
    expect(
      findApiHistoryPromptIndex(oldSnapshot, 'legacy-record:legacy-user'),
    ).toBe(-1);
  });
});

// 【補足】ローカルで完結したスラッシュコマンド（/docs, /export 等。モデルに送らずに CLI 内で処理されるもの）の
// 入力と結果のレコードは、再開時のモデル向け履歴から除外されるべき。ただし無関係な入力は消さないことを検証する。
// commandRecords() は「コマンド入力（user）+ その結果（slash_command の result）」の 2 レコードを作るヘルパー。
describe('completed local slash commands', () => {
  function commandRecords(command = '/docs'): ChatRecord[] {
    const base = {
      sessionId: 'session',
      timestamp: '2026-09-17T00:00:00.000Z',
      cwd: '/workspace',
      version: 'test',
    };
    return [
      {
        ...base,
        uuid: 'user',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: command }] },
      },
      {
        ...base,
        uuid: 'output',
        parentUuid: 'user',
        type: 'system',
        subtype: 'slash_command',
        systemPayload: {
          phase: 'result',
          rawCommand: command,
          outputHistoryItems: [{ type: 'assistant', text: 'Done.' }],
        },
      },
    ];
  }

  // 【補足】完了したコマンドは履歴から除外され、中断ターンとも判定されず、元のレコード配列も変更されない。
  it.each(['/docs', '/export md', '/effort', '/summary', '/model --fast test'])(
    'excludes completed %s from model history without changing the transcript',
    (command) => {
      const messages = commandRecords(command);
      const original = structuredClone(messages);
      const history = buildApiHistoryFromConversation({ messages });
      expect(history).toEqual([]);
      expect(detectTurnInterruption(history).kind).toBe('none');
      expect(messages).toEqual(original);
    },
  );

  // 【補足】コマンドの前後にある未回答の入力は残り、中断されたプロンプトとして判定される。
  // 結果レコードが無いコマンド入力や、入力と結果の間に別の入力が挟まる場合は、コマンドを除外しない。
  it('preserves unanswered input before and after a completed command', () => {
    const [user, output] = commandRecords();
    const pending: ChatRecord = {
      ...user,
      uuid: 'pending',
      message: { role: 'user', parts: [{ text: 'unfinished request' }] },
    };
    for (const messages of [
      [pending, user, output, output],
      [user, output, pending],
    ]) {
      const history = buildApiHistoryFromConversation({ messages });
      expect(history).toMatchObject([pending.message]);
      expect(getApiHistoryPromptId(history[0]!)).toBe('legacy-record:pending');
      expect(detectTurnInterruption(history).kind).toBe('interrupted_prompt');
    }
    expect(buildApiHistoryFromConversation({ messages: [user] })).toMatchObject(
      [user.message],
    );
    expect(
      buildApiHistoryFromConversation({ messages: [user, pending, output] }),
    ).toMatchObject([user.message, pending.message]);
  });

  // 【補足】TUI での呼び出し記録（phase: 'invocation'）が間にある場合は、古い入力と結果を対にして除外しない。
  it.each([true, false])(
    'does not pair a TUI invocation (sentToModel=%s) with old input',
    (sentToModel) => {
      const [user, output] = commandRecords('/custom');
      const invocation: ChatRecord = {
        ...output,
        uuid: 'invocation',
        systemPayload: {
          phase: 'invocation',
          rawCommand: '/custom',
          sentToModel,
        },
      };
      expect(
        buildApiHistoryFromConversation({
          messages: [user, invocation, output],
        }),
      ).toMatchObject([user.message]);
    },
  );

  // 【補足】表示専用の出力（info など）しか持たない結果は ACP コマンドの結果とみなさず、入力を残す。
  it.each(['info', 'away_recap', 'error'])(
    'does not mistake %s output for an ACP command result',
    (type) => {
      const [user, output] = commandRecords();
      output.systemPayload = {
        phase: 'result',
        rawCommand: '/docs',
        outputHistoryItems: [{ type, text: 'display only' }],
      };
      expect(
        buildApiHistoryFromConversation({ messages: [user, output] }),
      ).toMatchObject([user.message]);
    },
  );

  // 【補足】別コマンドの結果では除外しない。ターン途中の入力（mid_turn_user_message）は直前の user エントリに
  // 結合されるため、その場合もコマンド入力を消さない。
  it('does not discard unrelated results or merged mid-turn input', () => {
    const [user, output] = commandRecords();
    const unrelated = commandRecords('/other')[1];
    expect(
      buildApiHistoryFromConversation({ messages: [user, unrelated] }),
    ).toMatchObject([user.message]);
    const midTurn: ChatRecord = {
      ...user,
      uuid: 'mid',
      subtype: 'mid_turn_user_message',
    };
    expect(
      buildApiHistoryFromConversation({ messages: [user, midTurn, output] }),
    ).toMatchObject([
      {
        role: 'user',
        parts: [...user.message!.parts!, ...midTurn.message!.parts!],
      },
    ]);
  });

  // 【補足】入力と結果の間に圧縮が挟まった場合、後から来た古い結果で圧縮後の履歴を削らない。
  it('does not pop a compression snapshot when the old command result arrives', () => {
    const [user, output] = commandRecords();
    const compressedHistory = [{ role: 'model', parts: [{ text: 'summary' }] }];
    const compression: ChatRecord = {
      ...output,
      uuid: 'compression',
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 100,
          newTokenCount: 50,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory,
      },
    };
    expect(
      buildApiHistoryFromConversation({
        messages: [user, compression, output],
      }),
    ).toEqual(compressedHistory);
  });
});

// 【補足】ゴール用のテストデータ: update_goal ツールの呼び出し → 結果（検証準備完了）→
// goal_turn_end（ゴールのターン終了）の 3 レコード。
function records(toolCallId = 'finish'): ChatRecord[] {
  const base = {
    sessionId: 'session',
    timestamp: '2026-09-15T00:00:00.000Z',
    cwd: '/workspace',
    version: 'test',
    goalContext: permit,
  };
  return [
    {
      ...base,
      uuid: 'call',
      parentUuid: null,
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: toolCallId, name: 'update_goal' } }],
      },
    },
    {
      ...base,
      uuid: 'result',
      parentUuid: 'call',
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: toolCallId,
              name: 'update_goal',
              response: { readyForVerification: true },
            },
          },
        ],
      },
    },
    {
      ...base,
      uuid: 'end',
      parentUuid: 'result',
      type: 'system',
      subtype: 'goal_turn_end',
      systemPayload: { toolCallId },
    },
  ];
}

// 【補足】ゴールのターン終了レコードから completedToolCallIds（完了済みとみなすツール呼び出し ID）を
// 復元する条件の検証。この ID は再開時に「中断されたツール呼び出し」と誤判定しないために使われる。
// 少しでも不整合（文脈の不一致、ID の再利用、結果の欠落など）があれば復元しない保守的な設計。
describe('Goal turn end history metadata', () => {
  // 【補足】ターン終了レコード自体はモデル向け履歴に入らず、後続のユーザー入力があっても境界は維持される。
  it('keeps the boundary outside model history and across a later user prompt', () => {
    const messages = records();
    const before = buildApiHistoryFromConversation({
      messages: messages.slice(0, 2),
    });
    expect(buildSessionHistoryFromConversation({ messages })).toEqual({
      apiHistory: before,
      completedToolCallIds: ['finish'],
      trailingSystemNotifications: 0,
    });
    messages.push({
      ...messages[1]!,
      uuid: 'next',
      parentUuid: 'end',
      type: 'user',
      subtype: 'mid_turn_user_message',
      message: { role: 'user', parts: [{ text: 'new request' }] },
    });
    const restored = buildSessionHistoryFromConversation({ messages });
    expect(restored.completedToolCallIds).toEqual(['finish']);
    expect(restored.apiHistory).toEqual([
      ...before,
      { role: 'user', parts: [{ text: 'new request' }] },
    ]);
  });

  // 【補足】ゴールの文脈（goalId / revision / turnId）のどれかが食い違えば境界を無視する。
  // `[field]: ...` は計算されたプロパティ名（キー名を変数で指定する構文）。
  it.each(['goalId', 'revision', 'turnId'] as const)(
    'ignores a boundary with a mismatched %s',
    (field) => {
      const messages = records();
      messages[2]!.goalContext = {
        ...permit,
        [field]: field === 'revision' ? 2 : 'other',
      };
      expect(
        buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
      ).toBeUndefined();
    },
  );

  // 【補足】ターン終了の直前の実質的なレコードが、その終了に対応する結果を含んでいなければならない。
  it('requires the most recent material record to contain the ending result', () => {
    const messages = records();
    messages.splice(2, 0, {
      ...messages[1]!,
      uuid: 'new-prompt',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'new request' }] },
    });
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toBeUndefined();
    messages.splice(2, 1);
    messages[2]!.systemPayload = { toolCallId: 'unrelated' };
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toBeUndefined();
  });

  // 【補足】同じツール呼び出し ID が後で（または前に）再利用されている場合は、どれの終了か曖昧なので無効。
  it('invalidates a boundary when its tool id is reused later', () => {
    const messages = records();
    messages.push({
      ...messages[0]!,
      uuid: 'duplicate-call',
      parentUuid: 'end',
    });
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toBeUndefined();
    messages.pop();
    messages.unshift({ ...messages[1]!, uuid: 'duplicate-result' });
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toBeUndefined();
  });

  // 【補足】複数の境界のうち、再利用された ID の分だけを取り除き、他は残す。
  it('retains earlier boundaries and removes only a reused tool id', () => {
    const messages = [...records(), ...records('finish-2')];
    messages.push({ ...messages.at(-1)! });
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toEqual(['finish', 'finish-2']);
    messages.push({ ...records()[0]!, uuid: 'reused-call' });
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toEqual(['finish-2']);
  });

  // 【補足】圧縮レコードが保持する境界は、圧縮後履歴にちょうど 1 つの対応する呼び出しがある場合だけ有効。
  it.each([0, 2])(
    'rejects a compression boundary with %s matching calls',
    (callCount) => {
      const messages = records();
      const [call, result] = buildApiHistoryFromConversation({ messages });
      messages.push({
        ...messages[2]!,
        uuid: 'compression',
        parentUuid: 'end',
        subtype: 'chat_compression',
        systemPayload: {
          info: {
            originalTokenCount: 100,
            newTokenCount: 50,
            compressionStatus: CompressionStatus.COMPRESSED,
          },
          compressedHistory: [
            ...Array.from({ length: callCount }, () => call!),
            result!,
          ],
          completedToolCallIds: ['finish'],
        },
      });
      expect(
        buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
      ).toBeUndefined();
    },
  );

  // 【補足】思考（thought）を除去するオプションで結果ごと消えた場合は、境界も無効になる。
  it('drops a boundary whose result is removed when stripping thoughts', () => {
    const messages = records();
    messages[1]!.message!.parts![0]!.thought = true;
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toEqual(['finish']);
    const restored = buildSessionHistoryFromConversation(
      { messages },
      { stripThoughtsFromHistory: true },
    );
    expect(restored.completedToolCallIds).toBeUndefined();
    expect(
      restored.apiHistory
        .flatMap((entry) => entry.parts ?? [])
        .some((part) => part.functionResponse?.id === 'finish'),
    ).toBe(false);
  });

  // 【補足】圧縮レコードが明示的に completedToolCallIds を持つ場合だけ復元する。存在しない ID や重複は除き、
  // 圧縮後履歴に該当する呼び出しが無ければ復元しない。
  it('restores only an explicitly preserved compression boundary', () => {
    const messages = records();
    const compressedHistory = buildApiHistoryFromConversation({ messages });
    const payload = {
      info: {
        originalTokenCount: 100,
        newTokenCount: 50,
        compressionStatus: CompressionStatus.COMPRESSED,
      },
      compressedHistory,
    };
    const compression: ChatRecord = {
      ...messages[2]!,
      uuid: 'compression',
      parentUuid: 'end',
      subtype: 'chat_compression',
      systemPayload: payload,
    };
    messages.push(compression);
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toBeUndefined();
    compression.systemPayload = {
      ...payload,
      completedToolCallIds: ['finish', 'missing', 'finish'],
    };
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toEqual(['finish']);
    compression.systemPayload = {
      ...payload,
      completedToolCallIds: ['finish'],
      compressedHistory: [{ role: 'model', parts: [{ text: 'summary' }] }],
    };
    expect(
      buildSessionHistoryFromConversation({ messages }).completedToolCallIds,
    ).toBeUndefined();
  });
});

// 【補足】ツールループを打ち切ったときに、実行されなかった呼び出しを記録する結果レコード（subtype: tool_loop_end）の扱い
// （【推測】ループ検出などでツール実行の周回を止めたケース）。
// 停止された呼び出しと ID が一致すれば正常終了（clean）扱い、そうでなければ中断されたプロンプトと判定される。
describe('tool loop end history metadata', () => {
  it.each([
    ['tool_loop_end', 'stopped-call', 'clean'],
    [undefined, 'stopped-call', 'interrupted_prompt'],
    ['tool_loop_end', 'another-call', 'interrupted_prompt'],
  ] as const)(
    'classifies a tool result with subtype %s and call %s as %s',
    (subtype, callId, expectedKind) => {
      const base = {
        sessionId: 'session',
        timestamp: '2026-11-10T00:00:00.000Z',
        cwd: '/workspace',
        version: 'test',
      };
      const messages: ChatRecord[] = [
        {
          ...base,
          uuid: 'prompt',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Read a file' }] },
        },
        {
          ...base,
          uuid: 'call',
          parentUuid: 'prompt',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              { functionCall: { id: 'stopped-call', name: 'read_file' } },
            ],
          },
        },
        {
          ...base,
          uuid: 'result',
          parentUuid: 'call',
          type: 'tool_result',
          subtype,
          toolCallResult: {
            callId,
            status: 'cancelled',
            executionStatus: 'not_started',
          },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'stopped-call',
                  name: 'read_file',
                  response: { error: 'Skipped after a tool loop' },
                },
              },
            ],
          },
        },
      ];
      const restored = buildSessionHistoryFromConversation({ messages });
      expect(restored.completedToolCallIds).toEqual(
        expectedKind === 'clean' ? ['stopped-call'] : undefined,
      );
      expect(JSON.stringify(restored.apiHistory)).toBe(
        JSON.stringify(messages.map((record) => record.message)),
      );
      expect(
        buildSessionRecoveryPlanFromApiHistory({
          sessionId: 'session',
          ...restored,
        }).kind,
      ).toBe(expectedKind);
    },
  );
});

// 【補足】履歴末尾に連続するシステム通知（サブエージェント完了などの task-notification）の件数を数える機能の検証。
// 再開時、まだターンが実行されていない「冷えた（cold）」通知は中断されたプロンプトとして扱わず取り除く必要がある。
// 見た目が同じでも、本物のユーザー入力かどうかはレコードの provenance（出所）と subtype で判定する。
describe('trailingSystemNotifications provenance signal', () => {
  const envelope =
    '<task-notification><task-id>agent-1</task-id>' +
    '<status>completed</status><summary>Agent "explore" completed.</summary>' +
    '</task-notification>';

  const base = {
    sessionId: 'session',
    timestamp: '2026-09-18T00:00:00.000Z',
    cwd: '/workspace',
    version: 'test',
  };

  let seq = 0;
  function userRecord(
    text: string,
    overrides: Partial<ChatRecord> = {},
  ): ChatRecord {
    seq += 1;
    return {
      ...base,
      uuid: `u${seq}`,
      parentUuid: null,
      type: 'user',
      provenance: 'real_user',
      message: { role: 'user', parts: [{ text }] },
      ...overrides,
    };
  }

  /** The stamp `createNotificationRecord` produces, verbatim. （`createNotificationRecord` が付ける印をそのまま再現したもの。） */
  function notificationRecord(text = envelope): ChatRecord {
    return userRecord(text, {
      subtype: 'notification',
      provenance: 'system',
    });
  }

  function modelRecord(text: string): ChatRecord {
    seq += 1;
    return {
      ...base,
      uuid: `m${seq}`,
      parentUuid: null,
      type: 'assistant',
      provenance: 'assistant_output',
      message: { role: 'model', parts: [{ text }] },
    };
  }

  /** The record `recordMemoryCatalogSnapshot` persists. （`recordMemoryCatalogSnapshot` が保存するレコード。） */
  function snapshotRecord(text: string): ChatRecord {
    seq += 1;
    return {
      ...base,
      uuid: `s${seq}`,
      parentUuid: null,
      type: 'system',
      subtype: 'memory_catalog_snapshot',
      message: {
        role: 'user',
        parts: [
          { text, partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true } },
        ],
      },
    };
  }

  it('reports 0 for a real user prompt even when its text is a bare envelope', () => {
    // The whole point of the signal: this record is shape-identical to a cold
    // notification, and only its `provenance: 'real_user'` says otherwise.
    // このシグナルの要点: このレコードは冷えた通知と形がまったく同じで、
    // `provenance: 'real_user'` だけがそうではないことを示している。
    const messages = [modelRecord('earlier answer'), userRecord(envelope)];
    expect(
      buildSessionHistoryFromConversation({ messages })
        .trailingSystemNotifications,
    ).toBe(0);
  });

  it('counts a consecutive trailing run of notification records', () => {
    const messages = [
      modelRecord('earlier answer'),
      notificationRecord(),
      notificationRecord(
        envelope.replace('explore', 'build').replace('agent-1', 'agent-2'),
      ),
    ];
    expect(
      buildSessionHistoryFromConversation({ messages })
        .trailingSystemNotifications,
    ).toBe(2);
  });

  it('stops the count at the first non-notification entry', () => {
    const messages = [
      notificationRecord(),
      modelRecord('earlier answer'),
      notificationRecord(),
    ];
    expect(
      buildSessionHistoryFromConversation({ messages })
        .trailingSystemNotifications,
    ).toBe(1);
  });

  it('does not count a cron record, which carries a user-authored prompt', () => {
    // `recordCronPrompt` goes through the same `createNotificationRecord`, so a
    // cron record carries the IDENTICAL `provenance: 'system'` — only
    // `subtype: 'cron'` separates it, and it carries a user-authored prompt the
    // shape predicate never trimmed. The subtype guard is what keeps it out.
    // `recordCronPrompt` も同じ `createNotificationRecord` を通るので、cron レコードはまったく同じ
    // `provenance: 'system'` を持つ ― 区別できるのは `subtype: 'cron'` だけで、しかもそれは形による判定では
    // 一度も取り除かれなかった、ユーザーが書いたプロンプトを運んでいる。subtype のチェックがそれを除外している。
    const messages = [
      userRecord('nightly digest', { subtype: 'cron', provenance: 'system' }),
    ];
    expect(
      buildSessionHistoryFromConversation({ messages })
        .trailingSystemNotifications,
    ).toBe(0);
  });

  // 【補足】provenance が無い（古い形式の）通知レコードは、安全側に倒して通知として数えない。
  it('does not count a notification stamp missing provenance', () => {
    const messages = [userRecord(envelope, { subtype: 'notification' })];
    expect(
      buildSessionHistoryFromConversation({ messages })
        .trailingSystemNotifications,
    ).toBe(0);
  });

  it('keeps the count aligned across a slash-command pop', () => {
    // The pop removes the trailing user entry; a stale flag would make the
    // notification behind it look like real input (or vice versa).
    // pop（コマンドの除外）で末尾の user エントリが取り除かれる。フラグがずれたままだと、
    // その後ろにある通知が本物の入力に見えてしまう（あるいはその逆になる）。
    const command = userRecord('/docs');
    const messages = [
      notificationRecord(),
      command,
      {
        ...base,
        uuid: 'cmd-out',
        parentUuid: command.uuid,
        type: 'system' as const,
        subtype: 'slash_command' as const,
        systemPayload: {
          phase: 'result' as const,
          rawCommand: '/docs',
          sentToModel: false,
          outputHistoryItems: [{ type: 'assistant', text: 'Done.' }],
        },
      },
    ];
    const built = buildSessionHistoryFromConversation({ messages });
    expect(built.apiHistory).toEqual([notificationRecord().message]);
    expect(built.trailingSystemNotifications).toBe(1);
  });

  it('keeps flags aligned when a replayed snapshot appends a tail entry', () => {
    // The snapshot tail is a model entry, so `appendAutoMemorySnapshot` pushes
    // a new user entry and the accumulator must allocate a flag slot for it.
    // `stripThoughtsFromHistory` re-pairs the flags by index, so a missing slot
    // shifts the cold notification's `true` onto the snapshot entry and the
    // notification tail counts as 0 instead of 1.
    //
    // 日本語
    // スナップショットの末尾が model エントリなので、`appendAutoMemorySnapshot` は新しい user エントリを追加し、
    // 蓄積処理（accumulator）はそのためのフラグ枠を確保しなければならない。
    // `stripThoughtsFromHistory` はインデックスでフラグを対応付け直すので、枠が欠けていると冷えた通知の `true` が
    // スナップショットのエントリにずれ、通知の末尾件数が 1 ではなく 0 になってしまう。
    const messages = [
      modelRecord('earlier answer'),
      snapshotRecord('catalog A'),
      notificationRecord(),
    ];
    const built = buildSessionHistoryFromConversation(
      { messages },
      { stripThoughtsFromHistory: true },
    );
    expect(built.apiHistory).toHaveLength(3);
    expect(built.trailingSystemNotifications).toBe(1);
  });

  // 【補足】圧縮後履歴のエントリには元のレコードが無い（出所が分からない）ので、通知としては数えない。
  it('reports 0 for compressed history, which has no source records', () => {
    const messages: ChatRecord[] = [
      {
        ...base,
        uuid: 'compression',
        parentUuid: null,
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: {
            originalTokenCount: 100,
            newTokenCount: 50,
            compressionStatus: CompressionStatus.COMPRESSED,
          },
          compressedHistory: [
            { role: 'user', parts: [{ text: envelope }] },
          ] as Content[],
        },
      },
    ];
    const built = buildSessionHistoryFromConversation({ messages });
    expect(built.apiHistory).toHaveLength(1);
    expect(built.trailingSystemNotifications).toBe(0);
  });

  it('makes recovery keep an envelope-shaped real prompt and trim a cold notification', () => {
    // End to end through the classifier: same shape, opposite verdicts,
    // decided only by the record's own stamp.
    // 分類処理（classifier）を通した端から端までの確認: 形は同じでも判定は正反対になり、
    // それはレコード自身の印（provenance）だけで決まる。
    const prefix = [modelRecord('earlier answer')];
    const real = buildSessionHistoryFromConversation({
      messages: [...prefix, userRecord(envelope)],
    });
    expect(
      detectTurnInterruption(
        real.apiHistory,
        real.completedToolCallIds,
        real.trailingSystemNotifications,
      ).kind,
    ).toBe('interrupted_prompt');

    const cold = buildSessionHistoryFromConversation({
      messages: [...prefix, notificationRecord()],
    });
    expect(
      detectTurnInterruption(
        cold.apiHistory,
        cold.completedToolCallIds,
        cold.trailingSystemNotifications,
      ).kind,
    ).toBe('none');
  });

  it('does not count a delivered notification turn entry (#12042 shape A)', () => {
    // `client.ts` stamps the record of a notification turn it actually sends
    // with `deliveredTurn: true`. The trim exists only for records persisted
    // BEFORE their turn ran; a delivered-but-unanswered entry is an
    // interrupted prompt, so it must stay classifiable.
    //
    // 日本語
    // `client.ts` は、実際に送信した通知ターンのレコードに `deliveredTurn: true` を付ける。
    // 末尾の取り除きは、ターンが実行される「前」に保存されたレコードのためだけに存在する。
    // 送信済みだが未回答のエントリは中断されたプロンプトなので、判定対象として残さなければならない。
    const messages = [
      modelRecord('earlier answer'),
      { ...notificationRecord(), deliveredTurn: true },
    ];
    expect(
      buildSessionHistoryFromConversation({ messages })
        .trailingSystemNotifications,
    ).toBe(0);
  });

  it('counts a cold record behind a delivered one only up to the delivered entry', () => {
    // A failed delivered turn leaves [cold, delivered] at the tail: the
    // trailing count is 0 (the last entry is delivered), so neither entry is
    // trimmed and both ride the Retry re-submission. The reverse order —
    // [delivered, cold], a new notification persisted after the turn failed —
    // counts 1 and trims only the genuinely cold tail entry.
    //
    // 日本語
    // 送信済みのターンが失敗すると、末尾に [冷えた通知, 送信済み] が残る: 最後のエントリが送信済みなので
    // 末尾件数は 0 となり、どちらも取り除かれず、両方とも再試行（Retry）の再送に乗る。逆順 ―
    // [送信済み, 冷えた通知]、つまりターン失敗後に新しい通知が保存された場合 ― は 1 と数え、
    // 本当に冷えた末尾のエントリだけを取り除く。
    const delivered = {
      ...notificationRecord(),
      deliveredTurn: true,
    };
    expect(
      buildSessionHistoryFromConversation({
        messages: [notificationRecord(), delivered],
      }).trailingSystemNotifications,
    ).toBe(0);
    expect(
      buildSessionHistoryFromConversation({
        messages: [delivered, notificationRecord()],
      }).trailingSystemNotifications,
    ).toBe(1);
  });
});

// 【補足】キャンセルされたプロンプトの識別（getLastApiPromptCancellation）の検証。
// 再開時に「直前のプロンプトはユーザーがキャンセルした」ことを UI に伝え、再送の確認などに使う。
// promptId はクライアント側の ID、daemonPromptId はデーモン（サーバー）側で各試行に振られる ID で、
// turn_result レコード（systemPayload.promptId はデーモン側 ID）と照合する。
// 自動で追加される末尾（Todo の停止ガード、タスク通知など）があっても識別が崩れないこと、
// 旧形式（cancelReason が無い）の記録では厳密な条件を満たすときだけ確認 ID（confirmationId）を提示することを確かめる。
describe('cancelled prompt identity with automatic tails', () => {
  const base = {
    sessionId: 'session',
    timestamp: '2026-10-14T00:00:00.000Z',
    cwd: '/workspace',
    version: 'test',
    parentUuid: null,
  };
  const input: ChatRecord = {
    ...base,
    uuid: 'input',
    type: 'user',
    promptId: 'client-1',
    daemonPromptId: 'daemon-1',
    message: { role: 'user', parts: [{ text: 'work' }] },
  };
  const cancelledResult = {
    promptId: 'daemon-1',
    state: 'cancelled' as const,
    cancelledAt: 0,
    cancelReason: 'user' as const,
    endedAt: 1,
  };
  const terminal: ChatRecord = {
    ...base,
    uuid: 'terminal',
    type: 'system',
    subtype: 'turn_result',
    promptId: input.promptId,
    systemPayload: cancelledResult,
  };
  const guard =
    '[Todo Stop Guard] 1 todo item(s) are still pending or in progress. Continue executing the current task now. Do not ask the user whether to continue. If progress requires user input, use the structured question or permission flow. If progress depends on external state, report the blocker explicitly.';
  // 【補足】ID の無い自動の末尾（停止ガードの文言・タスク通知）があっても、最後のプロンプトは client-1 のままで、
  // 最新の試行（daemon-2）のキャンセルとして識別される。その末尾に本物の新しい入力の ID を付けると、
  // キャンセル情報は無くなる（新しいプロンプトはキャンセルされていないため）。
  it.each([
    guard,
    '<task-notification><task-id>t</task-id><status>completed</status><summary>ready</summary></task-notification>',
  ])(
    'retains recorded cancellation through an untagged automatic tail (%s)',
    (text) => {
      const original = structuredClone(input.message!);
      markApiHistoryPrompt(original, input.promptId);
      const history: Content[] = [
        original,
        { role: 'user', parts: [{ text }] },
      ];
      const records: ChatRecord[] = [
        input,
        {
          ...base,
          uuid: 'attempt',
          type: 'system',
          subtype: 'turn_attempt',
          promptId: input.promptId,
          daemonPromptId: 'daemon-2',
        },
        {
          ...terminal,
          systemPayload: { ...cancelledResult, promptId: 'daemon-2' },
        },
      ];
      expect(getLastApiHistoryPromptId(history)).toBe('client-1');
      expect(getLastApiPromptCancellation(history, records)).toEqual({
        reason: 'user',
        promptId: 'daemon-2',
      });
      markApiHistoryPrompt(history[1]!, 'real-newer-input');
      records.push({
        ...input,
        uuid: 'newer',
        promptId: 'real-newer-input',
        daemonPromptId: 'daemon-3',
      });
      expect(getLastApiHistoryPromptId(history)).toBe('real-newer-input');
      expect(getLastApiPromptCancellation(history, records)).toBeUndefined();
    },
  );
  // 【補足】ID の無い新しい内容は、記録済みのプロンプト所有者を置き換えられない。
  it('unidentified newer content cannot replace recorded ownership', () => {
    const original = structuredClone(input.message!);
    markApiHistoryPrompt(original, input.promptId);
    const history: Content[] = [
      original,
      { role: 'user', parts: [{ text: 'new real input' }] },
    ];
    expect(getLastApiHistoryPromptId(history)).toBe('client-1');
    expect(getLastApiPromptCancellation(history, [input, terminal])).toEqual({
      reason: 'user',
      promptId: 'daemon-1',
    });
  });
  // 【補足】通知件数として 0 が渡されても、通知テキストが新しいプロンプトとして ID を持つことはない。
  // 旧形式（cancelReason 無し）の結果なので理由は 'unknown' となり、確認 ID（レコードの uuid）が提示される。
  it('zero notification count does not create prompt identity', () => {
    const original = structuredClone(input.message!);
    markApiHistoryPrompt(original, input.promptId);
    const history: Content[] = [
      original,
      {
        role: 'user',
        parts: [{ text: '<task-notification>ready</task-notification>' }],
      },
    ];
    const legacy = {
      ...terminal,
      promptId: undefined,
      systemPayload: { ...cancelledResult, cancelReason: undefined },
    };
    expect(getLastApiHistoryPromptId(history, 0)).toBe('client-1');
    expect(getLastApiPromptCancellation(history, [input, legacy], 0)).toEqual({
      reason: 'unknown',
      promptId: 'daemon-1',
      confirmationId: 'terminal',
    });
  });
  it('never hands a record-derived rewind key back as a transport prompt id', () => {
    const original = structuredClone(input.message!);
    markApiHistoryPrompt(original, input.promptId);
    const legacyEntry: Content = {
      role: 'user',
      parts: [{ text: 'resumed legacy turn' }],
    };
    markApiHistoryPrompt(legacyEntry, 'legacy-record:uuid-9');
    // Session binds this to responseCapture.turnId on a continue, so a
    // synthesized key would collide with the legacy entry it came from.
    // セッションは continue 時にこの値を responseCapture.turnId に結び付けるので、
    // 合成したキーを返すと、それを生んだ旧形式のエントリと衝突してしまう。
    // 【補足】そのため 'legacy-record:' キーはスキップされ、それしか無ければ undefined になる。
    expect(getLastApiHistoryPromptId([original, legacyEntry])).toBe('client-1');
    expect(getLastApiHistoryPromptId([legacyEntry])).toBeUndefined();
  });
  // 【補足】旧形式の確認を提示してはいけないケースの列挙:
  //   user = 理由が明示されている（確認不要）/ malformed = 終了時刻が無い壊れた記録 /
  //   duplicate-owner・duplicate-result = 同じプロンプトや結果が重複して曖昧 /
  //   wrong-daemon = デーモン側 ID が一致しない / duplicate-uuid = 同じデーモン ID に別の結果がある
  it.each([
    'user',
    'malformed',
    'duplicate-owner',
    'duplicate-result',
    'wrong-daemon',
    'duplicate-uuid',
  ])('does not offer legacy confirmation for %s records', (kind) => {
    const legacy: ChatRecord = {
      ...terminal,
      systemPayload: { ...cancelledResult, cancelReason: undefined },
    };
    const records = [input, legacy];
    if (kind === 'user') legacy.systemPayload = cancelledResult;
    if (kind === 'malformed') {
      legacy.systemPayload = {
        ...cancelledResult,
        cancelReason: undefined,
        endedAt: undefined,
      } as unknown as ChatRecord['systemPayload'];
    }
    if (kind === 'duplicate-owner')
      records.unshift({ ...input, uuid: 'duplicate' });
    if (kind === 'duplicate-result')
      records.push({ ...legacy, uuid: 'duplicate' });
    if (kind === 'wrong-daemon') {
      legacy.systemPayload = {
        ...cancelledResult,
        cancelReason: undefined,
        promptId: 'different-daemon',
      };
    }
    if (kind === 'duplicate-uuid') {
      records.push({
        ...legacy,
        promptId: 'other-client',
        systemPayload: {
          promptId: 'daemon-1',
          state: 'completed',
          endedAt: 3,
        },
      });
    }
    const history = buildApiHistoryFromConversation({ messages: [input] });
    expect(
      getLastApiPromptCancellation(history, records)?.confirmationId,
    ).toBeUndefined();
  });
  // 【補足】ローカルコマンドの完了記録は確認を妨げないが、その後に所有者の無いユーザーキャンセルがあれば、
  // 古い境界の確認は提示しない（どちらのキャンセルか分からないため）。
  it('does not confirm an old legacy boundary after a later unowned user cancellation', () => {
    const legacy: ChatRecord = {
      ...terminal,
      systemPayload: { ...cancelledResult, cancelReason: undefined },
    };
    const history = buildApiHistoryFromConversation({ messages: [input] });
    const records = [
      input,
      legacy,
      {
        ...terminal,
        uuid: 'local-completed',
        promptId: undefined,
        systemPayload: {
          promptId: 'local-command',
          state: 'completed' as const,
          endedAt: 3,
        },
      },
    ];
    expect(getLastApiPromptCancellation(history, records)?.confirmationId).toBe(
      'terminal',
    );
    records.push({
      ...terminal,
      uuid: 'later-user-cancel',
      promptId: undefined,
      systemPayload: {
        ...cancelledResult,
        promptId: 'unowned-new-daemon',
        endedAt: 4,
      },
    });
    expect(
      getLastApiPromptCancellation(history, records)?.confirmationId,
    ).toBeUndefined();
  });

  // 【補足】新しい試行（turn_attempt）が始まると古い確認は無効になり、その試行がキャンセルされると
  // 新しい終了レコードの uuid が確認 ID として提示される。
  it('offers a different confirmation after a new cancelled attempt', () => {
    const legacy: ChatRecord = {
      ...terminal,
      systemPayload: { ...cancelledResult, cancelReason: undefined },
    };
    const history = buildApiHistoryFromConversation({ messages: [input] });
    const records = [input, legacy];
    expect(getLastApiPromptCancellation(history, records)?.confirmationId).toBe(
      'terminal',
    );
    records.push({
      ...input,
      type: 'system',
      subtype: 'turn_attempt',
      uuid: 'attempt',
      daemonPromptId: 'daemon-2',
      message: undefined,
    });
    expect(getLastApiPromptCancellation(history, records)).toBeUndefined();
    records.push({
      ...legacy,
      uuid: 'new-terminal',
      systemPayload: {
        ...cancelledResult,
        cancelReason: undefined,
        promptId: 'daemon-2',
      },
    });
    expect(getLastApiPromptCancellation(history, records)?.confirmationId).toBe(
      'new-terminal',
    );
  });
  // 【補足】同じターンのエントリが圧縮後履歴に複数ある（promptIds が同じ ID を 2 つ持つ）場合でも、
  // キャンセル情報が正しく識別される。
  it('keeps cancellation through compression with several entries for the same turn', () => {
    const compression: ChatRecord = {
      ...base,
      uuid: 'compression',
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        compressedHistory: [
          input.message!,
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'read-1',
                  name: 'read_file',
                  response: { output: 'contents' },
                },
              },
            ],
          },
        ],
        promptIds: [input.promptId!, input.promptId!],
        info: {
          originalTokenCount: 100,
          newTokenCount: 20,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
      },
    };
    const records = [input, compression, terminal];
    const history = buildApiHistoryFromConversation({ messages: records });
    expect(getLastApiPromptCancellation(history, records)).toEqual({
      reason: 'user',
      promptId: 'daemon-1',
    });
  });
});

// 【補足】Code Mode（モデルがスクリプトを書き、その中から内部的にツールを呼ぶ実行方式）の内部ツール結果は、
// トランスクリプトには記録されるが、モデル向け履歴には入れない（外側の exec の結果だけを入れる）ことを検証する。
// 入れてしまうと、対応する functionCall が無い functionResponse になり API エラーの原因になる。
describe('internal Code Mode tool results', () => {
  it('keeps the internal functionResponse out of model history', () => {
    const base = {
      sessionId: 'session',
      timestamp: '2026-10-07T00:00:00.000Z',
      cwd: '/workspace',
      version: 'test',
    };
    const messages: ChatRecord[] = [
      {
        ...base,
        uuid: 'call',
        parentUuid: null,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ functionCall: { id: 'outer', name: 'exec' } }],
        },
      },
      {
        ...base,
        uuid: 'nested',
        parentUuid: 'call',
        type: 'tool_result',
        subtype: 'code_mode_tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'nested',
                name: 'write_file',
                response: { output: 'internal' },
              },
            },
          ],
        },
      },
      {
        ...base,
        uuid: 'result',
        parentUuid: 'nested',
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'outer',
                name: 'exec',
                response: { output: 'script finished' },
              },
            },
          ],
        },
      },
    ];

    const parts = buildApiHistoryFromConversation({ messages }).flatMap(
      (entry) => entry.parts ?? [],
    );

    expect(parts.some((part) => part.functionResponse?.id === 'outer')).toBe(
      true,
    );
    expect(parts.some((part) => part.functionResponse?.id === 'nested')).toBe(
      false,
    );
  });
});

// 【補足】findApiHistoryPromptIndex（プロンプト ID から履歴中のプロンプトの位置を探す。巻き戻しで使う）の検証。
// 同じ ID がツール結果や model 応答にも付いている場合に、正しくプロンプト本体を指せるかを確認する。
describe('prompt resolution across tool-loop continuations', () => {
  const prompt = (text: string): Content => ({
    role: 'user',
    parts: [{ text }],
  });
  const continuation = (): Content => ({
    role: 'user',
    parts: [
      {
        functionResponse: {
          id: 'call-1',
          name: 'read_file',
          response: { output: 'contents' },
        },
      },
    ],
  });

  it('resolves the prompt entry when its continuation carries the same id', () => {
    // Cancelling between tool-loop laps pushes the continuation into history
    // stamped with the turn's own id, so the mark alone matches twice.
    // ツールループの周回の合間にキャンセルすると、継続（ツール結果）がそのターン自身の ID 付きで履歴に入るため、
    // 印（ID）だけでは 2 か所に一致してしまう。
    // 【補足】プロンプト本体（テキストの user エントリ）の位置 0 を返すことを確認している。
    const userPrompt = prompt('hello');
    const toolLap = continuation();
    markApiHistoryPrompt(userPrompt, 'session########1');
    markApiHistoryPrompt(toolLap, 'session########1');
    const modelReply: Content = { role: 'model', parts: [{ text: 'reply' }] };
    markApiHistoryPrompt(modelReply, 'session########1');
    const history = [userPrompt, modelReply, toolLap];

    expect(findApiHistoryPromptIndex(history, 'session########1')).toBe(0);
  });

  // 【補足】圧縮で残した末尾（retained tail）の model エントリに ID が付いていても、それはプロンプトではないので
  // 起動時コンテキスト以降の探索では見つからない（-1）。ID 自体はエントリに残っている。
  it('refuses a retained model owner as a rewind prompt after compaction', async () => {
    const history = await composePostCompactHistory(
      [],
      '<state_snapshot>Earlier work.</state_snapshot>',
    );
    history.push(
      { role: 'user', parts: [{ text: RETAINED_COMPACTION_TAIL_REMINDER }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        ],
      },
      continuation(),
    );
    markApiHistoryPrompt(history[3]!, 'session########1');
    const prefix = getStartupContextLength(history, {
      includeCompressed: true,
    });
    expect(prefix).toBe(3);
    expect(findApiHistoryPromptIndex(history, 'session########1', prefix)).toBe(
      -1,
    );
    expect(getApiHistoryPromptId(history[3]!)).toBe('session########1');
  });

  // 【補足】2 つのプロンプト本体が同じ ID を持つ場合は曖昧なので -1（見つからない）を返す。
  it('still refuses two prompt entries sharing one id', () => {
    const history = [prompt('hello'), prompt('hello again')];
    markApiHistoryPrompt(history[0]!, 'session########1');
    markApiHistoryPrompt(history[1]!, 'session########1');

    expect(findApiHistoryPromptIndex(history, 'session########1')).toBe(-1);
  });
});
