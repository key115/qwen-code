/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: history-replay-page.ts の単体テスト。
// history-replay-page.ts は保存済みトランスクリプト（ChatRecord の列）を ACP の SessionUpdate 配列に変換して
// まとめて返す関数群で、次の 2 つの入口を持つ:
//   - collectHistoryReplayUpdates(): セッション読み込み（session/load）時の一括再生（acpAgent.ts から呼ばれる）
//   - replayTranscriptRecordPage(): ページ単位の再生。続きの位置（カーソル）と再生状態を返す
//     （HTTP デーモンの履歴取得 API: serve/routes/session.ts 等から呼ばれる）
// 検証している主な観点:
//   1. 結果が記録されていない「宙ぶらりん（dangling）」のツール呼び出しの扱い（failed で閉じる / 閉じない）
//   2. 巨大なツール結果を 64KiB 以内に切り詰めること、サイズ上限超過時の HistoryReplayLimitError
//   3. 会話分岐用のチェックポイント（branchRecordId）を付ける位置
//   4. ページをまたいだ状態（未完了呼び出し・累積使用量・Goal 状態）の引き継ぎ
//   5. MCP App の巨大な HTML を古い順に空にして上限内に収める劣化（degrade）処理
import type {
  ChatRecord,
  Config,
  GoalRecord,
  GoalSnapshotV2,
  SessionTranscriptCursorState,
  SessionTranscriptRecordPage,
} from '@qwen-code/qwen-code-core';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectAcpToolResultUpdate } from './acp-tool-result-text-projection.js';
import {
  HistoryReplayer,
  MISSING_TOOL_RESULT_MESSAGE,
} from './history-replayer.js';
import {
  blankReplayedMcpAppHtml,
  collectHistoryReplayUpdates,
  createReplayCumulativeUsage,
  degradeReplayEnvelopeAppHtml,
  replayTranscriptRecordPage,
} from './history-replay-page.js';

// 【補足】ツール結果の射影（projection）を観測する診断関数 observeAcpToolResultProjection だけをモックに
// 差し替え、他のエクスポートは本物（original）を使う部分モック。vi.mock の工場関数はモジュール読み込み時
// （import より前）に実行されるため、そこで参照するモック関数は vi.hoisted() で先に作っておく必要がある。
// これにより「実際にクライアントへ渡した更新オブジェクトと同じものが診断に渡されたか」を検査できる。
const observeAcpProjectionMock = vi.hoisted(() => vi.fn());
vi.mock(
  '../../nonInteractive/tool-result-boundary-diagnostics.js',
  async (original) => ({
    ...(await original<
      typeof import('../../nonInteractive/tool-result-boundary-diagnostics.js')
    >()),
    observeAcpToolResultProjection: observeAcpProjectionMock,
  }),
);

// 【補足】以下はテストデータを作るための定数とヘルパー。ChatRecord はセッション記録 JSONL の 1 行に相当し、
// uuid / parentUuid で会話の木構造（親子関係）を表す。message は Gemini 形式の Content（role + parts）。
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const TIMESTAMP = '2026-07-12T00:00:00.000Z';
const GOAL_STATE: GoalSnapshotV2 = {
  v: 2,
  activity: 'idle',
  goal: {
    goalId: 'goal-1',
    revision: 1,
    objective: 'ship it',
    status: 'active',
    evidenceCursor: { recordId: 'goal-state' },
    turnCount: 2,
    activeTimeMs: 1000,
    tokensUsed: 0,
    createdAt: 1,
    updatedAt: 2,
  },
};

function userRecord(): ChatRecord {
  return {
    uuid: 'user-record',
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: TIMESTAMP,
    type: 'user',
    cwd: '/workspace',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: [{ text: 'hello' }],
    },
  };
}

function assistantRecord(): ChatRecord {
  return {
    ...userRecord(),
    uuid: 'assistant-record',
    parentUuid: 'user-record',
    type: 'assistant',
    message: {
      role: 'model',
      parts: [{ text: 'answer' }],
    },
  };
}

function toolCallRecord(): ChatRecord {
  return {
    uuid: 'tool-call-record',
    parentUuid: 'user-record',
    sessionId: SESSION_ID,
    timestamp: TIMESTAMP,
    type: 'assistant',
    cwd: '/workspace',
    version: '1.0.0',
    message: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-1',
            name: 'read_file',
            args: { path: '/workspace/file.txt' },
          },
        },
      ],
    },
  };
}

function toolResultRecord(): ChatRecord {
  return {
    uuid: 'tool-result-record',
    parentUuid: 'tool-call-record',
    sessionId: SESSION_ID,
    timestamp: TIMESTAMP,
    type: 'tool_result',
    cwd: '/workspace',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'read_file',
            response: { result: 'contents' },
          },
        },
      ],
    },
    toolCallResult: {
      callId: 'call-1',
      responseParts: [],
      resultDisplay: 'contents',
      error: undefined,
      errorType: undefined,
    },
  };
}

// 【補足】巨大な出力を持つツール結果記録。textParts の各要素が 1 つの functionResponse パーツになる
// （複数ブロックの切り詰めを試すため）。サイズ上限の検証に使う。
function largeToolResultRecord(
  textParts: string[],
  resultDisplay: string,
): ChatRecord {
  return {
    uuid: 'tool-record',
    parentUuid: 'assistant-record',
    sessionId: SESSION_ID,
    timestamp: TIMESTAMP,
    type: 'tool_result',
    cwd: '/workspace',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: textParts.map((output) => ({
        functionResponse: {
          id: 'call-1',
          name: 'read_file',
          response: { output },
        },
      })),
    },
    toolCallResult: {
      callId: 'call-1',
      responseParts: [],
      resultDisplay,
    },
  };
}

// 【補足】MCP App（MCP サーバーが UI 用 HTML を返すツール）の結果記録。resultDisplay.type が 'mcp_app' で、
// html（大きくなりうる）と、HTML を表示できないとき用の fallbackText を持つ。
function appToolResultRecord(
  uuid: string,
  callId: string,
  html: string,
  fallbackText: string,
): ChatRecord {
  return {
    uuid,
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: TIMESTAMP,
    type: 'tool_result',
    cwd: '/workspace',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: callId,
            name: 'amplitude__chart',
            response: { result: fallbackText },
          },
        },
      ],
    },
    toolCallResult: {
      callId,
      responseParts: [],
      resultDisplay: {
        type: 'mcp_app',
        serverName: 'amplitude',
        resourceUri: 'ui://amplitude/chart',
        html,
        toolResult: {},
        toolArguments: {},
        fallbackText,
      },
    },
  };
}

