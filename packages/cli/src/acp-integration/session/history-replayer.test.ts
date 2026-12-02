/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Deliberately NOT mocked: `writeStderrLineSafe` is the thing under test in
// "survives a broken stderr" below, and a mocked stand-in would re-implement the
// very try/catch it is supposed to prove exists. Tests that trigger a stderr
// line spy on `process.stderr.write` instead.
//
// 日本語
// 意図的にモックしていない: `writeStderrLineSafe` は下の「壊れた stderr でも生き残る」テストの検証対象そのもので、
// モックの代役を置くと、存在を証明したいはずの try/catch を代役側で再実装することになってしまう。
// stderr への出力を発生させるテストは、代わりに `process.stderr.write` を spy する。

// 【補足】このファイルの役割: HistoryReplayer（./history-replayer.ts）の単体テスト。
// HistoryReplayer は保存済みの会話記録（ChatRecord[]、JSONL トランスクリプト）を ACP の SessionUpdate 列へ
// 変換してクライアントへ再送（replay）する。セッション読み込み（Session.ts / acpAgent.ts）、
// ページ再生（history-replay-page.ts）、会話エクスポートから使われる。
// ここでは ctx.sendUpdate をモックし、記録の種類ごとに送られる更新を検証する:
//   - ユーザー / アシスタント（本文・思考）/ ツール呼び出し / ツール結果 / システム記録（Goal、使用量、
//     UI テレメトリなど）の変換結果と `_meta`（timestamp・qwenTranscript.sourceRecordIds・segmentId 等）
//   - 結果の無い（dangling）ツール呼び出しを最後に failed で閉じる処理
//   - setActiveRecordId（どの記録を再生中か）を送信と同期して更新すること
//   - TodoWrite → plan、サブエージェント、ページ間の状態引き継ぎなど
import {
  HistoryReplayer,
  MISSING_TOOL_RESULT_MESSAGE,
} from './history-replayer.js';
import {
  collectHistoryReplayUpdates,
  createReplayCumulativeUsage,
} from './history-replay-page.js';
import type { SessionContext } from './types.js';
import { ApprovalMode, ChatRecordingService } from '@qwen-code/qwen-code-core';
import type {
  Config,
  ChatRecord,
  HistoryGap,
  ToolRegistry,
  ToolResultDisplay,
  TodoResultDisplay,
} from '@qwen-code/qwen-code-core';