// 【補足】値を JSON 化したときの UTF-8 バイト数（実際に通信路へ載るサイズの近似）。
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

// 【補足】ページングの続き位置を表すカーソル状態のダミー。fileIdentity（dev/ino）と snapshotSize で
// 「読み始めた時点と同じファイルか」を識別し、position / leafUuid で続きの位置を表す。
function cursorState(): SessionTranscriptCursorState {
  return {
    v: 1,
    sessionId: SESSION_ID,
    fileIdentity: { dev: 1, ino: 2 },
    snapshotSize: 100,
    position: 1,
    leafUuid: 'next-record',
    startTime: TIMESTAMP,
    lastUpdated: TIMESTAMP,
  };
}

// 【補足】コア側のトランスクリプト読み取りが返す「記録 1 ページ分」のダミー。既定は空ページで、
// テストごとに records / gaps / hasMore 等を上書きする（スプレッド構文 `...overrides` で後勝ち）。
function recordPage(
  overrides: Partial<SessionTranscriptRecordPage> = {},
): SessionTranscriptRecordPage {
  return {
    sessionId: SESSION_ID,
    filePath: '/workspace/chats/session.jsonl',
    records: [],
    gaps: [],
    hasMore: false,
    startTime: TIMESTAMP,
    lastUpdated: TIMESTAMP,
    ...overrides,
  };
}