describe('HistoryReplayer', () => {
  let mockContext: SessionContext;
  let sendUpdateSpy: ReturnType<typeof vi.fn>;
  let setActiveRecordIdSpy: ReturnType<typeof vi.fn>;
  let sentUpdateContexts: Array<{
    activeRecordId: string | null;
    activeRecordTimestamp: string | undefined;
  }>;
  let replayer: HistoryReplayer;

  // 【補足】setActiveRecordId のモックは「現在再生中の記録 ID・時刻」をクロージャ変数に保存し、
  // sendUpdate のモックは送信時点のその値を sentUpdateContexts に記録する。これにより
  // 「各更新がどの記録の再生中に送られたか」を後から検証できる（実際のコンテキスト側は、
  // この値を使って送信中の更新を元記録へ紐付ける）。
  beforeEach(() => {
    let activeRecordId: string | null = null;
    let activeRecordTimestamp: string | undefined;
    sentUpdateContexts = [];
    sendUpdateSpy = vi.fn().mockResolvedValue(undefined);
    setActiveRecordIdSpy = vi.fn((id: string | null, timestamp?: string) => {
      activeRecordId = id;
      activeRecordTimestamp = timestamp;
    });
    const mockToolRegistry = {
      getTool: vi.fn().mockReturnValue(null),
    } as unknown as ToolRegistry;

    mockContext = {
      sessionId: 'test-session-id',
      config: {
        getToolRegistry: () => mockToolRegistry,
      } as unknown as Config,
      sendUpdate: vi.fn(async (update) => {
        sentUpdateContexts.push({ activeRecordId, activeRecordTimestamp });
        await sendUpdateSpy(update);
      }),
      setActiveRecordId: setActiveRecordIdSpy,
    } as unknown as SessionContext;

    replayer = new HistoryReplayer(mockContext);
  });

  // 【補足】期待値を組み立てるヘルパー群。
  // - replayMeta: 再生された更新に付く標準の `_meta`（エポックミリ秒の timestamp と、元記録 ID の
  //   qwenTranscript.sourceRecordIds）。extra で追加キーを足せる。
  // - replayTextMeta: テキスト系チャンク用。1 記録内の何番目のパーツかを segmentId（`<uuid>:<n>`）で持つ。
  // - sentUpdates: sendUpdate に渡された全更新を配列で取り出す。
  const toEpochMs = (ts: string) => new Date(ts).getTime();
  const replayMeta = (
    record: ChatRecord,
    extra: Record<string, unknown> = {},
  ) => ({
    ...extra,
    timestamp: toEpochMs(record.timestamp),
    qwenTranscript: { sourceRecordIds: [record.uuid] },
  });
  const replayTextMeta = (
    record: ChatRecord,
    segmentOrdinal = 0,
    extra: Record<string, unknown> = {},
  ) => ({
    ...replayMeta(record, extra),
    qwenTranscript: {
      sourceRecordIds: [record.uuid],
      segmentId: `${record.uuid}:${segmentOrdinal}`,
    },
  });
  const sentUpdates = () =>
    sendUpdateSpy.mock.calls.map(
      (call: unknown[]) => call[0] as Record<string, unknown>,
    );

  // 【補足】テスト用 ChatRecord の生成ヘルパー。user → assistant → tool_result の親子関係（parentUuid）を持つ。
  // tool_result の toolCallResult.callId は 'call-123' 固定、hasError で失敗結果にできる。
  const createUserRecord = (text: string): ChatRecord => ({
    uuid: 'user-uuid',
    parentUuid: null,
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'user',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: [{ text }],
    },
  });

  const createAssistantRecord = (
    text: string,
    thought = false,
  ): ChatRecord => ({
    uuid: 'assistant-uuid',
    parentUuid: 'user-uuid',
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'assistant',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'model',
      parts: [{ text, thought }],
    },
  });

  const createToolResultRecord = (
    toolName: string,
    resultDisplay?: ToolResultDisplay,
    hasError = false,
  ): ChatRecord => ({
    uuid: 'tool-uuid',
    parentUuid: 'assistant-uuid',
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'tool_result',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: toolName,
            response: { result: 'ok' },
          },
        },
      ],
    },
    toolCallResult: {
      callId: 'call-123',
      responseParts: [],
      resultDisplay,
      error: hasError ? new Error('Tool failed') : undefined,
      errorType: undefined,
    },
  });

  // 【補足】基本動作: 空配列なら何も送らない、記録の順序どおりに送る。
  describe('replay', () => {
    it('should replay empty records array', async () => {
      await replayer.replay([]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('should replay records in order', async () => {
      const records = [
        createUserRecord('Hello'),
        createAssistantRecord('Hi there'),
      ];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy.mock.calls[0][0].sessionUpdate).toBe(
        'user_message_chunk',
      );
      expect(sendUpdateSpy.mock.calls[1][0].sessionUpdate).toBe(
        'agent_message_chunk',
      );
    });
  });

  // 【補足】ユーザー記録 → user_message_chunk。message の無い記録は飛ばす。
  // ツール実行中に割り込んだユーザー発話（subtype: 'mid_turn_user_message'）は、モデル向けに付けた
  // 定型の前置き付き本文ではなく、systemPayload.displayText（ユーザーが実際に打った文）で再生し、
  // source: 'mid_turn_message_injected' と独立メッセージ扱いのフラグを付ける。
  describe('user message replay', () => {
    it('should emit user_message_chunk for user records', async () => {
      const record = createUserRecord('Hello, world!');
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Hello, world!' },
        _meta: replayTextMeta(record),
      });
    });

    it('should skip user records without message', async () => {
      const record: ChatRecord = {
        ...createUserRecord('test'),
        message: undefined,
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('should replay mid-turn user messages using display text', async () => {
      const record: ChatRecord = {
        ...createUserRecord(
          '\n[User message received during tool execution]: save logs',
        ),
        subtype: 'mid_turn_user_message',
        systemPayload: { displayText: 'save logs' },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'save logs' },
        _meta: replayTextMeta(record, 0, {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        }),
      });
    });
  });

  // 【補足】アシスタント記録 → パーツごとに agent_message_chunk / agent_thought_chunk（thought: true のとき）。
  // 複数パーツの記録では segmentId の通し番号 0,1,2 で順序と出所を区別する。
  describe('assistant message replay', () => {
    it('should emit agent_message_chunk for assistant records', async () => {
      const record = createAssistantRecord('I can help with that.');
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'I can help with that.' },
        _meta: replayTextMeta(record),
      });
    });

    it('should emit agent_thought_chunk for thought parts', async () => {
      const record = createAssistantRecord('Thinking about this...', true);
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Thinking about this...' },
        _meta: replayTextMeta(record),
      });
    });

    it('should handle assistant records with multiple parts', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord('First'),
        message: {
          role: 'model',
          parts: [
            { text: 'First part' },
            { text: 'Second part', thought: true },
            { text: 'Third part' },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      expect(sendUpdateSpy.mock.calls[0][0]).toEqual({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'First part' },
        _meta: replayTextMeta(record, 0),
      });
      expect(sendUpdateSpy.mock.calls[1][0]).toEqual({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Second part' },
        _meta: replayTextMeta(record, 1),
      });
      expect(sendUpdateSpy.mock.calls[2][0]).toEqual({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Third part' },
        _meta: replayTextMeta(record, 2),
      });
    });
  });

  // 【補足】functionCall パーツ → tool_call（in_progress）。結果記録が無ければ再生の最後に failed で閉じる。
  describe('function call replay', () => {
    // 【補足】functionCall に id が無い場合、再生側が `qwen-replay-tool:<記録uuid>:<パーツ番号>` 形式の
    // 決定的な ID を合成する（同じ記録を何度再生しても同じ ID になる）ことも 2 通目で確認している。
    it('should emit tool_call for function call parts', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: { path: '/test.ts' },
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          status: 'in_progress',
          title: 'read_file',
          rawInput: { path: '/test.ts' },
          _meta: replayMeta(record, {
            toolName: 'read_file',
            // #4175 F4 prereq — ToolCallEmitter now stamps provenance
            // on every tool_call / tool_call_update event so the UI can
            // dispatch on builtin / mcp / subagent without string-
            // matching toolName.
            // #4175 F4 の前提作業 — ToolCallEmitter はすべての tool_call / tool_call_update イベントに
            // provenance を刻印するようになったので、UI は toolName の文字列照合なしに
            // builtin / mcp / subagent で振り分けられる。
            provenance: 'builtin',
          }),
        }),
      );
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          toolCallId: 'qwen-replay-tool:assistant-uuid:0',
          status: 'failed',
        }),
      );
    });

    it('should use function call id as callId when available', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'custom-call-id',
                name: 'read_file',
                args: {},
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'custom-call-id',
        }),
      );
    });

    // 【補足】結果の無い呼び出しを閉じる failed 更新には MISSING_TOOL_RESULT_MESSAGE が入り、元の呼び出し記録の
    // 時刻が付く。さらにその終端更新は、元記録を「再生中の記録」に設定した状態で送られること
    // （sentUpdateContexts[1]）を確認する。
    it('should fail dangling function calls after replay completes', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call_update',
      ]);
      expect(updates[1]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-missing',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: MISSING_TOOL_RESULT_MESSAGE,
            },
          },
        ],
        _meta: {
          toolName: 'run_shell_command',
          provenance: 'builtin',
          timestamp: toEpochMs(record.timestamp),
        },
      });
      expect(setActiveRecordIdSpy).toHaveBeenCalledWith(
        record.uuid,
        record.timestamp,
      );
      expect(sentUpdateContexts[1]).toEqual({
        activeRecordId: record.uuid,
        activeRecordTimestamp: record.timestamp,
      });
    });

    // 【補足】skipFinalizeCallIds に含まれる呼び出し（復元可能な未回答 ask_user_question）は failed で閉じない。
    it('does not fail a skipped ask_user_question dangling call', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-auq',
                name: 'ask_user_question',
                args: {},
              },
            },
          ],
        },
      };

      await replayer.replay([record], undefined, {
        skipFinalizeCallIds: new Set(['call-auq']),
      });

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
      ]);
    });

    // 【補足】finalizeDangling: false なら閉じずに残し、getPendingToolCalls() で未完了として参照できる。
    it('keeps a dangling call in flight when finalizeDangling is false', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-inflight',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };

      await replayer.replay([record], undefined, { finalizeDangling: false });

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
      ]);
      expect(replayer.getPendingToolCalls()).toEqual([
        expect.objectContaining({ callId: 'call-inflight' }),
      ]);
    });

    // 【補足】ページ単位の再生 replayPage(): 1 ページ目で閉じなかった呼び出しを pendingToolCalls として返し、
    // 最終ページにそれを渡して finalizeDangling: true にすると、そこで failed として閉じる。
    // 閉じる更新は元の呼び出し記録の ID・時刻を「再生中の記録」として送られる。
    it('should carry dangling function calls across replay pages', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };

      const firstPage = await replayer.replayPage([record], {
        finalizeDangling: false,
      });
      expect(firstPage.pendingToolCalls).toEqual([
        {
          callId: 'call-missing',
          toolName: 'run_shell_command',
          recordId: record.uuid,
          timestamp: record.timestamp,
        },
      ]);
      expect(sentUpdates().map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
      ]);

      sendUpdateSpy.mockClear();
      sentUpdateContexts = [];
      const lastPage = await replayer.replayPage([], {
        pendingToolCalls: firstPage.pendingToolCalls,
        finalizeDangling: true,
      });

      expect(lastPage.pendingToolCalls).toEqual([]);
      expect(sentUpdates().map((update) => update['sessionUpdate'])).toEqual([
        'tool_call_update',
      ]);
      expect(sentUpdates()[0]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-missing',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: MISSING_TOOL_RESULT_MESSAGE,
            },
          },
        ],
        _meta: {
          toolName: 'run_shell_command',
          provenance: 'builtin',
          timestamp: toEpochMs(record.timestamp),
        },
      });
      expect(sentUpdateContexts[0]).toEqual({
        activeRecordId: record.uuid,
        activeRecordTimestamp: record.timestamp,
      });
    });

    // 【補足】呼び出しと結果がページをまたいでも、引き継いだ pendingToolCalls で対応付けて completed にする。
    it('should match a pending function call with its result on the next page', async () => {
      const callRecord: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-123',
                name: 'read_file',
                args: { path: '/test.ts' },
              },
            },
          ],
        },
      };
      const firstPage = await replayer.replayPage([callRecord], {
        finalizeDangling: false,
      });

      sendUpdateSpy.mockClear();
      const resultRecord = createToolResultRecord(
        'read_file',
        'File contents here',
      );
      const secondPage = await replayer.replayPage([resultRecord], {
        pendingToolCalls: firstPage.pendingToolCalls,
        finalizeDangling: true,
      });

      expect(secondPage.pendingToolCalls).toEqual([]);
      expect(sentUpdates()).toHaveLength(1);
      expect(sentUpdates()[0]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-123',
        status: 'completed',
      });
    });

    // 【補足】ページ途中で送信が失敗して例外になっても、それまでに開始した呼び出しは getPendingToolCalls()
    // から取得できる（呼び出し元が後始末や再試行に使えるように）。
    it('should expose pending function calls when replayPage throws mid-page', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-started-before-error',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
            { text: 'this send fails' },
          ],
        },
      };
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (update['sessionUpdate'] === 'agent_message_chunk') {
            throw new Error('replay failed');
          }
        },
      );

      await expect(
        replayer.replayPage([record], { finalizeDangling: false }),
      ).rejects.toThrow('replay failed');

      expect(replayer.getPendingToolCalls()).toEqual([
        {
          callId: 'call-started-before-error',
          toolName: 'run_shell_command',
          recordId: record.uuid,
          timestamp: record.timestamp,
        },
      ]);
    });

    // 【補足】ID 無しの呼び出し（合成 ID）と、明示 ID 'call-123' を持つ結果記録を推測で結び付けない。
    // 結果は call-123 の completed として送り、合成 ID の呼び出しは結果無しとして failed で閉じる。
    // 誤った対応付けで別の呼び出しの結果を表示するより、安全側に倒す設計。
    it('should not guess correlation between synthesized and explicit call ids', async () => {
      const records: ChatRecord[] = [
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'File contents here'),
      ];

      await replayer.replay(records);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call_update',
        'tool_call_update',
      ]);
      expect(updates[1]).toMatchObject({
        toolCallId: 'call-123',
        status: 'completed',
      });
      expect(updates[2]).toMatchObject({
        toolCallId: 'qwen-replay-tool:assistant-uuid:0',
        status: 'failed',
      });
    });

    // 【補足】以下 3 つはエラー処理の検証。再生中に送信エラーが起きても、
    //   (1) 先に未完了の呼び出しを failed で閉じてから元のエラーを再スローする
    //   (2) 閉じる処理の 1 件目が失敗しても、残りの未完了呼び出しも閉じ続ける（その後エラーを投げる）
    //   (3) 再生エラーと後始末エラーの両方があれば AggregateError（複数例外をまとめる組み込みエラー）にする
    // クライアント側にツールカードが「実行中」のまま残ることを可能な限り防ぐため。
    it('should fail dangling calls before rethrowing replay errors', async () => {
      const danglingRecord: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };
      const failingRecord = createUserRecord('this send fails');
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (update['sessionUpdate'] === 'user_message_chunk') {
            throw new Error('replay failed');
          }
        },
      );

      await expect(
        replayer.replay([danglingRecord, failingRecord]),
      ).rejects.toThrow('replay failed');

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'user_message_chunk',
        'tool_call_update',
      ]);
      expect(updates[2]).toMatchObject({
        toolCallId: 'call-missing',
        status: 'failed',
      });
    });

    it('should throw dangling errors and continue failing later dangling calls', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-a',
                name: 'read_file',
                args: { path: 'a.ts' },
              },
            },
            {
              functionCall: {
                id: 'call-b',
                name: 'read_file',
                args: { path: 'b.ts' },
              },
            },
          ],
        },
      };
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (
            update['sessionUpdate'] === 'tool_call_update' &&
            update['toolCallId'] === 'call-a'
          ) {
            throw new Error('first synthetic failure failed');
          }
        },
      );

      await expect(replayer.replay([record])).rejects.toThrow(
        'first synthetic failure failed',
      );

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call',
        'tool_call_update',
        'tool_call_update',
      ]);
      expect(updates[2]).toMatchObject({
        toolCallId: 'call-a',
        status: 'failed',
      });
      expect(updates[3]).toMatchObject({
        toolCallId: 'call-b',
        status: 'failed',
      });
    });

    it('should aggregate replay and dangling cleanup errors', async () => {
      const danglingRecord: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };
      const failingRecord = createUserRecord('this send fails');
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (update['sessionUpdate'] === 'user_message_chunk') {
            throw new Error('replay failed');
          }
          if (update['sessionUpdate'] === 'tool_call_update') {
            throw new Error('dangling cleanup failed');
          }
        },
      );

      let caughtError: unknown;
      try {
        await replayer.replay([danglingRecord, failingRecord]);
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(AggregateError);
      expect((caughtError as AggregateError).message).toBe(
        'Replay and dangling-cleanup both failed',
      );
      expect(
        (caughtError as AggregateError).errors.map((error) =>
          error instanceof Error ? error.message : String(error),
        ),
      ).toEqual(['replay failed', 'dangling cleanup failed']);
    });

    // 【補足】結果記録がある呼び出しは completed になり、failed の後始末は行われない。
    // 次のテストは、結果あり・結果なしが混在するとき、結果なしの方だけを failed にすることを確認する。
    it('should not fail function calls that have matching tool results', async () => {
      const records: ChatRecord[] = [
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-123',
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'File contents here'),
      ];

      await replayer.replay(records);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call_update',
      ]);
      expect(updates[1]).toMatchObject({
        toolCallId: 'call-123',
        status: 'completed',
      });
    });

    it('should only fail dangling calls when matched and dangling calls are mixed', async () => {
      const records: ChatRecord[] = [
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-123',
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
              {
                functionCall: {
                  id: 'call-missing',
                  name: 'run_shell_command',
                  args: { command: 'sleep 10' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'File contents here'),
      ];

      await replayer.replay(records);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call',
        'tool_call_update',
        'tool_call_update',
      ]);
      expect(updates[2]).toMatchObject({
        toolCallId: 'call-123',
        status: 'completed',
      });
      expect(updates[3]).toMatchObject({
        toolCallId: 'call-missing',
        status: 'failed',
      });
    });

    // 【補足】TodoWrite は開始フレームを送らない（plan で表現する）ので、未完了呼び出しとしても追跡しない。
    // 追跡すると、結果が無いときに表示されていないカードへ failed を送ってしまう。
    it('should not track skipped TodoWrite starts as dangling tool calls', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'todo-call',
                name: 'todo_write',
                args: { todos: [] },
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });
  });

  // 【補足】tool_result 記録 → tool_call_update（completed / failed）。TodoWrite の結果は plan に変換する。
  // callId は toolCallResult.callId → functionResponse.id → 合成 ID の順で決める。
  describe('tool result replay', () => {
    it('should emit tool_call_update for tool result records', async () => {
      const record = createToolResultRecord('read_file', 'File contents here');
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-123',
        status: 'completed',
        content: [
          {
            type: 'content',
            // Content comes from functionResponse.response (stringified)
            // content は functionResponse.response を文字列化したものから作られる
            content: { type: 'text', text: '{"result":"ok"}' },
          },
        ],
        // resultDisplay is included as rawOutput
        // resultDisplay は rawOutput として含まれる
        rawOutput: 'File contents here',
        _meta: replayMeta(record, {
          toolName: 'read_file',
          // #4175 F4 prereq — provenance stamped on update events too.
          // #4175 F4 の前提作業 — 更新イベントにも provenance が刻印される。
          provenance: 'builtin',
        }),
      });
    });

    // 【補足】ビジョンブリッジ（画像を外部ビジョンモデルへ送って文字起こし）の開示文は、履歴再生でも
    // content の先頭に残す（ライブ時の ToolCallEmitter と同じ表示を再現する）。
    it('preserves vision bridge disclosures on replay', async () => {
      const resultDisplay = {
        type: 'vision_bridge_notice' as const,
        summary: 'Transcribed PDF pages 1-2',
        notice: 'Converted 2 images via qwen3-vl-plus.',
      };
      const record = createToolResultRecord('read_file', resultDisplay);

      await replayer.replay([record]);

      expect(sentUpdates()[0]).toMatchObject({
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: `${resultDisplay.summary}\n${resultDisplay.notice}`,
            },
          },
          {
            type: 'content',
            content: { type: 'text', text: '{"result":"ok"}' },
          },
        ],
      });
    });

    // 【補足】本物の ChatRecordingService（コアのセッション記録サービス）で一時ディレクトリに JSONL を書き出し、
    // それを読み戻して再生する統合寄りのテスト。確認点:
    //   1. 成果物（artifacts）は記録に保存され、再生時に `_meta.artifacts` として復元される
    //   2. persistedOutputFiles（ローカルの内部ファイルパス）は JSONL に書き出されない（情報漏えい防止）
    // finally で一時ディレクトリを必ず削除する。
    it('should replay structured artifacts persisted by the recorder', async () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'qwen-history-replay-'));
      const sessionId = 'recorded-session';
      const artifacts = [
        {
          kind: 'link' as const,
          title: 'Replay artifact',
          url: 'https://example.com/replayed',
        },
      ];
      try {
        const recorder = new ChatRecordingService(
          {
            getSessionId: () => sessionId,
            getProjectRoot: () => projectDir,
            getCliVersion: () => '1.0.0',
            getResumedSessionData: () => undefined,
            storage: { getProjectDir: () => projectDir },
          } as unknown as Config,
          undefined,
          false,
        );
        const responseParts = [
          {
            functionResponse: {
              name: 'read_file',
              response: { result: 'ok' },
            },
          },
        ];
        recorder.recordToolResult(responseParts, {
          callId: 'call-123',
          status: 'success',
          resultDisplay: 'File contents here',
          responseParts,
          persistedOutputFiles: ['/private/tool-result.txt'],
          artifacts,
        });
        await recorder.flush();

        const jsonl = readFileSync(
          join(projectDir, 'chats', `${sessionId}.jsonl`),
          'utf8',
        );
        expect(jsonl).not.toContain('/private/tool-result.txt');
        const storedRecord = JSON.parse(jsonl.trim()) as ChatRecord;
        expect(storedRecord.toolCallResult?.artifacts).toEqual(artifacts);

        await replayer.replay([storedRecord]);

        expect(sentUpdates()[0]).toMatchObject({
          _meta: {
            artifacts,
          },
        });
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    it('should emit failed status for tool results with errors', async () => {
      const records = [createToolResultRecord('failing_tool', undefined, true)];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          status: 'failed',
        }),
      );
    });

    // 【補足】Error オブジェクトは JSON に保存すると失われうるので、保存された status: 'error' だけでも
    // failed として再生されることを確認する。
    it('should preserve a stored error status without an error object', async () => {
      const record = createToolResultRecord('run_shell_command');
      record.toolCallResult!.status = 'error';

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          status: 'failed',
        }),
      );
    });

    // 【補足】TodoWrite の結果記録は plan 更新として再生される。再生時は ctx.cumulativeUsage が無くても
    // 再生マシン内部の累積値（ここではすべて 0）が `_meta.stats` に入り、元記録 ID と元ツール呼び出し ID
    // （planToolCallId）も qwenTranscript に載る。
    it('should emit plan update for TodoWriteTool results', async () => {
      const todoDisplay: TodoResultDisplay = {
        type: 'todo_list',
        planId: 'plan-1',
        todos: [
          { id: '1', content: 'Task 1', status: 'pending' },
          {
            id: '2',
            content: 'Task 2',
            status: 'completed',
            blockedBy: ['1'],
          },
        ],
      };
      const record = createToolResultRecord('todo_write', todoDisplay);
      // Override the function response name
      // functionResponse の名前を上書きする
      record.message = {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'todo_write',
              response: { result: 'ok' },
            },
          },
        ],
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Task 1',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: '1' } },
          },
          {
            content: 'Task 2',
            priority: 'medium',
            status: 'completed',
            _meta: { qwenTodo: { id: '2', blockedBy: ['1'] } },
          },
        ],
        _meta: {
          ...replayMeta(record, {
            stats: {
              promptTokens: 0,
              cachedTokens: 0,
              candidateTokens: 0,
              apiTimeMs: 0,
            },
          }),
          qwenTranscript: {
            sourceRecordIds: [record.uuid],
            planToolCallId: 'call-123',
          },
          qwenTodoPlan: { id: 'plan-1' },
        },
      });
    });

    // 【補足】callId がどこにも無い古い/壊れた記録では `qwen-replay-tool:<uuid>:result` を合成する。
    // 記録 uuid から作るので、何度再生しても同じ ID になる（クライアント側の重複排除が効く）。
    it('should synthesize a stable callId when a tool result has no callId', async () => {
      const record: ChatRecord = {
        ...createToolResultRecord('test_tool'),
        uuid: 'fallback-uuid',
        toolCallResult: {
          callId: undefined as unknown as string,
          responseParts: [],
          resultDisplay: 'Result',
          error: undefined,
          errorType: undefined,
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'qwen-replay-tool:fallback-uuid:result',
        }),
      );
    });

    it('should use functionResponse id as callId when toolCallResult.callId is missing', async () => {
      const record: ChatRecord = {
        ...createToolResultRecord('test_tool'),
        uuid: 'fallback-uuid',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'response-call-id',
                name: 'test_tool',
                response: { result: 'ok' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: undefined as unknown as string,
          responseParts: [],
          resultDisplay: 'Result',
          error: undefined,
          errorType: undefined,
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'response-call-id',
        }),
      );
    });
  });

  // 【補足】システム記録（type: 'system'）: 会話圧縮・モデル切替・承認モード変更など内部の記録は画面に
  // 出さない（何も送らない）。一方スラッシュコマンドの結果は、出力を source: 'slash_command' 付きで再生する。
  describe('system records', () => {
    it('should skip system records', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'chat_compression',
        cwd: '/test',
        version: '1.0.0',
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('skips session_model system records', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'session_model',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: { modelId: 'qwen3-coder-plus', authType: 'openai' },
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('skips session_approval_mode system records', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'session_approval_mode',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: { mode: ApprovalMode.YOLO },
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('preserves slash-command provenance when replaying results', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'slash_command',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: {
          phase: 'result',
          rawCommand: '/compress-fast',
          outputHistoryItems: [
            { type: 'assistant', text: 'Context compressed.' },
          ],
        },
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Context compressed.' },
        _meta: replayTextMeta(systemRecord, 0, {
          source: 'slash_command',
        }),
      });
    });
  });

  // 【補足】旧形式（第 1 世代）の Goal カード再生: `/goal` スラッシュコマンドの結果記録に保存された
  // outputHistoryItems（type: 'goal_status'）を `_meta.goalStatus` として再送する。
  // goalRecord は可変長引数（`...outputHistoryItems`、Java の varargs 相当）で複数カードを受け取る。
  describe('goal card replay', () => {
    const goalRecord = (
      ...outputHistoryItems: Array<Record<string, unknown>>
    ): ChatRecord =>
      ({
        uuid: 'goal-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'slash_command',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: {
          phase: 'result',
          rawCommand: '/goal',
          outputHistoryItems,
        },
      }) as unknown as ChatRecord;

    const goalStatuses = () =>
      sentUpdates()
        .map((u) => u['_meta'] as Record<string, unknown> | undefined)
        .map((meta) => meta?.['goalStatus'])
        .filter(Boolean);

    // 【補足】UI 内部の判別用キー type は通信路に出さない（ACP 側のカード形式には不要）。
    it('re-emits a persisted goal card as _meta.goalStatus, without the type field', async () => {
      await replayer.replay([
        goalRecord({
          type: 'goal_status',
          kind: 'set',
          condition: 'ship it',
          setAt: 1234,
        }),
      ]);

      expect(goalStatuses()).toEqual([
        { kind: 'set', condition: 'ship it', setAt: 1234 },
      ]);
    });

    it('re-emits terminal goal cards', async () => {
      await replayer.replay([
        goalRecord({
          type: 'goal_status',
          kind: 'achieved',
          condition: 'ship it',
          iterations: 3,
          durationMs: 900,
          lastReason: 'tests pass',
        }),
      ]);

      expect(goalStatuses()).toEqual([
        {
          kind: 'achieved',
          condition: 'ship it',
          iterations: 3,
          durationMs: 900,
          lastReason: 'tests pass',
        },
      ]);
    });

    // 【補足】反復ごとの 'checking'（判定中）カードは再生しない。長いゴールループで再生が溢れるのを防ぐ。
    it('skips per-iteration checking cards so a long TUI goal loop does not flood replay', async () => {
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition: 'ship it' }),
        goalRecord({
          type: 'goal_status',
          kind: 'checking',
          condition: 'ship it',
          iterations: 1,
        }),
        goalRecord({
          type: 'goal_status',
          kind: 'checking',
          condition: 'ship it',
          iterations: 2,
        }),
      ]);

      expect(goalStatuses()).toEqual([{ kind: 'set', condition: 'ship it' }]);
    });

    it('refuses to replay a goal card whose condition is empty', async () => {
      // A transcript is a file: a corrupted or hand-edited condition would
      // otherwise ride out to every client inside `_meta.goalStatus`.
      //
      // 日本語
      // トランスクリプトはただのファイルなので、壊れた・手で編集された条件文がそのまま `_meta.goalStatus` に
      // 載って全クライアントへ配信されてしまうおそれがある（だから空の条件は再生を拒否する）。
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition: '' }),
      ]);

      expect(goalStatuses()).toEqual([]);
      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('replays a goal card far longer than the old 4,000-char cap', async () => {
      // `/goal` accepts any length (#6665); dropping the card here would hide a
      // running goal from every client.
      //
      // 日本語
      // `/goal` は任意の長さを受け付ける（#6665）。ここでカードを捨てると、実行中のゴールが
      // すべてのクライアントから見えなくなってしまう（だから旧来の 4,000 文字制限は撤廃された）。
      const condition = 'x'.repeat(10_000);
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition }),
      ]);

      expect(goalStatuses()).toEqual([{ kind: 'set', condition }]);
    });

    // 【補足】Goal カードは本文が空のメタデータ専用フレーム 1 件だけで送り、カードの内容を通常テキストとしても
    // 二重に送らないこと。次のテストは、同じ記録内の Goal 以外の出力（assistant テキスト）は通常どおり再生されることを確認する。
    it('does not fall through to the plain-text path for goal cards', async () => {
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition: 'ship it' }),
      ]);

      expect(sentUpdates()).toHaveLength(1);
      expect(sentUpdates()[0]['content']).toEqual({ type: 'text', text: '' });
    });

    it('still replays non-goal output items as agent text', async () => {
      await replayer.replay([
        goalRecord(
          { type: 'goal_status', kind: 'set', condition: 'ship it' },
          { type: 'assistant', text: 'hello' },
        ),
      ]);

      const texts = sentUpdates()
        .map((u) => (u['content'] as Record<string, unknown>)?.['text'])
        .filter(Boolean);
      expect(texts).toEqual(['hello']);
      expect(goalStatuses()).toHaveLength(1);
    });

    it('survives a broken stderr instead of abandoning the transcript', async () => {
      // The empty-condition card writes a diagnostic. `process.stderr.write`
      // throws on EPIPE (`qwen … | head`, or a daemon whose stderr reader went
      // away), and a raw `writeStderrLine` would take that throw out through the
      // item loop and the record loop, aborting the whole replay: the user loses
      // their transcript because we failed to *complain* about one bad card.
      //
      // 日本語
      // 条件が空のカードは診断メッセージを書き出す。`process.stderr.write` は EPIPE（`qwen … | head` や、
      // stderr の読み手がいなくなったデーモン）で例外を投げる。素の `writeStderrLine` だとその例外がアイテムの
      // ループと記録のループを突き抜けて再生全体を中断させてしまう: 1 枚の不正カードについて「文句を言う」のに
      // 失敗しただけで、ユーザーはトランスクリプトを失うことになる。
      // 【補足】vi.spyOn(...).mockImplementation で stderr.write を「常に EPIPE を投げる」ように差し替えて再現する。
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => {
          throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        });

      const record = goalRecord();
      (
        record as unknown as { systemPayload: Record<string, unknown> }
      ).systemPayload['outputHistoryItems'] = [
        // Trips the diagnostic...
        // これが診断メッセージを発生させ…
        { type: 'goal_status', kind: 'set', condition: '' },
        // ...and this must still be replayed afterwards.
        // …その後でもこれは再生されなければならない。
        { type: 'goal_status', kind: 'set', condition: 'ship it' },
        { type: 'assistant', text: 'hello' },
      ];

      await expect(replayer.replay([record])).resolves.toBeUndefined();

      expect(stderr).toHaveBeenCalled();
      expect(goalStatuses()).toEqual([{ kind: 'set', condition: 'ship it' }]);
      const texts = sentUpdates()
        .map((u) => (u['content'] as Record<string, unknown>)?.['text'])
        .filter(Boolean);
      expect(texts).toEqual(['hello']);

      stderr.mockRestore();
    });

    // 【補足】ファイル由来の不正なデータ（配列でない outputHistoryItems、null や文字列の要素）でも
    // 例外で再生を止めず、正しいカードだけを再生する防御的な実装の確認。
    it('survives a slash_command record whose outputHistoryItems is not an array', async () => {
      const record = goalRecord();
      (
        record as unknown as { systemPayload: Record<string, unknown> }
      ).systemPayload['outputHistoryItems'] = {
        type: 'goal_status',
        kind: 'set',
        condition: 'ship it',
      };

      await expect(replayer.replay([record])).resolves.toBeUndefined();
      expect(goalStatuses()).toEqual([]);
    });

    it('survives null entries and still replays the valid cards after them', async () => {
      const record = goalRecord();
      (
        record as unknown as { systemPayload: Record<string, unknown> }
      ).systemPayload['outputHistoryItems'] = [
        null,
        'not an object',
        { type: 'goal_status', kind: 'set', condition: 'ship it' },
      ];

      await expect(replayer.replay([record])).resolves.toBeUndefined();
      expect(goalStatuses()).toEqual([{ kind: 'set', condition: 'ship it' }]);
    });
  });

  // 【補足】ユーザー → 思考 + ツール呼び出し → ツール結果 → 最終回答、という典型的な 1 往復を通しで再生し、
  // 送られる更新の種類と順序を確認する。
  describe('mixed record types', () => {
    it('should handle a complete conversation replay', async () => {
      const records: ChatRecord[] = [
        createUserRecord('Read the file test.ts'),
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              { text: "I'll read that file for you.", thought: true },
              {
                functionCall: {
                  id: 'call-123',
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'export const x = 1;'),
        createAssistantRecord('The file contains a simple export.'),
      ];

      await replayer.replay(records);

      // Verify order and types of updates
      // 更新の順序と種類を検証する
      const updateTypes = sendUpdateSpy.mock.calls.map(
        (call: unknown[]) =>
          (call[0] as { sessionUpdate: string }).sessionUpdate,
      );
      expect(updateTypes).toEqual([
        'user_message_chunk',
        'agent_thought_chunk',
        'tool_call',
        'tool_call_update',
        'agent_message_chunk',
      ]);
    });
  });

  // 【補足】アシスタント記録に usageMetadata があれば、本文の後に本文が空の `_meta.usage` フレームを追加で送る。
  // 再生なので durationMs は付かず、ACP 標準の usage_update も送らない（MessageEmitter の仕様と一致）。
  describe('usage metadata replay', () => {
    it('should emit usage metadata after assistant message content', async () => {
      const record: ChatRecord = {
        uuid: 'assistant-uuid',
        parentUuid: 'user-uuid',
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: '/test',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [{ text: 'Hello!' }],
        },
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 50,
          totalTokenCount: 150,
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(1, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello!' },
        _meta: replayTextMeta(record),
      });
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(2, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          timestamp: toEpochMs(record.timestamp),
          qwenTranscript: { sourceRecordIds: [record.uuid] },
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
          },
        },
      });
    });
  });

  // 【補足】履歴の欠落（HistoryGap）: 記録の親（parentUuid）がファイル内に見つからない場合、コアの読み取り側が
  // { childUuid, missingParentUuid } として報告する。再生ではその子記録の直前に「History gap」通知を挿入し、
  // ユーザーに途中の会話が欠けていることを知らせる。
  describe('history gaps', () => {
    const userRec = (uuid: string, text: string): ChatRecord =>
      ({
        uuid,
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: '2026-07-05T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: '/tmp',
        version: '0',
      }) as unknown as ChatRecord;

    it('emits a history-gap notice before the gap child record', async () => {
      const records = [
        userRec('old', 'older turn'),
        userRec('new', 'newer turn'),
      ];
      const gaps: HistoryGap[] = [
        { childUuid: 'new', missingParentUuid: 'gone' },
      ];

      await replayer.replay(records, gaps);

      const texts = sentUpdates().map((u) => {
        const content = u['content'] as { text?: string } | undefined;
        return content?.text ?? '';
      });
      const gapIdx = texts.findIndex((t) => t.includes('History gap'));
      const newIdx = texts.findIndex((t) => t.includes('newer turn'));
      expect(gapIdx).toBeGreaterThanOrEqual(0);
      expect(newIdx).toBeGreaterThan(gapIdx);
    });

    it('emits no gap notice when there are no gaps', async () => {
      await replayer.replay([userRec('a', 'a turn')]);
      const hasGap = sentUpdates().some((u) => {
        const content = u['content'] as { text?: string } | undefined;
        return (content?.text ?? '').includes('History gap');
      });
      expect(hasGap).toBe(false);
    });
  });

  // 【補足】再生中の各記録について setActiveRecordId(uuid, timestamp) が呼ばれること。コンテキスト側
  // （history-replay-page.ts の replayContext や ui/utils/export/collect.ts）はこの値で、送出された更新を
  // ディスク上の元記録に対応付ける。
  describe('qwen.session.recordId stamping', () => {
    it('should stamp persisted updates with activeRecordId for user messages', async () => {
      const userRecord = createUserRecord('Hello');
      await replayer.replay([userRecord]);

      expect(setActiveRecordIdSpy).toHaveBeenCalledWith(
        userRecord.uuid,
        userRecord.timestamp,
      );
    });

    it('should stamp persisted updates with activeRecordId for assistant messages', async () => {
      const assistantRecord = createAssistantRecord('Hi there');
      await replayer.replay([assistantRecord]);

      expect(setActiveRecordIdSpy).toHaveBeenCalledWith(
        assistantRecord.uuid,
        assistantRecord.timestamp,
      );
    });
  });
});

// 【補足】collectHistoryReplayUpdates（history-replay-page.ts）の「ask_user_question 復元スキップ」の検証。
// 末尾が未回答の ask_user_question なら、再開後に質問を再提示できるよう failed で閉じない。
//   - チャット未初期化でも、記録の末尾（transcript tail）から判定してスキップする
//   - suppressRestoreAskUserQuestion: true のときはスキップせず閉じる（質問を再提示しない経路用。
//     閉じないと再生されたカードが永遠に処理中表示のまま残るため）
describe('collectHistoryReplayUpdates restore skip', () => {
  const AUQ_ARGS = {
    questions: [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Polling', description: 'Poll the API' },
          { label: 'Webhook', description: 'Use a webhook' },
        ],
      },
    ],
  };

  const danglingRecord = (): ChatRecord => ({
    uuid: 'assistant-auq',
    parentUuid: 'user-uuid',
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'assistant',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-auq',
            name: 'ask_user_question',
            args: AUQ_ARGS,
          },
        },
      ],
    },
  });

  it('skips finalize from the transcript tail when chat is not initialized', async () => {
    const config = {
      getRestoreAskUserQuestion: () => true,
      getLlmClient: () => ({ isInitialized: () => false }),
    } as unknown as Config;

    const replay = await collectHistoryReplayUpdates({
      sessionId: 'test-session',
      config,
      records: [danglingRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
    });

    expect(replay.updates.map((update) => update.sessionUpdate)).toEqual([
      'tool_call',
    ]);
  });

  it('finalizes when restore skip is suppressed', async () => {
    const config = {
      getRestoreAskUserQuestion: () => true,
      getLlmClient: () => ({ isInitialized: () => false }),
    } as unknown as Config;

    const replay = await collectHistoryReplayUpdates({
      sessionId: 'test-session',
      config,
      records: [danglingRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
      suppressRestoreAskUserQuestion: true,
    });

    expect(replay.updates.map((update) => update.sessionUpdate)).toEqual([
      'tool_call',
      'tool_call_update',
    ]);
  });
});