// 【補足】更新の `_meta.qwenTranscript.branchRecordId`（会話をその地点から分岐・巻き戻しできる
// チェックポイント記録の ID）を安全に取り出す。無ければ undefined。
function readBranchRecordId(update: SessionUpdate): string | undefined {
  const meta = (update as { _meta?: Record<string, unknown> })._meta;
  const transcript =
    meta && typeof meta['qwenTranscript'] === 'object'
      ? (meta['qwenTranscript'] as Record<string, unknown>)
      : undefined;
  const branchRecordId = transcript?.['branchRecordId'];
  return typeof branchRecordId === 'string' ? branchRecordId : undefined;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('history replay page', () => {
  it('does not probe getChat on an uninitialized client for the restore skip', async () => {
    // Bootstrap configs for non-live sessions are never chat-initialized;
    // getChat() THROWS there. The skip probe must guard on isInitialized().
    //
    // 日本語
    // ライブでないセッション用のブートストラップ config はチャットが初期化されることがなく、
    // そこで getChat() を呼ぶと例外を投げる。スキップ判定の確認処理は isInitialized() で守らなければならない。
    // 【補足】「スキップ判定」とは、末尾の ask_user_question を復元可能として failed で閉じないかどうかの判定。
    const config = {
      getRestoreAskUserQuestion: () => true,
      getLlmClient: () => ({
        isInitialized: () => false,
        getChat: () => {
          throw new Error('Chat not initialized');
        },
      }),
    } as unknown as Config;
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      config,
      records: [userRecord(), toolCallRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
    });

    expect(result.replayError).toBeUndefined();
    // No skip without an initialized chat: the dangling call finalizes.
    // チャットが初期化されていなければスキップしない: 宙ぶらりんの呼び出しは（failed として）閉じられる。
    // 【注意: 実装との差異】現在の collectHistoryReplayUpdates は、チャット未初期化時に getChat() を呼ばず
    // lastHistoryContentFromRecords(records)（記録の末尾）で判定を続ける（history-replayer.test.ts の
    // 'skips finalize from the transcript tail when chat is not initialized' を参照）。ここで閉じられるのは、
    // 末尾の呼び出しが ask_user_question ではなく read_file だからであり、「未初期化だからスキップしない」わけではない。
    expect(
      result.updates.some(
        (update) =>
          update.sessionUpdate === 'tool_call_update' &&
          (update as { status?: string }).status === 'failed',
      ),
    ).toBe(true);
  });

  // 【補足】会話の末尾が未回答の ask_user_question（ユーザーへの質問ツール）で、復元設定
  // （getRestoreAskUserQuestion）が有効なら、セッション再開後に質問を再提示できる。末尾の判定には、
  // チャットが初期化済みならライブ履歴の最後のエントリ（peekLastHistoryEntry）を使う。
  // その呼び出しは failed で閉じる tool_call_update を送らないことを検証する。
  it('skips finalize for a trailing restorable ask_user_question', async () => {
    const lastEntry = {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-auq',
            name: 'ask_user_question',
            args: {
              questions: [
                {
                  question: 'Pick?',
                  header: 'H',
                  options: [
                    { label: 'A', description: 'a' },
                    { label: 'B', description: 'b' },
                  ],
                },
              ],
            },
          },
        },
      ],
    };
    const config = {
      getRestoreAskUserQuestion: () => true,
      getLlmClient: () => ({
        isInitialized: () => true,
        getChat: () => ({ peekLastHistoryEntry: () => lastEntry }),
      }),
    } as unknown as Config;
    const auqRecord: ChatRecord = {
      ...toolCallRecord(),
      message: lastEntry,
    };
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      config,
      records: [userRecord(), auqRecord],
      cumulativeUsage: createReplayCumulativeUsage(),
    });

    expect(result.replayError).toBeUndefined();
    expect(
      result.updates.some(
        (update) => update.sessionUpdate === 'tool_call_update',
      ),
    ).toBe(false);
  });

  // 【補足】既定動作: 結果の無いツール呼び出しは再生の最後に failed で閉じる（クライアントのカードが
  // 永遠に「実行中」のまま残らないようにするため）。finalizeDangling: false ならこれを行わない
  // （次のページで結果が来る可能性がある場合など）。
  it('finalizes a dangling tool call as failed by default', async () => {
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [userRecord(), toolCallRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
    });

    expect(result.replayError).toBeUndefined();
    expect(result.updates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        status: 'failed',
      }),
    );
  });

  it('keeps a dangling tool call in flight when finalizeDangling is false', async () => {
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [userRecord(), toolCallRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
      finalizeDangling: false,
    });

    expect(result.replayError).toBeUndefined();
    expect(
      result.updates.some(
        (update) => update.sessionUpdate === 'tool_call_update',
      ),
    ).toBe(false);
  });

  // 【補足】約 500KB のツール結果でも、一括再生で返す更新の content / rawOutput はそれぞれ 64KiB（65,536 バイト）
  // 以下に切り詰められること。最後の行は、返された更新がすでに射影済みで、もう一度射影しても同じ
  // オブジェクトが返る（＝冪等で二重処理されない）ことを確認している。
  it('bounds textual tool results collected for bulk replay', async () => {
    const source = 'x'.repeat(499_999);
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [largeToolResultRecord([source], source)],
      cumulativeUsage: createReplayCumulativeUsage(),
    });
    const update = result.updates.find(
      (candidate) => candidate.sessionUpdate === 'tool_call_update',
    );

    expect(update).toBeDefined();
    const record = update as unknown as Record<string, unknown>;
    expect(jsonBytes(record['content'])).toBeLessThanOrEqual(65_536);
    expect(jsonBytes(record['rawOutput'])).toBeLessThanOrEqual(65_536);
    expect(projectAcpToolResultUpdate(update!)).toBe(update);
  });

  // 【補足】ページ再生でも同じ上限が効くこと。300KB × 2 ブロックの結果でも、ブロック数（2）は保ったまま
  // 合計で 64KiB 以下に収める。
  it('bounds multi-block textual tool results in paged replay', async () => {
    const page = recordPage({
      records: [
        largeToolResultRecord(
          ['a'.repeat(300_000), 'b'.repeat(300_000)],
          'r'.repeat(600_001),
        ),
      ],
    });
    const result = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page,
      encodeCursor: vi.fn(),
    });
    const update = result.updates.find(
      (candidate) => candidate.sessionUpdate === 'tool_call_update',
    );

    expect(update).toBeDefined();
    const record = update as unknown as Record<string, unknown>;
    expect(jsonBytes(record['content'])).toBeLessThanOrEqual(65_536);
    expect(jsonBytes(record['rawOutput'])).toBeLessThanOrEqual(65_536);
    expect(
      (record['content'] as Array<{ content: { text: string } }>).map(
        (block) => block.content.text,
      ),
    ).toHaveLength(2);
  });

  // 【補足】一括再生では、記録の ISO 時刻文字列をエポックミリ秒に変換して更新のトップレベル timestamp に
  // 持ち上げる（クライアントが時刻表示に使う）。また診断フックへ渡したのが、実際に返した更新と
  // 同一オブジェクトであること（mock.calls の第 4 引数）も確認する。
  it('lifts record timestamps for bulk replay callers', async () => {
    observeAcpProjectionMock.mockClear();
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [userRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
    });

    expect(result.updates).toEqual([
      expect.objectContaining({
        sessionUpdate: 'user_message_chunk',
        timestamp: Date.parse(TIMESTAMP),
      }),
    ]);
    const deliveredUpdate = result.updates[0];
    const projectionCall = observeAcpProjectionMock.mock.calls.find(
      ([, , sessionId]) => sessionId === SESSION_ID,
    );
    expect(projectionCall?.[3]).toBe(deliveredUpdate);
  });

  it('attaches the checkpoint only to the final chunk of a multi-chunk Assistant record', async () => {
    // One assistant record replays as text/thought/text. The checkpoint
    // marks the END of the record, so only the last visible assistant
    // chunk may expose the branch point.
    //
    // 日本語
    // 1 つのアシスタント記録は テキスト/思考/テキスト として再生される。チェックポイントは記録の「終わり」を
    // 表すので、分岐点を公開してよいのは最後に表示されるアシスタントチャンクだけである。
    const multiChunk: ChatRecord = {
      ...assistantRecord(),
      message: {
        role: 'model',
        parts: [
          { text: 'first part' },
          { text: 'thinking', thought: true },
          { text: 'last part' },
        ],
      },
    };

    const result = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        records: [multiChunk],
        branchPointsByAssistantUuid: {
          'assistant-record': 'checkpoint-record',
        },
      }),
      encodeCursor: vi.fn(),
    });

    const decorated = result.updates.filter(
      (update) => readBranchRecordId(update) !== undefined,
    );
    expect(decorated).toHaveLength(1);
    expect(decorated[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'last part' },
    });

    const thoughtChunk = result.updates.find(
      (update) => update.sessionUpdate === 'agent_thought_chunk',
    );
    expect(thoughtChunk).toBeDefined();
    expect(readBranchRecordId(thoughtChunk!)).toBeUndefined();
    const firstChunk = result.updates.find(
      (update) =>
        update.sessionUpdate === 'agent_message_chunk' &&
        (update as { content?: { text?: string } }).content?.text ===
          'first part',
    );
    expect(firstChunk).toBeDefined();
    expect(readBranchRecordId(firstChunk!)).toBeUndefined();
  });

  it('stamps load-replay updates with the checkpoint of their source record', async () => {
    // ACP session/load replays through collectHistoryReplayUpdates; the
    // restored window must carry branchRecordId or Web Shell hides Branch
    // (#13782).
    //
    // 日本語
    // ACP の session/load は collectHistoryReplayUpdates を通して再生する。復元された表示範囲は
    // branchRecordId を持っていなければならず、無いと Web Shell が「分岐（Branch）」操作を隠してしまう（#13782）。
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [assistantRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
      branchPointsByAssistantUuid: {
        'assistant-record': 'checkpoint-record',
      },
    });

    const chunks = result.updates.filter(
      (update) => update.sessionUpdate === 'agent_message_chunk',
    );
    expect(chunks).not.toHaveLength(0);
    const decorated = chunks.filter(
      (update) => readBranchRecordId(update) !== undefined,
    );
    expect(decorated).toHaveLength(1);
    expect(readBranchRecordId(decorated[0]!)).toBe('checkpoint-record');
    expect(decorated[0]).toMatchObject({
      content: { type: 'text', text: 'answer' },
    });
  });

  // 【補足】分岐点の対応表（branchPointsByAssistantUuid）を渡さなければ、どの更新にも branchRecordId を付けない。
  it('leaves load-replay updates without branch points undecorated', async () => {
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [assistantRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
    });

    expect(result.updates).not.toHaveLength(0);
    for (const update of result.updates) {
      expect(readBranchRecordId(update)).toBeUndefined();
    }
  });

  // 【補足】サイズ上限（limits）の検査は「全部溜めてから」ではなく 1 件ごとに逐次行い、上限を超える更新を
  // 保持する前に HistoryReplayLimitError で失敗する（巨大な履歴でメモリを使い切らないため）。
  // 件数上限 0 なら 1 件目で reason: 'updates'、バイト上限 2 なら reason: 'bytes' になる。
  // `rejects.toMatchObject` は Promise が reject され、その理由が指定のプロパティを持つことを検証する。
  it('fails incrementally before collecting an update above the count limit', async () => {
    await expect(
      collectHistoryReplayUpdates({
        sessionId: SESSION_ID,
        records: [userRecord()],
        cumulativeUsage: createReplayCumulativeUsage(),
        limits: { maxBytes: Number.MAX_SAFE_INTEGER, maxUpdates: 0 },
      }),
    ).rejects.toMatchObject({
      name: 'HistoryReplayLimitError',
      reason: 'updates',
      observed: 1,
      limit: 0,
    });
  });

  it('fails incrementally before retaining serialized updates above the byte limit', async () => {
    await expect(
      collectHistoryReplayUpdates({
        sessionId: SESSION_ID,
        records: [userRecord()],
        cumulativeUsage: createReplayCumulativeUsage(),
        limits: { maxBytes: 2, maxUpdates: 1 },
      }),
    ).rejects.toMatchObject({
      name: 'HistoryReplayLimitError',
      reason: 'bytes',
      limit: 2,
    });
  });

  // 【補足】MCP App の HTML（各 3000 バイト）× 3 件がバイト上限 8000 を超える場合、エラーにする代わりに
  // 古いものから HTML を空にして fallbackText 表示へ劣化させ、上限内に収める。ここでは最古の 1 件だけが
  // 空になり、新しい 2 件の HTML は残る（ユーザーが最も見たいのは直近の表示だから【推測】）。
  it('blanks the oldest replayed App html until a limited page fits', async () => {
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [
        appToolResultRecord(
          'app-record-1',
          'call-app-1',
          'x'.repeat(3000),
          'first chart',
        ),
        appToolResultRecord(
          'app-record-2',
          'call-app-2',
          'y'.repeat(3000),
          'second chart',
        ),
        appToolResultRecord(
          'app-record-3',
          'call-app-3',
          'z'.repeat(3000),
          'third chart',
        ),
      ],
      cumulativeUsage: createReplayCumulativeUsage(),
      limits: { maxBytes: 8000, maxUpdates: 100 },
    });

    const appOutputs = result.updates
      .filter((update) => update.sessionUpdate === 'tool_call_update')
      .map(
        (update) =>
          (update as { rawOutput: { html: string; fallbackText: string } })
            .rawOutput,
      );
    expect(appOutputs).toHaveLength(3);
    expect(appOutputs[0]).toMatchObject({
      html: '',
      fallbackText: 'first chart',
    });
    expect(appOutputs[1]).toMatchObject({
      html: 'y'.repeat(3000),
      fallbackText: 'second chart',
    });
    expect(appOutputs[2]).toMatchObject({
      html: 'z'.repeat(3000),
      fallbackText: 'third chart',
    });
  });

  // 【補足】1 件だけで上限を超える App 更新でも、ページ全体を失敗させずに HTML を空にして受け入れる。
  it('admits a single over-budget App update degraded rather than failing the page', async () => {
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [
        appToolResultRecord(
          'app-record-1',
          'call-app-1',
          'x'.repeat(3000),
          'only chart',
        ),
      ],
      cumulativeUsage: createReplayCumulativeUsage(),
      limits: { maxBytes: 2000, maxUpdates: 100 },
    });

    const update = result.updates.find(
      (candidate) => candidate.sessionUpdate === 'tool_call_update',
    );
    expect(update).toMatchObject({
      rawOutput: { html: '', fallbackText: 'only chart' },
    });
  });

  // 【補足】fallbackText が空（HTML しか無い）App を劣化させると何も表示されなくなるので、
  // 「サイズ上限のため HTML を省略した」旨の定型文を代わりに入れる。さらに元の記録オブジェクトを
  // 書き換えていない（JSON 文字列が変わらない）ことも確認する。
  it('keeps an HTML-only App visible when a limited replay page degrades it', async () => {
    const record = appToolResultRecord(
      'app-record-1',
      'call-app-1',
      'x'.repeat(3000),
      '',
    );
    const original = JSON.stringify(record);
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [record],
      cumulativeUsage: createReplayCumulativeUsage(),
      limits: { maxBytes: 2000, maxUpdates: 100 },
    });

    expect(result.updates).toContainEqual(
      expect.objectContaining({
        rawOutput: expect.objectContaining({
          html: '',
          fallbackText:
            'MCP App HTML omitted because the restored page exceeds its size limit.',
        }),
      }),
    );
    expect(jsonBytes(result.updates)).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(record)).toBe(original);
  });

  // 【補足】degradeReplayEnvelopeAppHtml(envelope, maxBytes): 更新をまとめた「エンベロープ」（{ v, updates }）
  // 全体のシリアライズサイズが上限を超えるときに App の HTML を空にする関数の直接テスト。
  // 包み（エンベロープ）の分だけ 1 バイト超過する場合でも劣化させ、元の rawOutput は変更しない（コピーして置換）。
  it('keeps an HTML-only App visible when the envelope wrapper exceeds the budget', () => {
    const rawOutput = {
      type: 'mcp_app',
      html: 'x'.repeat(3000),
      fallbackText: '',
    };
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-app-1',
      status: 'completed',
      rawOutput,
    } as unknown as SessionUpdate;
    const envelope = { v: 1, updates: [update] };

    degradeReplayEnvelopeAppHtml(envelope, jsonBytes(envelope) - 1);

    expect(envelope.updates[0]).toMatchObject({
      rawOutput: {
        html: '',
        fallbackText:
          'MCP App HTML omitted because the restored page exceeds its size limit.',
      },
    });
    expect(jsonBytes(envelope)).toBeLessThanOrEqual(1000);
    expect(rawOutput).toEqual({
      type: 'mcp_app',
      html: 'x'.repeat(3000),
      fallbackText: '',
    });
  });

  // 【補足】エンベロープでも古い順に 1 件ずつ劣化させ、上限内に収まった時点で止める（2 件目は残る）。
  it('degrades envelope App html oldest-first until the envelope serializes under the cap', () => {
    const appUpdate = (callId: string, html: string, fallbackText: string) =>
      ({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        rawOutput: { type: 'mcp_app', html, fallbackText },
      }) as unknown as SessionUpdate;
    const envelope = {
      v: 1,
      updates: [
        appUpdate('call-app-1', 'x'.repeat(3000), 'first chart'),
        appUpdate('call-app-2', 'y'.repeat(3000), 'second chart'),
      ],
    };

    degradeReplayEnvelopeAppHtml(envelope, 4000);

    const [first, second] = envelope.updates as unknown as Array<{
      rawOutput: { html: string; fallbackText: string };
    }>;
    expect(first!.rawOutput).toMatchObject({
      html: '',
      fallbackText: 'first chart',
    });
    expect(second!.rawOutput).toMatchObject({
      html: 'y'.repeat(3000),
      fallbackText: 'second chart',
    });
    expect(jsonBytes(envelope)).toBeLessThanOrEqual(4000);
  });

  // 【補足】blankReplayedMcpAppHtml(update): HTML を空にした更新を返す。ただし定型の代替文のほうが
  // 元の HTML（'<b/>'）より大きくなりサイズが減らない場合は、何もせず undefined を返す。
  it('does not blank a tiny App html when the placeholder would cost more bytes', () => {
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-app-tiny',
      status: 'completed',
      rawOutput: { type: 'mcp_app', html: '<b/>' },
    } as unknown as SessionUpdate;

    expect(blankReplayedMcpAppHtml(update)).toBeUndefined();
  });

  it('blanks a short App html when an existing fallbackText already outweighs it', () => {
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-app-tiny-with-fallback',
      status: 'completed',
      rawOutput: {
        type: 'mcp_app',
        html: '<b>chart</b>',
        fallbackText: 'x'.repeat(300),
      },
    } as unknown as SessionUpdate;

    const blanked = blankReplayedMcpAppHtml(update);

    // The guard compares whole frames, so this reclaims the html even though
    // it is far shorter than the placeholder it would otherwise compete with.
    //
    // 日本語
    // ガード（縮むかどうかの判定）はフレーム全体で比較するので、この html は代替文よりずっと短いにもかかわらず
    // 回収される（既存の fallbackText があれば代替文を追加しないため、html を消した分だけ確実に縮む）。
    expect(blanked).toBeDefined();
    expect(jsonBytes(blanked)).toBeLessThan(jsonBytes(update));
    expect(
      (blanked as unknown as { rawOutput: { html: string } }).rawOutput.html,
    ).toBe('');
  });

  it('never grows an envelope whose only App html is smaller than the placeholder', () => {
    const tinyUpdate = (callId: string) =>
      ({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        rawOutput: { type: 'mcp_app', html: '<b/>' },
      }) as unknown as SessionUpdate;
    const first = tinyUpdate('call-app-tiny-1');
    const second = tinyUpdate('call-app-tiny-2');
    const envelope = { v: 1, updates: [first, second] };
    const before = jsonBytes(envelope);

    // The cap is unreachable for these frames; the loop must terminate
    // without substituting a placeholder that is larger than the html it
    // discards, which would grow the running total on every iteration.
    //
    // 日本語
    // これらのフレームでは上限に到達できない。ループは、捨てる html より大きな代替文を入れること
    // （反復のたびに合計サイズが増えてしまう）をせずに終了しなければならない。
    // 【補足】最後の toBe は「同一オブジェクトのまま（置換されていない）」ことの確認。
    degradeReplayEnvelopeAppHtml(envelope, before - 1);

    expect(jsonBytes(envelope)).toBeLessThanOrEqual(before);
    expect(envelope.updates[0]).toBe(first);
    expect(envelope.updates[1]).toBe(second);
  });

  // 【補足】古い順に劣化させる方針でも、縮まない小さな HTML（'<b/>'）は飛ばし、実際にバイトを回収できる
  // 後続の大きな App だけを劣化させることを検証する。
  it('keeps a tiny App html intact while a later over-budget App degrades', async () => {
    const result = await collectHistoryReplayUpdates({
      sessionId: SESSION_ID,
      records: [
        appToolResultRecord('app-record-tiny', 'call-app-tiny', '<b/>', ''),
        appToolResultRecord(
          'app-record-big',
          'call-app-big',
          'x'.repeat(3000),
          '',
        ),
      ],
      cumulativeUsage: createReplayCumulativeUsage(),
      limits: { maxBytes: 2000, maxUpdates: 100 },
    });

    const htmls = result.updates.map(
      (update) =>
        (update as unknown as { rawOutput?: { html?: string } }).rawOutput
          ?.html,
    );

    // Only the frame that actually reclaims bytes is degraded.
    // 実際にバイトを回収できるフレームだけが劣化させられる。
    expect(htmls).toContain('<b/>');
    expect(htmls).toContain('');
    expect(jsonBytes(result.updates)).toBeLessThanOrEqual(2000);
  });

  // 【補足】上限内のエンベロープには一切手を加えない（同一オブジェクトのまま）。
  it('leaves a within-budget envelope untouched', () => {
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-app-1',
      status: 'completed',
      rawOutput: { type: 'mcp_app', html: '<b>ok</b>', fallbackText: 'chart' },
    } as unknown as SessionUpdate;
    const envelope = { v: 1, updates: [update] };

    degradeReplayEnvelopeAppHtml(envelope, 4000);

    expect(envelope.updates[0]).toBe(update);
  });

  // 【補足】ページ再生では、前ページから引き継いだ再生状態（page.replay）がカーソル経由で外部から来るため
  // 信頼できない。callId が数値のような不正な未完了呼び出しを捨てて警告を出し、正しいものだけを
  // 新形式（recordId → sourceRecordId、v: 1）に変換して次のカーソルへエンコードすることを検証する。
  it('filters malformed replay state before encoding the next cursor', async () => {
    const logger = { warn: vi.fn() };
    const encodeCursor = vi.fn(() => 'next-cursor');
    const page = recordPage({
      hasMore: true,
      nextCursorState: cursorState(),
      replay: {
        pendingToolCalls: [
          {
            callId: 'call-1',
            toolName: 'Read',
            recordId: 'record-1',
          },
          { callId: 1, toolName: 'invalid', recordId: 'record-2' },
        ],
        cumulativeUsage: {
          promptTokens: 1,
          cachedTokens: 2,
          candidateTokens: 3,
          apiTimeMs: 4,
        },
      },
    });

    const result = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page,
      encodeCursor,
      logger,
    });

    expect(result).toMatchObject({
      updates: [],
      nextCursor: 'next-cursor',
      hasMore: true,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('dropped 1 of 2 malformed pending tool calls'),
    );
    expect(encodeCursor).toHaveBeenCalledWith(
      expect.objectContaining({
        replay: {
          v: 1,
          pendingToolCalls: [
            {
              callId: 'call-1',
              toolName: 'Read',
              sourceRecordId: 'record-1',
            },
          ],
          cumulativeUsage: {
            promptTokens: 1,
            cachedTokens: 2,
            candidateTokens: 3,
            apiTimeMs: 4,
          },
        },
      }),
    );
  });

  // 【補足】逆方向（direction: 'backward'、古い履歴へ遡る）ページでは、順方向の再生状態（未完了呼び出し等）を
  // 引き継がない（時間順が逆なので意味を持たない）。HistoryReplayer.prototype.replayPage を spyOn で
  // 差し替え、空の pendingToolCalls・finalizeDangling: true で呼ばれること、カーソルには再生状態を
  // 付け足さず元の nextCursorState をそのまま渡すことを確認する。
  it('replays backward pages without forward replay state', async () => {
    const replayPage = vi
      .spyOn(HistoryReplayer.prototype, 'replayPage')
      .mockResolvedValueOnce({
        pendingToolCalls: [],
        replay: {
          v: 1,
          pendingToolCalls: [],
          cumulativeUsage: createReplayCumulativeUsage(),
        },
      });
    const encodeCursor = vi.fn(() => 'next-cursor');

    await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        direction: 'backward',
        hasMore: true,
        nextCursorState: cursorState(),
        replay: {
          pendingToolCalls: [
            {
              callId: 'stale-call',
              toolName: 'Read',
              recordId: 'stale-record',
            },
          ],
        },
      }),
      encodeCursor,
    });

    expect(replayPage).toHaveBeenCalledWith([], {
      pendingToolCalls: [],
      finalizeDangling: true,
      gaps: [],
      includeTiming: true,
    });
    expect(encodeCursor).toHaveBeenCalledWith(cursorState());
  });

  // 【補足】ただし Goal 状態（goalState / goalCause）は「正規の現在状態」なので、逆方向でも渡す。
  it('passes authoritative Goal state into backward replay', async () => {
    const replayPage = vi
      .spyOn(HistoryReplayer.prototype, 'replayPage')
      .mockResolvedValueOnce({
        pendingToolCalls: [],
        replay: {
          v: 1,
          pendingToolCalls: [],
          cumulativeUsage: createReplayCumulativeUsage(),
          goalState: GOAL_STATE,
          goalCause: 'verifier_reject',
        },
      });

    await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        direction: 'backward',
        replay: { goalState: GOAL_STATE, goalCause: 'verifier_reject' },
      }),
      encodeCursor: vi.fn(),
    });

    expect(replayPage).toHaveBeenCalledWith([], {
      pendingToolCalls: [],
      finalizeDangling: true,
      gaps: [],
      includeTiming: true,
      goalState: GOAL_STATE,
      goalCause: 'verifier_reject',
    });
  });

  // 【補足】引き継ぎ状態の goalState / goalCause が不正（activity が未知の値、cause が未知の値）なら、
  // parseGoalSnapshotV2 / parseGoalStateCause による検証で捨てて警告を出し、残りの正しい値だけで再生する。
  // カーソル由来のデータを信用せず、壊れた Goal 状態をクライアントへ流さないための防御。
  it('drops a malformed goalState from replay state and warns', async () => {
    const logger = { warn: vi.fn() };
    const replayPage = vi
      .spyOn(HistoryReplayer.prototype, 'replayPage')
      .mockResolvedValueOnce({
        pendingToolCalls: [],
        replay: {
          v: 1,
          pendingToolCalls: [],
          cumulativeUsage: createReplayCumulativeUsage(),
        },
      });

    await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        replay: { goalState: { v: 2, activity: 'bogus', goal: null } },
      }),
      encodeCursor: vi.fn(),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      '[transcript] replay state dropped a malformed Goal state',
    );
    expect(replayPage).toHaveBeenCalledWith([], {
      pendingToolCalls: [],
      finalizeDangling: true,
      gaps: [],
      includeTiming: true,
    });
  });

  it('drops a malformed goalCause from replay state and warns', async () => {
    const logger = { warn: vi.fn() };
    const replayPage = vi
      .spyOn(HistoryReplayer.prototype, 'replayPage')
      .mockResolvedValueOnce({
        pendingToolCalls: [],
        replay: {
          v: 1,
          pendingToolCalls: [],
          cumulativeUsage: createReplayCumulativeUsage(),
        },
      });

    await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        replay: { goalState: GOAL_STATE, goalCause: 'bogus' },
      }),
      encodeCursor: vi.fn(),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      '[transcript] replay state dropped a malformed Goal cause',
    );
    expect(replayPage).toHaveBeenCalledWith([], {
      pendingToolCalls: [],
      finalizeDangling: true,
      gaps: [],
      includeTiming: true,
      goalState: GOAL_STATE,
    });
  });

  it('keeps checkpoint bookkeeping suppressed across a page boundary', async () => {
    // Regression: the replay state carried across a page handoff must include
    // the last goal_state cause, or the next page's machine cannot tell a
    // shape-equal bookkeeping re-commit from a genuine rejection card.
    //
    // 日本語
    // 回帰テスト: ページの受け渡しで引き継ぐ再生状態には、最後の goal_state の原因（cause）が含まれていなければ
    // ならない。無いと、次ページの再生マシンは「形が同じ帳簿上の再コミット（時間計測の更新など）」と
    // 「本物の却下（rejection）カード」を区別できない。
    // 【補足】手順: 1 ページ目で create → verifier_reject の 2 記録を再生し（/goal の疑似ユーザー発話を含む
    // 3 更新）、カーソルに goalCause: 'verifier_reject' が入ることを確認。2 ページ目で同じ却下理由のまま
    // 時間だけ進んだ記録を流し、重複カードが 1 枚も出ない（updates が空）ことを確認する。
    const goal = GOAL_STATE.goal as GoalRecord;
    const rejectedGoal = { ...goal, lastReason: 'More work remains' };
    const goalRecord = (
      uuid: string,
      cause: string,
      snapshotGoal: GoalRecord,
    ): ChatRecord =>
      ({
        uuid,
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: TIMESTAMP,
        type: 'system',
        subtype: 'goal_state',
        systemPayload: {
          v: 2,
          cause,
          snapshot: { v: 2, activity: 'idle', goal: snapshotGoal },
        },
      }) as unknown as ChatRecord;

    let nextReplay: unknown;
    const firstPage = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        hasMore: true,
        nextCursorState: cursorState(),
        records: [
          goalRecord('goal-create', 'create', goal),
          goalRecord('goal-reject', 'verifier_reject', rejectedGoal),
        ],
      }),
      encodeCursor: (state) => {
        nextReplay = state.replay;
        return 'next-cursor';
      },
    });
    expect(firstPage.updates).toHaveLength(3);
    expect(firstPage.updates[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: `/goal ${goal.objective}` },
    });
    expect(nextReplay).toMatchObject({ goalCause: 'verifier_reject' });

    const recommittedGoal = {
      ...rejectedGoal,
      activeTimeMs: goal.activeTimeMs + 100,
      updatedAt: goal.updatedAt + 1,
    };
    const secondPage = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        records: [
          goalRecord(
            'goal-reject-checkpoint',
            'verifier_reject',
            recommittedGoal,
          ),
        ],
        replay: nextReplay,
      }),
      encodeCursor: vi.fn(),
    });

    expect(secondPage.updates).toEqual([]);
  });

  it('seeds backward replay so a cleared Goal keeps its prior condition', async () => {
    // Drives the real (unspied) replayPage: the authoritative pre-page Goal
    // state must seed the replay machine so a `clear` record still projects its
    // original condition, iteration count, and timing. Without the seed the
    // cleared card degrades to an empty condition.
    //
    // 日本語
    // spyOn していない本物の replayPage を動かす: ページより前の時点の正規の Goal 状態で再生マシンを
    // 初期化（seed）しなければならない。そうすれば `clear` 記録でも元の条件・反復回数・時間を投影できる。
    // 初期化しないと、クリアされたカードの条件が空文字に劣化してしまう。
    const priorGoalState: GoalSnapshotV2 = {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'ship the transcript work',
        status: 'active',
        evidenceCursor: { recordId: 'goal-state' },
        turnCount: 3,
        activeTimeMs: 1234,
        tokensUsed: 0,
        createdAt: 10,
        updatedAt: 20,
      },
    };
    const goalClearRecord = {
      uuid: 'goal-clear',
      parentUuid: 'u2',
      sessionId: SESSION_ID,
      timestamp: TIMESTAMP,
      type: 'system',
      subtype: 'goal_state',
      cwd: '/workspace',
      version: '1.0.0',
      systemPayload: {
        v: 2,
        cause: 'clear',
        snapshot: { v: 2, activity: 'idle', goal: null },
      },
    } as unknown as ChatRecord;

    const result = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        direction: 'backward',
        records: [goalClearRecord],
        replay: { goalState: priorGoalState },
      }),
      encodeCursor: vi.fn(),
    });

    const goalUpdate = result.updates.find((update) => {
      const meta = (update as { _meta?: Record<string, unknown> })._meta;
      return meta?.['goalStatus'] !== undefined;
    }) as { _meta?: Record<string, unknown> } | undefined;

    expect(goalUpdate?._meta).toMatchObject({
      goalState: { v: 2, goal: null, activity: 'idle' },
      goalStatus: {
        kind: 'cleared',
        condition: 'ship the transcript work',
        iterations: 3,
        setAt: 10,
        durationMs: 1234,
      },
    });
    expect(goalUpdate?._meta?.['goalStatus']).not.toHaveProperty('type');
  });

  // 【補足】そのプロンプトがまだ実行中（ライブで処理中のセッション）なら finalizeDangling: false が渡され、
  // 結果の無いツール呼び出しは in_progress のまま返す（後から本物の結果が届くため）。順方向・逆方向の両方で確認。
  it.each([undefined, 'backward'] as const)(
    'keeps a dangling tool call in progress while its prompt is active (%s)',
    async (direction) => {
      const result = await replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({
          records: [toolCallRecord()],
          ...(direction ? { direction } : {}),
        }),
        encodeCursor: vi.fn(),
        finalizeDangling: false,
      });

      expect(result.updates).toHaveLength(1);
      expect(result.updates[0]).toMatchObject({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        status: 'in_progress',
      });
    },
  );

  // 【補足】アイドル状態（実行中でない）のトランスクリプトでは、結果の無い呼び出しを
  // MISSING_TOOL_RESULT_MESSAGE 付きの failed で閉じる（結果が記録されなかったことの診断表示）。
  it('keeps the missing-result diagnostic for an idle transcript', async () => {
    const result = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({ records: [toolCallRecord()] }),
      encodeCursor: vi.fn(),
    });

    expect(result.updates).toHaveLength(2);
    expect(result.updates[1]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'failed',
      content: [
        {
          type: 'content',
          content: { type: 'text', text: MISSING_TOOL_RESULT_MESSAGE },
        },
      ],
    });
  });

  // 【補足】実行中に取得したスナップショット（in_progress のみ）の後、結果が記録された状態で取り直すと
  // 本物の completed 結果が再生されること（最初のスナップショットが failed で確定していないこと）を確認する。
  it('replays the real tool result after an active transcript snapshot', async () => {
    const active = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({ records: [toolCallRecord()] }),
      encodeCursor: vi.fn(),
      finalizeDangling: false,
    });
    const completed = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        records: [toolCallRecord(), toolResultRecord()],
      }),
      encodeCursor: vi.fn(),
    });

    expect(active.updates).toEqual([
      expect.objectContaining({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        status: 'in_progress',
      }),
    ]);
    expect(completed.updates).toEqual([
      expect.objectContaining({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        status: 'in_progress',
      }),
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
      }),
    ]);
  });

  // 【補足】ページの変換が例外で失敗したら、例外を外へ投げずに partial: true と replayError を返し、
  // hasMore: false・カーソル無しにしてページングを打ち切る（壊れた状態のまま続きを要求させないため）。
  it('terminates pagination when replay conversion fails', async () => {
    vi.spyOn(HistoryReplayer.prototype, 'replayPage').mockRejectedValueOnce(
      new Error('replay failed'),
    );
    const encodeCursor = vi.fn(() => 'next-cursor');

    const result = await replayTranscriptRecordPage({
      sessionId: SESSION_ID,
      page: recordPage({
        records: [userRecord()],
        hasMore: true,
        nextCursorState: cursorState(),
      }),
      encodeCursor,
    });

    expect(result).toMatchObject({
      updates: [],
      hasMore: false,
      partial: true,
      replayError: 'Replay conversion failed for this page',
    });
    expect(result.nextCursor).toBeUndefined();
    expect(encodeCursor).not.toHaveBeenCalled();
  });

  // 【補足】カーソルに入っていた再生状態のバージョン（v）が未知（2）なら、黙って誤解釈せず明示的に例外にする。
  it('rejects an unknown replay cursor state version', async () => {
    await expect(
      replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({ replay: { v: 2 } }),
        encodeCursor: vi.fn(),
      }),
    ).rejects.toThrow('Unsupported transcript replay state version');
  });

  // 【補足】タイミングフレーム: 記録中の UI テレメトリ（type: 'system', subtype: 'ui_telemetry'）から、
  // モデル API 呼び出し（qwen-code.api_response: 所要時間・最初のトークンまでの時間 TTFT 等）と
  // ツール呼び出し（qwen-code.tool_call: 所要時間・成否）の計測値を取り出し、`_meta.timing` 付きの
  // 更新として再生する。クライアントは履歴表示でも処理時間を表示できる。
  describe('timing frames', () => {
    // 【補足】UI テレメトリ記録を作るヘルパー。uiEvent に OpenTelemetry 風のイベント属性を入れる。
    function telemetryRecord(
      uuid: string,
      uiEvent: Record<string, unknown>,
    ): ChatRecord {
      return {
        uuid,
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: TIMESTAMP,
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: '/workspace',
        version: '1.0.0',
        systemPayload: { uiEvent },
      } as unknown as ChatRecord;
    }

    function requestTelemetry(uuid = 'telemetry-request'): ChatRecord {
      return telemetryRecord(uuid, {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': TIMESTAMP,
        response_id: 'chatcmpl-abc',
        model: 'qwen3.8-max',
        duration_ms: 6544,
        ttft_ms: 2344,
        prompt_id: `${SESSION_ID}########0`,
      });
    }

    function toolTelemetry(uuid = 'telemetry-tool'): ChatRecord {
      return telemetryRecord(uuid, {
        'event.name': 'qwen-code.tool_call',
        'event.timestamp': TIMESTAMP,
        call_id: 'call-1',
        function_name: 'read_file',
        duration_ms: 16,
        status: 'success',
        response_id: 'chatcmpl-abc',
      });
    }

    // 【補足】更新列から `_meta.timing` だけを抜き出す（無いものは filter(Boolean) で除外）。
    function timingsOf(updates: SessionUpdate[]) {
      return updates
        .map(
          (update) =>
            (update as { _meta?: { timing?: Record<string, unknown> } })._meta
              ?.timing,
        )
        .filter(Boolean);
    }

    // 【補足】同じ callId が衝突した場合、再生側は 'call-1:2' のように別名へ付け替える（rawCallId に元の ID）。
    // また toolName が 'tool_call' のようなラッパー名でも、解決済みの実ツール名（resolvedToolName）を保持する。
    // カーソルから引き継いだこれらの対応関係を使って、テレメトリ（call_id: 'call-1'）が正しい付け替え後の
    // 呼び出しと実ツール名に結び付くことを検証する。
    it('retains resolved wrapper names when a cursor remaps colliding timing ids', async () => {
      const result = await replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({
          records: [toolTelemetry()],
          replay: {
            v: 1,
            pendingToolCalls: [
              {
                callId: 'call-1:2',
                rawCallId: 'call-1',
                toolName: 'tool_call',
                resolvedToolName: 'read_file',
                sourceRecordId: 'tool-call-record',
              },
            ],
            cumulativeUsage: createReplayCumulativeUsage(),
          },
        }),
        finalizeDangling: false,
        encodeCursor: vi.fn(),
      });
      expect(timingsOf(result.updates)).toEqual([
        expect.objectContaining({
          callId: 'call-1:2',
          toolName: 'read_file',
          durationMs: 16,
        }),
      ]);
    });

    // 【補足】順方向ページでリクエスト（kind: 'request'）とツール（kind: 'tool'）のタイミングが両方出ること。
    // startedAt は「記録時刻（応答完了時）− 所要時間」で逆算される。
    it('surfaces request and tool timing on a forward page', async () => {
      const result = await replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({
          records: [
            userRecord(),
            requestTelemetry(),
            toolCallRecord(),
            toolTelemetry(),
            toolResultRecord(),
          ],
        }),
        encodeCursor: vi.fn(),
      });

      expect(result.replayError).toBeUndefined();
      expect(timingsOf(result.updates)).toEqual([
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
        {
          kind: 'tool',
          durationMs: 16,
          callId: 'call-1',
          toolName: 'read_file',
          toolStatus: 'success',
          responseId: 'chatcmpl-abc',
        },
      ]);
    });

    it('surfaces timing on a backward page whose head is the assistant record', async () => {
      // The split a backward page actually makes: the api_response record
      // stays behind on the older page, so the newer page must still carry
      // its own frames and the older page must not lose its one.
      //
      // 日本語
      // 逆方向ページが実際に行う分割: api_response の記録は古いほうのページに残るので、新しいほうのページは
      // 自分のフレーム（ツールのタイミング）を持ち続け、古いほうのページも自分の 1 つ（リクエストのタイミング）を
      // 失ってはならない。
      const newer = await replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({
          direction: 'backward',
          records: [toolCallRecord(), toolTelemetry(), toolResultRecord()],
        }),
        encodeCursor: vi.fn(),
      });
      const older = await replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({
          direction: 'backward',
          records: [userRecord(), requestTelemetry()],
        }),
        encodeCursor: vi.fn(),
      });

      expect(timingsOf(newer.updates)).toMatchObject([{ kind: 'tool' }]);
      expect(timingsOf(older.updates)).toMatchObject([{ kind: 'request' }]);
    });

    // 【補足】テレメトリ記録の有無で、タイミングフレーム以外の更新が一切変わらないこと（タイミング機能が
    // 既存の再生結果に副作用を持たないこと）を、両者を比較して確認する。
    it('leaves the rest of the page projection untouched', async () => {
      const withTelemetry = await replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({
          records: [
            userRecord(),
            requestTelemetry(),
            toolCallRecord(),
            toolTelemetry(),
            toolResultRecord(),
          ],
        }),
        encodeCursor: vi.fn(),
      });
      const withoutTelemetry = await replayTranscriptRecordPage({
        sessionId: SESSION_ID,
        page: recordPage({
          records: [userRecord(), toolCallRecord(), toolResultRecord()],
        }),
        encodeCursor: vi.fn(),
      });

      const withoutTimingFrames = withTelemetry.updates.filter(
        (update) =>
          (update as { _meta?: { timing?: unknown } })._meta?.timing ===
          undefined,
      );
      expect(withoutTimingFrames).toEqual(withoutTelemetry.updates);
    });
  });
});