// 【補足】タイミングフレーム（UI テレメトリ記録から作る `_meta.timing`）の出し分け。
// replayPage() で includeTiming: true を指定したページだけが出し、オプトインしないページや一括再生 replay() では
// 出さない。テレメトリ記録があっても一括再生の更新内容・件数が変わらないことも確認する。
describe('HistoryReplayer timing frames', () => {
  const SESSION_ID = 'timing-session';
  const TIMESTAMP = '2026-07-14T00:00:06.544Z';

  function telemetryRecord(): ChatRecord {
    return {
      uuid: 'telemetry-record',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: TIMESTAMP,
      type: 'system',
      subtype: 'ui_telemetry',
      cwd: '/workspace',
      version: '1.0.0',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': TIMESTAMP,
          response_id: 'chatcmpl-abc',
          model: 'qwen3.8-max',
          duration_ms: 6544,
          ttft_ms: 2344,
          prompt_id: `${SESSION_ID}########0`,
        },
      },
    } as unknown as ChatRecord;
  }

  function timingsFrom(updates: Array<Record<string, unknown>>) {
    return updates
      .map(
        (update) =>
          (update as { _meta?: { timing?: Record<string, unknown> } })._meta
            ?.timing,
      )
      .filter(Boolean);
  }

  // 【補足】送られた更新を配列 sent に溜める HistoryReplayer を作る。テストごとに独立したインスタンスを使う。
  function makeReplayer() {
    const sent: Array<Record<string, unknown>> = [];
    const context = {
      sessionId: SESSION_ID,
      config: {
        getToolRegistry: () => ({ getTool: vi.fn().mockReturnValue(null) }),
      } as unknown as Config,
      sendUpdate: vi.fn(async (update: Record<string, unknown>) => {
        sent.push(update);
      }),
      setActiveRecordId: vi.fn(),
    } as unknown as SessionContext;
    return { replayer: new HistoryReplayer(context), sent };
  }

  it('emits a timing frame when a page opts in', async () => {
    const { replayer, sent } = makeReplayer();

    await replayer.replayPage([telemetryRecord()], { includeTiming: true });

    expect(timingsFrom(sent)).toEqual([
      {
        kind: 'request',
        status: 'ok',
        durationMs: 6544,
        ttftMs: 2344,
        startedAt: Date.parse(TIMESTAMP) - 6544,
        responseId: 'chatcmpl-abc',
        promptId: `${SESSION_ID}########0`,
        model: 'qwen3.8-max',
      },
    ]);
  });

  it('emits nothing for a page that does not opt in', async () => {
    const { replayer, sent } = makeReplayer();

    await replayer.replayPage([telemetryRecord()]);

    expect(sent).toEqual([]);
  });

  it('emits nothing on the bulk replay path', async () => {
    // The bulk path runs against a fixed update cap, so timing stays off
    // there even though the same records flow through it.
    //
    // 日本語
    // 一括再生の経路は固定の更新件数上限のもとで動くので、同じ記録が流れてきてもタイミングは出さないままにする
    // （タイミングフレームの分だけ件数が増え、上限超過を招かないように）。
    const { replayer, sent } = makeReplayer();

    await replayer.replay([telemetryRecord()]);

    expect(sent).toEqual([]);
  });

  it('leaves the bulk path update count unchanged by telemetry records', async () => {
    const assistant = {
      uuid: 'assistant-record',
      parentUuid: 'telemetry-record',
      sessionId: SESSION_ID,
      timestamp: TIMESTAMP,
      type: 'assistant',
      cwd: '/workspace',
      version: '1.0.0',
      message: { role: 'model', parts: [{ text: 'answer' }] },
    } as unknown as ChatRecord;

    const withTelemetry = makeReplayer();
    await withTelemetry.replayer.replay([telemetryRecord(), assistant]);
    const withoutTelemetry = makeReplayer();
    await withoutTelemetry.replayer.replay([assistant]);

    expect(withTelemetry.sent).toEqual(withoutTelemetry.sent);
  });
});
